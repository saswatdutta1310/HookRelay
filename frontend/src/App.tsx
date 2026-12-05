import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient, USE_MOCK } from './api/client';
import {
  ApiHttpError,
  type CreateEndpointResponse,
  type CreateEventResult,
  type Delivery,
  type DeliveryCounts,
  type DeliveryState,
  type Endpoint,
  type EventListItem,
  type StatsResponse,
} from './api/types';
import {
  CenterStreamPanel,
  type InspectorTarget,
} from './components/CenterStreamPanel';
import { ConfirmDialog } from './components/ConfirmDialog';
import { LeftNavPanel, type NavSection } from './components/LeftNavPanel';
import {
  RightInspectorPanel,
  type EphemeralSecret,
} from './components/RightInspectorPanel';
import { ToastRegion, type ToastItem, type ToastVariant } from './components/ToastRegion';

const PAGE_LIMIT = 20;
const IN_FLIGHT_POLL_INTERVAL_MS = 2000;
const TOAST_TTL_MS = 5000;
const MAX_BULK_REPLAY_LIMIT = 1000;

function countDeliveryStates(deliveries: Delivery[]): DeliveryCounts {
  const counts: DeliveryCounts = {
    pending: 0,
    delivering: 0,
    retrying: 0,
    succeeded: 0,
    dead: 0,
    blocked: 0,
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
  const [preparingBulkReplay, setPreparingBulkReplay] = useState<boolean>(false);
  const [bulkReplayPrompt, setBulkReplayPrompt] = useState<{
    count: number;
    capped: boolean;
    endpointId: string | null;
    endpointLabel: string;
    eventId: string | null;
  } | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState<boolean>(true);
  const [sseStatus, setSseStatus] = useState<'connected' | 'reconnecting' | 'closed'>('closed');
  const [liveAttemptTick, setLiveAttemptTick] = useState<number>(0);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<InspectorTarget>(null);
  const [oneTimeSecret, setOneTimeSecret] = useState<EphemeralSecret | null>(null);

  const refreshInFlightRef = useRef<boolean>(false);
  const toastTimersRef = useRef<Map<string, number>>(new Map());
  const endpointsRef = useRef<Endpoint[]>([]);
  const selectedTargetRef = useRef<InspectorTarget>(null);

  useEffect(() => {
    endpointsRef.current = endpoints;
  }, [endpoints]);

  useEffect(() => {
    selectedTargetRef.current = selectedTarget;
  }, [selectedTarget]);

  const dismissToast = useCallback((id: string) => {
    const timerId = toastTimersRef.current.get(id);
    if (timerId !== undefined) {
      window.clearTimeout(timerId);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (variant: ToastVariant, title: string, message?: string) => {
      const id = crypto.randomUUID();
      setToasts((prev) => [...prev.slice(-3), { id, variant, title, message }]);
      const timerId = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, TOAST_TTL_MS);
      toastTimersRef.current.set(id, timerId);
    },
    [],
  );

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timerId of timers.values()) {
        window.clearTimeout(timerId);
      }
      timers.clear();
    };
  }, []);

  const effectiveDeliveryState: DeliveryState | undefined =
    section === 'dead-letters'
      ? 'dead'
      : deliveryStateFilter === 'all'
        ? undefined
        : deliveryStateFilter;

  const hasWorkInFlight = Boolean(
    (stats &&
      (stats.deliveries.pending > 0 ||
        stats.deliveries.delivering > 0 ||
        stats.deliveries.retrying > 0)) ||
      deliveries.some(
        (d) =>
          d.state === 'pending' ||
          d.state === 'delivering' ||
          d.state === 'retrying',
      ),
  );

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

  const handleLabEndpointCreated = useCallback((created: CreateEndpointResponse) => {
    const { secret: _secret, ...endpointOnly } = created;
    void _secret;
    setEndpoints((prev) => [endpointOnly, ...prev]);
  }, []);

  const handleEndpointUpdated = useCallback((updated: Endpoint) => {
    setEndpoints((prev) => prev.map((ep) => (ep.id === updated.id ? updated : ep)));
    setSelectedTarget((prev) =>
      prev?.kind === 'endpoint' && prev.item.id === updated.id
        ? { kind: 'endpoint', item: updated }
        : prev,
    );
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
        if (effectiveDeliveryState && del.state !== effectiveDeliveryState) {
          return false;
        }
        return true;
      });

      if (matchingNewDeliveries.length > 0) {
        setDeliveries((prev) => mergeUniqueById(matchingNewDeliveries, prev));
      }
      void apiClient.getStats().then(setStats).catch(() => {});
    },
    [effectiveDeliveryState, selectedEndpointFilter, selectedEventFilter],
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

  const handleSelectSection = useCallback(
    (nextSection: NavSection) => {
      if (
        (nextSection === 'deliveries' || nextSection === 'dead-letters') &&
        nextSection !== section
      ) {
        setRefreshing(true);
      }
      setSection(nextSection);
    },
    [section],
  );

  const handleSelectStatsState = useCallback(
    (state: DeliveryState) => {
      setRefreshing(true);
      if (state === 'dead') {
        setSection('dead-letters');
        return;
      }
      setDeliveryStateFilter(state);
      setSection('deliveries');
    },
    [],
  );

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
        state: effectiveDeliveryState,
      }),
    ]);
    return { healthRes, statsRes, endpointsRes, eventsRes, deliveriesRes };
  }, [effectiveDeliveryState, selectedEndpointFilter, selectedEventFilter]);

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
        if (prev.kind === 'endpoint') {
          const updated = endpointsRes.data.find((ep) => ep.id === prev.item.id);
          return updated ? { kind: 'endpoint', item: updated } : prev;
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
      try {
        const updated = await apiClient.replayDelivery(deliveryId);
        setDeliveries((prev) =>
          section === 'dead-letters'
            ? prev.filter((d) => d.id !== deliveryId)
            : prev.map((d) => (d.id === deliveryId ? updated : d)),
        );
        setSelectedTarget((prev) =>
          prev?.kind === 'delivery' && prev.item.id === deliveryId
            ? { kind: 'delivery', item: updated }
            : prev,
        );
        pushToast(
          'success',
          'Delivery queued for replay',
          `${updated.endpoint_url.replace(/^https?:\/\//, '')} reset to pending.`,
        );
        void runRefresh(true);
      } catch (err: unknown) {
        if (err instanceof ApiHttpError && (err.status === 409 || err.code === 'invalid_state')) {
          pushToast(
            'warning',
            'Delivery cannot be replayed',
            'Only dead deliveries can be replayed. This delivery may have already changed state — refreshing list.',
          );
          void runRefresh(true);
          return;
        }
        pushToast(
          'error',
          'Replay failed',
          err instanceof Error ? err.message : 'Failed to replay delivery.',
        );
      } finally {
        setReplayingId(null);
      }
    },
    [pushToast, replayingId, runRefresh, section],
  );

  const handleRequestBulkReplayDead = useCallback(async () => {
    if (preparingBulkReplay || bulkReplaying) return;
    const endpointId = selectedEndpointFilter;
    const eventId = selectedEventFilter;
    const endpointObj = endpointId
      ? endpoints.find((ep) => ep.id === endpointId)
      : undefined;
    const endpointLabel = endpointObj
      ? endpointObj.url.replace(/^https?:\/\//, '')
      : endpointId
        ? endpointId.slice(0, 8)
        : 'all endpoints';

    let count = 0;
    let capped = false;

    if (section === 'dead-letters' && deliveriesCursor === null) {
      count = deliveries.filter((d) => d.state === 'dead').length;
    } else {
      setPreparingBulkReplay(true);
      try {
        let cursor: string | undefined;
        do {
          const page = await apiClient.listDeliveries({
            state: 'dead',
            endpoint_id: endpointId ?? undefined,
            event_id: eventId ?? undefined,
            limit: 200,
            cursor,
          });
          count += page.data.length;
          if (count >= MAX_BULK_REPLAY_LIMIT) {
            count = MAX_BULK_REPLAY_LIMIT;
            capped = true;
            break;
          }
          cursor = page.next_cursor ?? undefined;
        } while (cursor);
      } catch (err: unknown) {
        pushToast(
          'error',
          'Could not count dead deliveries',
          err instanceof Error ? err.message : 'Failed to query dead deliveries.',
        );
        setPreparingBulkReplay(false);
        return;
      } finally {
        setPreparingBulkReplay(false);
      }
    }

    if (count === 0) {
      pushToast(
        'info',
        'No dead deliveries to replay',
        `There are no dead deliveries matching ${endpointLabel}.`,
      );
      void runRefresh(true);
      return;
    }

    setBulkReplayPrompt({
      count,
      capped,
      endpointId,
      endpointLabel,
      eventId,
    });
  }, [
    bulkReplaying,
    deliveries,
    deliveriesCursor,
    endpoints,
    preparingBulkReplay,
    pushToast,
    runRefresh,
    section,
    selectedEndpointFilter,
    selectedEventFilter,
  ]);

  const handleConfirmBulkReplayDead = useCallback(async () => {
    if (!bulkReplayPrompt || bulkReplaying) return;
    setBulkReplaying(true);
    try {
      const res = await apiClient.bulkReplayDeliveries({
        endpoint_id: bulkReplayPrompt.endpointId ?? undefined,
        event_id: bulkReplayPrompt.eventId ?? undefined,
      });
      const label = bulkReplayPrompt.endpointLabel;
      setBulkReplayPrompt(null);
      if (res.replayed > 0) {
        pushToast(
          'success',
          `Replayed ${res.replayed} dead ${res.replayed === 1 ? 'delivery' : 'deliveries'}`,
          `Queued for ${label}.`,
        );
      } else {
        pushToast(
          'info',
          'No dead deliveries were replayed',
          'Matching deliveries may have already changed state.',
        );
      }
      await runRefresh(true);
    } catch (err: unknown) {
      setBulkReplayPrompt(null);
      if (err instanceof ApiHttpError && (err.status === 409 || err.code === 'invalid_state')) {
        pushToast(
          'warning',
          'Bulk replay skipped',
          `${err.message} Refreshing list.`,
        );
        void runRefresh(true);
        return;
      }
      pushToast(
        'error',
        'Bulk replay failed',
        err instanceof Error ? err.message : 'Failed to replay dead deliveries.',
      );
    } finally {
      setBulkReplaying(false);
    }
  }, [bulkReplayPrompt, bulkReplaying, pushToast, runRefresh]);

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
    if (!autoRefreshEnabled) {
      return;
    }

    const unsubscribe = apiClient.subscribeStream({
      onStatusChange: (status) => setSseStatus(status),
      onDeliveryUpdated: (delivery) => {
        setLastUpdatedAt(new Date().toISOString());
        const matchesFilters =
          (!selectedEndpointFilter || delivery.endpoint_id === selectedEndpointFilter) &&
          (!selectedEventFilter || delivery.event_id === selectedEventFilter) &&
          (!effectiveDeliveryState || delivery.state === effectiveDeliveryState);

        setDeliveries((prev) => {
          const exists = prev.some((d) => d.id === delivery.id);
          if (!matchesFilters) {
            return exists ? prev.filter((d) => d.id !== delivery.id) : prev;
          }
          if (exists) {
            return prev.map((d) => (d.id === delivery.id ? delivery : d));
          }
          return [delivery, ...prev];
        });

        setSelectedTarget((prev) =>
          prev?.kind === 'delivery' && prev.item.id === delivery.id
            ? { kind: 'delivery', item: delivery }
            : prev,
        );
        void apiClient.getStats().then(setStats).catch(() => {});
      },
      onAttemptCreated: (deliveryId) => {
        setLastUpdatedAt(new Date().toISOString());
        const current = selectedTargetRef.current;
        if (current?.kind === 'delivery' && current.item.id === deliveryId) {
          setLiveAttemptTick((tick) => tick + 1);
        }
      },
      onEndpointCircuit: (endpointId, circuit) => {
        setLastUpdatedAt(new Date().toISOString());
        const existingEp = endpointsRef.current.find((ep) => ep.id === endpointId);
        const prevCircuitState = existingEp?.circuit.state;
        const epLabel = existingEp ? existingEp.url.replace(/^https?:\/\//, '') : endpointId.slice(0, 8);
        const mirroredStatus: Endpoint['status'] =
          existingEp?.status === 'disabled'
            ? 'disabled'
            : circuit.state === 'open'
              ? 'paused'
              : circuit.state === 'half_open'
                ? 'degraded'
                : 'active';

        setEndpoints((prev) =>
          prev.map((ep) =>
            ep.id === endpointId ? { ...ep, status: mirroredStatus, circuit } : ep,
          ),
        );
        setSelectedTarget((prev) =>
          prev?.kind === 'endpoint' && prev.item.id === endpointId
            ? {
                kind: 'endpoint',
                item: { ...prev.item, status: mirroredStatus, circuit },
              }
            : prev,
        );

        if (prevCircuitState && prevCircuitState !== 'open' && circuit.state === 'open') {
          pushToast(
            'warning',
            'Circuit breaker opened',
            `${epLabel} paused after ${circuit.consecutive_failures} consecutive failures.`,
          );
        } else if (
          prevCircuitState &&
          (prevCircuitState === 'open' || prevCircuitState === 'half_open') &&
          circuit.state === 'closed'
        ) {
          pushToast(
            'success',
            'Circuit breaker closed',
            `${epLabel} recovered and resumed normal deliveries.`,
          );
        }
      },
      onEventCreated: (event) => {
        setLastUpdatedAt(new Date().toISOString());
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
        setEvents((prev) => mergeUniqueById([newItem], prev));
        void apiClient.getStats().then(setStats).catch(() => {});
      },
      onResync: () => {
        void runRefresh(true);
      },
    });

    return () => {
      unsubscribe();
    };
  }, [
    autoRefreshEnabled,
    effectiveDeliveryState,
    pushToast,
    runRefresh,
    selectedEndpointFilter,
    selectedEventFilter,
  ]);

  // Polling fallback when SSE is not connected and work is in flight.
  useEffect(() => {
    if (!autoRefreshEnabled || !hasWorkInFlight || sseStatus === 'connected') return;
    const timerId = window.setInterval(() => {
      void runRefresh(true);
    }, IN_FLIGHT_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timerId);
    };
  }, [autoRefreshEnabled, hasWorkInFlight, runRefresh, sseStatus]);

  const handleLoadMoreDeliveries = async () => {
    if (!deliveriesCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await apiClient.listDeliveries({
        limit: PAGE_LIMIT,
        cursor: deliveriesCursor,
        endpoint_id: selectedEndpointFilter ?? undefined,
        event_id: selectedEventFilter ?? undefined,
        state: effectiveDeliveryState,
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
        onSelectSection={handleSelectSection}
        onOpenRegisterEndpoint={handleOpenRegisterEndpoint}
        onOpenSendEvent={handleOpenSendEvent}
        healthStatus={healthStatus}
        redisStatus={redisStatus}
        stats={stats}
        useMock={USE_MOCK}
        endpoints={endpoints}
        counts={{
          deliveries: deliveries.length,
          'dead-letters':
            stats?.deliveries.dead ??
            deliveries.filter((d) => d.state === 'dead').length,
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
        preparingBulkReplay={preparingBulkReplay}
        autoRefreshEnabled={autoRefreshEnabled}
        sseStatus={autoRefreshEnabled ? sseStatus : 'closed'}
        hasWorkInFlight={hasWorkInFlight}
        onToggleAutoRefresh={() => setAutoRefreshEnabled((prev) => !prev)}
        lastUpdatedAt={lastUpdatedAt}
        error={error}
        onRetry={() => void runRefresh(false)}
        onOpenRegisterEndpoint={handleOpenRegisterEndpoint}
        onOpenSendEvent={handleOpenSendEvent}
        deliveries={deliveries}
        deliveriesCursor={deliveriesCursor}
        stats={stats}
        onSelectStatsState={handleSelectStatsState}
        onLoadMoreDeliveries={() => void handleLoadMoreDeliveries()}
        onReplayDelivery={(id) => void handleReplayDelivery(id)}
        onRequestBulkReplayDead={() => void handleRequestBulkReplayDead()}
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
        onLabEndpointCreated={handleLabEndpointCreated}
        onNotify={pushToast}
        selectedTarget={selectedTarget}
        onSelectTarget={selectTarget}
      />

      <RightInspectorPanel
        target={selectedTarget}
        events={events}
        endpoints={endpoints}
        liveAttemptTick={liveAttemptTick}
        oneTimeSecret={oneTimeSecret}
        replayingId={replayingId}
        onCloseDrawer={handleCloseDrawer}
        onInspectDelivery={(delivery) =>
          selectTarget({ kind: 'delivery', item: delivery })
        }
        onReplayDelivery={(id) => void handleReplayDelivery(id)}
        onFilterDeliveriesByEvent={handleFilterDeliveriesByEvent}
        onEndpointCreated={handleEndpointCreated}
        onEndpointUpdated={handleEndpointUpdated}
        onNotify={pushToast}
        onEventSent={handleEventSent}
        onEventDeliveriesUpdated={handleEventDeliveriesUpdated}
        onCancelComposer={handleCancelComposer}
        onDismissSecret={() => setOneTimeSecret(null)}
      />

      <ConfirmDialog
        open={bulkReplayPrompt !== null}
        title="Replay all dead deliveries?"
        description={
          bulkReplayPrompt ? (
            <>
              <p>
                This will re-queue{' '}
                <strong className="font-mono tabular-nums text-[var(--hr-text)]">
                  {bulkReplayPrompt.count}
                  {bulkReplayPrompt.capped ? '+' : ''}
                </strong>{' '}
                dead{' '}
                {bulkReplayPrompt.count === 1 ? 'delivery' : 'deliveries'} for{' '}
                <code className="rounded bg-[var(--hr-panel-muted)] px-1 py-0.5 font-mono text-[11px] text-[var(--hr-text)]">
                  {bulkReplayPrompt.endpointLabel}
                </code>
                {bulkReplayPrompt.eventId
                  ? ` (filtered to event ${bulkReplayPrompt.eventId.slice(0, 8)})`
                  : ''}{' '}
                back to <code className="font-mono">pending</code>.
              </p>
              <p>
                Existing attempt history is preserved and workers will immediately begin
                retrying.
              </p>
            </>
          ) : null
        }
        confirmLabel={
          bulkReplayPrompt
            ? `Replay ${bulkReplayPrompt.count}${bulkReplayPrompt.capped ? '+' : ''} ${
                bulkReplayPrompt.count === 1 ? 'delivery' : 'deliveries'
              }`
            : 'Replay'
        }
        confirming={bulkReplaying}
        onConfirm={() => void handleConfirmBulkReplayDead()}
        onCancel={() => {
          if (!bulkReplaying) setBulkReplayPrompt(null);
        }}
      />

      <ToastRegion toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default App;
