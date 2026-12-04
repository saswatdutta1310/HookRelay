import {
  ApiHttpError,
  type ApiErrorDetail,
  type Attempt,
  type AttemptListResponse,
  type BulkReplayRequest,
  type BulkReplayResponse,
  type CreateEndpointRequest,
  type CreateEndpointResponse,
  type CreateEventRequest,
  type CreateEventResult,
  type Delivery,
  type DeliveryCounts,
  type DeliveryListParams,
  type DeliveryListResponse,
  type DeliveryState,
  type Endpoint,
  type EndpointListResponse,
  type ErrorClass,
  type Event,
  type EventListItem,
  type EventListResponse,
  type HealthzResponse,
  type PaginationParams,
  type StatsResponse,
} from './types';
import {
  validateCreateEndpointInput,
  validateEventDataObject,
  validateEventTypeValue,
} from './validation';

interface MockState {
  endpoints: Endpoint[];
  events: Event[];
  deliveries: Delivery[];
  attemptsByDelivery: Map<string, Attempt[]>;
  idempotencyByKey: Map<string, { hash: string; eventId: string }>;
}

const DEFAULT_MAX_ATTEMPTS = 8;

function makeUuid(): string {
  return crypto.randomUUID();
}

function generateSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return `whsec_${btoa(binary)}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function encodeCursor(offset: number): string {
  return btoa(JSON.stringify({ offset }));
}

function decodeCursor(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(atob(cursor)) as { offset?: unknown };
    if (typeof parsed.offset === 'number' && Number.isInteger(parsed.offset) && parsed.offset >= 0) {
      return parsed.offset;
    }
  } catch {
    throw new ApiHttpError(400, 'bad_request', 'Invalid pagination cursor.');
  }
  throw new ApiHttpError(400, 'bad_request', 'Invalid pagination cursor.');
}

function clampLimit(limit?: number): number {
  if (limit === undefined) return 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new ApiHttpError(422, 'validation_error', 'Invalid limit parameter.', [
      { field: 'limit', message: 'limit must be an integer between 1 and 200' },
    ]);
  }
  return limit;
}

function paginate<T>(items: T[], params?: PaginationParams): { data: T[]; next_cursor: string | null } {
  const limit = clampLimit(params?.limit);
  const offset = decodeCursor(params?.cursor);
  const slice = items.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  return {
    data: slice,
    next_cursor: nextOffset < items.length ? encodeCursor(nextOffset) : null,
  };
}

function simulateDeliveryOutcome(url: string): {
  errorClass: ErrorClass;
  httpStatus: number | null;
  durationMs: number;
  snippet: string | null;
} {
  const lower = url.toLowerCase();
  if (lower.includes('timeout')) {
    return {
      errorClass: 'timeout',
      httpStatus: null,
      durationMs: 3012,
      snippet: null,
    };
  }
  if (lower.includes('dns')) {
    return {
      errorClass: 'dns',
      httpStatus: null,
      durationMs: 42,
      snippet: null,
    };
  }
  if (lower.includes('tls') || lower.includes('bad-cert')) {
    return {
      errorClass: 'tls',
      httpStatus: null,
      durationMs: 68,
      snippet: null,
    };
  }
  if (lower.includes('refused') || lower.includes('connect')) {
    return {
      errorClass: 'connect',
      httpStatus: null,
      durationMs: 19,
      snippet: null,
    };
  }
  if (lower.includes('404') || lower.includes('400') || lower.includes('4xx') || lower.includes('reject')) {
    return {
      errorClass: 'http_4xx',
      httpStatus: 400,
      durationMs: 114,
      snippet: '{"error":"invalid_signature_or_payload","code":"rejected"}',
    };
  }
  if (lower.includes('500') || lower.includes('502') || lower.includes('503') || lower.includes('fail')) {
    return {
      errorClass: 'http_5xx',
      httpStatus: 503,
      durationMs: 245,
      snippet: 'upstream service unavailable: postgres pool exhausted',
    };
  }
  return {
    errorClass: 'none',
    httpStatus: 200,
    durationMs: 84,
    snippet: '{"received":true}',
  };
}

function createInitialState(): MockState {
  const epOrdersId = '11111111-1111-4111-8111-111111111111';
  const epAuditId = '22222222-2222-4222-8222-222222222222';
  const epBillingFailId = '33333333-3333-4333-8333-333333333333';
  const epTimeoutId = '44444444-4444-4444-8444-444444444444';
  const epPausedId = '55555555-5555-4555-8555-555555555555';

  const endpoints: Endpoint[] = [
    {
      id: epOrdersId,
      url: 'https://orders.internal.example/webhooks/hookrelay',
      description: 'Order fulfillment worker',
      event_types: ['order.created', 'order.updated'],
      status: 'active',
      timeout_ms: 10000,
      created_at: '2026-12-02T12:15:00Z',
    },
    {
      id: epAuditId,
      url: 'https://audit-sink.example/events',
      description: 'Catch-all compliance archive',
      event_types: [],
      status: 'active',
      timeout_ms: 5000,
      created_at: '2026-12-02T12:10:00Z',
    },
    {
      id: epBillingFailId,
      url: 'https://billing-fail-503.example/hooks',
      description: 'Billing ledger (simulating 5xx)',
      event_types: ['invoice.paid', 'order.created'],
      status: 'active',
      timeout_ms: 8000,
      created_at: '2026-12-02T12:05:00Z',
    },
    {
      id: epTimeoutId,
      url: 'https://slow-timeout.example/ingest',
      description: 'Legacy ERP bridge (simulating timeout)',
      event_types: ['order.created'],
      status: 'active',
      timeout_ms: 3000,
      created_at: '2026-12-02T12:00:00Z',
    },
    {
      id: epPausedId,
      url: 'https://analytics-paused.example/v1/hook',
      description: 'Paused analytics stream (excluded from fan-out)',
      event_types: [],
      status: 'paused',
      timeout_ms: 10000,
      created_at: '2026-12-02T11:50:00Z',
    },
  ];

  const ev1Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const ev2Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const ev3Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
  const ev4Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
  const ev5Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5';
  const ev6Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6';

  const events: Event[] = [
    {
      id: ev1Id,
      type: 'order.created',
      data: {
        order_id: 'ord_9042',
        amount_cents: 14900,
        currency: 'USD',
        customer_id: 'cus_381',
      },
      created_at: '2026-12-02T12:28:00Z',
    },
    {
      id: ev2Id,
      type: 'invoice.paid',
      data: {
        invoice_id: 'inv_4410',
        total_cents: 4900,
        paid_at: '2026-12-02T12:22:00Z',
      },
      created_at: '2026-12-02T12:22:00Z',
    },
    {
      id: ev3Id,
      type: 'user.invited',
      data: {
        user_id: 'usr_108',
        role: 'operator',
      },
      created_at: '2026-12-02T12:18:00Z',
    },
    {
      id: ev4Id,
      type: 'order.created',
      data: {
        order_id: 'ord_9039',
        amount_cents: 8200,
        currency: 'EUR',
        customer_id: 'cus_219',
      },
      created_at: '2026-12-02T12:14:00Z',
    },
    {
      id: ev5Id,
      type: 'order.updated',
      data: {
        order_id: 'ord_9035',
        status: 'packed',
      },
      created_at: '2026-12-02T12:10:00Z',
    },
    {
      id: ev6Id,
      type: 'invoice.paid',
      data: {
        invoice_id: 'inv_4402',
        total_cents: 12900,
        paid_at: '2026-12-02T12:06:00Z',
      },
      created_at: '2026-12-02T12:06:00Z',
    },
  ];

  const del1Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const del2Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
  const del3Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3';
  const del4Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';
  const del5Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5';
  const del6Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd6';
  const del7Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd7';

  const deliveries: Delivery[] = [
    {
      id: del1Id,
      event_id: ev1Id,
      endpoint_id: epOrdersId,
      endpoint_url: endpoints[0].url,
      state: 'succeeded',
      attempt_count: 1,
      max_attempts: 8,
      next_attempt_at: null,
      last_http_status: 200,
      last_error_class: 'none',
      last_duration_ms: 76,
      created_at: '2026-12-02T12:28:00Z',
      updated_at: '2026-12-02T12:28:00Z',
    },
    {
      id: del2Id,
      event_id: ev1Id,
      endpoint_id: epAuditId,
      endpoint_url: endpoints[1].url,
      state: 'delivering',
      attempt_count: 0,
      max_attempts: 8,
      next_attempt_at: '2026-12-02T12:28:00Z',
      last_http_status: null,
      last_error_class: null,
      last_duration_ms: null,
      created_at: '2026-12-02T12:28:00Z',
      updated_at: '2026-12-02T12:28:01Z',
    },
    {
      id: del3Id,
      event_id: ev1Id,
      endpoint_id: epBillingFailId,
      endpoint_url: endpoints[2].url,
      state: 'retrying',
      attempt_count: 3,
      max_attempts: 8,
      next_attempt_at: '2026-12-02T12:34:12Z',
      last_http_status: 503,
      last_error_class: 'http_5xx',
      last_duration_ms: 245,
      created_at: '2026-12-02T12:28:00Z',
      updated_at: '2026-12-02T12:30:10Z',
    },
    {
      id: del4Id,
      event_id: ev1Id,
      endpoint_id: epTimeoutId,
      endpoint_url: endpoints[3].url,
      state: 'dead',
      attempt_count: 8,
      max_attempts: 8,
      next_attempt_at: null,
      last_http_status: null,
      last_error_class: 'timeout',
      last_duration_ms: 3008,
      created_at: '2026-12-02T12:28:00Z',
      updated_at: '2026-12-03T08:15:00Z',
    },
    {
      id: del5Id,
      event_id: ev2Id,
      endpoint_id: epAuditId,
      endpoint_url: endpoints[1].url,
      state: 'succeeded',
      attempt_count: 1,
      max_attempts: 8,
      next_attempt_at: null,
      last_http_status: 200,
      last_error_class: 'none',
      last_duration_ms: 61,
      created_at: '2026-12-02T12:22:00Z',
      updated_at: '2026-12-02T12:22:00Z',
    },
    {
      id: del6Id,
      event_id: ev2Id,
      endpoint_id: epBillingFailId,
      endpoint_url: endpoints[2].url,
      state: 'dead',
      attempt_count: 8,
      max_attempts: 8,
      next_attempt_at: null,
      last_http_status: 503,
      last_error_class: 'http_5xx',
      last_duration_ms: 212,
      created_at: '2026-12-02T12:22:00Z',
      updated_at: '2026-12-03T08:10:00Z',
    },
    {
      id: del7Id,
      event_id: ev3Id,
      endpoint_id: epAuditId,
      endpoint_url: endpoints[1].url,
      state: 'pending',
      attempt_count: 0,
      max_attempts: 8,
      next_attempt_at: '2026-12-02T12:18:00Z',
      last_http_status: null,
      last_error_class: null,
      last_duration_ms: null,
      created_at: '2026-12-02T12:18:00Z',
      updated_at: '2026-12-02T12:18:00Z',
    },
  ];

  const attemptsByDelivery = new Map<string, Attempt[]>([
    [
      del1Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
          delivery_id: del1Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:28:00Z',
          duration_ms: 76,
          http_status: 200,
          error_class: 'none',
          response_snippet: '{"status":"accepted","order_id":"ord_9042"}',
          next_retry_at: null,
        },
      ],
    ],
    [
      del3Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee31',
          delivery_id: del3Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:28:00Z',
          duration_ms: 210,
          http_status: 503,
          error_class: 'http_5xx',
          response_snippet: '{"error":"service_unavailable"}',
          next_retry_at: '2026-12-02T12:28:08Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee32',
          delivery_id: del3Id,
          attempt_no: 2,
          started_at: '2026-12-02T12:28:08Z',
          duration_ms: 198,
          http_status: 503,
          error_class: 'http_5xx',
          response_snippet: '{"error":"service_unavailable"}',
          next_retry_at: '2026-12-02T12:30:10Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee33',
          delivery_id: del3Id,
          attempt_no: 3,
          started_at: '2026-12-02T12:30:10Z',
          duration_ms: 245,
          http_status: 503,
          error_class: 'http_5xx',
          response_snippet: '{"error":"service_unavailable","detail":"postgres connection pool exhausted"}',
          next_retry_at: '2026-12-02T12:34:12Z',
        },
      ],
    ],
    [
      del4Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee41',
          delivery_id: del4Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:28:00Z',
          duration_ms: 3008,
          http_status: null,
          error_class: 'timeout',
          response_snippet: 'Request timed out after 3000 ms',
          next_retry_at: '2026-12-02T12:28:09Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee48',
          delivery_id: del4Id,
          attempt_no: 8,
          started_at: '2026-12-03T08:14:57Z',
          duration_ms: 3008,
          http_status: null,
          error_class: 'timeout',
          response_snippet: 'Request timed out after 3000 ms',
          next_retry_at: null,
        },
      ],
    ],
    [
      del5Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5',
          delivery_id: del5Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:22:00Z',
          duration_ms: 61,
          http_status: 200,
          error_class: 'none',
          response_snippet: '{"archived":true}',
          next_retry_at: null,
        },
      ],
    ],
    [
      del6Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee6',
          delivery_id: del6Id,
          attempt_no: 8,
          started_at: '2026-12-03T08:10:00Z',
          duration_ms: 212,
          http_status: 503,
          error_class: 'http_5xx',
          response_snippet: 'upstream billing worker crashed while handling inv_4410',
          next_retry_at: null,
        },
      ],
    ],
  ]);

  return {
    endpoints,
    events,
    deliveries,
    attemptsByDelivery,
    idempotencyByKey: new Map(),
  };
}

let store: MockState = createInitialState();

export function resetMockStore(): void {
  store = createInitialState();
}

function validateEndpointInput(input: CreateEndpointRequest): void {
  const details = validateCreateEndpointInput(input);
  if (details.length > 0) {
    throw new ApiHttpError(422, 'validation_error', 'Endpoint validation failed.', details);
  }
}

function validateEventInput(input: CreateEventRequest): void {
  const details: ApiErrorDetail[] = [];

  const typeError = validateEventTypeValue(input.type ?? '');
  if (typeError) {
    details.push({ field: 'type', message: typeError });
  }

  const dataCheck = validateEventDataObject(input.data);
  if (!dataCheck.valid && dataCheck.error) {
    details.push({ field: 'data', message: dataCheck.error });
  }

  if (details.length > 0) {
    throw new ApiHttpError(422, 'validation_error', 'Event validation failed.', details);
  }
}

function executeMockAttempt(deliveryId: string): void {
  const idx = store.deliveries.findIndex((d) => d.id === deliveryId);
  if (idx === -1) return;
  const delivery = store.deliveries[idx];
  const outcome = simulateDeliveryOutcome(delivery.endpoint_url);
  const now = new Date().toISOString();
  const attemptNo = delivery.attempt_count + 1;
  const succeeded = outcome.errorClass === 'none';

  let nextState: DeliveryState;
  let nextAttemptAt: string | null = null;
  let nextRetryAt: string | null = null;

  if (succeeded) {
    nextState = 'succeeded';
  } else if (attemptNo >= delivery.max_attempts) {
    nextState = 'dead';
  } else {
    nextState = 'retrying';
    const retryIso = new Date(Date.now() + 10_000).toISOString();
    nextAttemptAt = retryIso;
    nextRetryAt = retryIso;
  }

  const attempt: Attempt = {
    id: makeUuid(),
    delivery_id: deliveryId,
    attempt_no: attemptNo,
    started_at: now,
    duration_ms: outcome.durationMs,
    http_status: outcome.httpStatus,
    error_class: outcome.errorClass,
    response_snippet: outcome.snippet ? outcome.snippet.slice(0, 2048) : null,
    next_retry_at: nextRetryAt,
  };

  const existing = store.attemptsByDelivery.get(deliveryId) ?? [];
  store.attemptsByDelivery.set(deliveryId, [...existing, attempt]);

  store.deliveries[idx] = {
    ...delivery,
    state: nextState,
    attempt_count: attemptNo,
    next_attempt_at: nextAttemptAt,
    last_http_status: outcome.httpStatus,
    last_error_class: outcome.errorClass,
    last_duration_ms: outcome.durationMs,
    updated_at: now,
  };
}

function scheduleMockWorkerAttempt(deliveryId: string): void {
  setTimeout(() => {
    executeMockAttempt(deliveryId);
  }, 450);
}

function countByState(deliveries: Delivery[]): DeliveryCounts {
  const counts: DeliveryCounts = {
    pending: 0,
    delivering: 0,
    retrying: 0,
    succeeded: 0,
    dead: 0,
  };
  for (const delivery of deliveries) {
    counts[delivery.state] += 1;
  }
  return counts;
}

export const mockApi = {
  async getHealthz(): Promise<HealthzResponse> {
    return { status: 'ok', redis: 'up' };
  },

  async listEndpoints(params?: PaginationParams): Promise<EndpointListResponse> {
    return paginate(store.endpoints, params);
  },

  async getEndpoint(id: string): Promise<Endpoint> {
    const found = store.endpoints.find((ep) => ep.id === id);
    if (!found) {
      throw new ApiHttpError(404, 'not_found', `Endpoint ${id} not found.`);
    }
    return found;
  },

  async createEndpoint(input: CreateEndpointRequest): Promise<CreateEndpointResponse> {
    validateEndpointInput(input);
    const createdAt = new Date().toISOString();
    const endpoint: Endpoint = {
      id: makeUuid(),
      url: input.url.trim(),
      description: input.description ?? '',
      event_types: input.event_types ?? [],
      status: 'active',
      timeout_ms: input.timeout_ms ?? 10000,
      created_at: createdAt,
    };
    store.endpoints = [endpoint, ...store.endpoints];
    return {
      ...endpoint,
      secret: generateSecret(),
    };
  },

  async listEvents(params?: PaginationParams): Promise<EventListResponse> {
    const items: EventListItem[] = store.events.map((event) => {
      const matchingDeliveries = store.deliveries.filter((d) => d.event_id === event.id);
      return {
        ...event,
        delivery_counts: countByState(matchingDeliveries),
      };
    });
    return paginate(items, params);
  },

  async getEvent(id: string): Promise<Event> {
    const found = store.events.find((ev) => ev.id === id);
    if (!found) {
      throw new ApiHttpError(404, 'not_found', `Event ${id} not found.`);
    }
    return found;
  },

  async createEvent(
    input: CreateEventRequest,
    options?: { idempotencyKey?: string },
  ): Promise<CreateEventResult> {
    validateEventInput(input);

    const idemKey = options?.idempotencyKey;
    const bodyHash = canonicalJson({ type: input.type, data: input.data });
    if (idemKey !== undefined) {
      if (idemKey.length === 0 || idemKey.length > 255 || !/^[\x20-\x7e]+$/.test(idemKey) || !idemKey.trim()) {
        throw new ApiHttpError(422, 'validation_error', 'Invalid Idempotency-Key header.', [
          { field: 'idempotency_key', message: 'Idempotency-Key must be 1-255 printable ASCII characters' },
        ]);
      }
      const existing = store.idempotencyByKey.get(idemKey);
      if (existing) {
        if (existing.hash !== bodyHash) {
          throw new ApiHttpError(
            409,
            'idempotency_conflict',
            'Idempotency-Key has already been used with a different request payload',
          );
        }
        const origEvent = store.events.find((e) => e.id === existing.eventId);
        if (origEvent) {
          const origDeliveries = store.deliveries.filter((d) => d.event_id === origEvent.id);
          return {
            response: { event: origEvent, deliveries: origDeliveries },
            replayed: true,
          };
        }
      }
    }

    const now = new Date().toISOString();
    const event: Event = {
      id: makeUuid(),
      type: input.type,
      data: input.data,
      created_at: now,
    };

    const matchingEndpoints = store.endpoints.filter(
      (ep) =>
        ep.status === 'active' &&
        (ep.event_types.length === 0 || ep.event_types.includes(event.type)),
    );

    const newDeliveries: Delivery[] = matchingEndpoints.map((ep) => {
      const deliveryId = makeUuid();
      scheduleMockWorkerAttempt(deliveryId);
      return {
        id: deliveryId,
        event_id: event.id,
        endpoint_id: ep.id,
        endpoint_url: ep.url,
        state: 'pending',
        attempt_count: 0,
        max_attempts: DEFAULT_MAX_ATTEMPTS,
        next_attempt_at: now,
        last_http_status: null,
        last_error_class: null,
        last_duration_ms: null,
        created_at: now,
        updated_at: now,
      };
    });

    store.events = [event, ...store.events];
    store.deliveries = [...newDeliveries, ...store.deliveries];
    if (idemKey !== undefined) {
      store.idempotencyByKey.set(idemKey, { hash: bodyHash, eventId: event.id });
    }

    return {
      response: { event, deliveries: newDeliveries },
      replayed: false,
    };
  },

  async listDeliveries(params?: DeliveryListParams): Promise<DeliveryListResponse> {
    const filtered = store.deliveries.filter((delivery) => {
      if (params?.event_id && delivery.event_id !== params.event_id) return false;
      if (params?.endpoint_id && delivery.endpoint_id !== params.endpoint_id) return false;
      if (params?.state && delivery.state !== params.state) return false;
      return true;
    });
    return paginate(filtered, params);
  },

  async getDelivery(id: string): Promise<Delivery> {
    const found = store.deliveries.find((delivery) => delivery.id === id);
    if (!found) {
      throw new ApiHttpError(404, 'not_found', `Delivery ${id} not found.`);
    }
    return found;
  },

  async listDeliveryAttempts(deliveryId: string): Promise<AttemptListResponse> {
    const delivery = store.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) {
      throw new ApiHttpError(404, 'not_found', `Delivery ${deliveryId} not found.`);
    }
    const attempts = [...(store.attemptsByDelivery.get(deliveryId) ?? [])].sort(
      (a, b) => a.attempt_no - b.attempt_no,
    );
    return { data: attempts };
  },

  async replayDelivery(deliveryId: string): Promise<Delivery> {
    const idx = store.deliveries.findIndex((d) => d.id === deliveryId);
    if (idx === -1) {
      throw new ApiHttpError(404, 'not_found', `Delivery ${deliveryId} not found.`);
    }
    const current = store.deliveries[idx];
    if (current.state !== 'dead') {
      throw new ApiHttpError(
        409,
        'invalid_state',
        `Delivery is in '${current.state}' state; only 'dead' deliveries can be replayed`,
      );
    }
    const now = new Date().toISOString();
    const updated: Delivery = {
      ...current,
      state: 'pending',
      next_attempt_at: now,
      max_attempts: current.attempt_count + DEFAULT_MAX_ATTEMPTS,
      updated_at: now,
    };
    store.deliveries[idx] = updated;
    scheduleMockWorkerAttempt(deliveryId);
    return updated;
  },

  async bulkReplayDeliveries(filter: BulkReplayRequest): Promise<BulkReplayResponse> {
    const now = new Date().toISOString();
    const sinceMs = filter.created_since ? Date.parse(filter.created_since) : null;
    let replayed = 0;

    store.deliveries = store.deliveries.map((d) => {
      if (replayed >= 1000 || d.state !== 'dead') return d;
      if (filter.endpoint_id && d.endpoint_id !== filter.endpoint_id) return d;
      if (filter.event_id && d.event_id !== filter.event_id) return d;
      if (sinceMs !== null && Date.parse(d.created_at) < sinceMs) return d;
      replayed += 1;
      scheduleMockWorkerAttempt(d.id);
      return {
        ...d,
        state: 'pending',
        next_attempt_at: now,
        max_attempts: d.attempt_count + DEFAULT_MAX_ATTEMPTS,
        updated_at: now,
      };
    });

    return { replayed };
  },

  async getStats(): Promise<StatsResponse> {
    const counts = countByState(store.deliveries);
    const pendingTimes = store.deliveries
      .filter((d) => d.state === 'pending')
      .map((d) => Date.parse(d.created_at))
      .filter((ms) => !Number.isNaN(ms));

    const oldest_pending_age_secs =
      pendingTimes.length === 0
        ? null
        : Math.max(0, Math.floor((Date.now() - Math.min(...pendingTimes)) / 1000));

    return {
      deliveries: counts,
      oldest_pending_age_secs,
    };
  },
};
