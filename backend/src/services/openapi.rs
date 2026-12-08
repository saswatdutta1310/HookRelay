use utoipa::openapi::security::{HttpAuthScheme, HttpBuilder, SecurityScheme};
use utoipa::{Modify, OpenApi};

use crate::error::ErrorEnvelope;
use crate::models::{
    ApiKeyResponse, AttemptResponse, BulkReplayRequest, BulkReplayResponse, CreateApiKeyRequest,
    CreateApiKeyResponse, CreateEndpointRequest, CreateEndpointResponse, CreateEventRequest,
    CreateEventResponse, DataResponse, DeliveryResponse, EndpointResponse, EventListItemResponse,
    EventResponse, HealthResponse, MeResponse, PageResponse, RotateSecretRequest,
    RotateSecretResponse, SsrfCheckRequest, StatsResponse,
};
use crate::services::ssrf::SsrfCheckResponse;

struct BearerSecurityAddon;

impl Modify for BearerSecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let components = openapi.components.get_or_insert_with(Default::default);
        components.add_security_scheme(
            "bearer_auth",
            SecurityScheme::Http(
                HttpBuilder::new()
                    .scheme(HttpAuthScheme::Bearer)
                    .bearer_format("hrk_<prefix>_<token>")
                    .description(Some(
                        "Tenant-scoped HookRelay API key via Authorization: Bearer <key>",
                    ))
                    .build(),
            ),
        );
    }
}

#[utoipa::path(
    get,
    path = "/healthz",
    tag = "Operability",
    responses(
        (status = 200, description = "Service and Redis health status", body = HealthResponse)
    )
)]
#[allow(dead_code)]
async fn doc_healthz() {}

#[utoipa::path(
    get,
    path = "/metrics",
    tag = "Operability",
    responses(
        (status = 200, description = "Prometheus text metrics exposition", content_type = "text/plain; version=0.0.4"),
        (status = 401, description = "Unauthorized when METRICS_TOKEN is configured", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_metrics() {}

#[utoipa::path(
    get,
    path = "/v1/me",
    tag = "Auth",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Authenticated tenant and API key metadata", body = MeResponse),
        (status = 401, description = "Missing, malformed, unknown, or revoked API key", body = ErrorEnvelope),
        (status = 429, description = "Per-key rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_me() {}

#[utoipa::path(
    post,
    path = "/v1/api-keys",
    tag = "API Keys",
    security(("bearer_auth" = [])),
    request_body = CreateApiKeyRequest,
    responses(
        (status = 201, description = "API key created; plaintext key is returned once", body = CreateApiKeyResponse),
        (status = 400, description = "Malformed request body", body = ErrorEnvelope),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 422, description = "Validation error", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_create_api_key() {}

#[utoipa::path(
    get,
    path = "/v1/api-keys",
    tag = "API Keys",
    security(("bearer_auth" = [])),
    params(
        ("limit" = Option<i64>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor returned by previous page")
    ),
    responses(
        (status = 200, description = "Paginated list of API keys for the caller tenant", body = PageResponse<ApiKeyResponse>),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 422, description = "Invalid query parameter", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_list_api_keys() {}

#[utoipa::path(
    delete,
    path = "/v1/api-keys/{id}",
    tag = "API Keys",
    security(("bearer_auth" = [])),
    params(("id" = uuid::Uuid, Path, description = "API key UUID")),
    responses(
        (status = 204, description = "API key revoked"),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 404, description = "API key not found for this tenant", body = ErrorEnvelope),
        (status = 409, description = "Cannot revoke tenant's last active API key (code: last_key)", body = ErrorEnvelope),
        (status = 422, description = "Invalid UUID", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_revoke_api_key() {}

#[utoipa::path(
    post,
    path = "/v1/endpoints",
    tag = "Endpoints",
    security(("bearer_auth" = [])),
    request_body = CreateEndpointRequest,
    responses(
        (status = 201, description = "Endpoint registered; signing secret returned once", body = CreateEndpointResponse),
        (status = 400, description = "Malformed request body", body = ErrorEnvelope),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 422, description = "Validation or SSRF egress rejection", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_create_endpoint() {}

#[utoipa::path(
    get,
    path = "/v1/endpoints",
    tag = "Endpoints",
    security(("bearer_auth" = [])),
    params(
        ("limit" = Option<i64>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor")
    ),
    responses(
        (status = 200, description = "Paginated endpoints for the caller tenant", body = PageResponse<EndpointResponse>),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 422, description = "Invalid query parameter", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_list_endpoints() {}

#[utoipa::path(
    get,
    path = "/v1/endpoints/{id}",
    tag = "Endpoints",
    security(("bearer_auth" = [])),
    params(("id" = uuid::Uuid, Path, description = "Endpoint UUID")),
    responses(
        (status = 200, description = "Endpoint details", body = EndpointResponse),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 404, description = "Endpoint not found", body = ErrorEnvelope),
        (status = 422, description = "Invalid UUID", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_get_endpoint() {}

#[utoipa::path(
    post,
    path = "/v1/endpoints/{id}/rotate-secret",
    tag = "Endpoints",
    security(("bearer_auth" = [])),
    params(("id" = uuid::Uuid, Path, description = "Endpoint UUID")),
    request_body(content = Option<RotateSecretRequest>, description = "Optional overlap window in seconds (default 86400)"),
    responses(
        (status = 200, description = "New primary signing secret generated; old secret stays valid during overlap", body = RotateSecretResponse),
        (status = 400, description = "Malformed request body", body = ErrorEnvelope),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 404, description = "Endpoint not found", body = ErrorEnvelope),
        (status = 422, description = "Validation error", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_rotate_secret() {}

#[utoipa::path(
    post,
    path = "/v1/endpoints/{id}/circuit/reset",
    tag = "Endpoints",
    security(("bearer_auth" = [])),
    params(("id" = uuid::Uuid, Path, description = "Endpoint UUID")),
    responses(
        (status = 200, description = "Circuit reset to closed", body = EndpointResponse),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 404, description = "Endpoint not found", body = ErrorEnvelope),
        (status = 409, description = "Circuit already closed (code: invalid_state)", body = ErrorEnvelope),
        (status = 422, description = "Invalid UUID", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_reset_circuit() {}

#[utoipa::path(
    post,
    path = "/v1/ssrf/check",
    tag = "Security",
    security(("bearer_auth" = [])),
    request_body = SsrfCheckRequest,
    responses(
        (status = 200, description = "SSRF egress policy verdict with resolved IPs", body = SsrfCheckResponse),
        (status = 400, description = "Malformed JSON", body = ErrorEnvelope),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 422, description = "Missing url field", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_check_ssrf() {}

#[utoipa::path(
    get,
    path = "/v1/stream",
    tag = "Stream",
    security(("bearer_auth" = [])),
    params(("endpoint_id" = Option<uuid::Uuid>, Query, description = "Optional endpoint filter")),
    responses(
        (status = 200, description = "Server-Sent Events stream scoped to the caller tenant", content_type = "text/event-stream"),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 422, description = "Invalid endpoint_id filter", body = ErrorEnvelope),
        (status = 429, description = "Max SSE clients or rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_stream() {}

#[utoipa::path(
    post,
    path = "/v1/events",
    tag = "Events",
    security(("bearer_auth" = [])),
    params(
        ("Idempotency-Key" = Option<String>, Header, description = "Optional per-tenant idempotency key (1..=255 printable ASCII chars)")
    ),
    request_body = CreateEventRequest,
    responses(
        (status = 202, description = "Event accepted and deliveries queued", body = CreateEventResponse),
        (status = 200, description = "Idempotent replay returned existing event and deliveries", body = CreateEventResponse),
        (status = 400, description = "Malformed JSON", body = ErrorEnvelope),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 409, description = "Idempotency key reused with a different payload", body = ErrorEnvelope),
        (status = 422, description = "Validation error", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_create_event() {}

#[utoipa::path(
    get,
    path = "/v1/events",
    tag = "Events",
    security(("bearer_auth" = [])),
    params(
        ("limit" = Option<i64>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor")
    ),
    responses(
        (status = 200, description = "Paginated events with delivery state counts", body = PageResponse<EventListItemResponse>),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 422, description = "Invalid query parameter", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_list_events() {}

#[utoipa::path(
    get,
    path = "/v1/events/{id}",
    tag = "Events",
    security(("bearer_auth" = [])),
    params(("id" = uuid::Uuid, Path, description = "Event UUID")),
    responses(
        (status = 200, description = "Event details", body = EventResponse),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 404, description = "Event not found", body = ErrorEnvelope),
        (status = 422, description = "Invalid UUID", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_get_event() {}

#[utoipa::path(
    get,
    path = "/v1/deliveries",
    tag = "Deliveries",
    security(("bearer_auth" = [])),
    params(
        ("event_id" = Option<uuid::Uuid>, Query, description = "Filter by event UUID"),
        ("endpoint_id" = Option<uuid::Uuid>, Query, description = "Filter by endpoint UUID"),
        ("state" = Option<String>, Query, description = "Filter by state (pending|delivering|retrying|succeeded|dead|blocked)"),
        ("limit" = Option<i64>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor")
    ),
    responses(
        (status = 200, description = "Paginated deliveries", body = PageResponse<DeliveryResponse>),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 422, description = "Invalid filter", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_list_deliveries() {}

#[utoipa::path(
    post,
    path = "/v1/deliveries/replay",
    tag = "Deliveries",
    security(("bearer_auth" = [])),
    request_body = BulkReplayRequest,
    responses(
        (status = 200, description = "Count of dead deliveries requeued for this tenant (max 1000)", body = BulkReplayResponse),
        (status = 400, description = "Malformed JSON", body = ErrorEnvelope),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 422, description = "Invalid filter", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_bulk_replay() {}

#[utoipa::path(
    get,
    path = "/v1/deliveries/{id}",
    tag = "Deliveries",
    security(("bearer_auth" = [])),
    params(("id" = uuid::Uuid, Path, description = "Delivery UUID")),
    responses(
        (status = 200, description = "Delivery details", body = DeliveryResponse),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 404, description = "Delivery not found", body = ErrorEnvelope),
        (status = 422, description = "Invalid UUID", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_get_delivery() {}

#[utoipa::path(
    post,
    path = "/v1/deliveries/{id}/replay",
    tag = "Deliveries",
    security(("bearer_auth" = [])),
    params(("id" = uuid::Uuid, Path, description = "Delivery UUID")),
    responses(
        (status = 200, description = "Dead delivery requeued as pending", body = DeliveryResponse),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 404, description = "Delivery not found", body = ErrorEnvelope),
        (status = 409, description = "Delivery is not in dead state (code: invalid_state)", body = ErrorEnvelope),
        (status = 422, description = "Invalid UUID", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_replay_delivery() {}

#[utoipa::path(
    get,
    path = "/v1/deliveries/{id}/attempts",
    tag = "Deliveries",
    security(("bearer_auth" = [])),
    params(("id" = uuid::Uuid, Path, description = "Delivery UUID")),
    responses(
        (status = 200, description = "Delivery attempt history ordered oldest-first", body = DataResponse<AttemptResponse>),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 404, description = "Delivery not found", body = ErrorEnvelope),
        (status = 422, description = "Invalid UUID", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_list_delivery_attempts() {}

#[utoipa::path(
    get,
    path = "/v1/stats",
    tag = "Operability",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Tenant delivery counts and oldest pending age", body = StatsResponse),
        (status = 401, description = "Unauthorized", body = ErrorEnvelope),
        (status = 429, description = "Rate limit exceeded", body = ErrorEnvelope)
    )
)]
#[allow(dead_code)]
async fn doc_stats() {}

#[derive(OpenApi)]
#[openapi(
    info(
        title = "HookRelay API",
        version = "0.1.0",
        description = "Multi-tenant webhook ingestion and reliable delivery service (Standard Webhooks signing, SSRF egress guard, circuit breaker, SSE stream)."
    ),
    modifiers(&BearerSecurityAddon),
    paths(
        doc_healthz,
        doc_metrics,
        doc_me,
        doc_create_api_key,
        doc_list_api_keys,
        doc_revoke_api_key,
        doc_create_endpoint,
        doc_list_endpoints,
        doc_get_endpoint,
        doc_rotate_secret,
        doc_reset_circuit,
        doc_check_ssrf,
        doc_stream,
        doc_create_event,
        doc_list_events,
        doc_get_event,
        doc_list_deliveries,
        doc_bulk_replay,
        doc_get_delivery,
        doc_replay_delivery,
        doc_list_delivery_attempts,
        doc_stats
    )
)]
pub struct HookRelayOpenApi;

/// Generate the live OpenAPI 3.1 document from Rust types and route annotations.
pub fn api_doc() -> utoipa::openapi::OpenApi {
    HookRelayOpenApi::openapi()
}
