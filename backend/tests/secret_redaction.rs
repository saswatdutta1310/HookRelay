use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header::AUTHORIZATION};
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
use hookrelay::services::auth::{create_tenant_with_key, hash_api_key};
use hookrelay::services::retry::RetryPolicy;
use hookrelay::services::sse::SseHub;
use hookrelay::services::ssrf::SsrfGuard;
use hookrelay::services::worker::{WorkerConfig, run_worker};
use hookrelay::{AppState, build_app};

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
        let schema = format!("test_redact_{}", Uuid::new_v4().simple());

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
            .max_connections(5)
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

#[tokio::test]
async fn secret_never_returned_after_creation_and_never_appears_in_logs() {
    let log_buf = SharedLogBuffer::default();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_writer(log_buf.clone())
        .with_ansi(false)
        .finish();
    tracing::subscriber::set_global_default(subscriber).expect("install global test subscriber");

    let db = IsolatedDb::new().await;
    let ssrf = Arc::new(SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    }));
    let state = AppState::with_components(
        db.pool.clone(),
        "redis://localhost:6379",
        ssrf,
        CircuitBreakerConfig::default(),
        SseHub::default(),
    )
    .expect("build AppState");
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker = tokio::spawn(run_worker(
        db.pool.clone(),
        state.http.clone(),
        state.redis.clone(),
        WorkerConfig::new(
            4,
            Duration::from_millis(50),
            60,
            RetryPolicy::new(vec![1], 60),
        ),
        shutdown_rx,
    ));
    let app = build_app(state);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let base = format!("http://{addr}");

    type CapturedHeaders = Arc<Mutex<Vec<Vec<(String, String)>>>>;
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let received_headers: CapturedHeaders = Arc::new(Mutex::new(Vec::new()));
    let received_clone = received_headers.clone();
    let mock_app = Router::new().route(
        "/hook",
        post(move |headers: axum::http::HeaderMap| {
            let captured = received_clone.clone();
            async move {
                let pairs = headers
                    .iter()
                    .filter_map(|(k, v)| {
                        v.to_str()
                            .ok()
                            .map(|s| (k.as_str().to_string(), s.to_string()))
                    })
                    .collect();
                captured.lock().unwrap().push(pairs);
                (StatusCode::OK, "ok")
            }
        }),
    );
    let mock_server = tokio::spawn(async move {
        axum::serve(mock_listener, mock_app).await.unwrap();
    });

    let provisioned = create_tenant_with_key(&db.pool, "redaction-test", "default")
        .await
        .expect("provision tenant key");

    let mut default_headers = HeaderMap::new();
    default_headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", provisioned.key)).expect("auth header"),
    );
    let client = Client::builder()
        .default_headers(default_headers)
        .build()
        .unwrap();
    let create_ep = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": format!("http://{mock_addr}/hook"),
            "description": "secret-redaction-check",
            "event_types": ["secret.audit"]
        }))
        .send()
        .await
        .expect("create endpoint");
    assert_eq!(create_ep.status(), StatusCode::CREATED);
    let created_ep: Value = create_ep.json().await.expect("endpoint json");
    let endpoint_id = created_ep["id"].as_str().unwrap().to_string();
    let secret = created_ep["secret"].as_str().unwrap().to_string();
    assert!(secret.starts_with("whsec_"));

    // Verify GET /v1/endpoints and GET /v1/endpoints/{id} never expose the secret.
    for path in [
        format!("{base}/v1/endpoints"),
        format!("{base}/v1/endpoints/{endpoint_id}"),
    ] {
        let text = client
            .get(&path)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(!text.contains(&secret), "secret leaked in {path}");
        assert!(!text.contains("whsec_"), "whsec_ leaked in {path}");
        assert!(!text.contains("\"secret\""), "secret key leaked in {path}");
    }

    // Dispatch an event with a canary payload value and inspect all downstream API responses.
    let payload_canary = "SENSITIVE_PAYLOAD_CANARY_987654";
    let create_evt_text = client
        .post(format!("{base}/v1/events"))
        .json(&json!({
            "type": "secret.audit",
            "data": { "canary": payload_canary }
        }))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!create_evt_text.contains(&secret));
    assert!(!create_evt_text.contains("whsec_"));

    let created_evt: Value = serde_json::from_str(&create_evt_text).unwrap();
    let delivery_id = created_evt["deliveries"][0]["id"].as_str().unwrap();

    // Wait for async worker to deliver the webhook.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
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
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for delivery to succeed: {d}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    for path in [
        format!("{base}/v1/deliveries"),
        format!("{base}/v1/deliveries/{delivery_id}"),
        format!("{base}/v1/deliveries/{delivery_id}/attempts"),
    ] {
        let text = client
            .get(&path)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(!text.contains(&secret), "secret leaked in {path}");
        assert!(!text.contains("whsec_"), "whsec_ leaked in {path}");
    }

    // Verify outbound webhook headers never include the secret.
    {
        let captured = received_headers.lock().unwrap();
        assert_eq!(captured.len(), 1);
        for (_, val) in &captured[0] {
            assert!(!val.contains(&secret));
        }
    }

    // Rotate secret and verify the new secret is also never returned by GET or logged.
    let rotate_resp = client
        .post(format!("{base}/v1/endpoints/{endpoint_id}/rotate-secret"))
        .json(&json!({ "overlap_secs": 3600 }))
        .send()
        .await
        .expect("rotate endpoint secret");
    assert_eq!(rotate_resp.status(), StatusCode::OK);
    let rotated_json: Value = rotate_resp.json().await.expect("rotate json");
    let rotated_secret = rotated_json["secret"].as_str().unwrap().to_string();
    assert!(rotated_secret.starts_with("whsec_"));
    assert_ne!(rotated_secret, secret);

    let ep_after_rotate = client
        .get(format!("{base}/v1/endpoints/{endpoint_id}"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!ep_after_rotate.contains(&secret));
    assert!(!ep_after_rotate.contains(&rotated_secret));
    assert!(!ep_after_rotate.contains("whsec_"));

    let _ = shutdown_tx.send(true);
    let _ = worker.await;
    mock_server.abort();
    server.abort();
    db.cleanup().await;

    let logs = String::from_utf8_lossy(&log_buf.0.lock().unwrap()).to_string();
    assert!(
        logs.contains("created webhook endpoint"),
        "expected endpoint creation log to be captured, got: {logs}"
    );
    assert!(
        logs.contains("rotated endpoint signing secret"),
        "expected secret rotation log to be captured, got: {logs}"
    );
    assert!(
        logs.contains("queued async event deliveries"),
        "expected event dispatch log to be captured, got: {logs}"
    );
    assert!(
        !logs.contains(&secret) && !logs.contains(&rotated_secret) && !logs.contains("whsec_"),
        "secret leaked into logs: {logs}"
    );
    assert!(
        !logs.contains(&provisioned.key) && !logs.contains("hrk_"),
        "API key leaked into logs: {logs}"
    );
    let key_digest = hash_api_key(&provisioned.key);
    for encoded_hash in [
        hex::encode(key_digest),
        STANDARD.encode(key_digest),
        URL_SAFE_NO_PAD.encode(key_digest),
    ] {
        assert!(
            !logs.contains(&encoded_hash),
            "API key hash leaked into logs: {logs}"
        );
    }
    assert!(
        !logs.contains(payload_canary),
        "event payload canary leaked into logs: {logs}"
    );
}
