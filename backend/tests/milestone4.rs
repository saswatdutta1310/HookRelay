use std::collections::{BTreeSet, HashMap};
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

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use hookrelay::config::{CircuitBreakerConfig, SsrfConfig};
use hookrelay::routes::DOCUMENTED_API_ROUTES;
use hookrelay::services::auth::{create_tenant_with_key, hash_api_key};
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
    let ok_hits = Arc::new(AtomicUsize::new(0));
    let ok_hits_clone = Arc::clone(&ok_hits);
    let mock_app = Router::new()
        .route(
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
        )
        .route(
            "/hook-ok",
            post(move || {
                let hits = Arc::clone(&ok_hits_clone);
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    (StatusCode::OK, "ok")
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
    let tenant_a_extra =
        hookrelay::services::auth::create_key_for_tenant_name(&db.pool, "alpha", "a-key-2")
            .await
            .unwrap();
    let tenant_b = create_tenant_with_key(&db.pool, "beta", "b-key")
        .await
        .unwrap();
    let client_a = authed_client(&tenant_a.key);
    let client_b = authed_client(&tenant_b.key);

    // Subscribe SSE streams for Tenant A, Tenant B (unfiltered), and Tenant B filtered to Tenant A's endpoint.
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

    // Tenant A registers two endpoints (for pagination cursor checks + delivery) and Tenant B registers one.
    let ep_a_aux: Value = client_a
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": format!("http://{mock_addr}/hook"),
            "event_types": ["aux.only"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_a: Value = client_a
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": format!("http://{mock_addr}/hook"),
            "event_types": ["order.created"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_a_id = ep_a["id"].as_str().unwrap();
    assert_ne!(ep_a_aux["id"].as_str().unwrap(), ep_a_id);

    let mut sse_b_filtered_a = client_b
        .get(format!("{base}/v1/stream?endpoint_id={ep_a_id}"))
        .send()
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(2), sse_b_filtered_a.chunk()).await;

    let ep_b: Value = client_b
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": format!("http://{mock_addr}/hook-ok"),
            "event_types": ["invoice.paid"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_b_id = ep_b["id"].as_str().unwrap();

    // Tenant A fires 2 failing events to open ep_a's circuit.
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
        assert_eq!(ev["deliveries"][0]["endpoint_id"], ep_a_id);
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
    let ep_a_open: Value = client_a
        .get(format!("{base}/v1/endpoints/{ep_a_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ep_a_open["circuit"]["state"], "open");

    // Tenant A sends an idempotent event (held in 'pending' while circuit is open).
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

    // Seed an explicit dead delivery + attempt for Tenant A so replay & attempts isolation can target it.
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
    sqlx::query(
        "INSERT INTO delivery_attempts (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class) \
         VALUES ($1, $2, 1, now(), 15, 503, 'http_5xx')",
    )
    .bind(Uuid::new_v4())
    .bind(dead_a_id)
    .execute(&db.pool)
    .await
    .unwrap();

    let ep_a_secret_count_before: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM endpoint_secrets WHERE endpoint_id = $1")
            .bind(Uuid::parse_str(ep_a_id).unwrap())
            .fetch_one(&db.pool)
            .await
            .unwrap();

    // Tenant B MUST receive 404 not_found (never 403 or 409) on EVERY Tenant A resource by ID.
    for (method, path) in [
        ("GET", format!("/v1/endpoints/{ep_a_id}")),
        ("POST", format!("/v1/endpoints/{ep_a_id}/rotate-secret")),
        ("POST", format!("/v1/endpoints/{ep_a_id}/circuit/reset")),
        ("GET", format!("/v1/events/{ev_a_id}")),
        ("GET", format!("/v1/deliveries/{del_a_id}")),
        ("GET", format!("/v1/deliveries/{dead_a_id}")),
        ("GET", format!("/v1/deliveries/{del_a_id}/attempts")),
        ("GET", format!("/v1/deliveries/{dead_a_id}/attempts")),
        ("POST", format!("/v1/deliveries/{dead_a_id}/replay")),
        ("POST", format!("/v1/deliveries/{del_a_id}/replay")),
        ("DELETE", format!("/v1/api-keys/{}", tenant_a.api_key_id)),
        (
            "DELETE",
            format!("/v1/api-keys/{}", tenant_a_extra.api_key_id),
        ),
    ] {
        let req = match method {
            "GET" => client_b.get(format!("{base}{path}")),
            "POST" => client_b.post(format!("{base}{path}")).json(&json!({})),
            "DELETE" => client_b.delete(format!("{base}{path}")),
            _ => unreachable!(),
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

    // Verify Tenant A's endpoint secret, circuit state, and API keys were untouched by Tenant B's 404 calls.
    let ep_a_secret_count_after: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM endpoint_secrets WHERE endpoint_id = $1")
            .bind(Uuid::parse_str(ep_a_id).unwrap())
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(ep_a_secret_count_before, ep_a_secret_count_after);
    let ep_a_still_open: Value = client_a
        .get(format!("{base}/v1/endpoints/{ep_a_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ep_a_still_open["circuit"]["state"], "open");
    assert_eq!(
        authed_client(&tenant_a_extra.key)
            .get(format!("{base}/v1/me"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Tenant B list/stats must never see Tenant A resources (including cursor forwarding).
    let a_eps_page1: Value = client_a
        .get(format!("{base}/v1/endpoints?limit=1"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let a_ep_cursor = a_eps_page1["next_cursor"].as_str().unwrap();

    let a_evs_page1: Value = client_a
        .get(format!("{base}/v1/events?limit=1"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let a_ev_cursor = a_evs_page1["next_cursor"].as_str().unwrap();

    let a_dels_page1: Value = client_a
        .get(format!("{base}/v1/deliveries?limit=1"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let a_del_cursor = a_dels_page1["next_cursor"].as_str().unwrap();

    let a_keys_page1: Value = client_a
        .get(format!("{base}/v1/api-keys?limit=1"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let a_key_cursor = a_keys_page1["next_cursor"].as_str().unwrap();

    let b_eps: Value = client_b
        .get(format!("{base}/v1/endpoints"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_eps["data"].as_array().unwrap().len(), 1);
    assert_eq!(b_eps["data"][0]["id"], ep_b_id);

    let b_eps_cur: Value = client_b
        .get(format!("{base}/v1/endpoints?cursor={a_ep_cursor}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for item in b_eps_cur["data"].as_array().unwrap() {
        assert_eq!(item["id"], ep_b_id);
    }

    let b_keys: Value = client_b
        .get(format!("{base}/v1/api-keys"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_keys["data"].as_array().unwrap().len(), 1);
    assert_eq!(b_keys["data"][0]["id"], tenant_b.api_key_id.to_string());

    let b_keys_cur: Value = client_b
        .get(format!("{base}/v1/api-keys?cursor={a_key_cursor}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for item in b_keys_cur["data"].as_array().unwrap() {
        assert_eq!(item["id"], tenant_b.api_key_id.to_string());
    }

    let b_evs: Value = client_b
        .get(format!("{base}/v1/events"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_evs["data"], json!([]));

    let b_evs_cur: Value = client_b
        .get(format!("{base}/v1/events?cursor={a_ev_cursor}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_evs_cur["data"], json!([]));

    // Tenant B idempotency key "shared-key-1" works independently of Tenant A and fans out only to ep_b.
    // Also matches Tenant A's event_type? Let's fire invoice.paid (ep_a ignores, ep_b matches).
    let ev_b_resp = client_b
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", "shared-key-1")
        .json(&json!({ "type": "invoice.paid", "data": { "marker": "beta-only" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_b_resp.status(), StatusCode::ACCEPTED);
    assert!(ev_b_resp.headers().get("idempotent-replayed").is_none());
    let ev_b_json: Value = ev_b_resp.json().await.unwrap();
    let ev_b_id = ev_b_json["event"]["id"].as_str().unwrap();
    let del_b_id = ev_b_json["deliveries"][0]["id"].as_str().unwrap();
    assert_eq!(ev_b_json["deliveries"].as_array().unwrap().len(), 1);
    assert_eq!(ev_b_json["deliveries"][0]["endpoint_id"], ep_b_id);

    // Tenant A's idempotency key "shared-key-1" replays Tenant A's event (and rejects mismatched payload with 409).
    let ev_a_replay = client_a
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", "shared-key-1")
        .json(&json!({ "type": "order.created", "data": { "marker": "alpha-only" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_a_replay.status(), StatusCode::OK);
    assert_eq!(
        ev_a_replay.headers().get("idempotent-replayed").unwrap(),
        "true"
    );
    let ev_a_replay_json: Value = ev_a_replay.json().await.unwrap();
    assert_eq!(ev_a_replay_json["event"]["id"], ev_a_id);

    let ev_a_conflict = client_a
        .post(format!("{base}/v1/events"))
        .header("Idempotency-Key", "shared-key-1")
        .json(&json!({ "type": "order.created", "data": { "marker": "tampered" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_a_conflict.status(), StatusCode::CONFLICT);

    // Worker executes Tenant B's delivery cleanly while Tenant A's ep_a circuit stays open.
    for _ in 0..80 {
        let d: Value = client_b
            .get(format!("{base}/v1/deliveries/{del_b_id}"))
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
    let del_b_done: Value = client_b
        .get(format!("{base}/v1/deliveries/{del_b_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_b_done["state"], "succeeded");
    assert_eq!(ok_hits.load(Ordering::SeqCst), 1);

    // Also verify worker recovers & delivers Tenant A once endpoint recovers and circuit is reset.
    fail_mock.store(false, Ordering::SeqCst);
    let reset_a = client_a
        .post(format!("{base}/v1/endpoints/{ep_a_id}/circuit/reset"))
        .send()
        .await
        .unwrap();
    assert_eq!(reset_a.status(), StatusCode::OK);
    for _ in 0..80 {
        let d: Value = client_a
            .get(format!("{base}/v1/deliveries/{del_a_id}"))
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
    let del_a_done: Value = client_a
        .get(format!("{base}/v1/deliveries/{del_a_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_a_done["state"], "succeeded");

    // Exhaustive GET /v1/deliveries filter & cursor combinations from Tenant B targeting Tenant A IDs.
    for query in [
        format!("event_id={ev_a_id}"),
        format!("endpoint_id={ep_a_id}"),
        format!("event_id={ev_a_id}&endpoint_id={ep_a_id}"),
        format!("event_id={ev_a_id}&endpoint_id={ep_b_id}"),
        format!("event_id={ev_b_id}&endpoint_id={ep_a_id}"),
        format!("event_id={ev_a_id}&state=dead"),
        format!("endpoint_id={ep_a_id}&state=succeeded"),
        format!("event_id={ev_a_id}&endpoint_id={ep_a_id}&state=dead"),
        format!("event_id={ev_a_id}&cursor={a_del_cursor}"),
        format!("endpoint_id={ep_a_id}&cursor={a_del_cursor}"),
    ] {
        let filtered: Value = client_b
            .get(format!("{base}/v1/deliveries?{query}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            filtered["data"],
            json!([]),
            "expected empty deliveries for Tenant B with query '{query}'"
        );
    }

    // Tenant B unfiltered deliveries & stats only see Tenant B's single succeeded delivery.
    let b_dels: Value = client_b
        .get(format!("{base}/v1/deliveries"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_dels["data"].as_array().unwrap().len(), 1);
    assert_eq!(b_dels["data"][0]["id"], del_b_id);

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
    assert_eq!(b_stats["deliveries"]["succeeded"], 1);

    // Exhaustive POST /v1/deliveries/replay filter combinations from Tenant B targeting Tenant A IDs.
    for payload in [
        json!({}),
        json!({ "endpoint_id": ep_a_id }),
        json!({ "event_id": ev_a_id }),
        json!({ "endpoint_id": ep_a_id, "event_id": ev_a_id }),
        json!({ "endpoint_id": ep_b_id, "event_id": ev_a_id }),
        json!({ "endpoint_id": ep_a_id, "event_id": ev_b_id }),
        json!({ "endpoint_id": ep_a_id, "created_since": "2020-01-01T00:00:00Z" }),
    ] {
        let b_bulk: Value = client_b
            .post(format!("{base}/v1/deliveries/replay"))
            .json(&payload)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            b_bulk["replayed"], 0,
            "expected 0 replayed for Tenant B bulk replay payload {payload}"
        );
    }

    // Tenant A's dead delivery stays dead after all Tenant B bulk replay attempts.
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

    // Confirm Tenant B's SSE streams (both unfiltered and ?endpoint_id={ep_a_id}) never receive Tenant A's events.
    let mut b_buf = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(200), sse_b.chunk()).await {
            Ok(Ok(Some(bytes))) => {
                b_buf.push_str(&String::from_utf8_lossy(&bytes));
                if b_buf.contains("invoice.paid") && b_buf.contains("succeeded") {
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
        !b_buf.contains("alpha-only")
            && !b_buf.contains("order.created")
            && !b_buf.contains(ep_a_id),
        "Tenant B SSE stream leaked Tenant A events: {b_buf}"
    );

    let mut b_filtered_buf = String::new();
    while let Ok(Ok(Some(bytes))) =
        tokio::time::timeout(Duration::from_millis(150), sse_b_filtered_a.chunk()).await
    {
        b_filtered_buf.push_str(&String::from_utf8_lossy(&bytes));
    }
    assert!(
        !b_filtered_buf.contains("alpha-only")
            && !b_filtered_buf.contains("order.created")
            && !b_filtered_buf.contains(ep_a_id)
            && !b_filtered_buf.contains("endpoint.circuit"),
        "Tenant B SSE stream filtered to ep_a_id leaked Tenant A events: {b_filtered_buf}"
    );

    let mut a_buf = String::new();
    let deadline_a = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline_a {
        match tokio::time::timeout(Duration::from_millis(200), sse_a.chunk()).await {
            Ok(Ok(Some(bytes))) => {
                a_buf.push_str(&String::from_utf8_lossy(&bytes));
                if a_buf.contains("order.created") && a_buf.contains("succeeded") {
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
        !a_buf.contains("beta-only") && !a_buf.contains("invoice.paid") && !a_buf.contains(ep_b_id),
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
    let other_tenant = create_tenant_with_key(&db.pool, "other-auth-co", "other")
        .await
        .unwrap();
    let unauthed = Client::new();

    // Public endpoints work without Authorization header.
    for public_path in ["/healthz", "/openapi.json", "/docs", "/docs/", "/metrics"] {
        let resp = unauthed
            .get(format!("{base}{public_path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "expected public 200 on {public_path}"
        );
    }

    // Every /v1 route rejects missing auth with generic 401 + WWW-Authenticate: Bearer.
    let sample_id = Uuid::new_v4();
    for (method, path) in [
        ("GET", "/v1/me".to_string()),
        ("GET", "/v1/api-keys".to_string()),
        ("POST", "/v1/api-keys".to_string()),
        ("DELETE", format!("/v1/api-keys/{sample_id}")),
        ("GET", "/v1/endpoints".to_string()),
        ("POST", "/v1/endpoints".to_string()),
        ("GET", format!("/v1/endpoints/{sample_id}")),
        ("POST", format!("/v1/endpoints/{sample_id}/rotate-secret")),
        ("POST", format!("/v1/endpoints/{sample_id}/circuit/reset")),
        ("POST", "/v1/ssrf/check".to_string()),
        ("GET", "/v1/stream".to_string()),
        ("GET", "/v1/events".to_string()),
        ("POST", "/v1/events".to_string()),
        ("GET", format!("/v1/events/{sample_id}")),
        ("GET", "/v1/deliveries".to_string()),
        ("GET", format!("/v1/deliveries/{sample_id}")),
        ("POST", format!("/v1/deliveries/{sample_id}/replay")),
        ("POST", "/v1/deliveries/replay".to_string()),
        ("GET", format!("/v1/deliveries/{sample_id}/attempts")),
        ("GET", "/v1/stats".to_string()),
    ] {
        let req = match method {
            "GET" => unauthed.get(format!("{base}{path}")),
            "POST" => unauthed.post(format!("{base}{path}")).json(&json!({})),
            "DELETE" => unauthed.delete(format!("{base}{path}")),
            _ => unreachable!(),
        };
        let resp = req.send().await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::UNAUTHORIZED,
            "expected 401 for unauthenticated {method} {path}"
        );
        assert_eq!(resp.headers().get("www-authenticate").unwrap(), "Bearer");
    }

    // Missing, wrong-scheme, invalid format, unknown prefix, wrong secret -> identical 401 envelope.
    let unknown_key = "hrk_unknown1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".to_string();
    let wrong_secret_key = format!(
        "hrk_{}_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        tenant.prefix
    );
    let bad_headers = [
        None,
        Some("Basic dXNlcjpwYXNz".to_string()),
        Some("Bearer not-a-hookrelay-key".to_string()),
        Some(format!("Bearer {unknown_key}")),
        Some(format!("Bearer {wrong_secret_key}")),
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

    // Empty key name rejected with 422 validation_error.
    let bad_create = client1
        .post(format!("{base}/v1/api-keys"))
        .json(&json!({ "name": "   " }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_create.status(), StatusCode::UNPROCESSABLE_ENTITY);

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

    // List keys supports cursor pagination and never exposes key plaintext or key_hash.
    let page1_resp = client1
        .get(format!("{base}/v1/api-keys?limit=1"))
        .send()
        .await
        .unwrap();
    assert_eq!(page1_resp.status(), StatusCode::OK);
    let page1_text = page1_resp.text().await.unwrap();
    assert!(!page1_text.contains(&tenant.key));
    assert!(!page1_text.contains(&key2_plain));
    assert!(!page1_text.contains("key_hash"));
    let page1_json: Value = serde_json::from_str(&page1_text).unwrap();
    assert_eq!(page1_json["data"].as_array().unwrap().len(), 1);
    let cursor = page1_json["next_cursor"].as_str().expect("next_cursor");
    let page2_json: Value = client1
        .get(format!("{base}/v1/api-keys?limit=1&cursor={cursor}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(page2_json["data"].as_array().unwrap().len(), 1);
    assert!(page2_json["next_cursor"].is_null());

    // Cross-tenant key deletion returns 404 not_found (never 403/409).
    let cross_del = client1
        .delete(format!("{base}/v1/api-keys/{}", other_tenant.api_key_id))
        .send()
        .await
        .unwrap();
    assert_eq!(cross_del.status(), StatusCode::NOT_FOUND);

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
    for expected_reason in [
        "missing_header",
        "malformed_header",
        "invalid_key_format",
        "unknown_prefix",
        "hash_mismatch",
        "revoked",
    ] {
        assert!(
            logs.contains(expected_reason),
            "expected debug rejection reason '{expected_reason}' in logs: {logs}"
        );
    }

    for sensitive in [&tenant.key, &key2_plain, &unknown_key, &wrong_secret_key] {
        assert!(
            !logs.contains(sensitive),
            "plaintext key leaked into logs: {logs}"
        );
        let digest = hash_api_key(sensitive);
        let hex_lower = hex::encode(digest);
        let hex_upper = hex_lower.to_ascii_uppercase();
        let b64_std = STANDARD.encode(digest);
        let b64_url = URL_SAFE_NO_PAD.encode(digest);
        for encoded_hash in [&hex_lower, &hex_upper, &b64_std, &b64_url] {
            assert!(
                !logs.contains(encoded_hash),
                "API key hash leaked into logs: {logs}"
            );
        }
    }
    assert!(
        !logs.contains("hrk_") && !logs.contains("not-a-hookrelay-key"),
        "API key prefix/token leaked into debug logs: {logs}"
    );
}

fn parse_prom_counter(prom_text: &str, metric_name: &str) -> u64 {
    prom_text
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.starts_with('#') || !trimmed.starts_with(metric_name) {
                return None;
            }
            let after_name = &trimmed[metric_name.len()..];
            if !after_name.starts_with(' ') && !after_name.starts_with('{') {
                return None;
            }
            trimmed.split_whitespace().last()?.parse::<u64>().ok()
        })
        .sum()
}

async fn wait_for_fresh_second_window() {
    let subsec_ms = chrono::Utc::now().timestamp_subsec_millis();
    if subsec_ms > 450 {
        tokio::time::sleep(Duration::from_millis(u64::from(1020 - subsec_ms))).await;
    }
}

#[tokio::test]
async fn rate_limiting_enforces_limit_headers_and_fails_open_when_redis_down() {
    let log_buf = SharedLogBuffer::default();
    let _guard = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::WARN)
            .with_writer(log_buf.clone())
            .with_ansi(false)
            .finish(),
    );

    let db = IsolatedDb::new().await;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig::default()));
    let (base, state, server) = start_api(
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
    let conc_key = hookrelay::services::auth::create_key_for_tenant_name(&db.pool, "rl-co", "k3")
        .await
        .unwrap();
    let c1 = authed_client(&tenant.key);
    let c2 = authed_client(&other_key.key);
    let c3 = authed_client(&conc_key.key);

    // Align to the start of a fresh 1-second fixed window so all 4 calls land in the same second.
    wait_for_fresh_second_window().await;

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
    assert_eq!(blocked.headers().get("ratelimit-limit").unwrap(), "3");
    assert_eq!(blocked.headers().get("ratelimit-remaining").unwrap(), "0");
    let err_body: Value = blocked.json().await.unwrap();
    assert_eq!(err_body["error"]["code"], "rate_limit_exceeded");

    // Second key is isolated and unaffected by Key 1's bucket.
    let c2_resp = c2.get(format!("{base}/v1/me")).send().await.unwrap();
    assert_eq!(c2_resp.status(), StatusCode::OK);

    // Atomic enforcement under concurrent burst on Key 3 within one second.
    wait_for_fresh_second_window().await;
    let mut burst = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let client = c3.clone();
        let url = format!("{base}/v1/me");
        burst.spawn(async move { client.get(url).send().await.unwrap().status() });
    }
    let mut ok_count = 0usize;
    let mut limited_count = 0usize;
    while let Some(res) = burst.join_next().await {
        match res.unwrap() {
            StatusCode::OK => ok_count += 1,
            StatusCode::TOO_MANY_REQUESTS => limited_count += 1,
            other => panic!("unexpected status in burst: {other}"),
        }
    }
    assert_eq!(ok_count, 3);
    assert_eq!(limited_count, 5);

    // Next second window resets the bucket.
    tokio::time::sleep(Duration::from_millis(1050)).await;
    let after_window = c1.get(format!("{base}/v1/me")).send().await.unwrap();
    assert_eq!(after_window.status(), StatusCode::OK);
    assert_eq!(
        after_window.headers().get("ratelimit-remaining").unwrap(),
        "2"
    );

    let rate_limited_before =
        parse_prom_counter(&state.metrics.render(), "hookrelay_rate_limited_total");
    assert!(
        rate_limited_before >= 6,
        "expected >=6 rate limit increments, got {rate_limited_before}"
    );
    server.abort();

    // Dead Redis fails open, logs a warn without the key, and increments hookrelay_redis_errors_total.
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

    let redis_errs_before =
        parse_prom_counter(&down_state.metrics.render(), "hookrelay_redis_errors_total");
    for _ in 0..4 {
        let resp = c1.get(format!("{down_base}/v1/me")).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get("ratelimit-limit").unwrap(), "2");
        assert_eq!(resp.headers().get("ratelimit-remaining").unwrap(), "2");
    }
    let prom = down_state.metrics.render();
    let redis_errs_after = parse_prom_counter(&prom, "hookrelay_redis_errors_total");
    assert!(
        redis_errs_after > redis_errs_before,
        "expected hookrelay_redis_errors_total to increment ({redis_errs_before} -> {redis_errs_after}) in:\n{prom}"
    );
    assert!(
        parse_prom_counter(&prom, "hookrelay_rate_limited_total") >= 6,
        "expected hookrelay_rate_limited_total in:\n{prom}"
    );

    down_server.abort();
    db.cleanup().await;

    let logs = String::from_utf8_lossy(&log_buf.0.lock().unwrap()).to_string();
    assert!(
        logs.contains("WARN") && logs.contains("Redis rate limiter unavailable; failing open"),
        "expected WARN fail-open log when Redis is down, got: {logs}"
    );
    assert!(
        !logs.contains(&tenant.key) && !logs.contains("hrk_"),
        "API key leaked into rate-limit warn logs: {logs}"
    );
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
                "receiver" | "sub.receiver" | "other.internal" => "127.0.0.1".parse().unwrap(),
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

    // 1. Same loopback IP via non-allowlisted hostname (or non-exact subdomain) is rejected.
    for blocked_host in ["other.internal", "sub.receiver"] {
        let bad_host = client
            .post(format!("{base}/v1/endpoints"))
            .json(&json!({ "url": format!("http://{blocked_host}:{mock_port}/hook") }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            bad_host.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for non-allowlisted host {blocked_host}"
        );
    }

    // Dry-run /v1/ssrf/check mirrors exact allowlist policy.
    let dry_ok: Value = client
        .post(format!("{base}/v1/ssrf/check"))
        .json(&json!({ "url": format!("http://receiver:{mock_port}/hook") }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dry_ok["allowed"], true);
    let dry_meta: Value = client
        .post(format!("{base}/v1/ssrf/check"))
        .json(&json!({ "url": "http://meta-host/latest/meta-data" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dry_meta["allowed"], false);
    assert_eq!(dry_meta["category"], "cloud_metadata");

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

    let ep1_id = Uuid::new_v4();
    let ep2_id = Uuid::new_v4();
    let ev1_id = Uuid::new_v4();
    let ev2_id = Uuid::new_v4();
    let del1_id = Uuid::new_v4();
    let del2_id = Uuid::new_v4();

    sqlx::query(
        "INSERT INTO endpoints (id, url, description, event_types) VALUES \
         ($1, 'https://example.com/hook-1', 'primary', ARRAY['order.created']), \
         ($2, 'https://example.com/hook-2', 'secondary', '{}')",
    )
    .bind(ep1_id)
    .bind(ep2_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO endpoint_secrets (id, endpoint_id, secret) VALUES ($1, $2, 'whsec_test_secret_1')")
        .bind(Uuid::new_v4())
        .bind(ep1_id)
        .execute(&pool)
        .await
        .unwrap();

    sqlx::query(
        "INSERT INTO events (id, type, payload, idempotency_key, request_hash) VALUES \
         ($1, 'order.created', '{\"order_id\":1}'::jsonb, 'm3-key', 'abc'), \
         ($2, 'order.paid', '{\"order_id\":2}'::jsonb, NULL, NULL)",
    )
    .bind(ev1_id)
    .bind(ev2_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO deliveries (id, event_id, endpoint_id, state, attempt_count, max_attempts) VALUES \
         ($1, $2, $3, 'pending', 0, 8), \
         ($4, $5, $6, 'dead', 8, 8)",
    )
    .bind(del1_id)
    .bind(ev1_id)
    .bind(ep1_id)
    .bind(del2_id)
    .bind(ev2_id)
    .bind(ep2_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO delivery_attempts (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class) \
         VALUES ($1, $2, 1, now(), 42, 500, 'http_5xx')",
    )
    .bind(Uuid::new_v4())
    .bind(del2_id)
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

    let non_default_endpoints: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM endpoints WHERE tenant_id <> $1")
            .bind(default_tenant_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let non_default_events: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM events WHERE tenant_id <> $1")
            .bind(default_tenant_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let non_default_deliveries: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM deliveries WHERE tenant_id <> $1")
            .bind(default_tenant_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(non_default_endpoints, 0);
    assert_eq!(non_default_events, 0);
    assert_eq!(non_default_deliveries, 0);

    // NULL tenant_id is rejected on endpoints, events, and deliveries after backfill.
    let null_ep =
        sqlx::query("INSERT INTO endpoints (id, url) VALUES ($1, 'https://example.com/x')")
            .bind(Uuid::new_v4())
            .execute(&pool)
            .await;
    assert!(null_ep.is_err());

    let null_ev = sqlx::query(
        "INSERT INTO events (id, type, payload) VALUES ($1, 'order.created', '{}'::jsonb)",
    )
    .bind(Uuid::new_v4())
    .execute(&pool)
    .await;
    assert!(null_ev.is_err());

    let null_del = sqlx::query(
        "INSERT INTO deliveries (id, event_id, endpoint_id, state, attempt_count, max_attempts) \
         VALUES ($1, $2, $3, 'pending', 0, 8)",
    )
    .bind(Uuid::new_v4())
    .bind(ev1_id)
    .bind(ep1_id)
    .execute(&pool)
    .await;
    assert!(null_del.is_err());

    // Idempotency key uniqueness is scoped per tenant_id.
    let second_tenant_id = Uuid::new_v4();
    sqlx::query("INSERT INTO tenants (id, name) VALUES ($1, 'second')")
        .bind(second_tenant_id)
        .execute(&pool)
        .await
        .unwrap();
    let same_tenant_dup = sqlx::query(
        "INSERT INTO events (id, tenant_id, type, payload, idempotency_key, request_hash) \
         VALUES ($1, $2, 'order.created', '{}'::jsonb, 'm3-key', 'abc')",
    )
    .bind(Uuid::new_v4())
    .bind(default_tenant_id)
    .execute(&pool)
    .await;
    assert!(same_tenant_dup.is_err());
    sqlx::query(
        "INSERT INTO events (id, tenant_id, type, payload, idempotency_key, request_hash) \
         VALUES ($1, $2, 'order.created', '{}'::jsonb, 'm3-key', 'abc')",
    )
    .bind(Uuid::new_v4())
    .bind(second_tenant_id)
    .execute(&pool)
    .await
    .expect("same idempotency_key allowed on second tenant");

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
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    }));
    let cb = CircuitBreakerConfig {
        failure_threshold: 1,
        open_secs: 60,
        max_open_secs: 120,
    };

    // First server with public /metrics, live worker, and periodic DB gauge refresher.
    let (base, state, server) =
        start_api(db.pool.clone(), &redis_url, ssrf.clone(), cb, 10_000, None).await;
    metrics::refresh_db_gauges(&db.pool).await.unwrap();

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let gauge_handle = tokio::spawn(metrics::run_db_gauge_refresher_with_interval(
        db.pool.clone(),
        Duration::from_millis(50),
        shutdown_rx.clone(),
    ));

    let mock_app = Router::new()
        .route("/ok", post(|| async { (StatusCode::OK, "ok") }))
        .route(
            "/fail",
            post(|| async { (StatusCode::SERVICE_UNAVAILABLE, "down") }),
        );
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(25),
        60,
        RetryPolicy::new(vec![1], 10),
    )
    .with_ssrf(ssrf.clone())
    .with_circuit_breaker(cb)
    .with_sse(state.sse.clone());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let client = Client::new();
    let spec_resp = client
        .get(format!("{base}/openapi.json"))
        .send()
        .await
        .unwrap();
    assert_eq!(spec_resp.status(), StatusCode::OK);
    let spec: Value = spec_resp.json().await.unwrap();
    assert!(
        spec["openapi"].as_str().unwrap().starts_with("3.1."),
        "expected OpenAPI 3.1, got: {}",
        spec["openapi"]
    );
    assert_eq!(
        spec["components"]["securitySchemes"]["bearer_auth"]["type"],
        "http"
    );
    assert_eq!(
        spec["components"]["securitySchemes"]["bearer_auth"]["scheme"],
        "bearer"
    );
    let health_props = spec["components"]["schemas"]["HealthResponse"]["properties"]
        .as_object()
        .expect("HealthResponse properties");
    assert!(
        health_props.contains_key("version"),
        "expected version property on HealthResponse schema: {health_props:?}"
    );

    let paths = spec["paths"].as_object().expect("paths object");
    let expected_routes: BTreeSet<(String, String)> = DOCUMENTED_API_ROUTES
        .iter()
        .map(|(m, p)| ((*m).to_string(), (*p).to_string()))
        .collect();
    let mut spec_routes = BTreeSet::new();
    for (path, item) in paths {
        let obj = item.as_object().expect("path item object");
        for method in ["get", "post", "put", "patch", "delete"] {
            if let Some(op) = obj.get(method) {
                spec_routes.insert((method.to_string(), path.clone()));
                if path.starts_with("/v1/") {
                    let has_bearer = op["security"]
                        .as_array()
                        .is_some_and(|arr| arr.iter().any(|s| s.get("bearer_auth").is_some()));
                    assert!(
                        has_bearer,
                        "expected bearer_auth security requirement on {method} {path}"
                    );
                }
            }
        }
    }
    assert_eq!(
        spec_routes, expected_routes,
        "OpenAPI routes must match DOCUMENTED_API_ROUTES exactly"
    );

    let docs_root_resp = client.get(format!("{base}/docs")).send().await.unwrap();
    assert_eq!(docs_root_resp.status(), StatusCode::OK);

    let docs_resp = client.get(format!("{base}/docs/")).send().await.unwrap();
    assert_eq!(docs_resp.status(), StatusCode::OK);
    let docs_ct = docs_resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        docs_ct.contains("text/html"),
        "expected text/html on /docs/, got: {docs_ct}"
    );
    let docs_html = docs_resp.text().await.unwrap();
    assert!(
        docs_html.to_ascii_lowercase().contains("swagger-ui")
            && docs_html.contains("swagger-initializer.js"),
        "expected Swagger UI HTML on /docs/, got: {docs_html}"
    );

    let swagger_init = client
        .get(format!("{base}/docs/swagger-initializer.js"))
        .send()
        .await
        .unwrap();
    assert_eq!(swagger_init.status(), StatusCode::OK);
    let swagger_init_js = swagger_init.text().await.unwrap();
    assert!(
        swagger_init_js.contains("/openapi.json"),
        "expected /openapi.json in swagger-initializer.js, got: {swagger_init_js}"
    );

    let tenant = create_tenant_with_key(&db.pool, "metrics-co", "k")
        .await
        .unwrap();
    let authed = authed_client(&tenant.key);

    let before_text = client
        .get(format!("{base}/metrics"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let success_before = parse_prom_counter(
        &before_text,
        r#"hookrelay_delivery_attempts_total{outcome="success"}"#,
    );
    let fail_before = parse_prom_counter(
        &before_text,
        r#"hookrelay_delivery_attempts_total{outcome="http_5xx"}"#,
    );
    let attempt_dur_before = parse_prom_counter(
        &before_text,
        "hookrelay_delivery_attempt_duration_seconds_count",
    );

    // Live send -> deliver (200) + fail (503 -> open circuit) + unmatched probe + parameterized GET.
    let ep_ok: Value = authed
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": format!("http://{mock_addr}/ok") }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_fail: Value = authed
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": format!("http://{mock_addr}/fail") }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_ok_id = ep_ok["id"].as_str().unwrap().to_string();
    let ep_fail_id = ep_fail["id"].as_str().unwrap().to_string();

    let ev_resp = authed
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "order.created", "data": { "n": 1 } }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_resp.status(), StatusCode::ACCEPTED);
    let ev_json: Value = ev_resp.json().await.unwrap();
    let ev_id = ev_json["event"]["id"].as_str().unwrap().to_string();
    let deliveries = ev_json["deliveries"].as_array().unwrap();
    assert_eq!(deliveries.len(), 2);
    let del_ok_id = deliveries
        .iter()
        .find(|d| d["endpoint_id"] == ep_ok_id)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let del_fail_id = deliveries
        .iter()
        .find(|d| d["endpoint_id"] == ep_fail_id)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    for _ in 0..80 {
        let d_ok: Value = authed
            .get(format!("{base}/v1/deliveries/{del_ok_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let d_fail: Value = authed
            .get(format!("{base}/v1/deliveries/{del_fail_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if d_ok["state"] == "succeeded" && d_fail["attempt_count"].as_i64().unwrap_or(0) >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Hit unmatched path to ensure route label collapses to /unmatched.
    let probe_404 = client
        .get(format!("{base}/unmatched-probe-999"))
        .send()
        .await
        .unwrap();
    assert_eq!(probe_404.status(), StatusCode::NOT_FOUND);

    // Wait for the periodic DB gauge refresher loop to pick up succeeded delivery & open circuit.
    let mut metrics_text = String::new();
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(60)).await;
        let resp = client.get(format!("{base}/metrics")).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let text = resp.text().await.unwrap();
        let succ_gauge = parse_prom_counter(&text, r#"hookrelay_deliveries{state="succeeded"}"#);
        let open_gauge = parse_prom_counter(&text, "hookrelay_circuits_open");
        metrics_text = text;
        if succ_gauge >= 1 && open_gauge >= 1 {
            break;
        }
    }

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

    // Live counters & DB gauges reflect the send / deliver / fail run.
    assert!(
        parse_prom_counter(
            &metrics_text,
            r#"hookrelay_delivery_attempts_total{outcome="success"}"#,
        ) > success_before,
        "expected success delivery attempt counter to increment in:\n{metrics_text}"
    );
    assert!(
        parse_prom_counter(
            &metrics_text,
            r#"hookrelay_delivery_attempts_total{outcome="http_5xx"}"#,
        ) > fail_before,
        "expected http_5xx delivery attempt counter to increment in:\n{metrics_text}"
    );
    assert!(
        parse_prom_counter(
            &metrics_text,
            "hookrelay_delivery_attempt_duration_seconds_count",
        ) > attempt_dur_before,
        "expected delivery attempt duration histogram count to increment in:\n{metrics_text}"
    );
    assert!(
        parse_prom_counter(&metrics_text, r#"hookrelay_deliveries{state="succeeded"}"#) >= 1,
        "expected hookrelay_deliveries{{state=\"succeeded\"}} >= 1 in:\n{metrics_text}"
    );
    assert!(
        parse_prom_counter(&metrics_text, "hookrelay_circuits_open") >= 1,
        "expected hookrelay_circuits_open >= 1 in:\n{metrics_text}"
    );
    assert!(
        metrics_text.contains(r#"route="/v1/events""#)
            && metrics_text.contains(r#"route="/v1/deliveries/{id}""#)
            && metrics_text.contains(r#"route="/unmatched""#),
        "expected templated route labels in:\n{metrics_text}"
    );

    // Strictly reject forbidden high-cardinality labels and any leaked IDs/secrets/raw paths.
    for forbidden in [
        "tenant_id=",
        "endpoint_id=",
        "event_id=",
        "delivery_id=",
        "api_key_id=",
        "url=",
        "secret=",
        "host=",
        "unmatched-probe-999",
        tenant.key.as_str(),
        &tenant.tenant_id.to_string(),
        &ep_ok_id,
        &ep_fail_id,
        &ev_id,
        &del_ok_id,
        &del_fail_id,
    ] {
        assert!(
            !metrics_text.contains(forbidden),
            "forbidden label or identifier '{forbidden}' leaked into /metrics:\n{metrics_text}"
        );
    }

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    let _ = gauge_handle.await;
    mock_server.abort();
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
