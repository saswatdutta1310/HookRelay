use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use rand::{Rng as _, RngExt as _};
use sha2::{Digest as _, Sha256};
use sqlx::{FromRow, PgPool};
use subtle::ConstantTimeEq as _;
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::error::{AppError, ErrorDetail};
use crate::models::{
    ApiKeyResponse, ApiKeySummary, CreateApiKeyRequest, CreateApiKeyResponse, Cursor, ListQuery,
    MeResponse, PageResponse, TenantSummary, build_page, parse_page_limit,
};

pub const API_KEY_SCHEME_PREFIX: &str = "hrk_";
pub const API_KEY_PREFIX_LEN: usize = 8;
pub const MAX_TENANT_NAME_LEN: usize = 100;
pub const MAX_KEY_NAME_LEN: usize = 100;
const LAST_USED_UPDATE_INTERVAL: Duration = Duration::from_secs(60);
const PREFIX_CHARSET: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const DUMMY_KEY_HASH: [u8; 32] = [0xA5u8; 32];

/// Authenticated caller identity attached to `/v1/*` requests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthContext {
    pub tenant_id: Uuid,
    pub tenant_name: String,
    pub api_key_id: Uuid,
    pub api_key_name: String,
    pub api_key_prefix: String,
}

impl AuthContext {
    pub fn to_me_response(&self) -> MeResponse {
        MeResponse {
            tenant: TenantSummary {
                id: self.tenant_id,
                name: self.tenant_name.clone(),
            },
            api_key: ApiKeySummary {
                id: self.api_key_id,
                name: self.api_key_name.clone(),
                prefix: self.api_key_prefix.clone(),
            },
        }
    }
}

/// Output of `admin create-tenant` / `admin create-key`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvisionedKey {
    pub tenant_id: Uuid,
    pub tenant_name: String,
    pub api_key_id: Uuid,
    pub api_key_name: String,
    pub prefix: String,
    pub key: String,
    pub created_at: DateTime<Utc>,
}

/// In-memory per-key throttle ensuring `last_used_at` writes occur at most once per minute.
#[derive(Debug, Clone, Default)]
pub struct LastUsedThrottle {
    seen: Arc<RwLock<HashMap<Uuid, Instant>>>,
}

impl LastUsedThrottle {
    pub fn new() -> Self {
        Self::default()
    }

    async fn should_update(&self, key_id: Uuid, now: Instant) -> bool {
        {
            let guard = self.seen.read().await;
            if let Some(last) = guard.get(&key_id)
                && now.duration_since(*last) < LAST_USED_UPDATE_INTERVAL
            {
                return false;
            }
        }
        let mut guard = self.seen.write().await;
        if let Some(last) = guard.get(&key_id)
            && now.duration_since(*last) < LAST_USED_UPDATE_INTERVAL
        {
            return false;
        }
        guard.insert(key_id, now);
        true
    }
}

#[derive(Debug, FromRow)]
struct LookupApiKeyRow {
    id: Uuid,
    tenant_id: Uuid,
    tenant_name: String,
    name: String,
    prefix: String,
    key_hash: Vec<u8>,
    revoked_at: Option<DateTime<Utc>>,
}

/// Validate tenant or key display name (1..=100 chars, trimmed non-empty, no control chars).
pub fn validate_label(raw: Option<&str>, field: &str, max_len: usize) -> Result<String, AppError> {
    let value = raw.map(str::trim).unwrap_or("");
    if value.is_empty() {
        return Err(AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: field.to_string(),
                message: format!("{field} is required"),
            }],
        ));
    }
    if value.chars().count() > max_len {
        return Err(AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: field.to_string(),
                message: format!("{field} must be at most {max_len} characters"),
            }],
        ));
    }
    if value.chars().any(char::is_control) {
        return Err(AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: field.to_string(),
                message: format!("{field} must not contain control characters"),
            }],
        ));
    }
    Ok(value.to_string())
}

/// Generate a fresh API key formatted as `"hrk_" + 8-char prefix + "_" + base64url(32 random bytes)`.
pub fn generate_api_key() -> (String, String, [u8; 32]) {
    let mut rng = rand::rng();
    let mut prefix = String::with_capacity(API_KEY_PREFIX_LEN);
    for _ in 0..API_KEY_PREFIX_LEN {
        let idx = rng.random_range(0..PREFIX_CHARSET.len());
        prefix.push(char::from(PREFIX_CHARSET[idx]));
    }
    let mut secret_bytes = [0u8; 32];
    rng.fill_bytes(&mut secret_bytes);
    let encoded_secret = URL_SAFE_NO_PAD.encode(secret_bytes);
    let full_key = format!("{API_KEY_SCHEME_PREFIX}{prefix}_{encoded_secret}");
    let key_hash = hash_api_key(&full_key);
    (prefix, full_key, key_hash)
}

/// Compute SHA-256 over the full API key string.
pub fn hash_api_key(full_key: &str) -> [u8; 32] {
    let digest = Sha256::digest(full_key.as_bytes());
    digest.into()
}

/// Parse `"hrk_<8-char-prefix>_<base64url-32B>"` and return its prefix if structurally valid.
pub fn parse_api_key_prefix(raw_key: &str) -> Option<&str> {
    let rest = raw_key.strip_prefix(API_KEY_SCHEME_PREFIX)?;
    let (prefix, secret) = rest.split_once('_')?;
    if prefix.len() != API_KEY_PREFIX_LEN || !prefix.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let decoded = URL_SAFE_NO_PAD.decode(secret.as_bytes()).ok()?;
    if decoded.len() != 32 {
        return None;
    }
    Some(prefix)
}

/// Extract bearer token from an HTTP `Authorization` header value.
pub fn extract_bearer_token(auth_header: Option<&str>) -> Option<&str> {
    let raw = auth_header?.trim();
    let (scheme, token) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("Bearer") {
        return None;
    }
    let token = token.trim();
    if token.is_empty() || token.contains(char::is_whitespace) {
        return None;
    }
    Some(token)
}

/// Constant-time hash comparison helper.
pub fn verify_key_hash_ct(computed: &[u8; 32], stored: &[u8]) -> bool {
    if stored.len() != computed.len() {
        let _ = computed.as_slice().ct_eq(&DUMMY_KEY_HASH);
        return false;
    }
    bool::from(computed.as_slice().ct_eq(stored))
}

/// Authenticate a request's `Authorization: Bearer <key>` header.
///
/// Runs a dummy constant-time hash comparison even when the header is missing, malformed,
/// or references an unknown prefix, and never logs keys, hashes, or header values.
pub async fn authenticate_bearer(
    pool: &PgPool,
    throttle: &LastUsedThrottle,
    auth_header: Option<&str>,
) -> Result<AuthContext, AppError> {
    let Some(token) = extract_bearer_token(auth_header) else {
        let _ = DUMMY_KEY_HASH.as_slice().ct_eq(&DUMMY_KEY_HASH);
        tracing::debug!(reason = "missing_or_malformed_header", "API key rejected");
        return Err(AppError::unauthorized());
    };

    let computed_hash = hash_api_key(token);
    let Some(prefix) = parse_api_key_prefix(token) else {
        let _ = computed_hash.as_slice().ct_eq(&DUMMY_KEY_HASH);
        tracing::debug!(reason = "invalid_key_format", "API key rejected");
        return Err(AppError::unauthorized());
    };

    let row = sqlx::query_as::<_, LookupApiKeyRow>(
        "SELECT ak.id, ak.tenant_id, t.name AS tenant_name, ak.name, ak.prefix, ak.key_hash, ak.revoked_at \
         FROM api_keys ak \
         INNER JOIN tenants t ON t.id = ak.tenant_id \
         WHERE ak.prefix = $1",
    )
    .bind(prefix)
    .fetch_optional(pool)
    .await?;

    let Some(row) = row else {
        let _ = computed_hash.as_slice().ct_eq(&DUMMY_KEY_HASH);
        tracing::debug!(reason = "unknown_prefix", "API key rejected");
        return Err(AppError::unauthorized());
    };

    let hash_matches = verify_key_hash_ct(&computed_hash, &row.key_hash);
    if !hash_matches {
        tracing::debug!(
            api_key_id = %row.id,
            reason = "hash_mismatch",
            "API key rejected"
        );
        return Err(AppError::unauthorized());
    }

    if row.revoked_at.is_some() {
        tracing::debug!(
            api_key_id = %row.id,
            reason = "revoked",
            "API key rejected"
        );
        return Err(AppError::unauthorized());
    }

    if throttle.should_update(row.id, Instant::now()).await {
        let _ = sqlx::query(
            "UPDATE api_keys \
             SET last_used_at = now() \
             WHERE id = $1 \
               AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')",
        )
        .bind(row.id)
        .execute(pool)
        .await;
    }

    Ok(AuthContext {
        tenant_id: row.tenant_id,
        tenant_name: row.tenant_name,
        api_key_id: row.id,
        api_key_name: row.name,
        api_key_prefix: row.prefix,
    })
}

/// Create a tenant and its initial API key in one transaction (used by `admin create-tenant`).
pub async fn create_tenant_with_key(
    pool: &PgPool,
    tenant_name: &str,
    key_name: &str,
) -> Result<ProvisionedKey, AppError> {
    let clean_tenant = validate_label(Some(tenant_name), "name", MAX_TENANT_NAME_LEN)?;
    let clean_key_name = validate_label(Some(key_name), "key_name", MAX_KEY_NAME_LEN)?;

    let tenant_id = Uuid::new_v4();
    let key_id = Uuid::new_v4();
    let (prefix, full_key, key_hash) = generate_api_key();

    let mut tx = pool.begin().await?;
    let inserted_tenant = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO tenants (id, name) \
         VALUES ($1, $2) \
         ON CONFLICT (name) DO NOTHING \
         RETURNING id",
    )
    .bind(tenant_id)
    .bind(&clean_tenant)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(tenant_id) = inserted_tenant else {
        return Err(AppError::conflict(
            "tenant_exists",
            format!("Tenant '{clean_tenant}' already exists"),
        ));
    };

    let created_at = sqlx::query_scalar::<_, DateTime<Utc>>(
        "INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash) \
         VALUES ($1, $2, $3, $4, $5) \
         RETURNING created_at",
    )
    .bind(key_id)
    .bind(tenant_id)
    .bind(&clean_key_name)
    .bind(&prefix)
    .bind(key_hash.as_slice())
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;

    tracing::info!(
        tenant_id = %tenant_id,
        api_key_id = %key_id,
        prefix = %prefix,
        "created tenant and initial API key"
    );

    Ok(ProvisionedKey {
        tenant_id,
        tenant_name: clean_tenant,
        api_key_id: key_id,
        api_key_name: clean_key_name,
        prefix,
        key: full_key,
        created_at,
    })
}

/// Create an additional API key for an existing tenant by name (used by `admin create-key`).
pub async fn create_key_for_tenant_name(
    pool: &PgPool,
    tenant_name: &str,
    key_name: &str,
) -> Result<ProvisionedKey, AppError> {
    let clean_tenant = validate_label(Some(tenant_name), "tenant", MAX_TENANT_NAME_LEN)?;
    let clean_key_name = validate_label(Some(key_name), "name", MAX_KEY_NAME_LEN)?;

    let tenant_id = sqlx::query_scalar::<_, Uuid>("SELECT id FROM tenants WHERE name = $1")
        .bind(&clean_tenant)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| AppError::not_found(format!("Tenant '{clean_tenant}' not found")))?;

    let created = create_api_key(
        pool,
        tenant_id,
        CreateApiKeyRequest {
            name: Some(clean_key_name.clone()),
        },
    )
    .await?;

    Ok(ProvisionedKey {
        tenant_id,
        tenant_name: clean_tenant,
        api_key_id: created.id,
        api_key_name: created.name,
        prefix: created.prefix,
        key: created.key,
        created_at: created.created_at,
    })
}

/// Revoke an API key by its 8-character prefix (used by `admin revoke-key`).
pub async fn revoke_key_by_prefix(pool: &PgPool, prefix: &str) -> Result<Uuid, AppError> {
    let clean_prefix = prefix.trim();
    if clean_prefix.is_empty() {
        return Err(AppError::validation(
            "Validation failed",
            vec![ErrorDetail {
                field: "prefix".to_string(),
                message: "prefix is required".to_string(),
            }],
        ));
    }

    let mut tx = pool.begin().await?;
    let row = sqlx::query_as::<_, (Uuid, Uuid, Option<DateTime<Utc>>)>(
        "SELECT id, tenant_id, revoked_at FROM api_keys WHERE prefix = $1 FOR UPDATE",
    )
    .bind(clean_prefix)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::not_found("API key not found"))?;

    let (key_id, tenant_id, revoked_at) = row;
    if revoked_at.is_none() {
        let active_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM api_keys WHERE tenant_id = $1 AND revoked_at IS NULL",
        )
        .bind(tenant_id)
        .fetch_one(&mut *tx)
        .await?;
        if active_count <= 1 {
            return Err(AppError::conflict(
                "last_key",
                "Cannot revoke the tenant's last active API key",
            ));
        }

        sqlx::query("UPDATE api_keys SET revoked_at = now() WHERE id = $1")
            .bind(key_id)
            .execute(&mut *tx)
            .await?;
    }

    tx.commit().await?;
    tracing::info!(api_key_id = %key_id, prefix = %clean_prefix, "revoked API key via admin CLI");
    Ok(key_id)
}

/// Create a new API key for the authenticated tenant (`POST /v1/api-keys`).
pub async fn create_api_key(
    pool: &PgPool,
    tenant_id: Uuid,
    req: CreateApiKeyRequest,
) -> Result<CreateApiKeyResponse, AppError> {
    let name = validate_label(req.name.as_deref(), "name", MAX_KEY_NAME_LEN)?;
    let key_id = Uuid::new_v4();
    let (prefix, full_key, key_hash) = generate_api_key();

    let created_at = sqlx::query_scalar::<_, DateTime<Utc>>(
        "INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash) \
         VALUES ($1, $2, $3, $4, $5) \
         RETURNING created_at",
    )
    .bind(key_id)
    .bind(tenant_id)
    .bind(&name)
    .bind(&prefix)
    .bind(key_hash.as_slice())
    .fetch_one(pool)
    .await?;

    tracing::info!(
        tenant_id = %tenant_id,
        api_key_id = %key_id,
        prefix = %prefix,
        "created API key"
    );

    Ok(CreateApiKeyResponse {
        id: key_id,
        name,
        prefix,
        created_at,
        key: full_key,
    })
}

/// List API keys belonging to the authenticated tenant (`GET /v1/api-keys`).
pub async fn list_api_keys(
    pool: &PgPool,
    tenant_id: Uuid,
    query: ListQuery,
) -> Result<PageResponse<ApiKeyResponse>, AppError> {
    let limit = parse_page_limit(query.limit)?;
    let cursor = query.cursor.as_deref().map(Cursor::decode).transpose()?;
    let fetch_limit = limit + 1;

    let rows = match cursor {
        None => {
            sqlx::query_as::<_, ApiKeyResponse>(
                "SELECT id, name, prefix, created_at, last_used_at, revoked_at \
                 FROM api_keys \
                 WHERE tenant_id = $1 \
                 ORDER BY created_at DESC, id DESC \
                 LIMIT $2",
            )
            .bind(tenant_id)
            .bind(fetch_limit)
            .fetch_all(pool)
            .await?
        }
        Some(c) => {
            sqlx::query_as::<_, ApiKeyResponse>(
                "SELECT id, name, prefix, created_at, last_used_at, revoked_at \
                 FROM api_keys \
                 WHERE tenant_id = $1 \
                   AND (created_at, id) < ($2, $3) \
                 ORDER BY created_at DESC, id DESC \
                 LIMIT $4",
            )
            .bind(tenant_id)
            .bind(c.created_at)
            .bind(c.id)
            .bind(fetch_limit)
            .fetch_all(pool)
            .await?
        }
    };

    Ok(build_page(rows, limit, |last| Cursor {
        created_at: last.created_at,
        id: last.id,
    }))
}

/// Revoke an API key belonging to `tenant_id` (`DELETE /v1/api-keys/{id}`).
///
/// Returns `404 not_found` for unknown or other-tenant keys, and `409 last_key` if the
/// target key is the tenant's last active (non-revoked) key.
pub async fn revoke_api_key(pool: &PgPool, tenant_id: Uuid, key_id: Uuid) -> Result<(), AppError> {
    let mut tx = pool.begin().await?;

    // Lock the tenant row so concurrent revocations cannot leave 0 active keys.
    let tenant_exists: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM tenants WHERE id = $1 FOR UPDATE")
            .bind(tenant_id)
            .fetch_optional(&mut *tx)
            .await?;
    if tenant_exists.is_none() {
        return Err(AppError::not_found("API key not found"));
    }

    let row = sqlx::query_as::<_, (Uuid, Option<DateTime<Utc>>)>(
        "SELECT id, revoked_at FROM api_keys WHERE id = $1 AND tenant_id = $2",
    )
    .bind(key_id)
    .bind(tenant_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::not_found("API key not found"))?;

    if row.1.is_some() {
        // Already revoked; idempotent 204.
        tx.commit().await?;
        return Ok(());
    }

    let active_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM api_keys WHERE tenant_id = $1 AND revoked_at IS NULL",
    )
    .bind(tenant_id)
    .fetch_one(&mut *tx)
    .await?;
    if active_count <= 1 {
        return Err(AppError::conflict(
            "last_key",
            "Cannot revoke the tenant's last active API key",
        ));
    }

    sqlx::query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND tenant_id = $2")
        .bind(key_id)
        .bind(tenant_id)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;
    tracing::info!(tenant_id = %tenant_id, api_key_id = %key_id, "revoked API key");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_api_key_has_hrk_format_and_sha256_hash() {
        let (prefix, full_key, hash) = generate_api_key();
        assert_eq!(prefix.len(), 8);
        assert!(full_key.starts_with("hrk_"));
        assert_eq!(parse_api_key_prefix(&full_key), Some(prefix.as_str()));
        assert_eq!(hash, hash_api_key(&full_key));
        assert!(verify_key_hash_ct(&hash, &hash));

        let mut wrong = hash;
        wrong[0] ^= 0xff;
        assert!(!verify_key_hash_ct(&wrong, &hash));
        assert!(!verify_key_hash_ct(&hash, &[1, 2, 3]));
    }

    #[test]
    fn extract_bearer_token_handles_valid_and_invalid_headers() {
        assert_eq!(extract_bearer_token(None), None);
        assert_eq!(extract_bearer_token(Some("")), None);
        assert_eq!(extract_bearer_token(Some("Basic abc")), None);
        assert_eq!(extract_bearer_token(Some("Bearer ")), None);
        assert_eq!(extract_bearer_token(Some("Bearer a b")), None);
        assert_eq!(
            extract_bearer_token(Some("Bearer hrk_12345678_abc")),
            Some("hrk_12345678_abc")
        );
        assert_eq!(
            extract_bearer_token(Some("bearer   hrk_12345678_abc")),
            Some("hrk_12345678_abc")
        );
    }
}
