//! Network-facing configuration: browser origins allowed on `/live`, the client address
//! used for throttling behind a local proxy, and the listener addresses.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use axum::http::{HeaderMap, HeaderValue};

/// Parses `TULSA_APP_ORIGINS`: a comma-separated list of serialized origins
/// (`scheme://host[:port]`). Returns them in the lowercase form browsers send in `Origin`.
/// An empty or unset value allows no browser origin.
pub(crate) fn parse_origins(raw: &str) -> Result<Vec<String>, String> {
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut origins = Vec::new();
    for entry in raw.split(',') {
        let origin = parse_origin(entry.trim())?;
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    Ok(origins)
}

fn parse_origin(entry: &str) -> Result<String, String> {
    let invalid = || {
        format!(
            "TULSA_APP_ORIGINS entries must be https://host[:port] (http only for loopback), got {entry:?}"
        )
    };
    let lower = entry.to_ascii_lowercase();
    let (scheme, authority) = lower.split_once("://").ok_or_else(invalid)?;
    if !matches!(scheme, "https" | "http")
        || authority.is_empty()
        || authority
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '@' | '\\' | '%') || c.is_whitespace())
    {
        return Err(invalid());
    }
    let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
        let (address, after) = rest.split_once(']').ok_or_else(invalid)?;
        // Embedded IPv4 forms serialize differently across implementations: refuse them.
        if address.contains('.') {
            return Err(invalid());
        }
        let address = address.parse::<Ipv6Addr>().map_err(|_| invalid())?;
        // IPv4-mapped (::ffff:a.b.c.d in any spelling): use the IPv4 form instead.
        if address.to_ipv4_mapped().is_some() {
            return Err(invalid());
        }
        let port = match after {
            "" => None,
            _ => Some(after.strip_prefix(':').ok_or_else(invalid)?),
        };
        (format!("[{address}]"), port)
    } else {
        let (host, port) = match authority.rsplit_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        };
        let label_ok = |label: &str| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        };
        if host.len() > 253 || !host.split('.').all(label_ok) {
            return Err(invalid());
        }
        // All digits and dots: it must be a strict dotted-quad IPv4 address.
        if host.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            && host.parse::<Ipv4Addr>().is_err()
        {
            return Err(invalid());
        }
        let host = host.to_owned();
        (host, port)
    };
    let port = match port {
        None => None,
        Some(raw) => Some(
            raw.parse::<u16>()
                .ok()
                .filter(|port| *port > 0 && port.to_string().len() == raw.len())
                .ok_or_else(invalid)?,
        ),
    };
    let loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]");
    if scheme == "http" && !loopback {
        return Err(format!(
            "TULSA_APP_ORIGINS entries must use https unless the host is loopback, got {entry:?}"
        ));
    }
    // Browsers omit the default port when they serialize an origin.
    let default_port = if scheme == "https" { 443 } else { 80 };
    Ok(match port {
        Some(port) if port != default_port => format!("{scheme}://{host}:{port}"),
        _ => format!("{scheme}://{host}"),
    })
}

/// Whether a `/live` upgrade may proceed. No `Origin` header: a native client, allowed.
/// Otherwise exactly one `Origin` that equals an allowlisted origin. `null` never matches.
pub(crate) fn origin_allowed(headers: &HeaderMap, allowed: &[String]) -> bool {
    let mut values = headers.get_all("origin").iter();
    let Some(origin) = values.next() else {
        return true;
    };
    values.next().is_none()
        && origin
            .to_str()
            .is_ok_and(|origin| allowed.iter().any(|allowed| allowed == origin))
}

/// The `connect-src` additions Safari needs: it does not match `ws:`/`wss:` against `'self'`.
pub(crate) fn websocket_sources(origins: &[String]) -> Vec<String> {
    origins
        .iter()
        .filter_map(|origin| {
            origin
                .strip_prefix("https://")
                .map(|host| format!("wss://{host}"))
                .or_else(|| {
                    origin
                        .strip_prefix("http://")
                        .map(|host| format!("ws://{host}"))
                })
        })
        .collect()
}

/// The address throttling and admission limits are keyed on. With `trust_proxy`
/// (`TULSA_TRUST_PROXY=1`) and a loopback peer, the rightmost `X-Forwarded-For` entry,
/// which the local proxy appended, replaces the peer. Anything else falls back to the peer.
pub(crate) fn client_ip(peer: SocketAddr, headers: &HeaderMap, trust_proxy: bool) -> IpAddr {
    let ip = peer.ip();
    if !trust_proxy || !ip.is_loopback() {
        return ip;
    }
    headers
        .get_all("x-forwarded-for")
        .iter()
        .next_back()
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.rsplit(',').next())
        .map(str::trim)
        .and_then(|entry| {
            entry
                .parse::<IpAddr>()
                .ok()
                .or_else(|| entry.parse::<SocketAddr>().ok().map(|s| s.ip()))
        })
        .map(|ip| match ip {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
            IpAddr::V4(_) => ip,
        })
        .unwrap_or(ip)
}

/// `TULSA_TRUST_PROXY`: unset, `0` or `1`.
pub(crate) fn trust_proxy(raw: Option<&str>) -> Result<bool, String> {
    match raw {
        None | Some("" | "0") => Ok(false),
        Some("1") => Ok(true),
        Some(_) => Err("TULSA_TRUST_PROXY must be 0 or 1".into()),
    }
}

pub(crate) fn tailnet_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [first, second, ..] = ip.octets();
            first == 100 && (64..=127).contains(&second)
        }
        IpAddr::V6(ip) => ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
    }
}

/// Parses `TULSA_BIND`: one or more comma-separated `host:port` entries, each loopback or a
/// Tailscale address.
pub(crate) fn parse_binds(raw: &str) -> Result<Vec<SocketAddr>, String> {
    let mut addresses = Vec::new();
    for entry in raw.split(',') {
        let entry = entry.trim();
        let (host, port) = entry
            .rsplit_once(':')
            .ok_or("TULSA_BIND must be host:port")?;
        let port = port
            .parse::<u16>()
            .ok()
            .filter(|port| *port > 0)
            .ok_or("TULSA_BIND has an invalid port")?;
        let ip = if host == "localhost" {
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        } else {
            host.trim_start_matches('[')
                .trim_end_matches(']')
                .parse()
                .map_err(|_| "TULSA_BIND must be loopback or a Tailscale IP")?
        };
        if !ip.is_loopback() && !tailnet_ip(ip) {
            return Err("TULSA_BIND must be loopback or a Tailscale IP".into());
        }
        let address = SocketAddr::new(ip, port);
        if addresses.contains(&address) {
            return Err("TULSA_BIND lists the same address twice".into());
        }
        addresses.push(address);
    }
    Ok(addresses)
}

pub(crate) fn header(value: &str) -> HeaderValue {
    HeaderValue::from_str(value).expect("static header value")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shared with test/config/origins.test.ts: keep both tables identical.
    const VALID: &[(&str, &str)] = &[
        (
            "https://tulsa-host.example-tailnet.ts.net",
            "https://tulsa-host.example-tailnet.ts.net",
        ),
        (
            "HTTPS://Tulsa-Host.Example-Tailnet.TS.NET",
            "https://tulsa-host.example-tailnet.ts.net",
        ),
        (
            "https://tulsa-host.example-tailnet.ts.net:443",
            "https://tulsa-host.example-tailnet.ts.net",
        ),
        (
            "https://tulsa-host.example-tailnet.ts.net:8443",
            "https://tulsa-host.example-tailnet.ts.net:8443",
        ),
        ("https://100.64.0.10", "https://100.64.0.10"),
        ("http://127.0.0.1:5173", "http://127.0.0.1:5173"),
        ("http://localhost:8080", "http://localhost:8080"),
        ("http://[::1]:8080", "http://[::1]:8080"),
        ("http://localhost:80", "http://localhost"),
    ];
    const INVALID: &[&str] = &[
        "null",
        "tulsa-host.example-tailnet.ts.net",
        "http://tulsa-host.example-tailnet.ts.net",
        "http://100.64.0.10:8787",
        "https://tulsa-host.example-tailnet.ts.net/",
        "https://tulsa-host.example-tailnet.ts.net/app/",
        "https://tulsa-host.example-tailnet.ts.net?x=1",
        "https://user@tulsa-host.example-tailnet.ts.net",
        "https://tulsa-host.example-tailnet.ts.net:0",
        "https://tulsa-host.example-tailnet.ts.net:99999",
        "https://tulsa-host.example-tailnet.ts.net:",
        "https://tulsa-host.example-tailnet.ts.net:08443",
        "https://",
        "https://-bad.example",
        "https://bad_host.example",
        "ws://localhost:8080",
        "file:///etc",
        "https://[::1",
        "https://1.2.3",
        "https://256.1.1.1",
        "https://010.0.0.1",
        "https://[::ffff:1.2.3.4]",
        "https://[::ffff:102:304]",
        "https://[0:0:0:0:0:ffff:6440:a]:8443",
        "https://\u{212a}elvin.example",
        "https://tülsa.example",
    ];

    #[test]
    fn parses_and_normalizes_origins() {
        for (input, expected) in VALID {
            assert_eq!(parse_origin(input).as_deref(), Ok(*expected), "{input}");
        }
        for input in INVALID {
            assert!(parse_origin(input).is_err(), "{input}");
        }
        assert_eq!(
            parse_origin("https://[fd7a:115c:a1e0::5]").as_deref(),
            Ok("https://[fd7a:115c:a1e0::5]")
        );
        assert_eq!(parse_origins("").unwrap(), Vec::<String>::new());
        assert_eq!(parse_origins("  ").unwrap(), Vec::<String>::new());
        assert_eq!(
            parse_origins("https://a.example, http://127.0.0.1:3000,https://A.example").unwrap(),
            ["https://a.example", "http://127.0.0.1:3000"]
        );
        assert!(parse_origins("https://a.example,,https://b.example").is_err());
        assert!(parse_origins("https://a.example,").is_err());
    }

    #[test]
    fn matches_only_one_exact_allowlisted_origin() {
        let allowed = parse_origins("https://tulsa-host.example-tailnet.ts.net").unwrap();
        let with = |values: &[&str]| {
            let mut headers = HeaderMap::new();
            for value in values {
                headers.append("origin", HeaderValue::from_str(value).unwrap());
            }
            origin_allowed(&headers, &allowed)
        };
        assert!(with(&[]));
        assert!(with(&["https://tulsa-host.example-tailnet.ts.net"]));
        assert!(!with(&["https://tulsa-host.example-tailnet.ts.net:443"]));
        assert!(!with(&["https://tulsa-host.example-tailnet.ts.net/"]));
        assert!(!with(&["http://tulsa-host.example-tailnet.ts.net"]));
        assert!(!with(&["https://evil.example"]));
        assert!(!with(&["null"]));
        assert!(!with(&[
            "https://tulsa-host.example-tailnet.ts.net",
            "https://tulsa-host.example-tailnet.ts.net"
        ]));
        let mut headers = HeaderMap::new();
        headers.insert(
            "origin",
            header("https://tulsa-host.example-tailnet.ts.net"),
        );
        assert!(!origin_allowed(&headers, &[]));
    }

    #[test]
    fn websocket_sources_follow_origin_schemes() {
        let origins = parse_origins("https://a.example:8443,http://127.0.0.1:3000").unwrap();
        assert_eq!(
            websocket_sources(&origins),
            ["wss://a.example:8443", "ws://127.0.0.1:3000"]
        );
    }

    #[test]
    fn client_ip_trusts_forwarded_for_only_from_loopback_when_enabled() {
        let loopback: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        let tailnet: SocketAddr = "100.64.0.20:50000".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.append("x-forwarded-for", header("203.0.113.9, 100.64.0.11"));
        assert_eq!(client_ip(loopback, &headers, false), loopback.ip());
        assert_eq!(client_ip(tailnet, &headers, true), tailnet.ip());
        assert_eq!(
            client_ip(loopback, &headers, true),
            "100.64.0.11".parse::<IpAddr>().unwrap()
        );
        headers.append("x-forwarded-for", header("fd7a:115c:a1e0::5"));
        assert_eq!(
            client_ip(loopback, &headers, true),
            "fd7a:115c:a1e0::5".parse::<IpAddr>().unwrap()
        );
        for bad in ["", "not-an-ip", "100.64.0.11, ", "unknown"] {
            let mut headers = HeaderMap::new();
            headers.insert("x-forwarded-for", header(bad));
            assert_eq!(client_ip(loopback, &headers, true), loopback.ip(), "{bad}");
        }
        assert_eq!(client_ip(loopback, &HeaderMap::new(), true), loopback.ip());
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", header("100.64.0.12:4321"));
        assert_eq!(
            client_ip(loopback, &headers, true),
            "100.64.0.12".parse::<IpAddr>().unwrap()
        );
        headers.insert("x-forwarded-for", header("::ffff:100.64.0.13"));
        assert_eq!(
            client_ip(loopback, &headers, true),
            "100.64.0.13".parse::<IpAddr>().unwrap()
        );
        let v6_loopback: SocketAddr = "[::1]:50000".parse().unwrap();
        assert_eq!(
            client_ip(v6_loopback, &headers, true),
            "100.64.0.13".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn trust_proxy_accepts_only_explicit_values() {
        assert_eq!(trust_proxy(None), Ok(false));
        assert_eq!(trust_proxy(Some("0")), Ok(false));
        assert_eq!(trust_proxy(Some("1")), Ok(true));
        assert!(trust_proxy(Some("true")).is_err());
    }

    #[test]
    fn parses_one_or_more_bind_addresses() {
        assert_eq!(
            parse_binds("127.0.0.1:8787").unwrap(),
            ["127.0.0.1:8787".parse::<SocketAddr>().unwrap()]
        );
        assert_eq!(
            parse_binds("100.64.0.10:8787, 127.0.0.1:8787,[::1]:8788,localhost:8789").unwrap(),
            [
                "100.64.0.10:8787".parse::<SocketAddr>().unwrap(),
                "127.0.0.1:8787".parse().unwrap(),
                "[::1]:8788".parse().unwrap(),
                "127.0.0.1:8789".parse().unwrap(),
            ]
        );
        for bad in [
            "",
            "0.0.0.0:8787",
            "192.168.1.2:8787",
            "127.0.0.1",
            "127.0.0.1:0",
            "127.0.0.1:8787,",
            "127.0.0.1:8787,127.0.0.1:8787",
        ] {
            assert!(parse_binds(bad).is_err(), "{bad}");
        }
    }
}
