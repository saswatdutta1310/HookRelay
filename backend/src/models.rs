use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

use crate::error::{AppError, ErrorDetail};

pub const DEFAULT_PAGE_LIMIT: i64 = 50;
pub const MAX_PAGE_LIMIT: i64 = 200;

/// Response payload for `GET /healthz`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct HealthResponse {
    pub status: &'static str,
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

/// Database projection for `endpoints` without secrets.
#[derive(Debug, Clone, Serialize, FromRow, PartialEq, Eq)]
pub struct EndpointResponse {
    pub id: Uuid,
    pub url: String,
    pub description: String,
    pub event_types: Vec<String>,
    pub status: String,
    pub timeout_ms: i32,
    pub created_at: DateTime<Utc>,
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
    pub secret: String,
}
