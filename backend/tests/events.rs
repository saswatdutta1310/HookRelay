use std::collections::{BTreeSet, HashMap};
use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::State as AxumState;
use axum::http::header::AUTHORIZATION;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::routing::post;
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
use hookrelay::services::sse::SseHub;
use hookrelay::services::ssrf::{DnsLookup, SsrfGuard};
use hookrelay::services::worker::{WorkerConfig, run_worker};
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
    api_key: String,
}

impl IsolatedDb {
    async fn new() -> Self {
        let database_url = std::env::var("DATABASE_URL").unwrap_or_else(|_| {
            "postgres://hookrelay:hookrelay@localhost:5432/hookrelay".to_string()
        });
        let schema = format!("test_events_{}", Uuid::new_v4().simple());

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
            .max_connections(10)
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

        let provisioned = create_tenant_with_key(&pool, "events-test", "default")
            .await
            .expect("provision test tenant");

        Self {
            pool,
            schema,
            admin_url: database_url,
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

struct TestHarness {
    base: String,
    db: IsolatedDb,
    server: tokio::task::JoinHandle<()>,
    shutdown_tx: watch::Sender<bool>,
    worker: Option<tokio::task::JoinHandle<()>>,
}

impl TestHarness {
    async fn start(with_worker: bool) -> Self {
        let db = IsolatedDb::new().await;
        let redis_url =
            std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
        let ssrf = Arc::new(SsrfGuard::with_lookup(
            SsrfConfig {
                allow_private_targets: true,
                ..SsrfConfig::default()
            },
            Arc::new(StubTestDns),
        ));
        let state = AppState::with_settings(
            db.pool.clone(),
            &redis_url,
            ssrf,
            CircuitBreakerConfig::default(),
            SseHub::default(),
            10_000,
            None,
        )
        .expect("build AppState");
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let worker = if with_worker {
            let worker_cfg = WorkerConfig::new(
                8,
                Duration::from_millis(40),
                60,
                RetryPolicy::new(vec![60, 120], 300),
            );
            Some(tokio::spawn(run_worker(
                db.pool.clone(),
                state.http.clone(),
                state.redis.clone(),
                worker_cfg,
                shutdown_rx,
            )))
        } else {
            None
        };

        let app = build_app(state);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");

        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve app");
        });

        Self {
            base: format!("http://{addr}"),
            db,
            server,
            shutdown_tx,
            worker,
        }
    }

    async fn stop(self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(worker) = self.worker {
            let _ = worker.await;
        }
        self.server.abort();
        self.db.cleanup().await;
    }
}

#[derive(Debug, Clone)]
struct RecordedWebhook {
    path: String,
    headers: HashMap<String, String>,
    body: Value,
}

#[derive(Clone, Default)]
struct MockReceiverState {
    received: Arc<Mutex<Vec<RecordedWebhook>>>,
    delay: Duration,
}

async fn start_mock_receiver(
    delay: Duration,
) -> (
    String,
    Arc<Mutex<Vec<RecordedWebhook>>>,
    tokio::task::JoinHandle<()>,
) {
    let received = Arc::new(Mutex::new(Vec::new()));
    let state = MockReceiverState {
        received: received.clone(),
        delay,
    };

    let app =
        Router::new()
            .route(
                "/ok",
                post(
                    |AxumState(s): AxumState<MockReceiverState>,
                     headers: HeaderMap,
                     body: String| async move {
                        record_request(&s, "/ok", &headers, &body);
                        if !s.delay.is_zero() {
                            tokio::time::sleep(s.delay).await;
                        }
                        (StatusCode::OK, "ok")
                    },
                ),
            )
            .route(
                "/hook-exact",
                post(
                    |AxumState(s): AxumState<MockReceiverState>,
                     headers: HeaderMap,
                     body: String| async move {
                        record_request(&s, "/hook-exact", &headers, &body);
                        if !s.delay.is_zero() {
                            tokio::time::sleep(s.delay).await;
                        }
                        (StatusCode::OK, "exact-received")
                    },
                ),
            )
            .route(
                "/hook-wildcard",
                post(
                    |AxumState(s): AxumState<MockReceiverState>,
                     headers: HeaderMap,
                     body: String| async move {
                        record_request(&s, "/hook-wildcard", &headers, &body);
                        if !s.delay.is_zero() {
                            tokio::time::sleep(s.delay).await;
                        }
                        (StatusCode::ACCEPTED, "wildcard-received")
                    },
                ),
            )
            .route(
                "/hook-other",
                post(
                    |AxumState(s): AxumState<MockReceiverState>,
                     headers: HeaderMap,
                     body: String| async move {
                        record_request(&s, "/hook-other", &headers, &body);
                        (StatusCode::OK, "other")
                    },
                ),
            )
            .route(
                "/hook-paused",
                post(
                    |AxumState(s): AxumState<MockReceiverState>,
                     headers: HeaderMap,
                     body: String| async move {
                        record_request(&s, "/hook-paused", &headers, &body);
                        (StatusCode::OK, "paused")
                    },
                ),
            )
            .route(
                "/client-err",
                post(
                    |AxumState(s): AxumState<MockReceiverState>,
                     headers: HeaderMap,
                     body: String| async move {
                        record_request(&s, "/client-err", &headers, &body);
                        (StatusCode::UNPROCESSABLE_ENTITY, "bad payload")
                    },
                ),
            )
            .route(
                "/server-err",
                post(
                    |AxumState(s): AxumState<MockReceiverState>,
                     headers: HeaderMap,
                     body: String| async move {
                        record_request(&s, "/server-err", &headers, &body);
                        (StatusCode::SERVICE_UNAVAILABLE, "overloaded")
                    },
                ),
            )
            .route(
                "/large-body",
                post(
                    |AxumState(s): AxumState<MockReceiverState>,
                     headers: HeaderMap,
                     body: String| async move {
                        record_request(&s, "/large-body", &headers, &body);
                        (StatusCode::OK, "Z".repeat(4096))
                    },
                ),
            )
            .route(
                "/slow",
                post(
                    |AxumState(s): AxumState<MockReceiverState>,
                     headers: HeaderMap,
                     body: String| async move {
                        record_request(&s, "/slow", &headers, &body);
                        tokio::time::sleep(Duration::from_millis(1200)).await;
                        (StatusCode::OK, "too-late")
                    },
                ),
            )
            .with_state(state);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock receiver");
    let addr = listener.local_addr().expect("mock addr");
    let handle = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve mock");
    });

    (format!("http://{addr}"), received, handle)
}

fn record_request(state: &MockReceiverState, path: &str, headers: &HeaderMap, body: &str) {
    let mut header_map = HashMap::new();
    for (name, value) in headers {
        if let Ok(val) = value.to_str() {
            header_map.insert(name.as_str().to_ascii_lowercase(), val.to_string());
        }
    }
    let parsed_body: Value = serde_json::from_str(body).expect("webhook body must be JSON");
    state.received.lock().unwrap().push(RecordedWebhook {
        path: path.to_string(),
        headers: header_map,
        body: parsed_body,
    });
}

fn keys_of(obj: &Value) -> BTreeSet<String> {
    obj.as_object()
        .expect("expected JSON object")
        .keys()
        .cloned()
        .collect()
}

async fn register_endpoint(client: &Client, base: &str, url: &str, event_types: Vec<&str>) -> Uuid {
    let resp = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": url,
            "event_types": event_types,
            "timeout_ms": 5000
        }))
        .send()
        .await
        .expect("create endpoint");
    assert_eq!(resp.status(), StatusCode::CREATED);
    let body: Value = resp.json().await.expect("endpoint json");
    Uuid::parse_str(body["id"].as_str().unwrap()).unwrap()
}

async fn wait_for_event_deliveries(
    client: &Client,
    base: &str,
    event_id: &str,
    predicate: impl Fn(&[Value]) -> bool,
) -> Vec<Value> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let resp: Value = client
            .get(format!("{base}/v1/deliveries?event_id={event_id}&limit=50"))
            .send()
            .await
            .expect("list deliveries")
            .json()
            .await
            .expect("json");
        let items = resp["data"].as_array().cloned().unwrap_or_default();
        if predicate(&items) {
            return items;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for event deliveries: {items:?}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn fanout_matches_active_endpoints_delivers_concurrently_and_records_attempts() {
    let harness = TestHarness::start(true).await;
    let base = harness.base.clone();
    let (mock_base, received, mock_server) = start_mock_receiver(Duration::from_millis(150)).await;
    let client = harness.db.authed_client();

    let ep_exact = register_endpoint(
        &client,
        &base,
        &format!("{mock_base}/hook-exact"),
        vec!["order.created"],
    )
    .await;
    let ep_wildcard = register_endpoint(
        &client,
        &base,
        &format!("{mock_base}/hook-wildcard"),
        vec![],
    )
    .await;
    let _ep_other = register_endpoint(
        &client,
        &base,
        &format!("{mock_base}/hook-other"),
        vec!["user.created"],
    )
    .await;
    let ep_paused =
        register_endpoint(&client, &base, &format!("{mock_base}/hook-paused"), vec![]).await;
    sqlx::query("UPDATE endpoints SET status = 'paused' WHERE id = $1")
        .bind(ep_paused)
        .execute(&harness.db.pool)
        .await
        .expect("pause endpoint");

    let start = Instant::now();
    let event_resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({
            "type": "order.created",
            "data": { "order_id": "ord_1", "amount": 1999 }
        }))
        .send()
        .await
        .expect("post event");

    assert_eq!(event_resp.status(), StatusCode::ACCEPTED);

    let body: Value = event_resp.json().await.expect("parse event response");
    assert_eq!(
        keys_of(&body),
        ["event", "deliveries"]
            .into_iter()
            .map(String::from)
            .collect()
    );
    assert_eq!(
        keys_of(&body["event"]),
        ["id", "type", "data", "created_at"]
            .into_iter()
            .map(String::from)
            .collect()
    );
    let event_id = Uuid::parse_str(body["event"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(body["event"]["type"], "order.created");
    assert_eq!(
        body["event"]["data"],
        json!({ "order_id": "ord_1", "amount": 1999 })
    );

    let queued_deliveries = body["deliveries"].as_array().expect("deliveries array");
    assert_eq!(queued_deliveries.len(), 2);

    let expected_delivery_keys: BTreeSet<String> = [
        "id",
        "event_id",
        "endpoint_id",
        "endpoint_url",
        "state",
        "attempt_count",
        "max_attempts",
        "next_attempt_at",
        "last_http_status",
        "last_error_class",
        "last_duration_ms",
        "created_at",
        "updated_at",
    ]
    .into_iter()
    .map(String::from)
    .collect();

    for delivery in queued_deliveries {
        assert_eq!(keys_of(delivery), expected_delivery_keys);
        assert_eq!(delivery["state"], "pending");
        assert_eq!(delivery["attempt_count"], 0);
        assert_eq!(delivery["max_attempts"], 8);
        assert_eq!(delivery["last_http_status"], Value::Null);
        assert_eq!(delivery["last_error_class"], Value::Null);
        assert_eq!(delivery["last_duration_ms"], Value::Null);
    }

    let deliveries = wait_for_event_deliveries(&client, &base, &event_id.to_string(), |items| {
        items.len() == 2 && items.iter().all(|d| d["state"] == "succeeded")
    })
    .await;
    let elapsed = start.elapsed();

    // Two 150ms deliveries run concurrently in the worker -> well below sequential + poll time.
    assert!(
        elapsed < Duration::from_millis(500),
        "expected concurrent delivery under 500ms, took {elapsed:?}"
    );

    let mut delivered_endpoints = BTreeSet::new();
    for delivery in &deliveries {
        assert_eq!(keys_of(delivery), expected_delivery_keys);
        assert_eq!(delivery["event_id"], event_id.to_string());
        assert_eq!(delivery["state"], "succeeded");
        assert_eq!(delivery["attempt_count"], 1);
        assert_eq!(delivery["last_error_class"], "none");
        assert!(delivery["last_duration_ms"].as_i64().unwrap() >= 100);
        let ep_id = Uuid::parse_str(delivery["endpoint_id"].as_str().unwrap()).unwrap();
        delivered_endpoints.insert(ep_id);
    }
    assert_eq!(delivered_endpoints, BTreeSet::from([ep_exact, ep_wildcard]));

    let recorded = received.lock().unwrap().clone();
    assert_eq!(recorded.len(), 2);
    let paths: BTreeSet<String> = recorded.iter().map(|r| r.path.clone()).collect();
    assert_eq!(
        paths,
        BTreeSet::from(["/hook-exact".to_string(), "/hook-wildcard".to_string()])
    );
    for req in &recorded {
        assert_eq!(req.headers.get("content-type").unwrap(), "application/json");
        assert!(
            req.headers
                .get("user-agent")
                .unwrap()
                .starts_with("HookRelay/")
        );
        assert_eq!(
            req.headers.get("webhook-id").unwrap(),
            &format!("evt_{event_id}")
        );
        assert_eq!(req.headers.get("hookrelay-attempt").unwrap(), "1");
        assert!(req.headers.contains_key("webhook-timestamp"));
        assert!(req.headers.contains_key("hookrelay-delivery-id"));
        assert_eq!(req.body["type"], "order.created");
        assert_eq!(
            req.body["data"],
            json!({ "order_id": "ord_1", "amount": 1999 })
        );
        chrono::DateTime::parse_from_rfc3339(req.body["timestamp"].as_str().unwrap())
            .expect("valid timestamp in webhook body");
    }

    let fetched_event: Value = client
        .get(format!("{base}/v1/events/{event_id}"))
        .send()
        .await
        .expect("get event")
        .json()
        .await
        .expect("event json");
    assert_eq!(fetched_event["id"], event_id.to_string());

    let first_delivery_id = deliveries[0]["id"].as_str().unwrap();
    let fetched_delivery: Value = client
        .get(format!("{base}/v1/deliveries/{first_delivery_id}"))
        .send()
        .await
        .expect("get delivery")
        .json()
        .await
        .expect("delivery json");
    assert_eq!(fetched_delivery["id"], first_delivery_id);

    let attempts_resp: Value = client
        .get(format!("{base}/v1/deliveries/{first_delivery_id}/attempts"))
        .send()
        .await
        .expect("get attempts")
        .json()
        .await
        .expect("attempts json");
    assert_eq!(
        keys_of(&attempts_resp),
        ["data"].into_iter().map(String::from).collect()
    );
    let attempts = attempts_resp["data"].as_array().unwrap();
    assert_eq!(attempts.len(), 1);
    assert_eq!(
        keys_of(&attempts[0]),
        [
            "id",
            "delivery_id",
            "attempt_no",
            "started_at",
            "duration_ms",
            "http_status",
            "error_class",
            "error_detail",
            "response_snippet",
            "next_retry_at",
        ]
        .into_iter()
        .map(String::from)
        .collect()
    );
    assert_eq!(attempts[0]["attempt_no"], 1);
    assert_eq!(attempts[0]["error_class"], "none");
    assert_eq!(attempts[0]["next_retry_at"], Value::Null);

    mock_server.abort();
    harness.stop().await;
}

#[tokio::test]
async fn no_matching_endpoints_creates_event_and_returns_empty_deliveries() {
    let harness = TestHarness::start(false).await;
    let base = harness.base.clone();
    let client = harness.db.authed_client();

    register_endpoint(
        &client,
        &base,
        "https://example.com/only-invoices",
        vec!["invoice.paid"],
    )
    .await;

    let resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({
            "type": "order.created",
            "data": { "order_id": "ord_2" }
        }))
        .send()
        .await
        .expect("post event");
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    let body: Value = resp.json().await.expect("json");
    assert_eq!(body["deliveries"], json!([]));
    let event_id = body["event"]["id"].as_str().unwrap();

    let list: Value = client
        .get(format!("{base}/v1/events"))
        .send()
        .await
        .expect("list events")
        .json()
        .await
        .expect("list json");
    let items = list["data"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], event_id);
    assert_eq!(
        items[0]["delivery_counts"],
        json!({
            "pending": 0,
            "delivering": 0,
            "retrying": 0,
            "succeeded": 0,
            "dead": 0,
            "blocked": 0
        })
    );

    harness.stop().await;
}

#[tokio::test]
async fn mixed_success_and_failure_records_outcomes_and_filters_deliveries() {
    let harness = TestHarness::start(true).await;
    let base = harness.base.clone();
    let (mock_base, _received, mock_server) = start_mock_receiver(Duration::ZERO).await;
    let client = harness.db.authed_client();

    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_addr = closed_listener.local_addr().unwrap();
    drop(closed_listener);

    let ep_ok = register_endpoint(&client, &base, &format!("{mock_base}/ok"), vec![]).await;
    let ep_4xx =
        register_endpoint(&client, &base, &format!("{mock_base}/client-err"), vec![]).await;
    let ep_5xx =
        register_endpoint(&client, &base, &format!("{mock_base}/server-err"), vec![]).await;
    let ep_conn = register_endpoint(
        &client,
        &base,
        &format!("http://{closed_addr}/down"),
        vec![],
    )
    .await;

    let resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({
            "type": "payment.failed",
            "data": { "payment_id": "pay_1" }
        }))
        .send()
        .await
        .expect("post event");
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    let created: Value = resp.json().await.expect("json");
    let event_id = created["event"]["id"].as_str().unwrap();
    assert_eq!(created["deliveries"].as_array().unwrap().len(), 4);

    let deliveries = wait_for_event_deliveries(&client, &base, event_id, |items| {
        items.len() == 4
            && items.iter().all(|d| {
                d["attempt_count"].as_i64().unwrap_or(0) >= 1 && d["state"] != "delivering"
            })
    })
    .await;

    let by_endpoint: HashMap<Uuid, &Value> = deliveries
        .iter()
        .map(|d| {
            (
                Uuid::parse_str(d["endpoint_id"].as_str().unwrap()).unwrap(),
                d,
            )
        })
        .collect();

    assert_eq!(by_endpoint[&ep_ok]["state"], "succeeded");
    assert_eq!(by_endpoint[&ep_ok]["last_http_status"], 200);
    assert_eq!(by_endpoint[&ep_ok]["last_error_class"], "none");

    assert_eq!(by_endpoint[&ep_4xx]["state"], "retrying");
    assert_eq!(by_endpoint[&ep_4xx]["last_http_status"], 422);
    assert_eq!(by_endpoint[&ep_4xx]["last_error_class"], "http_4xx");

    assert_eq!(by_endpoint[&ep_5xx]["state"], "retrying");
    assert_eq!(by_endpoint[&ep_5xx]["last_http_status"], 503);
    assert_eq!(by_endpoint[&ep_5xx]["last_error_class"], "http_5xx");

    assert_eq!(by_endpoint[&ep_conn]["state"], "retrying");
    assert_eq!(by_endpoint[&ep_conn]["last_http_status"], Value::Null);
    assert_eq!(by_endpoint[&ep_conn]["last_error_class"], "connect");

    let events_list: Value = client
        .get(format!("{base}/v1/events"))
        .send()
        .await
        .expect("list events")
        .json()
        .await
        .expect("events json");
    assert_eq!(
        events_list["data"][0]["delivery_counts"],
        json!({
            "pending": 0,
            "delivering": 0,
            "retrying": 3,
            "succeeded": 1,
            "dead": 0,
            "blocked": 0
        })
    );

    let retrying_list: Value = client
        .get(format!(
            "{base}/v1/deliveries?event_id={event_id}&state=retrying"
        ))
        .send()
        .await
        .expect("filter retrying")
        .json()
        .await
        .expect("retrying json");
    assert_eq!(retrying_list["data"].as_array().unwrap().len(), 3);

    let ep_4xx_list: Value = client
        .get(format!("{base}/v1/deliveries?endpoint_id={ep_4xx}"))
        .send()
        .await
        .expect("filter endpoint")
        .json()
        .await
        .expect("endpoint json");
    let ep_4xx_items = ep_4xx_list["data"].as_array().unwrap();
    assert_eq!(ep_4xx_items.len(), 1);
    let delivery_4xx_id = ep_4xx_items[0]["id"].as_str().unwrap();

    let attempts_4xx: Value = client
        .get(format!("{base}/v1/deliveries/{delivery_4xx_id}/attempts"))
        .send()
        .await
        .expect("attempts 4xx")
        .json()
        .await
        .expect("attempts json");
    assert_eq!(attempts_4xx["data"][0]["response_snippet"], "bad payload");
    assert!(attempts_4xx["data"][0]["next_retry_at"].is_string());

    mock_server.abort();
    harness.stop().await;
}

#[tokio::test]
async fn events_and_deliveries_pagination_and_error_envelopes() {
    let harness = TestHarness::start(true).await;
    let base = harness.base.clone();
    let (mock_base, _received, mock_server) = start_mock_receiver(Duration::ZERO).await;
    let client = harness.db.authed_client();

    register_endpoint(&client, &base, &format!("{mock_base}/ok"), vec![]).await;

    let mut event_ids = Vec::new();
    let mut delivery_ids = Vec::new();
    for idx in 1..=3 {
        tokio::time::sleep(Duration::from_millis(10)).await;
        let resp = client
            .post(format!("{base}/v1/events"))
            .json(&json!({
                "type": "order.created",
                "data": { "seq": idx }
            }))
            .send()
            .await
            .expect("create event");
        assert_eq!(resp.status(), StatusCode::ACCEPTED);
        let body: Value = resp.json().await.expect("json");
        event_ids.push(body["event"]["id"].as_str().unwrap().to_string());
        delivery_ids.push(body["deliveries"][0]["id"].as_str().unwrap().to_string());
    }

    let ev_page1: Value = client
        .get(format!("{base}/v1/events?limit=2"))
        .send()
        .await
        .expect("events p1")
        .json()
        .await
        .expect("json");
    assert_eq!(ev_page1["data"].as_array().unwrap().len(), 2);
    assert_eq!(ev_page1["data"][0]["id"], event_ids[2]);
    assert_eq!(ev_page1["data"][1]["id"], event_ids[1]);
    let ev_cursor = ev_page1["next_cursor"].as_str().expect("next_cursor");

    let ev_page2: Value = client
        .get(format!("{base}/v1/events?limit=2&cursor={ev_cursor}"))
        .send()
        .await
        .expect("events p2")
        .json()
        .await
        .expect("json");
    assert_eq!(ev_page2["data"].as_array().unwrap().len(), 1);
    assert_eq!(ev_page2["data"][0]["id"], event_ids[0]);
    assert_eq!(ev_page2["next_cursor"], Value::Null);

    let del_page1: Value = client
        .get(format!("{base}/v1/deliveries?limit=2"))
        .send()
        .await
        .expect("deliveries p1")
        .json()
        .await
        .expect("json");
    assert_eq!(del_page1["data"].as_array().unwrap().len(), 2);
    assert_eq!(del_page1["data"][0]["id"], delivery_ids[2]);
    assert_eq!(del_page1["data"][1]["id"], delivery_ids[1]);
    let del_cursor = del_page1["next_cursor"].as_str().expect("next_cursor");

    let del_page2: Value = client
        .get(format!("{base}/v1/deliveries?limit=2&cursor={del_cursor}"))
        .send()
        .await
        .expect("deliveries p2")
        .json()
        .await
        .expect("json");
    assert_eq!(del_page2["data"].as_array().unwrap().len(), 1);
    assert_eq!(del_page2["data"][0]["id"], delivery_ids[0]);
    assert_eq!(del_page2["next_cursor"], Value::Null);

    let invalid_event = client
        .post(format!("{base}/v1/events"))
        .json(&json!({ "type": "bad type", "data": "not-an-object" }))
        .send()
        .await
        .expect("invalid event");
    assert_eq!(invalid_event.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let invalid_event_body: Value = invalid_event.json().await.unwrap();
    assert_eq!(invalid_event_body["error"]["code"], "validation_error");

    let bad_json = client
        .post(format!("{base}/v1/events"))
        .header("content-type", "application/json")
        .body("{bad")
        .send()
        .await
        .expect("malformed json");
    assert_eq!(bad_json.status(), StatusCode::BAD_REQUEST);

    let missing_id = Uuid::new_v4();
    for path in [
        format!("{base}/v1/events/{missing_id}"),
        format!("{base}/v1/deliveries/{missing_id}"),
        format!("{base}/v1/deliveries/{missing_id}/attempts"),
    ] {
        let resp = client.get(&path).send().await.expect("get missing");
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "path: {path}");
    }

    for path in [
        format!("{base}/v1/events/not-a-uuid"),
        format!("{base}/v1/deliveries/not-a-uuid"),
        format!("{base}/v1/deliveries/not-a-uuid/attempts"),
    ] {
        let resp = client.get(&path).send().await.expect("get bad uuid");
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "path: {path}");
    }

    let bad_filter = client
        .get(format!(
            "{base}/v1/deliveries?state=bogus&event_id=nope&limit=999"
        ))
        .send()
        .await
        .expect("bad filter");
    assert_eq!(bad_filter.status(), StatusCode::UNPROCESSABLE_ENTITY);

    mock_server.abort();
    harness.stop().await;
}

#[tokio::test]
async fn payload_size_limits_and_malformed_json_return_spec_envelopes() {
    let harness = TestHarness::start(false).await;
    let base = harness.base.clone();
    let client = harness.db.authed_client();

    let exact_pad = "x".repeat((256 * 1024) - 8);
    let exact_resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({
            "type": "limit.ok",
            "data": { "a": exact_pad }
        }))
        .send()
        .await
        .expect("send exact 256kb");
    assert_eq!(exact_resp.status(), StatusCode::ACCEPTED);

    let over_pad = "x".repeat((256 * 1024) - 7);
    let over_resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({
            "type": "limit.too_big",
            "data": { "a": over_pad }
        }))
        .send()
        .await
        .expect("send 256kb + 1");
    assert_eq!(over_resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let over_body: Value = over_resp.json().await.unwrap();
    assert_eq!(over_body["error"]["code"], "validation_error");
    assert_eq!(over_body["error"]["details"][0]["field"], "data");

    let huge_pad = "x".repeat(2_200_000);
    let huge_resp = client
        .post(format!("{base}/v1/events"))
        .header("content-type", "application/json")
        .body(format!(
            r#"{{"type":"limit.huge","data":{{"a":"{huge_pad}"}}}}"#
        ))
        .send()
        .await
        .expect("send >2mb body");
    assert_eq!(huge_resp.status(), StatusCode::BAD_REQUEST);
    let huge_body: Value = huge_resp.json().await.unwrap();
    assert_eq!(huge_body["error"]["code"], "bad_request");

    for (ct, raw_body) in [
        ("application/json", ""),
        ("application/json", r#"{"type":"a","data":{}} trailing"#),
        ("text/plain", r#"{"type":"a","data":{}}"#),
    ] {
        let resp = client
            .post(format!("{base}/v1/events"))
            .header("content-type", ct)
            .body(raw_body)
            .send()
            .await
            .expect("send bad body");
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "body: {raw_body}");
        let json: Value = resp.json().await.unwrap();
        assert_eq!(json["error"]["code"], "bad_request");
    }

    for bad_payload in [
        json!(["not", "an", "object"]),
        json!({ "type": 123, "data": {} }),
        json!({ "type": "order.created", "data": null }),
    ] {
        let resp = client
            .post(format!("{base}/v1/events"))
            .json(&bad_payload)
            .send()
            .await
            .expect("send bad typed json");
        assert_eq!(
            resp.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "payload: {bad_payload}"
        );
        let json: Value = resp.json().await.unwrap();
        assert_eq!(json["error"]["code"], "validation_error");
    }

    harness.stop().await;
}

#[tokio::test]
async fn snippet_truncation_and_timeout_persist_within_db_constraints() {
    let harness = TestHarness::start(true).await;
    let base = harness.base.clone();
    let (mock_base, _received, mock_server) = start_mock_receiver(Duration::ZERO).await;
    let client = harness.db.authed_client();

    let ep_large =
        register_endpoint(&client, &base, &format!("{mock_base}/large-body"), vec![]).await;

    let slow_resp = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": format!("{mock_base}/slow"),
            "timeout_ms": 1000
        }))
        .send()
        .await
        .expect("create slow endpoint");
    assert_eq!(slow_resp.status(), StatusCode::CREATED);
    let slow_ep: Value = slow_resp.json().await.unwrap();
    let ep_slow = Uuid::parse_str(slow_ep["id"].as_str().unwrap()).unwrap();

    let evt_resp = client
        .post(format!("{base}/v1/events"))
        .json(&json!({
            "type": "edge.case",
            "data": { "check": "snippet_and_timeout" }
        }))
        .send()
        .await
        .expect("dispatch edge case event");
    assert_eq!(evt_resp.status(), StatusCode::ACCEPTED);
    let evt_body: Value = evt_resp.json().await.unwrap();
    let event_id = evt_body["event"]["id"].as_str().unwrap();

    wait_for_event_deliveries(&client, &base, event_id, |items| {
        items.len() == 2
            && items.iter().all(|d| {
                d["attempt_count"].as_i64().unwrap_or(0) >= 1 && d["state"] != "delivering"
            })
    })
    .await;

    let large_del: Value = client
        .get(format!(
            "{base}/v1/deliveries?event_id={event_id}&endpoint_id={ep_large}&state=succeeded"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let large_del_id = large_del["data"][0]["id"].as_str().unwrap();
    let large_attempts: Value = client
        .get(format!("{base}/v1/deliveries/{large_del_id}/attempts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let snippet = large_attempts["data"][0]["response_snippet"]
        .as_str()
        .unwrap();
    assert_eq!(snippet.len(), 2048);

    let slow_del: Value = client
        .get(format!(
            "{base}/v1/deliveries?event_id={event_id}&endpoint_id={ep_slow}&state=retrying"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(slow_del["data"].as_array().unwrap().len(), 1);
    assert_eq!(slow_del["data"][0]["last_error_class"], "timeout");
    assert_eq!(slow_del["data"][0]["last_http_status"], Value::Null);

    mock_server.abort();
    harness.stop().await;
}
