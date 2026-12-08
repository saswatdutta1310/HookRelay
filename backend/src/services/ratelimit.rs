use chrono::Utc;
use uuid::Uuid;

use crate::services::metrics;
use crate::services::redis::RedisBus;

const RATE_LIMIT_LUA: &str = r#"
local c = redis.call('INCR', KEYS[1])
if c == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return c
"#;

/// Decision returned by the per-API-key fixed-window rate limiter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitDecision {
    pub allowed: bool,
    pub limit: u64,
    pub remaining: u64,
    pub retry_after_secs: u64,
}

/// Check and increment the 1-second fixed-window counter for `api_key_id`.
///
/// Fails open when Redis is unreachable or errors, logging a warning and incrementing
/// `hookrelay_redis_errors_total`.
pub async fn check_rate_limit(
    redis: &RedisBus,
    api_key_id: Uuid,
    limit_per_sec: u64,
) -> RateLimitDecision {
    let limit = limit_per_sec.max(1);
    let now_sec = Utc::now().timestamp();
    let key = format!("hr:rl:{api_key_id}:{now_sec}");

    match redis.eval_rate_limit(RATE_LIMIT_LUA, &key, 2).await {
        Ok(count) => {
            if count > limit {
                metrics::record_rate_limited();
                RateLimitDecision {
                    allowed: false,
                    limit,
                    remaining: 0,
                    retry_after_secs: 1,
                }
            } else {
                RateLimitDecision {
                    allowed: true,
                    limit,
                    remaining: limit - count,
                    retry_after_secs: 0,
                }
            }
        }
        Err(reason) => {
            tracing::warn!(
                api_key_id = %api_key_id,
                reason = %reason,
                "Redis rate limiter unavailable; failing open"
            );
            RateLimitDecision {
                allowed: true,
                limit,
                remaining: limit,
                retry_after_secs: 0,
            }
        }
    }
}
