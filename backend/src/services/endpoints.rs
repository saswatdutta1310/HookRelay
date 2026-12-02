use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use rand::Rng;
use sqlx::PgPool;
use url::Url;
use uuid::Uuid;

use crate::error::{AppError, ErrorDetail};
use crate::models::{
    CreateEndpointRequest, CreateEndpointResponse, Cursor, EndpointResponse, ListQuery,
    PageResponse, parse_page_limit,
};

pub const DEFAULT_TIMEOUT_MS: i32 = 10_000;
pub const MIN_TIMEOUT_MS: i32 = 1_000;
pub const MAX_TIMEOUT_MS: i32 = 30_000;
pub const MAX_URL_LEN: usize = 2_048;
pub const MAX_DESCRIPTION_LEN: usize = 500;
pub const MAX_EVENT_TYPE_LEN: usize = 100;

/// Validated input ready for persistence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedEndpoint {
    pub url: String,
    pub description: String,
    pub event_types: Vec<String>,
    pub timeout_ms: i32,
}

/// Validate `POST /v1/endpoints` input against all Milestone 1 spec rules.
pub fn validate_create_endpoint(
    req: &CreateEndpointRequest,
) -> Result<ValidatedEndpoint, AppError> {
    let mut details = Vec::new();

    let url = match req.url.as_deref() {
        Some(raw) => {
            if let Err(msg) = validate_endpoint_url(raw) {
                details.push(ErrorDetail {
                    field: "url".to_string(),
                    message: msg,
                });
            }
            raw.to_string()
        }
        None => {
            details.push(ErrorDetail {
                field: "url".to_string(),
                message: "url is required".to_string(),
            });
            String::new()
        }
    };

    let description = req.description.clone().unwrap_or_default();
    if let Err(msg) = validate_description(&description) {
        details.push(ErrorDetail {
            field: "description".to_string(),
            message: msg,
        });
    }

    let event_types = req.event_types.clone().unwrap_or_default();
    if let Err(msg) = validate_event_types(&event_types) {
        details.push(ErrorDetail {
            field: "event_types".to_string(),
            message: msg,
        });
    }

    let timeout_ms = req.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    if let Err(msg) = validate_timeout_ms(timeout_ms) {
        details.push(ErrorDetail {
            field: "timeout_ms".to_string(),
            message: msg,
        });
    }

    if !details.is_empty() {
        return Err(AppError::validation("Validation failed", details));
    }

    Ok(ValidatedEndpoint {
        url,
        description,
        event_types,
        timeout_ms,
    })
}

/// Validate endpoint URL: required, <=2048 chars, http/https, valid host, no embedded credentials.
pub fn validate_endpoint_url(raw: &str) -> Result<(), String> {
    if raw.trim().is_empty() {
        return Err("url is required".to_string());
    }
    if raw != raw.trim() {
        return Err("url must not have leading or trailing whitespace".to_string());
    }
    if raw.chars().count() > MAX_URL_LEN {
        return Err(format!("url must be at most {MAX_URL_LEN} characters"));
    }

    let parsed =
        Url::parse(raw).map_err(|_| "url must be a valid http or https URL".to_string())?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("url scheme must be http or https".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("url must include a host".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || has_raw_userinfo(raw) {
        return Err("url must not contain embedded credentials".to_string());
    }

    Ok(())
}

fn has_raw_userinfo(raw: &str) -> bool {
    if let Some((_, rest)) = raw.split_once("://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        return authority.contains('@');
    }
    false
}

/// Validate endpoint description length (<=500 chars).
pub fn validate_description(description: &str) -> Result<(), String> {
    if description.chars().count() > MAX_DESCRIPTION_LEN {
        return Err(format!(
            "description must be at most {MAX_DESCRIPTION_LEN} characters"
        ));
    }
    Ok(())
}

/// Validate event type filters: each item matches `^[a-zA-Z0-9._-]{1,100}$`.
pub fn validate_event_types(event_types: &[String]) -> Result<(), String> {
    for (idx, item) in event_types.iter().enumerate() {
        if !is_valid_event_type(item) {
            return Err(format!(
                "event_types[{idx}] must match ^[a-zA-Z0-9._-]{{1,{MAX_EVENT_TYPE_LEN}}}$"
            ));
        }
    }
    Ok(())
}

/// Check whether an event type matches `^[a-zA-Z0-9._-]{1,100}$`.
pub fn is_valid_event_type(value: &str) -> bool {
    let len = value.len();
    (1..=MAX_EVENT_TYPE_LEN).contains(&len)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Validate timeout_ms in `1000..=30000`.
pub fn validate_timeout_ms(timeout_ms: i32) -> Result<(), String> {
    if !(MIN_TIMEOUT_MS..=MAX_TIMEOUT_MS).contains(&timeout_ms) {
        return Err(format!(
            "timeout_ms must be between {MIN_TIMEOUT_MS} and {MAX_TIMEOUT_MS}"
        ));
    }
    Ok(())
}

/// Generate a signing secret formatted as `whsec_` + base64 of 32 random bytes.
pub fn generate_endpoint_secret() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    format!("whsec_{}", STANDARD.encode(bytes))
}

/// Create an endpoint and its one-time signing secret in a single database transaction.
pub async fn create_endpoint(
    pool: &PgPool,
    req: CreateEndpointRequest,
) -> Result<CreateEndpointResponse, AppError> {
    let validated = validate_create_endpoint(&req)?;
    let endpoint_id = Uuid::new_v4();
    let secret_id = Uuid::new_v4();
    let secret = generate_endpoint_secret();

    let mut tx = pool.begin().await?;

    let endpoint = sqlx::query_as::<_, EndpointResponse>(
        "INSERT INTO endpoints (id, url, description, event_types, status, timeout_ms) \
         VALUES ($1, $2, $3, $4, 'active', $5) \
         RETURNING id, url, description, event_types, status, timeout_ms, created_at",
    )
    .bind(endpoint_id)
    .bind(&validated.url)
    .bind(&validated.description)
    .bind(&validated.event_types)
    .bind(validated.timeout_ms)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO endpoint_secrets (id, endpoint_id, secret) \
         VALUES ($1, $2, $3)",
    )
    .bind(secret_id)
    .bind(endpoint.id)
    .bind(&secret)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    tracing::info!(endpoint_id = %endpoint.id, "created webhook endpoint");

    Ok(CreateEndpointResponse {
        id: endpoint.id,
        url: endpoint.url,
        description: endpoint.description,
        event_types: endpoint.event_types,
        status: endpoint.status,
        timeout_ms: endpoint.timeout_ms,
        created_at: endpoint.created_at,
        secret,
    })
}

/// List endpoints newest-first with opaque cursor pagination.
pub async fn list_endpoints(
    pool: &PgPool,
    query: ListQuery,
) -> Result<PageResponse<EndpointResponse>, AppError> {
    let limit = parse_page_limit(query.limit)?;
    let cursor = query.cursor.as_deref().map(Cursor::decode).transpose()?;
    let fetch_limit = limit + 1;

    let mut rows = match cursor {
        None => {
            sqlx::query_as::<_, EndpointResponse>(
                "SELECT id, url, description, event_types, status, timeout_ms, created_at \
                 FROM endpoints \
                 ORDER BY created_at DESC, id DESC \
                 LIMIT $1",
            )
            .bind(fetch_limit)
            .fetch_all(pool)
            .await?
        }
        Some(c) => {
            sqlx::query_as::<_, EndpointResponse>(
                "SELECT id, url, description, event_types, status, timeout_ms, created_at \
                 FROM endpoints \
                 WHERE (created_at, id) < ($1, $2) \
                 ORDER BY created_at DESC, id DESC \
                 LIMIT $3",
            )
            .bind(c.created_at)
            .bind(c.id)
            .bind(fetch_limit)
            .fetch_all(pool)
            .await?
        }
    };

    let has_more = rows.len() > limit as usize;
    if has_more {
        rows.truncate(limit as usize);
    }

    let next_cursor = if has_more {
        rows.last().map(|last| {
            Cursor {
                created_at: last.created_at,
                id: last.id,
            }
            .encode()
        })
    } else {
        None
    };

    Ok(PageResponse {
        data: rows,
        next_cursor,
    })
}

/// Fetch a single endpoint by ID (without secret).
pub async fn get_endpoint(pool: &PgPool, endpoint_id: Uuid) -> Result<EndpointResponse, AppError> {
    let endpoint = sqlx::query_as::<_, EndpointResponse>(
        "SELECT id, url, description, event_types, status, timeout_ms, created_at \
         FROM endpoints \
         WHERE id = $1",
    )
    .bind(endpoint_id)
    .fetch_optional(pool)
    .await?;

    endpoint.ok_or_else(|| AppError::not_found("Endpoint not found"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    #[test]
    fn url_validation_accepts_http_and_https() {
        assert!(validate_endpoint_url("https://example.com/hook").is_ok());
        assert!(validate_endpoint_url("http://localhost:9000/webhooks?v=1").is_ok());
    }

    #[test]
    fn url_validation_rejects_bad_inputs_and_credentials() {
        assert!(validate_endpoint_url("").is_err());
        assert!(validate_endpoint_url("   ").is_err());
        assert!(validate_endpoint_url(" https://example.com/hook").is_err());
        assert!(validate_endpoint_url("ftp://example.com/hook").is_err());
        assert!(validate_endpoint_url("not-a-url").is_err());
        assert!(validate_endpoint_url("https://user:pass@example.com/hook").is_err());
        assert!(validate_endpoint_url("https://user@example.com/hook").is_err());
        assert!(validate_endpoint_url("https://@example.com/hook").is_err());

        let too_long = format!("https://example.com/{}", "a".repeat(2048));
        assert!(validate_endpoint_url(&too_long).is_err());
    }

    #[test]
    fn description_validation_enforces_max_500_chars() {
        assert!(validate_description("").is_ok());
        assert!(validate_description(&"x".repeat(500)).is_ok());
        assert!(validate_description(&"x".repeat(501)).is_err());
    }

    #[test]
    fn event_types_validation_enforces_regex_and_length() {
        assert!(validate_event_types(&[]).is_ok());
        assert!(validate_event_types(&["order.created".to_string(), "a_B-1".to_string()]).is_ok());
        assert!(validate_event_types(&["".to_string()]).is_err());
        assert!(validate_event_types(&["order created".to_string()]).is_err());
        assert!(validate_event_types(&["order.*".to_string()]).is_err());
        assert!(validate_event_types(&["a".repeat(101)]).is_err());
    }

    #[test]
    fn timeout_validation_enforces_range() {
        assert!(validate_timeout_ms(1_000).is_ok());
        assert!(validate_timeout_ms(10_000).is_ok());
        assert!(validate_timeout_ms(30_000).is_ok());
        assert!(validate_timeout_ms(999).is_err());
        assert!(validate_timeout_ms(30_001).is_err());
    }

    #[test]
    fn create_endpoint_validation_collects_multiple_errors() {
        let req = CreateEndpointRequest {
            url: Some("ftp://bad:creds@example.com".to_string()),
            description: Some("a".repeat(501)),
            event_types: Some(vec!["bad event".to_string()]),
            timeout_ms: Some(500),
        };
        let err = validate_create_endpoint(&req).expect_err("should fail");
        match err {
            AppError::Validation { details, .. } => {
                let fields: Vec<&str> = details.iter().map(|d| d.field.as_str()).collect();
                assert_eq!(
                    fields,
                    vec!["url", "description", "event_types", "timeout_ms"]
                );
            }
            other => panic!("unexpected error variant: {other:?}"),
        }
    }

    #[test]
    fn secret_generation_has_whsec_prefix_and_32_random_bytes() {
        let s1 = generate_endpoint_secret();
        let s2 = generate_endpoint_secret();
        assert_ne!(s1, s2);
        let raw = s1.strip_prefix("whsec_").expect("whsec_ prefix");
        let decoded = STANDARD.decode(raw).expect("valid base64");
        assert_eq!(decoded.len(), 32);
    }

    #[test]
    fn cursor_roundtrip_and_limit_validation() {
        let cursor = Cursor {
            created_at: Utc::now(),
            id: Uuid::new_v4(),
        };
        let encoded = cursor.encode();
        let decoded = Cursor::decode(&encoded).expect("decode cursor");
        assert_eq!(decoded.id, cursor.id);
        assert_eq!(
            decoded.created_at.timestamp_micros(),
            cursor.created_at.timestamp_micros()
        );
        assert!(Cursor::decode("not-valid-cursor").is_err());
        assert_eq!(parse_page_limit(None).unwrap(), 50);
        assert_eq!(parse_page_limit(Some(200)).unwrap(), 200);
        assert!(parse_page_limit(Some(0)).is_err());
        assert!(parse_page_limit(Some(201)).is_err());
    }
}
