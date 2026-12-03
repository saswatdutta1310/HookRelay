import {
  ApiHttpError,
  type ApiErrorDetail,
  type Attempt,
  type AttemptListResponse,
  type CreateEndpointRequest,
  type CreateEndpointResponse,
  type CreateEventRequest,
  type CreateEventResponse,
  type Delivery,
  type DeliveryListParams,
  type DeliveryListResponse,
  type Endpoint,
  type EndpointListResponse,
  type ErrorClass,
  type Event,
  type EventListItem,
  type EventListResponse,
  type HealthzResponse,
  type PaginationParams,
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
}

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
  const ev7Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7';
  const ev8Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8';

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
    {
      id: ev7Id,
      type: 'order.created',
      data: {
        order_id: 'ord_9030',
        amount_cents: 3200,
        currency: 'USD',
        customer_id: 'cus_104',
      },
      created_at: '2026-12-02T12:02:00Z',
    },
    {
      id: ev8Id,
      type: 'order.created',
      data: {
        order_id: 'ord_9021',
        amount_cents: 5400,
        currency: 'USD',
        customer_id: 'cus_088',
      },
      created_at: '2026-12-02T11:58:00Z',
    },
  ];

  const del1Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const del2Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
  const del3Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3';
  const del4Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';
  const del5Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5';
  const del6Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd6';
  const del7Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd7';

  const historicalDeliveries: Array<{
    id: string;
    eventId: string;
    endpoint: Endpoint;
    state: 'succeeded' | 'failed';
    httpStatus: number | null;
    errorClass: ErrorClass;
    durationMs: number;
    createdAt: string;
    snippet: string | null;
  }> = [
    {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd8',
      eventId: ev4Id,
      endpoint: endpoints[0],
      state: 'succeeded',
      httpStatus: 200,
      errorClass: 'none',
      durationMs: 63,
      createdAt: '2026-12-02T12:14:00Z',
      snippet: '{"status":"accepted","order_id":"ord_9039"}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd9',
      eventId: ev4Id,
      endpoint: endpoints[1],
      state: 'succeeded',
      httpStatus: 202,
      errorClass: 'none',
      durationMs: 49,
      createdAt: '2026-12-02T12:14:00Z',
      snippet: '{"queued":true}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd10',
      eventId: ev4Id,
      endpoint: endpoints[2],
      state: 'failed',
      httpStatus: 422,
      errorClass: 'http_4xx',
      durationMs: 118,
      createdAt: '2026-12-02T12:14:00Z',
      snippet: '{"error":"unsupported_currency","currency":"EUR"}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd11',
      eventId: ev4Id,
      endpoint: endpoints[3],
      state: 'failed',
      httpStatus: null,
      errorClass: 'tls',
      durationMs: 81,
      createdAt: '2026-12-02T12:14:00Z',
      snippet: null,
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd12',
      eventId: ev5Id,
      endpoint: endpoints[0],
      state: 'succeeded',
      httpStatus: 200,
      errorClass: 'none',
      durationMs: 58,
      createdAt: '2026-12-02T12:10:00Z',
      snippet: '{"status":"updated","order_id":"ord_9035"}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd13',
      eventId: ev5Id,
      endpoint: endpoints[1],
      state: 'succeeded',
      httpStatus: 200,
      errorClass: 'none',
      durationMs: 44,
      createdAt: '2026-12-02T12:10:00Z',
      snippet: '{"archived":true}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd14',
      eventId: ev6Id,
      endpoint: endpoints[1],
      state: 'succeeded',
      httpStatus: 200,
      errorClass: 'none',
      durationMs: 52,
      createdAt: '2026-12-02T12:06:00Z',
      snippet: '{"archived":true}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd15',
      eventId: ev6Id,
      endpoint: endpoints[2],
      state: 'failed',
      httpStatus: null,
      errorClass: 'connect',
      durationMs: 19,
      createdAt: '2026-12-02T12:06:00Z',
      snippet: null,
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd16',
      eventId: ev7Id,
      endpoint: endpoints[0],
      state: 'succeeded',
      httpStatus: 200,
      errorClass: 'none',
      durationMs: 71,
      createdAt: '2026-12-02T12:02:00Z',
      snippet: '{"status":"accepted","order_id":"ord_9030"}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd17',
      eventId: ev7Id,
      endpoint: endpoints[1],
      state: 'succeeded',
      httpStatus: 202,
      errorClass: 'none',
      durationMs: 39,
      createdAt: '2026-12-02T12:02:00Z',
      snippet: '{"queued":true}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd18',
      eventId: ev7Id,
      endpoint: endpoints[2],
      state: 'failed',
      httpStatus: 502,
      errorClass: 'http_5xx',
      durationMs: 194,
      createdAt: '2026-12-02T12:02:00Z',
      snippet: '502 Bad Gateway: upstream worker restarted',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd19',
      eventId: ev7Id,
      endpoint: endpoints[3],
      state: 'failed',
      httpStatus: null,
      errorClass: 'dns',
      durationMs: 36,
      createdAt: '2026-12-02T12:02:00Z',
      snippet: null,
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd20',
      eventId: ev8Id,
      endpoint: endpoints[0],
      state: 'succeeded',
      httpStatus: 201,
      errorClass: 'none',
      durationMs: 88,
      createdAt: '2026-12-02T11:58:00Z',
      snippet: '{"status":"created","order_id":"ord_9021"}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd21',
      eventId: ev8Id,
      endpoint: endpoints[1],
      state: 'succeeded',
      httpStatus: 200,
      errorClass: 'none',
      durationMs: 47,
      createdAt: '2026-12-02T11:58:00Z',
      snippet: '{"archived":true}',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd22',
      eventId: ev8Id,
      endpoint: endpoints[2],
      state: 'failed',
      httpStatus: 302,
      errorClass: 'other',
      durationMs: 95,
      createdAt: '2026-12-02T11:58:00Z',
      snippet: 'HTTP 302 redirect returned (redirects disabled)',
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd23',
      eventId: ev8Id,
      endpoint: endpoints[3],
      state: 'failed',
      httpStatus: null,
      errorClass: 'timeout',
      durationMs: 3004,
      createdAt: '2026-12-02T11:58:00Z',
      snippet: null,
    },
  ];

  const deliveries: Delivery[] = [
    {
      id: del1Id,
      event_id: ev1Id,
      endpoint_id: epOrdersId,
      endpoint_url: endpoints[0].url,
      state: 'succeeded',
      attempt_count: 1,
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
      state: 'succeeded',
      attempt_count: 1,
      last_http_status: 202,
      last_error_class: 'none',
      last_duration_ms: 54,
      created_at: '2026-12-02T12:28:00Z',
      updated_at: '2026-12-02T12:28:00Z',
    },
    {
      id: del3Id,
      event_id: ev1Id,
      endpoint_id: epBillingFailId,
      endpoint_url: endpoints[2].url,
      state: 'failed',
      attempt_count: 1,
      last_http_status: 503,
      last_error_class: 'http_5xx',
      last_duration_ms: 245,
      created_at: '2026-12-02T12:28:00Z',
      updated_at: '2026-12-02T12:28:00Z',
    },
    {
      id: del4Id,
      event_id: ev1Id,
      endpoint_id: epTimeoutId,
      endpoint_url: endpoints[3].url,
      state: 'failed',
      attempt_count: 1,
      last_http_status: null,
      last_error_class: 'timeout',
      last_duration_ms: 3008,
      created_at: '2026-12-02T12:28:00Z',
      updated_at: '2026-12-02T12:28:03Z',
    },
    {
      id: del5Id,
      event_id: ev2Id,
      endpoint_id: epAuditId,
      endpoint_url: endpoints[1].url,
      state: 'succeeded',
      attempt_count: 1,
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
      state: 'failed',
      attempt_count: 1,
      last_http_status: 503,
      last_error_class: 'http_5xx',
      last_duration_ms: 212,
      created_at: '2026-12-02T12:22:00Z',
      updated_at: '2026-12-02T12:22:00Z',
    },
    {
      id: del7Id,
      event_id: ev3Id,
      endpoint_id: epAuditId,
      endpoint_url: endpoints[1].url,
      state: 'succeeded',
      attempt_count: 1,
      last_http_status: 204,
      last_error_class: 'none',
      last_duration_ms: 48,
      created_at: '2026-12-02T12:18:00Z',
      updated_at: '2026-12-02T12:18:00Z',
    },
    ...historicalDeliveries.map((item) => ({
      id: item.id,
      event_id: item.eventId,
      endpoint_id: item.endpoint.id,
      endpoint_url: item.endpoint.url,
      state: item.state,
      attempt_count: 1,
      last_http_status: item.httpStatus,
      last_error_class: item.errorClass,
      last_duration_ms: item.durationMs,
      created_at: item.createdAt,
      updated_at: item.createdAt,
    })),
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
        },
      ],
    ],
    [
      del2Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
          delivery_id: del2Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:28:00Z',
          duration_ms: 54,
          http_status: 202,
          error_class: 'none',
          response_snippet: '{"queued":true}',
        },
      ],
    ],
    [
      del3Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3',
          delivery_id: del3Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:28:00Z',
          duration_ms: 245,
          http_status: 503,
          error_class: 'http_5xx',
          response_snippet: '{"error":"service_unavailable","detail":"postgres connection pool exhausted"}',
        },
      ],
    ],
    [
      del4Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4',
          delivery_id: del4Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:28:00Z',
          duration_ms: 3008,
          http_status: null,
          error_class: 'timeout',
          response_snippet: null,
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
        },
      ],
    ],
    [
      del6Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee6',
          delivery_id: del6Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:22:00Z',
          duration_ms: 212,
          http_status: 503,
          error_class: 'http_5xx',
          response_snippet: 'upstream billing worker crashed while handling inv_4410',
        },
      ],
    ],
    [
      del7Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee7',
          delivery_id: del7Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:18:00Z',
          duration_ms: 48,
          http_status: 204,
          error_class: 'none',
          response_snippet: null,
        },
      ],
    ],
    ...historicalDeliveries.map((item, idx): [string, Attempt[]] => [
      item.id,
      [
        {
          id: `eeeeeeee-eeee-4eee-8eee-eeeeeeeeee${String(idx + 8).padStart(2, '0')}`,
          delivery_id: item.id,
          attempt_no: 1,
          started_at: item.createdAt,
          duration_ms: item.durationMs,
          http_status: item.httpStatus,
          error_class: item.errorClass,
          response_snippet: item.snippet,
        },
      ],
    ]),
  ]);

  return { endpoints, events, deliveries, attemptsByDelivery };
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

export const mockApi = {
  async getHealthz(): Promise<HealthzResponse> {
    return { status: 'ok' };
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
      let succeeded = 0;
      let failed = 0;
      for (const delivery of matchingDeliveries) {
        if (delivery.state === 'succeeded') succeeded += 1;
        else failed += 1;
      }
      return {
        ...event,
        delivery_counts: { succeeded, failed },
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

  async createEvent(input: CreateEventRequest): Promise<CreateEventResponse> {
    validateEventInput(input);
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
      const outcome = simulateDeliveryOutcome(ep.url);
      const deliveryId = makeUuid();
      const finishedAt = new Date(Date.now() + outcome.durationMs).toISOString();
      const state = outcome.errorClass === 'none' ? 'succeeded' : 'failed';

      const attempt: Attempt = {
        id: makeUuid(),
        delivery_id: deliveryId,
        attempt_no: 1,
        started_at: now,
        duration_ms: outcome.durationMs,
        http_status: outcome.httpStatus,
        error_class: outcome.errorClass,
        response_snippet: outcome.snippet ? outcome.snippet.slice(0, 2048) : null,
      };
      store.attemptsByDelivery.set(deliveryId, [attempt]);

      return {
        id: deliveryId,
        event_id: event.id,
        endpoint_id: ep.id,
        endpoint_url: ep.url,
        state,
        attempt_count: 1,
        last_http_status: outcome.httpStatus,
        last_error_class: outcome.errorClass,
        last_duration_ms: outcome.durationMs,
        created_at: now,
        updated_at: finishedAt,
      };
    });

    store.events = [event, ...store.events];
    store.deliveries = [...newDeliveries, ...store.deliveries];

    return { event, deliveries: newDeliveries };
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
};
