use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt as _;
use redis::AsyncCommands as _;
use redis::aio::ConnectionManager;
use tokio::sync::{Notify, RwLock, watch};

use crate::services::metrics;

pub const WAKE_CHANNEL: &str = "hookrelay:wake";
const REDIS_OP_TIMEOUT: Duration = Duration::from_millis(500);

/// Best-effort Redis wake-up publisher and health probe.
///
/// Redis is strictly an accelerator: all connection and command errors are logged at
/// `warn` and never fail event ingestion, replay, or delivery execution.
#[derive(Clone)]
pub struct RedisBus {
    client: Option<redis::Client>,
    manager: Arc<RwLock<Option<ConnectionManager>>>,
}

impl RedisBus {
    pub fn new(redis_url: &str) -> Self {
        let client = match redis::Client::open(redis_url) {
            Ok(c) => Some(c),
            Err(err) => {
                tracing::warn!(error = %err, "invalid REDIS_URL; running without Redis acceleration");
                None
            }
        };
        Self {
            client,
            manager: Arc::new(RwLock::new(None)),
        }
    }

    async fn get_or_connect_manager(&self) -> Option<ConnectionManager> {
        {
            let guard = self.manager.read().await;
            if let Some(mgr) = guard.as_ref() {
                return Some(mgr.clone());
            }
        }

        let Some(client) = self.client.as_ref() else {
            metrics::record_redis_error();
            return None;
        };
        let mut guard = self.manager.write().await;
        if let Some(mgr) = guard.as_ref() {
            return Some(mgr.clone());
        }

        match tokio::time::timeout(REDIS_OP_TIMEOUT, ConnectionManager::new(client.clone())).await {
            Ok(Ok(mgr)) => {
                *guard = Some(mgr.clone());
                Some(mgr)
            }
            Ok(Err(err)) => {
                tracing::warn!(error = %err, "failed to connect Redis ConnectionManager");
                metrics::record_redis_error();
                None
            }
            Err(_) => {
                tracing::warn!("timed out connecting Redis ConnectionManager");
                metrics::record_redis_error();
                None
            }
        }
    }

    async fn reset_manager(&self) {
        let mut guard = self.manager.write().await;
        *guard = None;
    }

    /// Probe Redis availability for `/healthz` without blocking beyond 500ms.
    pub async fn ping(&self) -> bool {
        let Some(mut mgr) = self.get_or_connect_manager().await else {
            return false;
        };

        let res: Result<Result<String, redis::RedisError>, _> =
            tokio::time::timeout(REDIS_OP_TIMEOUT, redis::cmd("PING").query_async(&mut mgr)).await;

        match res {
            Ok(Ok(pong)) if pong.eq_ignore_ascii_case("PONG") => true,
            Ok(Ok(other)) => {
                tracing::warn!(reply = %other, "unexpected Redis PING reply");
                false
            }
            Ok(Err(err)) => {
                tracing::warn!(error = %err, "Redis PING failed");
                metrics::record_redis_error();
                self.reset_manager().await;
                false
            }
            Err(_) => {
                tracing::warn!("Redis PING timed out");
                metrics::record_redis_error();
                self.reset_manager().await;
                false
            }
        }
    }

    /// Best-effort publish to `hookrelay:wake` to nudge sleeping workers.
    pub async fn publish_wake(&self) {
        let Some(mut mgr) = self.get_or_connect_manager().await else {
            return;
        };

        let res: Result<Result<i64, redis::RedisError>, _> =
            tokio::time::timeout(REDIS_OP_TIMEOUT, mgr.publish(WAKE_CHANNEL, "1")).await;

        match res {
            Ok(Ok(_)) => {}
            Ok(Err(err)) => {
                tracing::warn!(error = %err, channel = WAKE_CHANNEL, "Redis PUBLISH wake failed");
                metrics::record_redis_error();
                self.reset_manager().await;
            }
            Err(_) => {
                tracing::warn!(channel = WAKE_CHANNEL, "Redis PUBLISH wake timed out");
                metrics::record_redis_error();
                self.reset_manager().await;
            }
        }
    }

    /// Evaluate an atomic fixed-window rate-limit Lua script against Redis with a 500ms timeout.
    pub async fn eval_rate_limit(
        &self,
        lua_script: &str,
        key: &str,
        ttl_secs: u64,
    ) -> Result<u64, String> {
        let Some(mut mgr) = self.get_or_connect_manager().await else {
            return Err("Redis client unavailable".to_string());
        };

        let res: Result<Result<i64, redis::RedisError>, _> = tokio::time::timeout(
            REDIS_OP_TIMEOUT,
            redis::Script::new(lua_script)
                .key(key)
                .arg(ttl_secs)
                .invoke_async(&mut mgr),
        )
        .await;

        match res {
            Ok(Ok(count)) => Ok(u64::try_from(count).unwrap_or(0)),
            Ok(Err(err)) => {
                metrics::record_redis_error();
                self.reset_manager().await;
                Err(format!("Redis rate-limit error: {err}"))
            }
            Err(_) => {
                metrics::record_redis_error();
                self.reset_manager().await;
                Err("Redis rate-limit timed out".to_string())
            }
        }
    }

    /// Continuously subscribe to `hookrelay:wake` and notify `wake_notify` on messages.
    ///
    /// Reconnects automatically with backoff if Redis goes down, exiting when `shutdown` is true.
    pub async fn run_wake_subscriber(
        &self,
        wake_notify: Arc<Notify>,
        mut shutdown: watch::Receiver<bool>,
    ) {
        let Some(client) = self.client.clone() else {
            return;
        };

        loop {
            if *shutdown.borrow() {
                return;
            }

            let pubsub_res = tokio::select! {
                res = tokio::time::timeout(Duration::from_secs(2), client.get_async_pubsub()) => res,
                _ = shutdown.changed() => return,
            };

            let mut pubsub = match pubsub_res {
                Ok(Ok(ps)) => ps,
                Ok(Err(err)) => {
                    tracing::warn!(error = %err, "Redis pubsub connect failed; retrying");
                    metrics::record_redis_error();
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(1)) => continue,
                        _ = shutdown.changed() => return,
                    }
                }
                Err(_) => {
                    tracing::warn!("Redis pubsub connect timed out; retrying");
                    metrics::record_redis_error();
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(1)) => continue,
                        _ = shutdown.changed() => return,
                    }
                }
            };

            if let Err(err) = pubsub.subscribe(WAKE_CHANNEL).await {
                tracing::warn!(error = %err, channel = WAKE_CHANNEL, "Redis SUBSCRIBE failed; retrying");
                metrics::record_redis_error();
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(1)) => continue,
                    _ = shutdown.changed() => return,
                }
            }

            tracing::debug!(channel = WAKE_CHANNEL, "subscribed to Redis wake channel");
            let mut stream = pubsub.on_message();

            loop {
                tokio::select! {
                    biased;
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            return;
                        }
                    }
                    msg = stream.next() => {
                        match msg {
                            Some(_) => wake_notify.notify_one(),
                            None => {
                                tracing::warn!(channel = WAKE_CHANNEL, "Redis pubsub stream ended; reconnecting");
                                break;
                            }
                        }
                    }
                }
            }

            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                _ = shutdown.changed() => return,
            }
        }
    }
}
