//! Navigation as data: one stack per tab, holding ids only, plus an overlay stack.

use crate::{
    msg::Tracks,
    state::{Collection, PageKey},
};
use jellyglass_arr::{ReleaseTarget, Service};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Tab {
    #[default]
    Home,
    Search,
    Requests,
    Downloads,
    Settings,
}

impl Tab {
    pub const ALL: [Self; 5] = [
        Self::Home,
        Self::Search,
        Self::Requests,
        Self::Downloads,
        Self::Settings,
    ];
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Route {
    Library {
        id: String,
        collection: Collection,
    },
    /// Film, series, episode or collection.
    Item {
        id: String,
    },
    Season {
        series_id: String,
        season_id: String,
    },
}

/// Sheets and dialogs. Not restored after a process kill.
#[derive(Debug, Clone, PartialEq)]
pub enum Overlay {
    /// Playing needs the server to re-encode the video. Answer with `Msg::AllowVideoConversion`.
    AskVideoConversion {
        item_id: String,
        start_ms: Option<i64>,
        tracks: Tracks,
    },
    ConfirmDeleteDownload {
        id: String,
    },
    ConfirmSignOut,
    /// Index into the service's lookup results.
    AddMedia {
        service: Service,
        index: usize,
    },
    Releases {
        target: ReleaseTarget,
        title: String,
    },
    /// The release has warnings: "grab anyway?". Index into the release list.
    ConfirmGrab {
        index: usize,
    },
    ConfirmRemoveFromQueue {
        service: Service,
        id: i64,
    },
    ConfirmDeleteMedia {
        service: Service,
        id: i64,
        title: String,
    },
    /// One torrent of qBittorrent, by hash.
    Torrent {
        hash: String,
    },
    AddTorrent,
    /// A film or series of Seerr: what it is, and requesting it.
    Seerr {
        kind: jellyglass_seerr::Kind,
        id: i64,
    },
    /// The new version of the app: notes and progress.
    AppUpdate,
    TorrentLimits,
    ConfirmDeleteTorrent {
        hash: String,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Nav {
    pub tab: Tab,
    stacks: [Vec<Route>; 5],
    #[serde(skip)]
    pub overlays: Vec<Overlay>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Back {
    Handled,
    /// Nothing left to close: send the app to the background.
    Leave,
}

impl Nav {
    pub fn stack(&self) -> &[Route] {
        &self.stacks[self.tab as usize]
    }

    pub fn top(&self) -> Option<&Route> {
        self.stack().last()
    }

    pub fn push(&mut self, route: Route) {
        self.overlays.clear();
        if self.top() != Some(&route) {
            self.stacks[self.tab as usize].push(route);
        }
    }

    /// Selecting the current tab again returns to its first screen.
    pub fn select(&mut self, tab: Tab) {
        self.overlays.clear();
        if self.tab == tab {
            self.stacks[tab as usize].clear();
        }
        self.tab = tab;
    }

    pub fn back(&mut self) -> Back {
        if self.overlays.pop().is_some() || self.stacks[self.tab as usize].pop().is_some() {
            return Back::Handled;
        }
        if self.tab != Tab::Home {
            self.tab = Tab::Home;
            return Back::Handled;
        }
        Back::Leave
    }

    pub(crate) fn routes(&self) -> impl Iterator<Item = &Route> {
        self.stacks.iter().flatten()
    }

    /// Every open screen above its tab's first one: tab, depth (from 1) and route.
    pub fn open_screens(&self) -> impl Iterator<Item = (usize, usize, &Route)> {
        self.stacks.iter().enumerate().flat_map(|(tab, stack)| {
            stack
                .iter()
                .enumerate()
                .map(move |(i, r)| (tab, i + 1, r))
        })
    }
}

impl Route {
    pub(crate) fn needs(&self, page: &PageKey) -> bool {
        match (self, page) {
            (Route::Library { id, .. }, PageKey::Library { id: p, .. })
            | (Route::Item { id }, PageKey::Item { id: p }) => id == p,
            (Route::Season { season_id, .. }, PageKey::Season { season_id: p, .. }) => {
                season_id == p
            }
            _ => false,
        }
    }
}
