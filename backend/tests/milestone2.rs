use std::collections::BTreeSet;
use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use axum::Router;
use axum::http::header::AUTHORIZATION;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::routing::post;
use chrono::Utc;
use redis::AsyncCommands as _;
use reqwest::Client;
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpListener;
use tokio::sync::watch;
use uuid::Uuid;

use hookrelay::config::{CircuitBreakerConfig, SsrfConfig};
use hookrelay::services::auth::create_tenant_with_key;
use hookrelay::services::retry::{RetryPolicy, RetryRng};
use hookrelay::services::sse::SseHub;
use hookrelay::services::ssrf::{DnsLookup, SsrfGuard};
use hookrelay::services::worker::{RngFactory, WorkerConfig, run_worker};
use hookrelay::{AppState, build_app};

struct StubTestDns;

impl DnsLookup for StubTestDns {
    fn lookup<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = io::Result<Vec<SocketAddr>>> + Send + 'a>> {
        Box::pin(async move {
            let ip: IpAddr = match host {
                "example.com" => "93.184.216.34".parse().unwrap(),
                "localhost" => "127.0.0.1".parse().unwrap(),
                _ => return Err(io::Error::new(io::ErrorKind::NotFound, "unknown host")),
            };
            Ok(vec![SocketAddr::new(ip, port)])
        })
    }
}

struct IsolatedDb {
    pool: PgPool,
    schema: String,
    admin_url: String,
    tenant_id: Uuid,
    api_key: String,
}

impl IsolatedDb {
    async fn new() -> Self {
        let database_url = std::env::var("DATABASE_URL").unwrap_or_else(|_| {
            "postgres://hookrelay:hookrelay@localhost:5432/hookrelay".to_string()
        });
        let schema = format!("test_m2_{}", Uuid::new_v4().simple());

        let admin_pool = PgPoolOptions::new()
            .max_connections(2)
            .acquire_timeout(Duration::from_secs(5))
            .connect(&database_url)
            .await
            .expect("connect to Postgres admin pool");
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!("CREATE SCHEMA {schema}")))
            .execute(&admin_pool)
            .await
            .expect("create isolated test schema");
        admin_pool.close().await;

        let schema_clone = schema.clone();
        let pool = PgPoolOptions::new()
            .max_connections(25)
            .acquire_timeout(Duration::from_secs(5))
            .after_connect(move |conn, _meta| {
                let schema_name = schema_clone.clone();
                Box::pin(async move {
                    sqlx::query("SELECT set_config('search_path', $1, false)")
                        .bind(&schema_name)
                        .execute(&mut *conn)
                        .await?;
                    Ok(())
                })
            })
            .connect(&database_url)
            .await
            .expect("connect to isolated schema pool");

        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .expect("run migrations in isolated schema");

        let provisioned = create_tenant_with_key(&pool, "m2-test", "default")
            .await
            .expect("provision test tenant");

        Self {
            pool,
            schema,
            admin_url: database_url,
            tenant_id: provisioned.tenant_id,
            api_key: provisioned.key,
        }
    }

    fn authed_client(&self) -> Client {
        let mut headers = HeaderMap::new();
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", self.api_key)).expect("auth header"),
        );
        Client::builder()
            .default_headers(headers)
            .build()
            .expect("authed client")
    }

    async fn cleanup(self) {
        self.pool.close().await;
        if let Ok(admin_pool) = PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(Duration::from_secs(5))
            .connect(&self.admin_url)
            .await
        {
            let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "DROP SCHEMA IF EXISTS {} CASCADE",
                self.schema
            )))
            .execute(&admin_pool)
            .await;
            admin_pool.close().await;
        }
    }
}

struct MinDelayRng;
impl RetryRng for MinDelayRng {
    fn gen_range_inclusive(&mut self, low: u64, _high: u64) -> u64 {
        low
    }
}

fn min_rng_factory() -> RngFactory {
    Arc::new(|| Box::new(MinDelayRng))
}

async fn start_api(
    pool: PgPool,
    redis_url: &str,
) -> (String, AppState, tokio::task::JoinHandle<()>) {
    let ssrf = Arc::new(SsrfGuard::with_lookup(
        SsrfConfig {
            allow_private_targets: true,
            ..SsrfConfig::default()
        },
        Arc::new(StubTestDns),
    ));
    let state = AppState::with_settings(
        pool,
        redis_url,
        ssrf,
        CircuitBreakerConfig::default(),
        SseHub::default(),
        10_000,
        None,
    )
    .expect("build AppState");
    let app = build_app(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), state, server)
}

async fn register_endpoint(client: &Client, base: &str, url: &str) -> Uuid {
    let resp = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": url, "timeout_ms": 5000 }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CREATED);
    let body: Value = resp.json().await.unwrap();
    Uuid::parse_str(body["id"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn retries_dead_letter_replay_and_bulk_replay_flow() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, state, server) = start_api(db.pool.clone(), &redis_url).await;

    let should_fail = Arc::new(AtomicBool::new(true));
    let hits = Arc::new(AtomicUsize::new(0));
    let fail_flag = Arc::clone(&should_fail);
    let hits_clone = Arc::clone(&hits);

    let mock_app = Router::new().route(
        "/hook",
        post(move || {
            let fail = Arc::clone(&fail_flag);
            let h = Arc::clone(&hits_clone);
            async move {
                h.fetch_add(1, Ordering::SeqCst);
                if fail.load(Ordering::SeqCst) {
                    (StatusCode::SERVICE_UNAVAILABLE, "chaos-down").into_response()
                } else {
                    (StatusCode::OK, "chaos-ok").into_response()
                }
            }
        }),
    );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    // Fast deterministic worker: 1s min jitter via MinDelayRng, schedule [1, 1], max_attempts lowered to 3.
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(50),
        60,
        RetryPolicy::new(vec![1, 1], 60),
    )
    .with_rng_factory(min_rng_factory());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let client = db.authed_client();
    let ep_id = register_endpoint(&client, &base, &format!("http://{mock_addr}/hook")).await;

    let ev_resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "order.created", "data": { "id": 1 } }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_resp.status(), StatusCode::ACCEPTED);
    let ev_body: Value = ev_resp.json().await.unwrap();
    let delivery_id = Uuid::parse_str(ev_body["deliveries"][0]["id"].as_str().unwrap()).unwrap();
    let event_id = Uuid::parse_str(ev_body["event"]["id"].as_str().unwrap()).unwrap();

    // Lower max_attempts to 3 so the delivery reaches 'dead' in ~2s instead of 20h.
    sqlx::query("UPDATE deliveries SET max_attempts = 3 WHERE id = $1")
        .bind(delivery_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // Cannot replay before dead -> 409 invalid_state (if checked early) or wait for dead.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        let d: Value = client
            .get(format!("{base}/v1/deliveries/{delivery_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d["state"] == "dead" {
            assert_eq!(d["attempt_count"], 3);
            assert_eq!(d["last_error_class"], "http_5xx");
            assert_eq!(d["next_attempt_at"], Value::Null);
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "delivery did not reach dead in time: {d}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Attempt history must have 3 attempts; attempts 1 & 2 have next_retry_at, attempt 3 has null.
    let attempts_before: Value = client
        .get(format!("{base}/v1/deliveries/{delivery_id}/attempts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let arr = attempts_before["data"].as_array().unwrap();
    assert_eq!(arr.len(), 3);
    assert!(arr[0]["next_retry_at"].is_string());
    assert!(arr[1]["next_retry_at"].is_string());
    assert_eq!(arr[2]["next_retry_at"], Value::Null);

    // Verify /v1/stats counts dead=1.
    let stats_dead: Value = client
        .get(format!("{base}/v1/stats"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stats_dead["deliveries"]["dead"], 1);
    assert_eq!(stats_dead["oldest_pending_age_secs"], Value::Null);

    // Flip receiver to healthy, then replay single delivery.
    should_fail.store(false, Ordering::SeqCst);
    let replay_resp = client
        .post(format!("{base}/v1/deliveries/{delivery_id}/replay"))
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp.status(), StatusCode::OK);
    let replayed: Value = replay_resp.json().await.unwrap();
    assert_eq!(replayed["state"], "pending");
    assert_eq!(replayed["attempt_count"], 3);
    assert_eq!(replayed["max_attempts"], 11); // 3 + default 8

    // Wait for worker to deliver attempt #4 and mark succeeded.
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let d: Value = client
            .get(format!("{base}/v1/deliveries/{delivery_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d["state"] == "succeeded" {
            assert_eq!(d["attempt_count"], 4);
            assert_eq!(d["last_error_class"], "none");
            assert_eq!(d["last_http_status"], 200);
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline2,
            "replayed delivery did not succeed: {d}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Attempt history preserved (4 total attempts: 3 failed + 1 succeeded).
    let attempts_after: Value = client
        .get(format!("{base}/v1/deliveries/{delivery_id}/attempts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(attempts_after["data"].as_array().unwrap().len(), 4);

    // Replaying a succeeded delivery returns 409 invalid_state; unknown returns 404.
    let invalid_replay = client
        .post(format!("{base}/v1/deliveries/{delivery_id}/replay"))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_replay.status(), StatusCode::CONFLICT);
    let inv_body: Value = invalid_replay.json().await.unwrap();
    assert_eq!(inv_body["error"]["code"], "invalid_state");

    let missing_replay = client
        .post(format!("{base}/v1/deliveries/{}/replay", Uuid::new_v4()))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_replay.status(), StatusCode::NOT_FOUND);

    // Test bulk replay filters with two synthetic dead deliveries.
    let other_ep = register_endpoint(&client, &base, &format!("http://{mock_addr}/hook")).await;
    let d_match = Uuid::new_v4();
    let d_other = Uuid::new_v4();
    for (did, eid) in [(d_match, ep_id), (d_other, other_ep)] {
        sqlx::query(
            "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, last_error_class) \
             VALUES ($1, $2, $3, $4, 'dead', 8, 8, 'http_5xx')",
        )
        .bind(did)
        .bind(db.tenant_id)
        .bind(event_id)
        .bind(eid)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let bulk_resp = client
        .post(format!("{base}/v1/deliveries/replay"))
        .json(&json!({
            "endpoint_id": ep_id,
            "event_id": event_id,
            "created_since": (Utc::now() - chrono::Duration::minutes(5)).to_rfc3339()
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bulk_resp.status(), StatusCode::OK);
    let bulk_body: Value = bulk_resp.json().await.unwrap();
    assert_eq!(bulk_body["replayed"], 1);

    // Wait for d_match to be delivered while d_other remains dead.
    let deadline3 = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let dm: Value = client
            .get(format!("{base}/v1/deliveries/{d_match}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if dm["state"] == "succeeded" {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline3);
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let do_val: Value = client
        .get(format!("{base}/v1/deliveries/{d_other}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(do_val["state"], "dead");

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn fifty_concurrent_identical_idempotency_requests_create_exactly_one_event() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, _state, server) = start_api(db.pool.clone(), &redis_url).await;
    let client = db.authed_client();

    register_endpoint(&client, &base, "https://example.com/hook").await;

    let idem_key = format!("idem-concurrent-{}", Uuid::new_v4());
    let mut handles = Vec::with_capacity(50);

    for idx in 0..50 {
        let c = client.clone();
        let url = format!("{base}/v1/events");
        let k = idem_key.clone();
        // Alternate key order to also test canonical JSON hashing under concurrency.
        let body = if idx % 2 == 0 {
            r#"{"type":"order.created","data":{"b":2,"a":1}}"#.to_string()
        } else {
            r#"{ "data": { "a": 1, "b": 2 }, "type": "order.created" }"#.to_string()
        };
        handles.push(tokio::spawn(async move {
            let resp = c
                .post(url)
                .header("content-type", "application/json")
                .header("Idempotency-Key", k)
                .body(body)
                .send()
                .await
                .unwrap();
            let status = resp.status();
            let replayed_hdr = resp
                .headers()
                .get("idempotent-replayed")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let json: Value = resp.json().await.unwrap();
            (status, replayed_hdr, json)
        }));
    }

    let mut accepted_count = 0usize;
    let mut replayed_count = 0usize;
    let mut event_ids = BTreeSet::new();

    for h in handles {
        let (status, replayed_hdr, json) = h.await.unwrap();
        let ev_id = json["event"]["id"].as_str().unwrap().to_string();
        event_ids.insert(ev_id);
        assert_eq!(json["deliveries"].as_array().unwrap().len(), 1);
        if status == StatusCode::ACCEPTED {
            accepted_count += 1;
            assert_eq!(replayed_hdr, None);
        } else {
            assert_eq!(status, StatusCode::OK);
            assert_eq!(replayed_hdr.as_deref(), Some("true"));
            replayed_count += 1;
        }
    }

    assert_eq!(accepted_count, 1);
    assert_eq!(replayed_count, 49);
    assert_eq!(event_ids.len(), 1);

    let db_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM events WHERE idempotency_key = $1")
            .bind(&idem_key)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(db_count, 1);

    // Same key with different body returns 409 idempotency_conflict.
    let conflict = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", &idem_key)
        .json(&json!({ "type": "order.created", "data": { "a": 999, "b": 2 } }))
        .send()
        .await
        .unwrap();
    assert_eq!(conflict.status(), StatusCode::CONFLICT);
    let conflict_body: Value = conflict.json().await.unwrap();
    assert_eq!(conflict_body["error"]["code"], "idempotency_conflict");

    // Invalid Idempotency-Key returns 422.
    let bad_key = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", "")
        .json(&json!({ "type": "order.created", "data": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_key.status(), StatusCode::UNPROCESSABLE_ENTITY);

    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn kill_worker_mid_delivery_loses_nothing_via_lease_recovery() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, state, server) = start_api(db.pool.clone(), &redis_url).await;

    let hit_count = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hit_count);
    let mock_app = Router::new().route(
        "/slow-then-fast",
        post(move || {
            let h = Arc::clone(&hits_clone);
            async move {
                let n = h.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    // First attempt stalls longer than worker lease / kill timing.
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                (StatusCode::OK, "recovered")
            }
        }),
    );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let client = db.authed_client();
    register_endpoint(
        &client,
        &base,
        &format!("http://{mock_addr}/slow-then-fast"),
    )
    .await;

    // Start worker #1 with a 1-second lease for crash-recovery testing.
    let (_shutdown_tx1, shutdown_rx1) = watch::channel(false);
    let worker1_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(50),
        1,
        RetryPolicy::new(vec![1], 10),
    );
    let worker1 = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker1_cfg,
        shutdown_rx1,
    ));

    let ev_resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "crash.test", "data": { "ok": true } }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_resp.status(), StatusCode::ACCEPTED);
    let ev_body: Value = ev_resp.json().await.unwrap();
    let event_id = Uuid::parse_str(ev_body["event"]["id"].as_str().unwrap()).unwrap();
    let delivery_id = Uuid::parse_str(ev_body["deliveries"][0]["id"].as_str().unwrap()).unwrap();

    // Wait until worker #1 has claimed it ('delivering') and started the HTTP request.
    let claim_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let d: Value = client
            .get(format!("{base}/v1/deliveries/{delivery_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d["state"] == "delivering" && hit_count.load(Ordering::SeqCst) >= 1 {
            break;
        }
        assert!(tokio::time::Instant::now() < claim_deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Kill worker #1 mid-delivery!
    worker1.abort();
    let _ = worker1.await;

    // Wait for the 1s lease to expire, then start worker #2.
    tokio::time::sleep(Duration::from_millis(1150)).await;

    let (shutdown_tx2, shutdown_rx2) = watch::channel(false);
    let worker2_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(50),
        60,
        RetryPolicy::new(vec![1], 10),
    );
    let worker2 = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker2_cfg,
        shutdown_rx2,
    ));

    let recover_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let d: Value = client
            .get(format!("{base}/v1/deliveries/{delivery_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d["state"] == "succeeded" {
            assert_eq!(d["attempt_count"], 1);
            assert_eq!(d["last_http_status"], 200);
            break;
        }
        assert!(
            tokio::time::Instant::now() < recover_deadline,
            "worker2 did not recover expired lease delivery: {d}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Verify no lost event and no phantom attempt from the killed worker.
    let ev_check = client
        .get(format!("{base}/v1/events/{event_id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_check.status(), StatusCode::OK);
    let ev_json: Value = ev_check.json().await.unwrap();
    assert_eq!(ev_json["id"], event_id.to_string());

    let attempts: Value = client
        .get(format!("{base}/v1/deliveries/{delivery_id}/attempts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let attempt_arr = attempts["data"].as_array().unwrap();
    assert_eq!(
        attempt_arr.len(),
        1,
        "expected exactly 1 persisted attempt (no phantom attempt), got {attempt_arr:?}"
    );
    assert_eq!(attempt_arr[0]["attempt_no"], 1);
    assert_eq!(attempt_arr[0]["http_status"], 200);
    assert_eq!(attempt_arr[0]["error_class"], "none");
    assert_eq!(hit_count.load(Ordering::SeqCst), 2);

    let _ = shutdown_tx2.send(true);
    let _ = worker2.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn redis_down_and_flushed_loses_nothing() {
    let db = IsolatedDb::new().await;

    // Part A: Redis completely unreachable -> Postgres polling delivers everything.
    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);
    let dead_redis_url = format!("redis://127.0.0.1:{closed_port}");

    let (base, state, server) = start_api(db.pool.clone(), &dead_redis_url).await;

    let mock_app = Router::new().route("/ok", post(|| async { (StatusCode::OK, "ok") }));
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        WorkerConfig::new(
            4,
            Duration::from_millis(80),
            60,
            RetryPolicy::new(vec![1], 10),
        ),
        shutdown_rx,
    ));

    let client = db.authed_client();
    let hz: Value = client
        .get(format!("{base}/healthz"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        hz,
        json!({
            "status": "ok",
            "redis": "down",
            "version": env!("CARGO_PKG_VERSION"),
        })
    );

    register_endpoint(&client, &base, &format!("http://{mock_addr}/ok")).await;
    let ev: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "redis.down", "data": { "ok": true } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del_id = ev["deliveries"][0]["id"].as_str().unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let d: Value = client
            .get(format!("{base}/v1/deliveries/{del_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d["state"] == "succeeded" {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    server.abort();

    // Part B: If real Redis is reachable, FLUSHALL mid-run loses nothing across multiple events.
    let live_redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    if let Ok(r_client) = redis::Client::open(live_redis_url.as_str())
        && let Ok(mut conn) = r_client.get_multiplexed_async_connection().await
    {
        let _: Result<String, _> = conn.flushall().await;

        let (base2, state2, server2) = start_api(db.pool.clone(), &live_redis_url).await;
        let (shutdown_tx2, shutdown_rx2) = watch::channel(false);
        let worker2 = tokio::spawn(run_worker(
            db.pool.clone(),
            state2.http.clone(),
            state2.redis.clone(),
            WorkerConfig::new(
                4,
                Duration::from_millis(80),
                60,
                RetryPolicy::new(vec![1], 10),
            ),
            shutdown_rx2,
        ));

        let mut flushed_del_ids = Vec::new();
        for idx in 0..3 {
            let ev2: Value = client
                .post(format!("{base2}/v1/events"))
                .json(&json!({ "type": "redis.flushed", "data": { "seq": idx } }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let _: Result<String, _> = conn.flushall().await;
            flushed_del_ids.push(ev2["deliveries"][0]["id"].as_str().unwrap().to_string());
        }

        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
        for del_id2 in flushed_del_ids {
            loop {
                let d: Value = client
                    .get(format!("{base2}/v1/deliveries/{del_id2}"))
                    .send()
                    .await
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                if d["state"] == "succeeded" {
                    break;
                }
                assert!(tokio::time::Instant::now() < deadline2);
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }

        let _ = shutdown_tx2.send(true);
        let _ = worker2.await;
        server2.abort();
    }

    // Part C: Redis dropping connections mid-run still completes deliveries via Postgres fallback.
    let drop_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let drop_addr = drop_listener.local_addr().unwrap();
    let drop_server = tokio::spawn(async move {
        while let Ok((stream, _)) = drop_listener.accept().await {
            drop(stream);
        }
    });
    let dropping_redis_url = format!("redis://{drop_addr}");
    let (base3, state3, server3) = start_api(db.pool.clone(), &dropping_redis_url).await;
    let (shutdown_tx3, shutdown_rx3) = watch::channel(false);
    let worker3 = tokio::spawn(run_worker(
        db.pool.clone(),
        state3.http.clone(),
        state3.redis.clone(),
        WorkerConfig::new(
            4,
            Duration::from_millis(60),
            60,
            RetryPolicy::new(vec![1], 10),
        ),
        shutdown_rx3,
    ));

    let ev3: Value = client
        .post(format!("{base3}/v1/events"))
        .json(&json!({ "type": "redis.dropped", "data": { "ok": true } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del_id3 = ev3["deliveries"][0]["id"].as_str().unwrap();

    let deadline3 = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let d: Value = client
            .get(format!("{base3}/v1/deliveries/{del_id3}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d["state"] == "succeeded" {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline3);
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let _ = shutdown_tx3.send(true);
    let _ = worker3.await;
    server3.abort();
    drop_server.abort();

    // Part D: Start with Redis up via a local TCP proxy, then kill the proxy mid-run.
    if let Ok(parsed_url) = reqwest::Url::parse(&live_redis_url.replace("redis://", "http://"))
        && let Some(host) = parsed_url.host_str()
    {
        let port = parsed_url.port().unwrap_or(6379);
        let target_addr = format!("{host}:{port}");
        if tokio::net::TcpStream::connect(&target_addr).await.is_ok() {
            let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let proxy_addr = proxy_listener.local_addr().unwrap();
            let (proxy_stop_tx, proxy_stop_rx) = watch::channel(false);
            let target_owned = target_addr.clone();
            let proxy_task = tokio::spawn(async move {
                let mut stop_rx = proxy_stop_rx;
                let mut conns = Vec::new();
                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => break,
                        accepted = proxy_listener.accept() => {
                            let Ok((mut client_sock, _)) = accepted else { break; };
                            let target = target_owned.clone();
                            let mut conn_stop = stop_rx.clone();
                            conns.push(tokio::spawn(async move {
                                if let Ok(mut upstream) = tokio::net::TcpStream::connect(&target).await {
                                    tokio::select! {
                                        _ = tokio::io::copy_bidirectional(&mut client_sock, &mut upstream) => {}
                                        _ = conn_stop.changed() => {}
                                    }
                                }
                            }));
                        }
                    }
                }
                for h in conns {
                    h.abort();
                }
            });

            let proxy_redis_url = format!("redis://{proxy_addr}");
            let (base4, state4, server4) = start_api(db.pool.clone(), &proxy_redis_url).await;
            let (shutdown_tx4, shutdown_rx4) = watch::channel(false);
            let worker4 = tokio::spawn(run_worker(
                db.pool.clone(),
                state4.http.clone(),
                state4.redis.clone(),
                WorkerConfig::new(
                    4,
                    Duration::from_millis(60),
                    60,
                    RetryPolicy::new(vec![1], 10),
                ),
                shutdown_rx4,
            ));

            let hz_up: Value = client
                .get(format!("{base4}/healthz"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(
                hz_up,
                json!({
                    "status": "ok",
                    "redis": "up",
                    "version": env!("CARGO_PKG_VERSION"),
                })
            );

            // Deliver first event while Redis is healthy.
            let ev4a: Value = client
                .post(format!("{base4}/v1/events"))
                .json(&json!({ "type": "redis.midrun.before_stop", "data": {} }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let del4a = ev4a["deliveries"][0]["id"].as_str().unwrap();

            // Immediately stop Redis mid-run and queue another event.
            let _ = proxy_stop_tx.send(true);
            let _ = proxy_task.await;

            let ev4b: Value = client
                .post(format!("{base4}/v1/events"))
                .json(&json!({ "type": "redis.midrun.after_stop", "data": {} }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let del4b = ev4b["deliveries"][0]["id"].as_str().unwrap();

            let hz_down: Value = client
                .get(format!("{base4}/healthz"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(
                hz_down,
                json!({
                    "status": "ok",
                    "redis": "down",
                    "version": env!("CARGO_PKG_VERSION"),
                })
            );

            let deadline4 = tokio::time::Instant::now() + Duration::from_secs(5);
            for did in [del4a, del4b] {
                loop {
                    let d: Value = client
                        .get(format!("{base4}/v1/deliveries/{did}"))
                        .send()
                        .await
                        .unwrap()
                        .json()
                        .await
                        .unwrap();
                    if d["state"] == "succeeded" {
                        break;
                    }
                    assert!(
                        tokio::time::Instant::now() < deadline4,
                        "mid-run Redis stop delivery {did} did not complete: {d}"
                    );
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }

            let _ = shutdown_tx4.send(true);
            let _ = worker4.await;
            server4.abort();
        }
    }

    mock_server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn graceful_shutdown_finishes_in_flight_delivery_before_exit() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, state, server) = start_api(db.pool.clone(), &redis_url).await;

    let started = Arc::new(AtomicBool::new(false));
    let started_clone = Arc::clone(&started);
    let mock_app = Router::new().route(
        "/inflight",
        post(move || {
            let s = Arc::clone(&started_clone);
            async move {
                s.store(true, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(300)).await;
                (StatusCode::OK, "finished-gracefully")
            }
        }),
    );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let client = db.authed_client();
    register_endpoint(&client, &base, &format!("http://{mock_addr}/inflight")).await;

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        WorkerConfig::new(
            4,
            Duration::from_millis(40),
            60,
            RetryPolicy::new(vec![1], 10),
        ),
        shutdown_rx,
    ));

    let ev: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "shutdown.test", "data": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del_id = ev["deliveries"][0]["id"].as_str().unwrap();

    // Wait until HTTP call has started, then signal shutdown immediately.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !started.load(Ordering::SeqCst) {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let _ = shutdown_tx.send(true);
    worker.await.expect("worker exits cleanly");

    let d: Value = client
        .get(format!("{base}/v1/deliveries/{del_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(d["state"], "succeeded");
    assert_eq!(d["attempt_count"], 1);

    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn retry_after_header_on_429_sets_bounded_next_retry_at_in_db() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, state, server) = start_api(db.pool.clone(), &redis_url).await;

    let mock_app = Router::new().route(
        "/rate-limited",
        post(|| async {
            (
                StatusCode::TOO_MANY_REQUESTS,
                [("retry-after", "30")],
                "slow down",
            )
        }),
    );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let client = db.authed_client();
    register_endpoint(&client, &base, &format!("http://{mock_addr}/rate-limited")).await;

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        2,
        Duration::from_millis(40),
        60,
        RetryPolicy::new(vec![5], 20), // cap = 20s, Retry-After = 30s -> capped at 20s
    )
    .with_rng_factory(min_rng_factory());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let ev: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "rate.limit", "data": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del_id = ev["deliveries"][0]["id"].as_str().unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let d: Value = loop {
        let cur: Value = client
            .get(format!("{base}/v1/deliveries/{del_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if cur["state"] == "retrying" {
            break cur;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(25)).await;
    };

    assert_eq!(d["last_http_status"], 429);
    let next_at = chrono::DateTime::parse_from_rfc3339(d["next_attempt_at"].as_str().unwrap())
        .unwrap()
        .with_timezone(&Utc);
    let delta_secs = (next_at - Utc::now()).num_seconds();
    assert!(
        (17..=21).contains(&delta_secs),
        "expected Retry-After capped at 20s, got delta {delta_secs}s"
    );

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn retry_after_header_actually_delays_retry_attempt_until_elapsed() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, state, server) = start_api(db.pool.clone(), &redis_url).await;

    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);
    let mock_app = Router::new().route(
        "/retry-after-2s",
        post(move || {
            let h = Arc::clone(&hits_clone);
            async move {
                let n = h.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    (
                        StatusCode::TOO_MANY_REQUESTS,
                        [("retry-after", "2")],
                        "rate limited",
                    )
                        .into_response()
                } else {
                    (StatusCode::OK, "ok-after-wait").into_response()
                }
            }
        }),
    );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let client = db.authed_client();
    register_endpoint(
        &client,
        &base,
        &format!("http://{mock_addr}/retry-after-2s"),
    )
    .await;

    // Schedule bound is 1s, but Retry-After=2s must delay attempt #2 by >= 2s.
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        2,
        Duration::from_millis(50),
        60,
        RetryPolicy::new(vec![1], 10),
    )
    .with_rng_factory(min_rng_factory());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let ev: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "rate.limit.wait", "data": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del_id = ev["deliveries"][0]["id"].as_str().unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    loop {
        let cur: Value = client
            .get(format!("{base}/v1/deliveries/{del_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if cur["state"] == "succeeded" {
            assert_eq!(cur["attempt_count"], 2);
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "delivery did not succeed after Retry-After wait: {cur}"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    let attempts: Value = client
        .get(format!("{base}/v1/deliveries/{del_id}/attempts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let arr = attempts["data"].as_array().unwrap();
    assert_eq!(arr.len(), 2);
    assert_eq!(arr[0]["http_status"], 429);
    assert_eq!(arr[1]["http_status"], 200);

    let t1 = chrono::DateTime::parse_from_rfc3339(arr[0]["started_at"].as_str().unwrap()).unwrap();
    let t2 = chrono::DateTime::parse_from_rfc3339(arr[1]["started_at"].as_str().unwrap()).unwrap();
    let gap_ms = (t2 - t1).num_milliseconds();
    assert!(
        gap_ms >= 1800,
        "expected Retry-After=2s to delay attempt 2 by >= 1800ms (above 1s schedule), got {gap_ms}ms"
    );

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn idempotency_replay_conflict_empty_deliveries_and_best_effort_redis() {
    let db = IsolatedDb::new().await;

    // Bind and drop an ephemeral port so Redis is guaranteed unreachable (best-effort publish).
    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);
    let dead_redis_url = format!("redis://127.0.0.1:{closed_port}");

    let (base, _state, server) = start_api(db.pool.clone(), &dead_redis_url).await;
    let client = db.authed_client();

    // Register one endpoint matching only "order.created".
    let ep_id = register_endpoint(&client, &base, "https://example.com/orders").await;
    sqlx::query("UPDATE endpoints SET event_types = ARRAY['order.created'] WHERE id = $1")
        .bind(ep_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // 1. First POST with Idempotency-Key succeeds with 202 even when Redis is down.
    let key = format!("idem-seq-{}", Uuid::new_v4());
    let first_resp = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", &key)
        .json(&json!({
            "type": "order.created",
            "data": { "b": 2, "a": 1 }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(first_resp.status(), StatusCode::ACCEPTED);
    assert!(first_resp.headers().get("idempotent-replayed").is_none());
    let first_body: Value = first_resp.json().await.unwrap();
    assert_eq!(first_body["deliveries"].as_array().unwrap().len(), 1);
    let delivery = &first_body["deliveries"][0];
    assert_eq!(delivery["state"], "pending");
    assert_eq!(delivery["attempt_count"], 0);
    assert_eq!(delivery["max_attempts"], 8);
    assert!(delivery["next_attempt_at"].is_string());
    assert_eq!(delivery["last_http_status"], Value::Null);
    assert_eq!(delivery["last_error_class"], Value::Null);
    assert_eq!(delivery["last_duration_ms"], Value::Null);

    // 2. Sequential replay with reordered JSON keys returns 200 + Idempotent-Replayed: true and exact body.
    let replay_resp = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", &key)
        .header("content-type", "application/json")
        .body(r#"{"data":{"a":1,"b":2},"type":"order.created"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp.status(), StatusCode::OK);
    assert_eq!(
        replay_resp
            .headers()
            .get("idempotent-replayed")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );
    let replay_body: Value = replay_resp.json().await.unwrap();
    assert_eq!(replay_body, first_body);

    // 3. Same Idempotency-Key with different event type returns 409 idempotency_conflict.
    let type_conflict = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", &key)
        .json(&json!({
            "type": "order.cancelled",
            "data": { "b": 2, "a": 1 }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(type_conflict.status(), StatusCode::CONFLICT);
    let type_conflict_body: Value = type_conflict.json().await.unwrap();
    assert_eq!(type_conflict_body["error"]["code"], "idempotency_conflict");

    // 4. GET /v1/events reflects pending=1 in delivery_counts and only 1 event exists.
    let events_list: Value = client
        .get(format!("{base}/v1/events"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ev_items = events_list["data"].as_array().unwrap();
    assert_eq!(ev_items.len(), 1);
    assert_eq!(
        ev_items[0]["delivery_counts"],
        json!({
            "pending": 1,
            "delivering": 0,
            "retrying": 0,
            "succeeded": 0,
            "dead": 0,
            "blocked": 0
        })
    );

    // 5. Idempotency replay with 0 matching endpoints still returns 202 then 200 + empty deliveries.
    let empty_key = format!("idem-empty-{}", Uuid::new_v4());
    let empty_first = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", &empty_key)
        .json(&json!({ "type": "unmatched.event", "data": { "x": 1 } }))
        .send()
        .await
        .unwrap();
    assert_eq!(empty_first.status(), StatusCode::ACCEPTED);
    let empty_first_body: Value = empty_first.json().await.unwrap();
    assert_eq!(empty_first_body["deliveries"], json!([]));

    let empty_replay = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", &empty_key)
        .json(&json!({ "type": "unmatched.event", "data": { "x": 1 } }))
        .send()
        .await
        .unwrap();
    assert_eq!(empty_replay.status(), StatusCode::OK);
    assert_eq!(
        empty_replay
            .headers()
            .get("idempotent-replayed")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );
    let empty_replay_body: Value = empty_replay.json().await.unwrap();
    assert_eq!(empty_replay_body, empty_first_body);

    // 6. Without Idempotency-Key, identical POSTs create distinct events.
    let no_key_1: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "unmatched.event", "data": { "x": 1 } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let no_key_2: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "unmatched.event", "data": { "x": 1 } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(no_key_1["event"]["id"], no_key_2["event"]["id"]);

    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn failing_receiver_walks_pending_retrying_to_dead_with_retry_schedule_1_1_1() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, state, server) = start_api(db.pool.clone(), &redis_url).await;

    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);
    let mock_app = Router::new().route(
        "/always-fail",
        post(move || {
            let h = Arc::clone(&hits_clone);
            async move {
                h.fetch_add(1, Ordering::SeqCst);
                (StatusCode::SERVICE_UNAVAILABLE, "still down")
            }
        }),
    );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let client = db.authed_client();
    register_endpoint(&client, &base, &format!("http://{mock_addr}/always-fail")).await;

    // Parse RETRY_SCHEDULE_SECS=1,1,1 and dispatch an event first so initial 'pending' is observed.
    let schedule = hookrelay::config::parse_retry_schedule("1,1,1").unwrap();
    assert_eq!(schedule, vec![1, 1, 1]);

    let ev_resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "schedule.walk", "data": { "seq": 1 } }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_resp.status(), StatusCode::ACCEPTED);
    let ev_body: Value = ev_resp.json().await.unwrap();
    let delivery_id = Uuid::parse_str(ev_body["deliveries"][0]["id"].as_str().unwrap()).unwrap();
    assert_eq!(ev_body["deliveries"][0]["state"], "pending");

    // 1 initial attempt + 3 retries (schedule 1,1,1) = 4 attempts to dead.
    sqlx::query("UPDATE deliveries SET max_attempts = 4 WHERE id = $1")
        .bind(delivery_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(50),
        60,
        RetryPolicy::new(schedule, 60),
    )
    .with_rng_factory(min_rng_factory());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let mut saw_retrying = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let final_delivery = loop {
        let d: Value = client
            .get(format!("{base}/v1/deliveries/{delivery_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d["state"] == "retrying" {
            saw_retrying = true;
            assert!(d["next_attempt_at"].is_string());
        } else if d["state"] == "dead" {
            break d;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "delivery did not reach dead in time: {d}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    };

    assert!(
        saw_retrying,
        "expected to observe intermediate retrying state"
    );
    assert_eq!(final_delivery["attempt_count"], 4);
    assert_eq!(final_delivery["max_attempts"], 4);
    assert_eq!(final_delivery["last_http_status"], 503);
    assert_eq!(final_delivery["last_error_class"], "http_5xx");
    assert_eq!(final_delivery["next_attempt_at"], Value::Null);
    assert_eq!(hits.load(Ordering::SeqCst), 4);

    let attempts: Value = client
        .get(format!("{base}/v1/deliveries/{delivery_id}/attempts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let arr = attempts["data"].as_array().unwrap();
    assert_eq!(arr.len(), 4);
    for (idx, item) in arr.iter().enumerate() {
        assert_eq!(item["attempt_no"], (idx + 1) as i64);
        assert_eq!(item["http_status"], 503);
        assert_eq!(item["error_class"], "http_5xx");
        if idx < 3 {
            assert!(item["next_retry_at"].is_string());
        } else {
            assert_eq!(item["next_retry_at"], Value::Null);
        }
    }

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn worker_concurrency_semaphore_bounds_in_flight_deliveries() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, state, server) = start_api(db.pool.clone(), &redis_url).await;

    let active = Arc::new(AtomicUsize::new(0));
    let max_active = Arc::new(AtomicUsize::new(0));
    let active_clone = Arc::clone(&active);
    let max_clone = Arc::clone(&max_active);

    let mock_app = Router::new().route(
        "/bounded",
        post(move || {
            let cur = Arc::clone(&active_clone);
            let peak = Arc::clone(&max_clone);
            async move {
                let now_active = cur.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now_active, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(120)).await;
                cur.fetch_sub(1, Ordering::SeqCst);
                (StatusCode::OK, "ok")
            }
        }),
    );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let client = db.authed_client();
    for _ in 0..5 {
        register_endpoint(&client, &base, &format!("http://{mock_addr}/bounded")).await;
    }

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        2,
        Duration::from_millis(40),
        60,
        RetryPolicy::new(vec![1], 60),
    );
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let ev_resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "concurrency.bound", "data": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_resp.status(), StatusCode::ACCEPTED);
    let ev_body: Value = ev_resp.json().await.unwrap();
    let event_id = ev_body["event"]["id"].as_str().unwrap();
    assert_eq!(ev_body["deliveries"].as_array().unwrap().len(), 5);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let d_list: Value = client
            .get(format!(
                "{base}/v1/deliveries?event_id={event_id}&state=succeeded"
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d_list["data"].as_array().unwrap().len() == 5 {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let observed_peak = max_active.load(Ordering::SeqCst);
    assert!(
        (1..=2).contains(&observed_peak),
        "expected peak concurrent deliveries in 1..=2, got {observed_peak}"
    );

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn single_replay_errors_and_attempt_preservation_with_wake_publish() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, _state, server) = start_api(db.pool.clone(), &redis_url).await;
    let client = db.authed_client();

    let ep_id = register_endpoint(&client, &base, "https://example.com/replay-states").await;
    let ev_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO events (id, tenant_id, type, payload) VALUES ($1, $2, 'replay.test', '{}'::jsonb)",
    )
    .bind(ev_id)
    .bind(db.tenant_id)
    .execute(&db.pool)
    .await
    .unwrap();

    // Non-dead states must all return 409 invalid_state.
    for non_dead in ["pending", "delivering", "retrying", "succeeded", "blocked"] {
        let did = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, last_error_class) \
             VALUES ($1, $2, $3, $4, $5, 1, 8, 'http_5xx')",
        )
        .bind(did)
        .bind(db.tenant_id)
        .bind(ev_id)
        .bind(ep_id)
        .bind(non_dead)
        .execute(&db.pool)
        .await
        .unwrap();

        let resp = client
            .post(format!("{base}/v1/deliveries/{did}/replay"))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::CONFLICT,
            "state={non_dead} should return 409"
        );
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "invalid_state");
    }

    // 404 for missing UUID and 400 for malformed UUID.
    let missing_resp = client
        .post(format!("{base}/v1/deliveries/{}/replay", Uuid::new_v4()))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);
    let missing_body: Value = missing_resp.json().await.unwrap();
    assert_eq!(missing_body["error"]["code"], "not_found");

    let bad_id_resp = client
        .post(format!("{base}/v1/deliveries/not-a-uuid/replay"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_id_resp.status(), StatusCode::BAD_REQUEST);
    let bad_id_body: Value = bad_id_resp.json().await.unwrap();
    assert_eq!(bad_id_body["error"]["code"], "bad_request");

    // Seed a dead delivery with 2 historical attempts and subscribe to Redis wake channel.
    let dead_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, last_error_class, locked_until) \
         VALUES ($1, $2, $3, $4, 'dead', 2, 2, 'http_5xx', now() - interval '10 seconds')",
    )
    .bind(dead_id)
    .bind(db.tenant_id)
    .bind(ev_id)
    .bind(ep_id)
    .execute(&db.pool)
    .await
    .unwrap();
    for attempt_no in [1, 2] {
        sqlx::query(
            "INSERT INTO delivery_attempts (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class, response_snippet) \
             VALUES ($1, $2, $3, now(), 42, 503, 'http_5xx', 'down')",
        )
        .bind(Uuid::new_v4())
        .bind(dead_id)
        .bind(attempt_no)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let mut wake_pubsub = if let Ok(r_client) = redis::Client::open(redis_url.as_str())
        && let Ok(mut ps) = r_client.get_async_pubsub().await
        && ps
            .subscribe(hookrelay::services::redis::WAKE_CHANNEL)
            .await
            .is_ok()
    {
        Some(ps)
    } else {
        None
    };

    let replay_resp = client
        .post(format!("{base}/v1/deliveries/{dead_id}/replay"))
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp.status(), StatusCode::OK);
    let replayed: Value = replay_resp.json().await.unwrap();
    assert_eq!(replayed["id"], dead_id.to_string());
    assert_eq!(replayed["state"], "pending");
    assert_eq!(replayed["attempt_count"], 2);
    assert_eq!(replayed["max_attempts"], 10); // 2 + DEFAULT_MAX_ATTEMPTS(8)
    assert!(replayed["next_attempt_at"].is_string());

    if let Some(ref mut ps) = wake_pubsub {
        use futures_util::StreamExt as _;
        let mut stream = ps.on_message();
        let msg = tokio::time::timeout(Duration::from_secs(2), stream.next())
            .await
            .expect("expected Redis wake publish on replay");
        assert!(msg.is_some());
    }

    // Historical attempts must remain completely intact.
    let attempts_resp: Value = client
        .get(format!("{base}/v1/deliveries/{dead_id}/attempts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(attempts_resp["data"].as_array().unwrap().len(), 2);

    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn bulk_replay_supports_each_filter_validation_errors_and_1000_limit() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, _state, server) = start_api(db.pool.clone(), &redis_url).await;
    let client = db.authed_client();

    let ep_a = register_endpoint(&client, &base, "https://example.com/a").await;
    let ep_b = register_endpoint(&client, &base, "https://example.com/b").await;

    let ev_old = Uuid::new_v4();
    let ev_new = Uuid::new_v4();
    for ev_id in [ev_old, ev_new] {
        sqlx::query(
            "INSERT INTO events (id, tenant_id, type, payload) VALUES ($1, $2, 'bulk.test', '{}'::jsonb)",
        )
        .bind(ev_id)
        .bind(db.tenant_id)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let now = Utc::now();
    let old_ts = now - chrono::Duration::hours(2);
    let new_ts = now - chrono::Duration::minutes(5);
    let cutoff_ts = (now - chrono::Duration::minutes(30)).to_rfc3339();

    let d_ep_a_old = Uuid::new_v4();
    let d_ep_a_new = Uuid::new_v4();
    let d_ep_b_new = Uuid::new_v4();
    let d_retrying = Uuid::new_v4();

    for (did, eid, epid, state, created_at) in [
        (d_ep_a_old, ev_old, ep_a, "dead", old_ts),
        (d_ep_a_new, ev_new, ep_a, "dead", new_ts),
        (d_ep_b_new, ev_new, ep_b, "dead", new_ts),
        (d_retrying, ev_new, ep_a, "retrying", new_ts),
    ] {
        sqlx::query(
            "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, last_error_class, created_at) \
             VALUES ($1, $2, $3, $4, $5, 8, 8, 'http_5xx', $6)",
        )
        .bind(did)
        .bind(db.tenant_id)
        .bind(eid)
        .bind(epid)
        .bind(state)
        .bind(created_at)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    // Invalid filter values return 422 validation_error with all invalid fields.
    let bad_filters = client
        .post(format!("{base}/v1/deliveries/replay"))
        .json(&json!({
            "endpoint_id": "not-uuid",
            "event_id": "bad-uuid",
            "created_since": "not-rfc3339"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_filters.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let bad_body: Value = bad_filters.json().await.unwrap();
    assert_eq!(bad_body["error"]["code"], "validation_error");
    assert_eq!(bad_body["error"]["details"].as_array().unwrap().len(), 3);

    // Filter 1: created_since only -> replays d_ep_a_new and d_ep_b_new (not d_ep_a_old or d_retrying).
    let by_since: Value = client
        .post(format!("{base}/v1/deliveries/replay"))
        .json(&json!({ "created_since": cutoff_ts }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(by_since["replayed"], 2);

    // Reset d_ep_a_new and d_ep_b_new to dead so we can test endpoint_id-only and event_id-only.
    for did in [d_ep_a_new, d_ep_b_new] {
        sqlx::query("UPDATE deliveries SET state = 'dead' WHERE id = $1")
            .bind(did)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    // Filter 2: endpoint_id only -> replays d_ep_a_old and d_ep_a_new (2 rows).
    let by_ep: Value = client
        .post(format!("{base}/v1/deliveries/replay"))
        .json(&json!({ "endpoint_id": ep_a }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(by_ep["replayed"], 2);

    // Filter 3: event_id only -> replays remaining dead d_ep_b_new (1 row).
    let by_ev: Value = client
        .post(format!("{base}/v1/deliveries/replay"))
        .json(&json!({ "event_id": ev_new }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(by_ev["replayed"], 1);

    // Verify d_retrying was never touched.
    let retrying_state: String = sqlx::query_scalar("SELECT state FROM deliveries WHERE id = $1")
        .bind(d_retrying)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(retrying_state, "retrying");

    // Seed an attempt on a dead delivery, verify bulk replay preserves attempt history and publishes Redis wake-up.
    let d_with_attempt = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, last_error_class) \
         VALUES ($1, $2, $3, $4, 'dead', 1, 1, 'http_5xx')",
    )
    .bind(d_with_attempt)
    .bind(db.tenant_id)
    .bind(ev_new)
    .bind(ep_b)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO delivery_attempts (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class, response_snippet) \
         VALUES ($1, $2, 1, now(), 15, 500, 'http_5xx', 'err')",
    )
    .bind(Uuid::new_v4())
    .bind(d_with_attempt)
    .execute(&db.pool)
    .await
    .unwrap();

    let mut wake_pubsub = if let Ok(r_client) = redis::Client::open(redis_url.as_str())
        && let Ok(mut ps) = r_client.get_async_pubsub().await
        && ps
            .subscribe(hookrelay::services::redis::WAKE_CHANNEL)
            .await
            .is_ok()
    {
        Some(ps)
    } else {
        None
    };

    let wake_replay: Value = client
        .post(format!("{base}/v1/deliveries/replay"))
        .json(&json!({ "endpoint_id": ep_b, "event_id": ev_new }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(wake_replay["replayed"], 1);

    if let Some(ref mut ps) = wake_pubsub {
        use futures_util::StreamExt as _;
        let mut stream = ps.on_message();
        let msg = tokio::time::timeout(Duration::from_secs(2), stream.next())
            .await
            .expect("expected Redis wake publish on bulk replay");
        assert!(msg.is_some());
    }

    let preserved_attempts: Value = client
        .get(format!("{base}/v1/deliveries/{d_with_attempt}/attempts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(preserved_attempts["data"].as_array().unwrap().len(), 1);

    // Verify 1000-row cap with empty filter `{}` when 1005 dead rows exist.
    let ids: Vec<Uuid> = (0..1005).map(|_| Uuid::new_v4()).collect();
    sqlx::query(
        "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, last_error_class) \
         SELECT id, $2, $3, $4, 'dead', 8, 8, 'http_5xx' FROM UNNEST($1::uuid[]) AS id",
    )
    .bind(&ids)
    .bind(db.tenant_id)
    .bind(ev_old)
    .bind(ep_b)
    .execute(&db.pool)
    .await
    .unwrap();

    let cap_resp: Value = client
        .post(format!("{base}/v1/deliveries/replay"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cap_resp["replayed"], 1000);

    let remaining_dead: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM deliveries WHERE state = 'dead'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(remaining_dead, 5);

    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn stats_reports_all_five_states_and_oldest_pending_age_secs() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, _state, server) = start_api(db.pool.clone(), &redis_url).await;
    let client = db.authed_client();

    // Empty database returns all zeros and null oldest_pending_age_secs.
    let empty_stats: Value = client
        .get(format!("{base}/v1/stats"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        empty_stats,
        json!({
            "deliveries": {
                "pending": 0,
                "delivering": 0,
                "retrying": 0,
                "succeeded": 0,
                "dead": 0,
                "blocked": 0
            },
            "oldest_pending_age_secs": null
        })
    );

    let ep_id = register_endpoint(&client, &base, "https://example.com/stats").await;
    let ev_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO events (id, tenant_id, type, payload) VALUES ($1, $2, 'stats.test', '{}'::jsonb)",
    )
    .bind(ev_id)
    .bind(db.tenant_id)
    .execute(&db.pool)
    .await
    .unwrap();

    let now = Utc::now();
    let samples = [
        ("pending", now - chrono::Duration::seconds(90)),
        ("pending", now - chrono::Duration::seconds(10)),
        ("delivering", now - chrono::Duration::seconds(300)),
        ("retrying", now - chrono::Duration::seconds(200)),
        ("succeeded", now - chrono::Duration::seconds(500)),
        ("dead", now - chrono::Duration::seconds(400)),
    ];
    for (state, created_at) in samples {
        sqlx::query(
            "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, created_at) \
             VALUES ($1, $2, $3, $4, $5, 0, 8, $6)",
        )
        .bind(Uuid::new_v4())
        .bind(db.tenant_id)
        .bind(ev_id)
        .bind(ep_id)
        .bind(state)
        .bind(created_at)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let stats: Value = client
        .get(format!("{base}/v1/stats"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        stats["deliveries"],
        json!({
            "pending": 2,
            "delivering": 1,
            "retrying": 1,
            "succeeded": 1,
            "dead": 1,
            "blocked": 0
        })
    );
    let age = stats["oldest_pending_age_secs"]
        .as_i64()
        .expect("oldest_pending_age_secs should be present");
    assert!(
        (88..=100).contains(&age),
        "expected oldest_pending_age_secs ~90s (ignoring delivering/retrying/succeeded/dead), got {age}"
    );

    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn malformed_idempotency_key_headers_return_422_validation_error() {
    use reqwest::header::HeaderValue;

    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, _state, server) = start_api(db.pool.clone(), &redis_url).await;
    let client = db.authed_client();

    let over_255 = "k".repeat(256);
    let invalid_cases: Vec<(&str, HeaderValue)> = vec![
        ("empty", HeaderValue::from_static("")),
        ("whitespace_only", HeaderValue::from_static("   \t ")),
        (
            "too_long_256",
            HeaderValue::from_str(&over_255).expect("valid header bytes"),
        ),
        (
            "tab_control_char",
            HeaderValue::from_bytes(b"bad\tkey").expect("valid HTTP header bytes with HTAB"),
        ),
        (
            "non_ascii_utf8",
            HeaderValue::from_bytes("café".as_bytes()).expect("valid opaque header bytes"),
        ),
    ];

    for (label, hdr_val) in invalid_cases {
        let resp = client
            .post(format!("{base}/v1/events"))
            .header("Idempotency-Key", hdr_val)
            .json(&json!({ "type": "order.created", "data": { "case": label } }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for malformed Idempotency-Key ({label})"
        );
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "validation_error");
        assert_eq!(body["error"]["details"][0]["field"], "idempotency_key");
    }

    // Duplicate Idempotency-Key headers must also return 422 validation_error.
    let dup_resp = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", "key-one")
        .header("Idempotency-Key", "key-two")
        .json(&json!({ "type": "order.created", "data": { "case": "dup_hdr" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(dup_resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let dup_body: Value = dup_resp.json().await.unwrap();
    assert_eq!(dup_body["error"]["code"], "validation_error");
    assert_eq!(dup_body["error"]["details"][0]["field"], "idempotency_key");

    let persisted_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(persisted_count, 0);

    // Boundary: exact 255-char printable ASCII key succeeds with 202 then 200 replay.
    let exact_255 = "k".repeat(255);
    let first = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", &exact_255)
        .json(&json!({ "type": "order.created", "data": { "ok": true } }))
        .send()
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::ACCEPTED);

    let replay = client
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", &exact_255)
        .json(&json!({ "type": "order.created", "data": { "ok": true } }))
        .send()
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::OK);
    assert_eq!(
        replay
            .headers()
            .get("idempotent-replayed")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );

    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn oversized_bodies_on_endpoints_events_and_bulk_replay_return_spec_envelopes() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, _state, server) = start_api(db.pool.clone(), &redis_url).await;
    let client = db.authed_client();

    // >2 MiB body on POST /v1/endpoints, POST /v1/events, and POST /v1/deliveries/replay
    // must be rejected cleanly with 400 bad_request JSON envelopes (no plain-text 413).
    let huge_pad = "x".repeat(2_200_000);
    let oversized_cases = [
        (
            format!("{base}/v1/endpoints"),
            format!(r#"{{"url":"https://example.com/hook","description":"{huge_pad}"}}"#),
        ),
        (
            format!("{base}/v1/events"),
            format!(r#"{{"type":"order.created","data":{{"blob":"{huge_pad}"}}}}"#),
        ),
        (
            format!("{base}/v1/deliveries/replay"),
            format!(r#"{{"endpoint_id":"{huge_pad}"}}"#),
        ),
    ];

    for (url, raw_body) in oversized_cases {
        let resp = client
            .post(&url)
            .header("content-type", "application/json")
            .body(raw_body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "url: {url}");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "bad_request");
        assert!(body["error"]["details"].is_array());
    }

    // Event data >256 KB but under 2 MiB returns 422 validation_error on field "data".
    let over_256kb = "y".repeat(256 * 1024);
    let event_resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "order.created", "data": { "blob": over_256kb } }))
        .send()
        .await
        .unwrap();
    assert_eq!(event_resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let event_body: Value = event_resp.json().await.unwrap();
    assert_eq!(event_body["error"]["code"], "validation_error");
    assert_eq!(event_body["error"]["details"][0]["field"], "data");

    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn concurrent_single_and_bulk_replay_races_do_not_double_replay() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let (base, _state, server) = start_api(db.pool.clone(), &redis_url).await;
    let client = db.authed_client();

    let ep_id = register_endpoint(&client, &base, "https://example.com/replay-race").await;
    let ev_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO events (id, tenant_id, type, payload) VALUES ($1, $2, 'race.test', '{}'::jsonb)",
    )
    .bind(ev_id)
    .bind(db.tenant_id)
    .execute(&db.pool)
    .await
    .unwrap();

    // Part A: 16 concurrent single replays against the same dead delivery.
    let single_dead_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, last_error_class) \
         VALUES ($1, $2, $3, $4, 'dead', 3, 3, 'http_5xx')",
    )
    .bind(single_dead_id)
    .bind(db.tenant_id)
    .bind(ev_id)
    .bind(ep_id)
    .execute(&db.pool)
    .await
    .unwrap();

    for attempt_no in 1..=3 {
        sqlx::query(
            "INSERT INTO delivery_attempts (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class, response_snippet) \
             VALUES ($1, $2, $3, now(), 15, 503, 'http_5xx', 'down')",
        )
        .bind(Uuid::new_v4())
        .bind(single_dead_id)
        .bind(attempt_no)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let n_single = 16;
    let single_barrier = Arc::new(tokio::sync::Barrier::new(n_single));
    let mut single_handles = Vec::with_capacity(n_single);
    for _ in 0..n_single {
        let c = client.clone();
        let b = base.clone();
        let bar = Arc::clone(&single_barrier);
        single_handles.push(tokio::spawn(async move {
            bar.wait().await;
            let resp = c
                .post(format!("{b}/v1/deliveries/{single_dead_id}/replay"))
                .send()
                .await
                .unwrap();
            let status = resp.status();
            let body: Value = resp.json().await.unwrap();
            (status, body)
        }));
    }

    let mut ok_count = 0usize;
    let mut conflict_count = 0usize;
    for h in single_handles {
        let (status, body) = h.await.unwrap();
        if status == StatusCode::OK {
            ok_count += 1;
            assert_eq!(body["state"], "pending");
            assert_eq!(body["attempt_count"], 3);
            assert_eq!(body["max_attempts"], 11);
        } else {
            assert_eq!(status, StatusCode::CONFLICT);
            assert_eq!(body["error"]["code"], "invalid_state");
            conflict_count += 1;
        }
    }
    assert_eq!(ok_count, 1, "exactly one concurrent replay may win");
    assert_eq!(conflict_count, n_single - 1);

    let preserved_attempts: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM delivery_attempts WHERE delivery_id = $1")
            .bind(single_dead_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(preserved_attempts, 3);

    // Part B: 8 concurrent bulk replays over 10 dead deliveries for the same endpoint.
    let bulk_ids: Vec<Uuid> = (0..10).map(|_| Uuid::new_v4()).collect();
    sqlx::query(
        "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, last_error_class) \
         SELECT id, $2, $3, $4, 'dead', 8, 8, 'http_5xx' FROM UNNEST($1::uuid[]) AS id",
    )
    .bind(&bulk_ids)
    .bind(db.tenant_id)
    .bind(ev_id)
    .bind(ep_id)
    .execute(&db.pool)
    .await
    .unwrap();

    let n_bulk = 8;
    let bulk_barrier = Arc::new(tokio::sync::Barrier::new(n_bulk));
    let mut bulk_handles = Vec::with_capacity(n_bulk);
    for _ in 0..n_bulk {
        let c = client.clone();
        let b = base.clone();
        let bar = Arc::clone(&bulk_barrier);
        bulk_handles.push(tokio::spawn(async move {
            bar.wait().await;
            let resp = c
                .post(format!("{b}/v1/deliveries/replay"))
                .json(&json!({ "endpoint_id": ep_id }))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let body: Value = resp.json().await.unwrap();
            body["replayed"].as_i64().unwrap()
        }));
    }

    let mut total_replayed = 0i64;
    for h in bulk_handles {
        total_replayed += h.await.unwrap();
    }
    assert_eq!(
        total_replayed, 10,
        "sum of concurrent bulk replays must equal exact dead count"
    );

    let remaining_dead: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM deliveries WHERE endpoint_id = $1 AND state = 'dead'",
    )
    .bind(ep_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(remaining_dead, 0);

    server.abort();
    db.cleanup().await;
}
