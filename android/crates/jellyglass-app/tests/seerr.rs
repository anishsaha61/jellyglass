//! Seerr in the pure state machine: when it is asked, and that its failures stay its own.

use jellyglass_app::{
    seerr::{Kind, Requested, Row, Seasons, Title},
    *,
};

fn info() -> SeerrInfo {
    SeerrInfo {
        url: "http://h:5055".into(),
        encrypted: false,
    }
}

/// Signed in, on the home page.
fn start(seerr: Option<SeerrInfo>) -> (State, Vec<Effect>) {
    let mut s = State::default();
    update(&mut s, Msg::Shown);
    let account = Account {
        server_id: "srv".into(),
        server_url: "https://h".into(),
        server_name: "Home".into(),
        user_id: "u".into(),
        user_name: "n".into(),
    };
    let data = LocalData {
        account: Some(account),
        seerr,
        ..Default::default()
    };
    let fx = update(&mut s, Msg::Local(Box::new(data)));
    (s, fx)
}

fn asked(fx: &[Effect]) -> Vec<(u64, Row)> {
    fx.iter()
        .filter_map(|e| match e {
            Effect::SeerrRow { generation, row } => Some((*generation, *row)),
            _ => None,
        })
        .collect()
}

fn title() -> Title {
    Title {
        kind: Kind::Movie,
        id: 1,
        name: "Film".into(),
        year: None,
        overview: String::new(),
        poster: None,
        availability: Default::default(),
    }
}

#[test]
fn without_seerr_the_home_page_asks_nothing() {
    let (mut s, fx) = start(None);
    assert!(asked(&fx).is_empty());
    assert!(asked(&update(&mut s, Msg::Refresh)).is_empty());
}

#[test]
fn a_failure_stays_with_seerr_and_keeps_what_was_there() {
    let (mut s, fx) = start(Some(info()));
    let first = asked(&fx);
    assert_eq!(first.iter().map(|a| a.1).collect::<Vec<_>>(), Row::ALL);
    assert!(asked(&update(&mut s, Msg::Refresh)).is_empty(), "not while they run");
    for (generation, row) in first {
        let result = Ok(vec![title()]);
        update(&mut s, Msg::SeerrRow { generation, row, result, at: 1 });
    }
    let before = s.connection;
    for (generation, row) in asked(&update(&mut s, Msg::Refresh)) {
        let result = Err(AppError::new(ErrorKind::Offline, "Can't reach Seerr", ""));
        update(&mut s, Msg::SeerrRow { generation, row, result, at: 2 });
    }
    let row = s.seerr.row(Row::Popular);
    assert!(row.value.is_some() && row.error.is_some() && !row.refreshing);
    assert_eq!(s.connection, before);
    assert!(s.account.is_some() && s.notices.is_empty());
}

#[test]
fn one_request_at_a_time_and_then_a_fresh_look() {
    let (mut s, _) = start(Some(info()));
    let fx = update(&mut s, Msg::Show(Overlay::Seerr { kind: Kind::Movie, id: 1 }));
    assert!(fx.iter().any(|e| matches!(e, Effect::SeerrTitle { id: 1, .. })));
    let ask = || Msg::RequestSeerr { kind: Kind::Movie, id: 1, seasons: Seasons::All };
    let fx = update(&mut s, ask());
    let Some(Effect::SeerrRequest { setup, .. }) = fx.first() else { panic!("{fx:?}") };
    assert!(update(&mut s, ask()).is_empty());
    let done = Msg::SeerrRequested { setup: *setup, kind: Kind::Movie, id: 1, result: Ok(Requested::Approved) };
    let fx = update(&mut s, done);
    assert!(s.seerr.busy.is_empty());
    assert_eq!(s.notices[0].text, "Requested.");
    assert!(fx.iter().any(|e| matches!(e, Effect::SeerrTitle { .. })));
    assert_eq!(asked(&fx).len(), 3);
}

#[test]
fn removing_seerr_drops_its_rows_and_late_answers() {
    let (mut s, fx) = start(Some(info()));
    update(&mut s, Msg::Show(Overlay::Seerr { kind: Kind::Movie, id: 1 }));
    let fx_forget = update(&mut s, Msg::ForgetSeerr);
    assert_eq!(fx_forget, [Effect::ForgetSeerr]);
    assert!(s.nav.overlays.is_empty());
    for (generation, row) in asked(&fx) {
        update(&mut s, Msg::SeerrRow { generation, row, result: Ok(vec![title()]), at: 1 });
    }
    assert!(Row::ALL.iter().all(|r| s.seerr.row(*r).value.is_none()));
}

#[test]
fn the_extras_of_a_title_come_one_by_one_and_a_failed_one_stays_empty() {
    let (mut s, _) = start(Some(info()));
    let (kind, id) = (Kind::Movie, 1);
    let fx = update(&mut s, Msg::Show(Overlay::Seerr { kind, id }));
    let parts: Vec<_> = fx
        .iter()
        .filter_map(|e| match e {
            Effect::SeerrExtra { generation, part, .. } => Some((*generation, *part)),
            _ => None,
        })
        .collect();
    assert_eq!(parts.iter().map(|p| p.1).collect::<Vec<_>>(), [SeerrPart::Recommended, SeerrPart::Similar, SeerrPart::Ratings]);
    for (generation, part) in parts {
        let result = match part {
            SeerrPart::Recommended => Ok(SeerrExtra::Titles(vec![Title { id: 8, ..title() }])),
            _ => Err(AppError::new(ErrorKind::ServerRefused, "No.", "")),
        };
        update(&mut s, Msg::SeerrExtra { generation, kind, id, part, result, at: 1 });
    }
    let x = &s.seerr.extras[&(kind, id)];
    assert!(x.recommended.value.is_some() && x.similar.value.is_none() && x.ratings.value.is_none());
    assert!(s.seerr.title(kind, 8).is_some(), "to show while its own page loads");
    assert!(s.notices.is_empty());

    // On to another title: a request there also refreshes the page below, and Back returns to it.
    update(&mut s, Msg::Show(Overlay::Seerr { kind, id: 8 }));
    let fx = update(&mut s, Msg::RequestSeerr { kind, id: 8, seasons: Seasons::All });
    let Some(Effect::SeerrRequest { setup, .. }) = fx.first() else { panic!("{fx:?}") };
    let done = Msg::SeerrRequested { setup: *setup, kind, id: 8, result: Ok(Requested::Approved) };
    let fx = update(&mut s, done);
    assert!(fx.iter().any(|e| matches!(e, Effect::SeerrExtra { id: 1, part: SeerrPart::Recommended, .. })));
    update(&mut s, Msg::Back);
    assert_eq!(s.nav.overlays, [Overlay::Seerr { kind, id }]);
    update(&mut s, Msg::Back);
    assert!(s.nav.overlays.is_empty());
}
