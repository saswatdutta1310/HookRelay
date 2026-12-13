use std::convert::Infallible;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{MatchedPath, Path, State};
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse as _, Response};
use axum::routing::{delete, get, post};
use axum::{Extension, Json, Router};
use futures_util::stream::{Stream, StreamExt as _};
use serde::Deserialize;
use serde_json::Value;
use subtle::ConstantTimeEq as _;
use tokio::sync::broadcast::error::RecvError;
use utoipa_swagger_ui::SwaggerUi;
use uuid::Uuid;

use crate::AppState;
use crate::config::DEFAULT_MAX_ATTEMPTS;
use crate::error::{ApiJson, ApiQuery, AppError, ErrorDetail, OptionalApiJson, parse_uuid};
use crate::models::{
    ApiKeyResponse, AttemptResponse, BulkReplayRequest, BulkReplayResponse, CreateApiKeyRequest,
    CreateApiKeyResponse, CreateEndpointRequest, CreateEndpointResponse, CreateEventResponse,
    DataResponse, DeliveryListQuery, DeliveryResponse, EndpointResponse, EventListItemResponse,
    EventResponse, HealthResponse, ListQuery, MeResponse, PageResponse, RotateSecretRequest,
    RotateSecretResponse, SsrfCheckRequest, StatsResponse,
};
use crate::services::auth::{self, TenantContext};
use crate::services::ssrf::SsrfCheckResponse;
use crate::services::{endpoints, events, metrics, openapi, ratelimit};

#[derive(Debug, Deserialize, Default)]
struct StreamQuery {
    endpoint_id: Option<String>,
}

/// Public list of `(method, path)` pairs implemented in the HTTP router (for OpenAPI coverage tests).
pub const DOCUMENTED_API_ROUTES: &[(&str, &str)] = &[
    ("get", "/healthz"),
    ("get", "/metrics"),
    ("get", "/v1/me"),
    ("post", "/v1/api-keys"),
    ("get", "/v1/api-keys"),
    ("delete", "/v1/api-keys/{id}"),
    ("post", "/v1/endpoints"),
    ("get", "/v1/endpoints"),
    ("get", "/v1/endpoints/{id}"),
    ("post", "/v1/endpoints/{id}/rotate-secret"),
    ("post", "/v1/endpoints/{id}/circuit/reset"),
    ("post", "/v1/ssrf/check"),
    ("get", "/v1/stream"),
    ("post", "/v1/events"),
    ("get", "/v1/events"),
    ("get", "/v1/events/{id}"),
    ("get", "/v1/deliveries"),
    ("post", "/v1/deliveries/replay"),
    ("get", "/v1/deliveries/{id}"),
    ("post", "/v1/deliveries/{id}/replay"),
    ("get", "/v1/deliveries/{id}/attempts"),
    ("get", "/v1/stats"),
];

/// Build all HTTP routes for the HookRelay backend.
pub fn router(state: AppState) -> Router<AppState> {
    let authed_v1 = Router::new()
        .route("/v1/me", get(get_me))
        .route("/v1/api-keys", post(create_api_key).get(list_api_keys))
        .route("/v1/api-keys/{id}", delete(revoke_api_key))
        .route("/v1/endpoints", post(create_endpoint).get(list_endpoints))
        .route("/v1/endpoints/{id}", get(get_endpoint))
        .route(
            "/v1/endpoints/{id}/rotate-secret",
            post(rotate_endpoint_secret),
        )
        .route(
            "/v1/endpoints/{id}/circuit/reset",
            post(reset_endpoint_circuit),
        )
        .route("/v1/ssrf/check", post(check_ssrf))
        .route("/v1/stream", get(stream_events))
        .route("/v1/events", post(create_event).get(list_events))
        .route("/v1/events/{id}", get(get_event))
        .route("/v1/deliveries", get(list_deliveries))
        .route("/v1/deliveries/replay", post(bulk_replay_deliveries))
        .route("/v1/deliveries/{id}", get(get_delivery))
        .route("/v1/deliveries/{id}/replay", post(replay_delivery))
        .route("/v1/deliveries/{id}/attempts", get(list_delivery_attempts))
        .route("/v1/stats", get(get_stats))
        .route_layer(middleware::from_fn_with_state(
            state,
            auth_and_rate_limit_middleware,
        ));

    Router::new()
        .route("/healthz", get(healthz))
        .route("/metrics", get(metrics_handler))
        .merge(authed_v1)
        .merge(SwaggerUi::new("/docs").url("/openapi.json", openapi::api_doc()))
        .fallback(not_found_fallback)
        .layer(middleware::from_fn(http_metrics_middleware))
}

async fn http_metrics_middleware(request: Request<Body>, next: Next) -> Response {
    let start = Instant::now();
    let method = request.method().as_str().to_string();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|m| m.as_str().to_string())
        .unwrap_or_else(|| "/unmatched".to_string());

    let response = next.run(request).await;
    metrics::record_http_request(
        route,
        method,
        response.status().as_u16(),
        start.elapsed().as_secs_f64(),
    );
    response
}

async fn auth_and_rate_limit_middleware(
    State(state): State<AppState>,
    mut request: Request<Body>,
    next: Next,
) -> Result<Response, AppError> {
    let auth_header = request
        .headers()
        .get(AUTHORIZATION)
        .map(|v| v.to_str().unwrap_or(""));

    let tenant_ctx =
        auth::authenticate_bearer(&state.db, &state.last_used_throttle, auth_header).await?;
    let decision = ratelimit::check_rate_limit(
        &state.redis,
        tenant_ctx.api_key_id,
        state.rate_limit_per_sec,
    )
    .await;

    if !decision.allowed {
        let mut resp = AppError::rate_limited(decision.retry_after_secs).into_response();
        apply_rate_limit_headers(resp.headers_mut(), decision);
        return Ok(resp);
    }

    request.extensions_mut().insert(tenant_ctx);
    let mut response = next.run(request).await;
    apply_rate_limit_headers(response.headers_mut(), decision);

    Ok(response)
}

fn apply_rate_limit_headers(headers: &mut HeaderMap, decision: ratelimit::RateLimitDecision) {
    if let Ok(limit_val) = HeaderValue::from_str(&decision.limit.to_string()) {
        headers.insert(HeaderName::from_static("ratelimit-limit"), limit_val);
    }
    if let Ok(rem_val) = HeaderValue::from_str(&decision.remaining.to_string()) {
        headers.insert(HeaderName::from_static("ratelimit-remaining"), rem_val);
    }
}

async fn healthz(State(state): State<AppState>) -> Json<HealthResponse> {
    let redis_up = state.redis.ping().await;
    Json(HealthResponse {
        status: "ok",
        redis: if redis_up { "up" } else { "down" },
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn metrics_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if let Some(expected) = state.metrics_token.as_deref() {
        let provided =
            auth::extract_bearer_token(headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()));
        let ok = provided.is_some_and(|tok| {
            tok.len() == expected.len() && bool::from(tok.as_bytes().ct_eq(expected.as_bytes()))
        });
        if !ok {
            tracing::debug!(
                reason = "invalid_or_missing_metrics_token",
                "metrics request rejected"
            );
            return Err(AppError::unauthorized());
        }
    }

    let body = state.metrics.render();
    let mut response = (StatusCode::OK, body).into_response();
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; version=0.0.4; charset=utf-8"),
    );
    Ok(response)
}

async fn get_me(Extension(auth): Extension<TenantContext>) -> Json<MeResponse> {
    Json(auth.to_me_response())
}

async fn create_api_key(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    ApiJson(payload): ApiJson<CreateApiKeyRequest>,
) -> Result<(StatusCode, Json<CreateApiKeyResponse>), AppError> {
    let created = auth::create_api_key(&state.db, auth.tenant_id, payload).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn list_api_keys(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    ApiQuery(query): ApiQuery<ListQuery>,
) -> Result<Json<PageResponse<ApiKeyResponse>>, AppError> {
    let page = auth::list_api_keys(&state.db, auth.tenant_id, query).await?;
    Ok(Json(page))
}

async fn revoke_api_key(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    let key_id = parse_uuid(&id, "api_key")?;
    auth::revoke_api_key(&state.db, auth.tenant_id, key_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn create_endpoint(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    ApiJson(payload): ApiJson<CreateEndpointRequest>,
) -> Result<(StatusCode, Json<CreateEndpointResponse>), AppError> {
    let created =
        endpoints::create_endpoint(&state.db, &state.ssrf, auth.tenant_id, payload).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn list_endpoints(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    ApiQuery(query): ApiQuery<ListQuery>,
) -> Result<Json<PageResponse<EndpointResponse>>, AppError> {
    let page = endpoints::list_endpoints(&state.db, auth.tenant_id, query).await?;
    Ok(Json(page))
}

async fn get_endpoint(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<Json<EndpointResponse>, AppError> {
    let endpoint_id = parse_uuid(&id, "endpoint")?;
    let endpoint = endpoints::get_endpoint(&state.db, auth.tenant_id, endpoint_id).await?;
    Ok(Json(endpoint))
}

async fn rotate_endpoint_secret(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    Path(id): Path<String>,
    OptionalApiJson(payload): OptionalApiJson<RotateSecretRequest>,
) -> Result<Json<RotateSecretResponse>, AppError> {
    let endpoint_id = parse_uuid(&id, "endpoint")?;
    let rotated =
        endpoints::rotate_endpoint_secret(&state.db, auth.tenant_id, endpoint_id, payload).await?;
    Ok(Json(rotated))
}

async fn reset_endpoint_circuit(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<Json<EndpointResponse>, AppError> {
    let endpoint_id = parse_uuid(&id, "endpoint")?;
    let endpoint =
        endpoints::reset_endpoint_circuit(&state.db, &state.sse, auth.tenant_id, endpoint_id)
            .await?;
    state.redis.publish_wake().await;
    Ok(Json(endpoint))
}

async fn check_ssrf(
    State(state): State<AppState>,
    ApiJson(payload): ApiJson<SsrfCheckRequest>,
) -> Result<Json<SsrfCheckResponse>, AppError> {
    let raw_url = payload.url.ok_or_else(|| {
        AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: "url".to_string(),
                message: "url is required".to_string(),
            }],
        )
    })?;
    let result = state.ssrf.check_url(&raw_url).await;
    tracing::debug!(
        allowed = result.allowed,
        category = ?result.category,
        host = ?result.host,
        resolved_count = result.resolved.len(),
        "evaluated SSRF dry-run check"
    );
    Ok(Json(result))
}

async fn stream_events(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    ApiQuery(query): ApiQuery<StreamQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, AppError> {
    let filter_endpoint_id = match query.endpoint_id.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw) => Some(Uuid::parse_str(raw).map_err(|_| {
            AppError::validation(
                "Validation failed",
                vec![ErrorDetail {
                    field: "endpoint_id".to_string(),
                    message: "endpoint_id must be a valid UUID".to_string(),
                }],
            )
        })?),
    };

    let guard = state.sse.try_subscribe()?;
    let tenant_id = auth.tenant_id;
    tracing::debug!(
        tenant_id = %tenant_id,
        endpoint_id = ?filter_endpoint_id,
        active_clients = state.sse.active_clients(),
        "SSE client subscribed"
    );
    let initial = futures_util::stream::once(std::future::ready(Ok(
        Event::default().comment("connected")
    )));
    let updates = futures_util::stream::unfold(guard, move |mut guard| async move {
        loop {
            match guard.rx.recv().await {
                Ok(item) => {
                    if item.matches_filter(tenant_id, filter_endpoint_id) {
                        let ev = Event::default().event(item.event_name).data(item.data_json);
                        return Some((Ok(ev), guard));
                    }
                }
                Err(RecvError::Lagged(skipped)) => {
                    tracing::warn!(
                        tenant_id = %tenant_id,
                        skipped,
                        endpoint_id = ?filter_endpoint_id,
                        "SSE client lagged; emitting resync"
                    );
                    let ev = Event::default().event("resync").data("{}");
                    return Some((Ok(ev), guard));
                }
                Err(RecvError::Closed) => return None,
            }
        }
    });
    let stream = initial.chain(updates);

    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    ))
}

async fn create_event(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    headers: HeaderMap,
    ApiJson(payload): ApiJson<Value>,
) -> Result<(StatusCode, HeaderMap, Json<CreateEventResponse>), AppError> {
    let idempotency_key = events::parse_idempotency_key(&headers)?;
    let outcome = events::create_event(&state.db, auth.tenant_id, payload, idempotency_key).await?;

    let mut resp_headers = HeaderMap::new();
    let status = if outcome.replayed {
        resp_headers.insert("idempotent-replayed", HeaderValue::from_static("true"));
        StatusCode::OK
    } else {
        let matched_endpoints: Vec<Uuid> = outcome
            .response
            .deliveries
            .iter()
            .map(|d| d.endpoint_id)
            .collect();
        state
            .sse
            .publish_event_created(auth.tenant_id, &outcome.response.event, matched_endpoints);
        for del in &outcome.response.deliveries {
            state.sse.publish_delivery_updated(auth.tenant_id, del);
        }
        if !outcome.response.deliveries.is_empty() {
            state.redis.publish_wake().await;
        }
        StatusCode::ACCEPTED
    };

    Ok((status, resp_headers, Json(outcome.response)))
}

async fn list_events(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    ApiQuery(query): ApiQuery<ListQuery>,
) -> Result<Json<PageResponse<EventListItemResponse>>, AppError> {
    let page = events::list_events(&state.db, auth.tenant_id, query).await?;
    Ok(Json(page))
}

async fn get_event(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<Json<EventResponse>, AppError> {
    let event_id = parse_uuid(&id, "event")?;
    let event = events::get_event(&state.db, auth.tenant_id, event_id).await?;
    Ok(Json(event))
}

async fn list_deliveries(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    ApiQuery(query): ApiQuery<DeliveryListQuery>,
) -> Result<Json<PageResponse<DeliveryResponse>>, AppError> {
    let page = events::list_deliveries(&state.db, auth.tenant_id, query).await?;
    Ok(Json(page))
}

async fn get_delivery(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<Json<DeliveryResponse>, AppError> {
    let delivery_id = parse_uuid(&id, "delivery")?;
    let delivery = events::get_delivery(&state.db, auth.tenant_id, delivery_id).await?;
    Ok(Json(delivery))
}

async fn list_delivery_attempts(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<Json<DataResponse<AttemptResponse>>, AppError> {
    let delivery_id = parse_uuid(&id, "delivery")?;
    let attempts = events::list_delivery_attempts(&state.db, auth.tenant_id, delivery_id).await?;
    Ok(Json(attempts))
}

async fn replay_delivery(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    Path(id): Path<String>,
) -> Result<Json<DeliveryResponse>, AppError> {
    let delivery_id = parse_uuid(&id, "delivery")?;
    let delivery =
        events::replay_delivery(&state.db, auth.tenant_id, delivery_id, DEFAULT_MAX_ATTEMPTS)
            .await?;
    state
        .sse
        .publish_delivery_updated(auth.tenant_id, &delivery);
    state.redis.publish_wake().await;
    Ok(Json(delivery))
}

async fn bulk_replay_deliveries(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
    ApiJson(payload): ApiJson<BulkReplayRequest>,
) -> Result<Json<BulkReplayResponse>, AppError> {
    let result =
        events::bulk_replay_deliveries(&state.db, auth.tenant_id, payload, DEFAULT_MAX_ATTEMPTS)
            .await?;
    if result.replayed > 0 {
        state.redis.publish_wake().await;
    }
    Ok(Json(result))
}

async fn get_stats(
    State(state): State<AppState>,
    Extension(auth): Extension<TenantContext>,
) -> Result<Json<StatsResponse>, AppError> {
    let stats = events::get_stats(&state.db, auth.tenant_id).await?;
    Ok(Json(stats))
}

async fn not_found_fallback() -> AppError {
    AppError::not_found("Route not found")
}
