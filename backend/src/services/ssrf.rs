use std::error::Error as StdError;
use std::fmt;
use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde::Serialize;
use url::{Host, Url};
use utoipa::ToSchema;

use crate::config::SsrfConfig;

/// SSRF classification categories defined by the Milestone 3 contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SsrfCategory {
    Public,
    Loopback,
    Private,
    LinkLocal,
    CloudMetadata,
    Cgnat,
    Unspecified,
    Multicast,
    Reserved,
    Ipv6Ula,
    Ipv6EmbeddedV4,
    BadScheme,
    BadPort,
    Credentials,
    Unresolvable,
}

impl SsrfCategory {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Loopback => "loopback",
            Self::Private => "private",
            Self::LinkLocal => "link_local",
            Self::CloudMetadata => "cloud_metadata",
            Self::Cgnat => "cgnat",
            Self::Unspecified => "unspecified",
            Self::Multicast => "multicast",
            Self::Reserved => "reserved",
            Self::Ipv6Ula => "ipv6_ula",
            Self::Ipv6EmbeddedV4 => "ipv6_embedded_v4",
            Self::BadScheme => "bad_scheme",
            Self::BadPort => "bad_port",
            Self::Credentials => "credentials",
            Self::Unresolvable => "unresolvable",
        }
    }
}

impl fmt::Display for SsrfCategory {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Classification outcome for a single IP address under the active policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct ResolvedIpVerdict {
    pub ip: String,
    pub allowed: bool,
    pub category: SsrfCategory,
}

/// Response payload for `POST /v1/ssrf/check`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct SsrfCheckResponse {
    pub url: String,
    pub allowed: bool,
    pub allow_private_targets: bool,
    pub host: Option<String>,
    pub resolved: Vec<ResolvedIpVerdict>,
    pub reason: Option<String>,
    pub category: Option<SsrfCategory>,
}

/// Marker error emitted by `SsrfDnsResolver` when DNS resolves only forbidden IPs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SsrfBlockedError {
    pub category: SsrfCategory,
    pub reason: String,
}

impl SsrfBlockedError {
    pub fn new(category: SsrfCategory, reason: impl Into<String>) -> Self {
        Self {
            category,
            reason: reason.into(),
        }
    }
}

impl fmt::Display for SsrfBlockedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.reason)
    }
}

impl StdError for SsrfBlockedError {}

/// Async DNS lookup abstraction so rebinding and unresolvable hosts can be tested deterministically.
pub trait DnsLookup: Send + Sync {
    fn lookup<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = io::Result<Vec<SocketAddr>>> + Send + 'a>>;
}

/// Default system DNS resolver backed by `tokio::net::lookup_host`.
#[derive(Debug, Default)]
pub struct SystemDnsLookup;

impl DnsLookup for SystemDnsLookup {
    fn lookup<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = io::Result<Vec<SocketAddr>>> + Send + 'a>> {
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((host, port)).await?;
            Ok(addrs.collect())
        })
    }
}

/// Shared SSRF guard enforcing identical policy at endpoint registration, dry-run, and delivery.
#[derive(Clone)]
pub struct SsrfGuard {
    config: SsrfConfig,
    lookup: Arc<dyn DnsLookup>,
}

impl fmt::Debug for SsrfGuard {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SsrfGuard")
            .field("config", &self.config)
            .finish()
    }
}

impl SsrfGuard {
    pub fn new(config: SsrfConfig) -> Self {
        Self {
            config,
            lookup: Arc::new(SystemDnsLookup),
        }
    }

    pub fn with_lookup(config: SsrfConfig, lookup: Arc<dyn DnsLookup>) -> Self {
        Self { config, lookup }
    }

    pub fn config(&self) -> &SsrfConfig {
        &self.config
    }

    /// Return whether `host` matches an exact entry in `SSRF_ALLOW_HOSTS`.
    pub fn is_host_allowlisted(&self, host: &str) -> bool {
        let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
        !normalized.is_empty() && self.config.allow_hosts.iter().any(|h| h == &normalized)
    }

    /// Classify an IP address against the SSRF policy.
    pub fn classify_ip(&self, ip: IpAddr) -> (bool, SsrfCategory, &'static str) {
        classify_ip_with_policy(ip, self.config.allow_private_targets)
    }

    fn classify_ip_for_host(
        &self,
        ip: IpAddr,
        host: Option<&str>,
    ) -> (bool, SsrfCategory, &'static str) {
        let allow_private =
            self.config.allow_private_targets || host.is_some_and(|h| self.is_host_allowlisted(h));
        classify_ip_with_policy(ip, allow_private)
    }

    /// Validate URL syntax, scheme, credentials, port, and IP literals without performing DNS.
    ///
    /// Used right before `reqwest` sends a request (because `reqwest` skips `Resolve` for
    /// IP-literal hosts) and as the first step of registration/dry-run checks.
    pub fn check_url_pre_connect(&self, raw_url: &str) -> Result<ParsedTarget, SsrfBlockedError> {
        let trimmed = raw_url.trim();
        if trimmed.is_empty() || raw_url != trimmed {
            return Err(SsrfBlockedError::new(
                SsrfCategory::BadScheme,
                "URL must be a non-empty http or https URL without surrounding whitespace",
            ));
        }

        let parsed = Url::parse(raw_url).map_err(|_| {
            SsrfBlockedError::new(
                SsrfCategory::BadScheme,
                "URL must be a valid http or https URL",
            )
        })?;

        if has_raw_userinfo(raw_url) || !parsed.username().is_empty() || parsed.password().is_some()
        {
            return Err(SsrfBlockedError::new(
                SsrfCategory::Credentials,
                "URL must not contain embedded credentials (user:pass@)",
            ));
        }

        let scheme = parsed.scheme();
        if self.config.require_https {
            if scheme != "https" {
                return Err(SsrfBlockedError::new(
                    SsrfCategory::BadScheme,
                    "URL scheme must be https (SSRF_REQUIRE_HTTPS=true)",
                ));
            }
        } else if !matches!(scheme, "http" | "https") {
            return Err(SsrfBlockedError::new(
                SsrfCategory::BadScheme,
                "URL scheme must be http or https",
            ));
        }

        let Some(host) = parsed.host() else {
            return Err(SsrfBlockedError::new(
                SsrfCategory::Unresolvable,
                "URL must include a host",
            ));
        };

        let port = parsed.port_or_known_default().ok_or_else(|| {
            SsrfBlockedError::new(SsrfCategory::BadPort, "URL port could not be determined")
        })?;

        let host_allowlisted = match &host {
            Host::Domain(domain) => self.is_host_allowlisted(domain),
            Host::Ipv4(_) | Host::Ipv6(_) => false,
        };

        if !self.config.allow_private_targets
            && !host_allowlisted
            && !self.config.allowed_ports.contains(&port)
        {
            return Err(SsrfBlockedError::new(
                SsrfCategory::BadPort,
                format!(
                    "Port {port} is not in SSRF_ALLOWED_PORTS ({})",
                    format_ports(&self.config.allowed_ports)
                ),
            ));
        }

        let host_str = parsed.host_str().unwrap_or_default().to_string();
        match host {
            Host::Ipv4(v4) => {
                let ip = IpAddr::V4(v4);
                let (allowed, category, desc) = self.classify_ip(ip);
                if !allowed {
                    return Err(SsrfBlockedError::new(
                        category,
                        format!("Blocked IP literal {ip}: {desc}"),
                    ));
                }
                Ok(ParsedTarget {
                    host: host_str,
                    port,
                    literal_ip: Some(ip),
                })
            }
            Host::Ipv6(v6) => {
                let ip = IpAddr::V6(v6);
                let (allowed, category, desc) = self.classify_ip(ip);
                if !allowed {
                    return Err(SsrfBlockedError::new(
                        category,
                        format!("Blocked IPv6 literal {ip}: {desc}"),
                    ));
                }
                Ok(ParsedTarget {
                    host: host_str,
                    port,
                    literal_ip: Some(ip),
                })
            }
            Host::Domain(domain) => {
                let normalized_domain = domain.trim_end_matches('.');
                if normalized_domain.is_empty() {
                    return Err(SsrfBlockedError::new(
                        SsrfCategory::Unresolvable,
                        "URL host must not be empty",
                    ));
                }
                Ok(ParsedTarget {
                    host: normalized_domain.to_string(),
                    port,
                    literal_ip: None,
                })
            }
        }
    }

    /// Full registration & dry-run check: validates URL, resolves A/AAAA, and rejects if ANY
    /// resolved address is forbidden or host is unresolvable.
    pub async fn check_url(&self, raw_url: &str) -> SsrfCheckResponse {
        let parsed = Url::parse(raw_url.trim()).ok();
        let parsed_host = parsed
            .as_ref()
            .and_then(|u| u.host_str().map(str::to_string));

        let target = match self.check_url_pre_connect(raw_url) {
            Ok(t) => t,
            Err(err) => {
                let mut resolved = Vec::new();
                // Surface the normalized IP verdict for IP-literal rejections (except bad scheme
                // or embedded credentials, which reject before host/IP evaluation).
                if !matches!(
                    err.category,
                    SsrfCategory::BadScheme | SsrfCategory::Credentials
                ) && let Some(ref u) = parsed
                {
                    match u.host() {
                        Some(Host::Ipv4(v4)) => {
                            let ip = IpAddr::V4(v4);
                            let (allowed, cat, _) = self.classify_ip(ip);
                            resolved.push(ResolvedIpVerdict {
                                ip: ip.to_string(),
                                allowed,
                                category: cat,
                            });
                        }
                        Some(Host::Ipv6(v6)) => {
                            let ip = IpAddr::V6(v6);
                            let (allowed, cat, _) = self.classify_ip(ip);
                            resolved.push(ResolvedIpVerdict {
                                ip: ip.to_string(),
                                allowed,
                                category: cat,
                            });
                        }
                        _ => {}
                    }
                }
                return SsrfCheckResponse {
                    url: raw_url.to_string(),
                    allowed: false,
                    allow_private_targets: self.config.allow_private_targets,
                    host: parsed_host,
                    resolved,
                    reason: Some(err.reason),
                    category: Some(err.category),
                };
            }
        };

        if let Some(ip) = target.literal_ip {
            let (allowed, category, _) = self.classify_ip(ip);
            return SsrfCheckResponse {
                url: raw_url.to_string(),
                allowed,
                allow_private_targets: self.config.allow_private_targets,
                host: Some(target.host),
                resolved: vec![ResolvedIpVerdict {
                    ip: ip.to_string(),
                    allowed,
                    category,
                }],
                reason: None,
                category: None,
            };
        }

        let addrs = match self.lookup.lookup(&target.host, target.port).await {
            Ok(list) if !list.is_empty() => list,
            Ok(_) => {
                return SsrfCheckResponse {
                    url: raw_url.to_string(),
                    allowed: false,
                    allow_private_targets: self.config.allow_private_targets,
                    host: Some(target.host),
                    resolved: vec![],
                    reason: Some("Hostname resolved to no IP addresses".to_string()),
                    category: Some(SsrfCategory::Unresolvable),
                };
            }
            Err(err) => {
                return SsrfCheckResponse {
                    url: raw_url.to_string(),
                    allowed: false,
                    allow_private_targets: self.config.allow_private_targets,
                    host: Some(target.host),
                    resolved: vec![],
                    reason: Some(format!("Hostname could not be resolved: {err}")),
                    category: Some(SsrfCategory::Unresolvable),
                };
            }
        };

        let mut verdicts = Vec::new();
        let mut seen_ips = Vec::new();
        let mut first_blocked: Option<(SsrfCategory, String)> = None;

        for addr in addrs {
            let ip = addr.ip();
            if seen_ips.contains(&ip) {
                continue;
            }
            seen_ips.push(ip);

            let (allowed, category, desc) = self.classify_ip_for_host(ip, Some(&target.host));
            if !allowed && first_blocked.is_none() {
                first_blocked = Some((category, format!("Blocked resolved IP {ip}: {desc}")));
            }
            verdicts.push(ResolvedIpVerdict {
                ip: ip.to_string(),
                allowed,
                category,
            });
        }

        if let Some((category, reason)) = first_blocked {
            SsrfCheckResponse {
                url: raw_url.to_string(),
                allowed: false,
                allow_private_targets: self.config.allow_private_targets,
                host: Some(target.host),
                resolved: verdicts,
                reason: Some(reason),
                category: Some(category),
            }
        } else {
            SsrfCheckResponse {
                url: raw_url.to_string(),
                allowed: true,
                allow_private_targets: self.config.allow_private_targets,
                host: Some(target.host),
                resolved: verdicts,
                reason: None,
                category: None,
            }
        }
    }

    /// Resolve a hostname inside `reqwest::dns::Resolve`, filtering and returning ONLY allowed
    /// addresses so outbound TCP connections can never touch a forbidden IP.
    pub async fn resolve_for_connect(
        &self,
        host: &str,
    ) -> Result<Vec<SocketAddr>, Box<dyn StdError + Send + Sync>> {
        let normalized = host.trim_end_matches('.');
        if let Ok(ip) = normalized.parse::<IpAddr>() {
            let (allowed, category, desc) = self.classify_ip(ip);
            if !allowed {
                return Err(Box::new(SsrfBlockedError::new(
                    category,
                    format!("Blocked IP {ip}: {desc}"),
                )));
            }
            return Ok(vec![SocketAddr::new(ip, 0)]);
        }

        let addrs = self
            .lookup
            .lookup(normalized, 0)
            .await
            .map_err(|err| Box::new(err) as Box<dyn StdError + Send + Sync>)?;

        if addrs.is_empty() {
            return Err(Box::new(io::Error::new(
                io::ErrorKind::NotFound,
                "DNS lookup returned no addresses",
            )));
        }

        let mut allowed_addrs = Vec::new();
        let mut first_blocked: Option<(SsrfCategory, String)> = None;

        for addr in addrs {
            let (allowed, category, desc) = self.classify_ip_for_host(addr.ip(), Some(normalized));
            if allowed {
                allowed_addrs.push(SocketAddr::new(addr.ip(), addr.port()));
            } else if first_blocked.is_none() {
                first_blocked = Some((
                    category,
                    format!("Blocked resolved IP {}: {desc}", addr.ip()),
                ));
            }
        }

        if allowed_addrs.is_empty() {
            let (category, reason) = first_blocked.unwrap_or_else(|| {
                (
                    SsrfCategory::Unresolvable,
                    "No allowed IP addresses resolved".to_string(),
                )
            });
            return Err(Box::new(SsrfBlockedError::new(category, reason)));
        }

        Ok(allowed_addrs)
    }
}

/// Pre-connect validated target summary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTarget {
    pub host: String,
    pub port: u16,
    pub literal_ip: Option<IpAddr>,
}

/// `reqwest::dns::Resolve` implementation that enforces `SsrfGuard` and pins the connection
/// to the validated IP(s) returned by that single resolution.
#[derive(Clone)]
pub struct SsrfDnsResolver {
    guard: Arc<SsrfGuard>,
}

impl SsrfDnsResolver {
    pub fn new(guard: Arc<SsrfGuard>) -> Self {
        Self { guard }
    }
}

impl fmt::Debug for SsrfDnsResolver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SsrfDnsResolver")
            .field("guard", &self.guard)
            .finish()
    }
}

impl Resolve for SsrfDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let guard = Arc::clone(&self.guard);
        Box::pin(async move {
            let addrs = guard.resolve_for_connect(name.as_str()).await?;
            let iter: Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

/// Walk a `reqwest::Error` source chain looking for an `SsrfBlockedError`.
pub fn find_ssrf_blocked_error(err: &(dyn StdError + 'static)) -> Option<SsrfBlockedError> {
    let mut current: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(cause) = current {
        if let Some(blocked) = cause.downcast_ref::<SsrfBlockedError>() {
            return Some(blocked.clone());
        }
        current = cause.source();
    }
    None
}

pub fn has_raw_userinfo(raw: &str) -> bool {
    if let Some((_, rest)) = raw.split_once("://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        return authority.contains('@');
    }
    false
}

fn format_ports(ports: &[u16]) -> String {
    ports
        .iter()
        .map(u16::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

/// Pure IP classification function covering all IPv4, IPv6, and embedded-IPv4 ranges.
pub fn classify_ip_with_policy(
    ip: IpAddr,
    allow_private_targets: bool,
) -> (bool, SsrfCategory, &'static str) {
    match ip {
        IpAddr::V4(v4) => classify_ipv4(v4, allow_private_targets),
        IpAddr::V6(v6) => classify_ipv6(v6, allow_private_targets),
    }
}

fn classify_ipv4(v4: Ipv4Addr, allow_private_targets: bool) -> (bool, SsrfCategory, &'static str) {
    let oct = v4.octets();
    let bits = u32::from(v4);

    // 169.254.169.254 (cloud metadata) and 169.254.0.0/16 (link-local): ALWAYS forbidden.
    if oct == [169, 254, 169, 254] {
        return (
            false,
            SsrfCategory::CloudMetadata,
            "cloud metadata endpoint (169.254.169.254) is always forbidden",
        );
    }
    if oct[0] == 169 && oct[1] == 254 {
        return (
            false,
            SsrfCategory::LinkLocal,
            "link-local address (169.254.0.0/16) is always forbidden",
        );
    }

    // 0.0.0.0/8 (unspecified / "this network"): ALWAYS forbidden.
    if oct[0] == 0 {
        return (
            false,
            SsrfCategory::Unspecified,
            "unspecified address (0.0.0.0/8) is forbidden",
        );
    }

    // 127.0.0.0/8 (loopback): permitted ONLY when ALLOW_PRIVATE_TARGETS=true.
    if oct[0] == 127 {
        return (
            allow_private_targets,
            SsrfCategory::Loopback,
            "loopback address (127.0.0.0/8)",
        );
    }

    // RFC1918 private networks: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16.
    if oct[0] == 10
        || (oct[0] == 172 && (16..=31).contains(&oct[1]))
        || (oct[0] == 192 && oct[1] == 168)
    {
        return (
            allow_private_targets,
            SsrfCategory::Private,
            "private RFC1918 address",
        );
    }

    // 100.64.0.0/10 (Carrier-Grade NAT / RFC 6598): ALWAYS forbidden.
    if oct[0] == 100 && (64..=127).contains(&oct[1]) {
        return (
            false,
            SsrfCategory::Cgnat,
            "CGNAT shared address space (100.64.0.0/10) is forbidden",
        );
    }

    // 192.0.0.0/24 (IETF protocol assignments): ALWAYS forbidden.
    if oct[0] == 192 && oct[1] == 0 && oct[2] == 0 {
        return (
            false,
            SsrfCategory::Reserved,
            "reserved IETF protocol range (192.0.0.0/24) is forbidden",
        );
    }

    // 198.18.0.0/15 (benchmarking / RFC 2544): ALWAYS forbidden.
    if oct[0] == 198 && (18..=19).contains(&oct[1]) {
        return (
            false,
            SsrfCategory::Reserved,
            "reserved benchmarking range (198.18.0.0/15) is forbidden",
        );
    }

    // 224.0.0.0/4 (multicast): ALWAYS forbidden.
    if (224..=239).contains(&oct[0]) {
        return (
            false,
            SsrfCategory::Multicast,
            "multicast address (224.0.0.0/4) is forbidden",
        );
    }

    // 255.255.255.255 (limited broadcast) & 240.0.0.0/4 (reserved): ALWAYS forbidden.
    if bits == u32::MAX || oct[0] >= 240 {
        return (
            false,
            SsrfCategory::Reserved,
            "reserved/broadcast IPv4 address (240.0.0.0/4) is forbidden",
        );
    }

    (true, SsrfCategory::Public, "public IPv4 address")
}

fn classify_ipv6(v6: Ipv6Addr, allow_private_targets: bool) -> (bool, SsrfCategory, &'static str) {
    let segs = v6.segments();

    // ::/128 (unspecified)
    if v6.is_unspecified() {
        return (
            false,
            SsrfCategory::Unspecified,
            "unspecified IPv6 address (::) is forbidden",
        );
    }

    // ::1/128 (loopback)
    if v6.is_loopback() {
        return (
            allow_private_targets,
            SsrfCategory::Loopback,
            "IPv6 loopback address (::1)",
        );
    }

    // IPv6 forms that embed IPv4:
    // - IPv4-mapped ::ffff:0:0/96
    // - IPv4-compatible ::/96 (excluding :: and ::1 handled above)
    // - NAT64 64:ff9b::/96 (and 64:ff9b:1::/48)
    // - 6to4 2002::/16
    // - Teredo 2001::/32
    let is_v4_mapped = segs[0..5] == [0, 0, 0, 0, 0] && segs[5] == 0xffff;
    let is_v4_compatible = segs[0..6] == [0, 0, 0, 0, 0, 0];
    let is_nat64 = (segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0])
        || (segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001);
    let is_6to4 = segs[0] == 0x2002;
    let is_teredo = segs[0] == 0x2001 && segs[1] == 0x0000;

    if is_v4_mapped || is_v4_compatible || is_nat64 || is_6to4 || is_teredo {
        return (
            false,
            SsrfCategory::Ipv6EmbeddedV4,
            "IPv6 address embedding IPv4 (IPv4-mapped/NAT64/6to4/Teredo) is forbidden",
        );
    }

    // fe80::/10 (link-local): ALWAYS forbidden.
    if (segs[0] & 0xffc0) == 0xfe80 {
        return (
            false,
            SsrfCategory::LinkLocal,
            "IPv6 link-local address (fe80::/10) is always forbidden",
        );
    }

    // AWS IPv6 cloud metadata fd00:ec2::254: ALWAYS forbidden.
    if segs == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254] {
        return (
            false,
            SsrfCategory::CloudMetadata,
            "IPv6 cloud metadata address (fd00:ec2::254) is always forbidden",
        );
    }

    // fc00::/7 (Unique Local Address): permitted ONLY when ALLOW_PRIVATE_TARGETS=true.
    if (segs[0] & 0xfe00) == 0xfc00 {
        return (
            allow_private_targets,
            SsrfCategory::Ipv6Ula,
            "IPv6 unique local address (fc00::/7)",
        );
    }

    // ff00::/8 (multicast): ALWAYS forbidden.
    if (segs[0] & 0xff00) == 0xff00 {
        return (
            false,
            SsrfCategory::Multicast,
            "IPv6 multicast address (ff00::/8) is forbidden",
        );
    }

    (true, SsrfCategory::Public, "public IPv6 address")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct StaticDnsLookup {
        records: Mutex<HashMap<String, io::Result<Vec<IpAddr>>>>,
    }

    impl StaticDnsLookup {
        fn with_ips(host: &str, ips: Vec<IpAddr>) -> Arc<Self> {
            let mut map = HashMap::new();
            map.insert(host.to_string(), Ok(ips));
            Arc::new(Self {
                records: Mutex::new(map),
            })
        }
    }

    impl DnsLookup for StaticDnsLookup {
        fn lookup<'a>(
            &'a self,
            host: &'a str,
            port: u16,
        ) -> Pin<Box<dyn Future<Output = io::Result<Vec<SocketAddr>>> + Send + 'a>> {
            Box::pin(async move {
                let guard = self.records.lock().unwrap();
                match guard.get(host) {
                    Some(Ok(ips)) => Ok(ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect()),
                    Some(Err(err)) => Err(io::Error::new(err.kind(), err.to_string())),
                    None => Err(io::Error::new(io::ErrorKind::NotFound, "no such host")),
                }
            })
        }
    }

    #[test]
    fn ip_classification_table_covers_all_ranges_and_policies() {
        // 45+ test cases covering every forbidden range and dev allowlist boundary.
        let cases: &[(&str, bool, bool, SsrfCategory)] = &[
            // (ip, allow_private_targets, expected_allowed, expected_category)
            // Public IPs
            ("93.184.216.34", false, true, SsrfCategory::Public),
            ("1.1.1.1", false, true, SsrfCategory::Public),
            ("8.8.8.8", true, true, SsrfCategory::Public),
            ("2606:4700:4700::1111", false, true, SsrfCategory::Public),
            // Unspecified 0.0.0.0/8 & ::/128
            ("0.0.0.0", false, false, SsrfCategory::Unspecified),
            ("0.0.0.0", true, false, SsrfCategory::Unspecified),
            ("0.255.255.255", false, false, SsrfCategory::Unspecified),
            ("::", false, false, SsrfCategory::Unspecified),
            ("::", true, false, SsrfCategory::Unspecified),
            // Loopback 127.0.0.0/8 & ::1
            ("127.0.0.1", false, false, SsrfCategory::Loopback),
            ("127.255.255.254", false, false, SsrfCategory::Loopback),
            ("127.0.0.1", true, true, SsrfCategory::Loopback),
            ("::1", false, false, SsrfCategory::Loopback),
            ("::1", true, true, SsrfCategory::Loopback),
            // Private RFC1918
            ("10.0.0.1", false, false, SsrfCategory::Private),
            ("10.255.255.255", false, false, SsrfCategory::Private),
            ("10.0.0.1", true, true, SsrfCategory::Private),
            ("172.16.0.1", false, false, SsrfCategory::Private),
            ("172.31.255.254", false, false, SsrfCategory::Private),
            ("172.15.255.254", false, true, SsrfCategory::Public),
            ("172.32.0.1", false, true, SsrfCategory::Public),
            ("172.16.0.1", true, true, SsrfCategory::Private),
            ("192.168.0.1", false, false, SsrfCategory::Private),
            ("192.168.255.254", true, true, SsrfCategory::Private),
            // CGNAT 100.64.0.0/10 (ALWAYS blocked)
            ("100.64.0.1", false, false, SsrfCategory::Cgnat),
            ("100.127.255.254", false, false, SsrfCategory::Cgnat),
            ("100.64.0.1", true, false, SsrfCategory::Cgnat),
            ("100.63.255.254", false, true, SsrfCategory::Public),
            ("100.128.0.1", false, true, SsrfCategory::Public),
            // Link-local & cloud metadata (ALWAYS blocked even with ALLOW_PRIVATE_TARGETS=true)
            ("169.254.169.254", false, false, SsrfCategory::CloudMetadata),
            ("169.254.169.254", true, false, SsrfCategory::CloudMetadata),
            ("169.254.0.1", false, false, SsrfCategory::LinkLocal),
            ("169.254.255.254", true, false, SsrfCategory::LinkLocal),
            ("fe80::1", false, false, SsrfCategory::LinkLocal),
            ("fe80::1", true, false, SsrfCategory::LinkLocal),
            ("fd00:ec2::254", true, false, SsrfCategory::CloudMetadata),
            // Reserved ranges: 192.0.0.0/24, 198.18.0.0/15, 240.0.0.0/4, 255.255.255.255
            ("192.0.0.1", false, false, SsrfCategory::Reserved),
            ("192.0.0.1", true, false, SsrfCategory::Reserved),
            ("198.18.0.1", false, false, SsrfCategory::Reserved),
            ("198.19.255.254", true, false, SsrfCategory::Reserved),
            ("198.20.0.1", false, true, SsrfCategory::Public),
            ("240.0.0.1", false, false, SsrfCategory::Reserved),
            ("255.255.255.255", false, false, SsrfCategory::Reserved),
            ("255.255.255.255", true, false, SsrfCategory::Reserved),
            // Multicast 224.0.0.0/4 & ff00::/8
            ("224.0.0.1", false, false, SsrfCategory::Multicast),
            ("239.255.255.255", true, false, SsrfCategory::Multicast),
            ("ff02::1", false, false, SsrfCategory::Multicast),
            ("ff02::1", true, false, SsrfCategory::Multicast),
            // IPv6 ULA fc00::/7
            ("fc00::1", false, false, SsrfCategory::Ipv6Ula),
            ("fd12:3456:789a::1", false, false, SsrfCategory::Ipv6Ula),
            ("fd12:3456:789a::1", true, true, SsrfCategory::Ipv6Ula),
            // IPv6 forms embedding IPv4
            (
                "::ffff:127.0.0.1",
                false,
                false,
                SsrfCategory::Ipv6EmbeddedV4,
            ),
            (
                "::ffff:127.0.0.1",
                true,
                false,
                SsrfCategory::Ipv6EmbeddedV4,
            ),
            (
                "::ffff:169.254.169.254",
                false,
                false,
                SsrfCategory::Ipv6EmbeddedV4,
            ),
            (
                "64:ff9b::127.0.0.1",
                false,
                false,
                SsrfCategory::Ipv6EmbeddedV4,
            ),
            ("64:ff9b::7f00:1", true, false, SsrfCategory::Ipv6EmbeddedV4),
            (
                "2002:7f00:0001::1",
                false,
                false,
                SsrfCategory::Ipv6EmbeddedV4,
            ),
            (
                "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
                false,
                false,
                SsrfCategory::Ipv6EmbeddedV4,
            ),
        ];

        assert!(cases.len() >= 40);
        for &(ip_str, allow_private, expected_allowed, expected_cat) in cases {
            let ip: IpAddr = ip_str
                .parse()
                .unwrap_or_else(|e| panic!("bad test ip {ip_str}: {e}"));
            let (allowed, cat, _) = classify_ip_with_policy(ip, allow_private);
            assert_eq!(
                (allowed, cat),
                (expected_allowed, expected_cat),
                "ip={ip_str} allow_private={allow_private}"
            );
        }
    }

    #[tokio::test]
    async fn alternate_ipv4_notations_and_url_checks_normalize_and_block() {
        let guard = SsrfGuard::with_lookup(
            SsrfConfig::default(),
            StaticDnsLookup::with_ips("example.com", vec!["93.184.216.34".parse().unwrap()]),
        );

        let blocked_urls = [
            ("http://2130706433/hook", SsrfCategory::Loopback),
            ("http://0177.0.0.1/hook", SsrfCategory::Loopback),
            ("http://0x7f.0.0.1/hook", SsrfCategory::Loopback),
            ("http://0x7f000001/hook", SsrfCategory::Loopback),
            ("http://127.1/hook", SsrfCategory::Loopback),
            (
                "http://2852039166/latest/meta-data",
                SsrfCategory::CloudMetadata,
            ),
            (
                "http://0251.0376.0251.0376/latest",
                SsrfCategory::CloudMetadata,
            ),
            ("http://0xa9fea9fe/latest", SsrfCategory::CloudMetadata),
            ("http://[::1]/hook", SsrfCategory::Loopback),
            (
                "http://[::ffff:127.0.0.1]/hook",
                SsrfCategory::Ipv6EmbeddedV4,
            ),
            (
                "http://user:pass@example.com/hook",
                SsrfCategory::Credentials,
            ),
            ("ftp://example.com/hook", SsrfCategory::BadScheme),
            ("https://example.com:22/hook", SsrfCategory::BadPort),
            ("https://missing.invalid/hook", SsrfCategory::Unresolvable),
        ];

        for (url, expected_cat) in blocked_urls {
            let res = guard.check_url(url).await;
            assert!(!res.allowed, "expected blocked for {url}: {res:?}");
            assert_eq!(
                res.category,
                Some(expected_cat),
                "unexpected category for {url}: {res:?}"
            );
        }

        let allowed = guard.check_url("https://example.com/hook").await;
        assert!(allowed.allowed, "expected allowed: {allowed:?}");
        assert_eq!(allowed.resolved.len(), 1);
        assert_eq!(allowed.resolved[0].category, SsrfCategory::Public);
    }

    #[tokio::test]
    async fn mixed_dns_resolution_rejects_at_registration_and_filters_at_send_time() {
        let lookup = StaticDnsLookup::with_ips(
            "dual.example.com",
            vec![
                "93.184.216.34".parse().unwrap(),
                "127.0.0.1".parse().unwrap(),
            ],
        );
        let guard = SsrfGuard::with_lookup(SsrfConfig::default(), lookup);

        // Registration check rejects if ANY resolved IP is forbidden.
        let check = guard.check_url("https://dual.example.com/hook").await;
        assert!(!check.allowed);
        assert_eq!(check.category, Some(SsrfCategory::Loopback));
        assert_eq!(check.resolved.len(), 2);

        // Send-time resolver filters and returns ONLY allowed addresses.
        let pinned = guard
            .resolve_for_connect("dual.example.com")
            .await
            .expect("filters out forbidden and keeps public");
        assert_eq!(pinned, vec!["93.184.216.34:0".parse().unwrap()]);
    }

    #[tokio::test]
    async fn allow_private_targets_permits_dev_loopback_and_ports_but_still_blocks_metadata_and_cgnat()
     {
        let cfg = SsrfConfig {
            allow_private_targets: true,
            ..SsrfConfig::default()
        };
        let guard = SsrfGuard::with_lookup(
            cfg,
            StaticDnsLookup::with_ips("localhost", vec!["127.0.0.1".parse().unwrap()]),
        );

        assert!(
            guard
                .check_url("http://localhost:9000/r/demo")
                .await
                .allowed
        );
        assert!(guard.check_url("http://127.0.0.1:9000/hook").await.allowed);
        assert!(guard.check_url("http://10.0.0.5:8080/hook").await.allowed);

        assert!(
            !guard
                .check_url("http://169.254.169.254/latest")
                .await
                .allowed
        );
        assert!(!guard.check_url("http://100.64.0.1/hook").await.allowed);
        assert!(
            !guard
                .check_url("http://[::ffff:127.0.0.1]/hook")
                .await
                .allowed
        );
        assert!(
            !guard
                .check_url("http://user:pass@localhost:9000/hook")
                .await
                .allowed
        );
    }

    #[tokio::test]
    async fn url_ssrf_table_covers_40_plus_cases_across_all_ranges_and_encodings() {
        let mut records: HashMap<String, io::Result<Vec<IpAddr>>> = HashMap::new();
        records.insert(
            "public.example.test".to_string(),
            Ok(vec!["93.184.216.34".parse().unwrap()]),
        );
        records.insert(
            "dualstack-public.example.test".to_string(),
            Ok(vec![
                "93.184.216.34".parse().unwrap(),
                "2606:4700:4700::1111".parse().unwrap(),
            ]),
        );
        records.insert(
            "dualstack-mixed.example.test".to_string(),
            Ok(vec![
                "93.184.216.34".parse().unwrap(),
                "fe80::1".parse().unwrap(),
            ]),
        );
        records.insert(
            "local.example.test".to_string(),
            Ok(vec!["127.0.0.1".parse().unwrap()]),
        );
        let lookup: Arc<dyn DnsLookup> = Arc::new(StaticDnsLookup {
            records: Mutex::new(records),
        });

        // (url, allow_private_targets, require_https, expected_allowed, expected_category_when_blocked)
        let cases: &[(&str, bool, bool, bool, Option<SsrfCategory>)] = &[
            // Allowed public addresses (IPv4, IPv6, DNS A + AAAA)
            ("https://public.example.test/hook", false, false, true, None),
            ("http://public.example.test/hook", false, false, true, None),
            (
                "https://dualstack-public.example.test/hook",
                false,
                false,
                true,
                None,
            ),
            ("https://93.184.216.34/hook", false, false, true, None),
            ("http://1.1.1.1:80/hook", false, false, true, None),
            (
                "https://[2606:4700:4700::1111]:443/hook",
                false,
                false,
                true,
                None,
            ),
            // Forbidden IPv4 ranges
            (
                "http://0.0.0.0/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Unspecified),
            ),
            (
                "http://10.0.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Private),
            ),
            (
                "http://100.64.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Cgnat),
            ),
            (
                "http://127.0.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Loopback),
            ),
            (
                "http://169.254.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::LinkLocal),
            ),
            (
                "http://169.254.169.254/latest/meta-data",
                false,
                false,
                false,
                Some(SsrfCategory::CloudMetadata),
            ),
            (
                "http://172.16.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Private),
            ),
            (
                "http://192.0.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Reserved),
            ),
            (
                "http://192.168.1.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Private),
            ),
            (
                "http://198.18.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Reserved),
            ),
            (
                "http://224.0.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Multicast),
            ),
            (
                "http://240.0.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Reserved),
            ),
            (
                "http://255.255.255.255/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Reserved),
            ),
            // Forbidden IPv6 literals (bracketed)
            (
                "http://[::]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Unspecified),
            ),
            (
                "http://[::1]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Loopback),
            ),
            (
                "http://[fc00::1]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Ipv6Ula),
            ),
            (
                "http://[fd12:3456::1]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Ipv6Ula),
            ),
            (
                "http://[fd00:ec2::254]/latest",
                false,
                false,
                false,
                Some(SsrfCategory::CloudMetadata),
            ),
            (
                "http://[fe80::1]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::LinkLocal),
            ),
            (
                "http://[ff02::1]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Multicast),
            ),
            // IPv6 embedding IPv4: IPv4-mapped, NAT64, 6to4, Teredo
            (
                "http://[::ffff:127.0.0.1]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Ipv6EmbeddedV4),
            ),
            (
                "http://[::ffff:169.254.169.254]/latest",
                false,
                false,
                false,
                Some(SsrfCategory::Ipv6EmbeddedV4),
            ),
            (
                "http://[64:ff9b::127.0.0.1]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Ipv6EmbeddedV4),
            ),
            (
                "http://[64:ff9b:1::10.0.0.1]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Ipv6EmbeddedV4),
            ),
            (
                "http://[2002:7f00:0001::1]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Ipv6EmbeddedV4),
            ),
            (
                "http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Ipv6EmbeddedV4),
            ),
            // Alternate decimal, octal, hex, shorthand, and trailing-dot IPv4 encodings
            (
                "http://2130706433/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Loopback),
            ),
            (
                "http://0177.0.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Loopback),
            ),
            (
                "http://0x7f.0.0.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Loopback),
            ),
            (
                "http://0x7f000001/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Loopback),
            ),
            (
                "http://127.1/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Loopback),
            ),
            (
                "http://127.0.0.1./hook",
                false,
                false,
                false,
                Some(SsrfCategory::Loopback),
            ),
            (
                "http://2852039166/latest",
                false,
                false,
                false,
                Some(SsrfCategory::CloudMetadata),
            ),
            (
                "http://0251.0376.0251.0376/latest",
                false,
                false,
                false,
                Some(SsrfCategory::CloudMetadata),
            ),
            (
                "http://0xa9fea9fe/latest",
                false,
                false,
                false,
                Some(SsrfCategory::CloudMetadata),
            ),
            // Credentials, bad schemes, HTTPS enforcement, odd ports, and DNS errors
            (
                "https://user:pass@public.example.test/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Credentials),
            ),
            (
                "https://user@public.example.test/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Credentials),
            ),
            (
                "https://@public.example.test/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Credentials),
            ),
            (
                "ftp://public.example.test/hook",
                false,
                false,
                false,
                Some(SsrfCategory::BadScheme),
            ),
            (
                "http://public.example.test/hook",
                false,
                true,
                false,
                Some(SsrfCategory::BadScheme),
            ),
            (
                "https://public.example.test:22/hook",
                false,
                false,
                false,
                Some(SsrfCategory::BadPort),
            ),
            (
                "http://93.184.216.34:8080/hook",
                false,
                false,
                false,
                Some(SsrfCategory::BadPort),
            ),
            (
                "https://dualstack-mixed.example.test/hook",
                false,
                false,
                false,
                Some(SsrfCategory::LinkLocal),
            ),
            (
                "https://unknown.example.invalid/hook",
                false,
                false,
                false,
                Some(SsrfCategory::Unresolvable),
            ),
            // ALLOW_PRIVATE_TARGETS=true semantics
            ("http://127.0.0.1:9000/hook", true, false, true, None),
            ("http://[::1]:9000/hook", true, false, true, None),
            ("http://10.0.0.5:8080/hook", true, false, true, None),
            ("http://[fd12::1]:8080/hook", true, false, true, None),
            (
                "http://local.example.test:9000/hook",
                true,
                false,
                true,
                None,
            ),
            (
                "http://169.254.169.254/latest",
                true,
                false,
                false,
                Some(SsrfCategory::CloudMetadata),
            ),
            (
                "http://169.254.10.20/hook",
                true,
                false,
                false,
                Some(SsrfCategory::LinkLocal),
            ),
            (
                "http://[fe80::1]/hook",
                true,
                false,
                false,
                Some(SsrfCategory::LinkLocal),
            ),
            (
                "http://[fd00:ec2::254]/latest",
                true,
                false,
                false,
                Some(SsrfCategory::CloudMetadata),
            ),
            (
                "http://100.64.0.1/hook",
                true,
                false,
                false,
                Some(SsrfCategory::Cgnat),
            ),
            (
                "http://[::ffff:127.0.0.1]/hook",
                true,
                false,
                false,
                Some(SsrfCategory::Ipv6EmbeddedV4),
            ),
        ];

        assert!(cases.len() >= 40);
        for &(url, allow_private, require_https, expected_allowed, expected_cat) in cases {
            let guard = SsrfGuard::with_lookup(
                SsrfConfig {
                    allow_private_targets: allow_private,
                    require_https,
                    ..SsrfConfig::default()
                },
                Arc::clone(&lookup),
            );
            let res = guard.check_url(url).await;
            assert_eq!(
                (res.allowed, res.category),
                (expected_allowed, expected_cat),
                "url={url} allow_private={allow_private} require_https={require_https} res={res:?}"
            );
        }
    }

    #[tokio::test]
    async fn extra_ssrf_edge_cases_normalize_and_enforce_boundaries() {
        let lookup: Arc<dyn DnsLookup> = StaticDnsLookup::with_ips(
            "public.example.test",
            vec!["93.184.216.34".parse().unwrap()],
        );
        let guard = SsrfGuard::with_lookup(SsrfConfig::default(), lookup);

        // Uppercase schemes and explicit default ports normalize cleanly.
        assert!(
            guard
                .check_url("HTTPS://public.example.test/hook")
                .await
                .allowed
        );
        assert!(
            guard
                .check_url("http://public.example.test:80/hook")
                .await
                .allowed
        );
        assert!(
            guard
                .check_url("https://public.example.test:443/hook")
                .await
                .allowed
        );
        assert_eq!(
            guard
                .check_url("FTP://public.example.test/hook")
                .await
                .category,
            Some(SsrfCategory::BadScheme)
        );

        // IPv6 zone IDs and deprecated IPv4-compatible IPv6 are rejected.
        assert!(
            !guard
                .check_url("http://[fe80::1%25eth0]/hook")
                .await
                .allowed
        );
        assert_eq!(
            guard.check_url("http://[::127.0.0.1]/hook").await.category,
            Some(SsrfCategory::Ipv6EmbeddedV4)
        );

        // Exact CIDR boundary checks.
        let boundary_cases = [
            ("100.63.255.255", true, SsrfCategory::Public),
            ("100.64.0.0", false, SsrfCategory::Cgnat),
            ("100.127.255.255", false, SsrfCategory::Cgnat),
            ("100.128.0.0", true, SsrfCategory::Public),
            ("172.15.255.255", true, SsrfCategory::Public),
            ("172.16.0.0", false, SsrfCategory::Private),
            ("172.31.255.255", false, SsrfCategory::Private),
            ("172.32.0.0", true, SsrfCategory::Public),
            ("192.0.0.255", false, SsrfCategory::Reserved),
            ("192.0.1.0", true, SsrfCategory::Public),
            ("198.19.255.255", false, SsrfCategory::Reserved),
            ("198.20.0.0", true, SsrfCategory::Public),
        ];
        for (ip_str, expected_allowed, expected_cat) in boundary_cases {
            let (allowed, cat, _) = classify_ip_with_policy(ip_str.parse().unwrap(), false);
            assert_eq!((allowed, cat), (expected_allowed, expected_cat), "{ip_str}");
        }
    }

    #[tokio::test]
    async fn ssrf_allow_hosts_exact_matching_and_invariants() {
        let mut map = HashMap::new();
        map.insert(
            "receiver".to_string(),
            Ok(vec!["127.0.0.1".parse().unwrap()]),
        );
        map.insert(
            "sub.receiver".to_string(),
            Ok(vec!["127.0.0.1".parse().unwrap()]),
        );
        map.insert(
            "receiver.evil.com".to_string(),
            Ok(vec!["127.0.0.1".parse().unwrap()]),
        );
        map.insert(
            "cgnat-allow".to_string(),
            Ok(vec!["100.64.0.1".parse().unwrap()]),
        );
        map.insert(
            "linklocal-allow".to_string(),
            Ok(vec!["169.254.10.1".parse().unwrap()]),
        );
        let lookup: Arc<dyn DnsLookup> = Arc::new(StaticDnsLookup {
            records: Mutex::new(map),
        });

        let guard = SsrfGuard::with_lookup(
            SsrfConfig {
                allowed_ports: vec![80, 443],
                allow_private_targets: false,
                require_https: false,
                allow_hosts: vec![
                    "receiver".to_string(),
                    "cgnat-allow".to_string(),
                    "linklocal-allow".to_string(),
                    "127.0.0.1".to_string(),
                ],
            },
            Arc::clone(&lookup),
        );

        assert!(guard.is_host_allowlisted("receiver"));
        assert!(guard.is_host_allowlisted("RECEIVER."));
        assert!(!guard.is_host_allowlisted("sub.receiver"));
        assert!(!guard.is_host_allowlisted("receiver.evil.com"));

        // Exact allowlisted hostname is permitted even on non-80/443 port when ALLOW_PRIVATE_TARGETS=false.
        let ok = guard.check_url("http://RECEIVER.:9000/hook").await;
        assert!(ok.allowed, "expected allowlisted host allowed: {ok:?}");

        // Non-exact subdomain/suffix hosts and IP literals are NOT bypassed.
        assert!(
            !guard
                .check_url("http://sub.receiver:9000/hook")
                .await
                .allowed
        );
        assert!(
            !guard
                .check_url("http://receiver.evil.com/hook")
                .await
                .allowed
        );
        assert!(!guard.check_url("http://127.0.0.1:9000/hook").await.allowed);

        // Link-local and CGNAT remain strictly blocked even for allowlisted hostnames.
        let cgnat = guard.check_url("http://cgnat-allow/hook").await;
        assert!(!cgnat.allowed);
        assert_eq!(cgnat.category, Some(SsrfCategory::Cgnat));

        let link_local = guard.check_url("http://linklocal-allow/hook").await;
        assert!(!link_local.allowed);
        assert_eq!(link_local.category, Some(SsrfCategory::LinkLocal));

        // SSRF_REQUIRE_HTTPS=true still blocks http:// even on allowlisted hostnames.
        let https_guard = SsrfGuard::with_lookup(
            SsrfConfig {
                allowed_ports: vec![80, 443],
                allow_private_targets: false,
                require_https: true,
                allow_hosts: vec!["receiver".to_string()],
            },
            lookup,
        );
        let http_blocked = https_guard.check_url("http://receiver:9000/hook").await;
        assert!(!http_blocked.allowed);
        assert_eq!(http_blocked.category, Some(SsrfCategory::BadScheme));
    }
}
