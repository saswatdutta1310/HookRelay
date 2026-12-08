import { z } from 'zod';

export const EVENT_TYPE_REGEX = /^[a-zA-Z0-9._-]{1,100}$/;

export const ErrorClassSchema = z.enum([
  'none',
  'dns',
  'connect',
  'tls',
  'timeout',
  'http_4xx',
  'http_5xx',
  'blocked',
  'other',
]);
export type ErrorClass = z.infer<typeof ErrorClassSchema>;

export const EndpointStatusSchema = z.enum([
  'active',
  'degraded',
  'paused',
  'disabled',
]);
export type EndpointStatus = z.infer<typeof EndpointStatusSchema>;

export const CircuitStateSchema = z.enum(['closed', 'open', 'half_open']);
export type CircuitState = z.infer<typeof CircuitStateSchema>;

export const EndpointCircuitSchema = z.object({
  state: CircuitStateSchema,
  consecutive_failures: z.number().int().nonnegative(),
  open_until: z.iso.datetime({ offset: true }).nullable(),
});
export type EndpointCircuit = z.infer<typeof EndpointCircuitSchema>;

export const DeliveryStateSchema = z.enum([
  'pending',
  'delivering',
  'retrying',
  'succeeded',
  'dead',
  'blocked',
]);
export type DeliveryState = z.infer<typeof DeliveryStateSchema>;

export const ApiErrorCodeSchema = z.enum([
  'validation_error',
  'bad_request',
  'not_found',
  'idempotency_conflict',
  'invalid_state',
  'unauthorized',
  'rate_limit_exceeded',
  'last_key',
  'service_unavailable',
  'internal',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorDetailSchema = z.object({
  field: z.string(),
  message: z.string(),
});
export type ApiErrorDetail = z.infer<typeof ApiErrorDetailSchema>;

export const ApiErrorBodySchema = z.object({
  error: z.object({
    code: ApiErrorCodeSchema,
    message: z.string(),
    details: z.array(ApiErrorDetailSchema).optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

export const HealthzResponseSchema = z.object({
  status: z.literal('ok'),
  redis: z.enum(['up', 'down']),
});
export type HealthzResponse = z.infer<typeof HealthzResponseSchema>;

export const RateLimitInfoSchema = z.object({
  limit: z.number().int().positive(),
  remaining: z.number().int().nonnegative(),
});
export type RateLimitInfo = z.infer<typeof RateLimitInfoSchema>;

export const TenantSummarySchema = z.object({
  id: z.guid(),
  name: z.string(),
});
export type TenantSummary = z.infer<typeof TenantSummarySchema>;

export const ApiKeySummarySchema = z.object({
  id: z.guid(),
  name: z.string(),
  prefix: z.string(),
});
export type ApiKeySummary = z.infer<typeof ApiKeySummarySchema>;

export const MeResponseSchema = z.object({
  tenant: TenantSummarySchema,
  api_key: ApiKeySummarySchema,
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const ApiKeyRecordSchema = z.object({
  id: z.guid(),
  name: z.string(),
  prefix: z.string(),
  created_at: z.iso.datetime({ offset: true }),
  last_used_at: z.iso.datetime({ offset: true }).nullable(),
  revoked_at: z.iso.datetime({ offset: true }).nullable(),
});
export type ApiKeyRecord = z.infer<typeof ApiKeyRecordSchema>;

export const CreateApiKeyRequestSchema = z.object({
  name: z.string().min(1).max(100),
});
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequestSchema>;

export const CreateApiKeyResponseSchema = z.object({
  id: z.guid(),
  name: z.string(),
  prefix: z.string(),
  created_at: z.iso.datetime({ offset: true }),
  key: z.string().startsWith('hrk_'),
});
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponseSchema>;

export const ApiKeyListResponseSchema = z.object({
  data: z.array(ApiKeyRecordSchema),
  next_cursor: z.string().nullable(),
});
export type ApiKeyListResponse = z.infer<typeof ApiKeyListResponseSchema>;

export const EndpointSchema = z.object({
  id: z.uuid(),
  url: z.url(),
  description: z.string().max(500),
  event_types: z.array(z.string().regex(EVENT_TYPE_REGEX)),
  status: EndpointStatusSchema,
  timeout_ms: z.number().int().min(1000).max(30000),
  created_at: z.iso.datetime({ offset: true }),
  circuit: EndpointCircuitSchema,
});
export type Endpoint = z.infer<typeof EndpointSchema>;

export const CreateEndpointRequestSchema = z.object({
  url: z.string().min(1).max(2048),
  description: z.string().max(500).optional(),
  event_types: z.array(z.string().regex(EVENT_TYPE_REGEX)).optional(),
  timeout_ms: z.number().int().min(1000).max(30000).optional(),
});
export type CreateEndpointRequest = z.infer<typeof CreateEndpointRequestSchema>;

export const CreateEndpointResponseSchema = EndpointSchema.extend({
  secret: z.string().startsWith('whsec_'),
});
export type CreateEndpointResponse = z.infer<typeof CreateEndpointResponseSchema>;

export const RotateSecretRequestSchema = z.object({
  overlap_secs: z.number().int().min(0).max(604800).optional(),
});
export type RotateSecretRequest = z.infer<typeof RotateSecretRequestSchema>;

export const RotateSecretResponseSchema = z.object({
  secret: z.string().startsWith('whsec_'),
});
export type RotateSecretResponse = z.infer<typeof RotateSecretResponseSchema>;

export const SsrfCategorySchema = z.enum([
  'public',
  'loopback',
  'private',
  'link_local',
  'cloud_metadata',
  'cgnat',
  'unspecified',
  'multicast',
  'reserved',
  'ipv6_ula',
  'ipv6_embedded_v4',
  'bad_scheme',
  'bad_port',
  'credentials',
  'unresolvable',
]);
export type SsrfCategory = z.infer<typeof SsrfCategorySchema>;

export const SsrfCheckRequestSchema = z.object({
  url: z.string().min(1),
});
export type SsrfCheckRequest = z.infer<typeof SsrfCheckRequestSchema>;

export const ResolvedIpVerdictSchema = z.object({
  ip: z.string(),
  allowed: z.boolean(),
  category: SsrfCategorySchema,
});
export type ResolvedIpVerdict = z.infer<typeof ResolvedIpVerdictSchema>;

export const SsrfCheckResponseSchema = z.object({
  url: z.string(),
  allowed: z.boolean(),
  allow_private_targets: z.boolean(),
  host: z.string().nullable(),
  resolved: z.array(ResolvedIpVerdictSchema),
  reason: z.string().nullable(),
  category: SsrfCategorySchema.nullable().optional(),
});
export type SsrfCheckResponse = z.infer<typeof SsrfCheckResponseSchema>;

export const EventSchema = z.object({
  id: z.uuid(),
  type: z.string().regex(EVENT_TYPE_REGEX),
  data: z.record(z.string(), z.unknown()),
  created_at: z.iso.datetime({ offset: true }),
});
export type Event = z.infer<typeof EventSchema>;

export const DeliveryCountsSchema = z.object({
  pending: z.number().int().nonnegative(),
  delivering: z.number().int().nonnegative(),
  retrying: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  dead: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
});
export type DeliveryCounts = z.infer<typeof DeliveryCountsSchema>;

export const EventListItemSchema = EventSchema.extend({
  delivery_counts: DeliveryCountsSchema,
});
export type EventListItem = z.infer<typeof EventListItemSchema>;

export const CreateEventRequestSchema = z.object({
  type: z.string().regex(EVENT_TYPE_REGEX),
  data: z.record(z.string(), z.unknown()),
});
export type CreateEventRequest = z.infer<typeof CreateEventRequestSchema>;

export const DeliverySchema = z.object({
  id: z.uuid(),
  event_id: z.uuid(),
  endpoint_id: z.uuid(),
  endpoint_url: z.url(),
  state: DeliveryStateSchema,
  attempt_count: z.number().int().nonnegative(),
  max_attempts: z.number().int().positive(),
  next_attempt_at: z.iso.datetime({ offset: true }).nullable(),
  last_http_status: z.number().int().nullable(),
  last_error_class: ErrorClassSchema.nullable(),
  last_duration_ms: z.number().int().nonnegative().nullable(),
  created_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
});
export type Delivery = z.infer<typeof DeliverySchema>;

export const CreateEventResponseSchema = z.object({
  event: EventSchema,
  deliveries: z.array(DeliverySchema),
});
export type CreateEventResponse = z.infer<typeof CreateEventResponseSchema>;

export interface CreateEventResult {
  response: CreateEventResponse;
  replayed: boolean;
  status: 200 | 202;
}

export const AttemptSchema = z.object({
  id: z.uuid(),
  delivery_id: z.uuid(),
  attempt_no: z.number().int().positive(),
  started_at: z.iso.datetime({ offset: true }),
  duration_ms: z.number().int().nonnegative(),
  http_status: z.number().int().nullable(),
  error_class: ErrorClassSchema,
  error_detail: z.string().nullable(),
  response_snippet: z.string().nullable(),
  next_retry_at: z.iso.datetime({ offset: true }).nullable(),
});
export type Attempt = z.infer<typeof AttemptSchema>;

export const StatsResponseSchema = z.object({
  deliveries: DeliveryCountsSchema,
  oldest_pending_age_secs: z.number().int().nonnegative().nullable(),
});
export type StatsResponse = z.infer<typeof StatsResponseSchema>;

export const BulkReplayRequestSchema = z.object({
  endpoint_id: z.uuid().optional(),
  event_id: z.uuid().optional(),
  created_since: z.iso.datetime({ offset: true }).optional(),
});
export type BulkReplayRequest = z.infer<typeof BulkReplayRequestSchema>;

export const BulkReplayResponseSchema = z.object({
  replayed: z.number().int().nonnegative(),
});
export type BulkReplayResponse = z.infer<typeof BulkReplayResponseSchema>;

export function paginatedResponseSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    data: z.array(itemSchema),
    next_cursor: z.string().nullable(),
  });
}

export const EndpointListResponseSchema = paginatedResponseSchema(EndpointSchema);
export type EndpointListResponse = z.infer<typeof EndpointListResponseSchema>;

export const EventListResponseSchema = paginatedResponseSchema(EventListItemSchema);
export type EventListResponse = z.infer<typeof EventListResponseSchema>;

export const DeliveryListResponseSchema = paginatedResponseSchema(DeliverySchema);
export type DeliveryListResponse = z.infer<typeof DeliveryListResponseSchema>;

export const AttemptListResponseSchema = z.object({
  data: z.array(AttemptSchema),
});
export type AttemptListResponse = z.infer<typeof AttemptListResponseSchema>;

export interface PaginationParams {
  limit?: number;
  cursor?: string;
}

export interface DeliveryListParams extends PaginationParams {
  event_id?: string;
  endpoint_id?: string;
  state?: DeliveryState;
}

export const ERROR_CLASS_EXPLANATIONS: Record<ErrorClass, string> = {
  none: 'Delivered.',
  dns: 'The hostname could not be resolved.',
  connect: 'Could not connect (refused or unreachable).',
  tls: 'TLS/certificate handshake failed.',
  timeout: 'The endpoint did not respond in time.',
  http_4xx: 'The endpoint rejected the request (client error).',
  http_5xx: 'The endpoint failed (server error).',
  blocked: 'Blocked by SSRF egress policy.',
  other: 'Unexpected error; see the response snippet.',
};

export const SseDeliveryUpdatedSchema = z.object({
  delivery: DeliverySchema,
});

export const SseAttemptCreatedSchema = z.object({
  delivery_id: z.uuid(),
  attempt: AttemptSchema,
});

export const SseEndpointCircuitSchema = z.object({
  endpoint_id: z.uuid(),
  circuit: EndpointCircuitSchema,
});

export const SseEventCreatedSchema = z.object({
  event: EventSchema,
});

export const SseResyncSchema = z.object({});

export const SseEventNameSchema = z.enum([
  'delivery.updated',
  'attempt.created',
  'endpoint.circuit',
  'event.created',
  'resync',
]);
export type SseEventName = z.infer<typeof SseEventNameSchema>;

export type SseStreamEvent =
  | { type: 'delivery.updated'; delivery: Delivery }
  | { type: 'attempt.created'; delivery_id: string; attempt: Attempt }
  | { type: 'endpoint.circuit'; endpoint_id: string; circuit: EndpointCircuit }
  | { type: 'event.created'; event: Event }
  | { type: 'resync' };

export class ApiHttpError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details: ApiErrorDetail[];
  readonly retryAfterSecs?: number;
  readonly rateLimit?: RateLimitInfo;

  constructor(
    status: number,
    code: ApiErrorCode,
    message: string,
    details: ApiErrorDetail[] = [],
    retryAfterSecs?: number,
    rateLimit?: RateLimitInfo,
  ) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterSecs = retryAfterSecs;
    this.rateLimit = rateLimit;
  }
}

export class ContractDriftError extends Error {
  readonly endpoint: string;
  readonly issues: z.ZodIssue[];

  constructor(endpoint: string, issues: z.ZodIssue[]) {
    const summary = issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    super(`API contract drift at ${endpoint}: ${summary}`);
    this.name = 'ContractDriftError';
    this.endpoint = endpoint;
    this.issues = issues;
  }
}
