use axum::Json;
use axum::body::to_bytes;
use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{FromRequest, FromRequestParts, Query, Request};
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use serde::de::DeserializeOwned;
use uuid::Uuid;

/// Field-level validation error detail.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ErrorDetail {
    pub field: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    code: &'static str,
    message: String,
    details: Vec<ErrorDetail>,
}

#[derive(Debug, Serialize)]
struct ErrorEnvelope {
    error: ErrorBody,
}

/// Unified API error type mapped to the HookRelay error JSON envelope.
#[derive(Debug)]
pub enum AppError {
    Validation {
        message: String,
        details: Vec<ErrorDetail>,
    },
    BadRequest(String),
    NotFound(String),
    Conflict {
        code: &'static str,
        message: String,
    },
    ServiceUnavailable(String),
    Internal(String),
}

impl AppError {
    pub fn validation(message: impl Into<String>, details: Vec<ErrorDetail>) -> Self {
        Self::Validation {
            message: message.into(),
            details,
        }
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::BadRequest(message.into())
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound(message.into())
    }

    pub fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::Conflict {
            code,
            message: message.into(),
        }
    }

    pub fn service_unavailable(message: impl Into<String>) -> Self {
        Self::ServiceUnavailable(message.into())
    }

    pub fn internal(log_context: impl Into<String>) -> Self {
        Self::Internal(log_context.into())
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, code, message, details) = match self {
            Self::Validation { message, details } => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "validation_error",
                message,
                details,
            ),
            Self::BadRequest(message) => (StatusCode::BAD_REQUEST, "bad_request", message, vec![]),
            Self::NotFound(message) => (StatusCode::NOT_FOUND, "not_found", message, vec![]),
            Self::Conflict { code, message } => (StatusCode::CONFLICT, code, message, vec![]),
            Self::ServiceUnavailable(message) => (
                StatusCode::SERVICE_UNAVAILABLE,
                "service_unavailable",
                message,
                vec![],
            ),
            Self::Internal(log_context) => {
                // Never expose internal/SQL error details to API callers.
                tracing::error!(error = %log_context, "internal server error");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "An internal error occurred".to_string(),
                    vec![],
                )
            }
        };

        (
            status,
            Json(ErrorEnvelope {
                error: ErrorBody {
                    code,
                    message,
                    details,
                },
            }),
        )
            .into_response()
    }
}

impl From<sqlx::Error> for AppError {
    fn from(err: sqlx::Error) -> Self {
        match err {
            sqlx::Error::RowNotFound => Self::NotFound("Resource not found".to_string()),
            other => Self::Internal(format!("database error: {other}")),
        }
    }
}

/// JSON extractor that converts Axum rejections into the HookRelay JSON error envelope.
pub struct ApiJson<T>(pub T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = AppError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let Json(value) = match Json::<serde_json::Value>::from_request(req, state).await {
            Ok(extracted) => extracted,
            Err(JsonRejection::JsonDataError(err)) => {
                return Err(AppError::validation(
                    "Invalid request payload",
                    vec![ErrorDetail {
                        field: "body".to_string(),
                        message: err.body_text(),
                    }],
                ));
            }
            Err(JsonRejection::JsonSyntaxError(_)) => {
                return Err(AppError::bad_request("Malformed JSON body"));
            }
            Err(JsonRejection::MissingJsonContentType(_)) => {
                return Err(AppError::bad_request(
                    "Content-Type must be application/json",
                ));
            }
            Err(JsonRejection::BytesRejection(err)) => {
                let text = err.body_text();
                if text.to_ascii_lowercase().contains("length limit") {
                    return Err(AppError::bad_request(
                        "Request body exceeds maximum allowed size",
                    ));
                }
                return Err(AppError::bad_request("Failed to read request body"));
            }
            Err(_) => return Err(AppError::bad_request("Invalid JSON request")),
        };

        if !value.is_object() {
            return Err(AppError::validation(
                "Invalid request payload",
                vec![ErrorDetail {
                    field: "body".to_string(),
                    message: "Request body must be a JSON object".to_string(),
                }],
            ));
        }

        serde_json::from_value::<T>(value).map(Self).map_err(|err| {
            AppError::validation(
                "Invalid request payload",
                vec![ErrorDetail {
                    field: "body".to_string(),
                    message: err.to_string(),
                }],
            )
        })
    }
}

/// JSON extractor that treats an empty request body as `{}` while enforcing `ApiJson` rules otherwise.
pub struct OptionalApiJson<T>(pub T);

impl<S, T> FromRequest<S> for OptionalApiJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Default,
{
    type Rejection = AppError;

    async fn from_request(req: Request, _state: &S) -> Result<Self, Self::Rejection> {
        let (parts, body) = req.into_parts();
        let bytes = to_bytes(body, 2 * 1024 * 1024).await.map_err(|err| {
            let text = err.to_string();
            if text.to_ascii_lowercase().contains("length limit") {
                AppError::bad_request("Request body exceeds maximum allowed size")
            } else {
                AppError::bad_request("Failed to read request body")
            }
        })?;

        if bytes.iter().all(u8::is_ascii_whitespace) {
            return Ok(Self(T::default()));
        }

        let has_json_ct = parts
            .headers
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| {
                let mime = ct.split(';').next().unwrap_or("").trim();
                mime.eq_ignore_ascii_case("application/json")
                    || mime.to_ascii_lowercase().ends_with("+json")
            });
        if !has_json_ct {
            return Err(AppError::bad_request(
                "Content-Type must be application/json",
            ));
        }

        let value: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|_| AppError::bad_request("Malformed JSON body"))?;
        if !value.is_object() {
            return Err(AppError::validation(
                "Invalid request payload",
                vec![ErrorDetail {
                    field: "body".to_string(),
                    message: "Request body must be a JSON object".to_string(),
                }],
            ));
        }

        serde_json::from_value::<T>(value).map(Self).map_err(|err| {
            AppError::validation(
                "Invalid request payload",
                vec![ErrorDetail {
                    field: "body".to_string(),
                    message: err.to_string(),
                }],
            )
        })
    }
}

/// Query extractor that converts Axum rejections into the HookRelay JSON error envelope.
pub struct ApiQuery<T>(pub T);

impl<S, T> FromRequestParts<S> for ApiQuery<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Send,
{
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match Query::<T>::from_request_parts(parts, state).await {
            Ok(Query(value)) => Ok(Self(value)),
            Err(QueryRejection::FailedToDeserializeQueryString(err)) => Err(AppError::bad_request(
                format!("Invalid query parameters: {}", err.body_text()),
            )),
            Err(_) => Err(AppError::bad_request("Invalid query parameters")),
        }
    }
}

/// Parse a path UUID or return a `400 bad_request` JSON error.
pub fn parse_uuid(raw: &str, label: &str) -> Result<Uuid, AppError> {
    Uuid::parse_str(raw).map_err(|_| AppError::bad_request(format!("Invalid {label} ID")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn internal_error_never_leaks_sql_details() {
        let resp = AppError::internal("SELECT * FROM endpoint_secrets WHERE secret = 'leak'")
            .into_response();
        assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);

        let body = to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("read body");
        let json: serde_json::Value = serde_json::from_slice(&body).expect("json");
        assert_eq!(
            json,
            serde_json::json!({
                "error": {
                    "code": "internal",
                    "message": "An internal error occurred",
                    "details": []
                }
            })
        );
        let text = String::from_utf8(body.to_vec()).expect("utf8");
        assert!(!text.contains("SELECT"));
        assert!(!text.contains("endpoint_secrets"));
    }

    #[tokio::test]
    async fn validation_error_matches_envelope_shape() {
        let resp = AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: "url".to_string(),
                message: "url is required".to_string(),
            }],
        )
        .into_response();
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);

        let body = to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("read body");
        let json: serde_json::Value = serde_json::from_slice(&body).expect("json");
        assert_eq!(
            json,
            serde_json::json!({
                "error": {
                    "code": "validation_error",
                    "message": "Validation failed",
                    "details": [
                        { "field": "url", "message": "url is required" }
                    ]
                }
            })
        );
    }

    #[tokio::test]
    async fn api_json_classifies_top_level_array_vs_malformed_json() {
        use crate::models::CreateEventRequest;
        let req = Request::builder()
            .method("POST")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(r#"["not","an","object"]"#))
            .unwrap();
        let Err(err) = ApiJson::<CreateEventRequest>::from_request(req, &()).await else {
            panic!("array should be rejected");
        };
        let resp = err.into_response();
        let status = resp.status();
        let body = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "body: {text}");
    }
}
