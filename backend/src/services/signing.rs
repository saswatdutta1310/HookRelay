use std::fmt;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hmac::{Hmac, KeyInit as _, Mac as _};
use sha2::Sha256;
use subtle::ConstantTimeEq as _;

type HmacSha256 = Hmac<Sha256>;

pub const WHSEC_PREFIX: &str = "whsec_";
pub const DEFAULT_SIGNATURE_TOLERANCE_SECS: i64 = 300;

/// Errors returned when signing or verifying Standard Webhooks signatures.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SigningError {
    InvalidSecretEncoding,
    EmptySecrets,
    MalformedHeader,
    InvalidTimestamp,
    TimestampOutsideTolerance { delta_secs: i64 },
    SignatureMismatch,
}

impl fmt::Display for SigningError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidSecretEncoding => {
                f.write_str("Secret must start with 'whsec_' followed by valid standard base64")
            }
            Self::EmptySecrets => f.write_str("At least one signing secret is required"),
            Self::MalformedHeader => f.write_str(
                "webhook-signature header must contain at least one 'v1,<base64>' signature",
            ),
            Self::InvalidTimestamp => {
                f.write_str("webhook-timestamp header must be a valid unix timestamp in seconds")
            }
            Self::TimestampOutsideTolerance { delta_secs } => write!(
                f,
                "webhook-timestamp outside tolerance window (delta {delta_secs}s)"
            ),
            Self::SignatureMismatch => {
                f.write_str("No v1 signature matched the payload and secret")
            }
        }
    }
}

impl std::error::Error for SigningError {}

/// Decode a `whsec_<base64>` secret into its raw HMAC key bytes.
pub fn decode_webhook_secret(secret: &str) -> Result<Vec<u8>, SigningError> {
    let encoded = secret
        .strip_prefix(WHSEC_PREFIX)
        .ok_or(SigningError::InvalidSecretEncoding)?;
    if encoded.is_empty() {
        return Err(SigningError::InvalidSecretEncoding);
    }
    let bytes = STANDARD
        .decode(encoded.as_bytes())
        .map_err(|_| SigningError::InvalidSecretEncoding)?;
    if bytes.is_empty() {
        return Err(SigningError::InvalidSecretEncoding);
    }
    Ok(bytes)
}

/// Compute a single `v1,<base64>` Standard Webhooks signature over
/// `"{webhook_id}.{webhook_timestamp}.{raw_body}"`.
pub fn sign_single_v1(
    secret: &str,
    webhook_id: &str,
    webhook_timestamp: i64,
    raw_body: &[u8],
) -> Result<String, SigningError> {
    let key = decode_webhook_secret(secret)?;
    let mac_bytes = compute_hmac_sha256(&key, webhook_id, webhook_timestamp, raw_body);
    Ok(format!("v1,{}", STANDARD.encode(mac_bytes)))
}

/// Produce the space-separated `webhook-signature` header value for all active secrets.
pub fn sign_webhook_header(
    secrets: &[String],
    webhook_id: &str,
    webhook_timestamp: i64,
    raw_body: &[u8],
) -> Result<String, SigningError> {
    if secrets.is_empty() {
        return Err(SigningError::EmptySecrets);
    }
    let mut parts = Vec::with_capacity(secrets.len());
    for secret in secrets {
        parts.push(sign_single_v1(
            secret,
            webhook_id,
            webhook_timestamp,
            raw_body,
        )?);
    }
    Ok(parts.join(" "))
}

/// Verify a Standard Webhooks signature header using constant-time comparison and
/// a `tolerance_secs` replay window (default 300s).
pub fn verify_webhook_signature(
    secret: &str,
    webhook_id: &str,
    webhook_timestamp: &str,
    raw_body: &[u8],
    signature_header: &str,
    now_unix: i64,
    tolerance_secs: i64,
) -> Result<(), SigningError> {
    let key = decode_webhook_secret(secret)?;

    let ts: i64 = webhook_timestamp
        .trim()
        .parse()
        .map_err(|_| SigningError::InvalidTimestamp)?;
    let delta = now_unix.saturating_sub(ts);
    if delta.abs() > tolerance_secs {
        return Err(SigningError::TimestampOutsideTolerance { delta_secs: delta });
    }

    let trimmed_header = signature_header.trim();
    if trimmed_header.is_empty() {
        return Err(SigningError::MalformedHeader);
    }

    let expected = compute_hmac_sha256(&key, webhook_id, ts, raw_body);
    let mut parsed_any_token = false;
    let mut matched = false;

    for token in trimmed_header.split_whitespace() {
        let Some((version, b64_sig)) = token.split_once(',') else {
            return Err(SigningError::MalformedHeader);
        };
        if version.is_empty() || b64_sig.is_empty() {
            return Err(SigningError::MalformedHeader);
        }
        if version != "v1" {
            // Standard Webhooks ignores unknown future versions while requiring valid format.
            parsed_any_token = true;
            continue;
        }
        let Ok(candidate) = STANDARD.decode(b64_sig.as_bytes()) else {
            return Err(SigningError::MalformedHeader);
        };
        parsed_any_token = true;
        if candidate.len() == expected.len() && bool::from(candidate.as_slice().ct_eq(&expected)) {
            matched = true;
        }
    }

    if !parsed_any_token {
        return Err(SigningError::MalformedHeader);
    }
    if matched {
        Ok(())
    } else {
        Err(SigningError::SignatureMismatch)
    }
}

fn compute_hmac_sha256(
    key: &[u8],
    webhook_id: &str,
    webhook_timestamp: i64,
    raw_body: &[u8],
) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(webhook_id.as_bytes());
    mac.update(b".");
    mac.update(webhook_timestamp.to_string().as_bytes());
    mac.update(b".");
    mac.update(raw_body);
    mac.finalize().into_bytes().into()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Official Standard Webhooks spec test vector.
    const SPEC_SECRET: &str = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    const SPEC_MSG_ID: &str = "msg_p5jXN8AQM9LWM0D4loKWxJek";
    const SPEC_TIMESTAMP: i64 = 1_614_265_330;
    const SPEC_BODY: &[u8] = br#"{"test": 2432232314}"#;
    const SPEC_EXPECTED_SIG: &str = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

    #[test]
    fn matches_standard_webhooks_spec_test_vector() {
        let sig = sign_single_v1(SPEC_SECRET, SPEC_MSG_ID, SPEC_TIMESTAMP, SPEC_BODY)
            .expect("sign spec vector");
        assert_eq!(sig, SPEC_EXPECTED_SIG);

        verify_webhook_signature(
            SPEC_SECRET,
            SPEC_MSG_ID,
            &SPEC_TIMESTAMP.to_string(),
            SPEC_BODY,
            &sig,
            SPEC_TIMESTAMP + 10,
            DEFAULT_SIGNATURE_TOLERANCE_SECS,
        )
        .expect("verify spec vector");
    }

    #[test]
    fn supports_multiple_space_separated_signatures_during_rotation() {
        let old_secret = SPEC_SECRET;
        let new_secret = "whsec_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
        let header = sign_webhook_header(
            &[new_secret.to_string(), old_secret.to_string()],
            SPEC_MSG_ID,
            SPEC_TIMESTAMP,
            SPEC_BODY,
        )
        .expect("sign with multiple secrets");

        assert!(header.contains(' '));
        verify_webhook_signature(
            old_secret,
            SPEC_MSG_ID,
            &SPEC_TIMESTAMP.to_string(),
            SPEC_BODY,
            &header,
            SPEC_TIMESTAMP,
            DEFAULT_SIGNATURE_TOLERANCE_SECS,
        )
        .expect("old secret verifies");
        verify_webhook_signature(
            new_secret,
            SPEC_MSG_ID,
            &SPEC_TIMESTAMP.to_string(),
            SPEC_BODY,
            &header,
            SPEC_TIMESTAMP,
            DEFAULT_SIGNATURE_TOLERANCE_SECS,
        )
        .expect("new secret verifies");
    }

    #[test]
    fn rejects_expired_timestamp_altered_body_wrong_secret_and_bad_headers() {
        let sig = sign_single_v1(SPEC_SECRET, SPEC_MSG_ID, SPEC_TIMESTAMP, SPEC_BODY).unwrap();

        assert_eq!(
            verify_webhook_signature(
                SPEC_SECRET,
                SPEC_MSG_ID,
                &SPEC_TIMESTAMP.to_string(),
                SPEC_BODY,
                &sig,
                SPEC_TIMESTAMP + 301,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            ),
            Err(SigningError::TimestampOutsideTolerance { delta_secs: 301 })
        );

        assert_eq!(
            verify_webhook_signature(
                SPEC_SECRET,
                SPEC_MSG_ID,
                &SPEC_TIMESTAMP.to_string(),
                SPEC_BODY,
                &sig,
                SPEC_TIMESTAMP - 301,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            ),
            Err(SigningError::TimestampOutsideTolerance { delta_secs: -301 })
        );

        // Whitespace change in body invalidates signature.
        assert_eq!(
            verify_webhook_signature(
                SPEC_SECRET,
                SPEC_MSG_ID,
                &SPEC_TIMESTAMP.to_string(),
                br#"{"test":2432232314}"#,
                &sig,
                SPEC_TIMESTAMP,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            ),
            Err(SigningError::SignatureMismatch)
        );

        assert_eq!(
            verify_webhook_signature(
                "whsec_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
                SPEC_MSG_ID,
                &SPEC_TIMESTAMP.to_string(),
                SPEC_BODY,
                &sig,
                SPEC_TIMESTAMP,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            ),
            Err(SigningError::SignatureMismatch)
        );

        assert_eq!(
            verify_webhook_signature(
                "not_prefixed",
                SPEC_MSG_ID,
                &SPEC_TIMESTAMP.to_string(),
                SPEC_BODY,
                &sig,
                SPEC_TIMESTAMP,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            ),
            Err(SigningError::InvalidSecretEncoding)
        );

        assert_eq!(
            verify_webhook_signature(
                SPEC_SECRET,
                SPEC_MSG_ID,
                &SPEC_TIMESTAMP.to_string(),
                SPEC_BODY,
                "invalid-no-comma",
                SPEC_TIMESTAMP,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            ),
            Err(SigningError::MalformedHeader)
        );
    }
}
