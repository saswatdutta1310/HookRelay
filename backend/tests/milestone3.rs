use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State as AxumState;
use axum::http::header::AUTHORIZATION;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::routing::post;
use chrono::Utc;
use reqwest::Client;
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpListener;
use tokio::sync::watch;
use uuid::Uuid;

use hookrelay::config::{CircuitBreakerConfig, SsrfConfig};
use hookrelay::services::auth::create_tenant_with_key;
use hookrelay::services::retry::RetryPolicy;
use hookrelay::services::signing::{DEFAULT_SIGNATURE_TOLERANCE_SECS, verify_webhook_signature};
use hookrelay::services::sse::SseHub;
use hookrelay::services::ssrf::{DnsLookup, SsrfGuard};
use hookrelay::services::worker::{WorkerConfig, run_worker};
use hookrelay::{AppState, build_app};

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
        let schema = format!("test_m3_{}", Uuid::new_v4().simple());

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
            .max_connections(20)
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

        let provisioned = create_tenant_with_key(&pool, "m3-test", "default")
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

struct SequenceDnsLookup {
    routes: Mutex<HashMap<String, Vec<Vec<IpAddr>>>>,
    calls: Mutex<HashMap<String, usize>>,
}

impl SequenceDnsLookup {
    fn new(entries: Vec<(&str, Vec<Vec<IpAddr>>)>) -> Arc<Self> {
        let mut routes = HashMap::new();
        for (host, seq) in entries {
            routes.insert(host.to_string(), seq);
        }
        Arc::new(Self {
            routes: Mutex::new(routes),
            calls: Mutex::new(HashMap::new()),
        })
    }

    fn call_count(&self, host: &str) -> usize {
        *self.calls.lock().unwrap().get(host).unwrap_or(&0)
    }
}

impl DnsLookup for SequenceDnsLookup {
    fn lookup<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = io::Result<Vec<SocketAddr>>> + Send + 'a>> {
        Box::pin(async move {
            let mut calls = self.calls.lock().unwrap();
            let idx = *calls.get(host).unwrap_or(&0);
            calls.insert(host.to_string(), idx + 1);
            drop(calls);

            let routes = self.routes.lock().unwrap();
            let Some(seq) = routes.get(host) else {
                return Err(io::Error::new(io::ErrorKind::NotFound, "unknown host"));
            };
            let ips = seq
                .get(idx)
                .or_else(|| seq.last())
                .cloned()
                .unwrap_or_default();
            Ok(ips
                .into_iter()
                .map(|ip| SocketAddr::new(ip, port))
                .collect())
        })
    }
}

#[derive(Clone, Default)]
struct CapturedWebhook {
    headers: HashMap<String, String>,
    raw_body: Vec<u8>,
}

async fn start_api_with(
    pool: PgPool,
    ssrf: Arc<SsrfGuard>,
    cb: CircuitBreakerConfig,
    sse: SseHub,
) -> (String, AppState, tokio::task::JoinHandle<()>) {
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let state =
        AppState::with_settings(pool, &redis_url, ssrf, cb, sse, 10_000, None).expect("AppState");
    let app = build_app(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), state, server)
}

#[tokio::test]
async fn signing_and_secret_rotation_overlap_and_zero_overlap() {
    let db = IsolatedDb::new().await;
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    }));
    let (base, state, server) = start_api_with(
        db.pool.clone(),
        ssrf.clone(),
        CircuitBreakerConfig::default(),
        SseHub::default(),
    )
    .await;

    let captured: Arc<Mutex<Vec<CapturedWebhook>>> = Arc::new(Mutex::new(Vec::new()));
    let cap_clone = Arc::clone(&captured);
    let mock_app = Router::new()
        .route(
            "/hook",
            post(
                move |AxumState(cap): AxumState<Arc<Mutex<Vec<CapturedWebhook>>>>,
                      headers: HeaderMap,
                      body: axum::body::Bytes| async move {
                    let mut hmap = HashMap::new();
                    for (k, v) in &headers {
                        if let Ok(s) = v.to_str() {
                            hmap.insert(k.as_str().to_ascii_lowercase(), s.to_string());
                        }
                    }
                    cap.lock().unwrap().push(CapturedWebhook {
                        headers: hmap,
                        raw_body: body.to_vec(),
                    });
                    (StatusCode::OK, "ok")
                },
            ),
        )
        .with_state(cap_clone);
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(30),
        60,
        RetryPolicy::new(vec![1], 60),
    )
    .with_ssrf(ssrf)
    .with_sse(state.sse.clone());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let client = db.authed_client();
    let create_ep: Value = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": format!("http://{mock_addr}/hook") }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_id = create_ep["id"].as_str().unwrap().to_string();
    let secret_1 = create_ep["secret"].as_str().unwrap().to_string();
    assert!(secret_1.starts_with("whsec_"));

    // 1. Send first event -> single signature verifying with secret_1.
    let ev1: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "order.created", "data": { "n": 1 } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del1_id = ev1["deliveries"][0]["id"].as_str().unwrap().to_string();

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d: Value = client
                .get(format!("{base}/v1/deliveries/{del1_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if d["state"] == "succeeded" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("first delivery succeeded");

    {
        let caps = captured.lock().unwrap();
        assert_eq!(caps.len(), 1);
        let c = &caps[0];
        let now = Utc::now().timestamp();
        verify_webhook_signature(
            &secret_1,
            &c.headers["webhook-id"],
            &c.headers["webhook-timestamp"],
            &c.raw_body,
            &c.headers["webhook-signature"],
            now,
            DEFAULT_SIGNATURE_TOLERANCE_SECS,
        )
        .expect("secret_1 verifies first delivery");
        assert!(!c.headers["webhook-signature"].contains(' '));
    }

    // 2. Rotate secret with invalid overlap -> 422.
    let bad_rot = client
        .post(format!("{base}/v1/endpoints/{ep_id}/rotate-secret"))
        .json(&json!({ "overlap_secs": 604801 }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_rot.status(), StatusCode::UNPROCESSABLE_ENTITY);

    // 3. Rotate secret with 3600s overlap -> returns secret_2 once; both verify!
    let rot_resp = client
        .post(format!("{base}/v1/endpoints/{ep_id}/rotate-secret"))
        .json(&json!({ "overlap_secs": 3600 }))
        .send()
        .await
        .unwrap();
    assert_eq!(rot_resp.status(), StatusCode::OK);
    let rot_body: Value = rot_resp.json().await.unwrap();
    let secret_2 = rot_body["secret"].as_str().unwrap().to_string();
    assert_ne!(secret_1, secret_2);

    // GET /v1/endpoints/{id} never exposes secrets.
    let ep_get: Value = client
        .get(format!("{base}/v1/endpoints/{ep_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(ep_get.get("secret").is_none());

    let ev2: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "order.created", "data": { "n": 2 } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del2_id = ev2["deliveries"][0]["id"].as_str().unwrap().to_string();

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d: Value = client
                .get(format!("{base}/v1/deliveries/{del2_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if d["state"] == "succeeded" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("second delivery succeeded");

    {
        let caps = captured.lock().unwrap();
        assert_eq!(caps.len(), 2);
        let c = &caps[1];
        let sig_hdr = &c.headers["webhook-signature"];
        assert!(sig_hdr.contains(' '), "expected two signatures: {sig_hdr}");
        let now = Utc::now().timestamp();
        verify_webhook_signature(
            &secret_1,
            &c.headers["webhook-id"],
            &c.headers["webhook-timestamp"],
            &c.raw_body,
            sig_hdr,
            now,
            DEFAULT_SIGNATURE_TOLERANCE_SECS,
        )
        .expect("old secret verifies during overlap");
        verify_webhook_signature(
            &secret_2,
            &c.headers["webhook-id"],
            &c.headers["webhook-timestamp"],
            &c.raw_body,
            sig_hdr,
            now,
            DEFAULT_SIGNATURE_TOLERANCE_SECS,
        )
        .expect("new secret verifies during overlap");
    }

    // 4. Rotate with overlap_secs=0 -> immediately expires secret_1 and secret_2.
    let rot0: Value = client
        .post(format!("{base}/v1/endpoints/{ep_id}/rotate-secret"))
        .json(&json!({ "overlap_secs": 0 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let secret_3 = rot0["secret"].as_str().unwrap().to_string();

    let ev3: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "order.created", "data": { "n": 3 } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del3_id = ev3["deliveries"][0]["id"].as_str().unwrap().to_string();

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d: Value = client
                .get(format!("{base}/v1/deliveries/{del3_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if d["state"] == "succeeded" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("third delivery succeeded");

    {
        let caps = captured.lock().unwrap();
        assert_eq!(caps.len(), 3);
        let c = &caps[2];
        let sig_hdr = &c.headers["webhook-signature"];
        assert!(
            !sig_hdr.contains(' '),
            "expected single signature: {sig_hdr}"
        );
        let now = Utc::now().timestamp();
        verify_webhook_signature(
            &secret_3,
            &c.headers["webhook-id"],
            &c.headers["webhook-timestamp"],
            &c.raw_body,
            sig_hdr,
            now,
            DEFAULT_SIGNATURE_TOLERANCE_SECS,
        )
        .expect("secret_3 verifies");
        assert!(
            verify_webhook_signature(
                &secret_1,
                &c.headers["webhook-id"],
                &c.headers["webhook-timestamp"],
                &c.raw_body,
                sig_hdr,
                now,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            )
            .is_err()
        );
        assert!(
            verify_webhook_signature(
                &secret_2,
                &c.headers["webhook-id"],
                &c.headers["webhook-timestamp"],
                &c.raw_body,
                sig_hdr,
                now,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            )
            .is_err()
        );
    }

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn signing_overlap_natural_expiry_empty_body_404_and_retry_stability() {
    let db = IsolatedDb::new().await;
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    }));
    let (base, state, server) = start_api_with(
        db.pool.clone(),
        ssrf.clone(),
        CircuitBreakerConfig::default(),
        SseHub::default(),
    )
    .await;

    let fail_first_once = Arc::new(AtomicBool::new(true));
    let fail_flag = Arc::clone(&fail_first_once);
    let captured: Arc<Mutex<Vec<CapturedWebhook>>> = Arc::new(Mutex::new(Vec::new()));
    let cap_clone = Arc::clone(&captured);
    let mock_app = Router::new()
        .route(
            "/hook",
            post(
                move |AxumState(cap): AxumState<Arc<Mutex<Vec<CapturedWebhook>>>>,
                      headers: HeaderMap,
                      body: axum::body::Bytes| {
                    let flag = Arc::clone(&fail_flag);
                    async move {
                        let mut hmap = HashMap::new();
                        for (k, v) in &headers {
                            if let Ok(s) = v.to_str() {
                                hmap.insert(k.as_str().to_ascii_lowercase(), s.to_string());
                            }
                        }
                        cap.lock().unwrap().push(CapturedWebhook {
                            headers: hmap,
                            raw_body: body.to_vec(),
                        });
                        if flag.swap(false, Ordering::SeqCst) {
                            (StatusCode::SERVICE_UNAVAILABLE, "retry me")
                        } else {
                            (StatusCode::OK, "ok")
                        }
                    }
                },
            ),
        )
        .with_state(cap_clone);
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(30),
        60,
        RetryPolicy::new(vec![1], 60),
    )
    .with_ssrf(ssrf)
    .with_sse(state.sse.clone());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let client = db.authed_client();

    // Unknown endpoint returns 404 not_found.
    let missing = client
        .post(format!(
            "{base}/v1/endpoints/{}/rotate-secret",
            Uuid::new_v4()
        ))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    let create_ep: Value = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": format!("http://{mock_addr}/hook") }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_id = create_ep["id"].as_str().unwrap().to_string();
    let secret_1 = create_ep["secret"].as_str().unwrap().to_string();

    // Retry test: attempt 1 returns 503, attempt 2 (~1s later) returns 200.
    // webhook-id stays stable; webhook-timestamp and webhook-signature refresh per attempt.
    let ev_retry: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "order.retried", "data": { "attempt_test": true } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let retry_del_id = ev_retry["deliveries"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let d: Value = client
                .get(format!("{base}/v1/deliveries/{retry_del_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if d["state"] == "succeeded" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("retried delivery succeeded");

    {
        let caps = captured.lock().unwrap();
        assert_eq!(caps.len(), 2);
        let a1 = &caps[0];
        let a2 = &caps[1];
        assert_eq!(a1.headers["webhook-id"], a2.headers["webhook-id"]);
        let ts1: i64 = a1.headers["webhook-timestamp"].parse().unwrap();
        let ts2: i64 = a2.headers["webhook-timestamp"].parse().unwrap();
        assert!(ts2 > ts1, "expected ts2 ({ts2}) > ts1 ({ts1})");
        assert_ne!(
            a1.headers["webhook-signature"],
            a2.headers["webhook-signature"]
        );
        let now = Utc::now().timestamp();
        verify_webhook_signature(
            &secret_1,
            &a2.headers["webhook-id"],
            &a2.headers["webhook-timestamp"],
            &a2.raw_body,
            &a2.headers["webhook-signature"],
            now,
            DEFAULT_SIGNATURE_TOLERANCE_SECS,
        )
        .expect("retried signature verifies");
    }

    // Empty body defaults overlap_secs to 86400s (secret_1 and secret_2 both active).
    let rot_default = client
        .post(format!("{base}/v1/endpoints/{ep_id}/rotate-secret"))
        .send()
        .await
        .unwrap();
    assert_eq!(rot_default.status(), StatusCode::OK);
    let secret_2 = rot_default.json::<Value>().await.unwrap()["secret"]
        .as_str()
        .unwrap()
        .to_string();

    // Rotate with short 1s overlap -> secret_1 and secret_2 expire after 1s, leaving only secret_3.
    let rot_short: Value = client
        .post(format!("{base}/v1/endpoints/{ep_id}/rotate-secret"))
        .json(&json!({ "overlap_secs": 1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let secret_3 = rot_short["secret"].as_str().unwrap().to_string();

    tokio::time::sleep(Duration::from_millis(1_200)).await;

    let ev_after_expiry: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "order.after_expiry", "data": { "n": 99 } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let del_exp_id = ev_after_expiry["deliveries"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d: Value = client
                .get(format!("{base}/v1/deliveries/{del_exp_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if d["state"] == "succeeded" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("post-expiry delivery succeeded");

    {
        let caps = captured.lock().unwrap();
        assert_eq!(caps.len(), 3);
        let c = &caps[2];
        let sig_hdr = &c.headers["webhook-signature"];
        assert!(
            !sig_hdr.contains(' '),
            "expected expired secrets to be omitted: {sig_hdr}"
        );
        let now = Utc::now().timestamp();
        verify_webhook_signature(
            &secret_3,
            &c.headers["webhook-id"],
            &c.headers["webhook-timestamp"],
            &c.raw_body,
            sig_hdr,
            now,
            DEFAULT_SIGNATURE_TOLERANCE_SECS,
        )
        .expect("secret_3 verifies after overlap expiry");
        assert!(
            verify_webhook_signature(
                &secret_1,
                &c.headers["webhook-id"],
                &c.headers["webhook-timestamp"],
                &c.raw_body,
                sig_hdr,
                now,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            )
            .is_err()
        );
        assert!(
            verify_webhook_signature(
                &secret_2,
                &c.headers["webhook-id"],
                &c.headers["webhook-timestamp"],
                &c.raw_body,
                sig_hdr,
                now,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            )
            .is_err()
        );
    }

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn ssrf_check_and_registration_block_every_attack_preset_without_connecting() {
    let db = IsolatedDb::new().await;
    let dns = SequenceDnsLookup::new(vec![
        ("localhost", vec![vec!["127.0.0.1".parse().unwrap()]]),
        ("example.com", vec![vec!["93.184.216.34".parse().unwrap()]]),
        (
            "dualstack-ok.example.test",
            vec![vec![
                "93.184.216.34".parse().unwrap(),
                "2606:4700:4700::1111".parse().unwrap(),
            ]],
        ),
        (
            "dualstack-bad.example.test",
            vec![vec![
                "93.184.216.34".parse().unwrap(),
                "fe80::1".parse().unwrap(),
            ]],
        ),
    ]);
    let ssrf = Arc::new(SsrfGuard::with_lookup(SsrfConfig::default(), dns));
    let (base, _state, server) = start_api_with(
        db.pool.clone(),
        ssrf,
        CircuitBreakerConfig::default(),
        SseHub::default(),
    )
    .await;

    // Bind a local listener to prove POST /v1/ssrf/check NEVER connects.
    let trap_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let trap_addr = trap_listener.local_addr().unwrap();
    let trap_hits = Arc::new(AtomicUsize::new(0));
    let trap_hits_clone = Arc::clone(&trap_hits);
    let trap_task = tokio::spawn(async move {
        while trap_listener.accept().await.is_ok() {
            trap_hits_clone.fetch_add(1, Ordering::SeqCst);
        }
    });

    let client = db.authed_client();
    let presets = [
        "http://localhost/hook",
        "http://127.0.0.1/hook",
        "http://169.254.169.254/latest/meta-data",
        "http://2130706433/hook",
        "http://[::1]/hook",
        "http://[::ffff:127.0.0.1]/hook",
        "http://10.0.0.1/hook",
        "http://100.64.0.1/hook",
        "http://user:pass@example.com/hook",
        "http://example.com:22/hook",
        "https://dualstack-bad.example.test/hook",
        "https://unresolvable.example.invalid/hook",
        &format!("http://{trap_addr}/hook"),
    ];

    for preset in presets {
        let check_resp = client
            .post(format!("{base}/v1/ssrf/check"))
            .json(&json!({ "url": preset }))
            .send()
            .await
            .unwrap();
        assert_eq!(check_resp.status(), StatusCode::OK, "preset {preset}");
        let check_body: Value = check_resp.json().await.unwrap();
        assert_eq!(
            check_body["allowed"], false,
            "preset {preset}: {check_body}"
        );
        assert_eq!(check_body["allow_private_targets"], false);

        let reg_resp = client
            .post(format!("{base}/v1/endpoints"))
            .json(&json!({ "url": preset }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            reg_resp.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "preset {preset}"
        );
        let reg_body: Value = reg_resp.json().await.unwrap();
        assert_eq!(reg_body["error"]["code"], "validation_error");
        assert_eq!(reg_body["error"]["details"][0]["field"], "url");
    }

    assert_eq!(trap_hits.load(Ordering::SeqCst), 0);

    // Normalized IP literal verdict is surfaced in /v1/ssrf/check.
    let decimal_check: Value = client
        .post(format!("{base}/v1/ssrf/check"))
        .json(&json!({ "url": "http://2130706433/hook" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(decimal_check["allowed"], false);
    assert_eq!(decimal_check["host"], "127.0.0.1");
    assert_eq!(decimal_check["resolved"][0]["ip"], "127.0.0.1");
    assert_eq!(decimal_check["resolved"][0]["category"], "loopback");

    // Public A + AAAA dual-stack host passes both /v1/ssrf/check and registration.
    let ok_check: Value = client
        .post(format!("{base}/v1/ssrf/check"))
        .json(&json!({ "url": "https://dualstack-ok.example.test/hook" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ok_check["allowed"], true);
    assert_eq!(ok_check["resolved"].as_array().unwrap().len(), 2);

    let ok_reg = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": "https://dualstack-ok.example.test/hook" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_reg.status(), StatusCode::CREATED);

    // Missing url in /v1/ssrf/check returns 422 validation_error.
    let missing_url = client
        .post(format!("{base}/v1/ssrf/check"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_url.status(), StatusCode::UNPROCESSABLE_ENTITY);

    trap_task.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn ssrf_dns_rebinding_blocks_at_send_time_and_marks_non_replayable_blocked() {
    let db = IsolatedDb::new().await;
    // Call 1 (registration) -> public IP 93.184.216.34 (allowed).
    // Call 2 (send time) -> rebinds to 127.0.0.1 (forbidden)!
    let dns = SequenceDnsLookup::new(vec![(
        "rebind.example.test",
        vec![
            vec!["93.184.216.34".parse().unwrap()],
            vec!["127.0.0.1".parse().unwrap()],
        ],
    )]);
    let ssrf = Arc::new(SsrfGuard::with_lookup(SsrfConfig::default(), dns));
    let (base, state, server) = start_api_with(
        db.pool.clone(),
        ssrf.clone(),
        CircuitBreakerConfig::default(),
        SseHub::default(),
    )
    .await;

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(30),
        60,
        RetryPolicy::new(vec![1], 60),
    )
    .with_ssrf(ssrf)
    .with_sse(state.sse.clone());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let client = db.authed_client();
    let create_ep = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": "https://rebind.example.test/hook" }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_ep.status(), StatusCode::CREATED);
    let ep_body: Value = create_ep.json().await.unwrap();
    let ep_id = ep_body["id"].as_str().unwrap().to_string();

    let ev_body: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "rebind.test", "data": { "x": 1 } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let delivery_id = ev_body["deliveries"][0]["id"].as_str().unwrap().to_string();

    let final_del = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d: Value = client
                .get(format!("{base}/v1/deliveries/{delivery_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if d["state"] == "blocked" {
                break d;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("delivery reached terminal blocked state");

    assert_eq!(final_del["attempt_count"], 1);
    assert_eq!(final_del["last_error_class"], "blocked");
    assert_eq!(final_del["next_attempt_at"], Value::Null);

    let attempts: Value = client
        .get(format!("{base}/v1/deliveries/{delivery_id}/attempts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(attempts["data"].as_array().unwrap().len(), 1);
    assert_eq!(attempts["data"][0]["error_class"], "blocked");
    assert!(
        attempts["data"][0]["error_detail"]
            .as_str()
            .unwrap()
            .contains("127.0.0.1")
    );

    // Blocked deliveries are NOT replayable -> 409 invalid_state (single) & 0 replayed (bulk).
    let replay_resp = client
        .post(format!("{base}/v1/deliveries/{delivery_id}/replay"))
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp.status(), StatusCode::CONFLICT);
    let replay_err: Value = replay_resp.json().await.unwrap();
    assert_eq!(replay_err["error"]["code"], "invalid_state");

    let bulk_replay: Value = client
        .post(format!("{base}/v1/deliveries/replay"))
        .json(&json!({ "endpoint_id": ep_id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bulk_replay["replayed"], 0);

    // Wait past the 1s retry schedule and confirm blocked delivery is NOT retried.
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    let del_after_wait: Value = client
        .get(format!("{base}/v1/deliveries/{delivery_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_after_wait["state"], "blocked");
    assert_eq!(del_after_wait["attempt_count"], 1);

    // Blocked deliveries appear correctly in GET /v1/deliveries?state=blocked, GET /v1/events, and GET /v1/stats.
    let del_list: Value = client
        .get(format!("{base}/v1/deliveries?state=blocked"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_list["data"].as_array().unwrap().len(), 1);
    assert_eq!(del_list["data"][0]["id"], delivery_id);
    assert_eq!(del_list["data"][0]["state"], "blocked");

    let ev_list: Value = client
        .get(format!("{base}/v1/events"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ev_list["data"][0]["delivery_counts"]["blocked"], 1);

    // Blocked attempts do NOT count toward circuit breaker.
    let ep_after: Value = client
        .get(format!("{base}/v1/endpoints/{ep_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ep_after["status"], "active");
    assert_eq!(ep_after["circuit"]["state"], "closed");
    assert_eq!(ep_after["circuit"]["consecutive_failures"], 0);

    // GET /v1/stats includes blocked=1.
    let stats: Value = client
        .get(format!("{base}/v1/stats"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stats["deliveries"]["blocked"], 1);

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn allow_private_targets_routes_through_pinned_resolver_and_still_blocks_metadata_and_link_local()
 {
    let db = IsolatedDb::new().await;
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

    let dns = SequenceDnsLookup::new(vec![
        (
            "dev-local.example.test",
            vec![vec!["127.0.0.1".parse().unwrap()]],
        ),
        (
            "meta-rebind.example.test",
            vec![
                vec!["10.0.0.1".parse().unwrap()],
                vec!["169.254.169.254".parse().unwrap()],
            ],
        ),
        (
            "linklocal-rebind.example.test",
            vec![
                vec!["127.0.0.1".parse().unwrap()],
                vec!["fe80::1".parse().unwrap()],
            ],
        ),
    ]);
    let ssrf = Arc::new(SsrfGuard::with_lookup(
        SsrfConfig {
            allow_private_targets: true,
            ..SsrfConfig::default()
        },
        Arc::clone(&dns) as Arc<dyn DnsLookup>,
    ));
    let (base, state, server) = start_api_with(
        db.pool.clone(),
        ssrf.clone(),
        CircuitBreakerConfig::default(),
        SseHub::default(),
    )
    .await;

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(30),
        60,
        RetryPolicy::new(vec![1], 60),
    )
    .with_ssrf(ssrf)
    .with_sse(state.sse.clone());
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        worker_cfg,
        shutdown_rx,
    ));

    let client = db.authed_client();
    for url in [
        format!("http://dev-local.example.test:{mock_port}/hook"),
        "http://meta-rebind.example.test:8080/hook".to_string(),
        "http://linklocal-rebind.example.test:8080/hook".to_string(),
    ] {
        let resp = client
            .post(format!("{base}/v1/endpoints"))
            .json(&json!({ "url": url }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
    }

    let ev_body: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "dev.pinned", "data": { "ok": true } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let deliveries = ev_body["deliveries"].as_array().unwrap();
    assert_eq!(deliveries.len(), 3);

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let stats: Value = client
                .get(format!("{base}/v1/stats"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if stats["deliveries"]["succeeded"] == 1 && stats["deliveries"]["blocked"] == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("1 succeeded via pinned local DNS, 2 blocked for metadata/link-local");

    assert_eq!(mock_hits.load(Ordering::SeqCst), 1);
    assert!(
        dns.call_count("dev-local.example.test") >= 2,
        "expected pinned resolver to run at registration and send time"
    );

    let blocked_list: Value = client
        .get(format!("{base}/v1/deliveries?state=blocked"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(blocked_list["data"].as_array().unwrap().len(), 2);

    let ev_list: Value = client
        .get(format!("{base}/v1/events"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ev_list["data"][0]["delivery_counts"]["succeeded"], 1);
    assert_eq!(ev_list["data"][0]["delivery_counts"]["blocked"], 2);

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn circuit_breaker_transitions_holds_deliveries_probes_and_resets() {
    let db = IsolatedDb::new().await;
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    }));
    let cb = CircuitBreakerConfig {
        failure_threshold: 3,
        open_secs: 2,
        max_open_secs: 8,
    };
    let (base, state, server) =
        start_api_with(db.pool.clone(), ssrf.clone(), cb, SseHub::default()).await;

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
                    (StatusCode::SERVICE_UNAVAILABLE, "down").into_response()
                } else {
                    (StatusCode::OK, "ok").into_response()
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
        Duration::from_millis(30),
        60,
        RetryPolicy::new(vec![1, 1], 60),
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

    let client = db.authed_client();
    let ep: Value = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": format!("http://{mock_addr}/hook") }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_id = ep["id"].as_str().unwrap().to_string();

    let missing_reset = client
        .post(format!(
            "{base}/v1/endpoints/{}/circuit/reset",
            Uuid::new_v4()
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_reset.status(), StatusCode::NOT_FOUND);

    // 1. Send 3 events -> 3 consecutive failures -> circuit opens!
    for i in 0..3 {
        let resp = client
            .post(format!("{base}/v1/events"))
            .json(&json!({ "type": "cb.fail", "data": { "i": i } }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::ACCEPTED);
    }

    let opened_ep = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let e: Value = client
                .get(format!("{base}/v1/endpoints/{ep_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if e["circuit"]["state"] == "open" {
                break e;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("circuit opened after 3 failures");
    assert_eq!(opened_ep["status"], "paused");
    assert_eq!(opened_ep["circuit"]["consecutive_failures"], 3);
    assert!(opened_ep["circuit"]["open_until"].is_string());

    // 2. While open, send 2 held events -> NOT dropped, NOT attempted, attempt_count remains 0!
    let hits_at_open = hits.load(Ordering::SeqCst);
    let mut held_ids = Vec::new();
    for i in 0..2 {
        let ev: Value = client
            .post(format!("{base}/v1/events"))
            .json(&json!({ "type": "cb.held", "data": { "i": i } }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        held_ids.push(ev["deliveries"][0]["id"].as_str().unwrap().to_string());
    }

    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(
        hits.load(Ordering::SeqCst),
        hits_at_open,
        "no attempts while circuit is open"
    );
    for hid in &held_ids {
        let d: Value = client
            .get(format!("{base}/v1/deliveries/{hid}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(d["state"], "pending");
        assert_eq!(d["attempt_count"], 0);
    }

    // 3. Wait for open_until (~2s) while receiver STILL fails -> exactly ONE probe runs,
    // fails, and re-opens with doubled duration (~4s).
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if hits.load(Ordering::SeqCst) > hits_at_open {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("half-open probe executed after open_until");

    let reopened_ep = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let e: Value = client
                .get(format!("{base}/v1/endpoints/{ep_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if e["circuit"]["state"] == "open" && e["circuit"]["consecutive_failures"] == 4 {
                break e;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("half-open probe failure reopened circuit");
    assert_eq!(
        hits.load(Ordering::SeqCst),
        hits_at_open + 1,
        "half_open allows ONLY ONE probe delivery"
    );
    assert_eq!(reopened_ep["circuit"]["state"], "open");
    assert_eq!(reopened_ep["status"], "paused");
    assert_eq!(reopened_ep["circuit"]["consecutive_failures"], 4);
    let reopened_until = chrono::DateTime::parse_from_rfc3339(
        reopened_ep["circuit"]["open_until"].as_str().unwrap(),
    )
    .unwrap()
    .with_timezone(&Utc);
    assert!(
        reopened_until - Utc::now() > chrono::Duration::seconds(2),
        "expected doubled open_until (~4s) > 2s, got {:?}",
        reopened_until - Utc::now()
    );

    // 4. Flip receiver healthy, then test natural recovery after doubled open_until (~4s)
    // OR test circuit/reset -> first verify held deliveries stay unconsumed until reset, then
    // test reset AND natural half-open probe recovery!
    should_fail.store(false, Ordering::SeqCst);

    // Reset endpoint circuit immediately via POST /v1/endpoints/{id}/circuit/reset -> closes & drains held!
    let reset_resp = client
        .post(format!("{base}/v1/endpoints/{ep_id}/circuit/reset"))
        .send()
        .await
        .unwrap();
    assert_eq!(reset_resp.status(), StatusCode::OK);
    let reset_body: Value = reset_resp.json().await.unwrap();
    assert_eq!(reset_body["status"], "active");
    assert_eq!(reset_body["circuit"]["state"], "closed");
    assert_eq!(reset_body["circuit"]["consecutive_failures"], 0);
    assert_eq!(reset_body["circuit"]["open_until"], Value::Null);

    // Held deliveries drain to succeeded.
    for hid in &held_ids {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let d: Value = client
                    .get(format!("{base}/v1/deliveries/{hid}"))
                    .send()
                    .await
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                if d["state"] == "succeeded" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("held delivery drained after circuit reset");
    }

    // 5. Trip circuit again, then recover NATURALLY via half-open probe!
    should_fail.store(true, Ordering::SeqCst);
    for i in 0..3 {
        client
            .post(format!("{base}/v1/events"))
            .json(&json!({ "type": "cb.trip2", "data": { "i": i } }))
            .send()
            .await
            .unwrap();
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let e: Value = client
                .get(format!("{base}/v1/endpoints/{ep_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if e["circuit"]["state"] == "open" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("circuit tripped second time");

    let held_natural: Value = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "cb.recover", "data": { "ok": true } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let held_natural_id = held_natural["deliveries"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    should_fail.store(false, Ordering::SeqCst);
    // Wait for open_secs (2s) -> probe succeeds -> circuit closes -> held_natural succeeds!
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let d: Value = client
                .get(format!("{base}/v1/deliveries/{held_natural_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let e: Value = client
                .get(format!("{base}/v1/endpoints/{ep_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if d["state"] == "succeeded" && e["circuit"]["state"] == "closed" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("circuit recovered naturally via half-open probe");

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn circuit_breaker_many_concurrent_workers_claim_exactly_one_probe() {
    use hookrelay::services::retry::ThreadRetryRng;
    use hookrelay::services::worker::{claim_deliveries, process_claimed_delivery_with_context};
    use tokio::task::JoinSet;

    let db = IsolatedDb::new().await;
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    }));
    let cb = CircuitBreakerConfig {
        failure_threshold: 2,
        open_secs: 1,
        max_open_secs: 4,
    };
    let (base, state, server) =
        start_api_with(db.pool.clone(), ssrf.clone(), cb, SseHub::default()).await;

    let mock_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&mock_hits);
    let mock_app = Router::new().route(
        "/hook",
        post(move || {
            let h = Arc::clone(&hits_clone);
            async move {
                h.fetch_add(1, Ordering::SeqCst);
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
    let ep: Value = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": format!("http://{mock_addr}/hook") }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_id: Uuid = ep["id"].as_str().unwrap().parse().unwrap();

    // Enqueue 15 events while circuit is open with open_until already expired -> eligible for half-open probe.
    for i in 0..15 {
        let resp = client
            .post(format!("{base}/v1/events"))
            .json(&json!({ "type": "cb.concurrent_probe", "data": { "i": i } }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::ACCEPTED);
    }

    sqlx::query(
        "UPDATE endpoints \
         SET circuit_state = 'open', \
             status = 'paused', \
             consecutive_failures = 2, \
             circuit_opened_at = now() - interval '2 seconds', \
             circuit_open_until = now() - interval '1 second', \
             circuit_probe_in_flight = false, \
             circuit_open_count = 1 \
         WHERE id = $1",
    )
    .bind(ep_id)
    .execute(&db.pool)
    .await
    .unwrap();

    // 12 concurrent workers race to claim deliveries: ONLY ONE probe delivery may be claimed.
    let mut racers = JoinSet::new();
    for _ in 0..12 {
        let pool = db.pool.clone();
        racers.spawn(async move { claim_deliveries(&pool, 5, 60).await.unwrap() });
    }
    let mut claimed_wave_1 = Vec::new();
    while let Some(res) = racers.join_next().await {
        claimed_wave_1.extend(res.unwrap());
    }
    assert_eq!(
        claimed_wave_1.len(),
        1,
        "12 concurrent workers must claim exactly 1 half-open probe"
    );
    let probe = claimed_wave_1.into_iter().next().unwrap();
    assert!(probe.is_circuit_probe);

    // Endpoint mirrors half_open -> status = 'degraded'.
    let ep_half: Value = client
        .get(format!("{base}/v1/endpoints/{ep_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ep_half["status"], "degraded");
    assert_eq!(ep_half["circuit"]["state"], "half_open");

    // Second concurrent wave while probe is still in flight must claim 0 deliveries.
    let mut racers_2 = JoinSet::new();
    for _ in 0..12 {
        let pool = db.pool.clone();
        racers_2.spawn(async move { claim_deliveries(&pool, 5, 60).await.unwrap() });
    }
    let mut claimed_wave_2 = Vec::new();
    while let Some(res) = racers_2.join_next().await {
        claimed_wave_2.extend(res.unwrap());
    }
    assert_eq!(
        claimed_wave_2.len(),
        0,
        "no additional deliveries may be claimed while half-open probe is in flight"
    );

    // Complete the single probe successfully -> circuit closes and remaining 14 drain.
    let mut rng = ThreadRetryRng;
    let closed = process_claimed_delivery_with_context(
        &db.pool,
        &state.http,
        &ssrf,
        cb,
        Some(&state.sse),
        &RetryPolicy::new(vec![1], 60),
        &mut rng,
        probe,
    )
    .await
    .unwrap();
    assert!(closed);

    let ep_closed: Value = client
        .get(format!("{base}/v1/endpoints/{ep_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ep_closed["status"], "active");
    assert_eq!(ep_closed["circuit"]["state"], "closed");
    assert_eq!(ep_closed["circuit"]["consecutive_failures"], 0);
    assert_eq!(ep_closed["circuit"]["open_until"], Value::Null);

    let remaining = claim_deliveries(&db.pool, 20, 60).await.unwrap();
    assert_eq!(remaining.len(), 14);
    for item in remaining {
        process_claimed_delivery_with_context(
            &db.pool,
            &state.http,
            &ssrf,
            cb,
            Some(&state.sse),
            &RetryPolicy::new(vec![1], 60),
            &mut rng,
            item,
        )
        .await
        .unwrap();
    }
    assert_eq!(mock_hits.load(Ordering::SeqCst), 15);

    mock_server.abort();
    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn circuit_breaker_blocked_attempts_do_not_count_or_wedge_half_open() {
    use hookrelay::services::delivery::ErrorClass;
    use hookrelay::services::retry::ThreadRetryRng;
    use hookrelay::services::worker::{claim_deliveries, process_claimed_delivery_with_context};

    let db = IsolatedDb::new().await;
    // Allow registration at 93.184.216.34, then rebind every delivery attempt to 127.0.0.1.
    let dns = SequenceDnsLookup::new(vec![(
        "blocked-cb.example.test",
        vec![
            vec!["93.184.216.34".parse().unwrap()],
            vec!["127.0.0.1".parse().unwrap()],
        ],
    )]);
    let ssrf = Arc::new(SsrfGuard::with_lookup(SsrfConfig::default(), dns));
    let cb = CircuitBreakerConfig {
        failure_threshold: 2,
        open_secs: 1,
        max_open_secs: 4,
    };
    let (base, state, server) =
        start_api_with(db.pool.clone(), ssrf.clone(), cb, SseHub::default()).await;

    let client = db.authed_client();
    let ep: Value = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({ "url": "https://blocked-cb.example.test/hook" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep_id: Uuid = ep["id"].as_str().unwrap().parse().unwrap();

    // Send 4 events (> failure_threshold=2) that all settle as `blocked`.
    for i in 0..4 {
        client
            .post(format!("{base}/v1/events"))
            .json(&json!({ "type": "cb.blocked", "data": { "i": i } }))
            .send()
            .await
            .unwrap();
    }

    let claimed = claim_deliveries(&db.pool, 10, 60).await.unwrap();
    assert_eq!(claimed.len(), 4);
    let mut rng = ThreadRetryRng;
    for item in claimed {
        process_claimed_delivery_with_context(
            &db.pool,
            &state.http,
            &ssrf,
            cb,
            Some(&state.sse),
            &RetryPolicy::new(vec![1], 60),
            &mut rng,
            item,
        )
        .await
        .unwrap();
    }

    // Circuit remains closed with consecutive_failures=0 despite 4 blocked attempts.
    let ep_after: Value = client
        .get(format!("{base}/v1/endpoints/{ep_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ep_after["status"], "active");
    assert_eq!(ep_after["circuit"]["state"], "closed");
    assert_eq!(ep_after["circuit"]["consecutive_failures"], 0);

    // If a half-open probe hits ErrorClass::Blocked, circuit_probe_in_flight is released cleanly.
    let mut tx = db.pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE endpoints SET circuit_state = 'half_open', status = 'degraded', circuit_probe_in_flight = true WHERE id = $1",
    )
    .bind(ep_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    let update = hookrelay::services::circuit::apply_attempt_outcome_tx(
        &mut tx,
        ep_id,
        true,
        ErrorClass::Blocked,
        cb,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert!(update.is_some());
    let probe_in_flight: bool =
        sqlx::query_scalar("SELECT circuit_probe_in_flight FROM endpoints WHERE id = $1")
            .bind(ep_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert!(!probe_in_flight);

    server.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn sse_stream_delivers_live_events_and_emits_resync_on_lag() {
    let db = IsolatedDb::new().await;
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    }));
    // Small broadcast capacity (4) so we can deterministically exercise lag -> resync.
    let sse = SseHub::with_capacity(5, 4);
    let cb = CircuitBreakerConfig {
        failure_threshold: 1,
        open_secs: 30,
        max_open_secs: 60,
    };
    let (base, state, server) = start_api_with(db.pool.clone(), ssrf.clone(), cb, sse).await;

    let fail_ep1 = Arc::new(AtomicBool::new(false));
    let fail_flag = Arc::clone(&fail_ep1);
    let mock_app = Router::new()
        .route(
            "/hook1",
            post(move || {
                let fail = Arc::clone(&fail_flag);
                async move {
                    if fail.load(Ordering::SeqCst) {
                        (StatusCode::SERVICE_UNAVAILABLE, "down")
                    } else {
                        (StatusCode::OK, "ok")
                    }
                }
            }),
        )
        .route("/hook2", post(|| async { (StatusCode::OK, "ok2") }));
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker_cfg = WorkerConfig::new(
        4,
        Duration::from_millis(30),
        60,
        RetryPolicy::new(vec![1], 60),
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

    let client = db.authed_client();

    // Invalid endpoint_id filter returns 422 validation_error.
    let bad_filter = client
        .get(format!("{base}/v1/stream?endpoint_id=not-a-uuid"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_filter.status(), StatusCode::UNPROCESSABLE_ENTITY);

    let ep1: Value = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": format!("http://{mock_addr}/hook1"),
            "event_types": ["sse.one"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep1_id = ep1["id"].as_str().unwrap().to_string();

    let ep2: Value = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": format!("http://{mock_addr}/hook2"),
            "event_types": ["sse.two"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep2_id = ep2["id"].as_str().unwrap().to_string();

    // Connect filtered stream (?endpoint_id=ep1) and unfiltered stream.
    let mut filtered_resp = client
        .get(format!("{base}/v1/stream?endpoint_id={ep1_id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(filtered_resp.status(), StatusCode::OK);
    assert!(
        filtered_resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("text/event-stream")
    );

    // Stream emits an immediate `: connected` SSE comment so EventSource.onopen fires without
    // waiting 15s for the first keepalive.
    let initial_chunk = tokio::time::timeout(Duration::from_millis(500), filtered_resp.chunk())
        .await
        .expect("initial SSE comment arrives immediately")
        .unwrap()
        .expect("initial SSE chunk present");
    assert!(
        String::from_utf8_lossy(&initial_chunk).contains(": connected"),
        "expected initial `: connected` comment, got: {:?}",
        String::from_utf8_lossy(&initial_chunk)
    );

    let mut unfiltered_resp = client
        .get(format!("{base}/v1/stream"))
        .send()
        .await
        .unwrap();
    assert_eq!(unfiltered_resp.status(), StatusCode::OK);

    // 1. Send event for ep1 -> verify exact SSE event order on filtered stream:
    //    event.created -> delivery.updated (pending) -> attempt.created -> delivery.updated (succeeded).
    client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "sse.one", "data": { "live": true } }))
        .send()
        .await
        .unwrap();

    let mut filtered_buf = String::new();
    let mut unfiltered_buf = String::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(bytes) = filtered_resp.chunk().await.unwrap() {
            filtered_buf.push_str(&String::from_utf8_lossy(&bytes));
            if filtered_buf.contains("\"succeeded\"") {
                break;
            }
        }
    })
    .await
    .expect("filtered SSE stream received full delivery lifecycle");

    let parse_events = |raw: &str| -> Vec<(String, String)> {
        raw.split("\n\n")
            .filter_map(|frame| {
                let mut name = None;
                let mut data = None;
                for line in frame.lines() {
                    if let Some(ev) = line.strip_prefix("event:") {
                        name = Some(ev.trim().to_string());
                    } else if let Some(d) = line.strip_prefix("data:") {
                        data = Some(d.trim().to_string());
                    }
                }
                Some((name?, data.unwrap_or_default()))
            })
            .collect()
    };

    let frames_1 = parse_events(&filtered_buf);
    let names_1: Vec<&str> = frames_1.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(
        names_1,
        vec![
            "event.created",
            "delivery.updated",
            "attempt.created",
            "delivery.updated"
        ],
        "unexpected SSE arrival order: {frames_1:?}"
    );
    assert!(frames_1[1].1.contains("\"pending\""));
    assert!(frames_1[3].1.contains("\"succeeded\""));

    // 2. Send event for ep2 -> unfiltered stream sees ep2, filtered stream (?endpoint_id=ep1) does NOT!
    client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "sse.two", "data": { "other": true } }))
        .send()
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(bytes) = unfiltered_resp.chunk().await.unwrap() {
            unfiltered_buf.push_str(&String::from_utf8_lossy(&bytes));
            if unfiltered_buf.contains(&ep2_id) && unfiltered_buf.contains("sse.two") {
                // Wait until ep2 delivery succeeds on unfiltered stream.
                let frames = parse_events(&unfiltered_buf);
                let ep2_succeeded = frames.iter().any(|(n, d)| {
                    n == "delivery.updated" && d.contains(&ep2_id) && d.contains("\"succeeded\"")
                });
                if ep2_succeeded {
                    break;
                }
            }
        }
    })
    .await
    .expect("unfiltered stream received ep2 events");

    // 3. Trip ep1's breaker via failure, then reset -> verify endpoint.circuit events on filtered stream,
    //    and confirm ep2's events never leaked into filtered_buf!
    fail_ep1.store(true, Ordering::SeqCst);
    client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "sse.one", "data": { "trip": true } }))
        .send()
        .await
        .unwrap();

    let mut filtered_after_ep2 = String::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(bytes) = filtered_resp.chunk().await.unwrap() {
            filtered_after_ep2.push_str(&String::from_utf8_lossy(&bytes));
            if filtered_after_ep2.contains("event: endpoint.circuit")
                && filtered_after_ep2.contains("\"open\"")
            {
                break;
            }
        }
    })
    .await
    .expect("breaker open emitted endpoint.circuit SSE event");

    assert!(
        !filtered_after_ep2.contains(&ep2_id) && !filtered_after_ep2.contains("sse.two"),
        "ep2 events must be filtered out of ep1 stream: {filtered_after_ep2}"
    );

    client
        .post(format!("{base}/v1/endpoints/{ep1_id}/circuit/reset"))
        .send()
        .await
        .unwrap();
    let mut reset_buf = String::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(bytes) = filtered_resp.chunk().await.unwrap() {
            reset_buf.push_str(&String::from_utf8_lossy(&bytes));
            if reset_buf.contains("event: endpoint.circuit") && reset_buf.contains("\"closed\"") {
                break;
            }
        }
    })
    .await
    .expect("circuit reset emitted endpoint.circuit SSE event");

    // 4. Overflow broadcast capacity (4) while client isn't draining -> triggers `event: resync`.
    let mut lag_resp = client
        .get(format!("{base}/v1/stream"))
        .send()
        .await
        .unwrap();
    assert_eq!(lag_resp.status(), StatusCode::OK);

    for i in 0..8 {
        state.sse.publish_endpoint_circuit(
            db.tenant_id,
            Uuid::parse_str(&ep1_id).unwrap(),
            &hookrelay::models::EndpointCircuit {
                state: "closed".to_string(),
                consecutive_failures: i,
                open_until: None,
            },
        );
    }

    let mut lag_buf = String::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(bytes) = lag_resp.chunk().await.unwrap() {
            lag_buf.push_str(&String::from_utf8_lossy(&bytes));
            if lag_buf.contains("event: resync") && lag_buf.contains("data: {}") {
                break;
            }
        }
    })
    .await
    .expect("lagging SSE client received resync event");

    // 5. Verify SSE_MAX_CLIENTS (5) is enforced via HTTP and client disconnect frees the slot.
    let mut extra_streams = Vec::new();
    for _ in 0..2 {
        let r = client
            .get(format!("{base}/v1/stream"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        extra_streams.push(r);
    }
    assert_eq!(state.sse.active_clients(), 5);
    let rejected = client
        .get(format!("{base}/v1/stream"))
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::SERVICE_UNAVAILABLE);

    // Disconnect one client and publish an event so hyper detects closed socket & drops SseClientGuard.
    drop(extra_streams.pop());
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            state.sse.publish_endpoint_circuit(
                db.tenant_id,
                Uuid::parse_str(&ep1_id).unwrap(),
                &hookrelay::models::EndpointCircuit {
                    state: "closed".to_string(),
                    consecutive_failures: 0,
                    open_until: None,
                },
            );
            if state.sse.active_clients() < 5 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("disconnected SSE client freed slot");

    let reconnected = client
        .get(format!("{base}/v1/stream"))
        .send()
        .await
        .unwrap();
    assert_eq!(reconnected.status(), StatusCode::OK);

    drop(reconnected);
    drop(filtered_resp);
    drop(unfiltered_resp);
    drop(lag_resp);
    drop(extra_streams);
    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;
}
