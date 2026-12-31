//! Reading GitHub's list of releases.

use crate::Package;
use semver::Version;
use serde::{Deserialize, Serialize};

const TAG: &str = "android-v";
const APK: &str = "jellyglass.apk";
const CHECKSUM: &str = "jellyglass.apk.sha256";
/// Far above any build so far (26 MB); keeps a wrong file from filling the phone.
const MAX_APK: u64 = 300 << 20;
/// Notes are shown on a phone and kept in the settings.
const MAX_NOTES: usize = 20_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Release {
    /// "X.Y.Z"
    pub version: String,
    /// Markdown, without the technical part at the end.
    pub notes: String,
    /// The APK's versionCode, if the release names it.
    pub build: Option<i64>,
    pub size: u64,
    pub apk_url: String,
    pub checksum_url: String,
    /// GitHub's own SHA-256 of the APK, if it gave one.
    pub digest: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct Entry {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    body: Option<String>,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    browser_download_url: String,
    digest: Option<String>,
    state: Option<String>,
}

/// "1.2.3" and nothing else: the tags of releases have no suffixes.
fn plain(version: &str) -> Option<Version> {
    Version::parse(version).ok().filter(|v| v.pre.is_empty() && v.build.is_empty())
}

impl Release {
    fn from_entry(e: Entry) -> Option<Self> {
        let version = e.tag_name.strip_prefix(TAG).filter(|_| !e.draft && !e.prerelease)?;
        plain(version)?;
        let find = |name: &str| e.assets.iter().find(|a| a.name == name && a.state.as_deref().unwrap_or("uploaded") == "uploaded");
        let (Some(apk), Some(checksum)) = (find(APK), find(CHECKSUM)) else {
            log::warn!("release {version} lacks its files");
            return None;
        };
        if apk.size == 0 || apk.size > MAX_APK {
            log::warn!("release {version}: unlikely size {}", apk.size);
            return None;
        }
        let body = e.body.unwrap_or_default().replace("\r\n", "\n");
        // release.sh puts this below the changelog.
        let (notes, technical) = body.rsplit_once("\n---\n").unwrap_or((&body, &body));
        Some(Self {
            version: version.to_owned(),
            notes: notes.trim().chars().take(MAX_NOTES).collect(),
            build: build(technical),
            size: apk.size,
            apk_url: apk.browser_download_url.clone(),
            checksum_url: checksum.browser_download_url.clone(),
            digest: apk.digest.as_deref().and_then(|d| d.strip_prefix("sha256:")).map(str::to_ascii_lowercase),
        })
    }

    /// Whether Android would take it as an update of what is installed. Test builds are called
    /// 0.0.0-dev.N, which every release is above; but a release built before them has a lower
    /// versionCode, and Android refuses that.
    pub fn updates(&self, installed: &Package) -> bool {
        let Some(new) = plain(&self.version) else { return false };
        // An unreadable name is no reason to never update again; the versionCode still decides.
        let newer = Version::parse(&installed.version_name).map_or(true, |old| new.cmp_precedence(&old).is_gt());
        newer && self.build.is_none_or(|b| b > installed.version_code)
    }
}

fn build(text: &str) -> Option<i64> {
    let (_, rest) = text.rsplit_once("(build ")?;
    rest.split_once(')')?.0.parse().ok()
}

/// The highest version that updates `installed`. The order of the list means nothing.
pub fn newest(releases: impl IntoIterator<Item = Release>, installed: &Package) -> Option<Release> {
    releases.into_iter().filter(|r| r.updates(installed)).max_by_key(|r| plain(&r.version))
}

/// Unreadable entries are left out, so that one of another kind cannot block all updates.
pub(crate) fn parse(json: Vec<serde_json::Value>) -> Vec<Release> {
    json.into_iter().filter_map(|v| Release::from_entry(serde_json::from_value(v).ok()?)).collect()
}

/// Reads the output of `sha256sum jellyglass.apk`.
pub(crate) fn checksum(text: &str) -> Option<String> {
    let mut words = text.lines().next()?.split_whitespace();
    let (hash, name) = (words.next()?, words.next()?);
    let good = hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) && name.trim_start_matches('*') == APK;
    good.then(|| hash.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn entry(tag: &str, body: &str) -> Value {
        let asset = |name: &str, size: u64| json!({ "name": name, "size": size, "state": "uploaded", "digest": "sha256:AB", "browser_download_url": format!("https://github.com/{tag}/{name}") });
        json!({ "tag_name": tag, "draft": false, "prerelease": false, "body": body, "assets": [asset(APK, 5), asset(CHECKSUM, 80)] })
    }

    fn installed(name: &str, code: i64) -> Package {
        Package { version_name: name.into(), version_code: code, ..Default::default() }
    }

    fn pick(list: Vec<Value>, name: &str, code: i64) -> Option<String> {
        newest(parse(list), &installed(name, code)).map(|r| r.version)
    }

    fn with(tag: &str, key: &str, value: Value) -> Value {
        let mut e = entry(tag, "");
        e[key] = value;
        e
    }

    #[test]
    fn versions_are_numbers_not_text() {
        let list = || vec![entry("android-v0.9.0", ""), entry("android-v0.10.0", ""), entry("android-v0.2.9", "")];
        assert_eq!(pick(list(), "0.9.0", 1).as_deref(), Some("0.10.0"));
        assert_eq!(pick(list(), "0.10.0", 1), None);
        assert_eq!(pick(list(), "1.0.0", 1), None);
        // A test build is below every release, a candidate below its own release only.
        assert_eq!(pick(list(), "0.0.0-dev.41", 1).as_deref(), Some("0.10.0"));
        assert_eq!(pick(list(), "0.10.0-rc.1", 1).as_deref(), Some("0.10.0"));
        assert_eq!(pick(list(), "nonsense", 1).as_deref(), Some("0.10.0"));
    }

    #[test]
    fn a_release_older_than_the_installed_test_build_is_not_offered() {
        let list = || vec![entry("android-v0.1.0", "- New\n\n---\nInstall it. Built from abc (build 50).\n\nSHA-256: `x`")];
        assert_eq!(pick(list(), "0.0.0-dev.49", 49).as_deref(), Some("0.1.0"));
        assert_eq!(pick(list(), "0.0.0-dev.50", 50), None);
        assert_eq!(pick(list(), "0.0.0-dev.60", 60), None);
    }

    #[test]
    fn ignores_everything_that_is_not_an_android_release() {
        let list = vec![
            entry("android-latest", ""),
            entry("v9.9.9", ""),
            entry("pwa-v9.9.9", ""),
            entry("android-v9.9", ""),
            entry("android-v9.9.9-rc.1", ""),
            entry("android-v09.9.9", ""),
            with("android-v9.0.0", "prerelease", true.into()),
            with("android-v9.0.1", "draft", true.into()),
            with("android-v9.0.2", "assets", json!([])),
            json!({ "message": "something else" }),
            json!(null),
        ];
        assert_eq!(pick(list, "0.0.1", 1), None);
        let mut half = entry("android-v9.0.3", "");
        half["assets"][0]["state"] = "starter".into();
        let mut huge = entry("android-v9.0.4", "");
        huge["assets"][0]["size"] = (1u64 << 40).into();
        assert_eq!(pick(vec![half, huge], "0.0.1", 1), None);
    }

    #[test]
    fn reads_what_release_sh_writes() {
        let r = parse(vec![entry("android-v1.2.3", "### Added\r\n- One\r\n\r\n---\r\nInstall `jellyglass.apk`. Built from abc (build 77).\r\n\r\nSHA-256: `f`\r\n")]).remove(0);
        assert_eq!((r.notes.as_str(), r.build, r.size, r.digest.as_deref()), ("### Added\n- One", Some(77), 5, Some("ab")));
        assert_eq!(parse(vec![with("android-v1.0.0", "body", Value::Null)])[0].build, None);
    }

    #[test]
    fn checksum_files() {
        let h = "ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        assert_eq!(checksum(&format!("{h}  jellyglass.apk\n")), Some(h.to_ascii_lowercase()));
        assert_eq!(checksum(&format!("{h} *jellyglass.apk")), Some(h.to_ascii_lowercase()));
        for bad in ["", h, &format!("{h}  other.apk"), &format!("{}  jellyglass.apk", &h[1..]), "<html> jellyglass.apk"] {
            assert_eq!(checksum(bad), None, "{bad}");
        }
    }
}
