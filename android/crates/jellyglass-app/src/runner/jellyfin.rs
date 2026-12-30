//! Calls to Jellyfin: composed pages, and two requests core has no method for.

use crate::{
    error::AppError,
    state::*,
    watch::{reconcile, ServerItem, Thresholds},
};
use jellyglass_arr::Service;
use jellyglass_core::{
    models::{Item, Kind},
    server_url::{build, encode},
    Client, Error, ItemsQuery,
};
use jellyglass_store::Progress;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::Value;
use std::collections::HashMap;

type Result<T> = std::result::Result<T, Error>;

pub(super) fn page(c: &Client, key: &PageKey, limit: usize) -> Result<PageData> {
    Ok(match key {
        PageKey::Home => PageData::Home(home(c)?),
        PageKey::Library { .. } => PageData::Library(library(c, key, 0, limit)?),
        PageKey::Item { id } => PageData::Item(Box::new(detail(c, id)?)),
        PageKey::Season {
            series_id,
            season_id,
        } => PageData::Season(c.episodes(series_id, season_id)?),
    })
}

fn home(c: &Client) -> Result<Home> {
    let libraries = c.libraries()?;
    let mut latest = Vec::new();
    for l in libraries
        .iter()
        .filter(|l| Collection::of(l) != Collection::BoxSets)
    {
        latest.push((l.id.clone(), c.latest(&l.id, 16)?));
    }
    Ok(Home {
        resume: c.resume(20)?,
        next_up: c.next_up(None, 20)?,
        latest,
        libraries,
    })
}

pub(super) fn library(c: &Client, key: &PageKey, start: usize, limit: usize) -> Result<Library> {
    let PageKey::Library {
        id,
        collection,
        sort,
    } = key
    else {
        return Ok(Library::default());
    };
    let types = match collection {
        Collection::Movies => "Movie",
        Collection::Shows => "Series",
        Collection::BoxSets => "BoxSet",
        Collection::Mixed => "Movie,Series,Video,MusicVideo",
    };
    let (sort_by, descending) = match sort {
        Sort::Name => ("SortName", false),
        Sort::Added => ("DateCreated,SortName", true),
        Sort::Released => ("PremiereDate,SortName", true),
        Sort::Rating => ("CommunityRating,SortName", true),
    };
    let page = c.items(&ItemsQuery {
        parent_id: Some(id.clone()),
        types,
        sort_by,
        descending,
        search: None,
        start,
        limit,
    })?;
    Ok(Library {
        items: page.items,
        total: page.total_record_count,
    })
}

fn detail(c: &Client, id: &str) -> Result<Detail> {
    let item = c.item(id)?;
    let mut d = Detail::default();
    match item.kind() {
        Kind::Series => {
            d.seasons = c.seasons(id)?;
            d.next_up = c.next_up(Some(id), 1)?.pop();
        }
        Kind::BoxSet => d.children = c.collection_items(id)?,
        _ => {}
    }
    if matches!(item.kind(), Kind::Movie | Kind::Series) {
        // Decoration: not worth failing the page for.
        d.similar = c.similar(id, 12).unwrap_or_default();
    }
    d.item = item;
    Ok(d)
}

pub(super) fn find(
    c: &Client,
    service: Service,
    title: &str,
    year: Option<i64>,
) -> Result<Option<String>> {
    let types = match service {
        Service::Radarr => "Movie",
        Service::Sonarr => "Series",
    };
    let page = c.items(&ItemsQuery {
        types,
        search: Some(title.to_owned()),
        limit: 20,
        ..Default::default()
    })?;
    Ok(best_match(&page.items, title, year).map(|i| i.id.clone()))
}

/// Same title apart from case and punctuation, and not clearly another year. Release years differ
/// by one between databases.
fn best_match<'a>(items: &'a [Item], title: &str, year: Option<i64>) -> Option<&'a Item> {
    let plain = |s: &str| {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect::<String>()
    };
    let title = plain(title);
    let distance = |i: &Item| match (i.production_year, year) {
        (Some(a), Some(b)) => (i64::from(a) - b).abs(),
        _ => 0,
    };
    items
        .iter()
        .filter(|i| !title.is_empty() && plain(&i.name) == title && distance(i) <= 1)
        .min_by_key(|i| distance(i))
}

// ---- requests core has no method for ----------------------------------------------------------------

fn failure(text: String) -> Error {
    if text.to_ascii_lowercase().contains("certificate") {
        Error::Certificate(text)
    } else {
        Error::Network(text)
    }
}

/// `body`: POST it. Otherwise GET.
fn call(c: &Client, path: &str, extra: &[(&str, String)], body: Option<&Value>) -> Result<String> {
    let session = c.session().ok_or(Error::Unauthorized)?;
    let mut query = vec![("userId", session.user_id.clone())];
    query.extend(extra.iter().cloned());
    let url = build(&session.server_url, path, &query);
    let res = match body {
        Some(b) => c
            .agent()
            .post(url)
            .header("Authorization", c.auth_header())
            .send_json(b),
        None => c
            .agent()
            .get(url)
            .header("Authorization", c.auth_header())
            .call(),
    };
    let mut res = res.map_err(|e| failure(e.to_string()))?;
    match res.status().as_u16() {
        200..=299 => res
            .body_mut()
            .read_to_string()
            .map_err(|e| failure(e.to_string())),
        401 => Err(Error::Unauthorized),
        status => Err(Error::Http {
            status,
            path: path.to_owned(),
        }),
    }
}

fn get<T: DeserializeOwned>(c: &Client, path: &str, extra: &[(&str, String)]) -> Result<T> {
    serde_json::from_str(&call(c, path, extra, None)?).map_err(|e| Error::Decode(e.to_string()))
}

#[derive(Default)]
pub(super) struct ProviderIds(HashMap<String, String>);

impl ProviderIds {
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(k, v)| k.eq_ignore_ascii_case(name) && !v.is_empty())
            .map(|(_, v)| v.as_str())
    }

    pub fn number(&self, name: &str) -> Option<i64> {
        self.get(name)?.parse().ok()
    }
}

pub(super) fn provider_ids(c: &Client, item_id: &str) -> Result<ProviderIds> {
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Dto {
        provider_ids: Option<HashMap<String, Option<String>>>,
    }
    let dto: Dto = get(
        c,
        &format!("/Items/{}", encode(item_id)),
        &[("fields", "ProviderIds".into())],
    )?;
    Ok(ProviderIds(
        dto.provider_ids
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(k, v)| Some((k, v?)))
            .collect(),
    ))
}

/// One pass over the outbox. Knows nothing about the database; `settle` and `failed` do.
pub(super) struct Sync<'a> {
    pub client: &'a Client,
    /// Asked for once, and only if something has to be sent.
    pub thresholds: Option<Thresholds>,
}

impl Sync<'_> {
    /// `Ok`: the row is dealt with and can be deleted.
    pub fn send(&mut self, p: &Progress) -> std::result::Result<(), AppError> {
        match self.try_send(p) {
            // Deleted on the server: nobody will ever want this.
            Err(Error::Http { status: 404, .. }) => Ok(()),
            other => other.map_err(AppError::from),
        }
    }

    fn try_send(&mut self, p: &Progress) -> Result<()> {
        let server: ServerItem = get(self.client, &format!("/Items/{}", encode(&p.item_id)), &[])?;
        let t = match self.thresholds {
            Some(t) => t,
            None => *self
                .thresholds
                .insert(get(self.client, "/System/Configuration", &[]).unwrap_or_default()),
        };
        match reconcile(p, &server, &t) {
            Some(body) => call(
                self.client,
                &format!("/UserItems/{}/UserData", encode(&p.item_id)),
                &[],
                Some(&body),
            )
            .map(|_| ()),
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_titles_across_databases() {
        let item = |id: &str, name: &str, year| Item {
            id: id.into(),
            name: name.into(),
            production_year: year,
            ..Default::default()
        };
        let items = [
            item("a", "Dune", Some(1984)),
            item("b", "Dune", Some(2021)),
            item("c", "Dune: Part Two", Some(2024)),
            item("d", "दंगल", None),
        ];
        let find = |t, y| best_match(&items, t, y).map(|i| i.id.as_str());
        assert_eq!(find("DUNE", Some(2021)), Some("b"));
        assert_eq!(find("Dune", Some(2022)), Some("b"));
        assert_eq!(find("Dune", Some(2000)), None);
        assert_eq!(find("Dune Part Two", Some(2024)), Some("c"));
        assert_eq!(find("दंगल", Some(2016)), Some("d"));
        assert_eq!(find("?", None), None);
    }
}
