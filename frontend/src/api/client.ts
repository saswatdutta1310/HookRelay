import { z } from 'zod';
import { getStoredApiKey } from './authStorage';
import {
  assertMockAuthAndRateLimit,
  createMockEventSource,
  mockApi,
} from './mock';
import {
  ApiErrorBodySchema,
  ApiHttpError,
  ApiKeyListResponseSchema,
  AttemptListResponseSchema,
  BulkReplayResponseSchema,
  ContractDriftError,
  CreateApiKeyResponseSchema,
  CreateEndpointResponseSchema,
  CreateEventResponseSchema,
  DeliveryListResponseSchema,
  DeliverySchema,
  EndpointListResponseSchema,
  EndpointSchema,
  EventListResponseSchema,
  EventSchema,
  HealthzResponseSchema,
  MeResponseSchema,
  RateLimitInfoSchema,
  RotateSecretResponseSchema,
  SseAttemptCreatedSchema,
  SseDeliveryUpdatedSchema,
  SseEndpointCircuitSchema,
  SseEventCreatedSchema,
  SsrfCheckResponseSchema,
  StatsResponseSchema,
  type ApiKeyListResponse,
  type Attempt,
  type AttemptListResponse,
  type BulkReplayRequest,
  type BulkReplayResponse,
  type CreateApiKeyResponse,
  type CreateEndpointRequest,
  type CreateEndpointResponse,
  type CreateEventRequest,
  type CreateEventResult,
  type Delivery,
  type DeliveryListParams,
  type DeliveryListResponse,
  type Endpoint,
  type EndpointCircuit,
  type EndpointListResponse,
  type Event,
  type EventListResponse,
  type HealthzResponse,
  type MeResponse,
  type PaginationParams,
  type RateLimitInfo,
  type RotateSecretResponse,
  type SsrfCheckResponse,
  type StatsResponse,
} from './types';

export const USE_MOCK = import.meta.env.VITE_USE_MOCK !== 'false';

interface ClientAuthHooks {
  onUnauthorized?: () => void;
  onRateLimited?: (retryAfterSecs: number) => void;
  onRateLimitUpdate?: (info: RateLimitInfo) => void;
}

let authHooks: ClientAuthHooks = {};
let lastRateLimit: RateLimitInfo | null = null;

export function setClientAuthHooks(hooks: ClientAuthHooks): void {
  authHooks = hooks;
}

export function parseRetryAfterHeader(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? Math.max(1, parsed) : 1;
  }
  const timestampMs = Date.parse(raw);
  if (Number.isFinite(timestampMs)) {
    return Math.max(1, Math.ceil((timestampMs - Date.now()) / 1000));
  }
  return undefined;
}

export function parseRateLimitHeaders(headers: Headers): RateLimitInfo | undefined {
  const limitRaw = headers.get('ratelimit-limit')?.trim();
  const remainingRaw = headers.get('ratelimit-remaining')?.trim();
  if (!limitRaw || !remainingRaw) return undefined;
  if (!/^\d+$/.test(limitRaw) || !/^\d+$/.test(remainingRaw)) return undefined;
  const parsed = RateLimitInfoSchema.safeParse({
    limit: Number.parseInt(limitRaw, 10),
    remaining: Number.parseInt(remainingRaw, 10),
  });
  return parsed.success ? parsed.data : undefined;
}

function recordRateLimit(info: RateLimitInfo | undefined): void {
  if (!info) return;
  lastRateLimit = info;
  authHooks.onRateLimitUpdate?.(info);
}

async function runMockRequest<T>(
  fn: () => Promise<T>,
  options?: { apiKeyOverride?: string; skipUnauthorizedHook?: boolean },
): Promise<T> {
  const token = options?.apiKeyOverride ?? getStoredApiKey(USE_MOCK);
  try {
    const { rateLimit } = assertMockAuthAndRateLimit(token);
    recordRateLimit(rateLimit);
    return await fn();
  } catch (err: unknown) {
    if (err instanceof ApiHttpError) {
      if (err.rateLimit) {
        recordRateLimit(err.rateLimit);
      }
      if (err.status === 401 && !options?.skipUnauthorizedHook) {
        authHooks.onUnauthorized?.();
      }
      if (err.status === 429) {
        authHooks.onRateLimited?.(err.retryAfterSecs ?? 1);
      }
    }
    throw err;
  }
}

function validateResponse<T>(
  schema: z.ZodType<T>,
  payload: unknown,
  endpoint: string,
): T {
  if (!import.meta.env.DEV) {
    return payload as T;
  }

  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    console.error(`[HookRelay Contract Drift] ${endpoint}`, parsed.error.issues, payload);
    throw new ContractDriftError(endpoint, parsed.error.issues);
  }
  return parsed.data;
}

function buildQueryString(params?: Record<string, string | number | undefined>): string {
  if (!params) return '';
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      search.set(key, String(value));
    }
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

async function executeApiRequest(
  path: string,
  init?: RequestInit & { apiKeyOverride?: string; skipUnauthorizedHook?: boolean },
): Promise<{ response: Response; text: string }> {
  const token = init?.apiKeyOverride ?? getStoredApiKey(USE_MOCK);
  const needsAuth = path.startsWith('/v1');
  const headers: Record<string, string> = {
    ...(init?.body ? { 'content-type': 'application/json' } : {}),
    ...(needsAuth && token ? { authorization: `Bearer ${token}` } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  };

  const response = await fetch(path, {
    ...init,
    headers,
  });

  const parsedRateLimit = parseRateLimitHeaders(response.headers);
  recordRateLimit(parsedRateLimit);

  const text = await response.text();
  if (!response.ok) {
    let json: unknown = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        // Fall through to status handling below.
      }
    }

    const retryAfterSecs = parseRetryAfterHeader(response.headers);

    if (response.status === 401 && !init?.skipUnauthorizedHook) {
      authHooks.onUnauthorized?.();
    }
    if (response.status === 429) {
      const effectiveRateLimit: RateLimitInfo = parsedRateLimit ?? {
        limit: lastRateLimit?.limit ?? 100,
        remaining: 0,
      };
      recordRateLimit(effectiveRateLimit);
      authHooks.onRateLimited?.(retryAfterSecs ?? 1);
    }

    const parsedErr = ApiErrorBodySchema.safeParse(json);
    if (parsedErr.success) {
      const { code, message, details } = parsedErr.data.error;
      throw new ApiHttpError(
        response.status,
        code,
        message,
        details ?? [],
        retryAfterSecs,
        parsedRateLimit,
      );
    }
    if (json === null && text.length > 0) {
      throw new ApiHttpError(
        response.status,
        'bad_request',
        `Expected JSON response from ${path} (HTTP ${response.status}).`,
        [],
        retryAfterSecs,
        parsedRateLimit,
      );
    }
    if (import.meta.env.DEV) {
      console.error(`[HookRelay Error Contract Drift] ${path}`, json);
      throw new ContractDriftError(`${path} (HTTP ${response.status} error body)`, parsedErr.error.issues);
    }
    throw new ApiHttpError(
      response.status,
      'internal',
      `Request to ${path} failed with HTTP ${response.status}.`,
      [],
      retryAfterSecs,
      parsedRateLimit,
    );
  }

  return { response, text };
}

async function requestJsonWithHeaders<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit & { apiKeyOverride?: string; skipUnauthorizedHook?: boolean },
): Promise<{ data: T; headers: Headers; status: number }> {
  const { response, text } = await executeApiRequest(path, init);
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new ApiHttpError(
        response.status,
        'bad_request',
        `Expected JSON response from ${path} (HTTP ${response.status}).`,
      );
    }
  }

  return {
    data: validateResponse(schema, json, path),
    headers: response.headers,
    status: response.status,
  };
}

async function requestNoContent(
  path: string,
  init?: RequestInit,
): Promise<void> {
  await executeApiRequest(path, init);
}

async function requestJson<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit & { apiKeyOverride?: string; skipUnauthorizedHook?: boolean },
): Promise<T> {
  const { data } = await requestJsonWithHeaders(path, schema, init);
  return data;
}

export interface StreamHandlers {
  onDeliveryUpdated?: (delivery: Delivery) => void;
  onAttemptCreated?: (deliveryId: string, attempt: Attempt) => void;
  onEndpointCircuit?: (endpointId: string, circuit: EndpointCircuit) => void;
  onEventCreated?: (event: Event) => void;
  onResync?: () => void;
  onStatusChange?: (status: 'connected' | 'reconnecting' | 'closed') => void;
}

export interface StreamEventSourceLike {
  onopen: ((ev: globalThis.Event) => unknown) | null;
  onerror: ((ev: globalThis.Event) => unknown) | null;
  addEventListener: (
    type: string,
    listener: (ev: MessageEvent<string>) => void,
  ) => void;
  close: () => void;
}

const STREAM_BACKOFF_BASE_MS = 1000;
const STREAM_BACKOFF_MAX_MS = 30_000;

export function computeStreamReconnectDelayMs(
  attempt: number,
  baseMs = STREAM_BACKOFF_BASE_MS,
  maxMs = STREAM_BACKOFF_MAX_MS,
): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  return exp;
}

export function connectStreamWithBackoff(
  createSource: () => StreamEventSourceLike,
  handlers: StreamHandlers,
  options?: {
    initialConnected?: boolean;
    baseBackoffMs?: number;
    maxBackoffMs?: number;
  },
): () => void {
  let disposed = false;
  let retryAttempt = 0;
  let hasOpenedOnce = false;
  let needsResyncOnOpen = false;
  let currentEs: StreamEventSourceLike | null = null;
  let reconnectTimerId: number | null = null;

  const baseMs = options?.baseBackoffMs ?? STREAM_BACKOFF_BASE_MS;
  const maxMs = options?.maxBackoffMs ?? STREAM_BACKOFF_MAX_MS;

  const clearReconnectTimer = () => {
    if (reconnectTimerId !== null) {
      window.clearTimeout(reconnectTimerId);
      reconnectTimerId = null;
    }
  };

  const attachListeners = (es: StreamEventSourceLike) => {
    es.onopen = () => {
      if (disposed) return;
      const shouldResync = hasOpenedOnce && needsResyncOnOpen;
      hasOpenedOnce = true;
      needsResyncOnOpen = false;
      retryAttempt = 0;
      handlers.onStatusChange?.('connected');
      if (shouldResync) {
        handlers.onResync?.();
      }
    };

    es.onerror = () => {
      if (disposed) return;
      needsResyncOnOpen = true;
      handlers.onStatusChange?.('reconnecting');
      es.close();
      if (currentEs === es) {
        currentEs = null;
      }
      if (reconnectTimerId !== null) return;
      const delayMs = computeStreamReconnectDelayMs(retryAttempt, baseMs, maxMs);
      retryAttempt += 1;
      reconnectTimerId = window.setTimeout(() => {
        reconnectTimerId = null;
        if (!disposed) {
          connect();
        }
      }, delayMs);
    };

    es.addEventListener('delivery.updated', (event: MessageEvent<string>) => {
      try {
        const parsed = SseDeliveryUpdatedSchema.safeParse(JSON.parse(event.data));
        if (parsed.success) {
          handlers.onDeliveryUpdated?.(parsed.data.delivery);
        }
      } catch {
        // Ignore malformed SSE JSON frames.
      }
    });

    es.addEventListener('attempt.created', (event: MessageEvent<string>) => {
      try {
        const parsed = SseAttemptCreatedSchema.safeParse(JSON.parse(event.data));
        if (parsed.success) {
          handlers.onAttemptCreated?.(parsed.data.delivery_id, parsed.data.attempt);
        }
      } catch {
        // Ignore malformed SSE JSON frames.
      }
    });

    es.addEventListener('endpoint.circuit', (event: MessageEvent<string>) => {
      try {
        const parsed = SseEndpointCircuitSchema.safeParse(JSON.parse(event.data));
        if (parsed.success) {
          handlers.onEndpointCircuit?.(parsed.data.endpoint_id, parsed.data.circuit);
        }
      } catch {
        // Ignore malformed SSE JSON frames.
      }
    });

    es.addEventListener('event.created', (event: MessageEvent<string>) => {
      try {
        const parsed = SseEventCreatedSchema.safeParse(JSON.parse(event.data));
        if (parsed.success) {
          handlers.onEventCreated?.(parsed.data.event);
        }
      } catch {
        // Ignore malformed SSE JSON frames.
      }
    });

    es.addEventListener('resync', () => {
      handlers.onResync?.();
    });
  };

  const connect = () => {
    if (disposed) return;
    const es = createSource();
    currentEs = es;
    attachListeners(es);
  };

  if (options?.initialConnected) {
    hasOpenedOnce = true;
    handlers.onStatusChange?.('connected');
  }
  connect();

  return () => {
    disposed = true;
    clearReconnectTimer();
    currentEs?.close();
    currentEs = null;
    handlers.onStatusChange?.('closed');
  };
}

export function createFetchEventSource(
  url: string,
  apiKey: string,
  options?: {
    onUnauthorized?: () => void;
    onRateLimited?: (retryAfterSecs: number) => void;
    onRateLimitUpdate?: (info: RateLimitInfo) => void;
  },
): StreamEventSourceLike {
  const controller = new AbortController();
  const listeners = new Map<string, Set<(ev: MessageEvent<string>) => void>>();
  let closed = false;

  const source: StreamEventSourceLike = {
    onopen: null,
    onerror: null,
    addEventListener(type, listener) {
      const existing = listeners.get(type) ?? new Set();
      existing.add(listener);
      listeners.set(type, existing);
    },
    close() {
      if (closed) return;
      closed = true;
      controller.abort();
    },
  };

  const dispatchFrame = (rawFrame: string) => {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of rawFrame.split('\n')) {
      if (rawLine.length === 0 || rawLine.startsWith(':')) {
        continue;
      }
      const colonIdx = rawLine.indexOf(':');
      const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : rawLine.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
      if (field === 'event') {
        eventName = value || 'message';
      } else if (field === 'data') {
        dataLines.push(value);
      }
    }
    if (dataLines.length === 0) return;
    const msg = new MessageEvent<string>(eventName, { data: dataLines.join('\n') });
    for (const listener of listeners.get(eventName) ?? []) {
      listener(msg);
    }
  };

  void (async () => {
    try {
      const response = await fetch(url, {
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: 'text/event-stream',
        },
        cache: 'no-store',
        signal: controller.signal,
      });

      const rateLimit = parseRateLimitHeaders(response.headers);
      if (rateLimit) {
        options?.onRateLimitUpdate?.(rateLimit);
      }

      if (response.status === 401) {
        closed = true;
        options?.onUnauthorized?.();
        return;
      }

      if (response.status === 429) {
        const retryAfterSecs = parseRetryAfterHeader(response.headers) ?? 1;
        options?.onRateLimited?.(retryAfterSecs);
        if (!closed) {
          source.onerror?.(new globalThis.Event('error'));
        }
        return;
      }

      if (!response.ok || !response.body) {
        if (!closed) {
          source.onerror?.(new globalThis.Event('error'));
        }
        return;
      }

      source.onopen?.(new globalThis.Event('open'));

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        let sepIndex = buffer.indexOf('\n\n');
        while (sepIndex !== -1) {
          const frame = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);
          dispatchFrame(frame);
          sepIndex = buffer.indexOf('\n\n');
        }
      }

      buffer += decoder.decode().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      if (buffer.trim().length > 0) {
        dispatchFrame(buffer);
      }

      if (!closed) {
        source.onerror?.(new globalThis.Event('error'));
      }
    } catch {
      if (!closed) {
        source.onerror?.(new globalThis.Event('error'));
      }
    }
  })();

  return source;
}

export const apiClient = {
  getLastRateLimit(): RateLimitInfo | null {
    return lastRateLimit;
  },

  async getHealthz(): Promise<HealthzResponse> {
    const data = USE_MOCK
      ? await mockApi.getHealthz()
      : await requestJson('/healthz', HealthzResponseSchema);
    return validateResponse(HealthzResponseSchema, data, 'GET /healthz');
  },

  async getMe(apiKeyOverride?: string): Promise<MeResponse> {
    const skipUnauthorizedHook = apiKeyOverride !== undefined;
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.getMe(apiKeyOverride), {
          apiKeyOverride,
          skipUnauthorizedHook,
        })
      : await requestJson('/v1/me', MeResponseSchema, {
          apiKeyOverride,
          skipUnauthorizedHook,
        });
    return validateResponse(MeResponseSchema, data, 'GET /v1/me');
  },

  async listApiKeys(params?: PaginationParams): Promise<ApiKeyListResponse> {
    const query = buildQueryString({ limit: params?.limit, cursor: params?.cursor });
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.listApiKeys(params))
      : await requestJson(`/v1/api-keys${query}`, ApiKeyListResponseSchema);
    return validateResponse(ApiKeyListResponseSchema, data, 'GET /v1/api-keys');
  },

  async createApiKey(name: string): Promise<CreateApiKeyResponse> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.createApiKey({ name }))
      : await requestJson('/v1/api-keys', CreateApiKeyResponseSchema, {
          method: 'POST',
          body: JSON.stringify({ name }),
        });
    return validateResponse(CreateApiKeyResponseSchema, data, 'POST /v1/api-keys');
  },

  async revokeApiKey(keyId: string): Promise<void> {
    if (USE_MOCK) {
      await runMockRequest(() => mockApi.revokeApiKey(keyId));
      return;
    }
    await requestNoContent(`/v1/api-keys/${encodeURIComponent(keyId)}`, {
      method: 'DELETE',
    });
  },

  async listEndpoints(params?: PaginationParams): Promise<EndpointListResponse> {
    const query = buildQueryString({ limit: params?.limit, cursor: params?.cursor });
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.listEndpoints(params))
      : await requestJson(`/v1/endpoints${query}`, EndpointListResponseSchema);
    return validateResponse(EndpointListResponseSchema, data, 'GET /v1/endpoints');
  },

  async getEndpoint(id: string): Promise<Endpoint> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.getEndpoint(id))
      : await requestJson(`/v1/endpoints/${encodeURIComponent(id)}`, EndpointSchema);
    return validateResponse(EndpointSchema, data, `GET /v1/endpoints/${id}`);
  },

  async createEndpoint(input: CreateEndpointRequest): Promise<CreateEndpointResponse> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.createEndpoint(input))
      : await requestJson('/v1/endpoints', CreateEndpointResponseSchema, {
          method: 'POST',
          body: JSON.stringify(input),
        });
    return validateResponse(CreateEndpointResponseSchema, data, 'POST /v1/endpoints');
  },

  async listEvents(params?: PaginationParams): Promise<EventListResponse> {
    const query = buildQueryString({ limit: params?.limit, cursor: params?.cursor });
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.listEvents(params))
      : await requestJson(`/v1/events${query}`, EventListResponseSchema);
    return validateResponse(EventListResponseSchema, data, 'GET /v1/events');
  },

  async getEvent(id: string): Promise<Event> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.getEvent(id))
      : await requestJson(`/v1/events/${encodeURIComponent(id)}`, EventSchema);
    return validateResponse(EventSchema, data, `GET /v1/events/${id}`);
  },

  async createEvent(
    input: CreateEventRequest,
    options?: { idempotencyKey?: string },
  ): Promise<CreateEventResult> {
    if (USE_MOCK) {
      const res = await runMockRequest(() => mockApi.createEvent(input, options));
      return {
        response: validateResponse(CreateEventResponseSchema, res.response, 'POST /v1/events'),
        replayed: res.replayed,
        status: res.status,
      };
    }

    const headers: Record<string, string> = {};
    if (options?.idempotencyKey !== undefined) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    const { data, headers: respHeaders, status } = await requestJsonWithHeaders(
      '/v1/events',
      CreateEventResponseSchema,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(input),
      },
    );
    const replayed = respHeaders.get('idempotent-replayed')?.toLowerCase() === 'true';
    const expectedStatus: 200 | 202 = replayed ? 200 : 202;
    if (import.meta.env.DEV && status !== expectedStatus) {
      console.error(
        `[HookRelay Contract Drift] POST /v1/events expected HTTP ${expectedStatus} (replayed=${replayed}), got ${status}`,
      );
      throw new ContractDriftError('POST /v1/events', [
        {
          code: 'custom',
          path: ['status'],
          message: `Expected HTTP ${expectedStatus} (replayed=${replayed}), got ${status}`,
        },
      ]);
    }
    return {
      response: validateResponse(CreateEventResponseSchema, data, 'POST /v1/events'),
      replayed,
      status: expectedStatus,
    };
  },

  async listDeliveries(params?: DeliveryListParams): Promise<DeliveryListResponse> {
    const query = buildQueryString({
      event_id: params?.event_id,
      endpoint_id: params?.endpoint_id,
      state: params?.state,
      limit: params?.limit,
      cursor: params?.cursor,
    });
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.listDeliveries(params))
      : await requestJson(`/v1/deliveries${query}`, DeliveryListResponseSchema);
    return validateResponse(DeliveryListResponseSchema, data, 'GET /v1/deliveries');
  },

  async getDelivery(id: string): Promise<Delivery> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.getDelivery(id))
      : await requestJson(`/v1/deliveries/${encodeURIComponent(id)}`, DeliverySchema);
    return validateResponse(DeliverySchema, data, `GET /v1/deliveries/${id}`);
  },

  async listDeliveryAttempts(deliveryId: string): Promise<AttemptListResponse> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.listDeliveryAttempts(deliveryId))
      : await requestJson(
          `/v1/deliveries/${encodeURIComponent(deliveryId)}/attempts`,
          AttemptListResponseSchema,
        );
    return validateResponse(
      AttemptListResponseSchema,
      data,
      `GET /v1/deliveries/${deliveryId}/attempts`,
    );
  },

  async replayDelivery(deliveryId: string): Promise<Delivery> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.replayDelivery(deliveryId))
      : await requestJson(
          `/v1/deliveries/${encodeURIComponent(deliveryId)}/replay`,
          DeliverySchema,
          { method: 'POST' },
        );
    return validateResponse(DeliverySchema, data, `POST /v1/deliveries/${deliveryId}/replay`);
  },

  async bulkReplayDeliveries(filter: BulkReplayRequest): Promise<BulkReplayResponse> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.bulkReplayDeliveries(filter))
      : await requestJson('/v1/deliveries/replay', BulkReplayResponseSchema, {
          method: 'POST',
          body: JSON.stringify(filter),
        });
    return validateResponse(BulkReplayResponseSchema, data, 'POST /v1/deliveries/replay');
  },

  async getStats(): Promise<StatsResponse> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.getStats())
      : await requestJson('/v1/stats', StatsResponseSchema);
    return validateResponse(StatsResponseSchema, data, 'GET /v1/stats');
  },

  async rotateEndpointSecret(
    endpointId: string,
    overlapSecs?: number,
  ): Promise<RotateSecretResponse> {
    const body = overlapSecs === undefined ? {} : { overlap_secs: overlapSecs };
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.rotateEndpointSecret(endpointId, overlapSecs))
      : await requestJson(
          `/v1/endpoints/${encodeURIComponent(endpointId)}/rotate-secret`,
          RotateSecretResponseSchema,
          {
            method: 'POST',
            body: JSON.stringify(body),
          },
        );
    return validateResponse(
      RotateSecretResponseSchema,
      data,
      `POST /v1/endpoints/${endpointId}/rotate-secret`,
    );
  },

  async resetEndpointCircuit(endpointId: string): Promise<Endpoint> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.resetEndpointCircuit(endpointId))
      : await requestJson(
          `/v1/endpoints/${encodeURIComponent(endpointId)}/circuit/reset`,
          EndpointSchema,
          { method: 'POST' },
        );
    return validateResponse(
      EndpointSchema,
      data,
      `POST /v1/endpoints/${endpointId}/circuit/reset`,
    );
  },

  async checkSsrf(url: string): Promise<SsrfCheckResponse> {
    const data = USE_MOCK
      ? await runMockRequest(() => mockApi.checkSsrf(url))
      : await requestJson('/v1/ssrf/check', SsrfCheckResponseSchema, {
          method: 'POST',
          body: JSON.stringify({ url }),
        });
    return validateResponse(SsrfCheckResponseSchema, data, 'POST /v1/ssrf/check');
  },

  subscribeStream(handlers: StreamHandlers, endpointId?: string): () => void {
    const apiKey = getStoredApiKey(USE_MOCK);
    if (!apiKey || (!USE_MOCK && typeof fetch === 'undefined')) {
      handlers.onStatusChange?.('reconnecting');
      return () => {};
    }

    if (USE_MOCK) {
      try {
        const { rateLimit } = assertMockAuthAndRateLimit(apiKey);
        recordRateLimit(rateLimit);
      } catch (err: unknown) {
        if (err instanceof ApiHttpError) {
          if (err.status === 401) {
            authHooks.onUnauthorized?.();
          } else if (err.status === 429) {
            authHooks.onRateLimited?.(err.retryAfterSecs ?? 1);
          }
        }
        handlers.onStatusChange?.('reconnecting');
        return () => {};
      }
    }

    const query = buildQueryString({ endpoint_id: endpointId });
    return connectStreamWithBackoff(
      () =>
        USE_MOCK
          ? createMockEventSource(endpointId)
          : createFetchEventSource(`/v1/stream${query}`, apiKey, {
              onUnauthorized: () => authHooks.onUnauthorized?.(),
              onRateLimited: (retryAfterSecs) => authHooks.onRateLimited?.(retryAfterSecs),
              onRateLimitUpdate: (info) => recordRateLimit(info),
            }),
      handlers,
      { initialConnected: USE_MOCK },
    );
  },
};
