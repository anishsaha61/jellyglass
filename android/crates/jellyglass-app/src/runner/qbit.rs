//! The qBittorrent client and its secrets.

use super::{now, Runner};
use crate::{
    app::lock,
    error::{AppError, ErrorKind},
    msg::{Msg, Secret},
    state::QbitInfo,
};
use jellyglass_core::{redact, session::QBITTORRENT};
use jellyglass_qbit::{Client, Config, Server, Session};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// All of it is in the Keystore-encrypted file, the session cookie included.
#[derive(Serialize, Deserialize)]
struct Saved {
    url: String,
    username: String,
    password: String,
    #[serde(default)]
    session: Session,
}

fn info(c: &Client) -> QbitInfo {
    let c = c.config();
    QbitInfo {
        url: c.url().to_owned(),
        username: c.username().to_owned(),
        encrypted: c.is_encrypted(),
    }
}

impl Runner {
    pub(super) fn load_qbit(&self) -> Option<QbitInfo> {
        let text = self.secrets.load(QBITTORRENT)?;
        let saved: Saved = serde_json::from_str(&text).ok()?;
        let config = Config::new(&saved.url, &saved.username, &saved.password).ok()?;
        let client = Client::new(config, saved.session);
        hide(&client);
        let info = info(&client);
        *lock(&self.qbit) = Some(client);
        Some(info)
    }

    /// Run `work` in order with the client of that moment, and send what it returns.
    pub(super) fn with_qbit(
        self: &Arc<Self>,
        work: impl FnOnce(Result<&Client, AppError>) -> Msg + Send + 'static,
    ) {
        let me = self.clone();
        self.torrents.run(move |_| {
            let client = lock(&me.qbit).clone();
            let before = client.as_ref().map(Client::session);
            let not_set_up =
                || AppError::new(ErrorKind::ServerRefused, "qBittorrent is not set up.", "");
            let msg = work(client.as_ref().ok_or_else(not_set_up));
            if let Some(c) = client.filter(|c| Some(c.session()) != before) {
                me.keep_session(c);
            }
            me.inbox.push(msg);
        });
    }

    /// A new cookie, or the news that the password is wrong.
    fn keep_session(self: &Arc<Self>, c: Client) {
        hide(&c);
        self.with_store(move |me, _| {
            // Not if the user signed out or changed the server meanwhile.
            if lock(&me.qbit).as_ref().is_some_and(|now| now.is(&c)) {
                if let Err(e) = me.store_qbit(&c) {
                    log::warn!("qBittorrent session not saved: {}", e.detail);
                }
            }
            None
        });
    }

    fn store_qbit(&self, c: &Client) -> Result<(), AppError> {
        let saved = Saved {
            url: c.config().url().to_owned(),
            username: c.config().username().to_owned(),
            password: c.config().password().to_owned(),
            session: c.session(),
        };
        let text = serde_json::to_string(&saved).map_err(|e| AppError::platform(e.to_string()))?;
        self.secrets
            .save(QBITTORRENT, &text)
            .map_err(AppError::platform)
    }

    pub(super) fn save_qbit(
        self: &Arc<Self>,
        generation: u64,
        url: String,
        username: String,
        password: Secret,
    ) {
        let me = self.clone();
        self.torrents.run(move |_| {
            let result = me.try_qbit(&url, &username, &password.0);
            me.inbox.push(Msg::QbitSaved {
                generation,
                result,
                at: now(),
            });
        });
    }

    fn try_qbit(
        &self,
        url: &str,
        username: &str,
        password: &str,
    ) -> Result<(Server, QbitInfo), AppError> {
        // The form does not show the saved password, so an empty field means "unchanged".
        let old = lock(&self.qbit).clone().filter(|_| password.is_empty());
        let password = old.as_ref().map_or(password, |c| c.config().password());
        let client = Client::new(Config::new(url, username, password)?, Session::default());
        hide(&client);
        let server = client.test()?;
        hide(&client);
        self.store_qbit(&client)?;
        let info = info(&client);
        *lock(&self.qbit) = Some(client);
        Ok((server, info))
    }

    pub(super) fn forget_qbit(self: &Arc<Self>) {
        let old = lock(&self.qbit).take();
        self.with_store(|me, _| {
            me.secrets.clear(QBITTORRENT);
            None
        });
        let me = self.clone();
        // A test that was still running may have saved what it was given.
        self.torrents.run(move |_| {
            let late = lock(&me.qbit).take();
            if late.is_some() {
                me.secrets.clear(QBITTORRENT);
            }
            for c in old.into_iter().chain(late) {
                if let Err(e) = c.logout() {
                    log::info!("qBittorrent was not told about the sign-out: {e}");
                }
            }
        });
    }
}

/// Keep its secrets out of the log, whatever happens.
fn hide(c: &Client) {
    redact::register(c.config().password());
    c.session().secrets().for_each(redact::register);
}
