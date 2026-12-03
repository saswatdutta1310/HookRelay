use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};

use crate::AppState;
use crate::error::{ApiJson, ApiQuery, AppError, parse_uuid};
use crate::models::{
    AttemptResponse, CreateEndpointRequest, CreateEndpointResponse, CreateEventRequest,
    CreateEventResponse, DataResponse, DeliveryListQuery, DeliveryResponse, EndpointResponse,
    EventListItemResponse, EventResponse, HealthResponse, ListQuery, PageResponse,
};
use crate::services::{endpoints, events};

/// Build all HTTP routes for the HookRelay backend.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/endpoints", post(create_endpoint).get(list_endpoints))
        .route("/v1/endpoints/{id}", get(get_endpoint))
        .route("/v1/events", post(create_event).get(list_events))
        .route("/v1/events/{id}", get(get_event))
        .route("/v1/deliveries", get(list_deliveries))
        .route("/v1/deliveries/{id}", get(get_delivery))
        .route("/v1/deliveries/{id}/attempts", get(list_delivery_attempts))
        .fallback(not_found_fallback)
}

async fn healthz() -> Json<HealthResponse> {
    Json(HealthResponse { status: "ok" })
}

async fn create_endpoint(
    State(state): State<AppState>,
    ApiJson(payload): ApiJson<CreateEndpointRequest>,
) -> Result<(StatusCode, Json<CreateEndpointResponse>), AppError> {
    let created = endpoints::create_endpoint(&state.db, payload).await?;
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

async fn create_event(
    State(state): State<AppState>,
    ApiJson(payload): ApiJson<CreateEventRequest>,
) -> Result<(StatusCode, Json<CreateEventResponse>), AppError> {
    let created = events::create_event(&state.db, &state.http, payload).await?;
    Ok((StatusCode::CREATED, Json(created)))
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

async fn not_found_fallback() -> AppError {
    AppError::not_found("Route not found")
}
