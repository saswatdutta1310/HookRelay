import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  clearStoredApiKey,
  getStoredApiKey,
  setStoredApiKey,
} from './api/authStorage';
import { apiClient, setClientAuthHooks, USE_MOCK } from './api/client';
import { INITIAL_STREAM_STATE, streamReducer } from './api/streamReducer';
import {
  ApiHttpError,
  type ApiKeyRecord,
  type CreateApiKeyResponse,
  type CreateEndpointResponse,
  type CreateEventResult,
  type Delivery,
  type DeliveryCounts,
  type DeliveryState,
  type Endpoint,
  type EventListItem,
  type MeResponse,
  type StatsResponse,
} from './api/types';
import {
  CenterStreamPanel,
  type InspectorTarget,
} from './components/CenterStreamPanel';
import { ConfirmDialog } from './components/ConfirmDialog';
import { LeftNavPanel, type NavSection } from './components/LeftNavPanel';
import { LoginScreen } from './components/LoginScreen';
import {
  RightInspectorPanel,
  type EphemeralSecret,
} from './components/RightInspectorPanel';
import { ToastRegion, type ToastItem, type ToastVariant } from './components/ToastRegion';

const PAGE_LIMIT = 20;
const IN_FLIGHT_POLL_INTERVAL_MS = 2000;
const IDLE_FALLBACK_POLL_INTERVAL_MS = 5000;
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

export interface AppProps {
  onBackToOverview?: () => void;
}

export function App({ onBackToOverview }: AppProps = {}) {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [authChecking, setAuthChecking] = useState<boolean>(
    () => getStoredApiKey(USE_MOCK) !== null,
  );
  const [authError, setAuthError] = useState<string | null>(null);
  const [apiKeys, setApiKeys] = useState<ApiKeyRecord[]>([]);
  const [apiKeysLoading, setApiKeysLoading] = useState<boolean>(false);

  const [section, setSection] = useState<NavSection>('deliveries');
  const [healthStatus, setHealthStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [redisStatus, setRedisStatus] = useState<'up' | 'down' | null>(null);
  const [stats, setStats] = useState<StatsResponse | null>(null);

  const [endpointsCursor, setEndpointsCursor] = useState<string | null>(null);
  const [eventsCursor, setEventsCursor] = useState<string | null>(null);
  const [deliveriesCursor, setDeliveriesCursor] = useState<string | null>(null);

  const [streamState, dispatchStream] = useReducer(streamReducer, INITIAL_STREAM_STATE);
  const {
    endpoints,
    events,
    deliveries,
    selectedTarget,
    liveAttemptTick,
    lastUpdatedAt,
    sseStatus,
    resyncSeq,
    lastCircuitToast,
  } = streamState;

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
  const [error, setError] = useState<string | null>(null);
  const [oneTimeSecret, setOneTimeSecret] = useState<EphemeralSecret | null>(null);
  const [blockedErrorDetails, setBlockedErrorDetails] = useState<Record<string, string>>({});

  const refreshInFlightRef = useRef<boolean>(false);
  const toastTimersRef = useRef<Map<string, number>>(new Map());
  const lastCircuitToastSeqRef = useRef<number>(0);
  const lastResyncSeqRef = useRef<number>(0);
  const blockedDetailsRequestedRef = useRef<Set<string>>(new Set());

  const setEndpoints = useCallback((updater: (prev: Endpoint[]) => Endpoint[]) => {
    dispatchStream({ type: 'console/setEndpoints', updater });
  }, []);
  const setEvents = useCallback((updater: (prev: EventListItem[]) => EventListItem[]) => {
    dispatchStream({ type: 'console/setEvents', updater });
  }, []);
  const setDeliveries = useCallback((updater: (prev: Delivery[]) => Delivery[]) => {
    dispatchStream({ type: 'console/setDeliveries', updater });
  }, []);
  const setSelectedTarget = useCallback(
    (next: InspectorTarget | ((prev: InspectorTarget) => InspectorTarget)) => {
      dispatchStream({
        type: 'console/setSelectedTarget',
        updater: typeof next === 'function' ? next : () => next,
      });
    },
    [],
  );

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
  }, [setSelectedTarget]);

  const handleCloseDrawer = useCallback(() => {
    setOneTimeSecret(null);
    setSelectedTarget(null);
  }, [setSelectedTarget]);

  const handleOpenRegisterEndpoint = useCallback(() => {
    setSection('endpoints');
    setOneTimeSecret(null);
    setSelectedTarget({ kind: 'register-endpoint' });
  }, [setSelectedTarget]);

  const handleOpenSendEvent = useCallback(() => {
    setSection('events');
    setOneTimeSecret(null);
    setSelectedTarget({ kind: 'send-event' });
  }, [setSelectedTarget]);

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
  }, [setEndpoints, setSelectedTarget]);

  const handleLabEndpointCreated = useCallback((created: CreateEndpointResponse) => {
    const { secret: _secret, ...endpointOnly } = created;
    void _secret;
    setEndpoints((prev) => [endpointOnly, ...prev]);
  }, [setEndpoints]);

  const handleEndpointUpdated = useCallback((updated: Endpoint) => {
    setEndpoints((prev) => prev.map((ep) => (ep.id === updated.id ? updated : ep)));
    setSelectedTarget((prev) =>
      prev?.kind === 'endpoint' && prev.item.id === updated.id
        ? { kind: 'endpoint', item: updated }
        : prev,
    );
  }, [setEndpoints, setSelectedTarget]);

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
    [
      effectiveDeliveryState,
      selectedEndpointFilter,
      selectedEventFilter,
      setDeliveries,
      setEvents,
    ],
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
    [setDeliveries, setEvents],
  );

  const handleCancelComposer = useCallback(() => {
    setSelectedTarget(
      deliveries.length > 0
        ? { kind: 'delivery', item: deliveries[0] }
        : endpoints.length > 0
          ? { kind: 'endpoint', item: endpoints[0] }
          : null,
    );
  }, [deliveries, endpoints, setSelectedTarget]);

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
    const [healthRes, statsRes, endpointsRes, eventsRes, deliveriesRes, keysRes] = await Promise.all([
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
      apiClient.listApiKeys({ limit: 50 }),
    ]);
    return { healthRes, statsRes, endpointsRes, eventsRes, deliveriesRes, keysRes };
  }, [effectiveDeliveryState, selectedEndpointFilter, selectedEventFilter]);

  const applyConsolePayload = useCallback(
    ({
      healthRes,
      statsRes,
      endpointsRes,
      eventsRes,
      deliveriesRes,
      keysRes,
    }: Awaited<ReturnType<typeof fetchConsolePayload>>) => {
      setHealthStatus(healthRes.status === 'ok' ? 'ok' : 'error');
      setRedisStatus(healthRes.redis);
      setStats(statsRes);
      setApiKeys(keysRes.data);
      setEndpointsCursor(endpointsRes.next_cursor);
      setEventsCursor(eventsRes.next_cursor);
      setDeliveriesCursor(deliveriesRes.next_cursor);
      dispatchStream({
        type: 'console/applySnapshot',
        endpoints: endpointsRes.data,
        events: eventsRes.data,
        deliveries: deliveriesRes.data,
        lastUpdatedAt: new Date().toISOString(),
      });
    },
    [],
  );

  const runRefresh = useCallback(
    async (background: boolean) => {
      if (!me || refreshInFlightRef.current) return;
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
    [applyConsolePayload, fetchConsolePayload, me],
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
    [pushToast, replayingId, runRefresh, section, setDeliveries, setSelectedTarget],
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

  const handleLogout = useCallback(
    (reason?: string) => {
      clearStoredApiKey(USE_MOCK);
      setMe(null);
      setApiKeys([]);
      setStats(null);
      setSection('deliveries');
      setDeliveryStateFilter('all');
      setSelectedEndpointFilter(null);
      setSelectedEventFilter(null);
      setBlockedErrorDetails({});
      blockedDetailsRequestedRef.current.clear();
      dispatchStream({
        type: 'console/applySnapshot',
        endpoints: [],
        events: [],
        deliveries: [],
        lastUpdatedAt: '',
      });
      setSelectedTarget(null);
      setOneTimeSecret(null);
      setError(null);
      setAuthError(reason ?? null);
    },
    [setSelectedTarget],
  );

  const handleLogin = useCallback(async (apiKey: string) => {
    const profile = await apiClient.getMe(apiKey);
    setStoredApiKey(apiKey);
    setAuthError(null);
    setLoading(true);
    setMe(profile);
  }, []);

  const handleCreateApiKey = useCallback(
    async (name: string): Promise<CreateApiKeyResponse> => {
      const created = await apiClient.createApiKey(name);
      setApiKeysLoading(true);
      try {
        const list = await apiClient.listApiKeys({ limit: 50 });
        setApiKeys(list.data);
      } finally {
        setApiKeysLoading(false);
      }
      return created;
    },
    [],
  );

  const handleRevokeApiKey = useCallback(
    async (keyId: string): Promise<void> => {
      await apiClient.revokeApiKey(keyId);
      if (me && keyId === me.api_key.id) {
        handleLogout('Current API key was revoked. Sign in with an active key.');
        return;
      }
      setApiKeysLoading(true);
      try {
        const list = await apiClient.listApiKeys({ limit: 50 });
        setApiKeys(list.data);
      } finally {
        setApiKeysLoading(false);
      }
    },
    [handleLogout, me],
  );

  useEffect(() => {
    setClientAuthHooks({
      onUnauthorized: () => {
        handleLogout('Session expired or API key was revoked.');
      },
      onRateLimited: (retryAfterSecs) => {
        pushToast(
          'warning',
          'Rate limit exceeded (HTTP 429)',
          `Too many requests for this API key — retry in ${retryAfterSecs}s.`,
        );
      },
    });
    return () => {
      setClientAuthHooks({});
    };
  }, [handleLogout, pushToast]);

  useEffect(() => {
    const stored = getStoredApiKey(USE_MOCK);
    if (!stored) {
      return;
    }
    let cancelled = false;

    apiClient
      .getMe(stored)
      .then((profile) => {
        if (!cancelled) {
          setMe(profile);
          setAuthError(null);
          setAuthChecking(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          clearStoredApiKey(USE_MOCK);
          setMe(null);
          setAuthError(
            err instanceof ApiHttpError && err.status === 401
              ? 'Session expired or API key was revoked.'
              : null,
          );
          setAuthChecking(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!me) {
      return;
    }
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
  }, [applyConsolePayload, fetchConsolePayload, me]);

  useEffect(() => {
    if (!lastCircuitToast || lastCircuitToast.seq === lastCircuitToastSeqRef.current) return;
    lastCircuitToastSeqRef.current = lastCircuitToast.seq;
    pushToast(lastCircuitToast.variant, lastCircuitToast.title, lastCircuitToast.message);
  }, [lastCircuitToast, pushToast]);

  useEffect(() => {
    if (resyncSeq === 0 || resyncSeq === lastResyncSeqRef.current) return;
    lastResyncSeqRef.current = resyncSeq;
    void runRefresh(true);
  }, [resyncSeq, runRefresh]);

  useEffect(() => {
    const blockedToFetch = deliveries.filter(
      (d) =>
        d.state === 'blocked' &&
        blockedErrorDetails[d.id] === undefined &&
        !blockedDetailsRequestedRef.current.has(d.id),
    );
    if (blockedToFetch.length === 0) return;
    let cancelled = false;
    for (const del of blockedToFetch) {
      blockedDetailsRequestedRef.current.add(del.id);
      apiClient
        .listDeliveryAttempts(del.id)
        .then((res) => {
          if (cancelled) return;
          const detail = res.data.find((att) => att.error_detail)?.error_detail;
          if (detail) {
            setBlockedErrorDetails((prev) =>
              prev[del.id] === detail ? prev : { ...prev, [del.id]: detail },
            );
          }
        })
        .catch(() => {
          blockedDetailsRequestedRef.current.delete(del.id);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [deliveries, blockedErrorDetails]);

  useEffect(() => {
    if (!me || !autoRefreshEnabled) {
      return;
    }

    const filters = {
      endpointId: selectedEndpointFilter,
      eventId: selectedEventFilter,
      state: effectiveDeliveryState,
    };

    const unsubscribe = apiClient.subscribeStream({
      onStatusChange: (status) => {
        dispatchStream({ type: 'stream/status', status });
      },
      onDeliveryUpdated: (delivery) => {
        dispatchStream({
          type: 'stream/delivery.updated',
          delivery,
          filters,
          nowIso: new Date().toISOString(),
        });
        void apiClient.getStats().then(setStats).catch(() => {});
      },
      onAttemptCreated: (deliveryId) => {
        dispatchStream({
          type: 'stream/attempt.created',
          deliveryId,
          nowIso: new Date().toISOString(),
        });
      },
      onEndpointCircuit: (endpointId, circuit) => {
        dispatchStream({
          type: 'stream/endpoint.circuit',
          endpointId,
          circuit,
          nowIso: new Date().toISOString(),
        });
      },
      onEventCreated: (event) => {
        dispatchStream({
          type: 'stream/event.created',
          event,
          nowIso: new Date().toISOString(),
        });
        void apiClient.getStats().then(setStats).catch(() => {});
      },
      onResync: () => {
        dispatchStream({
          type: 'stream/resync',
          nowIso: new Date().toISOString(),
        });
      },
    });

    return () => {
      unsubscribe();
    };
  }, [
    autoRefreshEnabled,
    effectiveDeliveryState,
    me,
    selectedEndpointFilter,
    selectedEventFilter,
  ]);

  // Polling fallback whenever SSE is not connected.
  useEffect(() => {
    if (!me || !autoRefreshEnabled || sseStatus === 'connected') return;
    const pollMs = hasWorkInFlight
      ? IN_FLIGHT_POLL_INTERVAL_MS
      : IDLE_FALLBACK_POLL_INTERVAL_MS;
    const timerId = window.setInterval(() => {
      void runRefresh(true);
    }, pollMs);

    return () => {
      window.clearInterval(timerId);
    };
  }, [autoRefreshEnabled, hasWorkInFlight, me, runRefresh, sseStatus]);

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

  if (authChecking) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[var(--hr-bg)] text-xs text-[var(--hr-text-subtle)]">
        Verifying HookRelay session...
      </div>
    );
  }

  if (!me) {
    return (
      <>
        <LoginScreen
          onLogin={handleLogin}
          errorMessage={authError}
          useMock={USE_MOCK}
          onBackToOverview={onBackToOverview}
        />
        <ToastRegion toasts={toasts} onDismiss={dismissToast} />
      </>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col bg-[var(--hr-bg)] text-[var(--hr-text)] lg:h-dvh lg:flex-row lg:overflow-hidden">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-[var(--hr-accent)] focus:px-3 focus:py-2 focus:text-xs focus:font-semibold focus:text-white dark:focus:text-slate-950"
      >
        Skip to main content
      </a>
      <LeftNavPanel
        activeSection={section}
        onSelectSection={handleSelectSection}
        onOpenRegisterEndpoint={handleOpenRegisterEndpoint}
        onOpenSendEvent={handleOpenSendEvent}
        healthStatus={healthStatus}
        redisStatus={redisStatus}
        stats={stats}
        useMock={USE_MOCK}
        me={me}
        onLogout={() => handleLogout()}
        endpoints={endpoints}
        counts={{
          deliveries: deliveries.length,
          'dead-letters':
            stats?.deliveries.dead ??
            deliveries.filter((d) => d.state === 'dead').length,
          events: events.length,
          endpoints: endpoints.length,
          'api-keys': apiKeys.filter((k) => k.revoked_at === null).length,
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
        blockedErrorDetails={blockedErrorDetails}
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
        apiKeys={apiKeys}
        activeApiKeyId={me.api_key.id}
        apiKeysLoading={apiKeysLoading}
        onCreateApiKey={handleCreateApiKey}
        onRevokeApiKey={handleRevokeApiKey}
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
