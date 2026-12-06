import { z } from 'zod';
import { createMockEventSource, mockApi } from './mock';
import {
  ApiErrorBodySchema,
  ApiHttpError,
  AttemptListResponseSchema,
  BulkReplayResponseSchema,
  ContractDriftError,
  CreateEndpointResponseSchema,
  CreateEventResponseSchema,
  DeliveryListResponseSchema,
  DeliverySchema,
  EndpointListResponseSchema,
  EndpointSchema,
  EventListResponseSchema,
  EventSchema,
  HealthzResponseSchema,
  RotateSecretResponseSchema,
  SseAttemptCreatedSchema,
  SseDeliveryUpdatedSchema,
  SseEndpointCircuitSchema,
  SseEventCreatedSchema,
  SsrfCheckResponseSchema,
  StatsResponseSchema,
  type Attempt,
  type AttemptListResponse,
  type BulkReplayRequest,
  type BulkReplayResponse,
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
  type PaginationParams,
  type RotateSecretResponse,
  type SsrfCheckResponse,
  type StatsResponse,
} from './types';

export const USE_MOCK = import.meta.env.VITE_USE_MOCK !== 'false';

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

async function requestJsonWithHeaders<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
): Promise<{ data: T; headers: Headers; status: number }> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  });

  const text = await response.text();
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

  if (!response.ok) {
    const parsedErr = ApiErrorBodySchema.safeParse(json);
    if (parsedErr.success) {
      const { code, message, details } = parsedErr.data.error;
      throw new ApiHttpError(response.status, code, message, details ?? []);
    }
    if (import.meta.env.DEV) {
      console.error(`[HookRelay Error Contract Drift] ${path}`, json);
      throw new ContractDriftError(`${path} (HTTP ${response.status} error body)`, parsedErr.error.issues);
    }
    throw new ApiHttpError(
      response.status,
      'internal',
      `Request to ${path} failed with HTTP ${response.status}.`,
    );
  }

  return {
    data: validateResponse(schema, json, path),
    headers: response.headers,
    status: response.status,
  };
}

async function requestJson<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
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

export const apiClient = {
  async getHealthz(): Promise<HealthzResponse> {
    const data = USE_MOCK
      ? await mockApi.getHealthz()
      : await requestJson('/healthz', HealthzResponseSchema);
    return validateResponse(HealthzResponseSchema, data, 'GET /healthz');
  },

  async listEndpoints(params?: PaginationParams): Promise<EndpointListResponse> {
    const query = buildQueryString({ limit: params?.limit, cursor: params?.cursor });
    const data = USE_MOCK
      ? await mockApi.listEndpoints(params)
      : await requestJson(`/v1/endpoints${query}`, EndpointListResponseSchema);
    return validateResponse(EndpointListResponseSchema, data, 'GET /v1/endpoints');
  },

  async getEndpoint(id: string): Promise<Endpoint> {
    const data = USE_MOCK
      ? await mockApi.getEndpoint(id)
      : await requestJson(`/v1/endpoints/${encodeURIComponent(id)}`, EndpointSchema);
    return validateResponse(EndpointSchema, data, `GET /v1/endpoints/${id}`);
  },

  async createEndpoint(input: CreateEndpointRequest): Promise<CreateEndpointResponse> {
    const data = USE_MOCK
      ? await mockApi.createEndpoint(input)
      : await requestJson('/v1/endpoints', CreateEndpointResponseSchema, {
          method: 'POST',
          body: JSON.stringify(input),
        });
    return validateResponse(CreateEndpointResponseSchema, data, 'POST /v1/endpoints');
  },

  async listEvents(params?: PaginationParams): Promise<EventListResponse> {
    const query = buildQueryString({ limit: params?.limit, cursor: params?.cursor });
    const data = USE_MOCK
      ? await mockApi.listEvents(params)
      : await requestJson(`/v1/events${query}`, EventListResponseSchema);
    return validateResponse(EventListResponseSchema, data, 'GET /v1/events');
  },

  async getEvent(id: string): Promise<Event> {
    const data = USE_MOCK
      ? await mockApi.getEvent(id)
      : await requestJson(`/v1/events/${encodeURIComponent(id)}`, EventSchema);
    return validateResponse(EventSchema, data, `GET /v1/events/${id}`);
  },

  async createEvent(
    input: CreateEventRequest,
    options?: { idempotencyKey?: string },
  ): Promise<CreateEventResult> {
    if (USE_MOCK) {
      const res = await mockApi.createEvent(input, options);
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
      ? await mockApi.listDeliveries(params)
      : await requestJson(`/v1/deliveries${query}`, DeliveryListResponseSchema);
    return validateResponse(DeliveryListResponseSchema, data, 'GET /v1/deliveries');
  },

  async getDelivery(id: string): Promise<Delivery> {
    const data = USE_MOCK
      ? await mockApi.getDelivery(id)
      : await requestJson(`/v1/deliveries/${encodeURIComponent(id)}`, DeliverySchema);
    return validateResponse(DeliverySchema, data, `GET /v1/deliveries/${id}`);
  },

  async listDeliveryAttempts(deliveryId: string): Promise<AttemptListResponse> {
    const data = USE_MOCK
      ? await mockApi.listDeliveryAttempts(deliveryId)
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
      ? await mockApi.replayDelivery(deliveryId)
      : await requestJson(
          `/v1/deliveries/${encodeURIComponent(deliveryId)}/replay`,
          DeliverySchema,
          { method: 'POST' },
        );
    return validateResponse(DeliverySchema, data, `POST /v1/deliveries/${deliveryId}/replay`);
  },

  async bulkReplayDeliveries(filter: BulkReplayRequest): Promise<BulkReplayResponse> {
    const data = USE_MOCK
      ? await mockApi.bulkReplayDeliveries(filter)
      : await requestJson('/v1/deliveries/replay', BulkReplayResponseSchema, {
          method: 'POST',
          body: JSON.stringify(filter),
        });
    return validateResponse(BulkReplayResponseSchema, data, 'POST /v1/deliveries/replay');
  },

  async getStats(): Promise<StatsResponse> {
    const data = USE_MOCK
      ? await mockApi.getStats()
      : await requestJson('/v1/stats', StatsResponseSchema);
    return validateResponse(StatsResponseSchema, data, 'GET /v1/stats');
  },

  async rotateEndpointSecret(
    endpointId: string,
    overlapSecs?: number,
  ): Promise<RotateSecretResponse> {
    const body = overlapSecs === undefined ? {} : { overlap_secs: overlapSecs };
    const data = USE_MOCK
      ? await mockApi.rotateEndpointSecret(endpointId, overlapSecs)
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
      ? await mockApi.resetEndpointCircuit(endpointId)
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
      ? await mockApi.checkSsrf(url)
      : await requestJson('/v1/ssrf/check', SsrfCheckResponseSchema, {
          method: 'POST',
          body: JSON.stringify({ url }),
        });
    return validateResponse(SsrfCheckResponseSchema, data, 'POST /v1/ssrf/check');
  },

  subscribeStream(handlers: StreamHandlers, endpointId?: string): () => void {
    if (!USE_MOCK && typeof EventSource === 'undefined') {
      handlers.onStatusChange?.('reconnecting');
      return () => {};
    }

    const query = buildQueryString({ endpoint_id: endpointId });
    return connectStreamWithBackoff(
      () =>
        USE_MOCK
          ? createMockEventSource(endpointId)
          : (new EventSource(`/v1/stream${query}`) as StreamEventSourceLike),
      handlers,
      { initialConnected: USE_MOCK },
    );
  },
};
