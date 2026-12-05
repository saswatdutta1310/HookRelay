use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::FromRow;
use uuid::Uuid;

use crate::error::{AppError, ErrorDetail};

pub const DEFAULT_PAGE_LIMIT: i64 = 50;
pub const MAX_PAGE_LIMIT: i64 = 200;

/// Response payload for `GET /healthz`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct HealthResponse {
    pub status: &'static str,
    pub redis: &'static str,
}

/// Standard cursor-paginated list response.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PageResponse<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

/// Standard list pagination query parameters.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct ListQuery {
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

/// Opaque keyset cursor for newest-first `(created_at DESC, id DESC)` pagination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cursor {
    pub created_at: DateTime<Utc>,
    pub id: Uuid,
}

impl Cursor {
    pub fn encode(&self) -> String {
        let raw = format!("{}:{}", self.created_at.timestamp_micros(), self.id);
        URL_SAFE_NO_PAD.encode(raw.as_bytes())
    }

    pub fn decode(encoded: &str) -> Result<Self, AppError> {
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded.as_bytes())
            .map_err(|_| invalid_cursor_error())?;
        let text = String::from_utf8(bytes).map_err(|_| invalid_cursor_error())?;
        let (ts_str, id_str) = text.split_once(':').ok_or_else(invalid_cursor_error)?;
        let micros: i64 = ts_str.parse().map_err(|_| invalid_cursor_error())?;
        let created_at =
            DateTime::from_timestamp_micros(micros).ok_or_else(invalid_cursor_error)?;
        let id = Uuid::parse_str(id_str).map_err(|_| invalid_cursor_error())?;
        Ok(Self { created_at, id })
    }
}

fn invalid_cursor_error() -> AppError {
    AppError::validation(
        "Validation failed",
        vec![ErrorDetail {
            field: "cursor".to_string(),
            message: "Invalid pagination cursor".to_string(),
        }],
    )
}

pub fn parse_page_limit(limit: Option<i64>) -> Result<i64, AppError> {
    match limit {
        None => Ok(DEFAULT_PAGE_LIMIT),
        Some(v) if (1..=MAX_PAGE_LIMIT).contains(&v) => Ok(v),
        Some(_) => Err(AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: "limit".to_string(),
                message: format!("limit must be between 1 and {MAX_PAGE_LIMIT}"),
            }],
        )),
    }
}

/// Request body for `POST /v1/endpoints`.
#[derive(Debug, Clone, Deserialize)]
pub struct CreateEndpointRequest {
    pub url: Option<String>,
    pub description: Option<String>,
    pub event_types: Option<Vec<String>>,
    pub timeout_ms: Option<i32>,
}

/// Circuit breaker snapshot embedded in `EndpointResponse`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct EndpointCircuit {
    pub state: String,
    pub consecutive_failures: i32,
    pub open_until: Option<DateTime<Utc>>,
}

/// Database projection for `endpoints` without secrets.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct EndpointResponse {
    pub id: Uuid,
    pub url: String,
    pub description: String,
    pub event_types: Vec<String>,
    pub status: String,
    pub timeout_ms: i32,
    pub created_at: DateTime<Utc>,
    pub circuit: EndpointCircuit,
}

/// Response body for `POST /v1/endpoints` (includes one-time `secret`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CreateEndpointResponse {
    pub id: Uuid,
    pub url: String,
    pub description: String,
    pub event_types: Vec<String>,
    pub status: String,
    pub timeout_ms: i32,
    pub created_at: DateTime<Utc>,
    pub circuit: EndpointCircuit,
    pub secret: String,
}

/// Request body for `POST /v1/endpoints/{id}/rotate-secret`.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct RotateSecretRequest {
    pub overlap_secs: Option<i64>,
}

/// Response body for `POST /v1/endpoints/{id}/rotate-secret` (returned once).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct RotateSecretResponse {
    pub secret: String,
}

/// Request body for `POST /v1/ssrf/check`.
#[derive(Debug, Clone, Deserialize)]
pub struct SsrfCheckRequest {
    pub url: Option<String>,
}

/// Non-paginated list wrapper (used by `GET /v1/deliveries/{id}/attempts`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DataResponse<T> {
    pub data: Vec<T>,
}

/// Truncate an over-fetched (`limit + 1`) result vector and encode `next_cursor`.
pub fn build_page<T>(
    mut rows: Vec<T>,
    limit: i64,
    cursor_of: impl FnOnce(&T) -> Cursor,
) -> PageResponse<T> {
    let limit_usize = usize::try_from(limit).unwrap_or(0);
    let has_more = rows.len() > limit_usize;
    if has_more {
        rows.truncate(limit_usize);
    }
    let next_cursor = if has_more {
        rows.last().map(|last| cursor_of(last).encode())
    } else {
        None
    };
    PageResponse {
        data: rows,
        next_cursor,
    }
}

/// Request body for `POST /v1/events`.
#[derive(Debug, Clone, Deserialize)]
pub struct CreateEventRequest {
    #[serde(rename = "type")]
    pub event_type: Option<String>,
    pub data: Option<Value>,
}

/// Canonical event representation returned by `POST /v1/events` and `GET /v1/events/{id}`.
#[derive(Debug, Clone, Serialize, FromRow, PartialEq, Eq)]
pub struct EventResponse {
    pub id: Uuid,
    #[serde(rename = "type")]
    pub event_type: String,
    pub data: Value,
    pub created_at: DateTime<Utc>,
}

/// Aggregated delivery state counts for events and `/v1/stats`.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct DeliveryCounts {
    pub pending: i64,
    pub delivering: i64,
    pub retrying: i64,
    pub succeeded: i64,
    pub dead: i64,
    pub blocked: i64,
}

/// Event item returned by `GET /v1/events`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct EventListItemResponse {
    pub id: Uuid,
    #[serde(rename = "type")]
    pub event_type: String,
    pub data: Value,
    pub created_at: DateTime<Utc>,
    pub delivery_counts: DeliveryCounts,
}

/// Delivery representation returned by `POST /v1/events`, `GET /v1/deliveries`,
/// `GET /v1/deliveries/{id}`, and `POST /v1/deliveries/{id}/replay`.
#[derive(Debug, Clone, Serialize, FromRow, PartialEq, Eq)]
pub struct DeliveryResponse {
    pub id: Uuid,
    pub event_id: Uuid,
    pub endpoint_id: Uuid,
    pub endpoint_url: String,
    pub state: String,
    pub attempt_count: i32,
    pub max_attempts: i32,
    pub next_attempt_at: Option<DateTime<Utc>>,
    pub last_http_status: Option<i32>,
    pub last_error_class: Option<String>,
    pub last_duration_ms: Option<i32>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Response body for `POST /v1/events`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CreateEventResponse {
    pub event: EventResponse,
    pub deliveries: Vec<DeliveryResponse>,
}

/// Query parameters for `GET /v1/deliveries`.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct DeliveryListQuery {
    pub event_id: Option<String>,
    pub endpoint_id: Option<String>,
    pub state: Option<String>,
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

/// Delivery attempt representation returned by `GET /v1/deliveries/{id}/attempts`.
#[derive(Debug, Clone, Serialize, FromRow, PartialEq, Eq)]
pub struct AttemptResponse {
    pub id: Uuid,
    pub delivery_id: Uuid,
    pub attempt_no: i32,
    pub started_at: DateTime<Utc>,
    pub duration_ms: i32,
    pub http_status: Option<i32>,
    pub error_class: String,
    pub error_detail: Option<String>,
    pub response_snippet: Option<String>,
    pub next_retry_at: Option<DateTime<Utc>>,
}

/// Request body for `POST /v1/deliveries/replay`.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct BulkReplayRequest {
    pub endpoint_id: Option<String>,
    pub event_id: Option<String>,
    pub created_since: Option<String>,
}

/// Response body for `POST /v1/deliveries/replay`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct BulkReplayResponse {
    pub replayed: i64,
}

/// Response body for `GET /v1/stats`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct StatsResponse {
    pub deliveries: DeliveryCounts,
    pub oldest_pending_age_secs: Option<i64>,
}
