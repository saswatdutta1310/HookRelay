use std::collections::BTreeSet;
use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use axum::http::{HeaderMap, HeaderValue, StatusCode, header::AUTHORIZATION};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use reqwest::Client;
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpListener;
use uuid::Uuid;

use hookrelay::config::{CircuitBreakerConfig, SsrfConfig};
use hookrelay::services::auth::create_tenant_with_key;
use hookrelay::services::sse::SseHub;
use hookrelay::services::ssrf::{DnsLookup, SsrfGuard};
use hookrelay::{AppState, build_app};

struct StubPublicDns;

impl DnsLookup for StubPublicDns {
    fn lookup<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = io::Result<Vec<SocketAddr>>> + Send + 'a>> {
        Box::pin(async move {
            if host == "example.com" {
                let ip: IpAddr = "93.184.216.34".parse().unwrap();
                Ok(vec![SocketAddr::new(ip, port)])
            } else {
                Err(io::Error::new(io::ErrorKind::NotFound, "unknown host"))
            }
        })
    }
}

async fn setup_test_server() -> (String, PgPool, tokio::task::JoinHandle<()>, Client, Uuid) {
    let database_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://hookrelay:hookrelay@localhost:5432/hookrelay".to_string());

    let pool = PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(5))
        .connect(&database_url)
        .await
        .expect("connect to Postgres");

    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .expect("run migrations");

    let provisioned = create_tenant_with_key(
        &pool,
        &format!("endpoints-test-{}", Uuid::new_v4().simple()),
        "default",
    )
    .await
    .expect("provision test tenant");

    let mut headers = HeaderMap::new();
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", provisioned.key)).expect("auth header"),
    );
    let client = Client::builder()
        .default_headers(headers)
        .build()
        .expect("build authed client");

    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let ssrf = Arc::new(SsrfGuard::with_lookup(
        SsrfConfig::default(),
        Arc::new(StubPublicDns),
    ));
    let state = AppState::with_settings(
        pool.clone(),
        &redis_url,
        ssrf,
        CircuitBreakerConfig::default(),
        SseHub::default(),
        10_000,
        None,
    )
    .expect("build AppState");
    let app = build_app(state);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local addr");

    let handle = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve app");
    });

    (
        format!("http://{addr}"),
        pool,
        handle,
        client,
        provisioned.tenant_id,
    )
}

fn keys_of(obj: &Value) -> BTreeSet<String> {
    obj.as_object()
        .expect("expected JSON object")
        .keys()
        .cloned()
        .collect()
}

#[tokio::test]
async fn endpoints_crud_and_secret_once_flow() {
    let (base, pool, server, client, tenant_id) = setup_test_server().await;

    // 1. Create endpoint with all fields.
    let create_resp = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": "https://example.com/hook-a",
            "description": "orders",
            "event_types": ["order.created"],
            "timeout_ms": 12000
        }))
        .send()
        .await
        .expect("create endpoint");

    assert_eq!(create_resp.status(), StatusCode::CREATED);
    let created: Value = create_resp.json().await.expect("parse create json");

    let expected_create_keys: BTreeSet<String> = [
        "id",
        "url",
        "description",
        "event_types",
        "status",
        "timeout_ms",
        "created_at",
        "circuit",
        "secret",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    assert_eq!(keys_of(&created), expected_create_keys);
    assert_eq!(created["url"], "https://example.com/hook-a");
    assert_eq!(created["description"], "orders");
    assert_eq!(created["event_types"], json!(["order.created"]));
    assert_eq!(created["status"], "active");
    assert_eq!(created["timeout_ms"], 12000);

    let id_str = created["id"].as_str().expect("id string");
    let endpoint_id = Uuid::parse_str(id_str).expect("valid uuid");
    let created_at = created["created_at"].as_str().expect("created_at");
    chrono::DateTime::parse_from_rfc3339(created_at).expect("valid RFC3339 timestamp");

    let secret = created["secret"].as_str().expect("secret string");
    let raw_secret = secret.strip_prefix("whsec_").expect("whsec_ prefix");
    let decoded_secret = STANDARD.decode(raw_secret).expect("base64 secret");
    assert_eq!(decoded_secret.len(), 32);

    // Verify secret persisted in endpoint_secrets.
    let stored_secret: String =
        sqlx::query_scalar("SELECT secret FROM endpoint_secrets WHERE endpoint_id = $1")
            .bind(endpoint_id)
            .fetch_one(&pool)
            .await
            .expect("fetch secret");
    assert_eq!(stored_secret, secret);

    // 2. GET /v1/endpoints/{id} returns Endpoint without secret.
    let get_resp = client
        .get(format!("{base}/v1/endpoints/{endpoint_id}"))
        .send()
        .await
        .expect("get endpoint");
    assert_eq!(get_resp.status(), StatusCode::OK);
    let fetched: Value = get_resp.json().await.expect("parse get json");

    let expected_endpoint_keys: BTreeSet<String> = [
        "id",
        "url",
        "description",
        "event_types",
        "status",
        "timeout_ms",
        "created_at",
        "circuit",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    assert_eq!(keys_of(&fetched), expected_endpoint_keys);
    assert!(fetched.get("secret").is_none());
    assert_eq!(fetched["id"], created["id"]);

    // 3. Create two more endpoints with defaults, verify pagination newest-first and no secrets.
    let mut created_ids = vec![id_str.to_string()];
    for suffix in ["b", "c"] {
        tokio::time::sleep(Duration::from_millis(5)).await;
        let resp = client
            .post(format!("{base}/v1/endpoints"))
            .json(&json!({
                "url": format!("https://example.com/hook-{suffix}")
            }))
            .send()
            .await
            .expect("create default endpoint");
        assert_eq!(resp.status(), StatusCode::CREATED);
        let body: Value = resp.json().await.expect("json");
        assert_eq!(body["description"], "");
        assert_eq!(body["event_types"], json!([]));
        assert_eq!(body["timeout_ms"], 10000);
        assert_eq!(body["status"], "active");
        created_ids.push(body["id"].as_str().unwrap().to_string());
    }

    let list_page1: Value = client
        .get(format!("{base}/v1/endpoints?limit=2"))
        .send()
        .await
        .expect("list page 1")
        .json()
        .await
        .expect("page 1 json");

    assert_eq!(
        keys_of(&list_page1),
        ["data", "next_cursor"]
            .into_iter()
            .map(String::from)
            .collect()
    );
    let p1_items = list_page1["data"].as_array().expect("data array");
    assert_eq!(p1_items.len(), 2);
    assert_eq!(p1_items[0]["id"], created_ids[2]);
    assert_eq!(p1_items[1]["id"], created_ids[1]);
    for item in p1_items {
        assert_eq!(keys_of(item), expected_endpoint_keys);
    }

    let next_cursor = list_page1["next_cursor"]
        .as_str()
        .expect("next_cursor present");
    let list_page2: Value = client
        .get(format!("{base}/v1/endpoints?limit=2&cursor={next_cursor}"))
        .send()
        .await
        .expect("list page 2")
        .json()
        .await
        .expect("page 2 json");
    let p2_items = list_page2["data"].as_array().expect("data array");
    assert!(!p2_items.is_empty());
    assert_eq!(p2_items[0]["id"], created_ids[0]);

    // Cleanup test rows.
    for id in created_ids {
        let uid = Uuid::parse_str(&id).unwrap();
        sqlx::query("DELETE FROM endpoints WHERE id = $1")
            .bind(uid)
            .execute(&pool)
            .await
            .expect("cleanup endpoint");
    }
    sqlx::query("DELETE FROM tenants WHERE id = $1")
        .bind(tenant_id)
        .execute(&pool)
        .await
        .expect("cleanup tenant");

    server.abort();
}

#[tokio::test]
async fn endpoints_error_envelopes_match_spec() {
    let (base, pool, server, client, tenant_id) = setup_test_server().await;

    // 400 bad_request on malformed JSON
    let bad_json_resp = client
        .post(format!("{base}/v1/endpoints"))
        .header("content-type", "application/json")
        .body("{not-valid-json")
        .send()
        .await
        .expect("send malformed json");
    assert_eq!(bad_json_resp.status(), StatusCode::BAD_REQUEST);
    let bad_json: Value = bad_json_resp.json().await.expect("json");
    assert_eq!(bad_json["error"]["code"], "bad_request");
    assert_eq!(bad_json["error"]["details"], json!([]));

    // 422 validation_error with details
    let invalid_resp = client
        .post(format!("{base}/v1/endpoints"))
        .json(&json!({
            "url": "https://user:pass@example.com/hook",
            "event_types": ["invalid event!"],
            "timeout_ms": 500
        }))
        .send()
        .await
        .expect("send invalid endpoint");
    assert_eq!(invalid_resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let invalid_body: Value = invalid_resp.json().await.expect("json");
    assert_eq!(invalid_body["error"]["code"], "validation_error");
    let details = invalid_body["error"]["details"]
        .as_array()
        .expect("details array");
    let fields: Vec<&str> = details
        .iter()
        .map(|d| d["field"].as_str().unwrap())
        .collect();
    assert!(fields.contains(&"url"));
    assert!(fields.contains(&"event_types"));
    assert!(fields.contains(&"timeout_ms"));

    // 404 not_found on unknown endpoint UUID
    let missing_id = Uuid::new_v4();
    let not_found_resp = client
        .get(format!("{base}/v1/endpoints/{missing_id}"))
        .send()
        .await
        .expect("get missing");
    assert_eq!(not_found_resp.status(), StatusCode::NOT_FOUND);
    let not_found_body: Value = not_found_resp.json().await.expect("json");
    assert_eq!(not_found_body["error"]["code"], "not_found");
    assert_eq!(not_found_body["error"]["details"], json!([]));

    // 400 bad_request on invalid UUID
    let bad_id_resp = client
        .get(format!("{base}/v1/endpoints/not-a-uuid"))
        .send()
        .await
        .expect("get bad uuid");
    assert_eq!(bad_id_resp.status(), StatusCode::BAD_REQUEST);
    let bad_id_body: Value = bad_id_resp.json().await.expect("json");
    assert_eq!(bad_id_body["error"]["code"], "bad_request");

    sqlx::query("DELETE FROM tenants WHERE id = $1")
        .bind(tenant_id)
        .execute(&pool)
        .await
        .expect("cleanup tenant");

    server.abort();
}
