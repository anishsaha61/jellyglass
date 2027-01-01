//! What the app and its interface ask of Android. Every call only posts to the main looper.

use crate::bridge::Bridge;
use jellyglass_app::{updates::Package, AppError, ErrorKind, InstallResult, Installer, Platform};
use jellyglass_ui::Host;
use std::{path::Path, sync::Arc};

pub struct Android {
    pub bridge: Arc<Bridge>,
}

impl Platform for Android {
    fn launch_player(&self, session_id: &str) -> Result<(), String> {
        if self.bridge.launch_player(session_id) {
            Ok(())
        } else {
            Err("no window to open the player from".into())
        }
    }

    fn player_ready(&self, session_id: &str) {
        self.bridge.player_ready(session_id);
    }

    fn close_player(&self, session_id: &str) {
        self.bridge.close_player(session_id);
    }

    /// A refusal by Android is reported by the service itself.
    fn start_download_service(&self) -> Result<(), String> {
        self.bridge.download_service(true);
        Ok(())
    }

    fn stop_download_service(&self) {
        self.bridge.download_service(false);
    }

    fn move_to_back(&self) {
        self.bridge.leave();
    }
}

impl Installer for Android {
    fn inspect(&self, apk: &Path) -> Result<Package, String> {
        let text = self.bridge.inspect_apk(&apk.to_string_lossy()).ok_or("not an APK with a valid signature")?;
        serde_json::from_str(&text).map_err(|e| e.to_string())
    }

    fn install(&self, apk: &Path, sha256: &str) {
        self.bridge.install_apk(&apk.to_string_lossy(), sha256);
    }

    fn cancel(&self) {
        self.bridge.cancel_install();
    }

    fn ask_permission(&self) {
        self.bridge.ask_install_permission();
    }
}

/// The numbers of `PackageInstaller.STATUS_...`, and from 100 on those of `SelfUpdate.kt`. `None` for
/// success, which this process does not live to see as a rule.
pub fn install_result(status: i32, detail: &str) -> Option<InstallResult> {
    let (kind, message) = match status {
        0 => return None,
        100 => return Some(InstallResult::NeedsPermission),
        3 => return Some(InstallResult::Declined),
        2 => (ErrorKind::Platform, "This phone blocked the update, e.g. Play Protect or a rule of your organisation."),
        5 => (ErrorKind::Platform, "Android refused the update because it conflicts with the installed app."),
        6 => (ErrorKind::StorageFull, "Not enough free space on this phone for the update."),
        7 => (ErrorKind::Unsupported, "This version doesn't run on this phone."),
        8 => (ErrorKind::Platform, "Android took too long to install the update."),
        101 => (ErrorKind::ServerRefused, "The downloaded file has changed on this phone. Nothing was installed."),
        102 => (ErrorKind::Platform, "The update couldn't be handed to Android. Is there enough free space?"),
        103 => (ErrorKind::Platform, "This phone has no page for that permission. Install the new version from the project's page on GitHub."),
        _ => (ErrorKind::Platform, "Android couldn't install the update."),
    };
    Some(InstallResult::Failed(AppError::new(kind, message, format!("status {status}: {detail}"))))
}

impl Host for Android {
    fn leave(&self) {
        self.bridge.leave();
    }

    fn clipboard(&self) -> Option<String> {
        self.bridge.clipboard()
    }

    fn open_url(&self, url: &str) {
        self.bridge.open_url(url);
    }
}
