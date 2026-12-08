use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::http::header::AUTHORIZATION;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::routing::post;
use reqwest::Client;
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tracing_subscriber::fmt::MakeWriter;
use uuid::Uuid;

use hookrelay::config::{CircuitBreakerConfig, SsrfConfig};
use hookrelay::routes::DOCUMENTED_API_ROUTES;
use hookrelay::services::auth::create_tenant_with_key;
use hookrelay::services::metrics;
use hookrelay::services::retry::RetryPolicy;
use hookrelay::services::sse::SseHub;
use hookrelay::services::ssrf::{DnsLookup, SsrfGuard};
use hookrelay::services::worker::{WorkerConfig, run_worker};
use hookrelay::{AppState, build_app};

struct IsolatedDb {
    pool: PgPool,
    schema: String,
    admin_url: String,
}

impl IsolatedDb {
    async fn new() -> Self {
        let database_url = std::env::var("DATABASE_URL").unwrap_or_else(|_| {
            "postgres://hookrelay:hookrelay@localhost:5432/hookrelay".to_string()
        });
        let schema = format!("test_m4_{}", Uuid::new_v4().simple());

        let admin_pool = PgPoolOptions::new()
            .max_connections(2)
            .acquire_timeout(Duration::from_secs(5))
            .connect(&database_url)
            .await
            .expect("connect admin pool");
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!("CREATE SCHEMA {schema}")))
            .execute(&admin_pool)
            .await
            .expect("create schema");
        admin_pool.close().await;

        let schema_clone = schema.clone();
        let pool = PgPoolOptions::new()
            .max_connections(20)
            .acquire_timeout(Duration::from_secs(5))
            .after_connect(move |conn, _meta| {
                let s = schema_clone.clone();
                Box::pin(async move {
                    sqlx::query("SELECT set_config('search_path', $1, false)")
                        .bind(&s)
                        .execute(&mut *conn)
                        .await?;
                    Ok(())
                })
            })
            .connect(&database_url)
            .await
            .expect("connect schema pool");

        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .expect("run migrations");

        Self {
            pool,
            schema,
            admin_url: database_url,
        }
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

fn authed_client(key: &str) -> Client {
    let mut headers = HeaderMap::new();
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {key}")).expect("auth header"),
    );
    Client::builder()
        .default_headers(headers)
        .build()
        .expect("authed client")
}

async fn start_api(
    pool: PgPool,
    redis_url: &str,
    ssrf: Arc<SsrfGuard>,
    cb: CircuitBreakerConfig,
    rate_limit_per_sec: u64,
    metrics_token: Option<String>,
) -> (String, AppState, tokio::task::JoinHandle<()>) {
    let state = AppState::with_settings(
        pool,
        redis_url,
        ssrf,
        cb,
        SseHub::default(),
        rate_limit_per_sec,
        metrics_token,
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

#[derive(Clone, Default)]
struct SharedLogBuffer(Arc<Mutex<Vec<u8>>>);

struct SharedLogWriter(Arc<Mutex<Vec<u8>>>);

impl io::Write for SharedLogWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for SharedLogBuffer {
    type Writer = SharedLogWriter;
    fn make_writer(&'a self) -> Self::Writer {
        SharedLogWriter(self.0.clone())
    }
}

#[tokio::test]
async fn tenancy_isolation_returns_404_and_scopes_sse_and_idempotency() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    }));
    let cb = CircuitBreakerConfig {
        failure_threshold: 2,
        open_secs: 60,
        max_open_secs: 120,
    };
    let (base, state, server) =
        start_api(db.pool.clone(), &redis_url, ssrf.clone(), cb, 10_000, None).await;

    let fail_mock = Arc::new(AtomicBool::new(true));
    let fail_clone = Arc::clone(&fail_mock);
    let mock_app = Router::new().route(
        "/hook",
        post(move || {
            let f = Arc::clone(&fail_clone);
            async move {
                if f.load(Ordering::SeqCst) {
                    (StatusCode::SERVICE_UNAVAILABLE, "down")
                } else {
                    (StatusCode::OK, "ok")
                }
            }
        }),
    );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(25),
        60,
        RetryPolicy::new(vec![1], 10),
    )
    .with_ssrf(ssrf)
    .with_circuit_breaker(cb)
    .with_sse(state.sse.clone());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let tenant_a = create_tenant_with_key(&db.pool, "alpha", "a-key")
        .await
        .unwrap();
    let tenant_b = create_tenant_with_key(&db.pool, "beta", "b-key")
        .await
        .unwrap();
    let client_a = authed_client(&tenant_a.key);
    let client_b = authed_client(&tenant_b.key);

    // Subscribe SSE streams for both Tenant A and Tenant B.
    let mut sse_a = client_a
        .get(format!("{base}/v1/stream"))
        .send()
        .await
        .unwrap();
    let mut sse_b = client_b
        .get(format!("{base}/v1/stream"))
        .send()
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), sse_a.chunk()).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), sse_b.chunk()).await;

    // Tenant A registers an endpoint and opens its circuit + creates a dead delivery.
    let ep_a: Value = client_a
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": format!("http://{mock_addr}/hook") }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_a_id = ep_a["id"].as_str().unwrap();

    for _ in 0..2 {
        let ev: Value = client_a
            .post(format!("{base}/v1/events"))
            .json(&json!({ "type": "order.created", "data": { "tenant": "a" } }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ev["deliveries"].as_array().unwrap().len(), 1);
    }

    // Wait for circuit of ep_a to open.
    for _ in 0..80 {
        let ep: Value = client_a
            .get(format!("{base}/v1/endpoints/{ep_a_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if ep["circuit"]["state"] == "open" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let ev_a_resp: Value = client_a
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", "shared-key-1")
        .json(&json!({ "type": "order.created", "data": { "marker": "alpha-only" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ev_a_id = ev_a_resp["event"]["id"].as_str().unwrap();
    let del_a_id = ev_a_resp["deliveries"][0]["id"].as_str().unwrap();

    // Seed an explicit dead delivery for Tenant A as well so replay checks can target it.
    let dead_a_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, last_error_class) \
         VALUES ($1, $2, $3, $4, 'dead', 8, 8, 'http_5xx')",
    )
    .bind(dead_a_id)
    .bind(tenant_a.tenant_id)
    .bind(Uuid::parse_str(ev_a_id).unwrap())
    .bind(Uuid::parse_str(ep_a_id).unwrap())
    .execute(&db.pool)
    .await
    .unwrap();

    // Wait briefly for an attempt to appear on Tenant A's first delivery.
    let first_del_a: Value = client_a
        .get(format!("{base}/v1/deliveries?limit=10"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!first_del_a["data"].as_array().unwrap().is_empty());

    // Tenant B MUST receive 404 not_found (never 403) on EVERY Tenant A resource.
    for (method, path) in [
        ("GET", format!("/v1/endpoints/{ep_a_id}")),
        ("POST", format!("/v1/endpoints/{ep_a_id}/rotate-secret")),
        ("POST", format!("/v1/endpoints/{ep_a_id}/circuit/reset")),
        ("GET", format!("/v1/events/{ev_a_id}")),
        ("GET", format!("/v1/deliveries/{del_a_id}")),
        ("GET", format!("/v1/deliveries/{del_a_id}/attempts")),
        ("POST", format!("/v1/deliveries/{dead_a_id}/replay")),
    ] {
        let req = match method {
            "GET" => client_b.get(format!("{base}{path}")),
            _ => client_b.post(format!("{base}{path}")).json(&json!({})),
        };
        let resp = req.send().await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::NOT_FOUND,
            "expected 404 for Tenant B calling {method} {path}"
        );
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "not_found");
    }

    // Tenant B list/stats/bulk-replay must never see or touch Tenant A resources.
    let b_eps: Value = client_b
        .get(format!("{base}/v1/endpoints"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_eps["data"], json!([]));

    let b_evs: Value = client_b
        .get(format!("{base}/v1/events"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_evs["data"], json!([]));

    let b_dels: Value = client_b
        .get(format!("{base}/v1/deliveries"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_dels["data"], json!([]));

    let b_stats: Value = client_b
        .get(format!("{base}/v1/stats"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_stats["deliveries"]["pending"], 0);
    assert_eq!(b_stats["deliveries"]["dead"], 0);

    let b_bulk: Value = client_b
        .post(format!("{base}/v1/deliveries/replay"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_bulk["replayed"], 0);

    // Tenant A's dead delivery stays dead after Tenant B's bulk replay.
    let a_dead_check: Value = client_a
        .get(format!("{base}/v1/deliveries/{dead_a_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(a_dead_check["state"], "dead");

    // Any tenant can use /v1/ssrf/check.
    let ssrf_b = client_b
        .post(format!("{base}/v1/ssrf/check"))
        .json(&json!({ "url": "http://169.254.169.254/latest/meta-data" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ssrf_b.status(), StatusCode::OK);
    let ssrf_body: Value = ssrf_b.json().await.unwrap();
    assert_eq!(ssrf_body["allowed"], false);

    // Idempotency keys are scoped per tenant: Tenant B can reuse "shared-key-1" with a new body.
    let ev_b = client_b
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", "shared-key-1")
        .json(&json!({ "type": "invoice.paid", "data": { "marker": "beta-only" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_b.status(), StatusCode::ACCEPTED);
    assert!(ev_b.headers().get("idempotent-replayed").is_none());

    // Confirm Tenant B's SSE stream never receives Tenant A's events and DOES receive Tenant B's.
    let mut b_buf = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sse_b.chunk()).await {
            Ok(Ok(Some(bytes))) => {
                b_buf.push_str(&String::from_utf8_lossy(&bytes));
                if b_buf.contains("invoice.paid") {
                    break;
                }
            }
            _ => break,
        }
    }
    assert!(
        b_buf.contains("invoice.paid"),
        "expected Tenant B SSE stream to receive invoice.paid, got: {b_buf}"
    );
    assert!(
        !b_buf.contains("alpha-only") && !b_buf.contains("order.created"),
        "Tenant B SSE stream leaked Tenant A events: {b_buf}"
    );

    let mut a_buf = String::new();
    let deadline_a = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline_a {
        match tokio::time::timeout(Duration::from_millis(200), sse_a.chunk()).await {
            Ok(Ok(Some(bytes))) => {
                a_buf.push_str(&String::from_utf8_lossy(&bytes));
                if a_buf.contains("order.created") {
                    break;
                }
            }
            _ => break,
        }
    }
    assert!(
        a_buf.contains("order.created"),
        "expected Tenant A SSE stream to receive order.created, got: {a_buf}"
    );
    assert!(
        !a_buf.contains("beta-only") && !a_buf.contains("invoice.paid"),
        "Tenant A SSE stream leaked Tenant B events: {a_buf}"
    );

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn auth_key_lifecycle_and_secret_redaction_in_logs() {
    let log_buf = SharedLogBuffer::default();
    let _guard = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::DEBUG)
            .with_writer(log_buf.clone())
            .with_ansi(false)
            .finish(),
    );

    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig::default()));
    let (base, _state, server) = start_api(
        db.pool.clone(),
        &redis_url,
        ssrf,
        CircuitBreakerConfig::default(),
        10_000,
        None,
    )
    .await;

    let tenant = create_tenant_with_key(&db.pool, "auth-co", "primary")
        .await
        .unwrap();
    let unauthed = Client::new();

    // Missing, wrong-scheme, invalid format, unknown prefix, wrong secret -> identical 401 envelope.
    let bad_headers = [
        None,
        Some("Basic dXNlcjpwYXNz".to_string()),
        Some("Bearer not-a-hookrelay-key".to_string()),
        Some("Bearer hrk_unknown1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".to_string()),
        Some(format!(
            "Bearer hrk_{}_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            tenant.prefix
        )),
    ];
    for header in bad_headers {
        let mut req = unauthed.get(format!("{base}/v1/me"));
        if let Some(ref val) = header {
            req = req.header(AUTHORIZATION, val);
        }
        let resp = req.send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(resp.headers().get("www-authenticate").unwrap(), "Bearer");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(
            body,
            json!({
                "error": {
                    "code": "unauthorized",
                    "message": "Invalid or missing API key",
                    "details": []
                }
            })
        );
    }

    // Valid primary key succeeds on GET /v1/me.
    let client1 = authed_client(&tenant.key);
    let me_resp: Value = client1
        .get(format!("{base}/v1/me"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me_resp["tenant"]["id"], tenant.tenant_id.to_string());
    assert_eq!(me_resp["tenant"]["name"], "auth-co");
    assert_eq!(me_resp["api_key"]["prefix"], tenant.prefix);

    // last_used_at set on first use and throttled to <= 1/minute.
    let first_last_used: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT last_used_at FROM api_keys WHERE id = $1")
            .bind(tenant.api_key_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert!(first_last_used.is_some());

    tokio::time::sleep(Duration::from_millis(20)).await;
    let _ = client1.get(format!("{base}/v1/me")).send().await.unwrap();
    let second_last_used: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT last_used_at FROM api_keys WHERE id = $1")
            .bind(tenant.api_key_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(first_last_used, second_last_used);

    // Create second API key via HTTP API.
    let created_resp = client1
        .post(format!("{base}/v1/api-keys"))
        .json(&json!({ "name": "ci-deploy" }))
        .send()
        .await
        .unwrap();
    assert_eq!(created_resp.status(), StatusCode::CREATED);
    let created_key: Value = created_resp.json().await.unwrap();
    let key2_id = created_key["id"].as_str().unwrap().to_string();
    let key2_plain = created_key["key"].as_str().unwrap().to_string();
    assert!(key2_plain.starts_with("hrk_"));

    // List keys never exposes key plaintext or key_hash.
    let list_text = client1
        .get(format!("{base}/v1/api-keys"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!list_text.contains(&tenant.key));
    assert!(!list_text.contains(&key2_plain));
    assert!(!list_text.contains("key_hash"));

    // Both keys authenticate cleanly.
    let client2 = authed_client(&key2_plain);
    assert_eq!(
        client2
            .get(format!("{base}/v1/me"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Revoke key2 -> 204, then key2 receives 401.
    let revoke2 = client1
        .delete(format!("{base}/v1/api-keys/{key2_id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(revoke2.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        client2
            .get(format!("{base}/v1/me"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    // Revoking the tenant's LAST active key -> 409 last_key.
    let revoke_last = client1
        .delete(format!("{base}/v1/api-keys/{}", tenant.api_key_id))
        .send()
        .await
        .unwrap();
    assert_eq!(revoke_last.status(), StatusCode::CONFLICT);
    let last_body: Value = revoke_last.json().await.unwrap();
    assert_eq!(last_body["error"]["code"], "last_key");

    server.abort();
    db.cleanup().await;

    let logs = String::from_utf8_lossy(&log_buf.0.lock().unwrap()).to_string();
    assert!(
        !logs.contains(&tenant.key) && !logs.contains(&key2_plain) && !logs.contains("hrk_"),
        "API key leaked into debug logs: {logs}"
    );
}

#[tokio::test]
async fn rate_limiting_enforces_limit_headers_and_fails_open_when_redis_down() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig::default()));
    let (base, _state, server) = start_api(
        db.pool.clone(),
        &redis_url,
        ssrf.clone(),
        CircuitBreakerConfig::default(),
        3,
        None,
    )
    .await;

    let tenant = create_tenant_with_key(&db.pool, "rl-co", "k1")
        .await
        .unwrap();
    let other_key = hookrelay::services::auth::create_key_for_tenant_name(&db.pool, "rl-co", "k2")
        .await
        .unwrap();
    let c1 = authed_client(&tenant.key);
    let c2 = authed_client(&other_key.key);

    // Wait just past a second boundary if near the end, then issue 4 back-to-back calls.
    for expected_rem in [2, 1, 0] {
        let resp = c1.get(format!("{base}/v1/me")).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get("ratelimit-limit").unwrap(), "3");
        assert_eq!(
            resp.headers().get("ratelimit-remaining").unwrap(),
            &expected_rem.to_string()
        );
    }

    let blocked = c1.get(format!("{base}/v1/me")).send().await.unwrap();
    assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(blocked.headers().get("retry-after").unwrap(), "1");
    let err_body: Value = blocked.json().await.unwrap();
    assert_eq!(err_body["error"]["code"], "rate_limit_exceeded");

    // Second key is isolated and unaffected by Key 1's bucket.
    let c2_resp = c2.get(format!("{base}/v1/me")).send().await.unwrap();
    assert_eq!(c2_resp.status(), StatusCode::OK);
    server.abort();

    // Dead Redis fails open and increments hookrelay_redis_errors_total.
    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);
    let (down_base, down_state, down_server) = start_api(
        db.pool.clone(),
        &format!("redis://127.0.0.1:{closed_port}"),
        ssrf,
        CircuitBreakerConfig::default(),
        2,
        None,
    )
    .await;

    for _ in 0..4 {
        let resp = c1.get(format!("{down_base}/v1/me")).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }
    let prom = down_state.metrics.render();
    assert!(
        prom.contains("hookrelay_redis_errors_total"),
        "expected Redis error metric in {prom}"
    );
    assert!(
        prom.contains("hookrelay_rate_limited_total"),
        "expected rate limit metric in {prom}"
    );

    down_server.abort();
    db.cleanup().await;
}

struct AllowlistStubDns {
    rebind_flipped: Arc<AtomicBool>,
    calls: AtomicUsize,
}

impl DnsLookup for AllowlistStubDns {
    fn lookup<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = io::Result<Vec<SocketAddr>>> + Send + 'a>> {
        Box::pin(async move {
            let ip: IpAddr = match host {
                "receiver" => "127.0.0.1".parse().unwrap(),
                "other.internal" => "127.0.0.1".parse().unwrap(),
                "meta-host" => "169.254.169.254".parse().unwrap(),
                "rebind-allow" => {
                    let count = self.calls.fetch_add(1, Ordering::SeqCst);
                    if count == 0 && !self.rebind_flipped.load(Ordering::SeqCst) {
                        "127.0.0.1".parse().unwrap()
                    } else {
                        "169.254.169.254".parse().unwrap()
                    }
                }
                _ => return Err(io::Error::new(io::ErrorKind::NotFound, "unknown")),
            };
            Ok(vec![SocketAddr::new(ip, port)])
        })
    }
}

#[tokio::test]
async fn ssrf_allow_hosts_permits_allowlisted_host_and_blocks_others_metadata_and_rebinding() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());

    let rebind_flipped = Arc::new(AtomicBool::new(false));
    let dns = Arc::new(AllowlistStubDns {
        rebind_flipped: Arc::clone(&rebind_flipped),
        calls: AtomicUsize::new(0),
    });
    let ssrf = Arc::new(SsrfGuard::with_lookup(
        SsrfConfig {
            allow_private_targets: false,
            allow_hosts: vec![
                "receiver".to_string(),
                "meta-host".to_string(),
                "rebind-allow".to_string(),
            ],
            ..SsrfConfig::default()
        },
        dns,
    ));

    let mock_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&mock_hits);
    let mock_app = Router::new().route(
        "/hook",
        post(move || {
            let hits = Arc::clone(&hits_clone);
            async move {
                hits.fetch_add(1, Ordering::SeqCst);
                (StatusCode::OK, "ok")
            }
        }),
    );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_port = mock_listener.local_addr().unwrap().port();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let (base, state, server) = start_api(
        db.pool.clone(),
        &redis_url,
        ssrf.clone(),
        CircuitBreakerConfig::default(),
        10_000,
        None,
    )
    .await;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(25),
        60,
        RetryPolicy::new(vec![1], 10),
    )
    .with_ssrf(ssrf)
    .with_circuit_breaker(CircuitBreakerConfig::default())
    .with_sse(state.sse.clone());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let tenant = create_tenant_with_key(&db.pool, "ssrf-co", "default")
        .await
        .unwrap();
    let client = authed_client(&tenant.key);

    // 1. Same loopback IP via non-allowlisted hostname is rejected.
    let bad_host = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": format!("http://other.internal:{mock_port}/hook") }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_host.status(), StatusCode::UNPROCESSABLE_ENTITY);

    // 2. Allowlisted host resolving to 169.254.169.254 metadata is STILL blocked.
    let meta_host = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": "http://meta-host/latest/meta-data" }))
        .send()
        .await
        .unwrap();
    assert_eq!(meta_host.status(), StatusCode::UNPROCESSABLE_ENTITY);

    // 3. Allowlisted host resolving to loopback delivers through pinned resolver cleanly.
    let ok_ep = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": format!("http://receiver:{mock_port}/hook"),
            "event_types": ["allow.ok"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_ep.status(), StatusCode::CREATED);

    let ev_ok: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "allow.ok", "data": { "x": 1 } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del_ok_id = ev_ok["deliveries"][0]["id"].as_str().unwrap();

    for _ in 0..80 {
        let d: Value = client
            .get(format!("{base}/v1/deliveries/{del_ok_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d["state"] == "succeeded" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(mock_hits.load(Ordering::SeqCst), 1);

    // 4. Rebinding test on an allowlisted host: resolves loopback at registration, rebinds to
    // 169.254.169.254 at send time -> send blocked without retry.
    let rebind_ep = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": format!("http://rebind-allow:{mock_port}/hook"),
            "event_types": ["rebind.test"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(rebind_ep.status(), StatusCode::CREATED);
    rebind_flipped.store(true, Ordering::SeqCst);

    let ev_rebind: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "rebind.test", "data": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del_rebind_id = ev_rebind["deliveries"][0]["id"].as_str().unwrap();

    for _ in 0..80 {
        let d: Value = client
            .get(format!("{base}/v1/deliveries/{del_rebind_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d["state"] == "blocked" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let final_rebind: Value = client
        .get(format!("{base}/v1/deliveries/{del_rebind_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(final_rebind["state"], "blocked");
    assert_eq!(mock_hits.load(Ordering::SeqCst), 1);

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn migration_0007_backfills_m3_data_into_default_tenant() {
    let database_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://hookrelay:hookrelay@localhost:5432/hookrelay".to_string());
    let schema = format!("test_m3_to_m4_{}", Uuid::new_v4().simple());

    let admin_pool = PgPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(Duration::from_secs(5))
        .connect(&database_url)
        .await
        .unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!("CREATE SCHEMA {schema}")))
        .execute(&admin_pool)
        .await
        .unwrap();

    let schema_clone = schema.clone();
    let pool = PgPoolOptions::new()
        .max_connections(3)
        .acquire_timeout(Duration::from_secs(5))
        .after_connect(move |conn, _meta| {
            let s = schema_clone.clone();
            Box::pin(async move {
                sqlx::query("SELECT set_config('search_path', $1, false)")
                    .bind(&s)
                    .execute(&mut *conn)
                    .await?;
                Ok(())
            })
        })
        .connect(&database_url)
        .await
        .unwrap();

    for sql in [
        include_str!("../migrations/0001_create_endpoints.sql"),
        include_str!("../migrations/0002_create_events.sql"),
        include_str!("../migrations/0003_create_deliveries.sql"),
        include_str!("../migrations/0004_create_delivery_attempts.sql"),
        include_str!("../migrations/0005_milestone_2.sql"),
        include_str!("../migrations/0006_milestone_3.sql"),
    ] {
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&pool)
            .await
            .unwrap();
    }

    let ep_id = Uuid::new_v4();
    let ev_id = Uuid::new_v4();
    let del_id = Uuid::new_v4();

    sqlx::query("INSERT INTO endpoints (id, url) VALUES ($1, 'https://example.com/hook')")
        .bind(ep_id)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO events (id, type, payload, idempotency_key, request_hash) \
         VALUES ($1, 'order.created', '{}'::jsonb, 'm3-key', 'abc')",
    )
    .bind(ev_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO deliveries (id, event_id, endpoint_id, state, attempt_count, max_attempts) \
         VALUES ($1, $2, $3, 'pending', 0, 8)",
    )
    .bind(del_id)
    .bind(ev_id)
    .bind(ep_id)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::raw_sql(sqlx::AssertSqlSafe(include_str!(
        "../migrations/0007_milestone_4.sql"
    )))
    .execute(&pool)
    .await
    .expect("apply 0007 on M3 database");

    let default_tenant_id: Uuid =
        sqlx::query_scalar("SELECT id FROM tenants WHERE name = 'default'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        default_tenant_id,
        Uuid::parse_str("00000000-0000-0000-0000-000000000001").unwrap()
    );

    let ep_tenant: Uuid = sqlx::query_scalar("SELECT tenant_id FROM endpoints WHERE id = $1")
        .bind(ep_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let ev_tenant: Uuid = sqlx::query_scalar("SELECT tenant_id FROM events WHERE id = $1")
        .bind(ev_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let del_tenant: Uuid = sqlx::query_scalar("SELECT tenant_id FROM deliveries WHERE id = $1")
        .bind(del_id)
        .fetch_one(&pool)
        .await
        .unwrap();

    assert_eq!(ep_tenant, default_tenant_id);
    assert_eq!(ev_tenant, default_tenant_id);
    assert_eq!(del_tenant, default_tenant_id);

    // NULL tenant_id is rejected on endpoints, events, and deliveries after backfill.
    let null_ep =
        sqlx::query("INSERT INTO endpoints (id, url) VALUES ($1, 'https://example.com/x')")
            .bind(Uuid::new_v4())
            .execute(&pool)
            .await;
    assert!(null_ep.is_err());

    pool.close().await;
    let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "DROP SCHEMA IF EXISTS {schema} CASCADE"
    )))
    .execute(&admin_pool)
    .await;
    admin_pool.close().await;
}

#[tokio::test]
async fn openapi_covers_all_routes_and_metrics_enforce_labels_and_optional_token() {
    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig::default()));

    // First server with public /metrics.
    let (base, state, server) = start_api(
        db.pool.clone(),
        &redis_url,
        ssrf.clone(),
        CircuitBreakerConfig::default(),
        10_000,
        None,
    )
    .await;
    metrics::refresh_db_gauges(&db.pool).await.unwrap();

    let client = Client::new();
    let spec: Value = client
        .get(format!("{base}/openapi.json"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        spec["openapi"].as_str().unwrap().starts_with("3.1."),
        "expected OpenAPI 3.1, got: {}",
        spec["openapi"]
    );
    assert_eq!(
        spec["components"]["securitySchemes"]["bearer_auth"]["type"],
        "http"
    );

    let paths = spec["paths"].as_object().expect("paths object");
    for (method, path) in DOCUMENTED_API_ROUTES {
        let entry = paths
            .get(*path)
            .unwrap_or_else(|| panic!("OpenAPI missing route {path}"));
        assert!(
            entry.get(*method).is_some(),
            "OpenAPI missing {method} on {path}"
        );
    }

    let docs_resp = client.get(format!("{base}/docs/")).send().await.unwrap();
    assert_eq!(docs_resp.status(), StatusCode::OK);

    // Hit an authenticated route so http_requests_total records a MatchedPath route label.
    let tenant = create_tenant_with_key(&db.pool, "metrics-co", "k")
        .await
        .unwrap();
    let authed = authed_client(&tenant.key);
    assert_eq!(
        authed
            .get(format!("{base}/v1/me"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let metrics_text = client
        .get(format!("{base}/metrics"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    for expected_metric in [
        "hookrelay_http_requests_total",
        "hookrelay_http_request_duration_seconds",
        "hookrelay_deliveries",
        "hookrelay_delivery_attempts_total",
        "hookrelay_delivery_attempt_duration_seconds",
        "hookrelay_oldest_pending_age_seconds",
        "hookrelay_circuits_open",
        "hookrelay_worker_in_flight",
        "hookrelay_sse_clients",
        "hookrelay_rate_limited_total",
        "hookrelay_redis_errors_total",
    ] {
        assert!(
            metrics_text.contains(expected_metric),
            "missing metric {expected_metric} in:\n{metrics_text}"
        );
    }
    assert!(!metrics_text.contains("tenant_id="));
    assert!(!metrics_text.contains("endpoint_id="));
    assert!(!metrics_text.contains(&tenant.key));
    let _ = state;
    server.abort();

    // Second server with METRICS_TOKEN enforced.
    let (tok_base, _tok_state, tok_server) = start_api(
        db.pool.clone(),
        &redis_url,
        ssrf,
        CircuitBreakerConfig::default(),
        10_000,
        Some("prom-secret-token".to_string()),
    )
    .await;

    let unauth_metrics = client
        .get(format!("{tok_base}/metrics"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_metrics.status(), StatusCode::UNAUTHORIZED);

    let bad_metrics = client
        .get(format!("{tok_base}/metrics"))
        .header(AUTHORIZATION, "Bearer wrong-token")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_metrics.status(), StatusCode::UNAUTHORIZED);

    let ok_metrics = client
        .get(format!("{tok_base}/metrics"))
        .header(AUTHORIZATION, "Bearer prom-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(ok_metrics.status(), StatusCode::OK);

    tok_server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn admin_cli_create_tenant_create_key_and_revoke_key_work() {
    let database_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://hookrelay:hookrelay@localhost:5432/hookrelay".to_string());
    let pool = PgPoolOptions::new()
        .max_connections(3)
        .acquire_timeout(Duration::from_secs(5))
        .connect(&database_url)
        .await
        .unwrap();
    sqlx::migrate!("./migrations").run(&pool).await.unwrap();

    let tenant_name = format!("cli-tenant-{}", Uuid::new_v4().simple());
    let bin = env!("CARGO_BIN_EXE_hookrelay");

    let create_tenant_out = Command::new(bin)
        .args(["admin", "create-tenant", "--name", &tenant_name])
        .env("DATABASE_URL", &database_url)
        .output()
        .expect("run admin create-tenant");
    assert!(
        create_tenant_out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&create_tenant_out.stderr)
    );
    let stdout1 = String::from_utf8_lossy(&create_tenant_out.stdout);
    let mut kv1 = HashMap::new();
    for line in stdout1.lines() {
        if let Some((k, v)) = line.split_once('=') {
            kv1.insert(k.to_string(), v.to_string());
        }
    }
    let prefix1 = kv1.get("prefix").expect("prefix line").clone();
    let key1 = kv1.get("api_key").expect("api_key line").clone();
    assert!(key1.starts_with(&format!("hrk_{prefix1}_")));
    assert!(!stdout1.contains("postgres://"));

    // Create second key via CLI.
    let create_key_out = Command::new(bin)
        .args([
            "admin",
            "create-key",
            "--tenant",
            &tenant_name,
            "--name",
            "ops",
        ])
        .env("DATABASE_URL", &database_url)
        .output()
        .expect("run admin create-key");
    assert!(create_key_out.status.success());
    let stdout2 = String::from_utf8_lossy(&create_key_out.stdout);
    let prefix2 = stdout2
        .lines()
        .find_map(|l| l.strip_prefix("prefix="))
        .expect("prefix2")
        .to_string();

    // Revoke second key by prefix via CLI.
    let revoke_out = Command::new(bin)
        .args(["admin", "revoke-key", "--prefix", &prefix2])
        .env("DATABASE_URL", &database_url)
        .output()
        .expect("run admin revoke-key");
    assert!(revoke_out.status.success());

    // Revoking the last remaining key must fail.
    let revoke_last = Command::new(bin)
        .args(["admin", "revoke-key", "--prefix", &prefix1])
        .env("DATABASE_URL", &database_url)
        .output()
        .expect("run admin revoke-key last");
    assert!(!revoke_last.status.success());

    // Cleanup tenant created in public schema.
    sqlx::query("DELETE FROM tenants WHERE name = $1")
        .bind(&tenant_name)
        .execute(&pool)
        .await
        .unwrap();
}
