import { MOCK_DEFAULT_API_KEY } from './authStorage';
import {
  decodeWhsecSecret,
  STANDARD_WEBHOOK_TOLERANCE_SECS,
} from '../utils/standardWebhooks';
import {
  ApiHttpError,
  BulkReplayRequestSchema,
  EVENT_TYPE_REGEX,
  type ApiErrorDetail,
  type ApiKeyListResponse,
  type ApiKeyRecord,
  type Attempt,
  type AttemptListResponse,
  type BulkReplayRequest,
  type BulkReplayResponse,
  type CreateApiKeyRequest,
  type CreateApiKeyResponse,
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
  type MeResponse,
  type PaginationParams,
  type RateLimitInfo,
  type ResolvedIpVerdict,
  type RotateSecretResponse,
  type SseStreamEvent,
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
  /** Consecutive non-blocked failures before circuit opens (CB_FAILURE_THRESHOLD). */
  circuitFailureThreshold: number;
  /** Base open duration in seconds (CB_OPEN_SECS). */
  circuitOpenSecs: number;
  /** Maximum doubled open duration in seconds (CB_MAX_OPEN_SECS). */
  circuitMaxOpenSecs: number;
}

export interface MockBehaviorConfig {
  defaultRule: MockFailureRule;
  byEndpointId: Record<string, MockFailureRule>;
  byUrlPattern: Array<{ pattern: string; rule: MockFailureRule }>;
  timing: MockTimingConfig;
}

export interface MockSigningSecretRecord {
  secret: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface MockAttemptSigningResult {
  attemptId: string;
  deliveryId: string;
  webhookId: string;
  webhookTimestamp: string;
  webhookSignature: string;
  signatureCount: number;
  signatureValid: boolean | null;
}

export interface MockReceiverConfig {
  failure_rate: number;
  fail_status: number;
  latency_ms: number;
  signing_secret: string | null;
  reject_invalid: boolean;
}

export interface MockNamedRecordedRequest {
  received_at: string;
  headers: Record<string, string>;
  body: string;
  responded_with: number;
  signature_valid: boolean | null;
}

interface MockCircuitMeta {
  openCount: number;
  probeInFlight: boolean;
  openTimerId: ReturnType<typeof setTimeout> | null;
}

interface MockReceiverSlot {
  config: MockReceiverConfig;
  received: MockNamedRecordedRequest[];
}

interface MockRateLimitState {
  limit: number;
  remaining: number;
  force429Count: number;
  retryAfterSecs: number;
  enforceExhaustion: boolean;
}

interface MockState {
  apiKeys: ApiKeyRecord[];
  apiKeyByToken: Map<string, string>;
  rateLimit: MockRateLimitState;
  endpoints: Endpoint[];
  events: Event[];
  deliveries: Delivery[];
  attemptsByDelivery: Map<string, Attempt[]>;
  idempotencyByKey: Map<string, { hash: string; eventId: string }>;
  cycleAttemptsByDelivery: Map<string, number>;
  secretsByEndpoint: Map<string, MockSigningSecretRecord[]>;
  signingByAttempt: Map<string, MockAttemptSigningResult>;
  circuitMetaByEndpoint: Map<string, MockCircuitMeta>;
  receiversByName: Map<string, MockReceiverSlot>;
  activeTimers: Set<ReturnType<typeof setTimeout>>;
}

const DEFAULT_MAX_ATTEMPTS = 8;

const DEFAULT_TIMING_CONFIG: MockTimingConfig = {
  dispatchDelayMs: 120,
  attemptDurationMs: 220,
  retryScheduleMs: [1500, 3000, 6000, 12000, 20000, 30000, 45000],
  jitter: true,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
  circuitFailureThreshold: 5,
  circuitOpenSecs: 60,
  circuitMaxOpenSecs: 900,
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
  if (lower.includes('rebind') || lower.includes('169.254.169.254') || lower.includes('ssrf')) {
    return defaultFailureOutcome('blocked', {
      mode: 'fail',
      responseSnippet:
        'Blocked resolved IP 169.254.169.254: cloud metadata endpoint (169.254.169.254) is always forbidden',
    });
  }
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

  const secretsByEndpoint = new Map<string, MockSigningSecretRecord[]>();
  for (const ep of endpoints) {
    secretsByEndpoint.set(ep.id, [
      {
        secret: generateSecret(),
        createdAt: ep.created_at,
        expiresAt: null,
      },
    ]);
  }

  const circuitMetaByEndpoint = new Map<string, MockCircuitMeta>();
  for (const ep of endpoints) {
    circuitMetaByEndpoint.set(ep.id, {
      openCount: ep.circuit.state === 'open' ? 1 : 0,
      probeInFlight: false,
      openTimerId: null,
    });
  }

  const defaultKeyId = '11111111-1111-4111-8111-111111111111';
  const defaultKeyRecord: ApiKeyRecord = {
    id: defaultKeyId,
    name: 'mock-console',
    prefix: 'mock',
    created_at: new Date(Date.now() - 3600_000).toISOString(),
    last_used_at: new Date().toISOString(),
    revoked_at: null,
  };

  const state: MockState = {
    apiKeys: [defaultKeyRecord],
    apiKeyByToken: new Map([[MOCK_DEFAULT_API_KEY, defaultKeyId]]),
    rateLimit: {
      limit: 100,
      remaining: 100,
      force429Count: 0,
      retryAfterSecs: 1,
      enforceExhaustion: false,
    },
    endpoints,
    events,
    deliveries,
    attemptsByDelivery,
    idempotencyByKey: new Map(),
    cycleAttemptsByDelivery: new Map(),
    secretsByEndpoint,
    signingByAttempt: new Map(),
    circuitMetaByEndpoint,
    receiversByName: new Map(),
    activeTimers: new Set(),
  };

  const pausedOpenUntil = endpoints[4]?.circuit.open_until;
  if (pausedOpenUntil) {
    const delayMs = Math.max(50, Date.parse(pausedOpenUntil) - Date.now());
    scheduleCircuitHalfOpenTimer(state, epPausedId, delayMs);
  }

  return state;
}

let store: MockState = createInitialState();

export function resetMockStore(): void {
  for (const timer of store.activeTimers) {
    clearTimeout(timer);
  }
  store.activeTimers.clear();
  for (const meta of store.circuitMetaByEndpoint.values()) {
    if (meta.openTimerId !== null) {
      clearTimeout(meta.openTimerId);
      meta.openTimerId = null;
    }
  }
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

function trackTimer(activeState: MockState, fn: () => void, delayMs: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    activeState.activeTimers.delete(timer);
    if (store !== activeState) return;
    fn();
  }, Math.max(0, delayMs));
  activeState.activeTimers.add(timer);
  return timer;
}

function getOrCreateCircuitMeta(activeState: MockState, endpointId: string): MockCircuitMeta {
  let meta = activeState.circuitMetaByEndpoint.get(endpointId);
  if (!meta) {
    meta = { openCount: 0, probeInFlight: false, openTimerId: null };
    activeState.circuitMetaByEndpoint.set(endpointId, meta);
  }
  return meta;
}

function clearCircuitOpenTimer(meta: MockCircuitMeta): void {
  if (meta.openTimerId !== null) {
    clearTimeout(meta.openTimerId);
    meta.openTimerId = null;
  }
}

function scheduleCircuitHalfOpenTimer(
  activeState: MockState,
  endpointId: string,
  delayMs: number,
): void {
  const meta = getOrCreateCircuitMeta(activeState, endpointId);
  clearCircuitOpenTimer(meta);
  meta.openTimerId = trackTimer(
    activeState,
    () => {
      meta.openTimerId = null;
      transitionCircuitToHalfOpen(activeState, endpointId);
    },
    delayMs,
  );
}

function wakeHeldDeliveriesForEndpoint(
  activeState: MockState,
  endpointId: string,
  singleProbeOnly: boolean,
): void {
  const nowMs = Date.now();
  const held = activeState.deliveries
    .filter(
      (d) =>
        d.endpoint_id === endpointId &&
        (d.state === 'pending' || d.state === 'retrying'),
    )
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));

  const targets = singleProbeOnly ? held.slice(0, 1) : held;
  for (const delivery of targets) {
    const dueMs = delivery.next_attempt_at ? Date.parse(delivery.next_attempt_at) : nowMs;
    const delayMs = Number.isNaN(dueMs) ? 0 : Math.max(0, dueMs - nowMs);
    scheduleDeliveryCycle(activeState, delivery.id, delayMs);
  }
}

function transitionCircuitToHalfOpen(activeState: MockState, endpointId: string): void {
  const epIdx = activeState.endpoints.findIndex((ep) => ep.id === endpointId);
  if (epIdx === -1) return;
  const ep = activeState.endpoints[epIdx];
  if (ep.circuit.state !== 'open') return;

  const meta = getOrCreateCircuitMeta(activeState, endpointId);
  clearCircuitOpenTimer(meta);
  meta.probeInFlight = false;

  const nextCircuit: EndpointCircuit = {
    state: 'half_open',
    consecutive_failures: ep.circuit.consecutive_failures,
    open_until: null,
  };
  const updated: Endpoint = {
    ...ep,
    status: ep.status === 'disabled' ? 'disabled' : 'degraded',
    circuit: nextCircuit,
  };
  activeState.endpoints[epIdx] = updated;
  emitMockSse({
    type: 'endpoint.circuit',
    endpoint_id: endpointId,
    circuit: nextCircuit,
  });

  wakeHeldDeliveriesForEndpoint(activeState, endpointId, true);
}

function updateCircuitAfterAttempt(
  activeState: MockState,
  endpointId: string,
  errorClass: ErrorClass,
): void {
  const epIdx = activeState.endpoints.findIndex((ep) => ep.id === endpointId);
  if (epIdx === -1) return;
  const ep = activeState.endpoints[epIdx];
  const meta = getOrCreateCircuitMeta(activeState, endpointId);

  if (errorClass === 'blocked') {
    // Blocked attempts never count toward consecutive failures or trip the circuit.
    if (ep.circuit.state === 'half_open' && meta.probeInFlight) {
      meta.probeInFlight = false;
      wakeHeldDeliveriesForEndpoint(activeState, endpointId, true);
    }
    return;
  }

  if (errorClass === 'none') {
    const hadCircuitActivity =
      ep.circuit.state !== 'closed' ||
      ep.circuit.consecutive_failures !== 0 ||
      ep.circuit.open_until !== null ||
      meta.openCount !== 0 ||
      meta.probeInFlight;

    clearCircuitOpenTimer(meta);
    meta.openCount = 0;
    meta.probeInFlight = false;

    const nextCircuit: EndpointCircuit = {
      state: 'closed',
      consecutive_failures: 0,
      open_until: null,
    };
    const updated: Endpoint = {
      ...ep,
      status: ep.status === 'disabled' ? 'disabled' : 'active',
      circuit: nextCircuit,
    };
    activeState.endpoints[epIdx] = updated;

    if (hadCircuitActivity) {
      emitMockSse({
        type: 'endpoint.circuit',
        endpoint_id: endpointId,
        circuit: nextCircuit,
      });
      wakeHeldDeliveriesForEndpoint(activeState, endpointId, false);
    }
    return;
  }

  // Non-blocked failure
  const threshold = Math.max(1, behaviorConfig.timing.circuitFailureThreshold);
  const baseOpenSecs = Math.max(0.01, behaviorConfig.timing.circuitOpenSecs);
  const maxOpenSecs = Math.max(baseOpenSecs, behaviorConfig.timing.circuitMaxOpenSecs);

  if (ep.circuit.state === 'half_open') {
    meta.probeInFlight = false;
    meta.openCount = Math.max(1, meta.openCount) + 1;
    const openSecs = Math.min(maxOpenSecs, baseOpenSecs * 2 ** (meta.openCount - 1));
    const openDurationMs = Math.max(10, Math.round(openSecs * 1000));
    const openUntil = new Date(Date.now() + openDurationMs).toISOString();
    const nextCircuit: EndpointCircuit = {
      state: 'open',
      consecutive_failures: ep.circuit.consecutive_failures + 1,
      open_until: openUntil,
    };
    activeState.endpoints[epIdx] = {
      ...ep,
      status: ep.status === 'disabled' ? 'disabled' : 'paused',
      circuit: nextCircuit,
    };
    emitMockSse({
      type: 'endpoint.circuit',
      endpoint_id: endpointId,
      circuit: nextCircuit,
    });
    scheduleCircuitHalfOpenTimer(activeState, endpointId, openDurationMs);
    return;
  }

  const nextFailures = ep.circuit.consecutive_failures + 1;
  if (nextFailures >= threshold) {
    meta.openCount = 1;
    meta.probeInFlight = false;
    const openSecs = Math.min(maxOpenSecs, baseOpenSecs);
    const openDurationMs = Math.max(10, Math.round(openSecs * 1000));
    const openUntil = new Date(Date.now() + openDurationMs).toISOString();
    const nextCircuit: EndpointCircuit = {
      state: 'open',
      consecutive_failures: nextFailures,
      open_until: openUntil,
    };
    activeState.endpoints[epIdx] = {
      ...ep,
      status: ep.status === 'disabled' ? 'disabled' : 'paused',
      circuit: nextCircuit,
    };
    emitMockSse({
      type: 'endpoint.circuit',
      endpoint_id: endpointId,
      circuit: nextCircuit,
    });
    scheduleCircuitHalfOpenTimer(activeState, endpointId, openDurationMs);
    return;
  }

  const nextCircuit: EndpointCircuit = {
    state: 'closed',
    consecutive_failures: nextFailures,
    open_until: null,
  };
  activeState.endpoints[epIdx] = {
    ...ep,
    circuit: nextCircuit,
  };
  emitMockSse({
    type: 'endpoint.circuit',
    endpoint_id: endpointId,
    circuit: nextCircuit,
  });
}

function getActiveSecretsForEndpoint(
  activeState: MockState,
  endpointId: string,
  nowMs = Date.now(),
): MockSigningSecretRecord[] {
  const list = activeState.secretsByEndpoint.get(endpointId) ?? [];
  return list.filter((rec) => rec.expiresAt === null || Date.parse(rec.expiresAt) > nowMs);
}

function extractMockReceiverName(url: string): string | null {
  try {
    const parsed = new URL(url);
    const match = /^\/r\/([a-zA-Z0-9._-]{1,64})\/?$/.exec(parsed.pathname);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function getOrCreateMockReceiverSlot(activeState: MockState, name: string): MockReceiverSlot {
  let slot = activeState.receiversByName.get(name);
  if (!slot) {
    slot = {
      config: {
        failure_rate: 0,
        fail_status: 500,
        latency_ms: 0,
        signing_secret: null,
        reject_invalid: false,
      },
      received: [],
    };
    activeState.receiversByName.set(name, slot);
  }
  return slot;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Bytes(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function hmacSha256Bytes(key: Uint8Array, message: Uint8Array): Uint8Array {
  const blockSize = 64;
  const k = key.length > blockSize ? sha256Bytes(key) : key;
  const oPad = new Uint8Array(blockSize + 32);
  const iPad = new Uint8Array(blockSize + message.length);
  oPad.fill(0x5c, 0, blockSize);
  iPad.fill(0x36, 0, blockSize);
  for (let i = 0; i < k.length; i += 1) {
    oPad[i] ^= k[i];
    iPad[i] ^= k[i];
  }
  iPad.set(message, blockSize);
  oPad.set(sha256Bytes(iPad), blockSize);
  return sha256Bytes(oPad);
}

function signStandardWebhookSync(
  secret: string,
  webhookId: string,
  webhookTimestamp: string,
  rawBody: string,
): string {
  const keyBytes = decodeWhsecSecret(secret);
  if (!keyBytes) {
    throw new Error('Invalid whsec_ secret');
  }
  const msgBytes = new TextEncoder().encode(`${webhookId}.${webhookTimestamp}.${rawBody}`);
  const mac = hmacSha256Bytes(keyBytes, msgBytes);
  let bin = '';
  for (const b of mac) bin += String.fromCharCode(b);
  return `v1,${btoa(bin)}`;
}

function verifyStandardWebhookSync(
  secret: string,
  webhookId: string,
  webhookTimestamp: string,
  webhookSignature: string,
  rawBody: string,
  nowUnixSecs = Math.floor(Date.now() / 1000),
): boolean {
  const keyBytes = decodeWhsecSecret(secret);
  if (!keyBytes) return false;
  const tsTrimmed = webhookTimestamp.trim();
  if (!/^-?\d+$/.test(tsTrimmed)) return false;
  const ts = Number.parseInt(tsTrimmed, 10);
  if (Math.abs(nowUnixSecs - ts) > STANDARD_WEBHOOK_TOLERANCE_SECS) return false;

  const expected = signStandardWebhookSync(
    secret,
    webhookId.trim(),
    tsTrimmed,
    rawBody,
  );
  const expectedB64 = expected.slice(3);
  const tokens = webhookSignature.trim().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const commaIdx = token.indexOf(',');
    if (commaIdx <= 0 || commaIdx === token.length - 1) return false;
    const version = token.slice(0, commaIdx);
    const sigB64 = token.slice(commaIdx + 1);
    if (version !== 'v1') continue;
    if (sigB64.length === expectedB64.length) {
      let diff = 0;
      for (let i = 0; i < sigB64.length; i += 1) {
        diff |= sigB64.charCodeAt(i) ^ expectedB64.charCodeAt(i);
      }
      if (diff === 0) return true;
    }
  }
  return false;
}

function computeMockSignatureHeader(
  activeState: MockState,
  endpointId: string,
  webhookId: string,
  webhookTimestamp: string,
  rawBody: string,
): { header: string; signatureCount: number } {
  const activeSecrets = getActiveSecretsForEndpoint(activeState, endpointId);
  const secretsToUse =
    activeSecrets.length > 0 ? activeSecrets.map((s) => s.secret) : [generateSecret()];
  const sigs = secretsToUse.map((secret) =>
    signStandardWebhookSync(secret, webhookId, webhookTimestamp, rawBody),
  );
  return {
    header: sigs.join(' '),
    signatureCount: sigs.length,
  };
}

export function getMockEndpointSecretsMeta(
  endpointId: string,
): Array<{ createdAt: string; expiresAt: string | null; active: boolean }> {
  const nowMs = Date.now();
  const list = store.secretsByEndpoint.get(endpointId) ?? [];
  return list.map((rec) => ({
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    active: rec.expiresAt === null || Date.parse(rec.expiresAt) > nowMs,
  }));
}

export function getMockAttemptSigningResult(attemptId: string): MockAttemptSigningResult | null {
  return store.signingByAttempt.get(attemptId) ?? null;
}

function executeMockAttempt(activeState: MockState, deliveryId: string): void {
  const idx = activeState.deliveries.findIndex((d) => d.id === deliveryId);
  if (idx === -1) return;
  const delivery = activeState.deliveries[idx];
  if (delivery.state !== 'delivering') return;

  const cycleAttemptNo = (activeState.cycleAttemptsByDelivery.get(deliveryId) ?? 0) + 1;
  activeState.cycleAttemptsByDelivery.set(deliveryId, cycleAttemptNo);

  const rule = resolveRuleForDelivery(delivery);
  let outcome = simulateDeliveryOutcome(delivery.endpoint_url, rule, cycleAttemptNo);
  const now = new Date().toISOString();
  const attemptNo = delivery.attempt_count + 1;
  const attemptId = makeUuid();

  let signatureValid: boolean | null = null;
  if (outcome.errorClass !== 'blocked') {
    const event = activeState.events.find((ev) => ev.id === delivery.event_id);
    const rawBody = JSON.stringify(
      event
        ? { id: event.id, type: event.type, data: event.data, created_at: event.created_at }
        : { delivery_id: delivery.id },
    );
    const webhookId = delivery.id;
    const webhookTimestamp = Math.floor(Date.now() / 1000).toString();
    const { header: webhookSignature, signatureCount } = computeMockSignatureHeader(
      activeState,
      delivery.endpoint_id,
      webhookId,
      webhookTimestamp,
      rawBody,
    );

    const receiverName = extractMockReceiverName(delivery.endpoint_url);
    if (receiverName) {
      const slot = getOrCreateMockReceiverSlot(activeState, receiverName);
      if (slot.config.signing_secret) {
        signatureValid = verifyStandardWebhookSync(
          slot.config.signing_secret,
          webhookId,
          webhookTimestamp,
          webhookSignature,
          rawBody,
        );
      }

      if (rule.mode === 'auto') {
        if (signatureValid === false && slot.config.reject_invalid) {
          outcome = defaultFailureOutcome('http_4xx', {
            mode: 'fail',
            httpStatus: 401,
            responseSnippet: '{"error":"invalid webhook signature"}',
          });
        } else {
          const shouldFail =
            slot.config.failure_rate > 0 &&
            (slot.config.failure_rate >= 1 || Math.random() < slot.config.failure_rate);
          if (shouldFail) {
            const failClass: Exclude<ErrorClass, 'none'> =
              slot.config.fail_status >= 400 && slot.config.fail_status < 500
                ? 'http_4xx'
                : 'http_5xx';
            outcome = defaultFailureOutcome(failClass, {
              mode: 'fail',
              httpStatus: slot.config.fail_status,
              durationMs: slot.config.latency_ms + 18,
              responseSnippet: JSON.stringify({ status: slot.config.fail_status }),
            });
          } else {
            outcome = {
              errorClass: 'none',
              errorDetail: null,
              httpStatus: 200,
              durationMs: slot.config.latency_ms + 18,
              snippet: JSON.stringify({ status: 'ok', receiver: receiverName, signature_valid: signatureValid }),
            };
          }
        }
      }

      slot.received.unshift({
        received_at: now,
        headers: {
          'content-type': 'application/json',
          'hookrelay-attempt': String(attemptNo),
          'webhook-id': webhookId,
          'webhook-timestamp': webhookTimestamp,
          'webhook-signature': webhookSignature,
        },
        body: rawBody,
        responded_with: outcome.httpStatus ?? 500,
        signature_valid: signatureValid,
      });
      if (slot.received.length > 50) {
        slot.received.length = 50;
      }
    } else {
      signatureValid = true;
    }

    activeState.signingByAttempt.set(attemptId, {
      attemptId,
      deliveryId,
      webhookId,
      webhookTimestamp,
      webhookSignature,
      signatureCount,
      signatureValid,
    });
  }

  const succeeded = outcome.errorClass === 'none';
  const blocked = outcome.errorClass === 'blocked';

  let nextState: DeliveryState;
  let nextAttemptAt: string | null = null;
  let nextRetryAt: string | null = null;
  let retryDelayMs: number | null = null;

  if (blocked) {
    nextState = 'blocked';
  } else if (succeeded) {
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
    id: attemptId,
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

  const latestIdx = activeState.deliveries.findIndex((d) => d.id === deliveryId);
  if (latestIdx === -1) return;
  const updatedDelivery: Delivery = {
    ...activeState.deliveries[latestIdx],
    state: nextState,
    attempt_count: attemptNo,
    next_attempt_at: nextAttemptAt,
    last_http_status: outcome.httpStatus,
    last_error_class: outcome.errorClass,
    last_duration_ms: outcome.durationMs,
    updated_at: now,
  };
  activeState.deliveries[latestIdx] = updatedDelivery;

  emitMockSse({ type: 'attempt.created', delivery_id: deliveryId, attempt });
  emitMockSse({ type: 'delivery.updated', delivery: updatedDelivery });

  updateCircuitAfterAttempt(activeState, updatedDelivery.endpoint_id, outcome.errorClass);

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
  if (endpoint) {
    if (endpoint.status === 'disabled') {
      return;
    }
    if (endpoint.circuit.state === 'open') {
      const openUntilMs = endpoint.circuit.open_until
        ? Date.parse(endpoint.circuit.open_until)
        : Number.POSITIVE_INFINITY;
      if (Date.now() >= openUntilMs) {
        transitionCircuitToHalfOpen(activeState, endpoint.id);
      }
      return;
    }
    if (endpoint.circuit.state === 'half_open') {
      const meta = getOrCreateCircuitMeta(activeState, endpoint.id);
      if (meta.probeInFlight) {
        return;
      }
      meta.probeInFlight = true;
    }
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

export type MockSseEvent = SseStreamEvent;

export interface MockEventSourceListener {
  (event: MessageEvent<string>): void;
}

const mockSseListeners = new Set<(ev: MockSseEvent) => void>();

function emitMockSse(ev: MockSseEvent): void {
  for (const listener of mockSseListeners) {
    listener(ev);
  }
}

export function emitMockSseResync(): void {
  emitMockSse({ type: 'resync' });
}

/**
 * EventSource-compatible mock emitter backed by the in-memory mock stream.
 * Supports `readyState`, `onopen`, `onerror`, `addEventListener`, `removeEventListener`,
 * `close()`, and optional `?endpoint_id=` filtering.
 */
export class MockEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;

  readonly url: string;
  readonly withCredentials = false;
  readyState: number = MockEventSource.CONNECTING;

  onopen: ((event: globalThis.Event) => void) | null = null;
  onerror: ((event: globalThis.Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;

  private readonly endpointIdFilter: string | null;
  private readonly listeners = new Map<string, Set<MockEventSourceListener>>();
  private readonly pendingEvents: MockSseEvent[] = [];
  private unsubscribeInternal: (() => void) | null = null;
  private openTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(url: string) {
    this.url = url;
    this.endpointIdFilter = MockEventSource.extractEndpointId(url);

    const emitEvent = (ev: MockSseEvent) => {
      if (!this.matchesFilter(ev)) return;
      const payload =
        ev.type === 'delivery.updated'
          ? { delivery: ev.delivery }
          : ev.type === 'attempt.created'
            ? { delivery_id: ev.delivery_id, attempt: ev.attempt }
            : ev.type === 'endpoint.circuit'
              ? { endpoint_id: ev.endpoint_id, circuit: ev.circuit }
              : ev.type === 'event.created'
                ? { event: ev.event }
                : {};
      this.dispatchNamedEvent(ev.type, JSON.stringify(payload));
    };

    const forward = (ev: MockSseEvent) => {
      if (this.readyState === MockEventSource.CLOSED) return;
      if (this.readyState === MockEventSource.CONNECTING) {
        this.pendingEvents.push(ev);
        return;
      }
      emitEvent(ev);
    };

    mockSseListeners.add(forward);
    this.unsubscribeInternal = () => {
      mockSseListeners.delete(forward);
    };

    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      if (this.readyState === MockEventSource.CLOSED) return;
      this.readyState = MockEventSource.OPEN;
      const openEv = new globalThis.Event('open');
      this.onopen?.(openEv);
      const openListeners = this.listeners.get('open');
      if (openListeners) {
        for (const fn of openListeners) {
          fn(openEv as unknown as MessageEvent<string>);
        }
      }
      while (this.pendingEvents.length > 0 && this.readyState === MockEventSource.OPEN) {
        const queued = this.pendingEvents.shift();
        if (queued) emitEvent(queued);
      }
    }, 0);
  }

  private static extractEndpointId(url: string): string | null {
    const qIdx = url.indexOf('?');
    if (qIdx === -1) return null;
    const params = new URLSearchParams(url.slice(qIdx + 1));
    const val = params.get('endpoint_id')?.trim();
    return val ? val : null;
  }

  private matchesFilter(ev: MockSseEvent): boolean {
    if (!this.endpointIdFilter) return true;
    if (ev.type === 'delivery.updated') {
      return ev.delivery.endpoint_id === this.endpointIdFilter;
    }
    if (ev.type === 'endpoint.circuit') {
      return ev.endpoint_id === this.endpointIdFilter;
    }
    return true;
  }

  private dispatchNamedEvent(eventName: string, data: string): void {
    const msg = new MessageEvent<string>(eventName, { data, origin: 'mock://hookrelay' });
    const set = this.listeners.get(eventName);
    if (set) {
      for (const listener of [...set]) {
        listener(msg);
      }
    }
    if (eventName === 'message' && this.onmessage) {
      this.onmessage(msg);
    }
  }

  addEventListener(type: string, listener: MockEventSourceListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: MockEventSourceListener): void {
    const set = this.listeners.get(type);
    if (!set) return;
    set.delete(listener);
  }

  close(): void {
    if (this.readyState === MockEventSource.CLOSED) return;
    this.readyState = MockEventSource.CLOSED;
    if (this.openTimer !== null) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
    this.unsubscribeInternal?.();
    this.unsubscribeInternal = null;
    this.listeners.clear();
  }
}

export function createMockEventSource(endpointId?: string): MockEventSource {
  const query = endpointId ? `?endpoint_id=${encodeURIComponent(endpointId)}` : '';
  return new MockEventSource(`/v1/stream${query}`);
}

let mockAllowPrivateTargets = false;

export function setMockAllowPrivateTargets(allowed: boolean): void {
  mockAllowPrivateTargets = allowed;
}

function parseIpv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const val = Number.parseInt(part.slice(2), 16);
    return Number.isFinite(val) ? val : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const val = Number.parseInt(part, 8);
    return Number.isFinite(val) ? val : null;
  }
  if (/^(0|[1-9]\d*)$/.test(part)) {
    const val = Number.parseInt(part, 10);
    return Number.isFinite(val) ? val : null;
  }
  return null;
}

function normalizeAlternateIpv4(host: string): string | null {
  const parts = host.split('.');
  if (parts.length === 1) {
    const n = parseIpv4Part(parts[0]);
    if (n === null || n < 0 || n > 0xffffffff) return null;
    return [
      (n >>> 24) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    ].join('.');
  }
  if (parts.length === 4) {
    const nums = parts.map(parseIpv4Part);
    if (nums.some((n) => n === null || n < 0 || n > 255)) return null;
    return nums.join('.');
  }
  return null;
}

function simulateMockSsrfCheck(rawUrl: string): SsrfCheckResponse {
  const allowPrivate = mockAllowPrivateTargets;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: allowPrivate,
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
      allow_private_targets: allowPrivate,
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
      allow_private_targets: allowPrivate,
      host: parsed.hostname || null,
      resolved: [],
      reason: 'URL scheme must be http or https',
      category: 'bad_scheme',
    };
  }

  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  if (!allowPrivate && port !== 80 && port !== 443) {
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: allowPrivate,
      host: parsed.hostname,
      resolved: [],
      reason: `Port ${port} is not in SSRF_ALLOWED_PORTS (80, 443)`,
      category: 'bad_port',
    };
  }

  const host = parsed.hostname.toLowerCase();
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

  const classifyIpv4Str = (
    ip: string,
  ): { ip: string; allowed: boolean; category: SsrfCategory; reason?: string } | null => {
    const normalized = normalizeAlternateIpv4(ip);
    if (!normalized) return null;
    const parts = normalized.split('.').map(Number);
    const [a, b, c, d] = parts;
    if (a === 169 && b === 254 && c === 169 && d === 254) {
      return {
        ip: normalized,
        allowed: false,
        category: 'cloud_metadata',
        reason: `Blocked ${normalized}: cloud metadata endpoint (169.254.169.254) is always forbidden`,
      };
    }
    if (a === 169 && b === 254) {
      return {
        ip: normalized,
        allowed: false,
        category: 'link_local',
        reason: `Blocked ${normalized}: link-local address (169.254.0.0/16) is always forbidden`,
      };
    }
    if (a === 127) {
      return {
        ip: normalized,
        allowed: allowPrivate,
        category: 'loopback',
        reason: allowPrivate
          ? undefined
          : `Blocked ${normalized}: loopback address (127.0.0.0/8)`,
      };
    }
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return {
        ip: normalized,
        allowed: allowPrivate,
        category: 'private',
        reason: allowPrivate ? undefined : `Blocked ${normalized}: private RFC1918 address`,
      };
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return {
        ip: normalized,
        allowed: false,
        category: 'cgnat',
        reason: `Blocked ${normalized}: CGNAT address space (100.64.0.0/10)`,
      };
    }
    if (a === 0) {
      return {
        ip: normalized,
        allowed: false,
        category: 'unspecified',
        reason: `Blocked ${normalized}: unspecified address (0.0.0.0/8)`,
      };
    }
    if (a >= 224 && a <= 239) {
      return {
        ip: normalized,
        allowed: false,
        category: 'multicast',
        reason: `Blocked ${normalized}: multicast address (224.0.0.0/4)`,
      };
    }
    if ((a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 240) {
      return {
        ip: normalized,
        allowed: false,
        category: 'reserved',
        reason: `Blocked ${normalized}: reserved address`,
      };
    }
    return { ip: normalized, allowed: true, category: 'public' };
  };

  if (bareHost === '::' || bareHost === '0:0:0:0:0:0:0:0') {
    const verdict: ResolvedIpVerdict = { ip: '::', allowed: false, category: 'unspecified' };
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: allowPrivate,
      host: parsed.hostname,
      resolved: [verdict],
      reason: 'Blocked IPv6 literal ::: unspecified address (::/128)',
      category: 'unspecified',
    };
  }

  if (bareHost === '::1') {
    const verdict: ResolvedIpVerdict = { ip: '::1', allowed: allowPrivate, category: 'loopback' };
    return {
      url: rawUrl,
      allowed: allowPrivate,
      allow_private_targets: allowPrivate,
      host: parsed.hostname,
      resolved: [verdict],
      reason: allowPrivate ? null : 'Blocked IPv6 literal ::1: loopback address',
      category: allowPrivate ? null : 'loopback',
    };
  }

  if (bareHost === 'fd00:ec2::254') {
    const verdict: ResolvedIpVerdict = {
      ip: bareHost,
      allowed: false,
      category: 'cloud_metadata',
    };
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: allowPrivate,
      host: parsed.hostname,
      resolved: [verdict],
      reason: 'Blocked IPv6 literal fd00:ec2::254: cloud metadata endpoint is always forbidden',
      category: 'cloud_metadata',
    };
  }

  if (/^fe[89ab][0-9a-f]?:/i.test(bareHost)) {
    const verdict: ResolvedIpVerdict = { ip: bareHost, allowed: false, category: 'link_local' };
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: allowPrivate,
      host: parsed.hostname,
      resolved: [verdict],
      reason: `Blocked IPv6 literal ${bareHost}: link-local address (fe80::/10) is always forbidden`,
      category: 'link_local',
    };
  }

  if (/^f[cd][0-9a-f]{2}:/i.test(bareHost)) {
    const verdict: ResolvedIpVerdict = {
      ip: bareHost,
      allowed: allowPrivate,
      category: 'ipv6_ula',
    };
    return {
      url: rawUrl,
      allowed: allowPrivate,
      allow_private_targets: allowPrivate,
      host: parsed.hostname,
      resolved: [verdict],
      reason: allowPrivate ? null : `Blocked IPv6 literal ${bareHost}: IPv6 ULA (fc00::/7)`,
      category: allowPrivate ? null : 'ipv6_ula',
    };
  }

  if (/^ff[0-9a-f]{2}:/i.test(bareHost)) {
    const verdict: ResolvedIpVerdict = { ip: bareHost, allowed: false, category: 'multicast' };
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: allowPrivate,
      host: parsed.hostname,
      resolved: [verdict],
      reason: `Blocked IPv6 literal ${bareHost}: multicast address (ff00::/8)`,
      category: 'multicast',
    };
  }

  if (
    bareHost.startsWith('::ffff:') ||
    bareHost.startsWith('0:0:0:0:0:ffff:') ||
    bareHost.startsWith('64:ff9b:') ||
    bareHost.startsWith('2002:') ||
    bareHost === '2001::' ||
    bareHost.startsWith('2001:0:')
  ) {
    const verdict: ResolvedIpVerdict = {
      ip: bareHost,
      allowed: false,
      category: 'ipv6_embedded_v4',
    };
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: allowPrivate,
      host: parsed.hostname,
      resolved: [verdict],
      reason: `Blocked IPv6 literal ${bareHost}: IPv6 address embedding IPv4 is forbidden`,
      category: 'ipv6_embedded_v4',
    };
  }

  if (bareHost === 'metadata.google.internal') {
    return {
      url: rawUrl,
      allowed: false,
      allow_private_targets: allowPrivate,
      host: bareHost,
      resolved: [{ ip: '169.254.169.254', allowed: false, category: 'cloud_metadata' }],
      reason: 'Blocked resolved IP 169.254.169.254: cloud metadata endpoint (169.254.169.254) is always forbidden',
      category: 'cloud_metadata',
    };
  }

  if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
    return {
      url: rawUrl,
      allowed: allowPrivate,
      allow_private_targets: allowPrivate,
      host: bareHost,
      resolved: [{ ip: '127.0.0.1', allowed: allowPrivate, category: 'loopback' }],
      reason: allowPrivate ? null : 'Blocked resolved IP 127.0.0.1: loopback address (127.0.0.0/8)',
      category: allowPrivate ? null : 'loopback',
    };
  }

  const ipv4 = classifyIpv4Str(bareHost);
  if (ipv4) {
    return {
      url: rawUrl,
      allowed: ipv4.allowed,
      allow_private_targets: allowPrivate,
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
      allow_private_targets: allowPrivate,
      host: bareHost,
      resolved: [],
      reason: 'Hostname could not be resolved',
      category: 'unresolvable',
    };
  }

  return {
    url: rawUrl,
    allowed: true,
    allow_private_targets: allowPrivate,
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
    const secret = generateSecret();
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
    store.secretsByEndpoint.set(endpoint.id, [
      { secret, createdAt, expiresAt: null },
    ]);
    store.circuitMetaByEndpoint.set(endpoint.id, {
      openCount: 0,
      probeInFlight: false,
      openTimerId: null,
    });
    return {
      ...endpoint,
      secret,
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

    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expireIso = new Date(nowMs + overlapSecs * 1000).toISOString();
    const existing = store.secretsByEndpoint.get(endpointId) ?? [];
    const updatedSecrets = existing.map((rec) => {
      const stillActive = rec.expiresAt === null || Date.parse(rec.expiresAt) > nowMs;
      if (!stillActive) return rec;
      const nextExpiry =
        rec.expiresAt === null || Date.parse(rec.expiresAt) > nowMs + overlapSecs * 1000
          ? expireIso
          : rec.expiresAt;
      return { ...rec, expiresAt: nextExpiry };
    });

    const newSecret = generateSecret();
    updatedSecrets.push({ secret: newSecret, createdAt, expiresAt: null });
    store.secretsByEndpoint.set(endpointId, updatedSecrets);
    return { secret: newSecret };
  },

  async resetEndpointCircuit(endpointId: string): Promise<Endpoint> {
    const idx = store.endpoints.findIndex((ep) => ep.id === endpointId);
    if (idx === -1) {
      throw new ApiHttpError(404, 'not_found', `Endpoint ${endpointId} not found.`);
    }
    const meta = getOrCreateCircuitMeta(store, endpointId);
    clearCircuitOpenTimer(meta);
    meta.openCount = 0;
    meta.probeInFlight = false;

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
    wakeHeldDeliveriesForEndpoint(store, endpointId, false);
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
        ep.status !== 'disabled' &&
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

    emitMockSse({ type: 'event.created', event });
    for (const del of newDeliveries) {
      emitMockSse({ type: 'delivery.updated', delivery: del });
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

  async getMe(apiKey?: string): Promise<MeResponse> {
    const { key } = assertMockAuthAndRateLimit(apiKey ?? MOCK_DEFAULT_API_KEY);
    return {
      tenant: { id: '00000000-0000-0000-0000-000000000001', name: 'default (mock)' },
      api_key: { id: key.id, name: key.name, prefix: key.prefix },
    };
  },

  async listApiKeys(params?: PaginationParams): Promise<ApiKeyListResponse> {
    const offset = decodeCursor(params?.cursor);
    const limit = clampLimit(params?.limit);
    const slice = store.apiKeys.slice(offset, offset + limit);
    const next_cursor =
      offset + limit < store.apiKeys.length ? encodeCursor(offset + limit) : null;
    return {
      data: slice.map((item) => ({ ...item })),
      next_cursor,
    };
  },

  async createApiKey(input: CreateApiKeyRequest): Promise<CreateApiKeyResponse> {
    const cleanName = input.name.trim();
    if (!cleanName || cleanName.length > 100) {
      throw new ApiHttpError(422, 'validation_error', 'Validation failed', [
        { field: 'name', message: 'name must be between 1 and 100 characters' },
      ]);
    }
    const id = makeUuid();
    const suffix = Math.random().toString(36).slice(2, 6).padEnd(4, '0').slice(0, 4);
    const prefix = `mock_${suffix}`;
    const secret = generateSecret().replace('whsec_', '').replace(/[^A-Za-z0-9_-]/g, 'a');
    const fullKey = `hrk_${prefix}_${secret.slice(0, 43).padEnd(43, 'A')}`;
    const created_at = new Date().toISOString();
    const record: ApiKeyRecord = {
      id,
      name: cleanName,
      prefix,
      created_at,
      last_used_at: null,
      revoked_at: null,
    };
    store.apiKeys.unshift(record);
    store.apiKeyByToken.set(fullKey, id);
    return {
      id,
      name: cleanName,
      prefix,
      created_at,
      key: fullKey,
    };
  },

  async revokeApiKey(keyId: string): Promise<void> {
    const target = store.apiKeys.find((k) => k.id === keyId);
    if (!target) {
      throw new ApiHttpError(404, 'not_found', 'API key not found');
    }
    if (target.revoked_at === null) {
      const activeCount = store.apiKeys.filter((k) => k.revoked_at === null).length;
      if (activeCount <= 1) {
        throw new ApiHttpError(
          409,
          'last_key',
          "Cannot revoke the tenant's last active API key",
        );
      }
      target.revoked_at = new Date().toISOString();
    }
  },
};

export function setMockRateLimitConfig(opts: {
  limit?: number;
  remaining?: number;
  force429Count?: number;
  retryAfterSecs?: number;
  enforceExhaustion?: boolean;
}): void {
  if (opts.limit !== undefined) {
    store.rateLimit.limit = Math.max(1, Math.floor(opts.limit));
  }
  if (opts.remaining !== undefined) {
    store.rateLimit.remaining = Math.max(0, Math.floor(opts.remaining));
  }
  if (opts.force429Count !== undefined) {
    store.rateLimit.force429Count = Math.max(0, Math.floor(opts.force429Count));
  }
  if (opts.retryAfterSecs !== undefined) {
    store.rateLimit.retryAfterSecs = Math.max(1, Math.floor(opts.retryAfterSecs));
  }
  if (opts.enforceExhaustion !== undefined) {
    store.rateLimit.enforceExhaustion = opts.enforceExhaustion;
  }
}

export function getMockRateLimitInfo(): RateLimitInfo {
  return {
    limit: store.rateLimit.limit,
    remaining: store.rateLimit.remaining,
  };
}

export function assertMockAuthAndRateLimit(apiKey: string | null | undefined): {
  key: ApiKeyRecord;
  rateLimit: RateLimitInfo;
} {
  const trimmed = (apiKey ?? '').trim();
  if (!trimmed.startsWith('hrk_mock_')) {
    throw new ApiHttpError(401, 'unauthorized', 'Invalid or missing API key');
  }

  const matchedId = store.apiKeyByToken.get(trimmed);
  let matched: ApiKeyRecord | undefined;
  if (matchedId) {
    matched = store.apiKeys.find((k) => k.id === matchedId && k.revoked_at === null);
  } else {
    matched = store.apiKeys.find((k) => k.revoked_at === null);
  }

  if (!matched) {
    throw new ApiHttpError(401, 'unauthorized', 'Invalid or missing API key');
  }

  if (
    store.rateLimit.force429Count > 0 ||
    (store.rateLimit.enforceExhaustion && store.rateLimit.remaining <= 0)
  ) {
    if (store.rateLimit.force429Count > 0) {
      store.rateLimit.force429Count -= 1;
    }
    const rateLimit: RateLimitInfo = {
      limit: store.rateLimit.limit,
      remaining: 0,
    };
    store.rateLimit.remaining = 0;
    throw new ApiHttpError(
      429,
      'rate_limit_exceeded',
      'Rate limit exceeded',
      [],
      store.rateLimit.retryAfterSecs,
      rateLimit,
    );
  }

  matched.last_used_at = new Date().toISOString();
  if (store.rateLimit.enforceExhaustion) {
    store.rateLimit.remaining = Math.max(0, store.rateLimit.remaining - 1);
  } else {
    store.rateLimit.remaining = Math.max(1, store.rateLimit.remaining - 1);
  }

  return {
    key: matched,
    rateLimit: {
      limit: store.rateLimit.limit,
      remaining: store.rateLimit.remaining,
    },
  };
}

function validateMockWhsec(secret: string): string | null {
  const trimmed = secret.trim();
  if (!trimmed.startsWith('whsec_')) {
    return "signing_secret must start with 'whsec_'";
  }
  const encoded = trimmed.slice('whsec_'.length);
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    return "signing_secret must contain valid base64 after 'whsec_'";
  }
  try {
    const bin = atob(encoded);
    if (bin.length === 0) return 'signing_secret decoded key must not be empty';
  } catch {
    return "signing_secret must contain valid base64 after 'whsec_'";
  }
  return null;
}

export const mockReceiverApi = {
  async getConfig(name: string): Promise<MockReceiverConfig> {
    const slot = getOrCreateMockReceiverSlot(store, name.trim());
    return { ...slot.config };
  },

  async updateConfig(
    name: string,
    config: Partial<MockReceiverConfig>,
  ): Promise<MockReceiverConfig> {
    const slot = getOrCreateMockReceiverSlot(store, name.trim());
    const next: MockReceiverConfig = {
      failure_rate: config.failure_rate ?? slot.config.failure_rate,
      fail_status: config.fail_status ?? slot.config.fail_status,
      latency_ms: config.latency_ms ?? slot.config.latency_ms,
      signing_secret:
        config.signing_secret !== undefined
          ? config.signing_secret
            ? config.signing_secret.trim()
            : null
          : slot.config.signing_secret,
      reject_invalid: config.reject_invalid ?? slot.config.reject_invalid,
    };

    if (
      !Number.isFinite(next.failure_rate) ||
      next.failure_rate < 0 ||
      next.failure_rate > 1
    ) {
      throw new Error('failure_rate must be between 0.0 and 1.0');
    }
    if (!Number.isInteger(next.fail_status) || next.fail_status < 100 || next.fail_status > 599) {
      throw new Error('fail_status must be between 100 and 599');
    }
    if (!Number.isInteger(next.latency_ms) || next.latency_ms < 0 || next.latency_ms > 30000) {
      throw new Error('latency_ms must be between 0 and 30000');
    }
    if (next.signing_secret !== null) {
      const secretErr = validateMockWhsec(next.signing_secret);
      if (secretErr) {
        throw new Error(secretErr);
      }
    }

    slot.config = next;
    return { ...slot.config };
  },

  async listReceived(
    name: string,
  ): Promise<{ count: number; data: MockNamedRecordedRequest[] }> {
    const slot = getOrCreateMockReceiverSlot(store, name.trim());
    return {
      count: slot.received.length,
      data: slot.received.map((item) => ({
        ...item,
        headers: { ...item.headers },
      })),
    };
  },

  async clearReceived(name: string): Promise<void> {
    const slot = getOrCreateMockReceiverSlot(store, name.trim());
    slot.received = [];
  },

  async receiveSimulated(
    name: string,
    headers: Record<string, string>,
    body: string,
    nowUnixSecs?: number,
  ): Promise<{ status: number; signature_valid: boolean | null }> {
    const slot = getOrCreateMockReceiverSlot(store, name.trim());
    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      lowerHeaders[k.toLowerCase()] = v;
    }

    let signatureValid: boolean | null = null;
    if (slot.config.signing_secret) {
      signatureValid = verifyStandardWebhookSync(
        slot.config.signing_secret,
        lowerHeaders['webhook-id'] ?? '',
        lowerHeaders['webhook-timestamp'] ?? '',
        lowerHeaders['webhook-signature'] ?? '',
        body,
        nowUnixSecs,
      );
    }

    let status = 200;
    if (signatureValid === false && slot.config.reject_invalid) {
      status = 401;
    } else if (
      slot.config.failure_rate > 0 &&
      (slot.config.failure_rate >= 1 || Math.random() < slot.config.failure_rate)
    ) {
      status = slot.config.fail_status;
    }

    slot.received.unshift({
      received_at: new Date().toISOString(),
      headers: lowerHeaders,
      body,
      responded_with: status,
      signature_valid: signatureValid,
    });
    if (slot.received.length > 50) {
      slot.received.length = 50;
    }
    return { status, signature_valid: signatureValid };
  },
};
