use std::collections::{BTreeMap, HashMap};

use axum::http::HeaderMap;
use chrono::{DateTime, Utc};
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::config::DEFAULT_MAX_ATTEMPTS;
use crate::error::{AppError, ErrorDetail};
use crate::models::{
    AttemptResponse, BulkReplayRequest, BulkReplayResponse, CreateEventRequest,
    CreateEventResponse, Cursor, DataResponse, DeliveryCounts, DeliveryListQuery, DeliveryResponse,
    EventListItemResponse, EventResponse, ListQuery, PageResponse, StatsResponse, build_page,
    parse_page_limit,
};
use crate::services::endpoints::is_valid_event_type;

pub const MAX_EVENT_DATA_BYTES: usize = 256 * 1024;
pub const MAX_BULK_REPLAY_LIMIT: i64 = 1000;

macro_rules! delivery_sql {
    ($suffix:literal) => {
        concat!(
            "SELECT \
                d.id, \
                d.event_id, \
                d.endpoint_id, \
                ep.url AS endpoint_url, \
                d.state, \
                d.attempt_count, \
                d.max_attempts, \
                d.next_attempt_at, \
                last_attempt.http_status AS last_http_status, \
                d.last_error_class, \
                last_attempt.duration_ms AS last_duration_ms, \
                d.created_at, \
                d.updated_at \
            FROM deliveries d \
            INNER JOIN endpoints ep ON ep.id = d.endpoint_id AND ep.tenant_id = d.tenant_id \
            LEFT JOIN LATERAL ( \
                SELECT da.http_status, da.duration_ms \
                FROM delivery_attempts da \
                WHERE da.delivery_id = d.id \
                ORDER BY da.attempt_no DESC \
                LIMIT 1 \
            ) last_attempt ON TRUE ",
            $suffix
        )
    };
}

/// Validated input ready for event creation and async delivery queueing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedEvent {
    pub event_type: String,
    pub data: Value,
}

/// Result of `POST /v1/events`, distinguishing initial acceptance from idempotent replay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateEventOutcome {
    pub response: CreateEventResponse,
    pub replayed: bool,
}

/// Validated filter and pagination parameters for `GET /v1/deliveries`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedDeliveryQuery {
    pub event_id: Option<Uuid>,
    pub endpoint_id: Option<Uuid>,
    pub state: Option<String>,
    pub limit: i64,
    pub cursor: Option<Cursor>,
}

#[derive(Debug, FromRow)]
struct MatchedEndpoint {
    id: Uuid,
    url: String,
}

#[derive(Debug, FromRow)]
struct InsertedDelivery {
    id: Uuid,
    endpoint_id: Uuid,
    next_attempt_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

#[derive(Debug, FromRow)]
struct ExistingEventRow {
    id: Uuid,
    event_type: String,
    data: Value,
    created_at: DateTime<Utc>,
    request_hash: Option<String>,
}

#[derive(Debug, FromRow)]
struct EventListRow {
    id: Uuid,
    event_type: String,
    data: Value,
    created_at: DateTime<Utc>,
    pending: i64,
    delivering: i64,
    retrying: i64,
    succeeded: i64,
    dead: i64,
    blocked: i64,
}

#[derive(Debug, FromRow)]
struct StatsRow {
    pending: i64,
    delivering: i64,
    retrying: i64,
    succeeded: i64,
    dead: i64,
    blocked: i64,
    oldest_pending_age_secs: Option<i64>,
}

/// Extract and validate the optional `Idempotency-Key` header (1-255 printable ASCII chars).
pub fn parse_idempotency_key(headers: &HeaderMap) -> Result<Option<String>, AppError> {
    let mut values = headers.get_all("idempotency-key").iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: "idempotency_key".to_string(),
                message: "Multiple Idempotency-Key headers are not allowed".to_string(),
            }],
        ));
    }

    let raw = first.to_str().map_err(|_| {
        AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: "idempotency_key".to_string(),
                message: "Idempotency-Key must be printable ASCII (1-255 chars)".to_string(),
            }],
        )
    })?;

    if !is_valid_idempotency_key(raw) {
        return Err(AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: "idempotency_key".to_string(),
                message: "Idempotency-Key must be 1-255 printable ASCII characters".to_string(),
            }],
        ));
    }

    Ok(Some(raw.to_string()))
}

pub fn is_valid_idempotency_key(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 255 || raw.trim().is_empty() {
        return false;
    }
    raw.bytes().all(|b| (0x20..=0x7E).contains(&b))
}

/// Canonicalize JSON (recursively sorting object keys) and return lowercase hex SHA-256.
pub fn canonical_request_hash(value: &Value) -> String {
    let canonical = canonicalize_json(value);
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    let digest = Sha256::digest(&bytes);
    hex::encode(digest)
}

fn canonicalize_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let sorted: BTreeMap<String, Value> = map
                .iter()
                .map(|(k, v)| (k.clone(), canonicalize_json(v)))
                .collect();
            let mut out = serde_json::Map::with_capacity(sorted.len());
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_json).collect()),
        other => other.clone(),
    }
}

/// Validate `POST /v1/events` payload against spec rules.
pub fn validate_create_event(req: &CreateEventRequest) -> Result<ValidatedEvent, AppError> {
    let mut details = Vec::new();

    let event_type = match req.event_type.as_deref() {
        Some(raw) if is_valid_event_type(raw) => raw.to_string(),
        Some(_) => {
            details.push(ErrorDetail {
                field: "type".to_string(),
                message: "type must match ^[a-zA-Z0-9._-]{1,100}$".to_string(),
            });
            String::new()
        }
        None => {
            details.push(ErrorDetail {
                field: "type".to_string(),
                message: "type is required".to_string(),
            });
            String::new()
        }
    };

    let data = match req.data.as_ref() {
        Some(val) if !val.is_object() => {
            details.push(ErrorDetail {
                field: "data".to_string(),
                message: "data must be a JSON object".to_string(),
            });
            Value::Null
        }
        Some(val) => {
            let encoded_len = serde_json::to_vec(val).map_or(usize::MAX, |bytes| bytes.len());
            if encoded_len > MAX_EVENT_DATA_BYTES {
                details.push(ErrorDetail {
                    field: "data".to_string(),
                    message: format!("data must be at most {MAX_EVENT_DATA_BYTES} bytes (256 KB)"),
                });
                Value::Null
            } else {
                val.clone()
            }
        }
        None => {
            details.push(ErrorDetail {
                field: "data".to_string(),
                message: "data is required".to_string(),
            });
            Value::Null
        }
    };

    if !details.is_empty() {
        return Err(AppError::validation("Validation failed", details));
    }

    Ok(ValidatedEvent { event_type, data })
}

fn non_empty_opt(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

/// Validate `GET /v1/deliveries` filters and pagination parameters.
pub fn validate_delivery_query(
    query: &DeliveryListQuery,
) -> Result<ValidatedDeliveryQuery, AppError> {
    let mut details = Vec::new();

    let event_id = parse_optional_uuid(
        non_empty_opt(query.event_id.as_deref()),
        "event_id",
        &mut details,
    );
    let endpoint_id = parse_optional_uuid(
        non_empty_opt(query.endpoint_id.as_deref()),
        "endpoint_id",
        &mut details,
    );

    let state = match non_empty_opt(query.state.as_deref()) {
        None => None,
        Some(s @ ("pending" | "delivering" | "retrying" | "succeeded" | "dead" | "blocked")) => {
            Some(s.to_string())
        }
        Some(_) => {
            details.push(ErrorDetail {
                field: "state".to_string(),
                message: "state must be pending, delivering, retrying, succeeded, dead, or blocked"
                    .to_string(),
            });
            None
        }
    };

    let limit = match parse_page_limit(query.limit) {
        Ok(v) => v,
        Err(AppError::Validation {
            details: mut limit_details,
            ..
        }) => {
            details.append(&mut limit_details);
            0
        }
        Err(other) => return Err(other),
    };

    let cursor = match non_empty_opt(query.cursor.as_deref())
        .map(Cursor::decode)
        .transpose()
    {
        Ok(c) => c,
        Err(AppError::Validation {
            details: mut cursor_details,
            ..
        }) => {
            details.append(&mut cursor_details);
            None
        }
        Err(other) => return Err(other),
    };

    if !details.is_empty() {
        return Err(AppError::validation("Validation failed", details));
    }

    Ok(ValidatedDeliveryQuery {
        event_id,
        endpoint_id,
        state,
        limit,
        cursor,
    })
}

fn parse_optional_uuid(
    raw: Option<&str>,
    field: &str,
    details: &mut Vec<ErrorDetail>,
) -> Option<Uuid> {
    match raw {
        None => None,
        Some(value) => match Uuid::parse_str(value) {
            Ok(id) => Some(id),
            Err(_) => {
                details.push(ErrorDetail {
                    field: field.to_string(),
                    message: format!("{field} must be a valid UUID"),
                });
                None
            }
        },
    }
}

/// Create an event and queue pending deliveries in one transaction, with optional `Idempotency-Key`.
pub async fn create_event(
    pool: &PgPool,
    tenant_id: Uuid,
    raw_body: Value,
    idempotency_key: Option<String>,
) -> Result<CreateEventOutcome, AppError> {
    let request_hash = canonical_request_hash(&raw_body);
    let req: CreateEventRequest = serde_json::from_value(raw_body).map_err(|err| {
        AppError::validation(
            "Invalid request payload",
            vec![ErrorDetail {
                field: "body".to_string(),
                message: err.to_string(),
            }],
        )
    })?;
    let validated = validate_create_event(&req)?;

    let event_id = Uuid::new_v4();
    let mut tx = pool.begin().await?;

    let inserted_event = if let Some(key) = idempotency_key.as_deref() {
        sqlx::query_as::<_, EventResponse>(
            "INSERT INTO events (id, tenant_id, type, payload, idempotency_key, request_hash) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             ON CONFLICT (tenant_id, idempotency_key) \
             WHERE idempotency_key IS NOT NULL \
             DO NOTHING \
             RETURNING id, type AS event_type, payload AS data, created_at",
        )
        .bind(event_id)
        .bind(tenant_id)
        .bind(&validated.event_type)
        .bind(&validated.data)
        .bind(key)
        .bind(&request_hash)
        .fetch_optional(&mut *tx)
        .await?
    } else {
        Some(
            sqlx::query_as::<_, EventResponse>(
                "INSERT INTO events (id, tenant_id, type, payload) \
                 VALUES ($1, $2, $3, $4) \
                 RETURNING id, type AS event_type, payload AS data, created_at",
            )
            .bind(event_id)
            .bind(tenant_id)
            .bind(&validated.event_type)
            .bind(&validated.data)
            .fetch_one(&mut *tx)
            .await?,
        )
    };

    let Some(event) = inserted_event else {
        tx.rollback().await?;
        let key = idempotency_key.as_deref().unwrap_or_default();
        let existing = lookup_idempotent_event(pool, tenant_id, key, &request_hash)
            .await?
            .ok_or_else(|| {
                AppError::internal("idempotency conflict detected without existing event")
            })?;
        tracing::debug!(
            tenant_id = %tenant_id,
            event_id = %existing.event.id,
            event_type = %existing.event.event_type,
            delivery_count = existing.deliveries.len(),
            "replayed idempotent event"
        );
        return Ok(CreateEventOutcome {
            response: existing,
            replayed: true,
        });
    };

    let matched = sqlx::query_as::<_, MatchedEndpoint>(
        "SELECT id, url \
         FROM endpoints \
         WHERE tenant_id = $2 \
           AND (status IN ('active', 'degraded') OR (status = 'paused' AND circuit_state = 'open')) \
           AND (cardinality(event_types) = 0 OR $1 = ANY(event_types)) \
         ORDER BY created_at DESC, id DESC",
    )
    .bind(&event.event_type)
    .bind(tenant_id)
    .fetch_all(&mut *tx)
    .await?;

    let deliveries = if matched.is_empty() {
        Vec::new()
    } else {
        let delivery_ids: Vec<Uuid> = matched.iter().map(|_| Uuid::new_v4()).collect();
        let endpoint_ids: Vec<Uuid> = matched.iter().map(|ep| ep.id).collect();

        let inserted = sqlx::query_as::<_, InsertedDelivery>(
            "INSERT INTO deliveries (id, tenant_id, event_id, endpoint_id, state, attempt_count, max_attempts, next_attempt_at, last_error_class) \
             SELECT t.id, $2, $3, t.endpoint_id, 'pending', 0, $5, now(), NULL \
             FROM UNNEST($1::uuid[], $4::uuid[]) AS t(id, endpoint_id) \
             RETURNING id, endpoint_id, next_attempt_at, created_at, updated_at",
        )
        .bind(&delivery_ids)
        .bind(tenant_id)
        .bind(event.id)
        .bind(&endpoint_ids)
        .bind(DEFAULT_MAX_ATTEMPTS)
        .fetch_all(&mut *tx)
        .await?;

        let mut url_by_endpoint: HashMap<Uuid, String> =
            matched.into_iter().map(|ep| (ep.id, ep.url)).collect();

        inserted
            .into_iter()
            .map(|ins| {
                let endpoint_url = url_by_endpoint.remove(&ins.endpoint_id).unwrap_or_default();
                DeliveryResponse {
                    id: ins.id,
                    event_id: event.id,
                    endpoint_id: ins.endpoint_id,
                    endpoint_url,
                    state: "pending".to_string(),
                    attempt_count: 0,
                    max_attempts: DEFAULT_MAX_ATTEMPTS,
                    next_attempt_at: ins.next_attempt_at,
                    last_http_status: None,
                    last_error_class: None,
                    last_duration_ms: None,
                    created_at: ins.created_at,
                    updated_at: ins.updated_at,
                }
            })
            .collect()
    };

    tx.commit().await?;

    tracing::info!(
        event_id = %event.id,
        event_type = %event.event_type,
        delivery_count = deliveries.len(),
        "queued async event deliveries"
    );

    Ok(CreateEventOutcome {
        response: CreateEventResponse { event, deliveries },
        replayed: false,
    })
}

async fn lookup_idempotent_event(
    pool: &PgPool,
    tenant_id: Uuid,
    key: &str,
    request_hash: &str,
) -> Result<Option<CreateEventResponse>, AppError> {
    let existing = sqlx::query_as::<_, ExistingEventRow>(
        "SELECT id, type AS event_type, payload AS data, created_at, request_hash \
         FROM events \
         WHERE tenant_id = $1 \
           AND idempotency_key = $2",
    )
    .bind(tenant_id)
    .bind(key)
    .fetch_optional(pool)
    .await?;

    let Some(row) = existing else {
        return Ok(None);
    };

    if row.request_hash.as_deref() != Some(request_hash) {
        tracing::warn!(
            tenant_id = %tenant_id,
            event_id = %row.id,
            "idempotency key reused with different request payload"
        );
        return Err(AppError::conflict(
            "idempotency_conflict",
            "Idempotency-Key has already been used with a different request payload",
        ));
    }

    let deliveries = sqlx::query_as::<_, DeliveryResponse>(delivery_sql!(
        "WHERE d.event_id = $1 AND d.tenant_id = $2 ORDER BY ep.created_at DESC, ep.id DESC"
    ))
    .bind(row.id)
    .bind(tenant_id)
    .fetch_all(pool)
    .await?;

    Ok(Some(CreateEventResponse {
        event: EventResponse {
            id: row.id,
            event_type: row.event_type,
            data: row.data,
            created_at: row.created_at,
        },
        deliveries,
    }))
}

/// List events newest-first with aggregated delivery counts and opaque cursor pagination.
pub async fn list_events(
    pool: &PgPool,
    tenant_id: Uuid,
    query: ListQuery,
) -> Result<PageResponse<EventListItemResponse>, AppError> {
    let limit = parse_page_limit(query.limit)?;
    let cursor = query.cursor.as_deref().map(Cursor::decode).transpose()?;
    let fetch_limit = limit + 1;

    let rows = match cursor {
        None => {
            sqlx::query_as::<_, EventListRow>(
                "WITH page AS ( \
                     SELECT id, type, payload, created_at \
                     FROM events \
                     WHERE tenant_id = $1 \
                     ORDER BY created_at DESC, id DESC \
                     LIMIT $2 \
                 ) \
                 SELECT \
                     p.id, \
                     p.type AS event_type, \
                     p.payload AS data, \
                     p.created_at, \
                     COUNT(d.id) FILTER (WHERE d.state = 'pending') AS pending, \
                     COUNT(d.id) FILTER (WHERE d.state = 'delivering') AS delivering, \
                     COUNT(d.id) FILTER (WHERE d.state = 'retrying') AS retrying, \
                     COUNT(d.id) FILTER (WHERE d.state = 'succeeded') AS succeeded, \
                     COUNT(d.id) FILTER (WHERE d.state = 'dead') AS dead, \
                     COUNT(d.id) FILTER (WHERE d.state = 'blocked') AS blocked \
                 FROM page p \
                 LEFT JOIN deliveries d ON d.event_id = p.id AND d.tenant_id = $1 \
                 GROUP BY p.id, p.type, p.payload, p.created_at \
                 ORDER BY p.created_at DESC, p.id DESC",
            )
            .bind(tenant_id)
            .bind(fetch_limit)
            .fetch_all(pool)
            .await?
        }
        Some(c) => {
            sqlx::query_as::<_, EventListRow>(
                "WITH page AS ( \
                     SELECT id, type, payload, created_at \
                     FROM events \
                     WHERE tenant_id = $1 \
                       AND (created_at, id) < ($2, $3) \
                     ORDER BY created_at DESC, id DESC \
                     LIMIT $4 \
                 ) \
                 SELECT \
                     p.id, \
                     p.type AS event_type, \
                     p.payload AS data, \
                     p.created_at, \
                     COUNT(d.id) FILTER (WHERE d.state = 'pending') AS pending, \
                     COUNT(d.id) FILTER (WHERE d.state = 'delivering') AS delivering, \
                     COUNT(d.id) FILTER (WHERE d.state = 'retrying') AS retrying, \
                     COUNT(d.id) FILTER (WHERE d.state = 'succeeded') AS succeeded, \
                     COUNT(d.id) FILTER (WHERE d.state = 'dead') AS dead, \
                     COUNT(d.id) FILTER (WHERE d.state = 'blocked') AS blocked \
                 FROM page p \
                 LEFT JOIN deliveries d ON d.event_id = p.id AND d.tenant_id = $1 \
                 GROUP BY p.id, p.type, p.payload, p.created_at \
                 ORDER BY p.created_at DESC, p.id DESC",
            )
            .bind(tenant_id)
            .bind(c.created_at)
            .bind(c.id)
            .bind(fetch_limit)
            .fetch_all(pool)
            .await?
        }
    };

    let items: Vec<EventListItemResponse> = rows
        .into_iter()
        .map(|row| EventListItemResponse {
            id: row.id,
            event_type: row.event_type,
            data: row.data,
            created_at: row.created_at,
            delivery_counts: DeliveryCounts {
                pending: row.pending,
                delivering: row.delivering,
                retrying: row.retrying,
                succeeded: row.succeeded,
                dead: row.dead,
                blocked: row.blocked,
            },
        })
        .collect();

    Ok(build_page(items, limit, |last| Cursor {
        created_at: last.created_at,
        id: last.id,
    }))
}

/// Fetch a single event by ID within a tenant.
pub async fn get_event(
    pool: &PgPool,
    tenant_id: Uuid,
    event_id: Uuid,
) -> Result<EventResponse, AppError> {
    let event = sqlx::query_as::<_, EventResponse>(
        "SELECT id, type AS event_type, payload AS data, created_at \
         FROM events \
         WHERE id = $1 AND tenant_id = $2",
    )
    .bind(event_id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await?;

    event.ok_or_else(|| AppError::not_found("Event not found"))
}

/// List deliveries newest-first with optional filters (`event_id`, `endpoint_id`, `state`) and cursor pagination.
pub async fn list_deliveries(
    pool: &PgPool,
    tenant_id: Uuid,
    query: DeliveryListQuery,
) -> Result<PageResponse<DeliveryResponse>, AppError> {
    let validated = validate_delivery_query(&query)?;
    let fetch_limit = validated.limit + 1;
    let cursor_created_at = validated.cursor.map(|c| c.created_at);
    let cursor_id = validated.cursor.map(|c| c.id);

    let rows = sqlx::query_as::<_, DeliveryResponse>(delivery_sql!(
        "WHERE d.tenant_id = $1 \
           AND ($2::uuid IS NULL OR d.event_id = $2) \
           AND ($3::uuid IS NULL OR d.endpoint_id = $3) \
           AND ($4::text IS NULL OR d.state = $4) \
           AND ($5::timestamptz IS NULL OR (d.created_at, d.id) < ($5, $6)) \
         ORDER BY d.created_at DESC, d.id DESC \
         LIMIT $7"
    ))
    .bind(tenant_id)
    .bind(validated.event_id)
    .bind(validated.endpoint_id)
    .bind(validated.state.as_deref())
    .bind(cursor_created_at)
    .bind(cursor_id)
    .bind(fetch_limit)
    .fetch_all(pool)
    .await?;

    Ok(build_page(rows, validated.limit, |last| Cursor {
        created_at: last.created_at,
        id: last.id,
    }))
}

/// Fetch a single delivery by ID within a tenant.
pub async fn get_delivery(
    pool: &PgPool,
    tenant_id: Uuid,
    delivery_id: Uuid,
) -> Result<DeliveryResponse, AppError> {
    let delivery = sqlx::query_as::<_, DeliveryResponse>(delivery_sql!(
        "WHERE d.id = $1 AND d.tenant_id = $2"
    ))
    .bind(delivery_id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await?;

    delivery.ok_or_else(|| AppError::not_found("Delivery not found"))
}

/// List delivery attempts for a delivery ordered by `attempt_no ASC`.
pub async fn list_delivery_attempts(
    pool: &PgPool,
    tenant_id: Uuid,
    delivery_id: Uuid,
) -> Result<DataResponse<AttemptResponse>, AppError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM deliveries WHERE id = $1 AND tenant_id = $2)",
    )
    .bind(delivery_id)
    .bind(tenant_id)
    .fetch_one(pool)
    .await?;

    if !exists {
        return Err(AppError::not_found("Delivery not found"));
    }

    let attempts = sqlx::query_as::<_, AttemptResponse>(
        "SELECT da.id, da.delivery_id, da.attempt_no, da.started_at, da.duration_ms, da.http_status, da.error_class, da.error_detail, da.response_snippet, da.next_retry_at \
         FROM delivery_attempts da \
         INNER JOIN deliveries d ON d.id = da.delivery_id \
         WHERE da.delivery_id = $1 AND d.tenant_id = $2 \
         ORDER BY da.attempt_no ASC",
    )
    .bind(delivery_id)
    .bind(tenant_id)
    .fetch_all(pool)
    .await?;

    Ok(DataResponse { data: attempts })
}

/// Replay a single dead delivery without mutating attempt history.
pub async fn replay_delivery(
    pool: &PgPool,
    tenant_id: Uuid,
    delivery_id: Uuid,
    default_max_attempts: i32,
) -> Result<DeliveryResponse, AppError> {
    let updated: Option<Uuid> = sqlx::query_scalar(
        "UPDATE deliveries \
         SET state = 'pending', \
             next_attempt_at = now(), \
             max_attempts = attempt_count + $3, \
             locked_until = NULL, \
             updated_at = now() \
         WHERE id = $1 AND tenant_id = $2 AND state = 'dead' \
         RETURNING id",
    )
    .bind(delivery_id)
    .bind(tenant_id)
    .bind(default_max_attempts)
    .fetch_optional(pool)
    .await?;

    if updated.is_some() {
        tracing::info!(tenant_id = %tenant_id, delivery_id = %delivery_id, "replayed dead delivery");
        return get_delivery(pool, tenant_id, delivery_id).await;
    }

    let current_state: Option<String> =
        sqlx::query_scalar("SELECT state FROM deliveries WHERE id = $1 AND tenant_id = $2")
            .bind(delivery_id)
            .bind(tenant_id)
            .fetch_optional(pool)
            .await?;

    match current_state {
        None => Err(AppError::not_found("Delivery not found")),
        Some(state) => {
            tracing::debug!(
                tenant_id = %tenant_id,
                delivery_id = %delivery_id,
                current_state = %state,
                "rejected single delivery replay in non-dead state"
            );
            Err(AppError::conflict(
                "invalid_state",
                format!("Delivery is in '{state}' state; only 'dead' deliveries can be replayed"),
            ))
        }
    }
}

/// Bulk replay dead deliveries matching all given filters within a tenant (max 1000 per call).
pub async fn bulk_replay_deliveries(
    pool: &PgPool,
    tenant_id: Uuid,
    req: BulkReplayRequest,
    default_max_attempts: i32,
) -> Result<BulkReplayResponse, AppError> {
    let mut details = Vec::new();
    let endpoint_id = parse_optional_uuid(
        non_empty_opt(req.endpoint_id.as_deref()),
        "endpoint_id",
        &mut details,
    );
    let event_id = parse_optional_uuid(
        non_empty_opt(req.event_id.as_deref()),
        "event_id",
        &mut details,
    );

    let created_since = match non_empty_opt(req.created_since.as_deref()) {
        None => None,
        Some(raw) => match DateTime::parse_from_rfc3339(raw) {
            Ok(dt) => Some(dt.with_timezone(&Utc)),
            Err(_) => {
                details.push(ErrorDetail {
                    field: "created_since".to_string(),
                    message: "created_since must be a valid RFC3339 timestamp".to_string(),
                });
                None
            }
        },
    };

    if !details.is_empty() {
        return Err(AppError::validation("Validation failed", details));
    }

    let replayed: i64 = sqlx::query_scalar(
        "WITH candidates AS ( \
             SELECT id \
             FROM deliveries \
             WHERE tenant_id = $1 \
               AND state = 'dead' \
               AND ($2::uuid IS NULL OR endpoint_id = $2) \
               AND ($3::uuid IS NULL OR event_id = $3) \
               AND ($4::timestamptz IS NULL OR created_at >= $4) \
             ORDER BY created_at ASC, id ASC \
             LIMIT $5 \
             FOR UPDATE SKIP LOCKED \
         ), \
         updated AS ( \
             UPDATE deliveries d \
             SET state = 'pending', \
                 next_attempt_at = now(), \
                 max_attempts = d.attempt_count + $6, \
                 locked_until = NULL, \
                 updated_at = now() \
             FROM candidates c \
             WHERE d.id = c.id AND d.tenant_id = $1 \
             RETURNING d.id \
         ) \
         SELECT COUNT(*)::bigint FROM updated",
    )
    .bind(tenant_id)
    .bind(endpoint_id)
    .bind(event_id)
    .bind(created_since)
    .bind(MAX_BULK_REPLAY_LIMIT)
    .bind(default_max_attempts)
    .fetch_one(pool)
    .await?;

    tracing::info!(
        tenant_id = %tenant_id,
        replayed,
        endpoint_id = ?endpoint_id,
        event_id = ?event_id,
        has_created_since = created_since.is_some(),
        "bulk replayed dead deliveries"
    );

    Ok(BulkReplayResponse { replayed })
}

/// Aggregate delivery state counts and oldest pending age for a tenant (`GET /v1/stats`).
pub async fn get_stats(pool: &PgPool, tenant_id: Uuid) -> Result<StatsResponse, AppError> {
    let row = sqlx::query_as::<_, StatsRow>(
        "SELECT \
             COUNT(*) FILTER (WHERE state = 'pending') AS pending, \
             COUNT(*) FILTER (WHERE state = 'delivering') AS delivering, \
             COUNT(*) FILTER (WHERE state = 'retrying') AS retrying, \
             COUNT(*) FILTER (WHERE state = 'succeeded') AS succeeded, \
             COUNT(*) FILTER (WHERE state = 'dead') AS dead, \
             COUNT(*) FILTER (WHERE state = 'blocked') AS blocked, \
             ( \
                 SELECT CASE \
                     WHEN MIN(created_at) IS NULL THEN NULL \
                     ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MIN(created_at)))))::bigint \
                 END \
                 FROM deliveries \
                 WHERE tenant_id = $1 AND state = 'pending' \
             ) AS oldest_pending_age_secs \
         FROM deliveries \
         WHERE tenant_id = $1",
    )
    .bind(tenant_id)
    .fetch_one(pool)
    .await?;

    Ok(StatsResponse {
        deliveries: DeliveryCounts {
            pending: row.pending,
            delivering: row.delivering,
            retrying: row.retrying,
            succeeded: row.succeeded,
            dead: row.dead,
            blocked: row.blocked,
        },
        oldest_pending_age_secs: row.oldest_pending_age_secs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use serde_json::json;

    #[test]
    fn canonical_request_hash_is_order_independent() {
        let a = json!({
            "type": "order.created",
            "data": { "b": 2, "a": 1, "nested": { "z": true, "m": [3, 2, 1] } }
        });
        let b = json!({
            "data": { "nested": { "m": [3, 2, 1], "z": true }, "a": 1, "b": 2 },
            "type": "order.created"
        });
        let c = json!({
            "type": "order.created",
            "data": { "nested": { "m": [1, 2, 3], "z": true }, "a": 1, "b": 2 }
        });

        assert_eq!(canonical_request_hash(&a), canonical_request_hash(&b));
        assert_ne!(canonical_request_hash(&a), canonical_request_hash(&c));
    }

    #[test]
    fn idempotency_key_header_validation_enforces_printable_ascii_1_to_255() {
        let empty_headers = HeaderMap::new();
        assert_eq!(parse_idempotency_key(&empty_headers).unwrap(), None);

        let mut ok_headers = HeaderMap::new();
        ok_headers.insert("Idempotency-Key", HeaderValue::from_static("req_abc-123"));
        assert_eq!(
            parse_idempotency_key(&ok_headers).unwrap(),
            Some("req_abc-123".to_string())
        );

        let mut blank_headers = HeaderMap::new();
        blank_headers.insert("Idempotency-Key", HeaderValue::from_static(""));
        assert!(parse_idempotency_key(&blank_headers).is_err());

        let long_key = "k".repeat(256);
        let mut long_headers = HeaderMap::new();
        long_headers.insert("Idempotency-Key", HeaderValue::from_str(&long_key).unwrap());
        assert!(parse_idempotency_key(&long_headers).is_err());

        let mut dup_headers = HeaderMap::new();
        dup_headers.append("Idempotency-Key", HeaderValue::from_static("k1"));
        dup_headers.append("Idempotency-Key", HeaderValue::from_static("k2"));
        assert!(parse_idempotency_key(&dup_headers).is_err());
    }

    #[test]
    fn create_event_validation_accepts_valid_type_and_object() {
        let req = CreateEventRequest {
            event_type: Some("order.created_v1-beta".to_string()),
            data: Some(json!({ "order_id": "123", "amount": 42 })),
        };
        let validated = validate_create_event(&req).expect("valid event");
        assert_eq!(validated.event_type, "order.created_v1-beta");
        assert_eq!(validated.data, json!({ "order_id": "123", "amount": 42 }));
    }

    #[test]
    fn create_event_validation_rejects_bad_type_non_object_and_oversized_data() {
        let req = CreateEventRequest {
            event_type: Some("bad event!".to_string()),
            data: Some(json!(["not", "an", "object"])),
        };
        let err = validate_create_event(&req).expect_err("should fail");
        match err {
            AppError::Validation { details, .. } => {
                let fields: Vec<&str> = details.iter().map(|d| d.field.as_str()).collect();
                assert_eq!(fields, vec!["type", "data"]);
            }
            other => panic!("unexpected error: {other:?}"),
        }

        let big_str = "x".repeat(MAX_EVENT_DATA_BYTES + 1);
        let big_req = CreateEventRequest {
            event_type: Some("order.created".to_string()),
            data: Some(json!({ "blob": big_str })),
        };
        let err = validate_create_event(&big_req).expect_err("oversized should fail");
        match err {
            AppError::Validation { details, .. } => {
                assert_eq!(details.len(), 1);
                assert_eq!(details[0].field, "data");
            }
            other => panic!("unexpected error: {other:?}"),
        }

        let exact_pad = "x".repeat(MAX_EVENT_DATA_BYTES - 8);
        let exact_val = json!({ "a": exact_pad });
        assert_eq!(
            serde_json::to_vec(&exact_val).unwrap().len(),
            MAX_EVENT_DATA_BYTES
        );
        let exact_req = CreateEventRequest {
            event_type: Some("order.created".to_string()),
            data: Some(exact_val),
        };
        assert!(validate_create_event(&exact_req).is_ok());

        let over_pad = "x".repeat(MAX_EVENT_DATA_BYTES - 7);
        let over_val = json!({ "a": over_pad });
        assert_eq!(
            serde_json::to_vec(&over_val).unwrap().len(),
            MAX_EVENT_DATA_BYTES + 1
        );
        let over_req = CreateEventRequest {
            event_type: Some("order.created".to_string()),
            data: Some(over_val),
        };
        assert!(validate_create_event(&over_req).is_err());
    }

    #[test]
    fn create_event_validation_requires_type_and_data() {
        let req = CreateEventRequest {
            event_type: None,
            data: None,
        };
        let err = validate_create_event(&req).expect_err("missing fields should fail");
        match err {
            AppError::Validation { details, .. } => {
                let fields: Vec<&str> = details.iter().map(|d| d.field.as_str()).collect();
                assert_eq!(fields, vec!["type", "data"]);
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[test]
    fn delivery_query_validation_accepts_all_five_m2_states_and_rejects_invalid_values() {
        let event_id = Uuid::new_v4();
        let endpoint_id = Uuid::new_v4();
        for state in [
            "pending",
            "delivering",
            "retrying",
            "succeeded",
            "dead",
            "blocked",
        ] {
            let valid = validate_delivery_query(&DeliveryListQuery {
                event_id: Some(event_id.to_string()),
                endpoint_id: Some(endpoint_id.to_string()),
                state: Some(state.to_string()),
                limit: Some(25),
                cursor: None,
            })
            .expect("valid query");
            assert_eq!(valid.state.as_deref(), Some(state));
        }

        let empty_params = validate_delivery_query(&DeliveryListQuery {
            event_id: Some("".to_string()),
            endpoint_id: Some("".to_string()),
            state: Some("".to_string()),
            limit: None,
            cursor: Some("".to_string()),
        })
        .expect("empty query strings treated as unset");
        assert_eq!(empty_params.state, None);
        assert_eq!(empty_params.event_id, None);
        assert_eq!(empty_params.endpoint_id, None);

        let invalid = validate_delivery_query(&DeliveryListQuery {
            event_id: Some("bad-uuid".to_string()),
            endpoint_id: Some("also-bad".to_string()),
            state: Some("failed".to_string()),
            limit: Some(500),
            cursor: Some("bad-cursor".to_string()),
        })
        .expect_err("invalid filters should fail");
        match invalid {
            AppError::Validation { details, .. } => {
                let fields: Vec<&str> = details.iter().map(|d| d.field.as_str()).collect();
                assert_eq!(
                    fields,
                    vec!["event_id", "endpoint_id", "state", "limit", "cursor"]
                );
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }
}
