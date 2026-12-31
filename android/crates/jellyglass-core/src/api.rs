//! Blocking Jellyfin API client.

use crate::{
    details::{self, Segment},
    http,
    models::*,
    server_url::{build, candidates, encode},
    session::Session,
    Error, Result,
};
use serde::{de::DeserializeOwned, Serialize};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

pub const CLIENT_NAME: &str = "Jellyglass Android";

#[derive(Debug, Clone)]
pub struct DeviceInfo {
    /// Shown in the Jellyfin dashboard, e.g. "Pixel 8".
    pub name: String,
    /// Stable per install; Jellyfin allows one session per device id.
    pub id: String,
    pub version: String,
}

/// Cheap to clone; share it between worker threads. No `Debug`: it holds the token.
#[derive(Clone)]
pub struct Client {
    agent: ureq::Agent,
    device: Arc<DeviceInfo>,
    session: Option<Arc<Session>>,
    /// Shared by all clones: whether poster lists ask for stream data.
    quality: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Default)]
pub struct ItemsQuery {
    pub parent_id: Option<String>,
    pub types: &'static str,
    pub sort_by: &'static str,
    pub descending: bool,
    pub search: Option<String>,
    pub start: usize,
    pub limit: usize,
}

const LIST_FIELDS: &str = "PrimaryImageAspectRatio";
/// For the large cards on the home page, which also show what a title is about.
const HOME_FIELDS: &str = "PrimaryImageAspectRatio,Overview,Genres";
const DETAIL_FIELDS: &str = "Overview,Genres,People,Taglines,MediaSources,MediaStreams,ChildCount,Chapters,Trickplay";
/// Added for the quality labels. Much lighter than `MediaSources`, but still every stream of every
/// film, so it is only asked for where posters are shown, and only while labels are on.
const QUALITY_FIELD: &str = ",MediaStreams";
const LIST_IMAGES: &str = "Primary,Backdrop,Thumb,Logo";

impl Client {
    pub fn new(device: DeviceInfo) -> Self {
        let agent = http::agent(&format!("JellyglassAndroid/{}", device.version), Some(Duration::from_secs(30)));
        Self { agent, device: Arc::new(device), session: None, quality: Arc::new(AtomicBool::new(true)) }
    }

    pub fn with_session(&self, session: Session) -> Self {
        Self { session: Some(Arc::new(session)), ..self.clone() }
    }

    pub fn signed_out(&self) -> Self {
        Self { session: None, ..self.clone() }
    }

    pub fn set_quality_labels(&self, on: bool) {
        self.quality.store(on, Ordering::Relaxed);
    }

    pub fn session(&self) -> Option<&Session> {
        self.session.as_deref()
    }

    pub fn agent(&self) -> &ureq::Agent {
        &self.agent
    }

    /// Value of the `Authorization` header; also handed to the video player.
    pub fn auth_header(&self) -> String {
        // Header values must stay ASCII and unquoted; Jellyfin percent-decodes them.
        let mut h = format!(
            "MediaBrowser Client=\"{}\", Device=\"{}\", DeviceId=\"{}\", Version=\"{}\"",
            encode(CLIENT_NAME),
            encode(&self.device.name),
            encode(&self.device.id),
            encode(&self.device.version)
        );
        if let Some(s) = &self.session {
            h.push_str(&format!(", Token=\"{}\"", s.token));
        }
        h
    }

    pub(crate) fn base(&self) -> Result<&str> {
        self.session.as_ref().map(|s| s.server_url.as_str()).ok_or(Error::Unauthorized)
    }

    fn user(&self) -> String {
        self.session.as_ref().map(|s| s.user_id.clone()).unwrap_or_default()
    }

    fn check(res: std::result::Result<ureq::http::Response<ureq::Body>, ureq::Error>, path: &str) -> Result<ureq::http::Response<ureq::Body>> {
        let res = res.map_err(Error::from_ureq)?;
        match res.status().as_u16() {
            200..=299 => Ok(res),
            401 => Err(Error::Unauthorized),
            status => Err(Error::Http { status, path: path.to_string() }),
        }
    }

    fn decode<T: DeserializeOwned>(mut res: ureq::http::Response<ureq::Body>) -> Result<T> {
        let bytes = res.body_mut().with_config().limit(64 << 20).read_to_vec().map_err(Error::from_ureq)?;
        serde_json::from_slice(&bytes).map_err(|e| Error::Decode(e.to_string()))
    }

    fn get_from<T: DeserializeOwned>(&self, base: &str, path: &str, query: &[(&str, String)]) -> Result<T> {
        let res = self.agent.get(build(base, path, query)).header("Authorization", self.auth_header()).header("Accept", "application/json").call();
        Self::decode(Self::check(res, path)?)
    }

    fn get<T: DeserializeOwned>(&self, path: &str, query: &[(&str, String)]) -> Result<T> {
        self.get_from(self.base()?, path, query)
    }

    fn post(&self, base: &str, path: &str, query: &[(&str, String)], body: &impl Serialize) -> Result<ureq::http::Response<ureq::Body>> {
        let res = self.agent.post(build(base, path, query)).header("Authorization", self.auth_header()).send_json(body);
        Self::check(res, path)
    }

    pub(crate) fn post_empty(&self, path: &str, body: &impl Serialize) -> Result<()> {
        self.post(self.base()?, path, &[], body).map(|_| ())
    }

    /// Raw GET with auth, for images.
    pub(crate) fn get_bytes(&self, url: &str) -> Result<Vec<u8>> {
        let res = self.agent.get(url).header("Authorization", self.auth_header()).call();
        let mut res = Self::check(res, "image")?;
        res.body_mut().with_config().limit(32 << 20).read_to_vec().map_err(Error::from_ureq)
    }

    // ---- connecting -----------------------------------------------------------------------------

    /// Find a Jellyfin server at what the user typed. Returns the working base URL.
    pub fn discover(&self, input: &str) -> Result<(String, PublicInfo)> {
        let mut first: Option<Error> = None;
        for base in candidates(input)? {
            match self.get_from::<PublicInfo>(&base, "/System/Info/Public", &[]) {
                Ok(info) if !info.version.is_empty() => return Ok((base, info)),
                Ok(_) => first = first.or(Some(Error::Decode("no version".into()))),
                // Never go on to plain http here: the password would then travel unencrypted.
                Err(e @ Error::Certificate(_)) => return Err(e),
                Err(e) => match first {
                    None => first = Some(e),
                    Some(Error::Network(_)) if !matches!(e, Error::Network(_)) => first = Some(e),
                    _ => {}
                },
            }
        }
        Err(first.unwrap_or_else(|| Error::InvalidUrl(input.into())))
    }

    pub fn login(&self, base: &str, server_name: &str, user: &str, password: &str) -> Result<Session> {
        #[derive(Serialize)]
        #[serde(rename_all = "PascalCase")]
        struct Body<'a> {
            username: &'a str,
            pw: &'a str,
        }
        let res = self.signed_out().post(base, "/Users/AuthenticateByName", &[], &Body { username: user, pw: password })?;
        let auth: AuthResult = Self::decode(res)?;
        if auth.access_token.is_empty() {
            return Err(Error::Decode("no access token".into()));
        }
        Ok(Session { server_url: base.into(), server_name: server_name.into(), user_id: auth.user.id, user_name: auth.user.name, token: auth.access_token })
    }

    pub fn logout(&self) -> Result<()> {
        self.post(self.base()?, "/Sessions/Logout", &[], &serde_json::json!({})).map(|_| ())
    }

    // ---- browsing -------------------------------------------------------------------------------

    fn list_query(&self, limit: usize) -> Vec<(&'static str, String)> {
        vec![
            ("userId", self.user()),
            ("limit", limit.to_string()),
            ("fields", LIST_FIELDS.into()),
            ("enableImageTypes", LIST_IMAGES.into()),
            ("imageTypeLimit", "1".into()),
        ]
    }

    /// For lists that are shown as posters or cards.
    fn poster_query(&self, limit: usize) -> Vec<(&'static str, String)> {
        self.fields_for_posters(self.list_query(limit), LIST_FIELDS)
    }

    fn home_query(&self, limit: usize) -> Vec<(&'static str, String)> {
        self.fields_for_posters(self.list_query(limit), HOME_FIELDS)
    }

    fn fields_for_posters(&self, mut q: Vec<(&'static str, String)>, fields: &str) -> Vec<(&'static str, String)> {
        let quality = if self.quality.load(Ordering::Relaxed) { QUALITY_FIELD } else { "" };
        q.retain(|(k, _)| *k != "fields");
        q.push(("fields", format!("{fields}{quality}")));
        q
    }

    /// Video libraries only: this app has no music.
    pub fn libraries(&self) -> Result<Vec<Item>> {
        let page: Page<Item> = self.get("/UserViews", &[("userId", self.user())])?;
        Ok(page
            .items
            .into_iter()
            .filter(|i| matches!(i.collection_type.as_deref(), None | Some("movies" | "tvshows" | "homevideos" | "boxsets" | "mixed" | "unknown" | "musicvideos")))
            .collect())
    }

    pub fn resume(&self, limit: usize) -> Result<Vec<Item>> {
        let mut q = self.home_query(limit);
        q.push(("mediaTypes", "Video".into()));
        Ok(self.get::<Page<Item>>("/UserItems/Resume", &q)?.items)
    }

    pub fn next_up(&self, series: Option<&str>, limit: usize) -> Result<Vec<Item>> {
        let mut q = self.home_query(limit);
        q.push(("seriesId", series.unwrap_or_default().into()));
        Ok(self.get::<Page<Item>>("/Shows/NextUp", &q)?.items)
    }

    pub fn latest(&self, library: &str, limit: usize) -> Result<Vec<Item>> {
        let mut q = self.home_query(limit);
        q.push(("parentId", library.into()));
        self.get("/Items/Latest", &q)
    }

    pub fn items(&self, query: &ItemsQuery) -> Result<Page<Item>> {
        let mut q = self.poster_query(query.limit);
        q.extend([
            ("parentId", query.parent_id.clone().unwrap_or_default()),
            ("includeItemTypes", query.types.into()),
            ("recursive", "true".into()),
            ("startIndex", query.start.to_string()),
            ("sortBy", query.sort_by.into()),
            ("sortOrder", if query.descending { "Descending" } else { "Ascending" }.into()),
            ("searchTerm", query.search.clone().unwrap_or_default()),
        ]);
        self.get("/Items", &q)
    }

    /// Children of a collection are links, so they must be listed non-recursively.
    pub fn collection_items(&self, id: &str) -> Result<Vec<Item>> {
        let mut q = self.poster_query(200);
        q.extend([("parentId", id.to_string()), ("sortBy", "PremiereDate,SortName".into())]);
        Ok(self.get::<Page<Item>>("/Items", &q)?.items)
    }

    pub fn item(&self, id: &str) -> Result<Item> {
        self.get(&format!("/Items/{}", encode(id)), &[("userId", self.user()), ("fields", DETAIL_FIELDS.into())])
    }

    pub fn seasons(&self, series: &str) -> Result<Vec<Item>> {
        Ok(self.get::<Page<Item>>(&format!("/Shows/{}/Seasons", encode(series)), &self.list_query(200))?.items)
    }

    pub fn episodes(&self, series: &str, season: &str) -> Result<Vec<Item>> {
        let mut q = self.list_query(1000);
        q.retain(|(k, _)| *k != "fields");
        q.extend([("seasonId", season.to_string()), ("fields", "Overview".into())]);
        Ok(self.get::<Page<Item>>(&format!("/Shows/{}/Episodes", encode(series)), &q)?.items)
    }

    pub fn search(&self, term: &str, limit: usize) -> Result<Vec<Item>> {
        Ok(self.items(&ItemsQuery { types: "Movie,Series,Episode,BoxSet", search: Some(term.into()), limit, ..Default::default() })?.items)
    }

    pub fn similar(&self, id: &str, limit: usize) -> Result<Vec<Item>> {
        Ok(self.get::<Page<Item>>(&format!("/Items/{}/Similar", encode(id)), &self.poster_query(limit))?.items)
    }

    pub fn set_played(&self, id: &str, played: bool) -> Result<()> {
        let url = build(self.base()?, &format!("/UserPlayedItems/{}", encode(id)), &[("userId", self.user())]);
        let auth = self.auth_header();
        let res = if played { self.agent.post(url).header("Authorization", auth).send_empty() } else { self.agent.delete(url).header("Authorization", auth).call() };
        Self::check(res, "/UserPlayedItems").map(|_| ())
    }

    /// Intro, credits and so on. Empty if the server knows none, is too old, or does not answer soon:
    /// a film must not wait for this.
    pub fn segments(&self, id: &str) -> Vec<Segment> {
        let path = "/MediaSegments";
        let get = || -> Result<Page<MediaSegment>> {
            let url = build(self.base()?, &format!("{path}/{}", encode(id)), &[]);
            let request = self.agent.get(url).config().timeout_global(Some(Duration::from_secs(4))).build();
            let res = request.header("Authorization", self.auth_header()).header("Accept", "application/json").call();
            Self::decode(Self::check(res, path)?)
        };
        match get() {
            Ok(page) => details::segments(page.items),
            Err(e) => {
                log::debug!("no segments: {e}");
                Vec::new()
            }
        }
    }

    pub(crate) fn playback_info(&self, id: &str, body: &serde_json::Value) -> Result<PlaybackInfo> {
        let path = format!("/Items/{}/PlaybackInfo", encode(id));
        Self::decode(self.post(self.base()?, &path, &[("userId", self.user())], body)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields(q: Vec<(&'static str, String)>) -> Vec<String> {
        q.into_iter().filter(|(k, _)| *k == "fields").map(|(_, v)| v).collect()
    }

    #[test]
    fn poster_lists_ask_for_streams_only_while_labels_are_on() {
        let client = Client::new(DeviceInfo { name: "n".into(), id: "i".into(), version: "1".into() });
        assert_eq!(fields(client.poster_query(1)), ["PrimaryImageAspectRatio,MediaStreams"]);
        assert_eq!(fields(client.home_query(1)), ["PrimaryImageAspectRatio,Overview,Genres,MediaStreams"]);
        // Seasons and episodes are no posters.
        assert_eq!(fields(client.list_query(1)), ["PrimaryImageAspectRatio"]);
        // A clone made earlier follows too.
        let clone = client.clone();
        client.set_quality_labels(false);
        assert_eq!(fields(clone.poster_query(1)), ["PrimaryImageAspectRatio"]);
        assert_eq!(fields(clone.home_query(1)), ["PrimaryImageAspectRatio,Overview,Genres"]);
    }
}
