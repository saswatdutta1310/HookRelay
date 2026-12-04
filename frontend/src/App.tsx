import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient, USE_MOCK } from './api/client';
import type {
  CreateEndpointResponse,
  CreateEventResult,
  Delivery,
  DeliveryCounts,
  DeliveryState,
  Endpoint,
  EventListItem,
  StatsResponse,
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

const PAGE_LIMIT = 20;
const AUTO_REFRESH_INTERVAL_MS = 3000;

function countDeliveryStates(deliveries: Delivery[]): DeliveryCounts {
  const counts: DeliveryCounts = {
    pending: 0,
    delivering: 0,
    retrying: 0,
    succeeded: 0,
    dead: 0,
  };
  for (const del of deliveries) {
    counts[del.state] += 1;
  }
  return counts;
}

function mergeUniqueById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const seen = new Set(existing.map((item) => item.id));
  const merged = [...existing];
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

export function App() {
  const [section, setSection] = useState<NavSection>('deliveries');
  const [healthStatus, setHealthStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [redisStatus, setRedisStatus] = useState<'up' | 'down' | null>(null);
  const [stats, setStats] = useState<StatsResponse | null>(null);

  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [endpointsCursor, setEndpointsCursor] = useState<string | null>(null);

  const [events, setEvents] = useState<EventListItem[]>([]);
  const [eventsCursor, setEventsCursor] = useState<string | null>(null);

  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [deliveriesCursor, setDeliveriesCursor] = useState<string | null>(null);

  const [deliveryStateFilter, setDeliveryStateFilter] = useState<DeliveryState | 'all'>('all');
  const [selectedEndpointFilter, setSelectedEndpointFilter] = useState<string | null>(null);
  const [selectedEventFilter, setSelectedEventFilter] = useState<string | null>(null);

  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const [bulkReplaying, setBulkReplaying] = useState<boolean>(false);
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState<boolean>(true);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<InspectorTarget>(null);
  const [oneTimeSecret, setOneTimeSecret] = useState<EphemeralSecret | null>(null);

  const refreshInFlightRef = useRef<boolean>(false);

  const selectTarget = useCallback((next: InspectorTarget) => {
    setOneTimeSecret(null);
    setSelectedTarget(next);
  }, []);

  const handleCloseDrawer = useCallback(() => {
    setOneTimeSecret(null);
    setSelectedTarget(null);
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
    (result: CreateEventResult) => {
      if (result.replayed) return;

      const counts = countDeliveryStates(result.response.deliveries);

      const listItem: EventListItem = {
        ...result.response.event,
        delivery_counts: counts,
      };

      setEvents((prev) => mergeUniqueById([listItem], prev));

      const matchingNewDeliveries = result.response.deliveries.filter((del) => {
        if (selectedEndpointFilter && del.endpoint_id !== selectedEndpointFilter) {
          return false;
        }
        if (selectedEventFilter && del.event_id !== selectedEventFilter) {
          return false;
        }
        if (deliveryStateFilter !== 'all' && del.state !== deliveryStateFilter) {
          return false;
        }
        return true;
      });

      if (matchingNewDeliveries.length > 0) {
        setDeliveries((prev) => mergeUniqueById(matchingNewDeliveries, prev));
      }
      void apiClient.getStats().then(setStats).catch(() => {});
    },
    [deliveryStateFilter, selectedEndpointFilter, selectedEventFilter],
  );

  const handleEventDeliveriesUpdated = useCallback(
    (eventId: string, updatedDeliveries: Delivery[]) => {
      const byId = new Map(updatedDeliveries.map((del) => [del.id, del]));
      setDeliveries((prev) => prev.map((del) => byId.get(del.id) ?? del));

      const counts = countDeliveryStates(updatedDeliveries);
      setEvents((prev) =>
        prev.map((ev) => (ev.id === eventId ? { ...ev, delivery_counts: counts } : ev)),
      );
      void apiClient.getStats().then(setStats).catch(() => {});
    },
    [],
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

  const handleFilterDeliveriesByEvent = useCallback((eventId: string) => {
    setRefreshing(true);
    setSelectedEventFilter(eventId);
    setSection('deliveries');
  }, []);

  const handleChangeDeliveryStateFilter = useCallback((state: DeliveryState | 'all') => {
    setRefreshing(true);
    setDeliveryStateFilter(state);
  }, []);

  const handleChangeEndpointFilter = useCallback((endpointId: string | null) => {
    setRefreshing(true);
    setSelectedEndpointFilter(endpointId);
  }, []);

  const handleChangeEventFilter = useCallback((eventId: string | null) => {
    setRefreshing(true);
    setSelectedEventFilter(eventId);
  }, []);

  const handleClearAllDeliveryFilters = useCallback(() => {
    setRefreshing(true);
    setDeliveryStateFilter('all');
    setSelectedEndpointFilter(null);
    setSelectedEventFilter(null);
  }, []);

  const fetchConsolePayload = useCallback(async () => {
    const [healthRes, statsRes, endpointsRes, eventsRes, deliveriesRes] = await Promise.all([
      apiClient.getHealthz(),
      apiClient.getStats(),
      apiClient.listEndpoints({ limit: PAGE_LIMIT }),
      apiClient.listEvents({ limit: PAGE_LIMIT }),
      apiClient.listDeliveries({
        limit: PAGE_LIMIT,
        endpoint_id: selectedEndpointFilter ?? undefined,
        event_id: selectedEventFilter ?? undefined,
        state: deliveryStateFilter === 'all' ? undefined : deliveryStateFilter,
      }),
    ]);
    return { healthRes, statsRes, endpointsRes, eventsRes, deliveriesRes };
  }, [deliveryStateFilter, selectedEndpointFilter, selectedEventFilter]);

  const applyConsolePayload = useCallback(
    ({
      healthRes,
      statsRes,
      endpointsRes,
      eventsRes,
      deliveriesRes,
    }: Awaited<ReturnType<typeof fetchConsolePayload>>) => {
      setHealthStatus(healthRes.status === 'ok' ? 'ok' : 'error');
      setRedisStatus(healthRes.redis);
      setStats(statsRes);
      setEndpoints(endpointsRes.data);
      setEndpointsCursor(endpointsRes.next_cursor);
      setEvents(eventsRes.data);
      setEventsCursor(eventsRes.next_cursor);
      setDeliveries(deliveriesRes.data);
      setDeliveriesCursor(deliveriesRes.next_cursor);
      setLastUpdatedAt(new Date().toISOString());

      setSelectedTarget((prev) => {
        if (!prev) {
          if (deliveriesRes.data.length > 0) {
            return { kind: 'delivery', item: deliveriesRes.data[0] };
          }
          return null;
        }
        if (prev.kind === 'delivery') {
          const updated = deliveriesRes.data.find((d) => d.id === prev.item.id);
          return updated ? { kind: 'delivery', item: updated } : prev;
        }
        if (prev.kind === 'event') {
          const updated = eventsRes.data.find((ev) => ev.id === prev.item.id);
          return updated ? { kind: 'event', item: updated } : prev;
        }
        return prev;
      });
    },
    [],
  );

  const runRefresh = useCallback(
    async (background: boolean) => {
      if (refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
      if (background) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const payload = await fetchConsolePayload();
        applyConsolePayload(payload);
      } catch (err: unknown) {
        setHealthStatus('error');
        setError(err instanceof Error ? err.message : 'Unknown API error');
      } finally {
        refreshInFlightRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [applyConsolePayload, fetchConsolePayload],
  );

  const handleReplayDelivery = useCallback(
    async (deliveryId: string) => {
      if (replayingId) return;
      setReplayingId(deliveryId);
      setError(null);
      try {
        const updated = await apiClient.replayDelivery(deliveryId);
        setDeliveries((prev) =>
          prev.map((d) => (d.id === deliveryId ? updated : d)),
        );
        setSelectedTarget((prev) =>
          prev?.kind === 'delivery' && prev.item.id === deliveryId
            ? { kind: 'delivery', item: updated }
            : prev,
        );
        void runRefresh(true);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Failed to replay delivery');
      } finally {
        setReplayingId(null);
      }
    },
    [replayingId, runRefresh],
  );

  const handleBulkReplayDead = useCallback(async () => {
    if (bulkReplaying) return;
    setBulkReplaying(true);
    setError(null);
    try {
      await apiClient.bulkReplayDeliveries({
        endpoint_id: selectedEndpointFilter ?? undefined,
        event_id: selectedEventFilter ?? undefined,
      });
      await runRefresh(true);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to bulk replay dead deliveries');
    } finally {
      setBulkReplaying(false);
    }
  }, [bulkReplaying, runRefresh, selectedEndpointFilter, selectedEventFilter]);

  useEffect(() => {
    let cancelled = false;
    fetchConsolePayload()
      .then((payload) => {
        if (!cancelled) {
          applyConsolePayload(payload);
          setError(null);
          setLoading(false);
          setRefreshing(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setHealthStatus('error');
          setError(err instanceof Error ? err.message : 'Unknown API error');
          setLoading(false);
          setRefreshing(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [applyConsolePayload, fetchConsolePayload]);

  useEffect(() => {
    if (!autoRefreshEnabled) return;
    const timerId = window.setInterval(() => {
      void runRefresh(true);
    }, AUTO_REFRESH_INTERVAL_MS);

    return () => {
      window.clearInterval(timerId);
    };
  }, [autoRefreshEnabled, runRefresh]);

  const handleLoadMoreDeliveries = async () => {
    if (!deliveriesCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await apiClient.listDeliveries({
        limit: PAGE_LIMIT,
        cursor: deliveriesCursor,
        endpoint_id: selectedEndpointFilter ?? undefined,
        event_id: selectedEventFilter ?? undefined,
        state: deliveryStateFilter === 'all' ? undefined : deliveryStateFilter,
      });
      setDeliveries((prev) => mergeUniqueById(prev, res.data));
      setDeliveriesCursor(res.next_cursor);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load more deliveries');
    } finally {
      setLoadingMore(false);
    }
  };

  const handleLoadMoreEvents = async () => {
    if (!eventsCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await apiClient.listEvents({ limit: PAGE_LIMIT, cursor: eventsCursor });
      setEvents((prev) => mergeUniqueById(prev, res.data));
      setEventsCursor(res.next_cursor);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load more events');
    } finally {
      setLoadingMore(false);
    }
  };

  const handleLoadMoreEndpoints = async () => {
    if (!endpointsCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await apiClient.listEndpoints({
        limit: PAGE_LIMIT,
        cursor: endpointsCursor,
      });
      setEndpoints((prev) => mergeUniqueById(prev, res.data));
      setEndpointsCursor(res.next_cursor);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load more endpoints');
    } finally {
      setLoadingMore(false);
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
        redisStatus={redisStatus}
        stats={stats}
        useMock={USE_MOCK}
        endpoints={endpoints}
        counts={{
          deliveries: deliveries.length,
          events: events.length,
          endpoints: endpoints.length,
        }}
        selectedEndpointFilter={selectedEndpointFilter}
        onSelectEndpointFilter={handleChangeEndpointFilter}
      />

      <CenterStreamPanel
        section={section}
        loading={loading}
        refreshing={refreshing}
        loadingMore={loadingMore}
        replayingId={replayingId}
        bulkReplaying={bulkReplaying}
        autoRefreshEnabled={autoRefreshEnabled}
        onToggleAutoRefresh={() => setAutoRefreshEnabled((prev) => !prev)}
        lastUpdatedAt={lastUpdatedAt}
        error={error}
        onRetry={() => void runRefresh(false)}
        onOpenRegisterEndpoint={handleOpenRegisterEndpoint}
        onOpenSendEvent={handleOpenSendEvent}
        deliveries={deliveries}
        deliveriesCursor={deliveriesCursor}
        stats={stats}
        onLoadMoreDeliveries={() => void handleLoadMoreDeliveries()}
        onReplayDelivery={(id) => void handleReplayDelivery(id)}
        onBulkReplayDead={() => void handleBulkReplayDead()}
        deliveryStateFilter={deliveryStateFilter}
        onChangeDeliveryStateFilter={handleChangeDeliveryStateFilter}
        selectedEndpointFilter={selectedEndpointFilter}
        onChangeEndpointFilter={handleChangeEndpointFilter}
        selectedEventFilter={selectedEventFilter}
        onChangeEventFilter={handleChangeEventFilter}
        onClearAllDeliveryFilters={handleClearAllDeliveryFilters}
        events={events}
        eventsCursor={eventsCursor}
        onLoadMoreEvents={() => void handleLoadMoreEvents()}
        onViewEventDeliveries={handleFilterDeliveriesByEvent}
        endpoints={endpoints}
        endpointsCursor={endpointsCursor}
        onLoadMoreEndpoints={() => void handleLoadMoreEndpoints()}
        selectedTarget={selectedTarget}
        onSelectTarget={selectTarget}
      />

      <RightInspectorPanel
        target={selectedTarget}
        events={events}
        oneTimeSecret={oneTimeSecret}
        replayingId={replayingId}
        onCloseDrawer={handleCloseDrawer}
        onInspectDelivery={(delivery) =>
          selectTarget({ kind: 'delivery', item: delivery })
        }
        onReplayDelivery={(id) => void handleReplayDelivery(id)}
        onFilterDeliveriesByEvent={handleFilterDeliveriesByEvent}
        onEndpointCreated={handleEndpointCreated}
        onEventSent={handleEventSent}
        onEventDeliveriesUpdated={handleEventDeliveriesUpdated}
        onCancelComposer={handleCancelComposer}
        onDismissSecret={() => setOneTimeSecret(null)}
      />
    </div>
  );
}

export default App;
