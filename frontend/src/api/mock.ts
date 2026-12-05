import {
  ApiHttpError,
  BulkReplayRequestSchema,
  EVENT_TYPE_REGEX,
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
  type EndpointCircuit,
  type EndpointListResponse,
  type ErrorClass,
  type Event,
  type EventListItem,
  type EventListResponse,
  type HealthzResponse,
  type PaginationParams,
  type ResolvedIpVerdict,
  type RotateSecretResponse,
  type SsrfCategory,
  type SsrfCheckResponse,
  type StatsResponse,
} from './types';
import {
  validateCreateEndpointInput,
  validateEventDataObject,
} from './validation';

export type MockFailureMode = 'auto' | 'succeed' | 'fail' | 'fail_then_succeed' | 'flaky';

export interface MockFailureRule {
  mode: MockFailureMode;
  errorClass?: Exclude<ErrorClass, 'none'>;
  httpStatus?: number | null;
  durationMs?: number;
  responseSnippet?: string | null;
  /** Number of failed attempts before succeeding when `mode === 'fail_then_succeed'`. */
  failAttempts?: number;
  /** Failure probability in `[0, 1]` when `mode === 'flaky'`. */
  failureRate?: number;
}

export interface MockTimingConfig {
  /** Delay before a pending delivery is claimed into `delivering` (ms). */
  dispatchDelayMs: number;
  /** Simulated in-flight HTTP duration in `delivering` state (ms). */
  attemptDurationMs: number;
  /** Upper-bound retry schedule per failed attempt (ms), mirroring bounded backoff. */
  retryScheduleMs: number[];
  /** Apply full jitter to retry delays when true. */
  jitter: boolean;
  /** Default max_attempts assigned on event creation and added on replay. */
  maxAttempts: number;
}

export interface MockBehaviorConfig {
  defaultRule: MockFailureRule;
  byEndpointId: Record<string, MockFailureRule>;
  byUrlPattern: Array<{ pattern: string; rule: MockFailureRule }>;
  timing: MockTimingConfig;
}

interface MockState {
  endpoints: Endpoint[];
  events: Event[];
  deliveries: Delivery[];
  attemptsByDelivery: Map<string, Attempt[]>;
  idempotencyByKey: Map<string, { hash: string; eventId: string }>;
  cycleAttemptsByDelivery: Map<string, number>;
  activeTimers: Set<ReturnType<typeof setTimeout>>;
}

const DEFAULT_MAX_ATTEMPTS = 8;

const DEFAULT_TIMING_CONFIG: MockTimingConfig = {
  dispatchDelayMs: 120,
  attemptDurationMs: 220,
  retryScheduleMs: [1500, 3000, 6000, 12000, 20000, 30000, 45000],
  jitter: true,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
};

function createDefaultBehaviorConfig(): MockBehaviorConfig {
  return {
    defaultRule: { mode: 'auto' },
    byEndpointId: {},
    byUrlPattern: [],
    timing: {
      ...DEFAULT_TIMING_CONFIG,
      retryScheduleMs: [...DEFAULT_TIMING_CONFIG.retryScheduleMs],
    },
  };
}

let behaviorConfig: MockBehaviorConfig = createDefaultBehaviorConfig();

export function setMockFailureConfig(partial: Partial<MockBehaviorConfig>): void {
  behaviorConfig = {
    defaultRule: partial.defaultRule ? { ...partial.defaultRule } : behaviorConfig.defaultRule,
    byEndpointId: partial.byEndpointId
      ? { ...partial.byEndpointId }
      : { ...behaviorConfig.byEndpointId },
    byUrlPattern: partial.byUrlPattern
      ? partial.byUrlPattern.map((entry) => ({
          pattern: entry.pattern,
          rule: { ...entry.rule },
        }))
      : [...behaviorConfig.byUrlPattern],
    timing: partial.timing
      ? {
          ...behaviorConfig.timing,
          ...partial.timing,
          retryScheduleMs: partial.timing.retryScheduleMs
            ? [...partial.timing.retryScheduleMs]
            : [...behaviorConfig.timing.retryScheduleMs],
        }
      : behaviorConfig.timing,
  };
}

export function setMockGlobalFailureRule(rule: MockFailureRule): void {
  behaviorConfig = {
    ...behaviorConfig,
    defaultRule: { ...rule },
  };
}

export function setMockEndpointRule(endpointId: string, rule: MockFailureRule | null): void {
  const nextByEndpoint = { ...behaviorConfig.byEndpointId };
  if (rule === null) {
    delete nextByEndpoint[endpointId];
  } else {
    nextByEndpoint[endpointId] = { ...rule };
  }
  behaviorConfig = {
    ...behaviorConfig,
    byEndpointId: nextByEndpoint,
  };
}

export function setMockTiming(partial: Partial<MockTimingConfig>): void {
  setMockFailureConfig({ timing: { ...behaviorConfig.timing, ...partial } });
}

export function getMockBehaviorConfig(): MockBehaviorConfig {
  return {
    defaultRule: { ...behaviorConfig.defaultRule },
    byEndpointId: { ...behaviorConfig.byEndpointId },
    byUrlPattern: behaviorConfig.byUrlPattern.map((entry) => ({
      pattern: entry.pattern,
      rule: { ...entry.rule },
    })),
    timing: {
      ...behaviorConfig.timing,
      retryScheduleMs: [...behaviorConfig.timing.retryScheduleMs],
    },
  };
}

export function resetMockBehaviorConfig(): void {
  behaviorConfig = createDefaultBehaviorConfig();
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

interface SimulatedOutcome {
  errorClass: ErrorClass;
  errorDetail: string | null;
  httpStatus: number | null;
  durationMs: number;
  snippet: string | null;
}

function defaultFailureOutcome(
  errorClass: Exclude<ErrorClass, 'none'>,
  rule?: MockFailureRule,
): SimulatedOutcome {
  switch (errorClass) {
    case 'blocked':
      return {
        errorClass: 'blocked',
        errorDetail: rule?.responseSnippet ?? 'Blocked by SSRF egress policy',
        httpStatus: null,
        durationMs: rule?.durationMs ?? 2,
        snippet: null,
      };
    case 'timeout':
      return {
        errorClass: 'timeout',
        errorDetail: null,
        httpStatus: rule?.httpStatus ?? null,
        durationMs: rule?.durationMs ?? 3012,
        snippet: rule?.responseSnippet ?? null,
      };
    case 'dns':
      return {
        errorClass: 'dns',
        errorDetail: null,
        httpStatus: rule?.httpStatus ?? null,
        durationMs: rule?.durationMs ?? 42,
        snippet: rule?.responseSnippet ?? null,
      };
    case 'tls':
      return {
        errorClass: 'tls',
        errorDetail: null,
        httpStatus: rule?.httpStatus ?? null,
        durationMs: rule?.durationMs ?? 68,
        snippet: rule?.responseSnippet ?? null,
      };
    case 'connect':
      return {
        errorClass: 'connect',
        errorDetail: null,
        httpStatus: rule?.httpStatus ?? null,
        durationMs: rule?.durationMs ?? 19,
        snippet: rule?.responseSnippet ?? null,
      };
    case 'http_4xx':
      return {
        errorClass: 'http_4xx',
        errorDetail: null,
        httpStatus: rule?.httpStatus ?? 400,
        durationMs: rule?.durationMs ?? 114,
        snippet:
          rule?.responseSnippet ??
          '{"error":"invalid_signature_or_payload","code":"rejected"}',
      };
    case 'http_5xx':
      return {
        errorClass: 'http_5xx',
        errorDetail: null,
        httpStatus: rule?.httpStatus ?? 503,
        durationMs: rule?.durationMs ?? 245,
        snippet:
          rule?.responseSnippet ??
          'upstream service unavailable: postgres pool exhausted',
      };
    case 'other':
      return {
        errorClass: 'other',
        errorDetail: null,
        httpStatus: rule?.httpStatus ?? null,
        durationMs: rule?.durationMs ?? 95,
        snippet: rule?.responseSnippet ?? 'unexpected transport error',
      };
  }
}

function resolveRuleForDelivery(delivery: Delivery): MockFailureRule {
  const endpointRule = behaviorConfig.byEndpointId[delivery.endpoint_id];
  if (endpointRule) {
    return endpointRule;
  }
  const lowerUrl = delivery.endpoint_url.toLowerCase();
  const patternMatch = behaviorConfig.byUrlPattern.find((entry) =>
    lowerUrl.includes(entry.pattern.toLowerCase()),
  );
  if (patternMatch) {
    return patternMatch.rule;
  }
  return behaviorConfig.defaultRule;
}

function simulateDeliveryOutcome(
  url: string,
  rule: MockFailureRule,
  cycleAttemptNo: number,
): SimulatedOutcome {
  if (rule.mode === 'succeed') {
    return {
      errorClass: 'none',
      errorDetail: null,
      httpStatus: rule.httpStatus ?? 200,
      durationMs: rule.durationMs ?? 84,
      snippet: rule.responseSnippet ?? '{"received":true}',
    };
  }
  if (rule.mode === 'fail') {
    return defaultFailureOutcome(rule.errorClass ?? 'http_5xx', rule);
  }
  if (rule.mode === 'fail_then_succeed') {
    const failCount = Math.max(0, rule.failAttempts ?? 2);
    if (cycleAttemptNo <= failCount) {
      return defaultFailureOutcome(rule.errorClass ?? 'http_5xx', rule);
    }
    return {
      errorClass: 'none',
      errorDetail: null,
      httpStatus: 200,
      durationMs: rule.durationMs ?? 84,
      snippet: rule.responseSnippet ?? '{"received":true}',
    };
  }
  if (rule.mode === 'flaky') {
    const rate = Math.min(1, Math.max(0, rule.failureRate ?? 0.5));
    if (Math.random() < rate) {
      return defaultFailureOutcome(rule.errorClass ?? 'http_5xx', rule);
    }
    return {
      errorClass: 'none',
      errorDetail: null,
      httpStatus: 200,
      durationMs: rule.durationMs ?? 84,
      snippet: rule.responseSnippet ?? '{"received":true}',
    };
  }

  const lower = url.toLowerCase();
  if (lower.includes('timeout')) {
    return defaultFailureOutcome('timeout');
  }
  if (lower.includes('dns')) {
    return defaultFailureOutcome('dns');
  }
  if (lower.includes('tls') || lower.includes('bad-cert')) {
    return defaultFailureOutcome('tls');
  }
  if (lower.includes('refused') || lower.includes('connect')) {
    return defaultFailureOutcome('connect');
  }
  if (lower.includes('404') || lower.includes('400') || lower.includes('4xx') || lower.includes('reject')) {
    return defaultFailureOutcome('http_4xx');
  }
  if (lower.includes('500') || lower.includes('502') || lower.includes('503') || lower.includes('fail')) {
    return defaultFailureOutcome('http_5xx');
  }
  return {
    errorClass: 'none',
    errorDetail: null,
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
      circuit: { state: 'closed', consecutive_failures: 0, open_until: null },
    },
    {
      id: epAuditId,
      url: 'https://audit-sink.example/events',
      description: 'Catch-all compliance archive',
      event_types: [],
      status: 'active',
      timeout_ms: 5000,
      created_at: '2026-12-02T12:10:00Z',
      circuit: { state: 'closed', consecutive_failures: 0, open_until: null },
    },
    {
      id: epBillingFailId,
      url: 'https://billing-fail-503.example/hooks',
      description: 'Billing ledger (simulating 5xx)',
      event_types: ['invoice.paid', 'order.created'],
      status: 'active',
      timeout_ms: 8000,
      created_at: '2026-12-02T12:05:00Z',
      circuit: { state: 'closed', consecutive_failures: 3, open_until: null },
    },
    {
      id: epTimeoutId,
      url: 'https://slow-timeout.example/ingest',
      description: 'Legacy ERP bridge (simulating timeout)',
      event_types: ['order.created'],
      status: 'active',
      timeout_ms: 3000,
      created_at: '2026-12-02T12:00:00Z',
      circuit: { state: 'closed', consecutive_failures: 0, open_until: null },
    },
    {
      id: epPausedId,
      url: 'https://analytics-paused.example/v1/hook',
      description: 'Analytics stream (circuit open demo)',
      event_types: [],
      status: 'paused',
      timeout_ms: 10000,
      created_at: '2026-12-02T11:50:00Z',
      circuit: {
        state: 'open',
        consecutive_failures: 5,
        open_until: new Date(Date.now() + 48_000).toISOString(),
      },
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
  const del8Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd8';
  const del9Id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd9';
  const retryingNextIso = new Date(Date.now() + 252_000).toISOString();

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
      next_attempt_at: retryingNextIso,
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
    {
      id: del8Id,
      event_id: ev4Id,
      endpoint_id: epAuditId,
      endpoint_url: 'https://rebind-attack.example/metadata',
      state: 'blocked',
      attempt_count: 1,
      max_attempts: 8,
      next_attempt_at: null,
      last_http_status: null,
      last_error_class: 'blocked',
      last_duration_ms: 2,
      created_at: '2026-12-02T12:14:00Z',
      updated_at: '2026-12-02T12:14:00Z',
    },
    {
      id: del9Id,
      event_id: ev5Id,
      endpoint_id: epPausedId,
      endpoint_url: endpoints[4].url,
      state: 'pending',
      attempt_count: 0,
      max_attempts: 8,
      next_attempt_at: '2026-12-02T12:10:00Z',
      last_http_status: null,
      last_error_class: null,
      last_duration_ms: null,
      created_at: '2026-12-02T12:10:00Z',
      updated_at: '2026-12-02T12:10:00Z',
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
          error_detail: null,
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
          error_detail: null,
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
          error_detail: null,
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
          error_detail: null,
          response_snippet: '{"error":"service_unavailable","detail":"postgres connection pool exhausted"}',
          next_retry_at: retryingNextIso,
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
          duration_ms: 420,
          http_status: null,
          error_class: 'connect',
          error_detail: null,
          response_snippet: 'Connection refused (tcp 10.24.8.14:8443)',
          next_retry_at: '2026-12-02T12:28:09Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee42',
          delivery_id: del4Id,
          attempt_no: 2,
          started_at: '2026-12-02T12:28:09Z',
          duration_ms: 1180,
          http_status: 502,
          error_class: 'http_5xx',
          error_detail: null,
          response_snippet: '502 Bad Gateway from upstream ERP proxy',
          next_retry_at: '2026-12-02T12:28:54Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee43',
          delivery_id: del4Id,
          attempt_no: 3,
          started_at: '2026-12-02T12:28:54Z',
          duration_ms: 3005,
          http_status: null,
          error_class: 'timeout',
          error_detail: null,
          response_snippet: 'Request timed out after 3000 ms',
          next_retry_at: '2026-12-02T12:31:15Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee44',
          delivery_id: del4Id,
          attempt_no: 4,
          started_at: '2026-12-02T12:31:15Z',
          duration_ms: 2150,
          http_status: 504,
          error_class: 'http_5xx',
          error_detail: null,
          response_snippet: '504 Gateway Timeout',
          next_retry_at: '2026-12-02T12:39:45Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee45',
          delivery_id: del4Id,
          attempt_no: 5,
          started_at: '2026-12-02T12:39:45Z',
          duration_ms: 3012,
          http_status: null,
          error_class: 'timeout',
          error_detail: null,
          response_snippet: 'Request timed out after 3000 ms',
          next_retry_at: '2026-12-02T13:10:00Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee46',
          delivery_id: del4Id,
          attempt_no: 6,
          started_at: '2026-12-02T13:10:00Z',
          duration_ms: 1640,
          http_status: 503,
          error_class: 'http_5xx',
          error_detail: null,
          response_snippet: '{"error":"erp_overloaded","retry_after":3600}',
          next_retry_at: '2026-12-02T14:25:00Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee47',
          delivery_id: del4Id,
          attempt_no: 7,
          started_at: '2026-12-02T14:25:00Z',
          duration_ms: 3009,
          http_status: null,
          error_class: 'timeout',
          error_detail: null,
          response_snippet: 'Request timed out after 3000 ms',
          next_retry_at: '2026-12-03T08:14:57Z',
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee48',
          delivery_id: del4Id,
          attempt_no: 8,
          started_at: '2026-12-03T08:14:57Z',
          duration_ms: 3008,
          http_status: null,
          error_class: 'timeout',
          error_detail: null,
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
          error_detail: null,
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
          error_detail: null,
          response_snippet: 'upstream billing worker crashed while handling inv_4410',
          next_retry_at: null,
        },
      ],
    ],
    [
      del8Id,
      [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee8',
          delivery_id: del8Id,
          attempt_no: 1,
          started_at: '2026-12-02T12:14:00Z',
          duration_ms: 2,
          http_status: null,
          error_class: 'blocked',
          error_detail:
            'Blocked resolved IP 169.254.169.254: cloud metadata endpoint (169.254.169.254) is always forbidden',
          response_snippet: null,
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
    cycleAttemptsByDelivery: new Map(),
    activeTimers: new Set(),
  };
}

let store: MockState = createInitialState();

export function resetMockStore(): void {
  for (const timer of store.activeTimers) {
    clearTimeout(timer);
  }
  store.activeTimers.clear();
  resetMockBehaviorConfig();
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

  if (!input.type || !EVENT_TYPE_REGEX.test(input.type)) {
    details.push({
      field: 'type',
      message: 'Event type must be 1-100 characters matching [a-zA-Z0-9._-].',
    });
  }

  const dataCheck = validateEventDataObject(input.data);
  if (!dataCheck.valid && dataCheck.error) {
    details.push({ field: 'data', message: dataCheck.error });
  }

  if (details.length > 0) {
    throw new ApiHttpError(422, 'validation_error', 'Event validation failed.', details);
  }
}

function computeRetryDelayMs(cycleAttemptNo: number): number {
  const schedule = behaviorConfig.timing.retryScheduleMs;
  const fallback = 1500;
  const idx = Math.min(Math.max(0, cycleAttemptNo - 1), Math.max(0, schedule.length - 1));
  const boundMs = Math.max(10, schedule[idx] ?? fallback);
  if (!behaviorConfig.timing.jitter) {
    return boundMs;
  }
  const lowMs = Math.min(boundMs, Math.max(10, Math.floor(boundMs * 0.3)));
  return lowMs + Math.floor(Math.random() * (boundMs - lowMs + 1));
}

function trackTimer(activeState: MockState, fn: () => void, delayMs: number): void {
  const timer = setTimeout(() => {
    activeState.activeTimers.delete(timer);
    if (store !== activeState) return;
    fn();
  }, Math.max(0, delayMs));
  activeState.activeTimers.add(timer);
}

function executeMockAttempt(activeState: MockState, deliveryId: string): void {
  const idx = activeState.deliveries.findIndex((d) => d.id === deliveryId);
  if (idx === -1) return;
  const delivery = activeState.deliveries[idx];
  if (delivery.state !== 'delivering') return;

  const cycleAttemptNo = (activeState.cycleAttemptsByDelivery.get(deliveryId) ?? 0) + 1;
  activeState.cycleAttemptsByDelivery.set(deliveryId, cycleAttemptNo);

  const rule = resolveRuleForDelivery(delivery);
  const outcome = simulateDeliveryOutcome(delivery.endpoint_url, rule, cycleAttemptNo);
  const now = new Date().toISOString();
  const attemptNo = delivery.attempt_count + 1;
  const succeeded = outcome.errorClass === 'none';

  let nextState: DeliveryState;
  let nextAttemptAt: string | null = null;
  let nextRetryAt: string | null = null;
  let retryDelayMs: number | null = null;

  if (succeeded) {
    nextState = 'succeeded';
  } else if (attemptNo >= delivery.max_attempts) {
    nextState = 'dead';
  } else {
    nextState = 'retrying';
    retryDelayMs = computeRetryDelayMs(cycleAttemptNo);
    const retryIso = new Date(Date.now() + retryDelayMs).toISOString();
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
    error_detail: outcome.errorDetail,
    response_snippet: outcome.snippet ? outcome.snippet.slice(0, 2048) : null,
    next_retry_at: nextRetryAt,
  };

  const existing = activeState.attemptsByDelivery.get(deliveryId) ?? [];
  activeState.attemptsByDelivery.set(deliveryId, [...existing, attempt]);

  const updatedDelivery: Delivery = {
    ...delivery,
    state: nextState,
    attempt_count: attemptNo,
    next_attempt_at: nextAttemptAt,
    last_http_status: outcome.httpStatus,
    last_error_class: outcome.errorClass,
    last_duration_ms: outcome.durationMs,
    updated_at: now,
  };
  activeState.deliveries[idx] = updatedDelivery;

  emitMockSse({ type: 'attempt.created', delivery_id: deliveryId, attempt });
  emitMockSse({ type: 'delivery.updated', delivery: updatedDelivery });

  if (nextState === 'retrying' && retryDelayMs !== null) {
    scheduleDeliveryCycle(activeState, deliveryId, retryDelayMs);
  }
}

function claimMockDelivery(activeState: MockState, deliveryId: string): void {
  const idx = activeState.deliveries.findIndex((d) => d.id === deliveryId);
  if (idx === -1) return;
  const delivery = activeState.deliveries[idx];
  if (delivery.state !== 'pending' && delivery.state !== 'retrying') return;

  const endpoint = activeState.endpoints.find((ep) => ep.id === delivery.endpoint_id);
  if (endpoint && endpoint.circuit.state === 'open') {
    return;
  }

  const now = new Date().toISOString();
  const deliveringRow: Delivery = {
    ...delivery,
    state: 'delivering',
    updated_at: now,
  };
  activeState.deliveries[idx] = deliveringRow;
  emitMockSse({ type: 'delivery.updated', delivery: deliveringRow });

  trackTimer(
    activeState,
    () => executeMockAttempt(activeState, deliveryId),
    behaviorConfig.timing.attemptDurationMs,
  );
}

function scheduleDeliveryCycle(
  activeState: MockState,
  deliveryId: string,
  initialDelayMs: number,
): void {
  trackTimer(
    activeState,
    () => claimMockDelivery(activeState, deliveryId),
    initialDelayMs,
  );
}

function countByState(deliveries: Delivery[]): DeliveryCounts {
  const counts: DeliveryCounts = {
    pending: 0,
    delivering: 0,
    retrying: 0,
    succeeded: 0,
    dead: 0,
    blocked: 0,
  };
  for (const delivery of deliveries) {
    counts[delivery.state] += 1;
  }
  return counts;
}

export type MockSseEvent =
  | { type: 'delivery.updated'; delivery: Delivery }
  | { type: 'attempt.created'; delivery_id: string; attempt: Attempt }
  | { type: 'endpoint.circuit'; endpoint_id: string; circuit: EndpointCircuit }
  | { type: 'event.created'; event: Event }
  | { type: 'resync' };

const mockSseListeners = new Set<(ev: MockSseEvent) => void>();

function emitMockSse(ev: MockSseEvent): void {
  for (const listener of mockSseListeners) {
    listener(ev);
  }
}

function simulateMockSsrfCheck(rawUrl: string): SsrfCheckResponse {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: false,
      host: null,
      resolved: [],
      reason: 'URL must be a valid http or https URL',
      category: 'bad_scheme',
    };
  }

  if (parsed.username || parsed.password || /^https?:\/\/[^/]*@/.test(rawUrl)) {
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: false,
      host: parsed.hostname || null,
      resolved: [],
      reason: 'URL must not contain embedded credentials (user:pass@)',
      category: 'credentials',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: false,
      host: parsed.hostname || null,
      resolved: [],
      reason: 'URL scheme must be http or https',
      category: 'bad_scheme',
    };
  }

  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  if (port !== 80 && port !== 443) {
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: false,
      host: parsed.hostname,
      resolved: [],
      reason: `Port ${port} is not in SSRF_ALLOWED_PORTS (80, 443)`,
      category: 'bad_port',
    };
  }

  const host = parsed.hostname.toLowerCase();
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

  const classifyIpv4Str = (ip: string): { ip: string; allowed: boolean; category: SsrfCategory; reason?: string } | null => {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const [a, b] = parts;
    if (a === 169 && b === 254 && parts[2] === 169 && parts[3] === 254) {
      return { ip, allowed: false, category: 'cloud_metadata', reason: `Blocked ${ip}: cloud metadata endpoint (169.254.169.254) is always forbidden` };
    }
    if (a === 169 && b === 254) {
      return { ip, allowed: false, category: 'link_local', reason: `Blocked ${ip}: link-local address (169.254.0.0/16)` };
    }
    if (a === 127) {
      return { ip, allowed: false, category: 'loopback', reason: `Blocked ${ip}: loopback address (127.0.0.0/8)` };
    }
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return { ip, allowed: false, category: 'private', reason: `Blocked ${ip}: private RFC1918 address` };
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return { ip, allowed: false, category: 'cgnat', reason: `Blocked ${ip}: CGNAT address space (100.64.0.0/10)` };
    }
    if (a === 0) {
      return { ip, allowed: false, category: 'unspecified', reason: `Blocked ${ip}: unspecified address (0.0.0.0/8)` };
    }
    if (a >= 224 && a <= 239) {
      return { ip, allowed: false, category: 'multicast', reason: `Blocked ${ip}: multicast address` };
    }
    if (a >= 240) {
      return { ip, allowed: false, category: 'reserved', reason: `Blocked ${ip}: reserved address` };
    }
    return { ip, allowed: true, category: 'public' };
  };

  if (bareHost === '::1') {
    const verdict: ResolvedIpVerdict = { ip: '::1', allowed: false, category: 'loopback' };
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: false,
      host: parsed.hostname,
      resolved: [verdict],
      reason: 'Blocked IPv6 literal ::1: loopback address',
      category: 'loopback',
    };
  }

  if (bareHost.startsWith('::ffff:') || bareHost.startsWith('0:0:0:0:0:ffff:')) {
    const verdict: ResolvedIpVerdict = { ip: bareHost, allowed: false, category: 'ipv6_embedded_v4' };
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: false,
      host: parsed.hostname,
      resolved: [verdict],
      reason: `Blocked IPv6 literal ${bareHost}: IPv6 address embedding IPv4 is forbidden`,
      category: 'ipv6_embedded_v4',
    };
  }

  if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: false,
      host: bareHost,
      resolved: [{ ip: '127.0.0.1', allowed: false, category: 'loopback' }],
      reason: 'Blocked resolved IP 127.0.0.1: loopback address (127.0.0.0/8)',
      category: 'loopback',
    };
  }

  const ipv4 = classifyIpv4Str(bareHost);
  if (ipv4) {
    return {
      url: rawUrl,
      allowed: ipv4.allowed,
      allow_private_targets: false,
      host: bareHost,
      resolved: [{ ip: ipv4.ip, allowed: ipv4.allowed, category: ipv4.category }],
      reason: ipv4.reason ?? null,
      category: ipv4.allowed ? null : ipv4.category,
    };
  }

  if (bareHost.endsWith('.invalid')) {
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: false,
      host: bareHost,
      resolved: [],
      reason: 'Hostname could not be resolved',
      category: 'unresolvable',
    };
  }

  return {
    url: rawUrl,
    allowed: true,
    allow_private_targets: false,
    host: bareHost,
    resolved: [{ ip: '93.184.216.34', allowed: true, category: 'public' }],
    reason: null,
    category: null,
  };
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
    const ssrf = simulateMockSsrfCheck(input.url.trim());
    if (!ssrf.allowed) {
      throw new ApiHttpError(422, 'validation_error', 'Validation failed', [
        { field: 'url', message: ssrf.reason ?? 'URL blocked by SSRF egress policy' },
      ]);
    }
    const createdAt = new Date().toISOString();
    const endpoint: Endpoint = {
      id: makeUuid(),
      url: input.url.trim(),
      description: input.description ?? '',
      event_types: input.event_types ?? [],
      status: 'active',
      timeout_ms: input.timeout_ms ?? 10000,
      created_at: createdAt,
      circuit: { state: 'closed', consecutive_failures: 0, open_until: null },
    };
    store.endpoints = [endpoint, ...store.endpoints];
    return {
      ...endpoint,
      secret: generateSecret(),
    };
  },

  async rotateEndpointSecret(
    endpointId: string,
    overlapSecs = 86400,
  ): Promise<RotateSecretResponse> {
    if (!Number.isInteger(overlapSecs) || overlapSecs < 0 || overlapSecs > 604800) {
      throw new ApiHttpError(422, 'validation_error', 'Validation failed', [
        { field: 'overlap_secs', message: 'overlap_secs must be between 0 and 604800' },
      ]);
    }
    const found = store.endpoints.find((ep) => ep.id === endpointId);
    if (!found) {
      throw new ApiHttpError(404, 'not_found', `Endpoint ${endpointId} not found.`);
    }
    return { secret: generateSecret() };
  },

  async resetEndpointCircuit(endpointId: string): Promise<Endpoint> {
    const idx = store.endpoints.findIndex((ep) => ep.id === endpointId);
    if (idx === -1) {
      throw new ApiHttpError(404, 'not_found', `Endpoint ${endpointId} not found.`);
    }
    const ep = store.endpoints[idx];
    const updated: Endpoint = {
      ...ep,
      status: ep.status === 'disabled' ? 'disabled' : 'active',
      circuit: { state: 'closed', consecutive_failures: 0, open_until: null },
    };
    store.endpoints[idx] = updated;
    emitMockSse({
      type: 'endpoint.circuit',
      endpoint_id: updated.id,
      circuit: updated.circuit,
    });
    return updated;
  },

  async checkSsrf(url: string): Promise<SsrfCheckResponse> {
    return simulateMockSsrfCheck(url);
  },

  subscribeMockStream(onEvent: (ev: MockSseEvent) => void): () => void {
    mockSseListeners.add(onEvent);
    return () => {
      mockSseListeners.delete(onEvent);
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
    const idemKey = options?.idempotencyKey;
    if (idemKey !== undefined) {
      if (
        idemKey.length === 0 ||
        idemKey.length > 255 ||
        !/^[\x20-\x7e]+$/.test(idemKey) ||
        !idemKey.trim()
      ) {
        throw new ApiHttpError(422, 'validation_error', 'Invalid Idempotency-Key header.', [
          {
            field: 'idempotency_key',
            message: 'Idempotency-Key must be 1-255 printable ASCII characters',
          },
        ]);
      }
    }

    validateEventInput(input);

    const bodyHash = canonicalJson({ type: input.type, data: input.data });
    if (idemKey !== undefined) {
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
            status: 200,
          };
        }
      }
    }

    const activeState = store;
    const now = new Date().toISOString();
    const event: Event = {
      id: makeUuid(),
      type: input.type,
      data: input.data,
      created_at: now,
    };

    const matchingEndpoints = activeState.endpoints.filter(
      (ep) =>
        ep.status === 'active' &&
        (ep.event_types.length === 0 || ep.event_types.includes(event.type)),
    );

    const maxAttempts = behaviorConfig.timing.maxAttempts;
    const newDeliveries: Delivery[] = matchingEndpoints.map((ep) => {
      const deliveryId = makeUuid();
      activeState.cycleAttemptsByDelivery.set(deliveryId, 0);
      scheduleDeliveryCycle(activeState, deliveryId, behaviorConfig.timing.dispatchDelayMs);
      return {
        id: deliveryId,
        event_id: event.id,
        endpoint_id: ep.id,
        endpoint_url: ep.url,
        state: 'pending',
        attempt_count: 0,
        max_attempts: maxAttempts,
        next_attempt_at: now,
        last_http_status: null,
        last_error_class: null,
        last_duration_ms: null,
        created_at: now,
        updated_at: now,
      };
    });

    activeState.events = [event, ...activeState.events];
    activeState.deliveries = [...newDeliveries, ...activeState.deliveries];
    if (idemKey !== undefined) {
      activeState.idempotencyByKey.set(idemKey, { hash: bodyHash, eventId: event.id });
    }

    return {
      response: { event, deliveries: newDeliveries },
      replayed: false,
      status: 202,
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
    const activeState = store;
    const idx = activeState.deliveries.findIndex((d) => d.id === deliveryId);
    if (idx === -1) {
      throw new ApiHttpError(404, 'not_found', `Delivery ${deliveryId} not found.`);
    }
    const current = activeState.deliveries[idx];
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
      max_attempts: current.attempt_count + behaviorConfig.timing.maxAttempts,
      updated_at: now,
    };
    activeState.deliveries[idx] = updated;
    activeState.cycleAttemptsByDelivery.set(deliveryId, 0);
    scheduleDeliveryCycle(activeState, deliveryId, behaviorConfig.timing.dispatchDelayMs);
    return updated;
  },

  async bulkReplayDeliveries(filter: BulkReplayRequest): Promise<BulkReplayResponse> {
    const normalizedFilter: BulkReplayRequest = {
      endpoint_id: filter.endpoint_id?.trim() || undefined,
      event_id: filter.event_id?.trim() || undefined,
      created_since: filter.created_since?.trim() || undefined,
    };
    const parsed = BulkReplayRequestSchema.safeParse(normalizedFilter);
    if (!parsed.success) {
      throw new ApiHttpError(
        422,
        'validation_error',
        'Validation failed',
        parsed.error.issues.map((issue) => ({
          field: issue.path.join('.') || 'body',
          message: issue.message,
        })),
      );
    }

    const activeState = store;
    const now = new Date().toISOString();
    const sinceMs = parsed.data.created_since ? Date.parse(parsed.data.created_since) : null;

    // Mirror backend ordering: oldest dead deliveries first (`created_at ASC, id ASC`), cap 1000.
    const eligibleIds = activeState.deliveries
      .filter((d) => {
        if (d.state !== 'dead') return false;
        if (parsed.data.endpoint_id && d.endpoint_id !== parsed.data.endpoint_id) return false;
        if (parsed.data.event_id && d.event_id !== parsed.data.event_id) return false;
        if (sinceMs !== null && Date.parse(d.created_at) < sinceMs) return false;
        return true;
      })
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
      .slice(0, 1000)
      .map((d) => d.id);

    const eligibleSet = new Set(eligibleIds);
    activeState.deliveries = activeState.deliveries.map((d) => {
      if (!eligibleSet.has(d.id)) return d;
      activeState.cycleAttemptsByDelivery.set(d.id, 0);
      scheduleDeliveryCycle(activeState, d.id, behaviorConfig.timing.dispatchDelayMs);
      return {
        ...d,
        state: 'pending',
        next_attempt_at: now,
        max_attempts: d.attempt_count + behaviorConfig.timing.maxAttempts,
        updated_at: now,
      };
    });

    return { replayed: eligibleIds.length };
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
