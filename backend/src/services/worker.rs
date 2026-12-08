use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{FromRow, PgPool};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore, watch};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::config::{CircuitBreakerConfig, SsrfConfig};
use crate::models::{AttemptResponse, DeliveryResponse, EndpointCircuit};
use crate::services::circuit;
use crate::services::delivery::{DeliveryTarget, deliver_to_endpoint_with_ssrf};
use crate::services::metrics;
use crate::services::redis::RedisBus;
use crate::services::retry::{RetryDecision, RetryInput, RetryPolicy, RetryRng, ThreadRetryRng};
use crate::services::sse::SseHub;
use crate::services::ssrf::SsrfGuard;

pub type RngFactory = Arc<dyn Fn() -> Box<dyn RetryRng> + Send + Sync>;

/// Runtime settings for the asynchronous delivery worker.
#[derive(Clone)]
pub struct WorkerConfig {
    pub concurrency: usize,
    pub poll_interval: Duration,
    pub lease_secs: u64,
    pub shutdown_grace: Duration,
    pub retry_policy: RetryPolicy,
    pub rng_factory: RngFactory,
    pub ssrf: Arc<SsrfGuard>,
    pub circuit_breaker: CircuitBreakerConfig,
    pub sse: SseHub,
}

impl WorkerConfig {
    pub fn new(
        concurrency: usize,
        poll_interval: Duration,
        lease_secs: u64,
        retry_policy: RetryPolicy,
    ) -> Self {
        Self {
            concurrency: concurrency.max(1),
            poll_interval: poll_interval.max(Duration::from_millis(10)),
            lease_secs: lease_secs.max(1),
            shutdown_grace: Duration::from_secs(30),
            retry_policy,
            rng_factory: Arc::new(|| Box::new(ThreadRetryRng)),
            ssrf: Arc::new(SsrfGuard::new(SsrfConfig {
                allow_private_targets: true,
                ..SsrfConfig::default()
            })),
            circuit_breaker: CircuitBreakerConfig::default(),
            sse: SseHub::default(),
        }
    }

    pub fn with_rng_factory(mut self, factory: RngFactory) -> Self {
        self.rng_factory = factory;
        self
    }

    pub fn with_shutdown_grace(mut self, grace: Duration) -> Self {
        self.shutdown_grace = grace;
        self
    }

    pub fn with_ssrf(mut self, ssrf: Arc<SsrfGuard>) -> Self {
        self.ssrf = ssrf;
        self
    }

    pub fn with_circuit_breaker(mut self, cb: CircuitBreakerConfig) -> Self {
        self.circuit_breaker = cb;
        self
    }

    pub fn with_sse(mut self, sse: SseHub) -> Self {
        self.sse = sse;
        self
    }
}

#[derive(Debug, Clone, FromRow)]
pub struct ClaimedDelivery {
    pub delivery_id: Uuid,
    pub tenant_id: Uuid,
    pub event_id: Uuid,
    pub endpoint_id: Uuid,
    pub attempt_count: i32,
    pub max_attempts: i32,
    pub previous_state: String,
    pub recovered_lease: bool,
    pub is_circuit_probe: bool,
    pub endpoint_url: String,
    pub timeout_ms: i32,
    pub event_type: String,
    pub event_data: Value,
    pub event_created_at: DateTime<Utc>,
}

#[derive(Debug, FromRow)]
struct ClaimedProbeEndpoint {
    id: Uuid,
    tenant_id: Uuid,
    consecutive_failures: i32,
    circuit_open_until: Option<DateTime<Utc>>,
}

/// Atomically claim up to `limit` due or lease-expired deliveries via `FOR UPDATE SKIP LOCKED`,
/// respecting circuit breakers (holding open endpoints and allowing at most one half-open probe).
pub async fn claim_deliveries(
    pool: &PgPool,
    limit: usize,
    lease_secs: u64,
) -> Result<Vec<ClaimedDelivery>, sqlx::Error> {
    claim_deliveries_with_sse(pool, limit, lease_secs, None).await
}

/// Claim deliveries and publish `endpoint.circuit` / `delivery.updated` SSE events if configured.
pub async fn claim_deliveries_with_sse(
    pool: &PgPool,
    limit: usize,
    lease_secs: u64,
    sse: Option<&SseHub>,
) -> Result<Vec<ClaimedDelivery>, sqlx::Error> {
    if limit == 0 {
        return Ok(Vec::new());
    }

    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let lease_i64 = i64::try_from(lease_secs).unwrap_or(60);

    let mut claimed = sqlx::query_as::<_, ClaimedDelivery>(
        "WITH due AS ( \
             SELECT d.id, \
                    d.state AS previous_state, \
                    (d.state = 'delivering') AS recovered_lease, \
                    (d.state = 'delivering' AND d.is_circuit_probe) AS probe_flag \
             FROM deliveries d \
             INNER JOIN endpoints ep ON ep.id = d.endpoint_id AND ep.tenant_id = d.tenant_id \
             WHERE ep.status <> 'disabled' \
               AND ( \
                   ( \
                       ep.circuit_state = 'closed' \
                       AND ep.status <> 'paused' \
                       AND ( \
                           (d.state IN ('pending', 'retrying') AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now())) \
                           OR (d.state = 'delivering' AND d.locked_until < now()) \
                       ) \
                   ) OR ( \
                       ep.circuit_state = 'half_open' \
                       AND d.state = 'delivering' \
                       AND d.is_circuit_probe = true \
                       AND d.locked_until < now() \
                   ) \
               ) \
             ORDER BY COALESCE(d.next_attempt_at, d.created_at) ASC, d.created_at ASC, d.id ASC \
             LIMIT $1 \
             FOR UPDATE OF d SKIP LOCKED \
         ), \
         claimed AS ( \
             UPDATE deliveries d \
             SET state = 'delivering', \
                 locked_until = now() + ($2::bigint * interval '1 second'), \
                 is_circuit_probe = due.probe_flag, \
                 updated_at = now() \
             FROM due \
             WHERE d.id = due.id \
             RETURNING d.id, d.tenant_id, d.event_id, d.endpoint_id, d.attempt_count, d.max_attempts, \
                       due.previous_state, due.recovered_lease, d.is_circuit_probe \
         ) \
         SELECT \
             c.id AS delivery_id, \
             c.tenant_id, \
             c.event_id, \
             c.endpoint_id, \
             c.attempt_count, \
             c.max_attempts, \
             c.previous_state, \
             c.recovered_lease, \
             c.is_circuit_probe, \
             ep.url AS endpoint_url, \
             ep.timeout_ms, \
             ev.type AS event_type, \
             ev.payload AS event_data, \
             ev.created_at AS event_created_at \
         FROM claimed c \
         INNER JOIN endpoints ep ON ep.id = c.endpoint_id AND ep.tenant_id = c.tenant_id \
         INNER JOIN events ev ON ev.id = c.event_id AND ev.tenant_id = c.tenant_id",
    )
    .bind(limit_i64)
    .bind(lease_i64)
    .fetch_all(pool)
    .await?;

    let remaining = limit.saturating_sub(claimed.len());
    if remaining > 0 {
        let remaining_i64 = i64::try_from(remaining).unwrap_or(i64::MAX);
        let mut tx = pool.begin().await?;

        let probe_eps = sqlx::query_as::<_, ClaimedProbeEndpoint>(
            "WITH eligible_ep AS ( \
                 SELECT ep.id \
                 FROM endpoints ep \
                 WHERE ep.status <> 'disabled' \
                   AND ( \
                       (ep.circuit_state = 'open' AND ep.circuit_open_until <= now()) \
                       OR (ep.circuit_state = 'half_open' AND ep.circuit_probe_in_flight = false) \
                   ) \
                   AND EXISTS ( \
                       SELECT 1 FROM deliveries d \
                       WHERE d.endpoint_id = ep.id \
                         AND d.tenant_id = ep.tenant_id \
                         AND ( \
                             (d.state IN ('pending', 'retrying') AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now())) \
                             OR (d.state = 'delivering' AND d.locked_until < now()) \
                         ) \
                   ) \
                 ORDER BY ep.circuit_open_until ASC NULLS FIRST, ep.id ASC \
                 LIMIT $1 \
                 FOR UPDATE OF ep SKIP LOCKED \
             ), \
             updated_ep AS ( \
                 UPDATE endpoints ep \
                 SET circuit_state = 'half_open', \
                     status = 'degraded', \
                     circuit_probe_in_flight = true \
                 FROM eligible_ep \
                 WHERE ep.id = eligible_ep.id \
                 RETURNING ep.id, ep.tenant_id, ep.consecutive_failures, ep.circuit_open_until \
             ) \
             SELECT id, tenant_id, consecutive_failures, circuit_open_until FROM updated_ep",
        )
        .bind(remaining_i64)
        .fetch_all(&mut *tx)
        .await?;

        if !probe_eps.is_empty() {
            let ep_ids: Vec<Uuid> = probe_eps.iter().map(|ep| ep.id).collect();
            let ep_tenant_ids: Vec<Uuid> = probe_eps.iter().map(|ep| ep.tenant_id).collect();
            let probe_deliveries = sqlx::query_as::<_, ClaimedDelivery>(
                "WITH due_probe AS ( \
                     SELECT chosen.id, \
                            chosen.state AS previous_state, \
                            (chosen.state = 'delivering') AS recovered_lease \
                     FROM UNNEST($1::uuid[], $2::uuid[]) AS ep_list(id, tenant_id) \
                     CROSS JOIN LATERAL ( \
                         SELECT d.id, d.state \
                         FROM deliveries d \
                         WHERE d.endpoint_id = ep_list.id \
                           AND d.tenant_id = ep_list.tenant_id \
                           AND ( \
                               (d.state IN ('pending', 'retrying') AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now())) \
                               OR (d.state = 'delivering' AND d.locked_until < now()) \
                           ) \
                         ORDER BY COALESCE(d.next_attempt_at, d.created_at) ASC, d.created_at ASC, d.id ASC \
                         LIMIT 1 \
                         FOR UPDATE OF d SKIP LOCKED \
                     ) AS chosen \
                 ), \
                 claimed_probe AS ( \
                     UPDATE deliveries d \
                     SET state = 'delivering', \
                         locked_until = now() + ($3::bigint * interval '1 second'), \
                         is_circuit_probe = true, \
                         updated_at = now() \
                     FROM due_probe \
                     WHERE d.id = due_probe.id \
                     RETURNING d.id, d.tenant_id, d.event_id, d.endpoint_id, d.attempt_count, d.max_attempts, \
                               due_probe.previous_state, due_probe.recovered_lease, d.is_circuit_probe \
                 ) \
                 SELECT \
                     c.id AS delivery_id, \
                     c.tenant_id, \
                     c.event_id, \
                     c.endpoint_id, \
                     c.attempt_count, \
                     c.max_attempts, \
                     c.previous_state, \
                     c.recovered_lease, \
                     c.is_circuit_probe, \
                     ep.url AS endpoint_url, \
                     ep.timeout_ms, \
                     ev.type AS event_type, \
                     ev.payload AS event_data, \
                     ev.created_at AS event_created_at \
                 FROM claimed_probe c \
                 INNER JOIN endpoints ep ON ep.id = c.endpoint_id AND ep.tenant_id = c.tenant_id \
                 INNER JOIN events ev ON ev.id = c.event_id AND ev.tenant_id = c.tenant_id",
            )
            .bind(&ep_ids)
            .bind(&ep_tenant_ids)
            .bind(lease_i64)
            .fetch_all(&mut *tx)
            .await?;

            // Release probe_in_flight if any candidate endpoint ended up with no claimable row.
            let claimed_ep_ids: Vec<Uuid> =
                probe_deliveries.iter().map(|d| d.endpoint_id).collect();
            let unclaimed_ep_ids: Vec<Uuid> = ep_ids
                .into_iter()
                .filter(|id| !claimed_ep_ids.contains(id))
                .collect();
            if !unclaimed_ep_ids.is_empty() {
                sqlx::query(
                    "UPDATE endpoints SET circuit_probe_in_flight = false WHERE id = ANY($1::uuid[])",
                )
                .bind(&unclaimed_ep_ids)
                .execute(&mut *tx)
                .await?;
            }

            tx.commit().await?;

            if let Some(hub) = sse {
                for ep in probe_eps {
                    if claimed_ep_ids.contains(&ep.id) {
                        hub.publish_endpoint_circuit(
                            ep.tenant_id,
                            ep.id,
                            &EndpointCircuit {
                                state: "half_open".to_string(),
                                consecutive_failures: ep.consecutive_failures,
                                open_until: ep.circuit_open_until,
                            },
                        );
                    }
                }
            }

            claimed.extend(probe_deliveries);
        } else {
            tx.rollback().await?;
        }
    }

    for item in &claimed {
        if item.recovered_lease {
            tracing::warn!(
                delivery_id = %item.delivery_id,
                event_id = %item.event_id,
                endpoint_id = %item.endpoint_id,
                next_attempt_no = item.attempt_count + 1,
                from_state = %item.previous_state,
                to_state = "delivering",
                is_circuit_probe = item.is_circuit_probe,
                "recovered expired delivery lease"
            );
        } else {
            tracing::debug!(
                delivery_id = %item.delivery_id,
                event_id = %item.event_id,
                endpoint_id = %item.endpoint_id,
                next_attempt_no = item.attempt_count + 1,
                from_state = %item.previous_state,
                to_state = "delivering",
                recovered_lease = false,
                is_circuit_probe = item.is_circuit_probe,
                "claimed delivery"
            );
        }
    }

    Ok(claimed)
}

/// Execute one claimed delivery with default permissive local SSRF guard (kept for M2 tests).
pub async fn process_claimed_delivery(
    pool: &PgPool,
    http: &reqwest::Client,
    retry_policy: &RetryPolicy,
    rng: &mut dyn RetryRng,
    claimed: ClaimedDelivery,
) -> Result<(), sqlx::Error> {
    let ssrf = SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    });
    let _ = process_claimed_delivery_with_context(
        pool,
        http,
        &ssrf,
        CircuitBreakerConfig::default(),
        None,
        retry_policy,
        rng,
        claimed,
    )
    .await?;
    Ok(())
}

/// Execute one claimed delivery with SSRF guard, Standard Webhooks signing, durable circuit
/// breaker transitions, and optional SSE event publishing. Returns `true` if the circuit closed.
#[allow(clippy::too_many_arguments)]
pub async fn process_claimed_delivery_with_context(
    pool: &PgPool,
    http: &reqwest::Client,
    ssrf: &SsrfGuard,
    cb_config: CircuitBreakerConfig,
    sse: Option<&SseHub>,
    retry_policy: &RetryPolicy,
    rng: &mut dyn RetryRng,
    claimed: ClaimedDelivery,
) -> Result<bool, sqlx::Error> {
    let attempt_no = claimed.attempt_count + 1;
    let signing_secrets: Vec<String> = sqlx::query_scalar(
        "SELECT es.secret \
         FROM endpoint_secrets es \
         INNER JOIN endpoints ep ON ep.id = es.endpoint_id \
         WHERE es.endpoint_id = $1 \
           AND ep.tenant_id = $2 \
           AND (es.expires_at IS NULL OR es.expires_at > now()) \
         ORDER BY es.created_at DESC, es.id DESC",
    )
    .bind(claimed.endpoint_id)
    .bind(claimed.tenant_id)
    .fetch_all(pool)
    .await?;

    let target = DeliveryTarget {
        url: &claimed.endpoint_url,
        timeout_ms: claimed.timeout_ms,
        event_id: claimed.event_id,
        event_type: &claimed.event_type,
        event_created_at: claimed.event_created_at,
        data: &claimed.event_data,
        delivery_id: claimed.delivery_id,
        attempt_no,
        signing_secrets: &signing_secrets,
    };

    tracing::debug!(
        delivery_id = %claimed.delivery_id,
        event_id = %claimed.event_id,
        endpoint_id = %claimed.endpoint_id,
        attempt_no,
        max_attempts = claimed.max_attempts,
        is_circuit_probe = claimed.is_circuit_probe,
        "starting delivery attempt"
    );

    let outcome = deliver_to_endpoint_with_ssrf(http, ssrf, &target).await;
    metrics::record_delivery_attempt(
        outcome.error_class,
        f64::from(outcome.duration_ms.max(0)) / 1000.0,
    );
    let now = Utc::now();

    let (next_state, next_attempt_at, next_retry_at) = match retry_policy.decide(
        RetryInput {
            error_class: outcome.error_class,
            http_status: outcome.http_status,
            retry_after_header: outcome.retry_after.as_deref(),
            attempt_no,
            max_attempts: claimed.max_attempts,
            now,
        },
        rng,
    ) {
        RetryDecision::Succeeded => ("succeeded", None, None),
        RetryDecision::Blocked => ("blocked", None, None),
        RetryDecision::Exhausted => ("dead", None, None),
        RetryDecision::Retry { next_retry_at, .. } => {
            ("retrying", Some(next_retry_at), Some(next_retry_at))
        }
    };

    let error_class = outcome.error_class.as_str();
    let attempt_id = Uuid::new_v4();

    let mut tx = pool.begin().await?;

    let inserted_attempt = sqlx::query_as::<_, AttemptResponse>(
        "INSERT INTO delivery_attempts \
         (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class, error_detail, response_snippet, next_retry_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) \
         RETURNING id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class, error_detail, response_snippet, next_retry_at",
    )
    .bind(attempt_id)
    .bind(claimed.delivery_id)
    .bind(attempt_no)
    .bind(outcome.started_at)
    .bind(outcome.duration_ms)
    .bind(outcome.http_status)
    .bind(error_class)
    .bind(&outcome.error_detail)
    .bind(&outcome.response_snippet)
    .bind(next_retry_at)
    .fetch_one(&mut *tx)
    .await?;

    let updated_delivery = sqlx::query_as::<_, DeliveryResponse>(
        "UPDATE deliveries \
         SET state = $3, \
             attempt_count = $4, \
             next_attempt_at = $5, \
             last_error_class = $6, \
             locked_until = NULL, \
             is_circuit_probe = false, \
             updated_at = now() \
         WHERE id = $1 AND tenant_id = $2 \
         RETURNING \
             id, \
             event_id, \
             endpoint_id, \
             $7::text AS endpoint_url, \
             state, \
             attempt_count, \
             max_attempts, \
             next_attempt_at, \
             $8::int AS last_http_status, \
             last_error_class, \
             $9::int AS last_duration_ms, \
             created_at, \
             updated_at",
    )
    .bind(claimed.delivery_id)
    .bind(claimed.tenant_id)
    .bind(next_state)
    .bind(attempt_no)
    .bind(next_attempt_at)
    .bind(error_class)
    .bind(&claimed.endpoint_url)
    .bind(outcome.http_status)
    .bind(outcome.duration_ms)
    .fetch_one(&mut *tx)
    .await?;

    let circuit_update = circuit::apply_attempt_outcome_tx(
        &mut tx,
        claimed.endpoint_id,
        claimed.is_circuit_probe,
        outcome.error_class,
        cb_config,
    )
    .await?;

    tx.commit().await?;

    if let Some(hub) = sse {
        hub.publish_attempt_created(
            claimed.tenant_id,
            claimed.endpoint_id,
            claimed.delivery_id,
            &inserted_attempt,
        );
        hub.publish_delivery_updated(claimed.tenant_id, &updated_delivery);
        if let Some(ref circuit) = circuit_update {
            hub.publish_endpoint_circuit(claimed.tenant_id, claimed.endpoint_id, circuit);
        }
    }

    if next_state == "blocked" {
        tracing::warn!(
            delivery_id = %claimed.delivery_id,
            event_id = %claimed.event_id,
            endpoint_id = %claimed.endpoint_id,
            attempt_no,
            error_detail = ?outcome.error_detail,
            "delivery blocked by SSRF egress policy"
        );
    } else if next_state == "dead" {
        tracing::warn!(
            delivery_id = %claimed.delivery_id,
            event_id = %claimed.event_id,
            endpoint_id = %claimed.endpoint_id,
            attempt_no,
            max_attempts = claimed.max_attempts,
            http_status = ?outcome.http_status,
            error_class,
            duration_ms = outcome.duration_ms,
            "delivery exhausted max attempts and moved to dead"
        );
    } else {
        tracing::debug!(
            delivery_id = %claimed.delivery_id,
            event_id = %claimed.event_id,
            endpoint_id = %claimed.endpoint_id,
            attempt_no,
            from_state = "delivering",
            to_state = next_state,
            http_status = ?outcome.http_status,
            error_class,
            duration_ms = outcome.duration_ms,
            next_retry_at = ?next_retry_at,
            "recorded delivery attempt and transitioned state"
        );
    }

    let circuit_closed = circuit_update
        .as_ref()
        .is_some_and(|c| c.state == "closed" && claimed.is_circuit_probe);
    Ok(circuit_closed)
}

/// Run the background delivery worker until `shutdown` signals true, then drain in-flight tasks.
pub async fn run_worker(
    pool: PgPool,
    http: reqwest::Client,
    redis: RedisBus,
    config: WorkerConfig,
    mut shutdown: watch::Receiver<bool>,
) {
    let wake_notify = Arc::new(Notify::new());
    let semaphore = Arc::new(Semaphore::new(config.concurrency));
    let mut join_set: JoinSet<()> = JoinSet::new();

    let sub_redis = redis.clone();
    let sub_notify = Arc::clone(&wake_notify);
    let sub_shutdown = shutdown.clone();
    let sub_handle = tokio::spawn(async move {
        sub_redis
            .run_wake_subscriber(sub_notify, sub_shutdown)
            .await;
    });

    // Trigger an immediate claim pass on startup (recovers any pending/expired rows).
    wake_notify.notify_one();

    let mut poll_ticker = tokio::time::interval(config.poll_interval);
    poll_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        if *shutdown.borrow() {
            break;
        }

        let should_claim = tokio::select! {
            biased;
            _ = shutdown.changed() => {
                false
            }
            Some(res) = join_set.join_next(), if !join_set.is_empty() => {
                metrics::set_worker_in_flight(join_set.len());
                if let Err(err) = res {
                    tracing::warn!(error = %err, "worker delivery task panicked");
                }
                true
            }
            _ = wake_notify.notified() => {
                true
            }
            _ = poll_ticker.tick() => {
                true
            }
        };

        if *shutdown.borrow() {
            break;
        }

        if should_claim {
            let available = semaphore.available_permits();
            if available == 0 {
                continue;
            }

            match claim_deliveries_with_sse(&pool, available, config.lease_secs, Some(&config.sse))
                .await
            {
                Ok(claimed) => {
                    let count = claimed.len();
                    for item in claimed {
                        let Ok(permit) = semaphore.clone().try_acquire_owned() else {
                            break;
                        };
                        spawn_delivery_task(
                            &mut join_set,
                            pool.clone(),
                            http.clone(),
                            &config,
                            Arc::clone(&wake_notify),
                            permit,
                            item,
                        );
                    }
                    metrics::set_worker_in_flight(join_set.len());
                    // If we saturated available permits, more due rows may remain; wake immediately
                    // once a permit opens or on next loop if permits remain.
                    if count == available && semaphore.available_permits() > 0 {
                        wake_notify.notify_one();
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "worker failed to claim deliveries");
                }
            }
        }
    }

    tracing::info!(
        in_flight = join_set.len(),
        grace_secs = config.shutdown_grace.as_secs(),
        "worker stopping claims; waiting for in-flight deliveries"
    );

    let deadline = tokio::time::Instant::now() + config.shutdown_grace;
    while !join_set.is_empty() {
        match tokio::time::timeout_at(deadline, join_set.join_next()).await {
            Ok(Some(Ok(()))) => {
                metrics::set_worker_in_flight(join_set.len());
            }
            Ok(Some(Err(err))) => {
                metrics::set_worker_in_flight(join_set.len());
                tracing::warn!(error = %err, "worker task panicked during shutdown");
            }
            Ok(None) => break,
            Err(_) => {
                tracing::warn!(
                    remaining = join_set.len(),
                    "worker shutdown grace expired; aborting remaining tasks for lease recovery"
                );
                join_set.abort_all();
                break;
            }
        }
    }
    metrics::set_worker_in_flight(0);

    sub_handle.abort();
    tracing::info!("worker stopped");
}

fn spawn_delivery_task(
    join_set: &mut JoinSet<()>,
    pool: PgPool,
    http: reqwest::Client,
    config: &WorkerConfig,
    wake_notify: Arc<Notify>,
    permit: OwnedSemaphorePermit,
    item: ClaimedDelivery,
) {
    let retry_policy = config.retry_policy.clone();
    let rng_factory = Arc::clone(&config.rng_factory);
    let ssrf = Arc::clone(&config.ssrf);
    let cb_config = config.circuit_breaker;
    let sse = config.sse.clone();

    join_set.spawn(async move {
        let _permit = permit;
        let delivery_id = item.delivery_id;
        let mut rng = rng_factory();
        match process_claimed_delivery_with_context(
            &pool,
            &http,
            &ssrf,
            cb_config,
            Some(&sse),
            &retry_policy,
            &mut *rng,
            item,
        )
        .await
        {
            Ok(circuit_closed) => {
                if circuit_closed {
                    wake_notify.notify_one();
                }
            }
            Err(err) => {
                tracing::error!(
                    delivery_id = %delivery_id,
                    error = %err,
                    "failed to persist delivery attempt outcome; lease expiry will recover"
                );
            }
        }
    });
}
