//! MemStore has NO maintained index. Do not fabricate keyset continuations over
//! its whole-scan fallback; real indexed execution is covered with SQLite.
use crate::api::ClientApi;
use crate::fake::FakeLogService;
use crate::mem::MemStore;
use mdbn_wire::client::Include;
use mdbn_wire::common::Value;

fn include() -> Include {
    Include {
        effective: None,
        body: None,
        document: None,
        diagnostics: None,
    }
}
#[test]
fn memory_fallback_never_ignores_or_invents_a_cursor() {
    let service = FakeLogService::new();
    let mut node = super::engine::node(&service, 1, MemStore::new());
    node.pump();
    let original = Value::Map(vec![("limit".into(), Value::Int(1))]);
    let page = node.r.query(node.s, original.clone(), include()).unwrap();
    assert!(page.cursor.is_none());
    let mut fields = match original {
        Value::Map(fields) => fields,
        _ => unreachable!(),
    };
    fields.push((
        "cursor".into(),
        Value::Text("q1.00000000000000000000000000000000".into()),
    ));
    let err = node
        .r
        .query(node.s, Value::Map(fields), include())
        .unwrap_err();
    assert_eq!(err.problem().code, "invalid_request");
    assert_eq!(err.problem().reason.as_deref(), Some("cursor_expired"));
}
#[test]
fn malformed_or_subscription_cursor_is_an_explicit_error() {
    let service = FakeLogService::new();
    let mut node = super::engine::node(&service, 1, MemStore::new());
    node.pump();
    for value in [Value::Null, Value::Int(0), Value::Text("bad".into())] {
        let query = Value::Map(vec![
            ("limit".into(), Value::Int(1)),
            ("cursor".into(), value),
        ]);
        let err = node.r.query(node.s, query.clone(), include()).unwrap_err();
        assert_eq!(
            err.problem().reason.as_deref(),
            Some("invalid_query_cursor")
        );
        assert!(node.r.subscribe(node.s, query, include()).is_err());
    }
}

#[test]
fn query_dates_follow_the_invocation_zone_across_utc_midnight() {
    let service = FakeLogService::new();
    let mut node = super::engine::node(&service, 1, MemStore::new());
    node.pump();
    node.create(1, "dec-1.md", "---\ndue: '2026-12-01'\n---\n");
    node.create(2, "dec-2.md", "---\ndue: '2026-12-02'\n---\n");
    node.create(3, "dec-3.md", "---\ndue: '2026-12-03'\n---\n");
    // 23:30 UTC on Dec 1, then 00:30 UTC on Dec 3.
    for (instant, zone, day, older) in [
        (1_796_167_800_000, "Australia/Melbourne", 2, 1),
        (1_796_167_800_000, "America/Los_Angeles", 1, 0),
        (1_796_257_800_000, "Australia/Melbourne", 3, 2),
        (1_796_257_800_000, "America/Los_Angeles", 2, 1),
    ] {
        node.clock.set(instant);
        let query = |filter: &str| {
            Value::Map(vec![
                ("timezone".into(), Value::Text(zone.into())),
                ("where".into(), Value::Text(filter.into())),
                ("limit".into(), Value::Int(10)),
            ])
        };
        let same_day = node
            .r
            .query(
                node.s,
                query("due == today() && today() == date(now()) && now() >= startOfDay(today())"),
                include(),
            )
            .unwrap();
        assert_eq!(
            same_day.records.iter().map(|r| &r.path).collect::<Vec<_>>(),
            [&format!("dec-{day}.md")],
            "{zone} at {instant}"
        );
        assert_eq!(
            node.r
                .query(node.s, query("due < today()"), include())
                .unwrap()
                .records
                .len(),
            older
        );
    }
    for zone in ["Mars/Olympus", "+11:00", "local"] {
        let query = Value::Map(vec![("timezone".into(), Value::Text(zone.into()))]);
        let error = node.r.query(node.s, query, include()).unwrap_err();
        assert_eq!(error.problem().reason.as_deref(), Some("invalid_timezone"));
    }
}
