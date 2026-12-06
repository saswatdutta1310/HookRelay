import type {
  Delivery,
  DeliveryState,
  Endpoint,
  EndpointCircuit,
  Event,
  EventListItem,
} from './types';
import type { InspectorTarget } from '../components/CenterStreamPanel';

export interface StreamFilters {
  endpointId: string | null;
  eventId: string | null;
  state: DeliveryState | undefined;
}

export interface CircuitToastNotice {
  seq: number;
  variant: 'warning' | 'success';
  title: string;
  message: string;
}

export interface StreamState {
  endpoints: Endpoint[];
  events: EventListItem[];
  deliveries: Delivery[];
  selectedTarget: InspectorTarget;
  liveAttemptTick: number;
  lastUpdatedAt: string | null;
  sseStatus: 'connected' | 'reconnecting' | 'closed';
  resyncSeq: number;
  lastCircuitToast: CircuitToastNotice | null;
}

export const INITIAL_STREAM_STATE: StreamState = {
  endpoints: [],
  events: [],
  deliveries: [],
  selectedTarget: null,
  liveAttemptTick: 0,
  lastUpdatedAt: null,
  sseStatus: 'closed',
  resyncSeq: 0,
  lastCircuitToast: null,
};

export type StreamAction =
  | { type: 'stream/status'; status: 'connected' | 'reconnecting' | 'closed' }
  | {
      type: 'stream/delivery.updated';
      delivery: Delivery;
      filters: StreamFilters;
      nowIso: string;
    }
  | { type: 'stream/attempt.created'; deliveryId: string; nowIso: string }
  | {
      type: 'stream/endpoint.circuit';
      endpointId: string;
      circuit: EndpointCircuit;
      nowIso: string;
    }
  | { type: 'stream/event.created'; event: Event; nowIso: string }
  | { type: 'stream/resync'; nowIso: string }
  | {
      type: 'console/setEndpoints';
      updater: (prev: Endpoint[]) => Endpoint[];
    }
  | {
      type: 'console/setEvents';
      updater: (prev: EventListItem[]) => EventListItem[];
    }
  | {
      type: 'console/setDeliveries';
      updater: (prev: Delivery[]) => Delivery[];
    }
  | {
      type: 'console/setSelectedTarget';
      updater: (prev: InspectorTarget) => InspectorTarget;
    }
  | {
      type: 'console/applySnapshot';
      endpoints: Endpoint[];
      events: EventListItem[];
      deliveries: Delivery[];
      lastUpdatedAt: string;
    };

export function mirrorEndpointStatus(
  currentStatus: Endpoint['status'] | undefined,
  circuitState: EndpointCircuit['state'],
): Endpoint['status'] {
  if (currentStatus === 'disabled') return 'disabled';
  if (circuitState === 'open') return 'paused';
  if (circuitState === 'half_open') return 'degraded';
  return 'active';
}

function matchesDeliveryFilters(delivery: Delivery, filters: StreamFilters): boolean {
  if (filters.endpointId && delivery.endpoint_id !== filters.endpointId) {
    return false;
  }
  if (filters.eventId && delivery.event_id !== filters.eventId) {
    return false;
  }
  if (filters.state && delivery.state !== filters.state) {
    return false;
  }
  return true;
}

/** Pure reducer handling all live SSE stream events and console snapshot updates. */
export function streamReducer(state: StreamState, action: StreamAction): StreamState {
  switch (action.type) {
    case 'stream/status':
      return state.sseStatus === action.status
        ? state
        : { ...state, sseStatus: action.status };

    case 'stream/delivery.updated': {
      const { delivery, filters, nowIso } = action;
      const exists = state.deliveries.some((d) => d.id === delivery.id);
      const matches = matchesDeliveryFilters(delivery, filters);

      let nextDeliveries = state.deliveries;
      if (!matches) {
        if (exists) {
          nextDeliveries = state.deliveries.filter((d) => d.id !== delivery.id);
        }
      } else if (exists) {
        nextDeliveries = state.deliveries.map((d) =>
          d.id === delivery.id ? delivery : d,
        );
      } else {
        nextDeliveries = [delivery, ...state.deliveries];
      }

      const nextSelectedTarget =
        state.selectedTarget?.kind === 'delivery' &&
        state.selectedTarget.item.id === delivery.id
          ? { kind: 'delivery' as const, item: delivery }
          : state.selectedTarget;

      return {
        ...state,
        deliveries: nextDeliveries,
        selectedTarget: nextSelectedTarget,
        lastUpdatedAt: nowIso,
      };
    }

    case 'stream/attempt.created': {
      const inspectingDelivery =
        state.selectedTarget?.kind === 'delivery' &&
        state.selectedTarget.item.id === action.deliveryId;
      return {
        ...state,
        liveAttemptTick: inspectingDelivery
          ? state.liveAttemptTick + 1
          : state.liveAttemptTick,
        lastUpdatedAt: action.nowIso,
      };
    }

    case 'stream/endpoint.circuit': {
      const { endpointId, circuit, nowIso } = action;
      const existingEp = state.endpoints.find((ep) => ep.id === endpointId);
      const prevCircuitState = existingEp?.circuit.state;
      const mirroredStatus = mirrorEndpointStatus(existingEp?.status, circuit.state);
      const epLabel = existingEp
        ? existingEp.url.replace(/^https?:\/\//, '')
        : endpointId.slice(0, 8);

      const nextEndpoints = state.endpoints.map((ep) =>
        ep.id === endpointId ? { ...ep, status: mirroredStatus, circuit } : ep,
      );

      const nextSelectedTarget =
        state.selectedTarget?.kind === 'endpoint' &&
        state.selectedTarget.item.id === endpointId
          ? {
              kind: 'endpoint' as const,
              item: {
                ...state.selectedTarget.item,
                status: mirroredStatus,
                circuit,
              },
            }
          : state.selectedTarget;

      const nextSeq = (state.lastCircuitToast?.seq ?? 0) + 1;
      let nextToast = state.lastCircuitToast;
      if (prevCircuitState && prevCircuitState !== 'open' && circuit.state === 'open') {
        nextToast = {
          seq: nextSeq,
          variant: 'warning',
          title: 'Circuit breaker opened',
          message: `${epLabel} paused after ${circuit.consecutive_failures} consecutive failures.`,
        };
      } else if (
        prevCircuitState &&
        (prevCircuitState === 'open' || prevCircuitState === 'half_open') &&
        circuit.state === 'closed'
      ) {
        nextToast = {
          seq: nextSeq,
          variant: 'success',
          title: 'Circuit breaker closed',
          message: `${epLabel} recovered and resumed normal deliveries.`,
        };
      }

      return {
        ...state,
        endpoints: nextEndpoints,
        selectedTarget: nextSelectedTarget,
        lastCircuitToast: nextToast,
        lastUpdatedAt: nowIso,
      };
    }

    case 'stream/event.created': {
      const { event, nowIso } = action;
      if (state.events.some((ev) => ev.id === event.id)) {
        return { ...state, lastUpdatedAt: nowIso };
      }
      const newItem: EventListItem = {
        ...event,
        delivery_counts: {
          pending: 0,
          delivering: 0,
          retrying: 0,
          succeeded: 0,
          dead: 0,
          blocked: 0,
        },
      };
      return {
        ...state,
        events: [newItem, ...state.events],
        lastUpdatedAt: nowIso,
      };
    }

    case 'stream/resync':
      return {
        ...state,
        resyncSeq: state.resyncSeq + 1,
        lastUpdatedAt: action.nowIso,
      };

    case 'console/setEndpoints':
      return { ...state, endpoints: action.updater(state.endpoints) };

    case 'console/setEvents':
      return { ...state, events: action.updater(state.events) };

    case 'console/setDeliveries':
      return { ...state, deliveries: action.updater(state.deliveries) };

    case 'console/setSelectedTarget':
      return { ...state, selectedTarget: action.updater(state.selectedTarget) };

    case 'console/applySnapshot': {
      const { endpoints, events, deliveries, lastUpdatedAt } = action;
      const prevSelected = state.selectedTarget;
      let nextSelected = prevSelected;
      if (!prevSelected) {
        if (deliveries.length > 0) {
          nextSelected = { kind: 'delivery', item: deliveries[0] };
        }
      } else if (prevSelected.kind === 'delivery') {
        const targetId = prevSelected.item.id;
        const updated = deliveries.find((d) => d.id === targetId);
        if (updated) nextSelected = { kind: 'delivery', item: updated };
      } else if (prevSelected.kind === 'event') {
        const targetId = prevSelected.item.id;
        const updated = events.find((ev) => ev.id === targetId);
        if (updated) nextSelected = { kind: 'event', item: updated };
      } else if (prevSelected.kind === 'endpoint') {
        const targetId = prevSelected.item.id;
        const updated = endpoints.find((ep) => ep.id === targetId);
        if (updated) nextSelected = { kind: 'endpoint', item: updated };
      }

      return {
        ...state,
        endpoints,
        events,
        deliveries,
        selectedTarget: nextSelected,
        lastUpdatedAt,
      };
    }
  }
}
