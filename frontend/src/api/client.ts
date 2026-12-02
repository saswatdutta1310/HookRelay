import { z } from 'zod';
import { mockApi } from './mock';
import {
  ApiErrorBodySchema,
  ApiHttpError,
  AttemptListResponseSchema,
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
  type Event,
  type EventListResponse,
  type HealthzResponse,
  type PaginationParams,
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

async function requestJson<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
): Promise<T> {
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

  return validateResponse(schema, json, path);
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

  async createEvent(input: CreateEventRequest): Promise<CreateEventResponse> {
    const data = USE_MOCK
      ? await mockApi.createEvent(input)
      : await requestJson('/v1/events', CreateEventResponseSchema, {
          method: 'POST',
          body: JSON.stringify(input),
        });
    return validateResponse(CreateEventResponseSchema, data, 'POST /v1/events');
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
};
