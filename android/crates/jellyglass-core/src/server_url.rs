//! Server address handling and URL building.

use crate::{Error, Result};

/// Turn what the user typed into base URLs to try, best first. No trailing slash.
/// An explicit scheme is respected; otherwise https is tried before http.
pub fn candidates(input: &str) -> Result<Vec<String>> {
    let s = input.trim();
    let bad = || Error::InvalidUrl(input.trim().to_string());
    if s.is_empty() || s.chars().any(char::is_whitespace) {
        return Err(bad());
    }
    let (scheme, rest) = match s.split_once("://") {
        Some((sch, rest)) => match sch.to_ascii_lowercase().as_str() {
            "http" => (Some("http"), rest),
            "https" => (Some("https"), rest),
            _ => return Err(bad()),
        },
        None => (None, s),
    };
    // The web client's own address is what people copy from a browser.
    let rest = rest.split(['?', '#']).next().unwrap_or("");
    let rest = rest.trim_end_matches('/').trim_end_matches("/index.html");
    let rest = rest.strip_suffix("/web").unwrap_or(rest);
    let host = rest.split('/').next().unwrap_or("");
    if host.is_empty() || host.contains('@') || host.starts_with(':') {
        return Err(bad());
    }
    Ok(match scheme {
        Some(sch) => vec![format!("{sch}://{rest}")],
        None => vec![format!("https://{rest}"), format!("http://{rest}")],
    })
}

/// Percent-encode one query value or path segment.
pub fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// `base + path + ?query`, skipping empty values.
pub fn build(base: &str, path: &str, query: &[(&str, String)]) -> String {
    let mut url = format!("{}{}", base.trim_end_matches('/'), path);
    let mut sep = '?';
    for (k, v) in query.iter().filter(|(_, v)| !v.is_empty()) {
        url.push(sep);
        url.push_str(k);
        url.push('=');
        url.push_str(&encode(v));
        sep = '&';
    }
    url
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_scheme_is_kept() {
        assert_eq!(candidates(" https://192.168.0.111:18096/ ").unwrap(), ["https://192.168.0.111:18096"]);
        assert_eq!(candidates("HTTP://nas:8096/web/index.html#/home").unwrap(), ["http://nas:8096"]);
    }

    #[test]
    fn missing_scheme_tries_https_first() {
        assert_eq!(candidates("nas.local:8096/jellyfin/").unwrap(), ["https://nas.local:8096/jellyfin", "http://nas.local:8096/jellyfin"]);
    }

    #[test]
    fn rejects_nonsense() {
        for s in ["", "  ", "ftp://x", "https://", "my server", ":8096", "http://user:pw@host"] {
            assert!(candidates(s).is_err(), "{s:?} should be rejected");
        }
    }

    #[test]
    fn builds_encoded_queries() {
        assert_eq!(build("http://h/", "/Items", &[("a", "x y&z".into()), ("b", String::new()), ("c", "é".into())]), "http://h/Items?a=x%20y%26z&c=%C3%A9");
    }
}
