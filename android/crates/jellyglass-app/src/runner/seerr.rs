//! Seerr calls.

use super::*;
use jellyglass_core::session::SEERR;
use jellyglass_seerr::{Client, Config, Connected};

#[derive(Serialize, Deserialize)]
struct SavedSeerr {
    url: String,
    api_key: String,
}

fn info(c: &Client) -> SeerrInfo {
    SeerrInfo {
        url: c.config().url().to_owned(),
        encrypted: c.config().is_encrypted(),
    }
}

fn not_set_up() -> AppError {
    AppError::new(ErrorKind::ServerRefused, "Seerr is not set up.", "")
}

impl Runner {
    pub fn seerr(&self) -> Option<Client> {
        lock(&self.seerr).clone()
    }

    fn use_seerr(&self, config: Config) -> SeerrInfo {
        redact::register(config.api_key());
        let client = Client::new(config);
        let info = info(&client);
        *lock(&self.seerr) = Some(client);
        info
    }

    pub(super) fn load_seerr(&self) -> Option<SeerrInfo> {
        let saved = self
            .secrets
            .load(SEERR)
            .and_then(|t| serde_json::from_str::<SavedSeerr>(&t).ok())?;
        let config = Config::new(&saved.url, &saved.api_key).ok()?;
        Some(self.use_seerr(config))
    }

    fn save_seerr(&self, url: &str, api_key: &str) -> Result<(Connected, SeerrInfo), AppError> {
        // The form does not show the saved key, so an empty field means "unchanged".
        let old = self.seerr().filter(|_| api_key.trim().is_empty());
        let config = Config::new(url, old.as_ref().map_or(api_key, |c| c.config().api_key()))?;
        redact::register(config.api_key());
        let test = Client::new(config.clone()).test()?;
        let saved = SavedSeerr {
            url: config.url().to_owned(),
            api_key: config.api_key().to_owned(),
        };
        let text = serde_json::to_string(&saved).map_err(|e| AppError::platform(e.to_string()))?;
        self.secrets.save(SEERR, &text).map_err(AppError::platform)?;
        Ok((test, self.use_seerr(config)))
    }

    /// Run `work` with the client of now, and send what it returns.
    fn with_seerr(
        self: &Arc<Self>,
        work: impl FnOnce(Result<Client, AppError>) -> Msg + Send + 'static,
    ) {
        let (me, client) = (self.clone(), self.seerr());
        self.discovery.run(move |_| {
            let msg = work(client.ok_or_else(not_set_up));
            me.inbox.push(msg);
        });
    }

    pub(super) fn run_seerr(self: &Arc<Self>, effect: Effect) {
        match effect {
            Effect::SaveSeerr {
                generation,
                url,
                api_key,
            } => {
                let me = self.clone();
                self.discovery.run(move |_| {
                    let result = me.save_seerr(&url, &api_key.0);
                    me.inbox.push(Msg::SeerrSaved {
                        generation,
                        result,
                        at: now(),
                    });
                });
            }
            Effect::ForgetSeerr => {
                *lock(&self.seerr) = None;
                self.with_store(|me, _| {
                    me.secrets.clear(SEERR);
                    None
                });
            }
            Effect::SeerrRow { generation, row } => self.with_seerr(move |c| {
                let result = c.and_then(|c| Ok(c.row(row)?));
                if let Err(e) = &result {
                    log::warn!("Seerr {}: {} {}", row.title(), e.message, e.detail);
                }
                Msg::SeerrRow {
                    generation,
                    row,
                    result,
                    at: now(),
                }
            }),
            Effect::SeerrTitle {
                generation,
                kind,
                id,
            } => self.with_seerr(move |c| {
                let result = c.and_then(|c| Ok(Box::new(c.details(kind, id)?)));
                Msg::SeerrLoaded {
                    generation,
                    kind,
                    id,
                    result,
                    at: now(),
                }
            }),
            Effect::SeerrExtra {
                generation,
                kind,
                id,
                part,
            } => self.with_seerr(move |c| {
                let result = c.and_then(|c| {
                    Ok(match part {
                        SeerrPart::Ratings => SeerrExtra::Ratings(c.ratings(kind, id)?),
                        SeerrPart::Recommended => {
                            SeerrExtra::Titles(c.recommendations(kind, id)?)
                        }
                        SeerrPart::Similar => SeerrExtra::Titles(c.similar(kind, id)?),
                        SeerrPart::Collection(n) => SeerrExtra::Collection(c.collection(n)?),
                    })
                });
                if let Err(e) = &result {
                    log::debug!("Seerr {part:?}: {}", e.message);
                }
                Msg::SeerrExtra {
                    generation,
                    kind,
                    id,
                    part,
                    result,
                    at: now(),
                }
            }),
            Effect::SeerrRequest {
                setup,
                kind,
                id,
                seasons,
            } => self.with_seerr(move |c| {
                let result = c.and_then(|c| Ok(c.request(kind, id, &seasons)?));
                Msg::SeerrRequested {
                    setup,
                    kind,
                    id,
                    result,
                }
            }),
            _ => {}
        }
    }
}
