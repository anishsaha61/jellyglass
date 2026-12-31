//! Checking, downloading and installing new versions of the app itself.

use super::*;
use crate::app::SelfUpdate;
use jellyglass_updates::{self as updates, judge};
use std::sync::atomic::AtomicBool;

pub(super) const APP_UPDATE: &str = "app_update";
/// The clock was wrong when the time of the next check was noted.
const TOO_FAR: i64 = 24 * 3_600_000;
const PROGRESS_STEP: u64 = 256 << 10;

pub(super) struct Updater {
    port: SelfUpdate,
    client: updates::Client,
    /// Of the newest download; older ones stop.
    cancel: Mutex<Arc<AtomicBool>>,
    /// Checked and ready, with its SHA-256.
    file: Mutex<Option<(std::path::PathBuf, String)>>,
}

impl Updater {
    pub fn new(port: SelfUpdate) -> Self {
        Self {
            client: updates::Client::new(port.source.clone()),
            port,
            cancel: Mutex::default(),
            file: Mutex::default(),
        }
    }

    pub fn installed(&self) -> updates::Package {
        self.port.installed.clone()
    }

    fn check(&self, generation: u64, not_before: i64) -> Msg {
        let at = now();
        let (result, retry_at) = if at < not_before && not_before < at + TOO_FAR {
            (Ok(Checked::NotDue), None)
        } else {
            match self.client.latest(&self.port.installed) {
                Ok(found) => (Ok(Checked::Asked(found)), None),
                Err(e) => {
                    log::warn!("no answer about updates: {e}");
                    let retry_at = e.retry_at;
                    (Err(e.into()), retry_at)
                }
            }
        };
        Msg::AppUpdateChecked {
            generation,
            result,
            retry_at,
            at: now(),
        }
    }

    fn download(
        &self,
        r: &updates::Release,
        cancel: &AtomicBool,
        progress: &mut dyn FnMut(u64),
    ) -> Result<(), AppError> {
        *lock(&self.file) = None;
        let (path, sha256) = self.client.download(r, &self.port.dir, cancel, progress)?;
        let apk = self.port.installer.inspect(&path).map_err(|e| {
            AppError::new(
                ErrorKind::ServerRefused,
                "Android can't read the published file. Nothing was installed.",
                e,
            )
        });
        let good = apk.and_then(|apk| Ok(judge(&self.port.installed, &apk, &r.version)?));
        if let Err(e) = good {
            log::error!("update {} refused: {}", r.version, e.detail);
            let _ = std::fs::remove_file(&path);
            return Err(e);
        }
        *lock(&self.file) = Some((path, sha256));
        Ok(())
    }
}

impl Runner {
    fn with_updater(self: &Arc<Self>, work: impl FnOnce(&Updater) -> Option<Msg> + Send + 'static) {
        let me = self.clone();
        self.updates.run(move |_| {
            if let Some(msg) = me.updater.as_ref().and_then(work) {
                me.inbox.push(msg);
            }
        });
    }

    pub(super) fn app_update(self: &Arc<Self>, effect: Effect) {
        let Some(u) = &self.updater else { return };
        match effect {
            Effect::CheckAppUpdate {
                generation,
                not_before,
            } => {
                // Not behind a download.
                let me = self.clone();
                self.api.run(move |_| {
                    if let Some(u) = &me.updater {
                        me.inbox.push(u.check(generation, not_before));
                    }
                });
            }
            Effect::CleanAppUpdates(keep) => self.with_updater(move |u| {
                updates::Client::clean(&u.port.dir, keep.as_ref());
                None
            }),
            Effect::DownloadAppUpdate {
                generation,
                release,
            } => {
                let cancel = Arc::new(AtomicBool::new(false));
                std::mem::replace(&mut *lock(&u.cancel), cancel.clone())
                    .store(true, Ordering::Relaxed);
                let inbox = self.inbox.clone();
                self.with_updater(move |u| {
                    let mut told = 0;
                    let result = u.download(&release, &cancel, &mut |done| {
                        if done.abs_diff(told) >= PROGRESS_STEP || done == release.size {
                            told = done;
                            inbox.push(Msg::AppUpdateProgress { generation, done });
                        }
                    });
                    Some(Msg::AppUpdateDownloaded { generation, result })
                });
            }
            Effect::CancelAppUpdate => {
                lock(&u.cancel).store(true, Ordering::Relaxed);
                u.port.installer.cancel();
            }
            Effect::InstallAppUpdate => {
                match lock(&u.file).clone().filter(|(path, _)| path.exists()) {
                    Some((path, sha256)) => u.port.installer.install(&path, &sha256),
                    // Android has emptied the cache.
                    None => self
                        .inbox
                        .push(Msg::AppInstall(InstallResult::Failed(AppError::new(
                            ErrorKind::NotFound,
                            "The downloaded update is gone. Download it again.",
                            "",
                        )))),
                }
            }
            Effect::AskInstallPermission => u.port.installer.ask_permission(),
            _ => {}
        }
    }
}
