//! Facts about an installed app or an APK file, as Android reports them, and what follows from them.

use serde::Deserialize;

/// The application id of builds with the release key (`app/build.gradle.kts`).
pub const APP_ID: &str = "me.anishsaha.jellyglass";

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Package {
    pub package: String,
    pub version_name: String,
    pub version_code: i64,
    /// SHA-256 of the certificates of all current signers, hexadecimal.
    pub signers: Vec<String>,
}

/// Why this build cannot update itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unavailable {
    /// Built without the release key: every build has another key and Android refuses an update.
    ThrowawayKey,
}

pub fn unavailable(installed: &Package) -> Option<Unavailable> {
    (installed.package != APP_ID).then_some(Unavailable::ThrowawayKey)
}

/// Why a downloaded APK must not be installed. Android would refuse most of these too, but only
/// after asking the user, and with a message that explains nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    OtherApp,
    OtherSigner,
    /// Its versionCode is not higher.
    NotNewer,
    /// Not the version the release says it is.
    OtherVersion,
}

pub fn judge(installed: &Package, apk: &Package, version: &str) -> Result<(), Refusal> {
    let signers = |p: &Package| {
        let mut s: Vec<String> = p.signers.iter().map(|s| s.to_ascii_lowercase()).collect();
        s.sort();
        s.dedup();
        s
    };
    if apk.package != installed.package {
        Err(Refusal::OtherApp)
    } else if signers(apk).is_empty() || signers(apk) != signers(installed) {
        Err(Refusal::OtherSigner)
    } else if apk.version_code <= installed.version_code {
        Err(Refusal::NotNewer)
    } else if apk.version_name != version {
        Err(Refusal::OtherVersion)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package(id: &str, name: &str, code: i64, signers: &[&str]) -> Package {
        Package { package: id.into(), version_name: name.into(), version_code: code, signers: signers.iter().map(|s| s.to_string()).collect() }
    }

    #[test]
    fn only_a_newer_build_of_this_app_with_this_key() {
        let old = package(APP_ID, "1.0.0", 10, &["aa"]);
        let check = |p: Package| judge(&old, &p, "1.1.0");
        assert_eq!(check(package(APP_ID, "1.1.0", 11, &["AA"])), Ok(()));
        assert_eq!(check(package("other", "1.1.0", 11, &["aa"])), Err(Refusal::OtherApp));
        assert_eq!(check(package(APP_ID, "1.1.0", 11, &["bb"])), Err(Refusal::OtherSigner));
        assert_eq!(check(package(APP_ID, "1.1.0", 11, &["aa", "bb"])), Err(Refusal::OtherSigner));
        assert_eq!(check(package(APP_ID, "1.1.0", 11, &[])), Err(Refusal::OtherSigner));
        assert_eq!(check(package(APP_ID, "1.1.0", 10, &["aa"])), Err(Refusal::NotNewer));
        assert_eq!(check(package(APP_ID, "1.2.0", 11, &["aa"])), Err(Refusal::OtherVersion));
        let unsigned = package(APP_ID, "1.0.0", 10, &[]);
        assert_eq!(judge(&unsigned, &package(APP_ID, "1.1.0", 11, &[]), "1.1.0"), Err(Refusal::OtherSigner));
    }

    #[test]
    fn builds_with_a_throwaway_key() {
        assert_eq!(unavailable(&package(APP_ID, "1.0.0", 1, &["aa"])), None);
        assert_eq!(unavailable(&package("me.anishsaha.jellyglass.debug", "1.0.0", 1, &["aa"])), Some(Unavailable::ThrowawayKey));
    }
}
