import { useCallback, useEffect, useState } from 'react';
import { apiClient, USE_MOCK } from './api/client';
import type {
  CreateEndpointResponse,
  CreateEventResponse,
  Delivery,
  DeliveryState,
  Endpoint,
  EventListItem,
} from './api/types';
import {
  CenterStreamPanel,
  type InspectorTarget,
} from './components/CenterStreamPanel';
import { LeftNavPanel, type NavSection } from './components/LeftNavPanel';
import {
  RightInspectorPanel,
  type EphemeralSecret,
} from './components/RightInspectorPanel';

export function App() {
  const [section, setSection] = useState<NavSection>('deliveries');
  const [healthStatus, setHealthStatus] = useState<'loading' | 'ok' | 'error'>('loading');

  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [endpointsCursor, setEndpointsCursor] = useState<string | null>(null);

  const [events, setEvents] = useState<EventListItem[]>([]);
  const [eventsCursor, setEventsCursor] = useState<string | null>(null);

  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [deliveriesCursor, setDeliveriesCursor] = useState<string | null>(null);

  const [deliveryStateFilter, setDeliveryStateFilter] = useState<DeliveryState | 'all'>('all');
  const [selectedEndpointFilter, setSelectedEndpointFilter] = useState<string | null>(null);

  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<InspectorTarget>(null);
  const [oneTimeSecret, setOneTimeSecret] = useState<EphemeralSecret | null>(null);

  const selectTarget = useCallback((next: InspectorTarget) => {
    setOneTimeSecret(null);
    setSelectedTarget(next);
  }, []);

  const handleOpenRegisterEndpoint = useCallback(() => {
    setSection('endpoints');
    setOneTimeSecret(null);
    setSelectedTarget({ kind: 'register-endpoint' });
  }, []);

  const handleOpenSendEvent = useCallback(() => {
    setSection('events');
    setOneTimeSecret(null);
    setSelectedTarget({ kind: 'send-event' });
  }, []);

  const handleEndpointCreated = useCallback((created: CreateEndpointResponse) => {
    const { secret, ...endpointOnly } = created;
    setEndpoints((prev) => [endpointOnly, ...prev]);
    setSection('endpoints');
    setSelectedTarget({ kind: 'endpoint', item: endpointOnly });
    setOneTimeSecret({
      endpointId: endpointOnly.id,
      endpointUrl: endpointOnly.url,
      secret,
    });
  }, []);

  const handleEventSent = useCallback(
    (response: CreateEventResponse) => {
      let succeeded = 0;
      let failed = 0;
      for (const del of response.deliveries) {
        if (del.state === 'succeeded') succeeded += 1;
        else failed += 1;
      }

      const listItem: EventListItem = {
        ...response.event,
        delivery_counts: { succeeded, failed },
      };

      setEvents((prev) => [listItem, ...prev]);

      const matchingNewDeliveries = response.deliveries.filter((del) => {
        if (selectedEndpointFilter && del.endpoint_id !== selectedEndpointFilter) {
          return false;
        }
        if (deliveryStateFilter !== 'all' && del.state !== deliveryStateFilter) {
          return false;
        }
        return true;
      });

      if (matchingNewDeliveries.length > 0) {
        setDeliveries((prev) => [...matchingNewDeliveries, ...prev]);
      }
    },
    [deliveryStateFilter, selectedEndpointFilter],
  );

  const handleCancelComposer = useCallback(() => {
    setSelectedTarget(
      deliveries.length > 0
        ? { kind: 'delivery', item: deliveries[0] }
        : endpoints.length > 0
          ? { kind: 'endpoint', item: endpoints[0] }
          : null,
    );
  }, [deliveries, endpoints]);

  const fetchConsolePayload = useCallback(async () => {
    const [healthRes, endpointsRes, eventsRes, deliveriesRes] = await Promise.all([
      apiClient.getHealthz(),
      apiClient.listEndpoints({ limit: 50 }),
      apiClient.listEvents({ limit: 50 }),
      apiClient.listDeliveries({
        limit: 50,
        endpoint_id: selectedEndpointFilter ?? undefined,
        state: deliveryStateFilter === 'all' ? undefined : deliveryStateFilter,
      }),
    ]);
    return { healthRes, endpointsRes, eventsRes, deliveriesRes };
  }, [deliveryStateFilter, selectedEndpointFilter]);

  const applyConsolePayload = useCallback(
    ({
      healthRes,
      endpointsRes,
      eventsRes,
      deliveriesRes,
    }: Awaited<ReturnType<typeof fetchConsolePayload>>) => {
      setHealthStatus(healthRes.status === 'ok' ? 'ok' : 'error');
      setEndpoints(endpointsRes.data);
      setEndpointsCursor(endpointsRes.next_cursor);
      setEvents(eventsRes.data);
      setEventsCursor(eventsRes.next_cursor);
      setDeliveries(deliveriesRes.data);
      setDeliveriesCursor(deliveriesRes.next_cursor);

      setSelectedTarget((prev) => {
        if (prev) return prev;
        if (deliveriesRes.data.length > 0) {
          return { kind: 'delivery', item: deliveriesRes.data[0] };
        }
        return null;
      });
    },
    [],
  );

  const handleRefresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const payload = await fetchConsolePayload();
      applyConsolePayload(payload);
    } catch (err: unknown) {
      setHealthStatus('error');
      setError(err instanceof Error ? err.message : 'Unknown API error');
    } finally {
      setLoading(false);
    }
  }, [applyConsolePayload, fetchConsolePayload]);

  useEffect(() => {
    let cancelled = false;
    fetchConsolePayload()
      .then((payload) => {
        if (!cancelled) {
          applyConsolePayload(payload);
          setError(null);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setHealthStatus('error');
          setError(err instanceof Error ? err.message : 'Unknown API error');
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [applyConsolePayload, fetchConsolePayload]);

  const handleLoadMoreDeliveries = async () => {
    if (!deliveriesCursor) return;
    setLoading(true);
    try {
      const res = await apiClient.listDeliveries({
        limit: 50,
        cursor: deliveriesCursor,
        endpoint_id: selectedEndpointFilter ?? undefined,
        state: deliveryStateFilter === 'all' ? undefined : deliveryStateFilter,
      });
      setDeliveries((prev) => [...prev, ...res.data]);
      setDeliveriesCursor(res.next_cursor);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load more deliveries');
    } finally {
      setLoading(false);
    }
  };

  const handleLoadMoreEvents = async () => {
    if (!eventsCursor) return;
    setLoading(true);
    try {
      const res = await apiClient.listEvents({ limit: 50, cursor: eventsCursor });
      setEvents((prev) => [...prev, ...res.data]);
      setEventsCursor(res.next_cursor);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load more events');
    } finally {
      setLoading(false);
    }
  };

  const handleLoadMoreEndpoints = async () => {
    if (!endpointsCursor) return;
    setLoading(true);
    try {
      const res = await apiClient.listEndpoints({ limit: 50, cursor: endpointsCursor });
      setEndpoints((prev) => [...prev, ...res.data]);
      setEndpointsCursor(res.next_cursor);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load more endpoints');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-[var(--hr-bg)] text-[var(--hr-text)] lg:h-screen lg:flex-row lg:overflow-hidden">
      <LeftNavPanel
        activeSection={section}
        onSelectSection={setSection}
        onOpenRegisterEndpoint={handleOpenRegisterEndpoint}
        onOpenSendEvent={handleOpenSendEvent}
        healthStatus={healthStatus}
        useMock={USE_MOCK}
        endpoints={endpoints}
        counts={{
          deliveries: deliveries.length,
          events: events.length,
          endpoints: endpoints.length,
        }}
        selectedEndpointFilter={selectedEndpointFilter}
        onSelectEndpointFilter={setSelectedEndpointFilter}
      />

      <CenterStreamPanel
        section={section}
        loading={loading}
        error={error}
        onRetry={() => void handleRefresh()}
        onOpenRegisterEndpoint={handleOpenRegisterEndpoint}
        onOpenSendEvent={handleOpenSendEvent}
        deliveries={deliveries}
        deliveriesCursor={deliveriesCursor}
        onLoadMoreDeliveries={() => void handleLoadMoreDeliveries()}
        deliveryStateFilter={deliveryStateFilter}
        onChangeDeliveryStateFilter={setDeliveryStateFilter}
        selectedEndpointFilter={selectedEndpointFilter}
        onClearEndpointFilter={() => setSelectedEndpointFilter(null)}
        events={events}
        eventsCursor={eventsCursor}
        onLoadMoreEvents={() => void handleLoadMoreEvents()}
        endpoints={endpoints}
        endpointsCursor={endpointsCursor}
        onLoadMoreEndpoints={() => void handleLoadMoreEndpoints()}
        selectedTarget={selectedTarget}
        onSelectTarget={selectTarget}
      />

      <RightInspectorPanel
        target={selectedTarget}
        oneTimeSecret={oneTimeSecret}
        onInspectDelivery={(delivery) =>
          selectTarget({ kind: 'delivery', item: delivery })
        }
        onEndpointCreated={handleEndpointCreated}
        onEventSent={handleEventSent}
        onCancelComposer={handleCancelComposer}
        onDismissSecret={() => setOneTimeSecret(null)}
      />
    </div>
  );
}

export default App;
