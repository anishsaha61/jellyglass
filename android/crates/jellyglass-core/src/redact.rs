//! Keeps secrets out of logs and copied diagnostics. Every log line goes through [`redact`].

use std::sync::RwLock;

static SECRETS: RwLock<Vec<String>> = RwLock::new(Vec::new());
const MASK: &str = "***";

/// Register a token, API key or password so it is masked wherever it shows up.
pub fn register(secret: &str) {
    if secret.len() < 4 {
        return; // would mask ordinary text
    }
    let mut known = SECRETS.write().unwrap_or_else(|e| e.into_inner());
    if !known.iter().any(|s| s == secret) {
        known.push(secret.to_owned());
    }
}

pub fn redact(line: &str) -> String {
    let mut out = line.to_owned();
    for s in SECRETS.read().unwrap_or_else(|e| e.into_inner()).iter() {
        out = out.replace(s.as_str(), MASK);
    }
    // Unregistered ones, by shape: query parameters, auth header fields, header lines.
    for (key, ends) in [("apikey=", "&\"' \t"), ("api_key=", "&\"' \t"), ("token=\"", "\""), ("x-api-key:", "\r\n,}"), ("x-api-key\": \"", "\""), ("bearer ", " \"\r\n")] {
        out = mask_after(&out, key, ends);
    }
    out
}

fn mask_after(line: &str, key: &str, ends: &str) -> String {
    // ASCII lowercasing keeps byte offsets valid.
    let lower = line.to_ascii_lowercase();
    let mut out = String::with_capacity(line.len());
    let mut at = 0;
    while let Some(i) = lower[at..].find(key) {
        let from = at + i + key.len();
        let to = line[from..].find(|c| ends.contains(c)).map_or(line.len(), |n| from + n);
        out.push_str(&line[at..from]);
        out.push_str(MASK);
        at = to;
    }
    out.push_str(&line[at..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_known_and_shaped_secrets() {
        register("s3cr3t-value");
        let cases = [
            ("GET http://h/x?ApiKey=abc123&y=1", "GET http://h/x?ApiKey=***&y=1"),
            ("MediaBrowser Client=\"J\", Token=\"abc\", x", "MediaBrowser Client=\"J\", Token=\"***\", x"),
            ("X-Api-Key: 0011aa", "X-Api-Key:***"),
            ("oops s3cr3t-value é", "oops *** é"),
            ("nothing here", "nothing here"),
        ];
        for (input, want) in cases {
            assert_eq!(redact(input), want);
        }
    }
}
