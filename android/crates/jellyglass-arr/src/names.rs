//! Naming Sonarr things: the series behind a release title, episode codes and ranges, and the
//! "5 missing · S01E03-E07" summary. Port of the web app's `sonarrNames.ts`.

fn is_sep(b: u8) -> bool {
    b.is_ascii_whitespace() || matches!(b, b'.' | b'_' | b'-')
}

fn digits(b: &[u8], from: usize) -> usize {
    b.get(from..)
        .unwrap_or_default()
        .iter()
        .take_while(|c| c.is_ascii_digit())
        .count()
}

fn number(b: &[u8]) -> i64 {
    b.iter().fold(0, |n, d| n * 10 + i64::from(d - b'0'))
}

/// Length of "season[ ._]?" followed by a digit at `i`.
fn season_word(b: &[u8], i: usize) -> Option<usize> {
    let word = b.get(i..i + 6)?;
    if !word.eq_ignore_ascii_case(b"season") {
        return None;
    }
    let mut j = i + 6;
    if b.get(j)
        .is_some_and(|c| c.is_ascii_whitespace() || matches!(c, b'.' | b'_'))
    {
        j += 1;
    }
    (digits(b, j) > 0).then_some(j - i)
}

/// `Sxx` at `i` followed by an episode, a separator or the end. Returns the season.
fn season_token(b: &[u8], i: usize) -> Option<i64> {
    if !b.get(i)?.eq_ignore_ascii_case(&b's') {
        return None;
    }
    let n = digits(b, i + 1);
    if !(1..=2).contains(&n) {
        return None;
    }
    let after = i + 1 + n;
    let ok = match b.get(after) {
        None => true,
        Some(c) if c.eq_ignore_ascii_case(&b'e') => digits(b, after + 1) > 0,
        Some(c) => is_sep(*c),
    };
    ok.then(|| number(&b[i + 1..after]))
}

/// `1x03` at `i`.
fn cross_token(b: &[u8], i: usize) -> bool {
    let n = digits(b, i);
    (1..=2).contains(&n)
        && b.get(i + n).is_some_and(|c| c.eq_ignore_ascii_case(&b'x'))
        && digits(b, i + n + 1) > 0
}

/// "Orbital.Station.S02E04.1080p" -> "Orbital Station"; `None` without a season/episode marker.
pub fn series_from_release(release: &str) -> Option<String> {
    let s = release.trim();
    let b = s.as_bytes();
    let cut = (0..b.len()).find(|&i| {
        // `i` is the start of the separator run before the marker.
        if !is_sep(b[i]) {
            return false;
        }
        let j = i + b[i..].iter().take_while(|c| is_sep(**c)).count();
        season_token(b, j).is_some() || cross_token(b, j) || season_word(b, j).is_some()
    })?;
    // `cut` indexes an ASCII separator, so it is a char boundary.
    let spaced = s[..cut].replace(['.', '_'], " ");
    let mut name = spaced.trim_end();
    if let Some(stripped) = name.strip_suffix('-') {
        if stripped.ends_with(char::is_whitespace) {
            name = stripped;
        }
    }
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    (!name.is_empty()).then_some(name)
}

/// Season of "...S01E03..." or of a season pack "...S01..." / "Season 1".
pub fn season_from_release(release: &str) -> Option<i64> {
    let b = release.as_bytes();
    (0..b.len()).find_map(|i| {
        if (i == 0 || is_sep(b[i - 1])) && season_token(b, i).is_some() {
            return season_token(b, i);
        }
        let len = season_word(b, i)?;
        let n = digits(b, i + len).min(2);
        Some(number(&b[i + len..i + len + n]))
    })
}

/// "S01E01E02E03" / "S01E01-E03" / "S01E01-03" -> "S01E01-E03"; `None` for a single episode.
pub fn multi_episode_label(release: &str) -> Option<String> {
    let b = release.as_bytes();
    (0..b.len()).find_map(|i| {
        if !b[i].eq_ignore_ascii_case(&b's') {
            return None;
        }
        let sn = digits(b, i + 1);
        if !(1..=2).contains(&sn) {
            return None;
        }
        let season = number(&b[i + 1..i + 1 + sn]);
        let mut pos = i + 1 + sn;
        let mut eps = Vec::new();
        loop {
            // [separator] E nn
            let mut p = pos;
            if b.get(p).is_some_and(|c| is_sep(*c)) {
                p += 1;
            }
            if !b.get(p).is_some_and(|c| c.eq_ignore_ascii_case(&b'e')) {
                break;
            }
            let n = digits(b, p + 1).min(3);
            if n == 0 {
                break;
            }
            eps.push(number(&b[p + 1..p + 1 + n]));
            pos = p + 1 + n;
        }
        // "E01-03": a bare range end (not "-1080p").
        if eps.len() == 1 && b.get(pos) == Some(&b'-') {
            let n = digits(b, pos + 1);
            let followed = b.get(pos + 1 + n).is_some_and(|c| c.is_ascii_alphabetic());
            if (1..=3).contains(&n) && !followed {
                eps.push(number(&b[pos + 1..pos + 1 + n]));
            }
        }
        let (first, last) = (*eps.first()?, *eps.last()?);
        (eps.len() >= 2 && first != last).then(|| format!("S{season:02}E{first:02}-E{last:02}"))
    })
}

/// "S01E03", or "" when either number is unknown.
pub fn episode_code(season: Option<i64>, episode: Option<i64>) -> String {
    match (season, episode) {
        (Some(s), Some(e)) => format!("S{s:02}E{e:02}"),
        _ => String::new(),
    }
}

/// [1,2,3,5] -> [(1,3),(5,5)]
pub fn compress_ranges(nums: &[i64]) -> Vec<(i64, i64)> {
    let mut sorted = nums.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let mut out: Vec<(i64, i64)> = Vec::new();
    for n in sorted {
        match out.last_mut() {
            Some(last) if n == last.1 + 1 => last.1 = n,
            _ => out.push((n, n)),
        }
    }
    out
}

/// "5 missing · S01E03-E07" (one season, at most 2 ranges), else "12 missing · Seasons 1-2".
pub fn missing_summary(episodes: &[(Option<i64>, Option<i64>)]) -> String {
    let mut by_season = std::collections::BTreeMap::<i64, Vec<i64>>::new();
    for (s, e) in episodes {
        if let (Some(s), Some(e)) = (s, e) {
            by_season.entry(*s).or_default().push(*e);
        }
    }
    let count = format!("{} missing", episodes.len());
    if by_season.is_empty() {
        return count;
    }
    let mut parts = Vec::new();
    for (s, eps) in &by_season {
        for (a, b) in compress_ranges(eps) {
            let code = episode_code(Some(*s), Some(a));
            parts.push(if a == b {
                code
            } else {
                format!("{code}-E{b:02}")
            });
        }
    }
    let seasons: Vec<i64> = by_season.keys().copied().collect();
    if seasons.len() == 1 && parts.len() <= 2 {
        return format!("{count} · {}", parts.join(", "));
    }
    let ranges = compress_ranges(&seasons)
        .into_iter()
        .map(|(a, b)| {
            if a == b {
                a.to_string()
            } else {
                format!("{a}-{b}")
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let word = if seasons.len() == 1 {
        "Season"
    } else {
        "Seasons"
    };
    format!("{count} · {word} {ranges}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_names() {
        let s = |r| series_from_release(r);
        assert_eq!(
            s("Orbital.Station.S02E04.1080p.WEB-MOCK").as_deref(),
            Some("Orbital Station")
        );
        assert_eq!(s("The_Show - S01 - 1080p").as_deref(), Some("The Show"));
        assert_eq!(s("Show 1x03 HDTV").as_deref(), Some("Show"));
        assert_eq!(s("Show.Season.2.BluRay").as_deref(), Some("Show"));
        assert_eq!(s("Pokémon.S01E01").as_deref(), Some("Pokémon"));
        assert_eq!(s("Some.Movie.2009.1080p"), None);
        assert_eq!(season_from_release("Show.S03.1080p"), Some(3));
        assert_eq!(season_from_release("Show Season 12 Complete"), Some(12));
        assert_eq!(season_from_release("DTS.Show.1080p"), None);
    }

    #[test]
    fn multi_episode() {
        for r in ["X.S01E01E02E03.720p", "X.S01E01-E03", "X.S01E01-03.1080p"] {
            assert_eq!(multi_episode_label(r).as_deref(), Some("S01E01-E03"), "{r}");
        }
        for r in [
            "X.S01E05.720p",
            "X.S01E05-720p",
            "X.S01E05-1080p",
            "X.S01.720p",
        ] {
            assert_eq!(multi_episode_label(r), None, "{r}");
        }
    }

    #[test]
    fn summaries() {
        let eps = |v: &[(i64, i64)]| {
            v.iter()
                .map(|(s, e)| (Some(*s), Some(*e)))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            missing_summary(&eps(&[(1, 3), (1, 4), (1, 5), (1, 6), (1, 7)])),
            "5 missing · S01E03-E07"
        );
        assert_eq!(
            missing_summary(&eps(&[(1, 1), (2, 1)])),
            "2 missing · Seasons 1-2"
        );
        assert_eq!(
            missing_summary(&eps(&[(1, 1), (3, 1)])),
            "2 missing · Seasons 1, 3"
        );
        assert_eq!(
            missing_summary(&eps(&[(2, 1), (2, 3), (2, 5)])),
            "3 missing · Season 2"
        );
    }
}
