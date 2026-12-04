use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tower_http::cors::CorsLayer;

const DEFAULT_BIND_ADDR: &str = "0.0.0.0:9000";
const MAX_RECORDED_REQUESTS: usize = 50;
const MAX_SLOW_MS: u64 = 120_000;
const MAX_CHAOS_LATENCY_MS: u64 = 30_000;

#[derive(Debug, Clone, Serialize)]
struct RecordedRequest {
    method: String,
    path: String,
    query: Option<String>,
    status: u16,
    headers: BTreeMap<String, String>,
    body: String,
    received_at: String,
}

#[derive(Debug, Serialize)]
struct ReceivedResponse {
    count: usize,
    data: Vec<RecordedRequest>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
struct ReceiverConfig {
    failure_rate: f64,
    fail_status: u16,
    latency_ms: u64,
}

impl Default for ReceiverConfig {
    fn default() -> Self {
        Self {
            failure_rate: 0.0,
            fail_status: 500,
            latency_ms: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct NamedRecordedRequest {
    received_at: String,
    headers: BTreeMap<String, String>,
    body: String,
    responded_with: u16,
}

#[derive(Debug, Serialize)]
struct NamedReceivedResponse {
    count: usize,
    data: Vec<NamedRecordedRequest>,
}

#[derive(Default)]
struct NamedReceiverSlot {
    config: ReceiverConfig,
    received: VecDeque<NamedRecordedRequest>,
}

#[derive(Default)]
struct AppState {
    recorded: Mutex<VecDeque<RecordedRequest>>,
    named: Mutex<HashMap<String, NamedReceiverSlot>>,
}

#[derive(Debug, Deserialize)]
struct FlakyQuery {
    p: Option<f64>,
}

fn is_valid_receiver_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn headers_to_map(headers: &HeaderMap) -> BTreeMap<String, String> {
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for (name, value) in headers {
        let key = name.as_str().to_owned();
        let val = value.to_str().unwrap_or("<non-utf8>");
        map.entry(key)
            .and_modify(|existing| {
                existing.push_str(", ");
                existing.push_str(val);
            })
            .or_insert_with(|| val.to_owned());
    }
    map
}

fn record_and_print(
    state: &AppState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    body: &Bytes,
    status: StatusCode,
) {
    let received_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let headers_map = headers_to_map(headers);
    let body_text = String::from_utf8_lossy(body).into_owned();
    let entry = RecordedRequest {
        method: method.to_string(),
        path: uri.path().to_owned(),
        query: uri.query().map(str::to_owned),
        status: status.as_u16(),
        headers: headers_map,
        body: body_text,
        received_at,
    };

    println!(
        "[{}] {} {} -> {}\n  headers: {}\n  body: {}",
        entry.received_at,
        entry.method,
        uri,
        entry.status,
        serde_json::to_string(&entry.headers).unwrap_or_else(|_| "{}".to_owned()),
        if entry.body.is_empty() {
            "<empty>"
        } else {
            &entry.body
        }
    );

    let mut guard = state
        .recorded
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.push_front(entry);
    while guard.len() > MAX_RECORDED_REQUESTS {
        guard.pop_back();
    }
}

async fn handle_ok(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    record_and_print(&state, &method, &uri, &headers, &body, StatusCode::OK);
    (StatusCode::OK, Json(json!({ "status": "ok" }))).into_response()
}

async fn handle_status(
    State(state): State<Arc<AppState>>,
    Path(raw_code): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Ok(code) = raw_code.parse::<u16>() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "status code must be an integer between 100 and 599" })),
        )
            .into_response();
    };

    let Ok(status) = StatusCode::from_u16(code) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid HTTP status code" })),
        )
            .into_response();
    };

    if !(100..=599).contains(&code) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "status code must be between 100 and 599" })),
        )
            .into_response();
    }

    record_and_print(&state, &method, &uri, &headers, &body, status);

    if status.is_informational()
        || status == StatusCode::NO_CONTENT
        || status == StatusCode::NOT_MODIFIED
    {
        return status.into_response();
    }

    (status, Json(json!({ "status": code }))).into_response()
}

async fn handle_slow(
    State(state): State<Arc<AppState>>,
    Path(raw_ms): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Ok(ms) = raw_ms.parse::<u64>() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "delay ms must be a non-negative integer" })),
        )
            .into_response();
    };

    if ms > MAX_SLOW_MS {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("delay ms must be <= {MAX_SLOW_MS}") })),
        )
            .into_response();
    }

    tokio::time::sleep(Duration::from_millis(ms)).await;
    record_and_print(&state, &method, &uri, &headers, &body, StatusCode::OK);
    (
        StatusCode::OK,
        Json(json!({ "status": "ok", "delayed_ms": ms })),
    )
        .into_response()
}

async fn handle_flaky(
    State(state): State<Arc<AppState>>,
    Query(query): Query<FlakyQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let probability = query.p.unwrap_or(0.5);
    if !probability.is_finite() || !(0.0..=1.0).contains(&probability) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "query parameter p must be a number in 0.0..=1.0" })),
        )
            .into_response();
    }

    let should_fail =
        probability > 0.0 && (probability >= 1.0 || rand::random::<f64>() < probability);
    let status = if should_fail {
        StatusCode::INTERNAL_SERVER_ERROR
    } else {
        StatusCode::OK
    };

    record_and_print(&state, &method, &uri, &headers, &body, status);
    (
        status,
        Json(json!({
            "status": status.as_u16(),
            "flaky_p": probability,
            "failed": should_fail
        })),
    )
        .into_response()
}

async fn handle_received(State(state): State<Arc<AppState>>) -> Json<ReceivedResponse> {
    let guard = state
        .recorded
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let data: Vec<RecordedRequest> = guard.iter().cloned().collect();
    let count = data.len();
    Json(ReceivedResponse { count, data })
}

async fn handle_named_receive(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_valid_receiver_name(&name) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "receiver name must match ^[a-zA-Z0-9._-]{1,64}$" })),
        )
            .into_response();
    }

    let cfg = {
        let guard = state
            .named
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(&name)
            .map(|slot| slot.config.clone())
            .unwrap_or_default()
    };

    if cfg.latency_ms > 0 {
        tokio::time::sleep(Duration::from_millis(cfg.latency_ms)).await;
    }

    let should_fail = cfg.failure_rate > 0.0
        && (cfg.failure_rate >= 1.0 || rand::random::<f64>() < cfg.failure_rate);

    let status = if should_fail {
        StatusCode::from_u16(cfg.fail_status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
    } else {
        StatusCode::OK
    };

    let received_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let headers_map = headers_to_map(&headers);
    let body_text = String::from_utf8_lossy(&body).into_owned();
    let entry = NamedRecordedRequest {
        received_at: received_at.clone(),
        headers: headers_map,
        body: body_text,
        responded_with: status.as_u16(),
    };

    println!(
        "[{}] [r/{}] {} {} -> {}\n  headers: {}\n  body: {}",
        entry.received_at,
        name,
        method,
        uri,
        entry.responded_with,
        serde_json::to_string(&entry.headers).unwrap_or_else(|_| "{}".to_owned()),
        if entry.body.is_empty() {
            "<empty>"
        } else {
            &entry.body
        }
    );

    {
        let mut guard = state
            .named
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let slot = guard.entry(name.clone()).or_default();
        slot.received.push_front(entry);
        while slot.received.len() > MAX_RECORDED_REQUESTS {
            slot.received.pop_back();
        }
    }

    if status.is_informational()
        || status == StatusCode::NO_CONTENT
        || status == StatusCode::NOT_MODIFIED
    {
        return status.into_response();
    }

    (
        status,
        Json(json!({
            "receiver": name,
            "status": status.as_u16(),
            "failed": should_fail
        })),
    )
        .into_response()
}

async fn handle_get_named_config(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> Response {
    if !is_valid_receiver_name(&name) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "receiver name must match ^[a-zA-Z0-9._-]{1,64}$" })),
        )
            .into_response();
    }

    let cfg = {
        let guard = state
            .named
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(&name)
            .map(|slot| slot.config.clone())
            .unwrap_or_default()
    };

    (StatusCode::OK, Json(cfg)).into_response()
}

async fn handle_put_named_config(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Json(cfg): Json<ReceiverConfig>,
) -> Response {
    if !is_valid_receiver_name(&name) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "receiver name must match ^[a-zA-Z0-9._-]{1,64}$" })),
        )
            .into_response();
    }

    if !cfg.failure_rate.is_finite() || !(0.0..=1.0).contains(&cfg.failure_rate) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "failure_rate must be a finite number in 0.0..=1.0" })),
        )
            .into_response();
    }

    if !(100..=599).contains(&cfg.fail_status) || StatusCode::from_u16(cfg.fail_status).is_err() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "fail_status must be a valid HTTP status code in 100..=599" })),
        )
            .into_response();
    }

    if cfg.latency_ms > MAX_CHAOS_LATENCY_MS {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("latency_ms must be <= {MAX_CHAOS_LATENCY_MS}") })),
        )
            .into_response();
    }

    let mut guard = state
        .named
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let slot = guard.entry(name).or_default();
    slot.config = cfg.clone();

    (StatusCode::OK, Json(cfg)).into_response()
}

async fn handle_get_named_received(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> Response {
    if !is_valid_receiver_name(&name) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "receiver name must match ^[a-zA-Z0-9._-]{1,64}$" })),
        )
            .into_response();
    }

    let data: Vec<NamedRecordedRequest> = {
        let guard = state
            .named
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(&name)
            .map(|slot| slot.received.iter().cloned().collect())
            .unwrap_or_default()
    };

    let count = data.len();
    (StatusCode::OK, Json(NamedReceivedResponse { count, data })).into_response()
}

async fn handle_delete_named_received(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> Response {
    if !is_valid_receiver_name(&name) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "receiver name must match ^[a-zA-Z0-9._-]{1,64}$" })),
        )
            .into_response();
    }

    {
        let mut guard = state
            .named
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(slot) = guard.get_mut(&name) {
            slot.received.clear();
        }
    }

    (StatusCode::OK, Json(json!({ "cleared": true }))).into_response()
}

fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/ok", any(handle_ok))
        .route("/status/{code}", any(handle_status))
        .route("/slow/{ms}", any(handle_slow))
        .route("/flaky", any(handle_flaky))
        .route("/received", get(handle_received))
        .route("/r/{name}", any(handle_named_receive))
        .route(
            "/r/{name}/config",
            get(handle_get_named_config).put(handle_put_named_config),
        )
        .route(
            "/r/{name}/received",
            get(handle_get_named_received).delete(handle_delete_named_received),
        )
        .layer(CorsLayer::permissive())
        .with_state(state)
}

#[tokio::main]
async fn main() {
    let bind_addr =
        std::env::var("RECEIVER_BIND_ADDR").unwrap_or_else(|_| DEFAULT_BIND_ADDR.to_owned());
    let app = build_router(Arc::new(AppState::default()));

    let listener = match TcpListener::bind(&bind_addr).await {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("failed to bind {bind_addr}: {err}");
            std::process::exit(1);
        }
    };

    println!("HookRelay test receiver listening on http://{bind_addr}");
    println!(
        "Routes: /ok | /status/{{code}} | /slow/{{ms}} | /flaky?p=0.5 | GET /received | /r/{{name}} (+ /config, /received)"
    );

    if let Err(err) = axum::serve(listener, app).await {
        eprintln!("server error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, to_bytes};
    use axum::http::{Request, StatusCode};
    use serde_json::Value;
    use std::time::Instant;
    use tower::ServiceExt;

    #[tokio::test]
    async fn ok_route_returns_200_and_records_request() {
        let app = build_router(Arc::new(AppState::default()));

        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/ok")
                    .header("content-type", "application/json")
                    .header("webhook-id", "evt_123")
                    .body(Body::from(r#"{"hello":"world"}"#))
                    .expect("valid request"),
            )
            .await
            .expect("request succeeds");

        assert_eq!(res.status(), StatusCode::OK);

        let rec_res = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/received")
                    .body(Body::empty())
                    .expect("valid request"),
            )
            .await
            .expect("received succeeds");
        assert_eq!(rec_res.status(), StatusCode::OK);

        let bytes = to_bytes(rec_res.into_body(), usize::MAX)
            .await
            .expect("body bytes");
        let json: Value = serde_json::from_slice(&bytes).expect("valid json");
        assert_eq!(json["count"], 1);
        assert_eq!(json["data"][0]["path"], "/ok");
        assert_eq!(json["data"][0]["headers"]["webhook-id"], "evt_123");
        assert_eq!(json["data"][0]["body"], r#"{"hello":"world"}"#);
    }

    #[tokio::test]
    async fn status_route_returns_requested_code_and_handles_204() {
        let app = build_router(Arc::new(AppState::default()));

        let res_418 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/status/418")
                    .body(Body::empty())
                    .expect("valid request"),
            )
            .await
            .expect("request succeeds");
        assert_eq!(res_418.status(), StatusCode::IM_A_TEAPOT);

        let res_204 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/status/204")
                    .body(Body::empty())
                    .expect("valid request"),
            )
            .await
            .expect("request succeeds");
        assert_eq!(res_204.status(), StatusCode::NO_CONTENT);
        let bytes = to_bytes(res_204.into_body(), usize::MAX)
            .await
            .expect("body bytes");
        assert!(bytes.is_empty());

        let res_bad = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/status/9999")
                    .body(Body::empty())
                    .expect("valid request"),
            )
            .await
            .expect("request succeeds");
        assert_eq!(res_bad.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn slow_route_delays_and_returns_200() {
        let app = build_router(Arc::new(AppState::default()));
        let start = Instant::now();

        let res = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/slow/60")
                    .body(Body::empty())
                    .expect("valid request"),
            )
            .await
            .expect("request succeeds");

        assert_eq!(res.status(), StatusCode::OK);
        assert!(start.elapsed().as_millis() >= 50);
    }

    #[tokio::test]
    async fn flaky_route_respects_probability_bounds() {
        let app = build_router(Arc::new(AppState::default()));

        let always_fail = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/flaky?p=1.0")
                    .body(Body::empty())
                    .expect("valid request"),
            )
            .await
            .expect("request succeeds");
        assert_eq!(always_fail.status(), StatusCode::INTERNAL_SERVER_ERROR);

        let always_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/flaky?p=0.0")
                    .body(Body::empty())
                    .expect("valid request"),
            )
            .await
            .expect("request succeeds");
        assert_eq!(always_ok.status(), StatusCode::OK);

        let bad_p = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/flaky?p=1.5")
                    .body(Body::empty())
                    .expect("valid request"),
            )
            .await
            .expect("request succeeds");
        assert_eq!(bad_p.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn received_caps_at_50_requests_newest_first() {
        let app = build_router(Arc::new(AppState::default()));

        for idx in 0..55 {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/ok")
                        .body(Body::from(format!("msg-{idx}")))
                        .expect("valid request"),
                )
                .await
                .expect("request succeeds");
            assert_eq!(res.status(), StatusCode::OK);
        }

        let rec_res = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/received")
                    .body(Body::empty())
                    .expect("valid request"),
            )
            .await
            .expect("received succeeds");
        assert_eq!(rec_res.status(), StatusCode::OK);

        let bytes = to_bytes(rec_res.into_body(), usize::MAX)
            .await
            .expect("body bytes");
        let json: Value = serde_json::from_slice(&bytes).expect("valid json");
        assert_eq!(json["count"], 50);
        assert_eq!(json["data"].as_array().expect("array").len(), 50);
        assert_eq!(json["data"][0]["body"], "msg-54");
        assert_eq!(json["data"][49]["body"], "msg-5");
    }

    #[tokio::test]
    async fn named_chaos_receiver_configures_records_clears_and_allows_cors() {
        let app = build_router(Arc::new(AppState::default()));

        // Default config
        let default_cfg = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/r/chaos/config")
                    .header("origin", "http://localhost:5173")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(default_cfg.status(), StatusCode::OK);
        assert_eq!(
            default_cfg
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        let cfg_json: Value =
            serde_json::from_slice(&to_bytes(default_cfg.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(
            cfg_json,
            json!({ "failure_rate": 0.0, "fail_status": 500, "latency_ms": 0 })
        );

        // Update config to 100% 503 with 30ms latency
        let put_cfg = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/r/chaos/config")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"failure_rate":1.0,"fail_status":503,"latency_ms":30}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(put_cfg.status(), StatusCode::OK);

        // Reject invalid config
        let bad_cfg = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/r/chaos/config")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"failure_rate":1.5,"fail_status":500,"latency_ms":0}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_cfg.status(), StatusCode::BAD_REQUEST);

        // Deliver to /r/chaos -> 503 after ~30ms
        let start = Instant::now();
        let fail_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/r/chaos")
                    .header("webhook-id", "evt_chaos")
                    .body(Body::from(r#"{"x":1}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fail_res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(start.elapsed().as_millis() >= 25);

        // Flip failure_rate back to 0.0 -> 200
        let _ = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/r/chaos/config")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"failure_rate":0.0,"fail_status":503,"latency_ms":0}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();

        let ok_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/r/chaos")
                    .body(Body::from(r#"{"x":2}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_res.status(), StatusCode::OK);

        // Inspect /r/chaos/received
        let rec_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/r/chaos/received")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rec_res.status(), StatusCode::OK);
        let rec_json: Value =
            serde_json::from_slice(&to_bytes(rec_res.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(rec_json["count"], 2);
        assert_eq!(rec_json["data"][0]["responded_with"], 200);
        assert_eq!(rec_json["data"][0]["body"], r#"{"x":2}"#);
        assert_eq!(rec_json["data"][1]["responded_with"], 503);
        assert_eq!(rec_json["data"][1]["headers"]["webhook-id"], "evt_chaos");

        // Clear /r/chaos/received
        let del_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri("/r/chaos/received")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(del_res.status(), StatusCode::OK);

        let after_del = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/r/chaos/received")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let after_json: Value =
            serde_json::from_slice(&to_bytes(after_del.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(after_json["count"], 0);
    }

    #[tokio::test]
    async fn named_receiver_cors_preflight_and_config_bounds() {
        let app = build_router(Arc::new(AppState::default()));

        let preflight = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri("/r/demo/config")
                    .header("origin", "http://localhost:5173")
                    .header("access-control-request-method", "PUT")
                    .header("access-control-request-headers", "content-type")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(preflight.status(), StatusCode::OK);
        assert_eq!(
            preflight
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );

        let bad_latency = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/r/demo/config")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"failure_rate":0.2,"fail_status":500,"latency_ms":30001}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_latency.status(), StatusCode::BAD_REQUEST);

        let bad_status = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/r/demo/config")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"failure_rate":0.2,"fail_status":999,"latency_ms":0}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_status.status(), StatusCode::BAD_REQUEST);

        let bad_name = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/r/bad$name/config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_name.status(), StatusCode::BAD_REQUEST);
    }
}
