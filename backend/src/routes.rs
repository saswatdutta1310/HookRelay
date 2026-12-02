use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};

use crate::AppState;
use crate::error::{ApiJson, ApiQuery, AppError, parse_uuid};
use crate::models::{
    CreateEndpointRequest, CreateEndpointResponse, EndpointResponse, HealthResponse, ListQuery,
    PageResponse,
};
use crate::services::endpoints;

/// Build all HTTP routes for the HookRelay backend.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/endpoints", post(create_endpoint).get(list_endpoints))
        .route("/v1/endpoints/{id}", get(get_endpoint))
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

async fn not_found_fallback() -> AppError {
    AppError::not_found("Route not found")
}
