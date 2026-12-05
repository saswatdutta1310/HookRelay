use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{FromRow, PgPool};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore, watch};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::services::delivery::{DeliveryTarget, deliver_to_endpoint};
use crate::services::redis::RedisBus;
use crate::services::retry::{RetryDecision, RetryInput, RetryPolicy, RetryRng, ThreadRetryRng};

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
}

#[derive(Debug, Clone, FromRow)]
pub struct ClaimedDelivery {
    pub delivery_id: Uuid,
    pub event_id: Uuid,
    pub endpoint_id: Uuid,
    pub attempt_count: i32,
    pub max_attempts: i32,
    pub previous_state: String,
    pub recovered_lease: bool,
    pub endpoint_url: String,
    pub timeout_ms: i32,
    pub event_type: String,
    pub event_data: Value,
    pub event_created_at: DateTime<Utc>,
}

/// Atomically claim up to `limit` due or lease-expired deliveries via `FOR UPDATE SKIP LOCKED`.
pub async fn claim_deliveries(
    pool: &PgPool,
    limit: usize,
    lease_secs: u64,
) -> Result<Vec<ClaimedDelivery>, sqlx::Error> {
    if limit == 0 {
        return Ok(Vec::new());
    }

    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let lease_i64 = i64::try_from(lease_secs).unwrap_or(60);

    let claimed = sqlx::query_as::<_, ClaimedDelivery>(
        "WITH due AS ( \
             SELECT id, state AS previous_state, (state = 'delivering') AS recovered_lease \
             FROM deliveries \
             WHERE ( \
                 state IN ('pending', 'retrying') \
                 AND (next_attempt_at IS NULL OR next_attempt_at <= now()) \
             ) OR ( \
                 state = 'delivering' \
                 AND locked_until < now() \
             ) \
             ORDER BY COALESCE(next_attempt_at, created_at) ASC, created_at ASC, id ASC \
             LIMIT $1 \
             FOR UPDATE SKIP LOCKED \
         ), \
         claimed AS ( \
             UPDATE deliveries d \
             SET state = 'delivering', \
                 locked_until = now() + ($2::bigint * interval '1 second'), \
                 updated_at = now() \
             FROM due \
             WHERE d.id = due.id \
             RETURNING d.id, d.event_id, d.endpoint_id, d.attempt_count, d.max_attempts, \
                       due.previous_state, due.recovered_lease \
         ) \
         SELECT \
             c.id AS delivery_id, \
             c.event_id, \
             c.endpoint_id, \
             c.attempt_count, \
             c.max_attempts, \
             c.previous_state, \
             c.recovered_lease, \
             ep.url AS endpoint_url, \
             ep.timeout_ms, \
             ev.type AS event_type, \
             ev.payload AS event_data, \
             ev.created_at AS event_created_at \
         FROM claimed c \
         INNER JOIN endpoints ep ON ep.id = c.endpoint_id \
         INNER JOIN events ev ON ev.id = c.event_id",
    )
    .bind(limit_i64)
    .bind(lease_i64)
    .fetch_all(pool)
    .await?;

    for item in &claimed {
        if item.recovered_lease {
            tracing::warn!(
                delivery_id = %item.delivery_id,
                event_id = %item.event_id,
                endpoint_id = %item.endpoint_id,
                next_attempt_no = item.attempt_count + 1,
                from_state = %item.previous_state,
                to_state = "delivering",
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
                "claimed delivery"
            );
        }
    }

    Ok(claimed)
}

/// Execute one claimed delivery and record attempt + state transition in a single transaction.
pub async fn process_claimed_delivery(
    pool: &PgPool,
    http: &reqwest::Client,
    retry_policy: &RetryPolicy,
    rng: &mut dyn RetryRng,
    claimed: ClaimedDelivery,
) -> Result<(), sqlx::Error> {
    let attempt_no = claimed.attempt_count + 1;
    let target = DeliveryTarget {
        url: &claimed.endpoint_url,
        timeout_ms: claimed.timeout_ms,
        event_id: claimed.event_id,
        event_type: &claimed.event_type,
        event_created_at: claimed.event_created_at,
        data: &claimed.event_data,
        delivery_id: claimed.delivery_id,
        attempt_no,
    };

    tracing::debug!(
        delivery_id = %claimed.delivery_id,
        event_id = %claimed.event_id,
        endpoint_id = %claimed.endpoint_id,
        attempt_no,
        max_attempts = claimed.max_attempts,
        "starting delivery attempt"
    );

    let outcome = deliver_to_endpoint(http, &target).await;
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
        RetryDecision::Exhausted => ("dead", None, None),
        RetryDecision::Retry { next_retry_at, .. } => {
            ("retrying", Some(next_retry_at), Some(next_retry_at))
        }
    };

    let error_class = outcome.error_class.as_str();
    let attempt_id = Uuid::new_v4();

    let mut tx = pool.begin().await?;

    sqlx::query(
        "INSERT INTO delivery_attempts \
         (id, delivery_id, attempt_no, started_at, duration_ms, http_status, error_class, response_snippet, next_retry_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(attempt_id)
    .bind(claimed.delivery_id)
    .bind(attempt_no)
    .bind(outcome.started_at)
    .bind(outcome.duration_ms)
    .bind(outcome.http_status)
    .bind(error_class)
    .bind(&outcome.response_snippet)
    .bind(next_retry_at)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "UPDATE deliveries \
         SET state = $2, \
             attempt_count = $3, \
             next_attempt_at = $4, \
             last_error_class = $5, \
             locked_until = NULL, \
             updated_at = now() \
         WHERE id = $1",
    )
    .bind(claimed.delivery_id)
    .bind(next_state)
    .bind(attempt_no)
    .bind(next_attempt_at)
    .bind(error_class)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    if next_state == "dead" {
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

    Ok(())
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

            match claim_deliveries(&pool, available, config.lease_secs).await {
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
                            config.retry_policy.clone(),
                            Arc::clone(&config.rng_factory),
                            permit,
                            item,
                        );
                    }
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
            Ok(Some(Ok(()))) => {}
            Ok(Some(Err(err))) => {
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

    sub_handle.abort();
    tracing::info!("worker stopped");
}

fn spawn_delivery_task(
    join_set: &mut JoinSet<()>,
    pool: PgPool,
    http: reqwest::Client,
    retry_policy: RetryPolicy,
    rng_factory: RngFactory,
    permit: OwnedSemaphorePermit,
    item: ClaimedDelivery,
) {
    join_set.spawn(async move {
        let _permit = permit;
        let delivery_id = item.delivery_id;
        let mut rng = rng_factory();
        if let Err(err) =
            process_claimed_delivery(&pool, &http, &retry_policy, &mut *rng, item).await
        {
            tracing::error!(
                delivery_id = %delivery_id,
                error = %err,
                "failed to persist delivery attempt outcome; lease expiry will recover"
            );
        }
    });
}
