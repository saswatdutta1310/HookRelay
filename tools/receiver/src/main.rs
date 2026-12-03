use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

const DEFAULT_BIND_ADDR: &str = "0.0.0.0:9000";
const MAX_RECORDED_REQUESTS: usize = 50;
const MAX_SLOW_MS: u64 = 120_000;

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

#[derive(Default)]
struct AppState {
    recorded: Mutex<VecDeque<RecordedRequest>>,
}

#[derive(Debug, Deserialize)]
struct FlakyQuery {
    p: Option<f64>,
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

fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/ok", any(handle_ok))
        .route("/status/{code}", any(handle_status))
        .route("/slow/{ms}", any(handle_slow))
        .route("/flaky", any(handle_flaky))
        .route("/received", get(handle_received))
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
    println!("Routes: /ok | /status/{{code}} | /slow/{{ms}} | /flaky?p=0.5 | GET /received");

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
}
