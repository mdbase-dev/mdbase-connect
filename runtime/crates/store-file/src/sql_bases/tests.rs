use super::*;

fn maintenance<I: IndexStorage>(index: &Rc<RefCell<I>>, tx: &Tx) -> StoreResult<Vec<Stmt>> {
    super::maintenance(index, tx, false)
}
use crate::index::{IndexDurability, IndexInfo, OpenState, StmtResult};
use mdbn_core::value::Value;
use mdbn_replica::store::{Head, RecordMeta};
use mdbn_replica::store_query::{QueryIndexTx, QueryIndexedRow};
use mdbn_wire::common::{B16, B32, DataMap, Value as WireValue};

fn record(doc: &str) -> RecordRow {
    RecordRow {
        id: B16([1; 16]),
        path: "Tasks/a.md".into(),
        path_key: "tasks/a.md".into(),
        doc: doc.into(),
        revision: B32(Hash::of(doc.as_bytes()).0),
        modified_seq: 0,
        mtime: None,
        bucket: 0,
        meta: RecordMeta::default(),
    }
}
fn capture(row: &RecordRow) -> Option<Payload> {
    let mut remaining = MAX_TX_TAG_STEPS;
    super::capture(row, &mut remaining, &mut candidate::Facts::default())
}
fn fields(payload: &Payload) -> mdbn_core::value::Map {
    convert::map(&DataMap::<WireValue>::from_cbor(&cbor::decode(&payload.fields).unwrap()).unwrap())
        .unwrap()
}
fn tags(payload: &Payload) -> Option<Vec<String>> {
    match cbor::decode(&payload.tags).unwrap() {
        Cbor::Null => None,
        c => Some(Vec::<String>::from_cbor(&c).unwrap()),
    }
}

#[test]
fn raw_values_are_not_temporal_atoms_or_effective_defaults() {
    let r = record(
        "---\ndue: 2026-06-10\nprojects: ['[[Projects/Work|Alias]]']\ntags: [task]\n'null': null\nflag: false\nzero: 0\nempty: ''\nmap: {b: 2, a: 1}\n---\n#inline\n",
    );
    let payload = capture(&r).unwrap();
    let raw = fields(&payload);
    assert_eq!(raw.get("due"), Some(&Value::Text("2026-06-10".into())));
    assert_eq!(
        raw.get("projects"),
        Some(&Value::List(vec![Value::Text(
            "[[Projects/Work|Alias]]".into()
        )]))
    );
    assert_eq!(
        raw.get("tags"),
        Some(&Value::List(vec![Value::Text("task".into())]))
    );
    assert_eq!(raw.get("null"), Some(&Value::Null));
    assert_eq!(raw.get("missing"), None);
    assert_eq!(raw.get("flag"), Some(&Value::Bool(false)));
    assert_eq!(raw.get("zero"), Some(&Value::Int(0)));
    assert_eq!(raw.get("empty"), Some(&Value::Text(String::new())));
    assert_eq!(
        raw,
        Document::parse_at(&r.path, &r.doc).frontmatter().clone()
    );
    assert_eq!(tags(&payload), Some(vec!["#inline".into(), "#task".into()]));
}

#[test]
fn cumulative_tag_work_never_resets_at_a_row_boundary() {
    let row = record("#task\n");
    let mut remaining = 100;
    assert!(super::capture(&row, &mut remaining, &mut candidate::Facts::default()).is_some());
    assert!(remaining < 100);
    let mut none = 0;
    assert!(super::capture(&row, &mut none, &mut candidate::Facts::default()).is_none());
    assert_eq!(none, 0);
}

#[test]
fn unavailable_and_known_empty_are_distinct() {
    assert_eq!(
        tags(&capture(&record("plain body\n")).unwrap()),
        Some(vec![])
    );
    assert_eq!(
        tags(&capture(&record("```\n#task\n```\n")).unwrap()),
        Some(vec![])
    );
    assert_eq!(
        tags(
            &capture(&record(
                "---\ntags: [task]\n---\nPrivate `#cppLive` PR #123\n```js\n#hidden\n```"
            ))
            .unwrap()
        ),
        Some(vec!["#task".into()])
    );
    assert_eq!(
        tags(&capture(&record("[link](target) #task")).unwrap()),
        Some(vec!["#task".into()])
    );
    // A bound can decide a row only in evaluation, so it stays a candidate.
    let bound = capture(&record("**#task**")).unwrap();
    assert!(matches!(
        cbor::decode(&bound.tags).unwrap(),
        Cbor::Map(entries) if entries.len() == 1
    ));
    let stmts = maintenance(&probe(false), &tx(record("**#task**"))).unwrap();
    assert!(stmts.iter().any(|stmt| {
        stmt.sql.contains("st_qraw_fact(")
            && matches!(stmt.params.as_slice(), [_, SqlValue::Integer(0)])
    }));
    // Unreadable frontmatter is a skipped row, not missing coverage.
    let unreadable = capture(&record("---\na: [\n---\n")).unwrap();
    assert!(unreadable.fields.is_empty() && unreadable.tags.is_empty());
    let mut bad = record("plain body");
    bad.revision = B32([0; 32]);
    assert!(capture(&bad).is_none());
    assert!(capture(&record(&"x".repeat(MAX_SOURCE + 1))).is_none());
}

struct Probe {
    generation: Option<([u8; 32], bool, i64)>,
    calls: Vec<Batch>,
}
impl IndexStorage for Probe {
    fn info(&self) -> IndexInfo {
        IndexInfo {
            durability: IndexDurability::Durable,
            opened: OpenState::Fresh,
            sqlite_version: 3_045_000,
        }
    }
    fn reset(&mut self) -> Result<(), IndexError> {
        unreachable!()
    }
    fn run(&mut self, batch: &Batch) -> Result<Vec<StmtResult>, IndexError> {
        self.calls.push(batch.clone());
        assert_eq!(batch.stmts.len(), 1);
        let statement = &batch.stmts[0];
        if statement.sql.contains("FROM st_qraw_state") {
            Ok(vec![StmtResult {
                columns: 3,
                values: self
                    .generation
                    .map_or_else(Vec::new, |(g, ready, version)| {
                        vec![
                            blob(&g),
                            SqlValue::Integer(i64::from(ready)),
                            SqlValue::Integer(version),
                        ]
                    }),
                ..StmtResult::default()
            }])
        } else if statement.sql.contains("FROM st_kv WHERE k='head'") {
            Ok(vec![StmtResult {
                columns: 1,
                ..StmtResult::default()
            }])
        } else {
            assert!(statement.sql.contains("CASE WHEN length(row)<=?"));
            Ok(vec![StmtResult {
                columns: 1,
                values: vec![SqlValue::Null; statement.params.len() - 2],
                ..StmtResult::default()
            }])
        }
    }
}
fn tx(row: RecordRow) -> Tx {
    Tx {
        query_index: Some(QueryIndexTx {
            generation: [7; 32],
            replace_specs: None,
            rows: vec![QueryIndexedRow {
                id: row.id,
                path: row.path.clone(),
                types: vec![],
                fields: vec![],
                body: None,
                mtime: mdbn_replica::store_query::QueryAtom {
                    kind: 255,
                    key: vec![],
                },
            }],
            publish_at: Some(Head::GENESIS),
            completes_backfill: false,
        }),
        records_put: vec![row],
        ..Tx::default()
    }
}
fn probe(ready: bool) -> Rc<RefCell<Probe>> {
    Rc::new(RefCell::new(Probe {
        generation: Some(([7; 32], ready, VERSION)),
        calls: vec![],
    }))
}

#[test]
fn ready_commits_only_capture_and_certify_touched_rows() {
    let p = probe(true);
    let r = record("---\ntags: [task]\n---\n#inline\n");
    let statements = maintenance(&p, &tx(r.clone())).unwrap();
    assert_eq!(p.borrow().calls.len(), 2);
    assert!(
        p.borrow()
            .calls
            .iter()
            .all(|b| b.stmts[0].sql.contains("FROM st_qraw_state")
                || b.stmts[0].sql.contains("FROM st_kv WHERE k='head'"))
    );
    assert!(
        statements
            .iter()
            .all(|s| s.sql != COVERAGE && s.sql != "DELETE FROM st_qraw")
    );
    assert_eq!(statements.last().unwrap().sql, TOUCHED);
    let insert = statements
        .iter()
        .find(|s| s.sql.starts_with("INSERT OR REPLACE INTO st_qraw("))
        .unwrap();
    assert_eq!(
        &insert.params[..4],
        &[
            blob(&r.id.0),
            blob(r.path.as_bytes()),
            blob(&r.revision.0),
            SqlValue::Integer(r.doc.len() as i64)
        ]
    );
}

#[test]
fn bulk_raw_inserts_preserve_every_tuple_across_binding_boundaries() {
    let mut batch = Tx::default();
    let mut update = tx(record("")).query_index.unwrap();
    update.rows.clear();
    for n in 1..=51 {
        let mut row = record("---\nstatus: open\n---\n#task");
        row.id = B16([n; 16]);
        let one = tx(row);
        batch.records_put.extend(one.records_put);
        update.rows.extend(one.query_index.unwrap().rows);
    }
    batch.query_index = Some(update);
    let stmts = maintenance(&probe(false), &batch).unwrap();
    for (table, width, statements) in [
        ("st_qraw(", 6, 4),
        ("st_qraw_fact(", 2, 2),
        ("st_qraw_atom(", 4, 3),
        ("st_qraw_tag(", 2, 2),
    ] {
        let inserts: Vec<_> = stmts
            .iter()
            .filter(|stmt| stmt.sql.starts_with("INSERT") && stmt.sql.contains(table))
            .collect();
        assert_eq!(inserts.len(), statements, "{table}");
        let ids: Vec<_> = inserts
            .iter()
            .flat_map(|stmt| {
                assert!(
                    stmt.params.len() <= crate::index_codec::CodecLimits::HOSTED.max_parameters
                );
                assert_eq!(stmt.params.len() % width, 0);
                stmt.params.chunks_exact(width).map(|row| row[0].clone())
            })
            .collect();
        assert_eq!(
            ids,
            (1..=51).map(|n| blob(&[n; 16])).collect::<Vec<_>>(),
            "{table}"
        );
    }
}

#[test]
fn rebuild_and_bad_optional_rows_never_publish_empty_success() {
    let p = probe(false);
    let statements = maintenance(&p, &tx(record("body"))).unwrap();
    assert_eq!(statements.last().unwrap().sql, COVERAGE);
    let oversized = "x".repeat(MAX_SOURCE + 1);
    let bad = maintenance(&p, &tx(record(&oversized))).unwrap();
    assert!(
        bad.iter()
            .any(|s| s.sql == "DELETE FROM st_qraw WHERE id=?")
    );
    assert!(bad.iter().all(|s| s.sql != COVERAGE));
    // Unready without poisoning the version: a rebuild would only reach this
    // same state, so it must not be forced on every open.
    assert_eq!(
        bad.last().unwrap().sql,
        "UPDATE st_qraw_state SET ready=0 WHERE slot=0"
    );
    assert!(bad.iter().all(|s| s.sql != invalidate()[0].sql));
    // Only the final transaction of a complete pass settles it.
    let mut last = tx(record(&oversized));
    last.query_index.as_mut().unwrap().completes_backfill = true;
    let last = maintenance(&p, &last).unwrap();
    assert_eq!(last.last().unwrap().sql, SETTLE);
    assert!(invalidate().iter().any(|s| s.sql == UNSETTLE));
    let mut cold = tx(record("body"));
    cold.records_put.clear();
    let cold = maintenance(&p, &cold).unwrap();
    assert_eq!(
        cold.last().unwrap().sql,
        "UPDATE st_qraw_state SET ready=0 WHERE slot=0"
    );
    assert!(
        p.borrow().calls.last().unwrap().stmts[0]
            .sql
            .contains("CASE WHEN length(row)<=?")
    );
}

#[test]
fn mismatched_publication_head_poisoning_precedes_raw_capture_or_coverage() {
    for actual in [
        None,
        Some(Head {
            seq: 2,
            chain: B32([2; 32]),
        }),
    ] {
        let p = probe(true);
        let mut update = tx(record("body"));
        update.head = actual;
        update.query_index.as_mut().unwrap().publish_at = Some(Head {
            seq: 1,
            chain: B32([1; 32]),
        });
        assert_eq!(maintenance(&p, &update).unwrap(), invalidate());
        assert_eq!(p.borrow().calls.len(), usize::from(actual.is_none()));
        assert!(
            p.borrow()
                .calls
                .iter()
                .all(|b| b.stmts[0].sql.contains("FROM st_kv WHERE k='head'"))
        );
    }
}

#[test]
fn deletes_and_snapshot_swaps_preserve_atomic_coverage_rules() {
    let p = probe(true);
    let mut deletion = tx(record("body"));
    deletion.records_del.push(B16([2; 16]));
    let out = maintenance(&p, &deletion).unwrap();
    assert_eq!(out.iter().filter(|s| s.sql == TOUCHED).count(), 2);
    let swapped = maintenance(
        &p,
        &Tx {
            stage: Stage::Swap,
            ..Tx::default()
        },
    )
    .unwrap();
    assert!(swapped.iter().any(|s| s.sql == "DELETE FROM st_qraw"));
    assert_eq!(swapped[0].sql, invalidate()[0].sql);
    assert!(
        maintenance(
            &p,
            &Tx {
                stage: Stage::Put,
                ..Tx::default()
            }
        )
        .unwrap()
        .is_empty()
    );
    assert_eq!(
        maintenance(
            &p,
            &Tx {
                records_del: vec![B16([2; 16])],
                ..Tx::default()
            }
        )
        .unwrap(),
        invalidate()
    );
}

#[test]
fn an_unready_projection_rechecks_coverage_only_when_a_record_changes() {
    let p = probe(false);
    // An attachment or metadata commit touches no record: coverage cannot
    // change, so no whole-collection scan.
    let mut quiet = tx(record("body"));
    quiet.records_put.clear();
    quiet.query_index.as_mut().unwrap().rows.clear();
    let quiet = maintenance(&p, &quiet).unwrap();
    assert!(quiet.iter().all(|s| s.sql != COVERAGE));
    assert!(quiet.iter().all(|s| s.sql != invalidate()[0].sql));
    // A record write may complete it.
    let statements = maintenance(&p, &tx(record("body"))).unwrap();
    assert_eq!(statements.last().unwrap().sql, COVERAGE);
    // So may the final transaction of a backfill pass, even with no rows (a
    // trailing empty page after earlier unpublished pages).
    let mut last = tx(record("body"));
    last.records_put.clear();
    let update = last.query_index.as_mut().unwrap();
    update.rows.clear();
    update.completes_backfill = true;
    let last = maintenance(&p, &last).unwrap();
    assert!(last.iter().any(|s| s.sql == COVERAGE));
}

#[test]
fn an_unreadable_record_is_covered_but_never_served() {
    // Frontmatter that does not parse, and frontmatter over the structural
    // limits (one value over 64 KiB, tasknotes-app).
    let oversized = format!("---\nquote: \"{}\"\n---\n", "x".repeat(70 * 1024));
    for doc in ["---\ntags: [unclosed\n---\n", oversized.as_str()] {
        let p = probe(false);
        let statements = maintenance(&p, &tx(record(doc))).unwrap();
        let row = statements
            .iter()
            .find(|s| s.sql.starts_with("INSERT OR REPLACE INTO st_qraw("))
            .expect("an unreadable record keeps a row");
        assert!(matches!(
            row.params.as_slice(),
            [.., SqlValue::Blob(fields), SqlValue::Blob(tags)] if fields.is_empty() && tags.is_empty()
        ));
        // Stale candidate facts go; none are written, and coverage is certified.
        assert!(
            statements
                .iter()
                .any(|s| s.sql == "DELETE FROM st_qraw_fact WHERE id IN (?)"
                    && s.params == [blob(&[1; 16])])
        );
        assert!(
            statements
                .iter()
                .all(|s| !s.sql.starts_with("INSERT OR FAIL INTO st_qraw_fact"))
        );
        assert_eq!(statements.last().unwrap().sql, COVERAGE);
        assert!(
            statements
                .iter()
                .all(|s| s.sql != "UPDATE st_qraw_state SET ready=0 WHERE slot=0")
        );
    }
}
