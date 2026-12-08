use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use reqwest::Client;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use uuid::Uuid;

#[derive(Debug, Clone)]
struct BenchArgs {
    base_url: String,
    receiver_url: String,
    target_base_url: String,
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
    let args = parse_args()?;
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
            "GET /v1/me failed with HTTP {} (check --api-key)",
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
            "receiver {}/received returned HTTP {}",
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
            "[run {run_idx}/{}] Phase 2: End-to-End ({} events)...",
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
                "chaos invariant violated in run {run_idx}: {} lost deliveries",
                chaos.lost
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

async fn run_e2e_phase(
    client: &Client,
    args: &BenchArgs,
    run: usize,
) -> Result<E2eRunResult, Box<dyn std::error::Error>> {
    let suffix = Uuid::new_v4().simple().to_string();
    let recv_name = format!("bench-e2e-r{run}-{}", &suffix[..8]);
    let event_type = format!("bench.e2e.r{run}.{}", &suffix[..8]);

    configure_receiver(client, &args.receiver_url, &recv_name, 0.0, 500).await?;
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
        args.e2e_events,
        args.concurrency,
    )
    .await?;

    let counts = wait_for_endpoint_terminal(
        client,
        &args.base_url,
        &args.api_key,
        &endpoint_id,
        args.e2e_events,
        Duration::from_secs(120),
    )
    .await?;
    let elapsed_secs = started.elapsed().as_secs_f64();

    if counts.succeeded != args.e2e_events {
        return Err(format!(
            "e2e phase expected {} succeeded deliveries, got {:?}",
            args.e2e_events, counts
        )
        .into());
    }

    Ok(E2eRunResult {
        run,
        events: args.e2e_events,
        delivered: counts.succeeded,
        elapsed_secs,
        deliveries_per_sec: counts.succeeded as f64 / elapsed_secs.max(0.001),
    })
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

    let terminal = counts.succeeded + counts.dead + counts.blocked;
    let lost = args.chaos_events.saturating_sub(terminal);
    let invariant_passed = terminal == args.chaos_events && counts.in_flight == 0;

    Ok(ChaosRunResult {
        run,
        events: args.chaos_events,
        succeeded: counts.succeeded,
        dead: counts.dead,
        other_terminal: counts.blocked,
        lost,
        invariant_passed,
        elapsed_secs,
    })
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

#[derive(Debug, Default)]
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

    out.push_str("\n#### Phase 2: End-to-End Delivery\n\n");
    out.push_str("| Run | Events | Delivered | Elapsed (s) | Throughput (del/s) |\n| --- | ---: | ---: | ---: | ---: |\n");
    for r in &report.e2e_runs {
        out.push_str(&format!(
            "| {} | {} | {} | {:.2} | {:.1} |\n",
            r.run, r.events, r.delivered, r.elapsed_secs, r.deliveries_per_sec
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

fn parse_args() -> Result<BenchArgs, Box<dyn std::error::Error>> {
    let raw: Vec<String> = env::args().skip(1).collect();
    if raw.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "usage: hookrelay-bench --api-key <hrk_...> [--base-url URL] [--receiver-url URL] [--target-url URL] [--ingest-requests N] [--e2e-events N] [--chaos-events N] [--concurrency N] [--runs N] [--json-out PATH] [--md-out PATH]"
        );
        std::process::exit(0);
    }

    let mut base_url = "http://localhost:8080".to_string();
    let mut receiver_url = "http://localhost:9000".to_string();
    let mut target_base_url: Option<String> = None;
    let mut api_key = env::var("HOOKRELAY_API_KEY").ok();
    let mut ingest_requests = 1000usize;
    let mut e2e_events = 300usize;
    let mut chaos_events = 100usize;
    let mut concurrency = 16usize;
    let mut runs = 3usize;
    let mut json_out = None;
    let mut md_out = None;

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

    let api_key = api_key.ok_or("missing --api-key (or HOOKRELAY_API_KEY)")?;
    let target_base_url = target_base_url.unwrap_or_else(|| receiver_url.clone());

    Ok(BenchArgs {
        base_url,
        receiver_url,
        target_base_url,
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
    fn median_and_percentiles_handle_odd_and_even_samples() {
        assert_eq!(median_of(vec![30.0, 10.0, 20.0]), 20.0);
        assert_eq!(median_of(vec![40.0, 10.0, 20.0, 30.0]), 25.0);
        let samples = vec![1000, 2000, 3000, 4000, 10_000];
        assert_eq!(percentile_ms(&samples, 0.50), 3.0);
        assert_eq!(percentile_ms(&samples, 0.99), 10.0);
    }
}
