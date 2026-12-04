use std::time::Duration;

use axum::http::StatusCode;
use reqwest::Client;
use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpListener;

use hookrelay::{AppState, build_app};

#[tokio::test]
async fn healthz_and_migrations_work() {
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

    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT table_name::text FROM information_schema.tables \
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE' \
         ORDER BY table_name",
    )
    .fetch_all(&pool)
    .await
    .expect("query tables");

    for expected in [
        "deliveries",
        "delivery_attempts",
        "endpoint_secrets",
        "endpoints",
        "events",
    ] {
        assert!(
            tables.iter().any(|t| t == expected),
            "missing table {expected} in {tables:?}"
        );
    }

    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let state = AppState::with_redis_url(pool.clone(), &redis_url).expect("build AppState");
    let app = build_app(state);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local addr");

    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve app");
    });

    let client = Client::new();
    let resp = client
        .get(format!("http://{addr}/healthz"))
        .header("origin", "http://localhost:5173")
        .send()
        .await
        .expect("send /healthz");

    assert_eq!(resp.status(), StatusCode::OK);
    assert!(
        resp.headers().get("x-request-id").is_some(),
        "expected x-request-id response header"
    );
    assert!(
        resp.headers().get("access-control-allow-origin").is_some(),
        "expected CORS header"
    );

    let body: serde_json::Value = resp.json().await.expect("parse json");
    assert_eq!(body["status"], "ok");
    assert!(
        matches!(body["redis"].as_str(), Some("up" | "down")),
        "unexpected redis field: {body}"
    );
    server.abort();

    // Also verify /healthz stays 200 and reports redis="down" when Redis is unreachable.
    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);

    let down_state =
        AppState::with_redis_url(pool, &format!("redis://127.0.0.1:{closed_port}")).unwrap();
    let down_app = build_app(down_state);
    let down_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let down_addr = down_listener.local_addr().unwrap();
    let down_server = tokio::spawn(async move {
        axum::serve(down_listener, down_app).await.unwrap();
    });

    let down_resp = client
        .get(format!("http://{down_addr}/healthz"))
        .send()
        .await
        .unwrap();
    assert_eq!(down_resp.status(), StatusCode::OK);
    let down_body: serde_json::Value = down_resp.json().await.unwrap();
    assert_eq!(
        down_body,
        serde_json::json!({ "status": "ok", "redis": "down" })
    );
    down_server.abort();
}
