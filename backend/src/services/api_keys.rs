use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::{Rng as _, RngExt as _};
use sha2::{Digest as _, Sha256};
use subtle::ConstantTimeEq as _;

pub const API_KEY_SCHEME_PREFIX: &str = "hrk_";
pub const API_KEY_PREFIX_LEN: usize = 8;
pub const API_KEY_SECRET_BYTES: usize = 32;
const PREFIX_CHARSET: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const DUMMY_KEY_HASH: [u8; 32] = [0xA5u8; 32];

/// Generate a fresh API key formatted as `"hrk_" + 8-char prefix + "_" + base64url(32 random bytes)`.
pub fn generate_api_key() -> (String, String, [u8; 32]) {
    let mut rng = rand::rng();
    let mut prefix = String::with_capacity(API_KEY_PREFIX_LEN);
    for _ in 0..API_KEY_PREFIX_LEN {
        let idx = rng.random_range(0..PREFIX_CHARSET.len());
        prefix.push(char::from(PREFIX_CHARSET[idx]));
    }
    let mut secret_bytes = [0u8; API_KEY_SECRET_BYTES];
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
    if decoded.len() != API_KEY_SECRET_BYTES {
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

/// Perform a constant-time dummy hash comparison so unknown/malformed keys do not skip MAC work.
pub fn dummy_verify_key_hash(computed: Option<&[u8; 32]>) {
    let candidate = computed.unwrap_or(&DUMMY_KEY_HASH);
    let _ = candidate.as_slice().ct_eq(&DUMMY_KEY_HASH);
}

/// Constant-time hash comparison helper with dummy compare on unexpected stored lengths.
pub fn verify_key_hash_ct(computed: &[u8; 32], stored: &[u8]) -> bool {
    if stored.len() != computed.len() {
        dummy_verify_key_hash(Some(computed));
        return false;
    }
    bool::from(computed.as_slice().ct_eq(stored))
}

/// Verify a candidate API key against an optional stored SHA-256 digest in constant time.
///
/// Runs a dummy constant-time comparison when the key is malformed or `stored_hash` is `None`
/// (unknown prefix).
pub fn verify_api_key_candidate(raw_key: &str, stored_hash: Option<&[u8]>) -> bool {
    let computed = hash_api_key(raw_key);
    if parse_api_key_prefix(raw_key).is_none() {
        dummy_verify_key_hash(Some(&computed));
        return false;
    }
    match stored_hash {
        Some(stored) => verify_key_hash_ct(&computed, stored),
        None => {
            dummy_verify_key_hash(Some(&computed));
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_api_key_has_hrk_format_and_sha256_hash() {
        let (prefix, full_key, hash) = generate_api_key();
        assert_eq!(prefix.len(), API_KEY_PREFIX_LEN);
        assert!(prefix.bytes().all(|b| b.is_ascii_alphanumeric()));
        assert!(full_key.starts_with(&format!("{API_KEY_SCHEME_PREFIX}{prefix}_")));

        let encoded_secret = full_key
            .strip_prefix(&format!("{API_KEY_SCHEME_PREFIX}{prefix}_"))
            .expect("prefix and delimiter");
        assert!(!encoded_secret.contains('='));
        assert_eq!(encoded_secret.len(), 43);
        assert_eq!(
            URL_SAFE_NO_PAD
                .decode(encoded_secret.as_bytes())
                .unwrap()
                .len(),
            API_KEY_SECRET_BYTES
        );

        assert_eq!(parse_api_key_prefix(&full_key), Some(prefix.as_str()));
        assert_eq!(hash, hash_api_key(&full_key));
        assert!(verify_key_hash_ct(&hash, &hash));

        let mut wrong = hash;
        wrong[0] ^= 0xff;
        assert!(!verify_key_hash_ct(&wrong, &hash));
        assert!(!verify_key_hash_ct(&hash, &[1, 2, 3]));
    }

    #[test]
    fn generated_api_keys_have_distinct_prefixes_and_hashes() {
        let (prefix_a, key_a, hash_a) = generate_api_key();
        let (prefix_b, key_b, hash_b) = generate_api_key();
        assert_ne!(key_a, key_b);
        assert_ne!(hash_a, hash_b);
        assert_ne!(prefix_a, prefix_b);
    }

    #[test]
    fn parse_api_key_prefix_rejects_malformed_keys() {
        let valid_secret = URL_SAFE_NO_PAD.encode([7u8; 32]);
        assert_eq!(
            parse_api_key_prefix(&format!("hrk_Ab12Cd34_{valid_secret}")),
            Some("Ab12Cd34")
        );

        assert_eq!(parse_api_key_prefix(""), None);
        assert_eq!(
            parse_api_key_prefix(&format!("whsec_Ab12Cd34_{valid_secret}")),
            None
        );
        assert_eq!(
            parse_api_key_prefix(&format!("hrk_short_{valid_secret}")),
            None
        );
        assert_eq!(
            parse_api_key_prefix(&format!("hrk_toolong12_{valid_secret}")),
            None
        );
        assert_eq!(
            parse_api_key_prefix(&format!("hrk_ab-12_34_{valid_secret}")),
            None
        );
        assert_eq!(parse_api_key_prefix("hrk_Ab12Cd34_not-32-bytes"), None);
        assert_eq!(
            parse_api_key_prefix(&format!("hrk_Ab12Cd34_{valid_secret}=")),
            None
        );
    }

    #[test]
    fn hash_api_key_matches_known_sha256_vector() {
        // sha256sum of "hrk_00000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA":
        // 70e65326aa14837eece154b89ff8427e7bdd6d2e5121306b66d94eb7936d6358
        let digest = hash_api_key("hrk_00000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
        let expected = [
            0x70, 0xe6, 0x53, 0x26, 0xaa, 0x14, 0x83, 0x7e, 0xec, 0xe1, 0x54, 0xb8, 0x9f, 0xf8,
            0x42, 0x7e, 0x7b, 0xdd, 0x6d, 0x2e, 0x51, 0x21, 0x30, 0x6b, 0x66, 0xd9, 0x4e, 0xb7,
            0x93, 0x6d, 0x63, 0x58,
        ];
        assert_eq!(digest, expected);
    }

    #[test]
    fn verify_api_key_candidate_handles_valid_wrong_unknown_and_malformed() {
        let (_prefix, full_key, hash) = generate_api_key();

        assert!(verify_api_key_candidate(&full_key, Some(&hash)));
        assert!(!verify_api_key_candidate(&full_key, None));
        assert!(!verify_api_key_candidate(&full_key, Some(&[0u8; 32])));
        assert!(!verify_api_key_candidate(&full_key, Some(&[0u8; 16])));
        assert!(!verify_api_key_candidate("not-a-valid-key", Some(&hash)));
        assert!(!verify_api_key_candidate("not-a-valid-key", None));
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
