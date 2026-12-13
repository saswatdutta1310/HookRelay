use std::path::Path;
use std::time::Duration;

use axum::http::StatusCode;
use reqwest::Client;
use sqlx::migrate::Migrator;
use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpListener;
use uuid::Uuid;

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
        "api_keys",
        "deliveries",
        "delivery_attempts",
        "endpoint_secrets",
        "endpoints",
        "events",
        "tenants",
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
    assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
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
        serde_json::json!({
            "status": "ok",
            "redis": "down",
            "version": env!("CARGO_PKG_VERSION"),
        })
    );
    down_server.abort();
}

#[tokio::test]
async fn migration_0005_upgrades_existing_m1_data_and_migrates_failed_to_dead() {
    let database_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://hookrelay:hookrelay@localhost:5432/hookrelay".to_string());
    let schema = format!("test_m1_upgrade_{}", Uuid::new_v4().simple());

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
        .expect("connect schema pool");

    // Apply ONLY M1 migrations (0001..0004) first.
    let m1_files = [
        include_str!("../migrations/0001_create_endpoints.sql"),
        include_str!("../migrations/0002_create_events.sql"),
        include_str!("../migrations/0003_create_deliveries.sql"),
        include_str!("../migrations/0004_create_delivery_attempts.sql"),
    ];
    for sql in m1_files {
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&pool)
            .await
            .expect("apply M1 SQL");
    }

    // Seed M1 rows including both 'failed' and 'succeeded' deliveries.
    let ep_id = Uuid::new_v4();
    let ev_id = Uuid::new_v4();
    let del_failed_id = Uuid::new_v4();
    let del_ok_id = Uuid::new_v4();
    let att_id = Uuid::new_v4();

    sqlx::query("INSERT INTO endpoints (id, url) VALUES ($1, 'https://example.com/hook')")
        .bind(ep_id)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO events (id, type, payload) VALUES ($1, 'order.created', '{\"id\":1}'::jsonb)",
    )
    .bind(ev_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO deliveries (id, event_id, endpoint_id, state, attempt_count, last_error_class) \
         VALUES ($1, $2, $3, 'failed', 1, 'http_5xx'), ($4, $2, $3, 'succeeded', 1, 'none')",
    )
    .bind(del_failed_id)
    .bind(ev_id)
    .bind(ep_id)
    .bind(del_ok_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO delivery_attempts (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class) \
         VALUES ($1, $2, 1, now(), 50, 503, 'http_5xx')",
    )
    .bind(att_id)
    .bind(del_failed_id)
    .execute(&pool)
    .await
    .unwrap();

    // Now apply M2 migration 0005 on top of the M1 database.
    let m2_sql = include_str!("../migrations/0005_milestone_2.sql");
    sqlx::raw_sql(sqlx::AssertSqlSafe(m2_sql))
        .execute(&pool)
        .await
        .expect("apply M2 migration 0005 on M1 data");

    // Also verify standard SQLx Migrator parses all 7 migrations cleanly.
    let migrator = Migrator::new(Path::new("./migrations"))
        .await
        .expect("load migrations dir");
    assert_eq!(migrator.migrations.len(), 7);

    // Apply M3 migration 0006 on top of the M2 database.
    let m3_sql = include_str!("../migrations/0006_milestone_3.sql");
    sqlx::raw_sql(sqlx::AssertSqlSafe(m3_sql))
        .execute(&pool)
        .await
        .expect("apply M3 migration 0006 on M2 data");

    let failed_state: String = sqlx::query_scalar("SELECT state FROM deliveries WHERE id = $1")
        .bind(del_failed_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let failed_max_attempts: i32 =
        sqlx::query_scalar("SELECT max_attempts FROM deliveries WHERE id = $1")
            .bind(del_failed_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let ok_state: String = sqlx::query_scalar("SELECT state FROM deliveries WHERE id = $1")
        .bind(del_ok_id)
        .fetch_one(&pool)
        .await
        .unwrap();

    assert_eq!(failed_state, "dead");
    assert_eq!(failed_max_attempts, 8);
    assert_eq!(ok_state, "succeeded");

    // Verify 'failed' is no longer accepted by the updated CHECK constraint.
    let invalid_state_insert = sqlx::query(
        "INSERT INTO deliveries (id, event_id, endpoint_id, state, attempt_count, last_error_class) \
         VALUES ($1, $2, $3, 'failed', 0, NULL)",
    )
    .bind(Uuid::new_v4())
    .bind(ev_id)
    .bind(ep_id)
    .execute(&pool)
    .await;
    assert!(invalid_state_insert.is_err());

    pool.close().await;
    let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "DROP SCHEMA IF EXISTS {schema} CASCADE"
    )))
    .execute(&admin_pool)
    .await;
    admin_pool.close().await;
}

#[tokio::test]
async fn migration_0006_applies_on_m2_database_with_circuit_and_blocked_constraints() {
    let database_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://hookrelay:hookrelay@localhost:5432/hookrelay".to_string());
    let schema = format!("test_m2_to_m3_{}", Uuid::new_v4().simple());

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
        .expect("connect schema pool");

    for sql in [
        include_str!("../migrations/0001_create_endpoints.sql"),
        include_str!("../migrations/0002_create_events.sql"),
        include_str!("../migrations/0003_create_deliveries.sql"),
        include_str!("../migrations/0004_create_delivery_attempts.sql"),
        include_str!("../migrations/0005_milestone_2.sql"),
    ] {
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&pool)
            .await
            .expect("apply M1+M2 SQL");
    }

    let ep_id = Uuid::new_v4();
    let ev_id = Uuid::new_v4();
    let del_id = Uuid::new_v4();
    let att_id = Uuid::new_v4();

    sqlx::query("INSERT INTO endpoints (id, url) VALUES ($1, 'https://example.com/hook')")
        .bind(ep_id)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO events (id, type, payload) VALUES ($1, 'order.created', '{\"id\":1}'::jsonb)",
    )
    .bind(ev_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO deliveries (id, event_id, endpoint_id, state, attempt_count, last_error_class) \
         VALUES ($1, $2, $3, 'dead', 2, 'http_5xx')",
    )
    .bind(del_id)
    .bind(ev_id)
    .bind(ep_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO delivery_attempts (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class) \
         VALUES ($1, $2, 1, now(), 25, 503, 'http_5xx')",
    )
    .bind(att_id)
    .bind(del_id)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::raw_sql(sqlx::AssertSqlSafe(include_str!(
        "../migrations/0006_milestone_3.sql"
    )))
    .execute(&pool)
    .await
    .expect("apply M3 migration 0006 on M2 database");

    #[derive(sqlx::FromRow)]
    struct CircuitColumns {
        circuit_state: String,
        consecutive_failures: i32,
        circuit_opened_at: Option<chrono::DateTime<chrono::Utc>>,
        circuit_open_until: Option<chrono::DateTime<chrono::Utc>>,
        circuit_probe_in_flight: bool,
        circuit_open_count: i32,
    }

    let circuit: CircuitColumns = sqlx::query_as(
        "SELECT circuit_state, consecutive_failures, circuit_opened_at, \
         circuit_open_until, circuit_probe_in_flight, circuit_open_count \
         FROM endpoints WHERE id = $1",
    )
    .bind(ep_id)
    .fetch_one(&pool)
    .await
    .unwrap();

    assert_eq!(circuit.circuit_state, "closed");
    assert_eq!(circuit.consecutive_failures, 0);
    assert!(circuit.circuit_opened_at.is_none());
    assert!(circuit.circuit_open_until.is_none());
    assert!(!circuit.circuit_probe_in_flight);
    assert_eq!(circuit.circuit_open_count, 0);

    let is_circuit_probe: bool =
        sqlx::query_scalar("SELECT is_circuit_probe FROM deliveries WHERE id = $1")
            .bind(del_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!is_circuit_probe);

    let existing_error_detail: Option<String> =
        sqlx::query_scalar("SELECT error_detail FROM delivery_attempts WHERE id = $1")
            .bind(att_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(existing_error_detail.is_none());

    // Blocked delivery and attempt error_class + error_detail are accepted after 0006.
    let blocked_del_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO deliveries (id, event_id, endpoint_id, state, attempt_count, last_error_class) \
         VALUES ($1, $2, $3, 'blocked', 1, 'blocked')",
    )
    .bind(blocked_del_id)
    .bind(ev_id)
    .bind(ep_id)
    .execute(&pool)
    .await
    .expect("blocked delivery state and error class allowed");

    sqlx::query(
        "INSERT INTO delivery_attempts (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class, error_detail) \
         VALUES ($1, $2, 1, now(), 2, NULL, 'blocked', 'link_local destination blocked')",
    )
    .bind(Uuid::new_v4())
    .bind(blocked_del_id)
    .execute(&pool)
    .await
    .expect("blocked attempt error_class and error_detail allowed");

    pool.close().await;
    let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "DROP SCHEMA IF EXISTS {schema} CASCADE"
    )))
    .execute(&admin_pool)
    .await;
    admin_pool.close().await;
}
