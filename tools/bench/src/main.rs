use std::collections::HashMap;
use std::env;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use reqwest::Client;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{Semaphore, watch};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq)]
struct BenchArgs {
    base_url: String,
    receiver_url: String,
    target_base_url: String,
    in_process_bind: String,
    in_process_host: String,
    api_key: String,
    ingest_requests: usize,
    e2e_events: usize,
    chaos_events: usize,
    concurrency: usize,
    runs: usize,
    json_out: Option<PathBuf>,
    md_out: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
struct EnvironmentInfo {
    generated_at: DateTime<Utc>,
    os: String,
    arch: String,
    cpu_cores: usize,
    cpu_model: String,
    memory_total_mib: u64,
    rustc_version: String,
    git_commit: String,
}

#[derive(Debug, Clone, Serialize)]
struct IngestRunResult {
    run: usize,
    requests: usize,
    succeeded: usize,
    rate_limited: usize,
    errors: usize,
    elapsed_secs: f64,
    req_per_sec: f64,
    p50_ms: f64,
    p95_ms: f64,
    p99_ms: f64,
}

#[derive(Debug, Clone, Serialize)]
struct E2eRunResult {
    run: usize,
    events: usize,
    delivered: usize,
    received_in_process: usize,
    elapsed_secs: f64,
    deliveries_per_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
struct ChaosRunResult {
    run: usize,
    events: usize,
    succeeded: usize,
    dead: usize,
    other_terminal: usize,
    lost: usize,
    invariant_passed: bool,
    elapsed_secs: f64,
}

#[derive(Debug, Clone, Serialize)]
struct MedianSummary {
    ingest_req_per_sec: f64,
    ingest_p50_ms: f64,
    ingest_p95_ms: f64,
    ingest_p99_ms: f64,
    e2e_deliveries_per_sec: f64,
    chaos_elapsed_secs: f64,
    all_chaos_invariants_passed: bool,
}

#[derive(Debug, Clone, Serialize)]
struct BenchmarkConfigSummary {
    base_url: String,
    receiver_url: String,
    target_base_url: String,
    in_process_bind: String,
    in_process_host: String,
    ingest_requests: usize,
    e2e_events: usize,
    chaos_events: usize,
    concurrency: usize,
    runs: usize,
}

#[derive(Debug, Serialize)]
struct BenchmarkReport {
    environment: EnvironmentInfo,
    config: BenchmarkConfigSummary,
    ingest_runs: Vec<IngestRunResult>,
    e2e_runs: Vec<E2eRunResult>,
    chaos_runs: Vec<ChaosRunResult>,
    medians: MedianSummary,
}

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("benchmark failed: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    if raw_args.iter().any(|a| a == "--help" || a == "-h") {
        print_usage();
        return Ok(());
    }

    let env_map: HashMap<String, String> = env::vars().collect();
    let args = parse_args_from(&raw_args, &env_map)?;
    let client = Client::builder().timeout(Duration::from_secs(30)).build()?;

    let health = client
        .get(format!("{}/healthz", args.base_url))
        .send()
        .await?;
    if !health.status().is_success() {
        return Err(format!("backend /healthz returned HTTP {}", health.status()).into());
    }
    let me = client
        .get(format!("{}/v1/me", args.base_url))
        .bearer_auth(&args.api_key)
        .send()
        .await?;
    if !me.status().is_success() {
        return Err(format!(
            "GET /v1/me failed with HTTP {} (check --api-key / BENCH_API_KEY)",
            me.status()
        )
        .into());
    }
    let recv_check = client
        .get(format!("{}/received", args.receiver_url))
        .send()
        .await?;
    if !recv_check.status().is_success() {
        return Err(format!(
            "chaos receiver {}/received returned HTTP {}",
            args.receiver_url,
            recv_check.status()
        )
        .into());
    }

    let env_info = collect_environment();
    let mut ingest_runs = Vec::with_capacity(args.runs);
    let mut e2e_runs = Vec::with_capacity(args.runs);
    let mut chaos_runs = Vec::with_capacity(args.runs);

    for run_idx in 1..=args.runs {
        eprintln!(
            "[run {run_idx}/{}] Phase 1: Ingest ({} requests)...",
            args.runs, args.ingest_requests
        );
        let ingest = run_ingest_phase(&client, &args, run_idx).await?;
        ingest_runs.push(ingest);

        eprintln!(
            "[run {run_idx}/{}] Phase 2: End-to-End via in-process counting receiver ({} events)...",
            args.runs, args.e2e_events
        );
        let e2e = run_e2e_phase(&client, &args, run_idx).await?;
        e2e_runs.push(e2e);

        eprintln!(
            "[run {run_idx}/{}] Phase 3: Chaos 30% fail ({} events)...",
            args.runs, args.chaos_events
        );
        let chaos = run_chaos_phase(&client, &args, run_idx).await?;
        if !chaos.invariant_passed {
            return Err(format!(
                "chaos invariant violated in run {run_idx}: {} lost deliveries (succeeded={}, dead={}, other_terminal={})",
                chaos.lost, chaos.succeeded, chaos.dead, chaos.other_terminal
            )
            .into());
        }
        chaos_runs.push(chaos);
    }

    let medians = MedianSummary {
        ingest_req_per_sec: median_of(ingest_runs.iter().map(|r| r.req_per_sec).collect()),
        ingest_p50_ms: median_of(ingest_runs.iter().map(|r| r.p50_ms).collect()),
        ingest_p95_ms: median_of(ingest_runs.iter().map(|r| r.p95_ms).collect()),
        ingest_p99_ms: median_of(ingest_runs.iter().map(|r| r.p99_ms).collect()),
        e2e_deliveries_per_sec: median_of(e2e_runs.iter().map(|r| r.deliveries_per_sec).collect()),
        chaos_elapsed_secs: median_of(chaos_runs.iter().map(|r| r.elapsed_secs).collect()),
        all_chaos_invariants_passed: chaos_runs.iter().all(|r| r.invariant_passed),
    };

    let report = BenchmarkReport {
        environment: env_info,
        config: BenchmarkConfigSummary {
            base_url: args.base_url.clone(),
            receiver_url: args.receiver_url.clone(),
            target_base_url: args.target_base_url.clone(),
            in_process_bind: args.in_process_bind.clone(),
            in_process_host: args.in_process_host.clone(),
            ingest_requests: args.ingest_requests,
            e2e_events: args.e2e_events,
            chaos_events: args.chaos_events,
            concurrency: args.concurrency,
            runs: args.runs,
        },
        ingest_runs,
        e2e_runs,
        chaos_runs,
        medians,
    };

    let markdown = render_markdown(&report);
    println!("{markdown}");

    if let Some(ref json_path) = args.json_out {
        fs::write(json_path, serde_json::to_string_pretty(&report)?)?;
        eprintln!("wrote JSON report to {}", json_path.display());
    }
    if let Some(ref md_path) = args.md_out {
        fs::write(md_path, &markdown)?;
        eprintln!("wrote Markdown report to {}", md_path.display());
    }

    Ok(())
}

fn print_usage() {
    println!(
        "usage: hookrelay-bench --api-key <hrk_...> [OPTIONS]\n\n\
         Options (also configurable via environment variables):\n  \
         --base-url URL           Backend base URL (env: BASE_URL / HOOKRELAY_URL, default: http://localhost:8080)\n  \
         --api-key KEY            Tenant API key (env: BENCH_API_KEY / HOOKRELAY_API_KEY)\n  \
         --receiver-url URL       Chaos receiver control URL (env: RECEIVER_URL, default: http://localhost:9000)\n  \
         --target-url URL         Chaos receiver target URL reachable by backend (env: TARGET_URL, default: RECEIVER_URL)\n  \
         --in-process-bind ADDR   Bind address for Phase 2 counting receiver (env: BENCH_INPROCESS_BIND, default: 127.0.0.1:0)\n  \
         --in-process-host HOST   Hostname backend uses for Phase 2 receiver (env: BENCH_INPROCESS_HOST, default: localhost)\n  \
         --ingest-requests N      Phase 1 request count (env: INGEST_REQUESTS / BENCH_INGEST_REQUESTS, default: 1000)\n  \
         --e2e-events N           Phase 2 event count (env: E2E_EVENTS / BENCH_E2E_EVENTS, default: 300)\n  \
         --chaos-events N         Phase 3 event count (env: CHAOS_EVENTS / BENCH_CHAOS_EVENTS, default: 100)\n  \
         --concurrency N          Concurrent workers (env: CONCURRENCY / BENCH_CONCURRENCY, default: 16)\n  \
         --runs N                 Number of full 3-phase passes (env: BENCH_RUNS, default: 3)\n  \
         --json-out PATH          Write JSON report (env: BENCH_JSON_OUT)\n  \
         --md-out PATH            Write Markdown report (env: BENCH_MD_OUT)"
    );
}

async fn run_ingest_phase(
    client: &Client,
    args: &BenchArgs,
    run: usize,
) -> Result<IngestRunResult, Box<dyn std::error::Error>> {
    let event_type = format!("bench.ingest.{}.r{run}", Uuid::new_v4().simple());
    let sem = Arc::new(Semaphore::new(args.concurrency));
    let latencies_us = Arc::new(tokio::sync::Mutex::new(Vec::with_capacity(
        args.ingest_requests,
    )));
    let succeeded = Arc::new(AtomicUsize::new(0));
    let rate_limited = Arc::new(AtomicUsize::new(0));
    let errors = Arc::new(AtomicUsize::new(0));

    let started = Instant::now();
    let mut handles = Vec::with_capacity(args.ingest_requests);
    for seq in 0..args.ingest_requests {
        let sem = Arc::clone(&sem);
        let client = client.clone();
        let base_url = args.base_url.clone();
        let api_key = args.api_key.clone();
        let event_type = event_type.clone();
        let latencies = Arc::clone(&latencies_us);
        let ok_cnt = Arc::clone(&succeeded);
        let rl_cnt = Arc::clone(&rate_limited);
        let err_cnt = Arc::clone(&errors);

        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire().await.expect("semaphore open");
            let req_start = Instant::now();
            let resp = client
                .post(format!("{base_url}/v1/events"))
                .bearer_auth(&api_key)
                .json(&json!({
                    "type": event_type,
                    "data": { "phase": "ingest", "run": run, "seq": seq }
                }))
                .send()
                .await;
            let elapsed_us = u64::try_from(req_start.elapsed().as_micros()).unwrap_or(u64::MAX);
            match resp {
                Ok(r) if r.status().is_success() => {
                    ok_cnt.fetch_add(1, Ordering::Relaxed);
                    latencies.lock().await.push(elapsed_us);
                }
                Ok(r) if r.status().as_u16() == 429 => {
                    rl_cnt.fetch_add(1, Ordering::Relaxed);
                }
                Ok(_) | Err(_) => {
                    err_cnt.fetch_add(1, Ordering::Relaxed);
                }
            }
        }));
    }

    for handle in handles {
        handle.await?;
    }
    let elapsed_secs = started.elapsed().as_secs_f64();

    let mut samples = latencies_us.lock().await.clone();
    samples.sort_unstable();
    let ok = succeeded.load(Ordering::Relaxed);
    let rl = rate_limited.load(Ordering::Relaxed);
    let err = errors.load(Ordering::Relaxed);

    if ok == 0 {
        return Err("all ingest requests failed (check rate limits or server health)".into());
    }

    Ok(IngestRunResult {
        run,
        requests: args.ingest_requests,
        succeeded: ok,
        rate_limited: rl,
        errors: err,
        elapsed_secs,
        req_per_sec: ok as f64 / elapsed_secs.max(0.001),
        p50_ms: percentile_ms(&samples, 0.50),
        p95_ms: percentile_ms(&samples, 0.95),
        p99_ms: percentile_ms(&samples, 0.99),
    })
}

async fn start_in_process_counting_receiver(
    bind_addr: &str,
) -> Result<(SocketAddr, Arc<AtomicUsize>, watch::Sender<bool>), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let received_count = Arc::new(AtomicUsize::new(0));
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    let count_for_accept = Arc::clone(&received_count);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    let Ok((stream, _peer)) = accepted else {
                        break;
                    };
                    let conn_count = Arc::clone(&count_for_accept);
                    let mut conn_shutdown = shutdown_rx.clone();
                    tokio::spawn(async move {
                        let mut reader = BufReader::new(stream);
                        loop {
                            let mut header_lines = Vec::new();
                            let mut eof = false;
                            loop {
                                let mut line = String::new();
                                let read_res = tokio::select! {
                                    _ = conn_shutdown.changed() => return,
                                    res = reader.read_line(&mut line) => res,
                                };
                                match read_res {
                                    Ok(0) => {
                                        eof = true;
                                        break;
                                    }
                                    Ok(_) => {
                                        if line == "\r\n" || line == "\n" {
                                            break;
                                        }
                                        header_lines.push(line);
                                    }
                                    Err(_) => return,
                                }
                            }
                            if eof || header_lines.is_empty() {
                                return;
                            }

                            let mut content_length = 0usize;
                            let mut is_chunked = false;
                            let mut close_after = false;
                            for h in &header_lines[1..] {
                                if let Some((name, val)) = h.split_once(':') {
                                    let name_lower = name.trim().to_ascii_lowercase();
                                    let val_trim = val.trim();
                                    if name_lower == "content-length" {
                                        content_length = val_trim.parse::<usize>().unwrap_or(0);
                                    } else if name_lower == "transfer-encoding"
                                        && val_trim.to_ascii_lowercase().contains("chunked")
                                    {
                                        is_chunked = true;
                                    } else if name_lower == "connection"
                                        && val_trim.eq_ignore_ascii_case("close")
                                    {
                                        close_after = true;
                                    }
                                }
                            }

                            if is_chunked {
                                loop {
                                    let mut size_line = String::new();
                                    if reader.read_line(&mut size_line).await.unwrap_or(0) == 0 {
                                        return;
                                    }
                                    let hex_part = size_line
                                        .trim()
                                        .split(';')
                                        .next()
                                        .unwrap_or("")
                                        .trim();
                                    let Ok(chunk_size) = usize::from_str_radix(hex_part, 16) else {
                                        return;
                                    };
                                    if chunk_size == 0 {
                                        // Drain trailing CRLF / optional trailers until blank line.
                                        loop {
                                            let mut trailer = String::new();
                                            if reader.read_line(&mut trailer).await.unwrap_or(0) == 0 {
                                                return;
                                            }
                                            if trailer == "\r\n" || trailer == "\n" {
                                                break;
                                            }
                                        }
                                        break;
                                    }
                                    let mut buf = vec![0u8; chunk_size + 2];
                                    if reader.read_exact(&mut buf).await.is_err() {
                                        return;
                                    }
                                }
                            } else if content_length > 0 {
                                let mut body = vec![0u8; content_length];
                                if reader.read_exact(&mut body).await.is_err() {
                                    return;
                                }
                            }

                            conn_count.fetch_add(1, Ordering::Release);

                            let response = if close_after {
                                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".as_slice()
                            } else {
                                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok".as_slice()
                            };
                            if reader.get_mut().write_all(response).await.is_err() {
                                return;
                            }
                            if close_after {
                                return;
                            }
                        }
                    });
                }
            }
        }
    });

    Ok((local_addr, received_count, shutdown_tx))
}

async fn run_e2e_phase(
    client: &Client,
    args: &BenchArgs,
    run: usize,
) -> Result<E2eRunResult, Box<dyn std::error::Error>> {
    let suffix = Uuid::new_v4().simple().to_string();
    let event_type = format!("bench.e2e.r{run}.{}", &suffix[..8]);

    let (local_addr, received_count, shutdown_tx) =
        start_in_process_counting_receiver(&args.in_process_bind).await?;
    let receiver_endpoint_url =
        format!("http://{}:{}/hook", args.in_process_host, local_addr.port());

    let result = async {
        let endpoint_id = create_endpoint(
            client,
            &args.base_url,
            &args.api_key,
            &receiver_endpoint_url,
            &event_type,
        )
        .await?;

        let started = Instant::now();
        dispatch_events_concurrently(
            client,
            &args.base_url,
            &args.api_key,
            &event_type,
            args.e2e_events,
            args.concurrency,
        )
        .await?;

        let deadline = Instant::now() + Duration::from_secs(120);
        while received_count.load(Ordering::Acquire) < args.e2e_events {
            if Instant::now() >= deadline {
                return Err(format!(
                    "timed out waiting for in-process counting receiver: received {} / {}",
                    received_count.load(Ordering::Acquire),
                    args.e2e_events
                )
                .into());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let counts = wait_for_endpoint_terminal(
            client,
            &args.base_url,
            &args.api_key,
            &endpoint_id,
            args.e2e_events,
            Duration::from_secs(30),
        )
        .await?;
        let elapsed_secs = started.elapsed().as_secs_f64();
        let received_in_process = received_count.load(Ordering::Acquire);

        if counts.succeeded != args.e2e_events || received_in_process < args.e2e_events {
            return Err(format!(
                "e2e phase expected {} succeeded deliveries and >= {} in-process hits, got {:?} (received_in_process={received_in_process})",
                args.e2e_events, args.e2e_events, counts
            )
            .into());
        }

        Ok(E2eRunResult {
            run,
            events: args.e2e_events,
            delivered: counts.succeeded,
            received_in_process,
            elapsed_secs,
            deliveries_per_sec: counts.succeeded as f64 / elapsed_secs.max(0.001),
        })
    }
    .await;

    let _ = shutdown_tx.send(true);
    result
}

async fn run_chaos_phase(
    client: &Client,
    args: &BenchArgs,
    run: usize,
) -> Result<ChaosRunResult, Box<dyn std::error::Error>> {
    let suffix = Uuid::new_v4().simple().to_string();
    let recv_name = format!("bench-chaos-r{run}-{}", &suffix[..8]);
    let event_type = format!("bench.chaos.r{run}.{}", &suffix[..8]);

    configure_receiver(client, &args.receiver_url, &recv_name, 0.30, 503).await?;
    let endpoint_id = create_endpoint(
        client,
        &args.base_url,
        &args.api_key,
        &format!("{}/r/{recv_name}", args.target_base_url),
        &event_type,
    )
    .await?;

    let started = Instant::now();
    dispatch_events_concurrently(
        client,
        &args.base_url,
        &args.api_key,
        &event_type,
        args.chaos_events,
        args.concurrency,
    )
    .await?;

    let counts = wait_for_endpoint_terminal(
        client,
        &args.base_url,
        &args.api_key,
        &endpoint_id,
        args.chaos_events,
        Duration::from_secs(180),
    )
    .await?;
    let elapsed_secs = started.elapsed().as_secs_f64();

    let check = evaluate_chaos_invariant(args.chaos_events, &counts);

    Ok(ChaosRunResult {
        run,
        events: args.chaos_events,
        succeeded: counts.succeeded,
        dead: counts.dead,
        other_terminal: counts.blocked,
        lost: check.lost,
        invariant_passed: check.passed,
        elapsed_secs,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ChaosInvariantCheck {
    terminal: usize,
    lost: usize,
    passed: bool,
}

fn evaluate_chaos_invariant(
    expected_events: usize,
    counts: &EndpointDeliveryCounts,
) -> ChaosInvariantCheck {
    let terminal = counts.succeeded + counts.dead + counts.blocked;
    let lost = expected_events.saturating_sub(terminal);
    let passed = terminal == expected_events && counts.in_flight == 0;
    ChaosInvariantCheck {
        terminal,
        lost,
        passed,
    }
}

async fn configure_receiver(
    client: &Client,
    receiver_url: &str,
    name: &str,
    failure_rate: f64,
    fail_status: u16,
) -> Result<(), Box<dyn std::error::Error>> {
    let resp = client
        .put(format!("{receiver_url}/r/{name}/config"))
        .json(&json!({
            "failure_rate": failure_rate,
            "fail_status": fail_status,
            "latency_ms": 0,
            "reject_invalid": false
        }))
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(format!(
            "failed to configure receiver {name}: HTTP {}",
            resp.status()
        )
        .into());
    }
    Ok(())
}

async fn create_endpoint(
    client: &Client,
    base_url: &str,
    api_key: &str,
    url: &str,
    event_type: &str,
) -> Result<String, Box<dyn std::error::Error>> {
    let resp = client
        .post(format!("{base_url}/v1/endpoints"))
        .bearer_auth(api_key)
        .json(&json!({
            "url": url,
            "description": format!("benchmark {event_type}"),
            "event_types": [event_type],
            "timeout_ms": 5000
        }))
        .send()
        .await?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("create endpoint failed (HTTP {status}): {body}").into());
    }
    let body: Value = resp.json().await?;
    body["id"]
        .as_str()
        .map(String::from)
        .ok_or_else(|| "missing endpoint id".into())
}

async fn dispatch_events_concurrently(
    client: &Client,
    base_url: &str,
    api_key: &str,
    event_type: &str,
    count: usize,
    concurrency: usize,
) -> Result<(), Box<dyn std::error::Error>> {
    let sem = Arc::new(Semaphore::new(concurrency));
    let mut handles = Vec::with_capacity(count);
    for seq in 0..count {
        let sem = Arc::clone(&sem);
        let client = client.clone();
        let base_url = base_url.to_string();
        let api_key = api_key.to_string();
        let event_type = event_type.to_string();
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire().await.expect("semaphore");
            let resp = client
                .post(format!("{base_url}/v1/events"))
                .bearer_auth(&api_key)
                .json(&json!({ "type": event_type, "data": { "seq": seq } }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(format!("event {seq} HTTP {}", resp.status()));
            }
            Ok::<(), String>(())
        }));
    }
    for h in handles {
        h.await?
            .map_err(|msg| -> Box<dyn std::error::Error> { msg.into() })?;
    }
    Ok(())
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct EndpointDeliveryCounts {
    succeeded: usize,
    dead: usize,
    blocked: usize,
    in_flight: usize,
}

async fn wait_for_endpoint_terminal(
    client: &Client,
    base_url: &str,
    api_key: &str,
    endpoint_id: &str,
    expected_total: usize,
    timeout: Duration,
) -> Result<EndpointDeliveryCounts, Box<dyn std::error::Error>> {
    let deadline = Instant::now() + timeout;
    loop {
        let counts = fetch_endpoint_delivery_counts(client, base_url, api_key, endpoint_id).await?;
        let terminal = counts.succeeded + counts.dead + counts.blocked;
        if terminal >= expected_total && counts.in_flight == 0 {
            return Ok(counts);
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "timed out waiting for {expected_total} terminal deliveries on {endpoint_id}: {counts:?}"
            )
            .into());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn fetch_endpoint_delivery_counts(
    client: &Client,
    base_url: &str,
    api_key: &str,
    endpoint_id: &str,
) -> Result<EndpointDeliveryCounts, Box<dyn std::error::Error>> {
    let mut counts = EndpointDeliveryCounts::default();
    let mut cursor: Option<String> = None;

    loop {
        let mut url = format!("{base_url}/v1/deliveries?endpoint_id={endpoint_id}&limit=100");
        if let Some(ref c) = cursor {
            url.push_str(&format!("&cursor={c}"));
        }
        let page: Value = client
            .get(&url)
            .bearer_auth(api_key)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;

        for row in page["data"].as_array().into_iter().flatten() {
            match row["state"].as_str().unwrap_or("") {
                "succeeded" => counts.succeeded += 1,
                "dead" => counts.dead += 1,
                "blocked" => counts.blocked += 1,
                _ => counts.in_flight += 1,
            }
        }

        cursor = page["next_cursor"].as_str().map(String::from);
        if cursor.is_none() {
            break;
        }
    }

    Ok(counts)
}

fn percentile_ms(sorted_us: &[u64], pct: f64) -> f64 {
    if sorted_us.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_us.len() - 1) as f64 * pct).round() as usize;
    sorted_us[idx.min(sorted_us.len() - 1)] as f64 / 1000.0
}

fn median_of(mut vals: Vec<f64>) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    let mid = vals.len() / 2;
    if vals.len().is_multiple_of(2) {
        (vals[mid - 1] + vals[mid]) / 2.0
    } else {
        vals[mid]
    }
}

fn collect_environment() -> EnvironmentInfo {
    let cpu_cores = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(1);
    let cpu_model = fs::read_to_string("/proc/cpuinfo")
        .ok()
        .and_then(|raw| {
            raw.lines()
                .find_map(|l| l.strip_prefix("model name\t: ").map(str::trim))
                .map(String::from)
        })
        .unwrap_or_else(|| "unknown".to_string());
    let memory_total_mib = fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|raw| {
            raw.lines().find_map(|l| {
                l.strip_prefix("MemTotal:")
                    .and_then(|rest| rest.split_whitespace().next())
                    .and_then(|kb| kb.parse::<u64>().ok())
                    .map(|kb| kb / 1024)
            })
        })
        .unwrap_or(0);
    let rustc_version = Command::new("rustc")
        .arg("--version")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "unknown".to_string());
    let git_commit = Command::new("git")
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "unknown".to_string());

    EnvironmentInfo {
        generated_at: Utc::now(),
        os: env::consts::OS.to_string(),
        arch: env::consts::ARCH.to_string(),
        cpu_cores,
        cpu_model,
        memory_total_mib,
        rustc_version,
        git_commit,
    }
}

fn render_markdown(report: &BenchmarkReport) -> String {
    let mut out = String::new();
    out.push_str("## Benchmark Run Summary\n\n");
    out.push_str(&format!(
        "- Generated: `{}`\n- Commit: `{}`\n- Host: `{}/{}` · {} cores (`{}`) · {} MiB RAM\n- Rustc: `{}`\n- Concurrency: `{}` · Runs: `{}` (reporting median)\n\n",
        report.environment.generated_at.to_rfc3339(),
        report.environment.git_commit,
        report.environment.os,
        report.environment.arch,
        report.environment.cpu_cores,
        report.environment.cpu_model,
        report.environment.memory_total_mib,
        report.environment.rustc_version,
        report.config.concurrency,
        report.config.runs,
    ));

    out.push_str("### Medians\n\n");
    out.push_str("| Metric | Median |\n| --- | --- |\n");
    out.push_str(&format!(
        "| Ingest throughput | {:.1} req/s |\n",
        report.medians.ingest_req_per_sec
    ));
    out.push_str(&format!(
        "| Ingest latency p50 / p95 / p99 | {:.2} ms / {:.2} ms / {:.2} ms |\n",
        report.medians.ingest_p50_ms, report.medians.ingest_p95_ms, report.medians.ingest_p99_ms
    ));
    out.push_str(&format!(
        "| End-to-end delivery throughput | {:.1} deliveries/s |\n",
        report.medians.e2e_deliveries_per_sec
    ));
    out.push_str(&format!(
        "| Chaos phase elapsed (30% fail, zero lost) | {:.2} s (passed: `{}`) |\n\n",
        report.medians.chaos_elapsed_secs, report.medians.all_chaos_invariants_passed
    ));

    out.push_str("### Per-Run Details\n\n");
    out.push_str("#### Phase 1: Ingest\n\n");
    out.push_str("| Run | Requests | Succeeded | 429 | Errors | Elapsed (s) | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n");
    for r in &report.ingest_runs {
        out.push_str(&format!(
            "| {} | {} | {} | {} | {} | {:.2} | {:.1} | {:.2} | {:.2} | {:.2} |\n",
            r.run,
            r.requests,
            r.succeeded,
            r.rate_limited,
            r.errors,
            r.elapsed_secs,
            r.req_per_sec,
            r.p50_ms,
            r.p95_ms,
            r.p99_ms
        ));
    }

    out.push_str("\n#### Phase 2: End-to-End Delivery (In-Process Counting Receiver)\n\n");
    out.push_str("| Run | Events | Delivered | In-Process Hits | Elapsed (s) | Throughput (del/s) |\n| --- | ---: | ---: | ---: | ---: | ---: |\n");
    for r in &report.e2e_runs {
        out.push_str(&format!(
            "| {} | {} | {} | {} | {:.2} | {:.1} |\n",
            r.run,
            r.events,
            r.delivered,
            r.received_in_process,
            r.elapsed_secs,
            r.deliveries_per_sec
        ));
    }

    out.push_str("\n#### Phase 3: Chaos Invariant (30% Failure Rate)\n\n");
    out.push_str("| Run | Events | Succeeded | Dead | Lost | Elapsed (s) | Invariant |\n| --- | ---: | ---: | ---: | ---: | ---: | --- |\n");
    for r in &report.chaos_runs {
        out.push_str(&format!(
            "| {} | {} | {} | {} | {} | {:.2} | {} |\n",
            r.run,
            r.events,
            r.succeeded,
            r.dead,
            r.lost,
            r.elapsed_secs,
            if r.invariant_passed { "PASS" } else { "FAIL" }
        ));
    }

    out
}

fn env_first(env_map: &HashMap<String, String>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| env_map.get(*k).map(|v| v.trim().to_string()))
        .filter(|v| !v.is_empty())
}

fn env_parse_usize(
    env_map: &HashMap<String, String>,
    keys: &[&str],
    default: usize,
) -> Result<usize, Box<dyn std::error::Error>> {
    match env_first(env_map, keys) {
        Some(raw) => Ok(raw.parse::<usize>()?),
        None => Ok(default),
    }
}

fn parse_args_from(
    raw: &[String],
    env_map: &HashMap<String, String>,
) -> Result<BenchArgs, Box<dyn std::error::Error>> {
    let mut base_url = env_first(env_map, &["BASE_URL", "HOOKRELAY_URL"])
        .unwrap_or_else(|| "http://localhost:8080".to_string())
        .trim_end_matches('/')
        .to_string();
    let mut receiver_url = env_first(env_map, &["RECEIVER_URL", "CHAOS_RECEIVER_URL"])
        .unwrap_or_else(|| "http://localhost:9000".to_string())
        .trim_end_matches('/')
        .to_string();
    let mut target_base_url = env_first(env_map, &["TARGET_URL", "CHAOS_TARGET_URL"])
        .map(|s| s.trim_end_matches('/').to_string());
    let mut in_process_bind =
        env_first(env_map, &["BENCH_INPROCESS_BIND"]).unwrap_or_else(|| "127.0.0.1:0".to_string());
    let mut in_process_host =
        env_first(env_map, &["BENCH_INPROCESS_HOST"]).unwrap_or_else(|| "localhost".to_string());
    let mut api_key = env_first(env_map, &["BENCH_API_KEY", "HOOKRELAY_API_KEY"]);
    let mut ingest_requests =
        env_parse_usize(env_map, &["INGEST_REQUESTS", "BENCH_INGEST_REQUESTS"], 1000)?;
    let mut e2e_events = env_parse_usize(env_map, &["E2E_EVENTS", "BENCH_E2E_EVENTS"], 300)?;
    let mut chaos_events = env_parse_usize(env_map, &["CHAOS_EVENTS", "BENCH_CHAOS_EVENTS"], 100)?;
    let mut concurrency = env_parse_usize(env_map, &["CONCURRENCY", "BENCH_CONCURRENCY"], 16)?;
    let mut runs = env_parse_usize(env_map, &["BENCH_RUNS", "RUNS"], 3)?;
    let mut json_out = env_first(env_map, &["BENCH_JSON_OUT"]).map(PathBuf::from);
    let mut md_out = env_first(env_map, &["BENCH_MD_OUT"]).map(PathBuf::from);

    let mut i = 0;
    while i < raw.len() {
        let key = &raw[i];
        let val = raw
            .get(i + 1)
            .ok_or_else(|| format!("missing value for {key}"))?;
        match key.as_str() {
            "--base-url" => base_url = val.trim_end_matches('/').to_string(),
            "--receiver-url" => receiver_url = val.trim_end_matches('/').to_string(),
            "--target-url" => target_base_url = Some(val.trim_end_matches('/').to_string()),
            "--in-process-bind" => in_process_bind = val.clone(),
            "--in-process-host" => in_process_host = val.clone(),
            "--api-key" => api_key = Some(val.clone()),
            "--ingest-requests" => ingest_requests = val.parse()?,
            "--e2e-events" => e2e_events = val.parse()?,
            "--chaos-events" => chaos_events = val.parse()?,
            "--concurrency" => concurrency = val.parse()?,
            "--runs" => runs = val.parse()?,
            "--json-out" => json_out = Some(PathBuf::from(val)),
            "--md-out" => md_out = Some(PathBuf::from(val)),
            other => return Err(format!("unknown argument {other}").into()),
        }
        i += 2;
    }

    let api_key = api_key.ok_or("missing --api-key (or BENCH_API_KEY / HOOKRELAY_API_KEY)")?;
    let target_base_url = target_base_url.unwrap_or_else(|| receiver_url.clone());

    Ok(BenchArgs {
        base_url,
        receiver_url,
        target_base_url,
        in_process_bind,
        in_process_host,
        api_key,
        ingest_requests: ingest_requests.max(1),
        e2e_events: e2e_events.max(1),
        chaos_events: chaos_events.max(1),
        concurrency: concurrency.max(1),
        runs: runs.max(1),
        json_out,
        md_out,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn median_and_percentiles_handle_empty_single_odd_and_even_samples() {
        assert_eq!(median_of(vec![]), 0.0);
        assert_eq!(median_of(vec![42.0]), 42.0);
        assert_eq!(median_of(vec![30.0, 10.0, 20.0]), 20.0);
        assert_eq!(median_of(vec![40.0, 10.0, 20.0, 30.0]), 25.0);

        assert_eq!(percentile_ms(&[], 0.95), 0.0);
        assert_eq!(percentile_ms(&[2500], 0.99), 2.5);
        let samples = vec![1000, 2000, 3000, 4000, 10_000];
        assert_eq!(percentile_ms(&samples, 0.50), 3.0);
        assert_eq!(percentile_ms(&samples, 0.99), 10.0);
    }

    #[test]
    fn chaos_invariant_detects_pass_loss_in_flight_and_overflow() {
        let ok = EndpointDeliveryCounts {
            succeeded: 72,
            dead: 28,
            blocked: 0,
            in_flight: 0,
        };
        assert_eq!(
            evaluate_chaos_invariant(100, &ok),
            ChaosInvariantCheck {
                terminal: 100,
                lost: 0,
                passed: true,
            }
        );

        let lost_deliveries = EndpointDeliveryCounts {
            succeeded: 70,
            dead: 27,
            blocked: 0,
            in_flight: 0,
        };
        assert_eq!(
            evaluate_chaos_invariant(100, &lost_deliveries),
            ChaosInvariantCheck {
                terminal: 97,
                lost: 3,
                passed: false,
            }
        );

        let still_in_flight = EndpointDeliveryCounts {
            succeeded: 72,
            dead: 28,
            blocked: 0,
            in_flight: 1,
        };
        assert!(!evaluate_chaos_invariant(100, &still_in_flight).passed);

        let unexpected_extra = EndpointDeliveryCounts {
            succeeded: 73,
            dead: 28,
            blocked: 0,
            in_flight: 0,
        };
        assert!(!evaluate_chaos_invariant(100, &unexpected_extra).passed);
    }

    #[test]
    fn parse_args_from_supports_env_vars_and_cli_overrides() {
        let mut env_map = HashMap::new();
        env_map.insert(
            "BASE_URL".to_string(),
            "http://127.0.0.1:18080/".to_string(),
        );
        env_map.insert(
            "BENCH_API_KEY".to_string(),
            "hrk_env12345_secret".to_string(),
        );
        env_map.insert("CONCURRENCY".to_string(), "8".to_string());
        env_map.insert("INGEST_REQUESTS".to_string(), "250".to_string());
        env_map.insert("E2E_EVENTS".to_string(), "75".to_string());
        env_map.insert("CHAOS_EVENTS".to_string(), "40".to_string());

        let from_env = parse_args_from(&[], &env_map).expect("parse from env");
        assert_eq!(from_env.base_url, "http://127.0.0.1:18080");
        assert_eq!(from_env.api_key, "hrk_env12345_secret");
        assert_eq!(from_env.concurrency, 8);
        assert_eq!(from_env.ingest_requests, 250);
        assert_eq!(from_env.e2e_events, 75);
        assert_eq!(from_env.chaos_events, 40);
        assert_eq!(from_env.runs, 3);

        let cli = vec![
            "--concurrency".to_string(),
            "32".to_string(),
            "--runs".to_string(),
            "1".to_string(),
            "--api-key".to_string(),
            "hrk_cli12345_secret".to_string(),
        ];
        let overridden = parse_args_from(&cli, &env_map).expect("cli overrides env");
        assert_eq!(overridden.concurrency, 32);
        assert_eq!(overridden.runs, 1);
        assert_eq!(overridden.api_key, "hrk_cli12345_secret");
        assert_eq!(overridden.ingest_requests, 250);
    }

    #[tokio::test]
    async fn in_process_counting_receiver_handles_concurrent_and_keepalive_requests() {
        let (addr, count, shutdown_tx) = start_in_process_counting_receiver("127.0.0.1:0")
            .await
            .expect("bind in-process receiver");
        let url = format!("http://127.0.0.1:{}/hook", addr.port());
        let client = Client::new();

        let mut handles = Vec::new();
        for i in 0..25 {
            let client = client.clone();
            let url = url.clone();
            handles.push(tokio::spawn(async move {
                let resp = client
                    .post(&url)
                    .json(&json!({ "seq": i }))
                    .send()
                    .await
                    .expect("send request");
                assert_eq!(resp.status().as_u16(), 200);
            }));
        }
        for h in handles {
            h.await.expect("join");
        }
        assert_eq!(count.load(Ordering::Acquire), 25);
        let _ = shutdown_tx.send(true);
    }

    #[test]
    fn render_markdown_contains_environment_medians_and_three_phases() {
        let report = BenchmarkReport {
            environment: EnvironmentInfo {
                generated_at: Utc::now(),
                os: "linux".to_string(),
                arch: "x86_64".to_string(),
                cpu_cores: 8,
                cpu_model: "Test CPU".to_string(),
                memory_total_mib: 16384,
                rustc_version: "rustc 1.90.0".to_string(),
                git_commit: "abc1234".to_string(),
            },
            config: BenchmarkConfigSummary {
                base_url: "http://localhost:8080".to_string(),
                receiver_url: "http://localhost:9000".to_string(),
                target_base_url: "http://localhost:9000".to_string(),
                in_process_bind: "127.0.0.1:0".to_string(),
                in_process_host: "localhost".to_string(),
                ingest_requests: 100,
                e2e_events: 50,
                chaos_events: 20,
                concurrency: 8,
                runs: 3,
            },
            ingest_runs: vec![IngestRunResult {
                run: 1,
                requests: 100,
                succeeded: 100,
                rate_limited: 0,
                errors: 0,
                elapsed_secs: 0.1,
                req_per_sec: 1000.0,
                p50_ms: 1.0,
                p95_ms: 2.0,
                p99_ms: 3.0,
            }],
            e2e_runs: vec![E2eRunResult {
                run: 1,
                events: 50,
                delivered: 50,
                received_in_process: 50,
                elapsed_secs: 0.2,
                deliveries_per_sec: 250.0,
            }],
            chaos_runs: vec![ChaosRunResult {
                run: 1,
                events: 20,
                succeeded: 19,
                dead: 1,
                other_terminal: 0,
                lost: 0,
                invariant_passed: true,
                elapsed_secs: 1.5,
            }],
            medians: MedianSummary {
                ingest_req_per_sec: 1000.0,
                ingest_p50_ms: 1.0,
                ingest_p95_ms: 2.0,
                ingest_p99_ms: 3.0,
                e2e_deliveries_per_sec: 250.0,
                chaos_elapsed_secs: 1.5,
                all_chaos_invariants_passed: true,
            },
        };

        let md = render_markdown(&report);
        assert!(md.contains("## Benchmark Run Summary"));
        assert!(md.contains("Test CPU"));
        assert!(md.contains("Phase 1: Ingest"));
        assert!(md.contains("Phase 2: End-to-End Delivery (In-Process Counting Receiver)"));
        assert!(md.contains("Phase 3: Chaos Invariant"));
        assert!(md.contains("| 1 | 20 | 19 | 1 | 0 | 1.50 | PASS |"));
    }
}
