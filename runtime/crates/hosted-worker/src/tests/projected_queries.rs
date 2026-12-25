//! `select` and the CEL link helpers on the Worker's own store composition.
//!
//! They run on the replica's bounded projected-query path, which reads source
//! through `Store::query_record_sizes_at` and `Store::hydrate_query_at`. The Worker
//! serves from `LogCache` over DO SQLite; here the same `LogCache` runs over
//! in-memory SQLite, with `MemStore` as the control.
use std::cell::RefCell;
use std::rc::Rc;

use mdbn_store_file::{LogCache, SqlStoreLimits};
use mdbn_wire::client::{ClientResponse, HelloResult, QueryResult};

use super::sqlite::Sqlite;
use super::*;

const DOCS: [(u64, &str, &str); 3] = [
    (1, "projects/Alpha.md", "---\ntitle: Alpha\n---\n"),
    (
        2,
        "tasks/website.md",
        "---\ntitle: Website\nproject: \"[[projects/Alpha]]\"\n---\n",
    ),
    (3, "notes/plain.md", "---\ntitle: Plain\n---\n"),
];

/// A query's members and the paths it must return.
type Case = (Vec<(Cbor, Cbor)>, Vec<&'static str>);

fn cases() -> Vec<Case> {
    let t = |s: &str| Cbor::Text(s.into());
    vec![
        (
            vec![(t("select"), Cbor::Array(vec![t("title")]))],
            vec!["projects/Alpha.md", "tasks/website.md", "notes/plain.md"],
        ),
        (
            vec![(t("where"), t("file.hasLink(link(\"[[projects/Alpha]]\"))"))],
            vec!["tasks/website.md"],
        ),
        (
            vec![(
                t("where"),
                t("project != null && project.asFile() != null \
                   && project.asFile().title == \"Alpha\""),
            )],
            vec!["tasks/website.md"],
        ),
    ]
}

fn query_reply(out: Vec<Out>, session: u64, id: u64) -> ClientResponse {
    out.into_iter()
        .find_map(|out| match out {
            Out::Frame(s, bytes) if s == session => {
                match ClientFrame::from_bytes(&bytes).unwrap() {
                    ClientFrame::Response(r) if r.id == id => Some(r),
                    _ => None,
                }
            }
            _ => None,
        })
        .unwrap_or_else(|| panic!("no response to request {id}"))
}

fn run_cases<S: Store>(mut h: Hosted<S>) {
    h.pump(false);
    let (s, _) = h.e.hello(Some((GRANT, CLIENT_PK)), &hello());
    for (i, path, doc) in DOCS {
        h.e.frame(s, &submit_doc(i, path, doc));
        h.pump(false);
        assert!(responses(&h.e.poll(), s, i)[0].is_ok(), "{path}");
    }
    let mut problems = Vec::new();
    for (n, (query, want)) in cases().into_iter().enumerate() {
        let id = 100 + n as u64;
        let params = Cbor::Map(vec![(Cbor::Uint(0), Cbor::Map(query))]);
        h.e.frame(s, &request(id, "query", params));
        let answer = query_reply(h.e.poll(), s, id);
        if let Some(p) = answer.problem {
            problems.push(format!(
                "case {n}: {} ({:?}): {}",
                p.code, p.reason, p.message
            ));
            continue;
        }
        let result = QueryResult::from_cbor(&answer.result.unwrap()).unwrap();
        let mut paths: Vec<_> = result.records.iter().map(|r| r.path.as_str()).collect();
        let mut want = want;
        paths.sort_unstable();
        want.sort_unstable();
        assert_eq!(paths, want, "case {n}");
        if n == 0 {
            assert_eq!(result.columns.as_deref(), Some(&["title".to_string()][..]));
            assert!(result.records.iter().all(|r| r.values.is_some()));
        }
    }
    assert!(problems.is_empty(), "{problems:#?}");
}

#[test]
fn select_and_link_helpers_answer_over_the_in_memory_store() {
    run_cases(open(&world()));
}

#[test]
fn select_and_link_helpers_answer_over_the_workers_log_cache() {
    let svc = world();
    let index = Rc::new(RefCell::new(Sqlite::new()));
    let store = LogCache::open(index, SqlStoreLimits::default()).unwrap();
    run_cases(open_store(&svc, store, 2));
}

fn hosted_typed_cache_without_index(svc: &FakeLogService) -> Rc<RefCell<Sqlite>> {
    use mdbn_replica::store::Tx;
    use mdbn_wire::intent::ResourcePut;

    let index = Rc::new(RefCell::new(Sqlite::new()));
    let cache = || LogCache::open(index.clone(), SqlStoreLimits::default()).unwrap();
    let mut h = open_store(svc, cache(), 2);
    h.pump(false);
    let (host, _) = h.e.hello(None, &hello());
    assert_ne!(host, 0);
    let type_doc = "---\nkind: mdbase.type\nname: bulk\nmatch:\n  path_glob: 'bulk/*.md'\nschema: {dialect: json-schema-2020-12, value: {type: object}}\n---\n";
    h.e.frame(
        host,
        &submit_op(
            1,
            Op::ResourcePut(ResourcePut {
                path: "_types/bulk.md".into(),
                doc: Text::Inline(type_doc.into()),
                base_revision: None,
                must_not_exist: None,
            }),
        ),
    );
    h.pump(false);
    for _ in 0..4 {
        h.e.tick(h.clock.get() as i64, false);
        h.pump(false);
    }
    assert!(responses(&h.e.poll(), host, 1)[0].is_ok());
    drop(h);

    // Represent the confirmed SQLite cache left by the previous hosted runtime.
    let mut seed = cache();
    let resources = seed.resources().unwrap();
    let catalog = mdbn_core::types::Catalog::load(
        resources
            .iter()
            .map(|(path, doc)| (path.as_str(), doc.as_str())),
    );
    assert!(!catalog.types().is_empty(), "{:?}", catalog.issues());
    let body = "ordinary note text ".repeat(80);
    for batch in 0..15 {
        seed.commit(Tx {
            records_put: (batch * 100..(batch + 1) * 100)
                .map(|id| {
                    let cohort = if id % 2 == 0 { "even" } else { "odd" };
                    let doc = format!("---\ntitle: Note {id}\ncohort: {cohort}\n---\n{body}\n");
                    let mut row = mdbn_replica::conformance::record(
                        id + 1,
                        &format!("bulk/note-{id:04}.md"),
                        &doc,
                    );
                    row.mtime = Some(1_700_000_000_000 + id as i64 * 1_000);
                    row.meta = mdbn_replica::plan::record_meta(&catalog, &row.path, &row.doc);
                    row
                })
                .collect(),
            ..Tx::default()
        })
        .unwrap();
    }
    assert_eq!(seed.record_count().unwrap(), 1500);
    // The old LogCache discarded query state on confirmed record writes.
    index
        .borrow()
        .db
        .execute_batch("DELETE FROM st_qstate")
        .unwrap();
    assert!(seed.query_index_state().unwrap().is_none());
    index
}

#[test]
fn hosted_log_cache_backfills_typed_queries_beyond_the_scan_budget() {
    use mdbn_replica::store::meta_keys::HOSTED_QUERY_INDEX_CURSOR;

    let svc = world();
    let index = hosted_typed_cache_without_index(&svc);
    let cache = || LogCache::open(index.clone(), SqlStoreLimits::default()).unwrap();
    let seed = cache();

    let h = open_store(&svc, cache(), 3);
    let partial = seed.meta(HOSTED_QUERY_INDEX_CURSOR).unwrap();
    drop(h);

    let mut h = open_store(&svc, cache(), 4);
    let resumed = seed.meta(HOSTED_QUERY_INDEX_CURSOR).unwrap();
    h.pump(false);
    for _ in 0..100 {
        h.pump(false);
        h.e.tick(h.clock.get() as i64, false);
    }
    assert_bulk_query_uses_index(&mut h);
    assert!(
        partial.is_some() && resumed > partial,
        "reopen resumed the pass"
    );
    assert!(seed.meta(HOSTED_QUERY_INDEX_CURSOR).unwrap().is_none());
}

#[test]
fn hosted_legacy_cache_retries_a_failed_initial_index_slice() {
    let svc = world();
    let index = hosted_typed_cache_without_index(&svc);
    let cache = || LogCache::open(index.clone(), SqlStoreLimits::default()).unwrap();
    index
        .borrow()
        .db
        .execute_batch(
            "CREATE TRIGGER reject_query_backfill BEFORE INSERT ON st_qrecord
         BEGIN SELECT RAISE(ABORT, 'temporary backfill refusal'); END;",
        )
        .unwrap();
    let mut h = open_store(&svc, cache(), 3);
    h.pump_pushless();
    assert!(h.e.serving());
    assert!(cache().query_index_state().unwrap().is_none());
    let incidents = h.e.replica().sync_status().incidents;
    assert!(incidents.iter().any(|incident| matches!(
        &incident.details,
        Some(mdbn_wire::common::Value::Text(message)) if message.contains("temporary backfill refusal")
    )), "{incidents:?}");
    index
        .borrow()
        .db
        .execute_batch("DROP TRIGGER reject_query_backfill")
        .unwrap();

    let now = h.clock.get() as i64;
    let retry_at =
        h.e.next_wakeup(false)
            .expect("backfill must retry without a write or reopen");
    assert!((now + 1_000..=now + 60_000).contains(&retry_at));
    h.e.tick(now, false);
    assert!(
        cache().query_index_state().unwrap().is_none(),
        "the retry is delayed"
    );
    for _ in 0..100 {
        if cache()
            .query_index_state()
            .unwrap()
            .is_some_and(|state| state.ready)
        {
            break;
        }
        let at =
            h.e.next_wakeup(false)
                .expect("partial backfill must schedule another wake");
        h.clock.set(at as u64);
        h.e.tick(at, false);
        h.pump_pushless();
    }
    assert!(cache().query_index_state().unwrap().unwrap().ready);
    assert!(h.e.replica().sync_status().incidents.is_empty());
    assert_bulk_query_uses_index(&mut h);
}

fn assert_bulk_query_uses_index<S: Store>(h: &mut Hosted<S>) {
    let (session, _) = h.e.hello(Some((GRANT, CLIENT_PK)), &hello());
    assert_ne!(session, 0);
    let query = Cbor::Map(vec![
        (
            Cbor::Text("types".into()),
            Cbor::Array(vec![Cbor::Text("bulk".into())]),
        ),
        (Cbor::Text("limit".into()), Cbor::Uint(3)),
    ]);
    let params = Cbor::Map(vec![(Cbor::Uint(0), query)]);
    h.e.frame(session, &request(2, "query", params));
    let answer = query_reply(h.e.poll(), session, 2);
    assert!(answer.problem.is_none(), "{:?}", answer.problem);
    let result = QueryResult::from_cbor(&answer.result.unwrap()).unwrap();
    let paths: Vec<_> = result
        .records
        .iter()
        .map(|record| record.path.as_str())
        .collect();
    assert_eq!(
        paths,
        [
            "bulk/note-0000.md",
            "bulk/note-0001.md",
            "bulk/note-0002.md"
        ]
    );
    assert!(h.e.replica().query_stats().indexed > 0);
}

#[test]
fn hosted_large_type_pages_an_unindexed_field_filter() {
    assert_hosted_large_type_pages(true);
}

#[test]
fn hosted_large_type_pages_field_selections_in_mtime_order() {
    assert_hosted_large_type_pages(false);
}

fn assert_hosted_large_type_pages(filter: bool) {
    use mdbn_wire::common::Value;

    let svc = world();
    let index = hosted_typed_cache_without_index(&svc);
    let cache = || LogCache::open(index.clone(), SqlStoreLimits::default()).unwrap();
    let mut h = open_store(&svc, cache(), 3);
    for _ in 0..100 {
        h.pump(false);
        h.e.tick(h.clock.get() as i64, false);
    }
    assert!(cache().query_index_state().unwrap().unwrap().ready);

    let (session, _) = h.e.hello(Some((GRANT, CLIENT_PK)), &hello());
    assert_ne!(session, 0);
    let t = |s: &str| Cbor::Text(s.into());
    let mut query = vec![
        (t("types"), Cbor::Array(vec![t("bulk")])),
        (t("limit"), Cbor::Uint(3)),
    ];
    if filter {
        query.push((t("where"), t("cohort == 'even'")));
    } else {
        query.extend([
            (
                t("order_by"),
                Cbor::Array(vec![Cbor::Map(vec![
                    (t("field"), t("file.mtime")),
                    (t("direction"), t("desc")),
                ])]),
            ),
            (t("select"), Cbor::Array(vec![t("title"), t("file.mtime")])),
        ]);
    }

    for page in 0..2 {
        let id = 10 + page;
        let params = Cbor::Map(vec![(Cbor::Uint(0), Cbor::Map(query.clone()))]);
        h.e.frame(session, &request(id, "query", params));
        let answer = query_reply(h.e.poll(), session, id);
        assert!(answer.problem.is_none(), "{:?}", answer.problem);
        let result = QueryResult::from_cbor(&answer.result.unwrap()).unwrap();
        assert!(result.complete);
        assert_eq!(result.has_more, Some(true));
        assert_eq!(result.records.len(), 3);
        for (offset, row) in result.records.iter().enumerate() {
            let n = page * 3 + offset as u64;
            let expected = if filter { n * 2 } else { 1499 - n };
            assert_eq!(row.path, format!("bulk/note-{expected:04}.md"));
            if !filter {
                let values = &row.values.as_ref().unwrap().0;
                assert!(
                    values.contains(&("title".into(), Value::Text(format!("Note {expected}"))))
                );
                let mtime =
                    mdbn_core::cel::time::Timestamp::from_millis(row.mtime.unwrap()).unwrap();
                assert!(values.contains(&("mtime".into(), Value::Text(mtime.to_rfc3339()))));
            }
        }
        if page == 0 {
            query.push((t("cursor"), t(&result.cursor.unwrap())));
        }
    }
}

#[test]
fn hosted_log_cache_advertises_and_pages_contract_query_order_mtime() {
    let svc = world();
    let index = Rc::new(RefCell::new(Sqlite::new()));
    let store = LogCache::open(index, SqlStoreLimits::default()).unwrap();
    let mut h = open_store(&svc, store, 3);
    h.pump(false);

    let hello_frame = request(
        0,
        "hello",
        HelloParams {
            versions: vec![Version { major: 1, minor: 0 }],
            client_name: "app".into(),
            client_version: "0".into(),
            features: Some(vec![
                "contract-query-order-v1".into(),
                "contract-query-order-mtime-v1".into(),
            ]),
            timezone: None,
        }
        .to_cbor(),
    );
    let mut sessions = Vec::new();
    for auth in [Some((GRANT, CLIENT_PK)), None] {
        let (sess, reply) = h.e.hello(auth, &hello_frame);
        assert_ne!(sess, 0);
        let ClientFrame::Response(resp) =
            ClientFrame::from_cbor(&cbor::decode(&reply).unwrap()).unwrap()
        else {
            panic!("expected hello response");
        };
        let hello_res = HelloResult::from_cbor(&resp.result.unwrap()).unwrap();
        assert!(
            hello_res
                .features
                .contains(&"contract-query-order-v1".to_owned())
        );
        assert!(
            hello_res
                .features
                .contains(&"contract-query-order-mtime-v1".to_owned())
        );
        sessions.push(sess);
    }
    let host_session = sessions[1];

    // A 50-record page out of 51 matches needs an indexed continuation.
    let contract_doc = "---\nkind: mdbase.contract\nid: dev.mdbase.writer.manuscript\nversion: '1.0.0'\ncontract_type: record\nrecord_schema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      title: { type: string }\n---\n";
    let type_doc = "---\nkind: mdbase.type\nname: manuscript\nmatch:\n  path_glob: 'manuscripts/*.md'\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      title: { type: string }\nimplements:\n  - contract: dev.mdbase.writer.manuscript\n    version: '1.0.0'\n    fields: { '/title': '/title' }\n---\n";
    let setup = request(
        1,
        "submit",
        SubmitParams {
            ops: vec![
                mdbn_wire::intent::Op::ResourcePut(mdbn_wire::intent::ResourcePut {
                    path: "mdbase.yaml".into(),
                    doc: mdbn_wire::common::Text::Inline("spec_version: '0.3.0'\n".into()),
                    base_revision: None,
                    must_not_exist: None,
                }),
                mdbn_wire::intent::Op::ResourcePut(mdbn_wire::intent::ResourcePut {
                    path: "_contracts/manuscript.md".into(),
                    doc: mdbn_wire::common::Text::Inline(contract_doc.into()),
                    base_revision: None,
                    must_not_exist: None,
                }),
                mdbn_wire::intent::Op::ResourcePut(mdbn_wire::intent::ResourcePut {
                    path: "_types/manuscript.md".into(),
                    doc: mdbn_wire::common::Text::Inline(type_doc.into()),
                    base_revision: None,
                    must_not_exist: None,
                }),
            ],
            mutation_id: Some(B16([0xb1; 16])),
            conflict_mode: None,
            timezone: None,
            allow_partial: None,
            mutation_ids: None,
            dry_run: None,
            include: None,
            wait: None,
            validation: None,
            source: None,
            room: None,
        }
        .to_cbor(),
    );
    h.e.frame(host_session, &setup);
    h.pump(false);
    // Catalog changes trigger hosted alarm repair before the replica serves again.
    while !h.e.serving() {
        h.e.tick(h.clock.get() as i64, false);
        h.pump(false);
    }
    let _ = h.e.poll();
    // Re-open the grant session after repair completes.
    let (grant_session, _) = h.e.hello(Some((GRANT, CLIENT_PK)), &hello_frame);
    assert_ne!(grant_session, 0);
    let (host_session, _) = h.e.hello(None, &hello_frame);
    assert_ne!(host_session, 0);

    let ops: Vec<_> = (1u64..=51)
        .map(|i| {
            let mut id = [0u8; 16];
            id[8..].copy_from_slice(&i.to_be_bytes());
            mdbn_wire::intent::Op::Create(mdbn_wire::intent::Create {
                id: B16(id),
                path: Some(format!("manuscripts/m-{i:03}.md")),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(mdbn_wire::common::Text::Inline(format!(
                    "---\ntitle: M {i}\n---\nbody\n"
                ))),
            })
        })
        .collect();
    let seed = request(
        2,
        "submit",
        SubmitParams {
            ops,
            mutation_id: Some(B16([0xb2; 16])),
            conflict_mode: None,
            timezone: None,
            allow_partial: None,
            mutation_ids: None,
            dry_run: None,
            include: None,
            wait: None,
            validation: None,
            source: None,
            room: None,
        }
        .to_cbor(),
    );
    h.e.frame(host_session, &seed);
    h.pump(false);
    let out2 = h.e.poll();
    let r2 = responses(&out2, host_session, 2);
    assert!(
        r2.first().is_some_and(Result::is_ok),
        "seed failed: {r2:?} out={out2:?}"
    );
    for _ in 0..3 {
        h.e.tick(h.clock.get() as i64, false);
        h.pump(false);
    }

    let query_params = Cbor::Map(vec![
        (Cbor::Uint(0), Cbor::Uint(1)),
        (
            Cbor::Uint(1),
            Cbor::Text("dev.mdbase.writer.manuscript".into()),
        ),
        (Cbor::Uint(2), Cbor::Text("1.0.0".into())),
        (Cbor::Uint(3), Cbor::Uint(50)),
        (
            Cbor::Uint(6),
            Cbor::Array(vec![Cbor::Map(vec![
                (Cbor::Text("field".into()), Cbor::Text("file.mtime".into())),
                (Cbor::Text("direction".into()), Cbor::Text("desc".into())),
            ])]),
        ),
    ]);
    h.e.frame(
        grant_session,
        &request(3, "query_contract_v1", query_params),
    );
    let answer = query_reply(h.e.poll(), grant_session, 3);
    assert!(answer.problem.is_none(), "{:?}", answer.problem);
    let Cbor::Map(fields) = answer.result.unwrap() else {
        panic!("expected contract query result");
    };
    let (_, page) = fields
        .iter()
        .find(|(key, _)| *key == Cbor::Uint(1))
        .unwrap();
    let page = QueryResult::from_cbor(page).unwrap();
    assert_eq!(page.records.len(), 50);
    assert!(page.cursor.is_some());
}
