use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{FromRow, PgPool};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::error::{AppError, ErrorDetail};
use crate::models::{
    AttemptResponse, CreateEventRequest, CreateEventResponse, Cursor, DataResponse, DeliveryCounts,
    DeliveryListQuery, DeliveryResponse, EventListItemResponse, EventResponse, ListQuery,
    PageResponse, build_page, parse_page_limit,
};
use crate::services::delivery::{DeliveryAttemptOutcome, DeliveryTarget, deliver_to_endpoint};
use crate::services::endpoints::is_valid_event_type;

pub const MAX_EVENT_DATA_BYTES: usize = 256 * 1024;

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
                last_attempt.http_status AS last_http_status, \
                d.last_error_class, \
                COALESCE(last_attempt.duration_ms, 0) AS last_duration_ms, \
                d.created_at, \
                d.updated_at \
            FROM deliveries d \
            INNER JOIN endpoints ep ON ep.id = d.endpoint_id \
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

/// Validated input ready for event creation and delivery fan-out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedEvent {
    pub event_type: String,
    pub data: Value,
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
    timeout_ms: i32,
}

#[derive(Debug, FromRow)]
struct InsertedDelivery {
    id: Uuid,
    endpoint_id: Uuid,
    created_at: DateTime<Utc>,
}

struct PendingDelivery {
    delivery_id: Uuid,
    endpoint_id: Uuid,
    endpoint_url: String,
    timeout_ms: i32,
    created_at: DateTime<Utc>,
}

#[derive(Debug, FromRow)]
struct EventListRow {
    id: Uuid,
    event_type: String,
    data: Value,
    created_at: DateTime<Utc>,
    succeeded: i64,
    failed: i64,
}

/// Validate `POST /v1/events` payload against Milestone 1 spec rules.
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
            let encoded_len = serde_json::to_vec(val)
                .map(|bytes| bytes.len())
                .unwrap_or(usize::MAX);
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

/// Validate `GET /v1/deliveries` filters and pagination parameters.
pub fn validate_delivery_query(
    query: &DeliveryListQuery,
) -> Result<ValidatedDeliveryQuery, AppError> {
    let mut details = Vec::new();

    let event_id = parse_optional_uuid(query.event_id.as_deref(), "event_id", &mut details);
    let endpoint_id =
        parse_optional_uuid(query.endpoint_id.as_deref(), "endpoint_id", &mut details);

    let state = match query.state.as_deref() {
        None => None,
        Some("succeeded") => Some("succeeded".to_string()),
        Some("failed") => Some("failed".to_string()),
        Some(_) => {
            details.push(ErrorDetail {
                field: "state".to_string(),
                message: "state must be succeeded or failed".to_string(),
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

    let cursor = match query.cursor.as_deref().map(Cursor::decode).transpose() {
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

/// Create an event and matching deliveries in one transaction, deliver concurrently,
/// and record delivery attempts and final delivery states.
pub async fn create_event(
    pool: &PgPool,
    http: &reqwest::Client,
    req: CreateEventRequest,
) -> Result<CreateEventResponse, AppError> {
    let validated = validate_create_event(&req)?;
    let event_id = Uuid::new_v4();

    let mut tx = pool.begin().await?;

    let event = sqlx::query_as::<_, EventResponse>(
        "INSERT INTO events (id, type, payload) \
         VALUES ($1, $2, $3) \
         RETURNING id, type AS event_type, payload AS data, created_at",
    )
    .bind(event_id)
    .bind(&validated.event_type)
    .bind(&validated.data)
    .fetch_one(&mut *tx)
    .await?;

    let matched = sqlx::query_as::<_, MatchedEndpoint>(
        "SELECT id, url, timeout_ms \
         FROM endpoints \
         WHERE status = 'active' \
           AND (cardinality(event_types) = 0 OR $1 = ANY(event_types)) \
         ORDER BY created_at DESC, id DESC",
    )
    .bind(&event.event_type)
    .fetch_all(&mut *tx)
    .await?;

    let pending_deliveries = if matched.is_empty() {
        Vec::new()
    } else {
        let delivery_ids: Vec<Uuid> = matched.iter().map(|_| Uuid::new_v4()).collect();
        let endpoint_ids: Vec<Uuid> = matched.iter().map(|ep| ep.id).collect();

        let inserted = sqlx::query_as::<_, InsertedDelivery>(
            "INSERT INTO deliveries (id, event_id, endpoint_id, state, attempt_count, last_error_class) \
             SELECT t.id, $2, t.endpoint_id, 'failed', 0, 'other' \
             FROM UNNEST($1::uuid[], $3::uuid[]) AS t(id, endpoint_id) \
             RETURNING id, endpoint_id, created_at",
        )
        .bind(&delivery_ids)
        .bind(event.id)
        .bind(&endpoint_ids)
        .fetch_all(&mut *tx)
        .await?;

        matched
            .into_iter()
            .zip(inserted)
            .map(|(ep, ins)| {
                debug_assert_eq!(ep.id, ins.endpoint_id);
                PendingDelivery {
                    delivery_id: ins.id,
                    endpoint_id: ep.id,
                    endpoint_url: ep.url,
                    timeout_ms: ep.timeout_ms,
                    created_at: ins.created_at,
                }
            })
            .collect()
    };

    tx.commit().await?;

    if pending_deliveries.is_empty() {
        tracing::info!(
            event_id = %event.id,
            event_type = %event.event_type,
            delivery_count = 0,
            "created event with no matching endpoints"
        );
        return Ok(CreateEventResponse {
            event,
            deliveries: Vec::new(),
        });
    }

    let outcomes = execute_concurrent_deliveries(http, &event, &pending_deliveries).await?;

    let mut tx = pool.begin().await?;
    let mut deliveries = Vec::with_capacity(pending_deliveries.len());

    for (pending, outcome) in pending_deliveries.into_iter().zip(outcomes) {
        let attempt_id = Uuid::new_v4();
        let state = if outcome.is_success() {
            "succeeded"
        } else {
            "failed"
        };
        let error_class = outcome.error_class.as_str();

        sqlx::query(
            "INSERT INTO delivery_attempts \
             (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class, response_snippet) \
             VALUES ($1, $2, 1, $3, $4, $5, $6, $7)",
        )
        .bind(attempt_id)
        .bind(pending.delivery_id)
        .bind(outcome.started_at)
        .bind(outcome.duration_ms)
        .bind(outcome.http_status)
        .bind(error_class)
        .bind(&outcome.response_snippet)
        .execute(&mut *tx)
        .await?;

        let updated_at: DateTime<Utc> = sqlx::query_scalar(
            "UPDATE deliveries \
             SET state = $2, attempt_count = 1, last_error_class = $3, updated_at = now() \
             WHERE id = $1 \
             RETURNING updated_at",
        )
        .bind(pending.delivery_id)
        .bind(state)
        .bind(error_class)
        .fetch_one(&mut *tx)
        .await?;

        deliveries.push(DeliveryResponse {
            id: pending.delivery_id,
            event_id: event.id,
            endpoint_id: pending.endpoint_id,
            endpoint_url: pending.endpoint_url,
            state: state.to_string(),
            attempt_count: 1,
            last_http_status: outcome.http_status,
            last_error_class: error_class.to_string(),
            last_duration_ms: outcome.duration_ms,
            created_at: pending.created_at,
            updated_at,
        });
    }

    tx.commit().await?;

    tracing::info!(
        event_id = %event.id,
        event_type = %event.event_type,
        delivery_count = deliveries.len(),
        "created event and completed synchronous deliveries"
    );

    Ok(CreateEventResponse { event, deliveries })
}

async fn execute_concurrent_deliveries(
    http: &reqwest::Client,
    event: &EventResponse,
    pending: &[PendingDelivery],
) -> Result<Vec<DeliveryAttemptOutcome>, AppError> {
    let event_type = Arc::new(event.event_type.clone());
    let data = Arc::new(event.data.clone());
    let mut join_set = JoinSet::new();

    for (idx, item) in pending.iter().enumerate() {
        let client = http.clone();
        let url = item.endpoint_url.clone();
        let timeout_ms = item.timeout_ms;
        let event_id = event.id;
        let event_created_at = event.created_at;
        let delivery_id = item.delivery_id;
        let event_type = Arc::clone(&event_type);
        let data = Arc::clone(&data);

        join_set.spawn(async move {
            let target = DeliveryTarget {
                url: &url,
                timeout_ms,
                event_id,
                event_type: &event_type,
                event_created_at,
                data: &data,
                delivery_id,
                attempt_no: 1,
            };
            let outcome = deliver_to_endpoint(&client, &target).await;
            (idx, outcome)
        });
    }

    let mut ordered: Vec<Option<DeliveryAttemptOutcome>> = vec![None; pending.len()];
    while let Some(joined) = join_set.join_next().await {
        let (idx, outcome) =
            joined.map_err(|err| AppError::internal(format!("delivery task failed: {err}")))?;
        ordered[idx] = Some(outcome);
    }

    ordered
        .into_iter()
        .map(|slot| {
            slot.ok_or_else(|| AppError::internal("missing delivery attempt outcome".to_string()))
        })
        .collect()
}

/// List events newest-first with aggregated delivery counts and opaque cursor pagination.
pub async fn list_events(
    pool: &PgPool,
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
                     ORDER BY created_at DESC, id DESC \
                     LIMIT $1 \
                 ) \
                 SELECT \
                     p.id, \
                     p.type AS event_type, \
                     p.payload AS data, \
                     p.created_at, \
                     COUNT(d.id) FILTER (WHERE d.state = 'succeeded') AS succeeded, \
                     COUNT(d.id) FILTER (WHERE d.state = 'failed') AS failed \
                 FROM page p \
                 LEFT JOIN deliveries d ON d.event_id = p.id \
                 GROUP BY p.id, p.type, p.payload, p.created_at \
                 ORDER BY p.created_at DESC, p.id DESC",
            )
            .bind(fetch_limit)
            .fetch_all(pool)
            .await?
        }
        Some(c) => {
            sqlx::query_as::<_, EventListRow>(
                "WITH page AS ( \
                     SELECT id, type, payload, created_at \
                     FROM events \
                     WHERE (created_at, id) < ($1, $2) \
                     ORDER BY created_at DESC, id DESC \
                     LIMIT $3 \
                 ) \
                 SELECT \
                     p.id, \
                     p.type AS event_type, \
                     p.payload AS data, \
                     p.created_at, \
                     COUNT(d.id) FILTER (WHERE d.state = 'succeeded') AS succeeded, \
                     COUNT(d.id) FILTER (WHERE d.state = 'failed') AS failed \
                 FROM page p \
                 LEFT JOIN deliveries d ON d.event_id = p.id \
                 GROUP BY p.id, p.type, p.payload, p.created_at \
                 ORDER BY p.created_at DESC, p.id DESC",
            )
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
                succeeded: row.succeeded,
                failed: row.failed,
            },
        })
        .collect();

    Ok(build_page(items, limit, |last| Cursor {
        created_at: last.created_at,
        id: last.id,
    }))
}

/// Fetch a single event by ID.
pub async fn get_event(pool: &PgPool, event_id: Uuid) -> Result<EventResponse, AppError> {
    let event = sqlx::query_as::<_, EventResponse>(
        "SELECT id, type AS event_type, payload AS data, created_at \
         FROM events \
         WHERE id = $1",
    )
    .bind(event_id)
    .fetch_optional(pool)
    .await?;

    event.ok_or_else(|| AppError::not_found("Event not found"))
}

/// List deliveries newest-first with optional filters (`event_id`, `endpoint_id`, `state`) and cursor pagination.
pub async fn list_deliveries(
    pool: &PgPool,
    query: DeliveryListQuery,
) -> Result<PageResponse<DeliveryResponse>, AppError> {
    let validated = validate_delivery_query(&query)?;
    let fetch_limit = validated.limit + 1;
    let cursor_created_at = validated.cursor.map(|c| c.created_at);
    let cursor_id = validated.cursor.map(|c| c.id);

    let rows = sqlx::query_as::<_, DeliveryResponse>(delivery_sql!(
        "WHERE ($1::uuid IS NULL OR d.event_id = $1) \
           AND ($2::uuid IS NULL OR d.endpoint_id = $2) \
           AND ($3::text IS NULL OR d.state = $3) \
           AND ($4::timestamptz IS NULL OR (d.created_at, d.id) < ($4, $5)) \
         ORDER BY d.created_at DESC, d.id DESC \
         LIMIT $6"
    ))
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

/// Fetch a single delivery by ID.
pub async fn get_delivery(pool: &PgPool, delivery_id: Uuid) -> Result<DeliveryResponse, AppError> {
    let delivery = sqlx::query_as::<_, DeliveryResponse>(delivery_sql!("WHERE d.id = $1"))
        .bind(delivery_id)
        .fetch_optional(pool)
        .await?;

    delivery.ok_or_else(|| AppError::not_found("Delivery not found"))
}

/// List delivery attempts for a delivery ordered by `attempt_no ASC`.
pub async fn list_delivery_attempts(
    pool: &PgPool,
    delivery_id: Uuid,
) -> Result<DataResponse<AttemptResponse>, AppError> {
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM deliveries WHERE id = $1)")
        .bind(delivery_id)
        .fetch_one(pool)
        .await?;

    if !exists {
        return Err(AppError::not_found("Delivery not found"));
    }

    let attempts = sqlx::query_as::<_, AttemptResponse>(
        "SELECT id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class, response_snippet \
         FROM delivery_attempts \
         WHERE delivery_id = $1 \
         ORDER BY attempt_no ASC",
    )
    .bind(delivery_id)
    .fetch_all(pool)
    .await?;

    Ok(DataResponse { data: attempts })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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

        // Exact 256 KB boundary: `{"a":"<padding>"}` -> 8 bytes overhead + 262136 'x' = 262144 bytes.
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

        // 256 KB + 1 byte -> rejected.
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
    fn delivery_query_validation_parses_filters_and_rejects_invalid_values() {
        let event_id = Uuid::new_v4();
        let endpoint_id = Uuid::new_v4();
        let valid = validate_delivery_query(&DeliveryListQuery {
            event_id: Some(event_id.to_string()),
            endpoint_id: Some(endpoint_id.to_string()),
            state: Some("succeeded".to_string()),
            limit: Some(25),
            cursor: None,
        })
        .expect("valid query");
        assert_eq!(valid.event_id, Some(event_id));
        assert_eq!(valid.endpoint_id, Some(endpoint_id));
        assert_eq!(valid.state.as_deref(), Some("succeeded"));
        assert_eq!(valid.limit, 25);

        let invalid = validate_delivery_query(&DeliveryListQuery {
            event_id: Some("bad-uuid".to_string()),
            endpoint_id: Some("also-bad".to_string()),
            state: Some("pending".to_string()),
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
