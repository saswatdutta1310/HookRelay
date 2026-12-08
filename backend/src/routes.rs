use std::convert::Infallible;
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::{get, post};
use futures_util::stream::{Stream, StreamExt as _};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;
use uuid::Uuid;

use crate::AppState;
use crate::config::DEFAULT_MAX_ATTEMPTS;
use crate::error::{ApiJson, ApiQuery, AppError, ErrorDetail, OptionalApiJson, parse_uuid};
use crate::models::{
    AttemptResponse, BulkReplayRequest, BulkReplayResponse, CreateEndpointRequest,
    CreateEndpointResponse, CreateEventResponse, DataResponse, DeliveryListQuery, DeliveryResponse,
    EndpointResponse, EventListItemResponse, EventResponse, HealthResponse, ListQuery,
    PageResponse, RotateSecretRequest, RotateSecretResponse, SsrfCheckRequest, StatsResponse,
};
use crate::services::ssrf::SsrfCheckResponse;
use crate::services::{endpoints, events};

#[derive(Debug, Deserialize, Default)]
struct StreamQuery {
    endpoint_id: Option<String>,
}

/// Build all HTTP routes for the HookRelay backend.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/healthz", get(healthz))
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
        .fallback(not_found_fallback)
}

async fn healthz(State(state): State<AppState>) -> Json<HealthResponse> {
    let redis_up = state.redis.ping().await;
    Json(HealthResponse {
        status: "ok",
        redis: if redis_up { "up" } else { "down" },
    })
}

async fn create_endpoint(
    State(state): State<AppState>,
    ApiJson(payload): ApiJson<CreateEndpointRequest>,
) -> Result<(StatusCode, Json<CreateEndpointResponse>), AppError> {
    let created = endpoints::create_endpoint(&state.db, &state.ssrf, payload).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn list_endpoints(
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<ListQuery>,
) -> Result<Json<PageResponse<EndpointResponse>>, AppError> {
    let page = endpoints::list_endpoints(&state.db, query).await?;
    Ok(Json(page))
}

async fn get_endpoint(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<EndpointResponse>, AppError> {
    let endpoint_id = parse_uuid(&id, "endpoint")?;
    let endpoint = endpoints::get_endpoint(&state.db, endpoint_id).await?;
    Ok(Json(endpoint))
}

async fn rotate_endpoint_secret(
    State(state): State<AppState>,
    Path(id): Path<String>,
    OptionalApiJson(payload): OptionalApiJson<RotateSecretRequest>,
) -> Result<Json<RotateSecretResponse>, AppError> {
    let endpoint_id = parse_uuid(&id, "endpoint")?;
    let rotated = endpoints::rotate_endpoint_secret(&state.db, endpoint_id, payload).await?;
    Ok(Json(rotated))
}

async fn reset_endpoint_circuit(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<EndpointResponse>, AppError> {
    let endpoint_id = parse_uuid(&id, "endpoint")?;
    let endpoint = endpoints::reset_endpoint_circuit(&state.db, &state.sse, endpoint_id).await?;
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
    tracing::debug!(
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
                    if item.matches_filter(filter_endpoint_id) {
                        let ev = Event::default().event(item.event_name).data(item.data_json);
                        return Some((Ok(ev), guard));
                    }
                }
                Err(RecvError::Lagged(skipped)) => {
                    tracing::warn!(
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
    headers: HeaderMap,
    ApiJson(payload): ApiJson<Value>,
) -> Result<(StatusCode, HeaderMap, Json<CreateEventResponse>), AppError> {
    let idempotency_key = events::parse_idempotency_key(&headers)?;
    let outcome = events::create_event(&state.db, payload, idempotency_key).await?;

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
            .publish_event_created(&outcome.response.event, matched_endpoints);
        for del in &outcome.response.deliveries {
            state.sse.publish_delivery_updated(del);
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
    ApiQuery(query): ApiQuery<ListQuery>,
) -> Result<Json<PageResponse<EventListItemResponse>>, AppError> {
    let page = events::list_events(&state.db, query).await?;
    Ok(Json(page))
}

async fn get_event(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<EventResponse>, AppError> {
    let event_id = parse_uuid(&id, "event")?;
    let event = events::get_event(&state.db, event_id).await?;
    Ok(Json(event))
}

async fn list_deliveries(
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<DeliveryListQuery>,
) -> Result<Json<PageResponse<DeliveryResponse>>, AppError> {
    let page = events::list_deliveries(&state.db, query).await?;
    Ok(Json(page))
}

async fn get_delivery(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<DeliveryResponse>, AppError> {
    let delivery_id = parse_uuid(&id, "delivery")?;
    let delivery = events::get_delivery(&state.db, delivery_id).await?;
    Ok(Json(delivery))
}

async fn list_delivery_attempts(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<DataResponse<AttemptResponse>>, AppError> {
    let delivery_id = parse_uuid(&id, "delivery")?;
    let attempts = events::list_delivery_attempts(&state.db, delivery_id).await?;
    Ok(Json(attempts))
}

async fn replay_delivery(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<DeliveryResponse>, AppError> {
    let delivery_id = parse_uuid(&id, "delivery")?;
    let delivery = events::replay_delivery(&state.db, delivery_id, DEFAULT_MAX_ATTEMPTS).await?;
    state.sse.publish_delivery_updated(&delivery);
    state.redis.publish_wake().await;
    Ok(Json(delivery))
}

async fn bulk_replay_deliveries(
    State(state): State<AppState>,
    ApiJson(payload): ApiJson<BulkReplayRequest>,
) -> Result<Json<BulkReplayResponse>, AppError> {
    let result = events::bulk_replay_deliveries(&state.db, payload, DEFAULT_MAX_ATTEMPTS).await?;
    if result.replayed > 0 {
        state.redis.publish_wake().await;
    }
    Ok(Json(result))
}

async fn get_stats(State(state): State<AppState>) -> Result<Json<StatsResponse>, AppError> {
    let stats = events::get_stats(&state.db).await?;
    Ok(Json(stats))
}

async fn not_found_fallback() -> AppError {
    AppError::not_found("Route not found")
}
