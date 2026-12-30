//! Display formatting.

/// 1536 -> "1.5 KB".
pub fn bytes(n: u64) -> String {
    if n < 1024 {
        return format!("{n} B");
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut v = n as f64 / 1024.0;
    let mut i = 0;
    while v >= 1024.0 && i < units.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if v >= 100.0 {
        format!("{v:.0} {}", units[i])
    } else {
        format!("{v:.1} {}", units[i])
    }
}

/// "00:12:34" -> "12m", "1.02:03:04" -> "1d 2h". Unrecognised input is returned unchanged.
pub fn time_left(s: &str) -> String {
    let parse = || {
        let (days, rest) = match s.split_once('.') {
            Some((d, rest)) if !d.contains(':') => (d.parse::<u64>().ok()?, rest),
            _ => (0, s),
        };
        let mut it = rest.split(':');
        let h: u64 = it.next()?.parse().ok()?;
        let m: u64 = it.next()?.parse().ok()?;
        let sec: u64 = it.next()?.split('.').next()?.parse().ok()?;
        Some(if days > 0 {
            format!("{days}d {h}h")
        } else if h > 0 {
            format!("{h}h {m}m")
        } else if m > 0 {
            format!("{m}m")
        } else {
            format!("{sec}s")
        })
    };
    parse().unwrap_or_else(|| s.to_string())
}

/// "45 min", "5 h", "12 d", "7 mo", "3.2 y".
pub fn age(minutes: f64) -> String {
    if !minutes.is_finite() {
        return String::new();
    }
    if minutes < 1.0 {
        return "just now".into();
    }
    if minutes < 60.0 {
        return format!("{} min", minutes.round());
    }
    let h = minutes / 60.0;
    if h < 48.0 {
        return format!("{} h", h.round());
    }
    let d = h / 24.0;
    if d < 60.0 {
        format!("{} d", d.round())
    } else if d < 730.0 {
        format!("{} mo", (d / 30.4).round())
    } else {
        format!("{:.1} y", d / 365.0)
    }
}
