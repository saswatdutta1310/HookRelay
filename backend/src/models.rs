use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::FromRow;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::error::{AppError, ErrorDetail};

pub const DEFAULT_PAGE_LIMIT: i64 = 50;
pub const MAX_PAGE_LIMIT: i64 = 200;

/// Response payload for `GET /healthz`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct HealthResponse {
    pub status: &'static str,
    pub redis: &'static str,
    pub version: &'static str,
}

/// Tenant summary embedded in `GET /v1/me`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct TenantSummary {
    pub id: Uuid,
    pub name: String,
}

/// API key summary embedded in `GET /v1/me`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct ApiKeySummary {
    pub id: Uuid,
    pub name: String,
    pub prefix: String,
}

/// Response payload for `GET /v1/me`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct MeResponse {
    pub tenant: TenantSummary,
    pub api_key: ApiKeySummary,
}

/// Request payload for `POST /v1/api-keys`.
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct CreateApiKeyRequest {
    pub name: Option<String>,
}

/// Response payload for `POST /v1/api-keys` (includes one-time `key`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct CreateApiKeyResponse {
    pub id: Uuid,
    pub name: String,
    pub prefix: String,
    pub created_at: DateTime<Utc>,
    pub key: String,
}

/// Metadata projection for `api_keys` (never includes hash or secret).
#[derive(Debug, Clone, Serialize, FromRow, PartialEq, Eq, ToSchema)]
pub struct ApiKeyResponse {
    pub id: Uuid,
    pub name: String,
    pub prefix: String,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
}

/// Standard cursor-paginated list response.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct PageResponse<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

/// Standard list pagination query parameters.
#[derive(Debug, Clone, Deserialize, Default, IntoParams)]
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
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct CreateEndpointRequest {
    pub url: Option<String>,
    pub description: Option<String>,
    pub event_types: Option<Vec<String>>,
    pub timeout_ms: Option<i32>,
}

/// Circuit breaker snapshot embedded in `EndpointResponse`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct EndpointCircuit {
    pub state: String,
    pub consecutive_failures: i32,
    pub open_until: Option<DateTime<Utc>>,
}

/// Database projection for `endpoints` without secrets.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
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
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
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
#[derive(Debug, Clone, Deserialize, Default, ToSchema)]
pub struct RotateSecretRequest {
    pub overlap_secs: Option<i64>,
}

/// Response body for `POST /v1/endpoints/{id}/rotate-secret` (returned once).
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct RotateSecretResponse {
    pub secret: String,
}

/// Request body for `POST /v1/ssrf/check`.
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct SsrfCheckRequest {
    pub url: Option<String>,
}

/// Non-paginated list wrapper (used by `GET /v1/deliveries/{id}/attempts`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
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
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct CreateEventRequest {
    #[serde(rename = "type")]
    pub event_type: Option<String>,
    pub data: Option<Value>,
}

/// Canonical event representation returned by `POST /v1/events` and `GET /v1/events/{id}`.
#[derive(Debug, Clone, Serialize, FromRow, PartialEq, Eq, ToSchema)]
pub struct EventResponse {
    pub id: Uuid,
    #[serde(rename = "type")]
    pub event_type: String,
    pub data: Value,
    pub created_at: DateTime<Utc>,
}

/// Aggregated delivery state counts for events and `/v1/stats`.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, ToSchema)]
pub struct DeliveryCounts {
    pub pending: i64,
    pub delivering: i64,
    pub retrying: i64,
    pub succeeded: i64,
    pub dead: i64,
    pub blocked: i64,
}

/// Event item returned by `GET /v1/events`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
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
#[derive(Debug, Clone, Serialize, FromRow, PartialEq, Eq, ToSchema)]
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
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct CreateEventResponse {
    pub event: EventResponse,
    pub deliveries: Vec<DeliveryResponse>,
}

/// Query parameters for `GET /v1/deliveries`.
#[derive(Debug, Clone, Deserialize, Default, IntoParams)]
pub struct DeliveryListQuery {
    pub event_id: Option<String>,
    pub endpoint_id: Option<String>,
    pub state: Option<String>,
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

/// Delivery attempt representation returned by `GET /v1/deliveries/{id}/attempts`.
#[derive(Debug, Clone, Serialize, FromRow, PartialEq, Eq, ToSchema)]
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
#[derive(Debug, Clone, Deserialize, Default, ToSchema)]
pub struct BulkReplayRequest {
    pub endpoint_id: Option<String>,
    pub event_id: Option<String>,
    pub created_since: Option<String>,
}

/// Response body for `POST /v1/deliveries/replay`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct BulkReplayResponse {
    pub replayed: i64,
}

/// Response body for `GET /v1/stats`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, ToSchema)]
pub struct StatsResponse {
    pub deliveries: DeliveryCounts,
    pub oldest_pending_age_secs: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn milestone3_models_serialize_per_spec() {
        let now = DateTime::from_timestamp(1_700_000_000, 0).expect("valid timestamp");
        let ep_id = Uuid::nil();
        let endpoint = EndpointResponse {
            id: ep_id,
            url: "https://example.com/hook".to_string(),
            description: "demo".to_string(),
            event_types: vec!["order.created".to_string()],
            status: "active".to_string(),
            timeout_ms: 5000,
            created_at: now,
            circuit: EndpointCircuit {
                state: "closed".to_string(),
                consecutive_failures: 0,
                open_until: None,
            },
        };
        let ep_json = serde_json::to_value(&endpoint).expect("serialize endpoint");
        assert_eq!(
            ep_json["circuit"],
            json!({
                "state": "closed",
                "consecutive_failures": 0,
                "open_until": null,
            })
        );

        let counts = DeliveryCounts {
            pending: 1,
            delivering: 2,
            retrying: 3,
            succeeded: 4,
            dead: 5,
            blocked: 6,
        };
        let stats = StatsResponse {
            deliveries: counts,
            oldest_pending_age_secs: Some(12),
        };
        assert_eq!(
            serde_json::to_value(&stats).expect("serialize stats"),
            json!({
                "deliveries": {
                    "pending": 1,
                    "delivering": 2,
                    "retrying": 3,
                    "succeeded": 4,
                    "dead": 5,
                    "blocked": 6,
                },
                "oldest_pending_age_secs": 12,
            })
        );

        let event_item = EventListItemResponse {
            id: Uuid::nil(),
            event_type: "order.created".to_string(),
            data: json!({"id": 1}),
            created_at: now,
            delivery_counts: counts,
        };
        let event_json = serde_json::to_value(&event_item).expect("serialize event item");
        assert_eq!(event_json["delivery_counts"]["blocked"], json!(6));

        let attempt = AttemptResponse {
            id: Uuid::nil(),
            delivery_id: Uuid::nil(),
            attempt_no: 1,
            started_at: now,
            duration_ms: 4,
            http_status: None,
            error_class: "blocked".to_string(),
            error_detail: Some("link_local destination 169.254.169.254 is blocked".to_string()),
            response_snippet: None,
            next_retry_at: None,
        };
        let attempt_json = serde_json::to_value(&attempt).expect("serialize attempt");
        assert_eq!(attempt_json["error_class"], json!("blocked"));
        assert_eq!(
            attempt_json["error_detail"],
            json!("link_local destination 169.254.169.254 is blocked")
        );
    }
}
