use axum::Json;
use axum::Router;
use axum::routing::get;

use crate::AppState;
use crate::models::HealthResponse;

/// Build all HTTP routes for the HookRelay backend.
pub fn router() -> Router<AppState> {
    Router::new().route("/healthz", get(healthz))
}

async fn healthz() -> Json<HealthResponse> {
    Json(HealthResponse { status: "ok" })
}
