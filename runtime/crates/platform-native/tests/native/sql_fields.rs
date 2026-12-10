use super::*;

#[path = "sql_fields/bases.rs"]
mod bases;
use mdbn_core::query::{
    FieldRef,
    indexed::{SortAtom, TemporalHint},
    topk::{KeyedRecord, compare},
};
use mdbn_core::types::Catalog;
use mdbn_core::value::Value as CoreValue;
use mdbn_store_file::SqlStore;
use mdbn_store_file::index::{IndexError, StmtResult};
use mdbn_store_file::testing::B16;
use mdbn_store_file::testing::replica::plan::{project_record_query_index_row, query_index_fields};
use mdbn_store_file::testing::replica::store::{Head, RecordMeta, RecordRow, StoreError};
use mdbn_store_file::testing::replica::store_query::*;

type CapturedSql = Rc<RefCell<Vec<(String, Vec<SqlValue>)>>>;

struct Trace {
    inner: SqliteIndex,
    blob_reads: Rc<Cell<usize>>,
    key_reads: Rc<Cell<usize>>,
    full_coverage_checks: Rc<Cell<usize>>,
    orphan_scans: Rc<Cell<usize>>,
    captured: Option<CapturedSql>,
}
impl IndexStorage for Trace {
    fn info(&self) -> mdbn_store_file::index::IndexInfo {
        self.inner.info()
    }
    fn reset(&mut self) -> Result<(), IndexError> {
        self.inner.reset()
    }
    fn run(&mut self, batch: &Batch) -> Result<Vec<StmtResult>, IndexError> {
        for s in &batch.stmts {
            if let Some(captured) = &self.captured {
                captured
                    .borrow_mut()
                    .push((s.sql.clone(), s.params.clone()));
            }
            if s.sql.contains("FROM st_qraw") {
                assert!(
                    s.params.len()
                        <= mdbn_store_file::index_codec::CodecLimits::HOSTED.max_parameters
                );
            }
            if s.sql
                .contains("(SELECT count(*) FROM st_qrecord)=(SELECT count(*) FROM st_rec)")
            {
                self.full_coverage_checks
                    .set(self.full_coverage_checks.get() + 1);
            }
            if s.sql.starts_with("UPDATE st_qstate SET ready=0")
                && s.sql
                    .contains("EXISTS(SELECT 1 FROM st_qrecord q LEFT JOIN st_rec r")
            {
                self.orphan_scans.set(self.orphan_scans.get() + 1);
            }
            if s.sql.contains("SELECT row FROM st_rec") {
                self.blob_reads.set(self.blob_reads.get() + 1);
            }
            if s.sql.contains("SELECT q.id,length(r.row)")
                && !s.sql.contains("length(f")
                && !s.sql.contains("length(q.path)")
            {
                self.key_reads.set(self.key_reads.get() + 1);
            }
        }
        self.inner.run(batch)
    }
}
fn catalog() -> Catalog {
    let c = Catalog::load([
        ("mdbase.yaml", "spec_version: \"0.3.0\"\n"),
        (
            "_types/task.md",
            "---\nkind: mdbase.type\nname: task\nmatch: {path_glob: 'tasks/*.md'}\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n",
        ),
    ]);
    assert!(c.is_valid(), "{:?}", c.issues());
    c
}
fn id(n: u16) -> B16 {
    let mut b = [0; 16];
    b[..2].copy_from_slice(&n.to_be_bytes());
    B16(b)
}
fn row(n: u16, fields: &str) -> RecordRow {
    let doc = format!("---\n{fields}\n---\nbody\n");
    let path = format!("tasks/{n:04}.md");
    RecordRow {
        id: id(n),
        path_key: mdbn_core::paths::path_key(&path),
        path,
        revision: revision(doc.as_bytes()),
        doc,
        modified_seq: 0,
        mtime: None,
        bucket: 0,
        meta: RecordMeta::default(),
    }
}
fn field(name: &str) -> FieldRef {
    FieldRef::Effective(vec![name.into()])
}
type Fixture = (
    SqlStore<Trace>,
    Rc<RefCell<Trace>>,
    Rc<Cell<usize>>,
    Rc<Cell<usize>>,
    Vec<FieldRef>,
);
fn open(name: &str, rows: Vec<RecordRow>, names: &[&str]) -> Fixture {
    let path = scratch(name);
    let blobs = Rc::new(Cell::new(0));
    let keys = Rc::new(Cell::new(0));
    let index = Rc::new(RefCell::new(Trace {
        inner: SqliteIndex::open(path.join("index.sqlite"), IndexDurability::Durable).unwrap(),
        blob_reads: blobs.clone(),
        key_reads: keys.clone(),
        full_coverage_checks: Rc::new(Cell::new(0)),
        orphan_scans: Rc::new(Cell::new(0)),
        captured: None,
    }));
    let mut store = SqlStore::open(index.clone()).unwrap();
    let refs: Vec<_> = names.iter().map(|n| field(n)).collect();
    let specs = query_index_fields(&refs, 8192).unwrap();
    let c = catalog();
    let projected = rows
        .iter()
        .map(|r| project_record_query_index_row(&c, r, &refs, 8192).unwrap())
        .collect();
    store
        .commit(Tx {
            records_put: rows,
            query_index: Some(QueryIndexTx {
                generation: [7; 32],
                replace_specs: Some(specs),
                rows: projected,
                publish_at: Some(Head::GENESIS),
                completes_backfill: false,
            }),
            ..Tx::default()
        })
        .unwrap();
    assert!(store.query_index_state().unwrap().unwrap().ready);
    (store, index, blobs, keys, refs)
}
fn atom(v: CoreValue) -> QueryAtom {
    let a = SortAtom::from_value(Some(&v), TemporalHint::None, 8192).unwrap();
    QueryAtom {
        kind: a.kind() as u8,
        key: a.key().to_vec(),
    }
}

#[test]
fn hosted_cache_fences_old_coverage_and_keeps_legacy_body_rows() {
    let (store, index, _, _, _) = open(
        "hosted-projection-retirement",
        vec![row(1, "priority: 1")],
        &["priority"],
    );
    drop(store);
    let open_cache = || mdbn_store_file::LogCache::open(index.clone(), Default::default()).unwrap();
    let old_projection = || {
        index
            .borrow_mut()
            .run(&Batch {
                mode: BatchMode::Autocommit,
                stmts: vec![Stmt::new("SELECT count(*) FROM st_qbody_n", vec![])],
            })
            .unwrap()[0]
            .values
            .clone()
    };
    assert_eq!(old_projection(), vec![SqlValue::Integer(1)]);
    let mut cache = open_cache();
    let rows = vec![row(1, "priority: 2"), row(2, "priority: 3")];
    cache
        .commit(Tx {
            records_put: rows.clone(),
            ..Tx::default()
        })
        .unwrap();
    drop(cache);
    let mut cache = open_cache();
    assert!(cache.query_index_supported());
    assert_eq!(cache.record_count().unwrap(), 2);
    assert!(!cache.query_index_state().unwrap().unwrap().ready);
    assert_eq!(old_projection(), vec![SqlValue::Integer(1)]);

    let catalog = catalog();
    let projected = rows
        .iter()
        .map(|row| {
            let mut projection = project_record_query_index_row(&catalog, row, &[], 8192).unwrap();
            projection.body = None;
            projection
        })
        .collect();
    cache
        .commit(Tx {
            query_index: Some(QueryIndexTx {
                generation: [8; 32],
                replace_specs: Some(vec![]),
                rows: projected,
                publish_at: Some(Head::GENESIS),
                completes_backfill: true,
            }),
            ..Tx::default()
        })
        .unwrap();
    let state = cache.query_index_state().unwrap().unwrap();
    assert!(state.ready);
    assert_eq!(state.generation, [8; 32]);
    assert_eq!(old_projection(), vec![SqlValue::Integer(1)]);
    assert!(cache.query_projection_state().unwrap().is_none());
}
fn request(store: &SqlStore<Trace>, refs: &[FieldRef]) -> QueryIndexRequest {
    let state = store.query_index_state().unwrap().unwrap();
    QueryIndexRequest {
        generation: state.generation,
        head: state.head,
        predicate: QueryPredicate::All,
        order: query_index_fields(refs, 8192)
            .unwrap()
            .into_iter()
            .map(|f| QueryOrder {
                column: QueryColumn::Field(f),
                descending: false,
            })
            .collect(),
        after: None,
        offset: 0,
        limit: 1000,
        max_key_bytes: 1 << 20,
        count_matches: true,
    }
}
#[test]
fn indexed_selection_matches_core_mixed_oracle_and_descending_id_ties() {
    let rows = vec![
        row(8, "priority: null\npoints: 1"),
        row(2, "priority: 4\npoints: 1"),
        row(1, "priority: 4.0\npoints: 1"),
        row(3, "priority: 'four'\npoints: 1"),
        row(4, "priority: true\npoints: 1"),
        row(5, "points: 1"),
    ];
    let (store, _, blobs, _, refs) =
        open("query_index_oracle", rows.clone(), &["priority", "points"]);
    for descending in [false, true] {
        let mut req = request(&store, &refs);
        for o in &mut req.order {
            o.descending = descending;
        }
        let result = store.query_index_page(&req).unwrap().unwrap();
        let c = catalog();
        let mut oracle: Vec<_> = rows
            .iter()
            .map(|r| {
                let p = project_record_query_index_row(&c, r, &refs, 8192).unwrap();
                KeyedRecord {
                    id: mdbn_store_file::testing::replica::convert::uuid(&r.id),
                    path: r.path.clone(),
                    keys: p
                        .fields
                        .iter()
                        .map(|f| SortAtom::from_parts(f.atom.kind, &f.atom.key, 8192).unwrap())
                        .collect(),
                }
            })
            .collect();
        let dirs = vec![
            if descending {
                mdbn_core::query::Direction::Desc
            } else {
                mdbn_core::query::Direction::Asc
            };
            refs.len()
        ];
        oracle.sort_by(|a, b| compare(a, b, &dirs));
        assert_eq!(
            result.rows.iter().map(|r| r.id).collect::<Vec<_>>(),
            oracle
                .iter()
                .map(|r| mdbn_store_file::testing::replica::convert::wuuid(&r.id))
                .collect::<Vec<_>>()
        );
        assert_eq!(result.total_matches, Some(6));
        assert!(!result.has_more);
        // An offset page is exactly that slice of the full order (keys only).
        for (offset, limit) in [(0u64, 2u32), (2, 2), (4, 2), (5, 3), (6, 1)] {
            let mut paged = req.clone();
            paged.offset = offset;
            paged.limit = limit;
            let page = store.query_index_page(&paged).unwrap().unwrap();
            let want: Vec<_> = result
                .rows
                .iter()
                .skip(offset as usize)
                .take(limit as usize)
                .map(|r| r.id)
                .collect();
            assert_eq!(page.rows.iter().map(|r| r.id).collect::<Vec<_>>(), want);
            assert_eq!(page.total_matches, Some(6));
            assert_eq!(
                page.has_more,
                offset + u64::from(limit) < 6,
                "{offset}+{limit}"
            );
        }
        let ids: Vec<_> = result
            .rows
            .iter()
            .filter(|r| r.id == id(1) || r.id == id(2))
            .map(|r| r.id)
            .collect();
        assert_eq!(ids, [id(1), id(2)]);
    }
    assert_eq!(blobs.get(), 0, "ID/key selection must not hydrate source");
}
/// A record whose path order need not follow its ID order.
fn row_at(n: u16, path: &str, fields: &str) -> RecordRow {
    RecordRow {
        path_key: mdbn_core::paths::path_key(path),
        path: path.into(),
        ..row(n, fields)
    }
}
/// Every keyset page of `req` at `limit`, as `(id, path)` in order.
fn keyset_pages(
    store: &SqlStore<Trace>,
    req: &QueryIndexRequest,
    limit: u32,
) -> Vec<(B16, String)> {
    let mut req = QueryIndexRequest {
        limit,
        count_matches: false,
        ..req.clone()
    };
    let mut out = Vec::new();
    loop {
        let page = store.query_index_page(&req).unwrap().unwrap();
        assert!(page.rows.len() <= limit as usize);
        out.extend(page.rows.iter().map(|r| (r.id, r.path.clone())));
        if !page.has_more {
            return out;
        }
        req.after = page.rows.last().cloned();
    }
}
#[test]
fn ties_follow_ascending_path_in_both_directions_across_keyset_pages_and_renames() {
    // Path order is the reverse of ID order within the `open` run, and "Z"
    // precedes "a" in code-point order.
    let rows = vec![
        row_at(1, "tasks/e.md", "status: open\npoints: 1"),
        row_at(2, "tasks/d.md", "status: open\npoints: 1"),
        row_at(3, "tasks/c.md", "status: open\npoints: 1"),
        row_at(4, "tasks/b.md", "status: open\npoints: 1"),
        row_at(5, "tasks/a.md", "status: open\npoints: 1"),
        row_at(6, "tasks/Z.md", "status: open\npoints: 1"),
        row_at(7, "tasks/f.md", "status: done\npoints: 1"),
    ];
    let (mut store, _, blobs, _, refs) = open("query_index_path_ties", rows, &["status", "points"]);
    let paths = |rows: &[(B16, String)]| -> Vec<String> {
        rows.iter()
            .map(|(_, p)| {
                p.trim_start_matches("tasks/")
                    .trim_end_matches(".md")
                    .to_owned()
            })
            .collect()
    };
    let check = |store: &SqlStore<Trace>, open_run: &[&str]| {
        let all = request(store, &refs);
        // One term drives the field index; two terms sort within its leading run.
        for terms in [1usize, 2] {
            for descending in [false, true] {
                let mut req = all.clone();
                req.order.truncate(terms);
                for o in &mut req.order {
                    o.descending = descending;
                }
                let mut want: Vec<&str> = open_run.to_vec();
                if descending {
                    want.push("f");
                } else {
                    want.insert(0, "f");
                }
                // Page boundaries fall inside the run of ties at every size.
                for limit in [1u32, 2, 3, 1000] {
                    let got = keyset_pages(store, &req, limit);
                    assert_eq!(
                        paths(&got),
                        want,
                        "terms={terms} desc={descending} limit={limit}"
                    );
                }
                let whole = store.query_index_page(&req).unwrap().unwrap();
                for (offset, limit) in [(0u64, 3u32), (2, 3), (5, 2)] {
                    let mut paged = req.clone();
                    paged.offset = offset;
                    paged.limit = limit;
                    let page = store.query_index_page(&paged).unwrap().unwrap();
                    assert_eq!(
                        page.rows,
                        whole.rows[offset as usize..][..limit as usize],
                        "terms={terms} desc={descending} offset={offset}"
                    );
                }
            }
        }
        // No order term at all is path order.
        let mut req = all.clone();
        req.order.clear();
        let mut by_path: Vec<&str> = open_run.to_vec();
        by_path.push("f");
        by_path.sort_unstable();
        assert_eq!(paths(&keyset_pages(store, &req, 2)), by_path);
    };
    check(&store, &["Z", "a", "b", "c", "d", "e"]);

    // A rename moves the record within the run; its old position is gone.
    let moved = row_at(3, "tasks/0.md", "status: open\npoints: 1");
    let projected = project_record_query_index_row(&catalog(), &moved, &refs, 8192).unwrap();
    store
        .commit(Tx {
            records_put: vec![moved],
            query_index: Some(QueryIndexTx {
                generation: [7; 32],
                replace_specs: None,
                rows: vec![projected],
                publish_at: Some(Head::GENESIS),
                completes_backfill: false,
            }),
            ..Tx::default()
        })
        .unwrap();
    assert!(store.query_index_state().unwrap().unwrap().ready);
    check(&store, &["0", "Z", "a", "b", "d", "e"]);
    assert_eq!(
        blobs.get(),
        0,
        "path ties are selected from the index alone"
    );
}
#[test]
fn typed_numeric_range_excludes_wrong_kinds_and_keyset_pages_are_exact() {
    let (store, _, blobs, _, refs) = open(
        "query_index_numeric",
        vec![
            row(1, "priority: 4"),
            row(2, "priority: 5"),
            row(3, "priority: 'z'"),
            row(4, "priority: null"),
            row(5, "priority: [10]"),
        ],
        &["priority"],
    );
    let mut req = request(&store, &refs);
    req.limit = 1;
    req.predicate = QueryPredicate::And(vec![
        QueryPredicate::Types(vec!["task".into()]),
        QueryPredicate::Compare {
            column: req.order[0].column.clone(),
            op: QueryCompare::Ge,
            value: atom(CoreValue::Int(4)),
        },
    ]);
    req.order[0].descending = true;
    let first = store.query_index_page(&req).unwrap().unwrap();
    assert_eq!(first.total_matches, Some(2));
    assert_eq!(first.rows[0].id, id(2));
    assert!(first.has_more);
    req.after = first.rows.last().cloned();
    let second = store.query_index_page(&req).unwrap().unwrap();
    assert_eq!(second.rows[0].id, id(1));
    assert_eq!(second.total_matches, Some(2));
    assert!(!second.has_more);
    req.limit = 0;
    req.after = None;
    let zero = store.query_index_page(&req).unwrap().unwrap();
    assert!(zero.rows.is_empty());
    assert_eq!(zero.total_matches, Some(2));
    assert!(zero.has_more);
    assert_eq!(blobs.get(), 0);
}
#[test]
fn core_profile_maps_mixed_case_membership_and_unknown_types_without_hydration() {
    use mdbn_store_file::testing::replica::plan::QueryProjectionContext;
    let resources=vec![("mdbase.yaml".into(),"spec_version: \"0.3.0\"\n".into()),("_types/task.md".into(),"---\nkind: mdbase.type\nname: TASK\nmatch: {path_glob: 'tasks/*.md'}\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n".into())];
    let preferred = vec![field("priority")];
    let sem = mdbn_core::semantics::SEM;
    let ctx = QueryProjectionContext::capture(
        &resources,
        mdbn_store_file::testing::Sem {
            major: sem.major,
            minor: sem.minor,
        },
        &preferred,
        8192,
    )
    .unwrap();
    let (mut store, _, blobs, _, _) = open("query_index_core_profile", vec![], &["priority"]);
    let rows = vec![row(1, "priority: 4"), row(2, "priority: 1")];
    let projected = rows.iter().map(|r| ctx.project_row(r).unwrap()).collect();
    store
        .commit(Tx {
            records_put: rows,
            query_index: Some(QueryIndexTx {
                generation: ctx.generation(),
                replace_specs: Some(ctx.fields().to_vec()),
                rows: projected,
                publish_at: Some(Head::GENESIS),
                completes_backfill: false,
            }),
            ..Tx::default()
        })
        .unwrap();
    for spelling in ["TASK", "task", "TaSk", "unknown"] {
        let q = mdbn_core::query::Query {
            types: vec![spelling.into()],
            where_: Some("priority >= 4".into()),
            ..Default::default()
        };
        let plan = mdbn_core::query::compile(&q, ctx.catalog()).unwrap();
        let profile = mdbn_core::query::profile::lower(&plan, ctx.catalog()).unwrap();
        let req = QueryIndexRequest {
            count_matches: true,
            ..QueryIndexRequest::from_profile(&profile, &ctx, Head::GENESIS, 50, 1 << 20).unwrap()
        };
        let selected = store.query_index_page(&req).unwrap().unwrap();
        assert_eq!(
            selected.total_matches,
            Some(if spelling == "unknown" { 0 } else { 1 })
        );
    }
    assert_eq!(blobs.get(), 0);
    let q = mdbn_core::query::Query {
        where_: Some("unmaterialized == 4".into()),
        ..Default::default()
    };
    let plan = mdbn_core::query::compile(&q, ctx.catalog()).unwrap();
    let profile = mdbn_core::query::profile::lower(&plan, ctx.catalog()).unwrap();
    assert!(QueryIndexRequest::from_profile(&profile, &ctx, Head::GENESIS, 50, 1 << 20).is_err());
    assert_eq!(blobs.get(), 0);
}
#[test]
fn key_budget_preflight_and_invalid_ast_never_copy_keys_or_source() {
    let (store, _, blobs, keys, refs) = open(
        "query_index_key_preflight",
        vec![
            row(1, "priority: 'abcdefghijklmnop'"),
            row(2, "priority: 'qrstuvwxyz'"),
        ],
        &["priority"],
    );
    let mut req = request(&store, &refs);
    req.max_key_bytes = 1;
    assert_eq!(store.query_index_page(&req), Err(StoreError::Full));
    assert_eq!(keys.get(), 0);
    assert_eq!(blobs.get(), 0);
    req.limit = 1001;
    assert_eq!(store.query_index_page(&req), Err(StoreError::Full));
    req.limit = 1000;
    req.max_key_bytes = 1 << 20;
    for _ in 0..18 {
        req.predicate = QueryPredicate::And(vec![req.predicate]);
    }
    assert_eq!(store.query_index_page(&req), Err(StoreError::Full));
    assert_eq!(keys.get(), 0);
}
#[test]
fn optional_projection_failures_commit_valid_records_but_fence_queries() {
    for cause in ["missing", "generation", "wide"] {
        let (mut store, _, _, _, refs) = open(
            &format!("query_index_failsoft_{cause}"),
            vec![row(1, "priority: 4")],
            &["priority"],
        );
        let r = row(1, "priority: 9");
        let c = catalog();
        let mut projection = project_record_query_index_row(&c, &r, &refs, 8192).unwrap();
        if cause == "wide" {
            projection.fields[0].atom.key = vec![1; 9000];
        }
        let update = if cause == "missing" {
            None
        } else {
            Some(QueryIndexTx {
                generation: if cause == "generation" {
                    [8; 32]
                } else {
                    [7; 32]
                },
                replace_specs: None,
                rows: vec![projection],
                publish_at: None,
                completes_backfill: false,
            })
        };
        store
            .commit(Tx {
                records_put: vec![r.clone()],
                query_index: update,
                ..Tx::default()
            })
            .unwrap();
        assert_eq!(store.record(&r.id).unwrap().unwrap().doc, r.doc);
        assert!(!store.query_index_state().unwrap().unwrap().ready);
        assert!(store.query_index_page(&request(&store, &refs)).is_err());
        // A later valid update of ANOTHER record cannot count stale retained
        // fields as coverage and accidentally re-activate this changed row.
        let other = row(2, "priority: 3");
        let other_projection = project_record_query_index_row(&c, &other, &refs, 8192).unwrap();
        store
            .commit(Tx {
                records_put: vec![other],
                query_index: Some(QueryIndexTx {
                    generation: [7; 32],
                    replace_specs: None,
                    rows: vec![other_projection],
                    publish_at: Some(Head::GENESIS),
                    completes_backfill: false,
                }),
                ..Tx::default()
            })
            .unwrap();
        assert!(!store.query_index_state().unwrap().unwrap().ready);
    }
}
#[test]
#[ignore = "manual release-only backend timing, not LAB/server qualification"]
fn indexed_sql_warm_10k_backend_timing() {
    use std::time::Instant;
    let (mut store, _, blobs, _, refs) =
        open("query_index_10k_bench", vec![], &["priority", "points"]);
    let c = catalog();
    for first in (0u16..10_000).step_by(64) {
        let rows: Vec<_> = (first..first.saturating_add(64).min(10_000))
            .map(|i| row(i, &format!("priority: {}\npoints: {}", i % 10, i % 31)))
            .collect();
        let projected = rows
            .iter()
            .map(|r| project_record_query_index_row(&c, r, &refs, 8192).unwrap())
            .collect();
        store
            .commit(Tx {
                records_put: rows,
                query_index: Some(QueryIndexTx {
                    generation: [7; 32],
                    replace_specs: None,
                    rows: projected,
                    publish_at: Some(Head::GENESIS),
                    completes_backfill: false,
                }),
                ..Tx::default()
            })
            .unwrap();
    }
    let mut req = request(&store, &refs);
    req.limit = 50;
    req.order[0].descending = true;
    req.order[1].descending = true;
    req.order.push(QueryOrder {
        column: QueryColumn::Path,
        descending: false,
    });
    req.predicate = QueryPredicate::And(vec![
        QueryPredicate::Types(vec!["task".into()]),
        QueryPredicate::Compare {
            column: req.order[0].column.clone(),
            op: QueryCompare::Ge,
            value: atom(CoreValue::Int(4)),
        },
    ]);
    let mut timings = Vec::new();
    for _ in 0..21 {
        let start = Instant::now();
        let page = store.query_index_page(&req).unwrap().unwrap();
        assert_eq!(page.total_matches, Some(6000));
        assert_eq!(page.rows.len(), 50);
        assert!(page.has_more);
        timings.push(start.elapsed().as_micros());
    }
    timings.sort();
    eprintln!(
        "backend_only_10k_top50 median_us={} p95_us={} total_matches=6000 source_blob_reads={}",
        timings[10],
        timings[19],
        blobs.get()
    );
    assert_eq!(blobs.get(), 0);
}
#[test]
fn neutral_store_budget_is_shared_across_pages_and_stale_restart() {
    let (store, _, blobs, _, refs) = open(
        "query_index_shared_budget",
        vec![row(1, "priority: 4"), row(2, "priority: 5")],
        &["priority"],
    );
    let req = request(&store, &refs);
    let selected = store.query_index_page(&req).unwrap().unwrap();
    let total_bytes = selected.rows.iter().map(|r| r.encoded_bytes).sum();
    let mut budget = QueryBudget::new(2, total_bytes);
    store
        .hydrate_query_at(&[id(1)], req.head, &mut budget)
        .unwrap();
    store
        .hydrate_query_at(&[id(2)], req.head, &mut budget)
        .unwrap();
    assert_eq!(budget.records_left(), 0);
    assert_eq!(budget.bytes_left(), 0);
    let reads = blobs.get();
    assert_eq!(
        store.hydrate_query_at(&[id(1)], req.head, &mut budget),
        Err(StoreError::Full)
    );
    assert_eq!(
        blobs.get(),
        reads,
        "same request never gets a renewed hydration budget"
    );
    let mut stale_req = req.clone();
    stale_req.generation = [8; 32];
    assert!(store.query_index_page(&stale_req).is_err());
    assert_eq!(
        budget.records_left(),
        0,
        "selection restart cannot refresh work"
    );
}
#[test]
fn deletion_keeps_null_coverage_and_nonlive_projection_cannot_keep_ready() {
    let (mut store, _, _, _, refs) = open(
        "query_index_delete_coverage",
        vec![row(1, "priority: null"), row(2, "body_only: true")],
        &["priority"],
    );
    let mut req = request(&store, &refs);
    req.predicate = QueryPredicate::Compare {
        column: req.order[0].column.clone(),
        op: QueryCompare::Eq,
        value: QueryAtom {
            kind: 255,
            key: vec![],
        },
    };
    assert_eq!(
        store.query_index_page(&req).unwrap().unwrap().total_matches,
        Some(2)
    );
    store
        .commit(Tx {
            records_del: vec![id(1)],
            ..Tx::default()
        })
        .unwrap();
    assert!(store.query_index_state().unwrap().unwrap().ready);
    assert_eq!(
        store.query_index_page(&req).unwrap().unwrap().total_matches,
        Some(1)
    );
    let fake =
        project_record_query_index_row(&catalog(), &row(99, "priority: 8"), &refs, 8192).unwrap();
    store
        .commit(Tx {
            query_index: Some(QueryIndexTx {
                generation: [7; 32],
                replace_specs: None,
                rows: vec![fake],
                publish_at: None,
                completes_backfill: false,
            }),
            ..Tx::default()
        })
        .unwrap();
    assert!(!store.query_index_state().unwrap().unwrap().ready);
}
/// The whole-index orphan scan guards index-only updates of a ready index. A
/// rebuild's pages are unready, so per page it could change nothing and would
/// make a backfill of N records run N/page scans over the index built so far.
#[test]
fn backfill_pages_skip_the_whole_index_orphan_scan() {
    let rows: Vec<_> = (1..=6).map(|n| row(n, "priority: 1")).collect();
    let (mut store, index, _, _, refs) =
        open("query_index_backfill_scans", rows.clone(), &["priority"]);
    let scans = || index.borrow().orphan_scans.get();
    let specs = query_index_fields(&refs, 8192).unwrap();
    let pages: Vec<_> = rows.chunks(2).collect();
    for (at, page) in pages.iter().enumerate() {
        let last = at + 1 == pages.len();
        store
            .commit(Tx {
                query_index: Some(QueryIndexTx {
                    generation: [8; 32],
                    replace_specs: (at == 0).then(|| specs.clone()),
                    rows: page
                        .iter()
                        .map(|r| project_record_query_index_row(&catalog(), r, &refs, 8192))
                        .collect::<Result<_, _>>()
                        .unwrap(),
                    publish_at: last.then_some(Head::GENESIS),
                    completes_backfill: last,
                }),
                ..Tx::default()
            })
            .unwrap();
        assert_eq!(store.query_index_state().unwrap().unwrap().ready, last);
    }
    assert_eq!(scans(), 0, "no backfill page scans the whole index");
    // An index-only update of the ready index is still checked, once.
    let fake =
        project_record_query_index_row(&catalog(), &row(99, "priority: 8"), &refs, 8192).unwrap();
    store
        .commit(Tx {
            query_index: Some(QueryIndexTx {
                generation: [8; 32],
                replace_specs: None,
                rows: vec![fake],
                publish_at: None,
                completes_backfill: false,
            }),
            ..Tx::default()
        })
        .unwrap();
    assert_eq!(scans(), 1);
    assert!(!store.query_index_state().unwrap().unwrap().ready);
}
#[test]
fn statement_overflow_fallback_erases_stale_coverage_before_later_publication() {
    let (mut store, _, _, _, refs) = open(
        "query_index_statement_overflow",
        vec![row(1, "priority: 4"), row(2, "priority: 5")],
        &["priority"],
    );
    let changed_resource = "spec_version: \"0.3.0\"\n";
    let mut projected =
        project_record_query_index_row(&catalog(), &row(1, "priority: 4"), &refs, 8192).unwrap();
    // 64 distinct canonical type memberships maximize valid per-row derived
    // statements. This test isolates the aggregate statement fallback path.
    projected.types = (0..64).map(|i| format!("type{i}")).collect();
    let meta = (0..16_350)
        .map(|i| (format!("overflow_probe_{i}"), Some(vec![0])))
        .collect();
    store
        .commit(Tx {
            meta,
            resources_put: vec![("mdbase.yaml".into(), changed_resource.into())],
            query_index: Some(QueryIndexTx {
                generation: [8; 32],
                replace_specs: Some(query_index_fields(&refs, 8192).unwrap()),
                rows: vec![projected],
                publish_at: Some(Head::GENESIS),
                completes_backfill: false,
            }),
            ..Tx::default()
        })
        .unwrap();
    assert_eq!(
        store.resource("mdbase.yaml").unwrap().as_deref(),
        Some(changed_resource)
    );
    assert!(
        !store.query_index_state().unwrap().unwrap().ready,
        "aggregate overflow must invalidate optional index only"
    );
    let other = row(2, "priority: 6");
    let p = project_record_query_index_row(&catalog(), &other, &refs, 8192).unwrap();
    store
        .commit(Tx {
            records_put: vec![other],
            query_index: Some(QueryIndexTx {
                generation: [7; 32],
                replace_specs: None,
                rows: vec![p],
                publish_at: Some(Head::GENESIS),
                completes_backfill: false,
            }),
            ..Tx::default()
        })
        .unwrap();
    assert!(
        !store.query_index_state().unwrap().unwrap().ready,
        "unchanged stale projection cannot be republished after fallback"
    );
}
#[test]
fn coverage_publication_and_real_sql_failure_are_not_fake_ready_or_ack() {
    let (mut store, index, _, _, refs) = open(
        "query_index_coverage",
        vec![row(1, "priority: 4"), row(2, "priority: 5")],
        &["priority"],
    );
    let p =
        project_record_query_index_row(&catalog(), &row(1, "priority: 4"), &refs, 8192).unwrap();
    store
        .commit(Tx {
            query_index: Some(QueryIndexTx {
                generation: [8; 32],
                replace_specs: Some(query_index_fields(&refs, 8192).unwrap()),
                rows: vec![p],
                publish_at: Some(Head::GENESIS),
                completes_backfill: false,
            }),
            ..Tx::default()
        })
        .unwrap();
    assert!(
        !store.query_index_state().unwrap().unwrap().ready,
        "a caller publication is not coverage proof"
    );
    index.borrow_mut().run(&Batch { mode:BatchMode::Transaction,stmts:vec![Stmt::new("CREATE TRIGGER stop_field BEFORE INSERT ON st_field BEGIN SELECT RAISE(ABORT,'injected field failure'); END",vec![])] }).unwrap();
    let r = row(1, "priority: 10");
    let p = project_record_query_index_row(&catalog(), &r, &refs, 8192).unwrap();
    assert!(
        store
            .commit(Tx {
                records_put: vec![r],
                query_index: Some(QueryIndexTx {
                    generation: [8; 32],
                    replace_specs: None,
                    rows: vec![p],
                    publish_at: None,
                    completes_backfill: false,
                }),
                ..Tx::default()
            })
            .is_err()
    );
    assert!(
        store
            .record(&id(1))
            .unwrap()
            .unwrap()
            .doc
            .contains("priority: 4"),
        "real SQL error must roll back accompanying authoritative write"
    );
}

#[test]
fn later_projection_row_constraint_rolls_back_the_store_batch() {
    for deferred in [false, true] {
        let (mut store, index, _, _, refs) = open(
            &format!("query_index_late_constraint_{deferred}"),
            vec![],
            &["priority"],
        );
        // Both projected rows have the same sort key. The first insert succeeds
        // and the second hits this index in the same multi-row statement.
        index
            .borrow_mut()
            .run(&Batch {
                mode: BatchMode::Transaction,
                stmts: vec![Stmt::new(
                    "CREATE UNIQUE INDEX unique_sort ON st_field(sort)",
                    vec![],
                )],
            })
            .unwrap();
        if deferred {
            assert!(index.borrow_mut().inner.defer_sync(true).unwrap());
        }
        store
            .commit(Tx {
                meta: vec![("prior".into(), Some(vec![1]))],
                ..Tx::default()
            })
            .unwrap();
        let rows = vec![row(1, "priority: 10"), row(2, "priority: 10")];
        let c = catalog();
        let projected = rows
            .iter()
            .map(|r| project_record_query_index_row(&c, r, &refs, 8192).unwrap())
            .collect();
        let captured = CapturedSql::default();
        index.borrow_mut().captured = Some(captured.clone());
        let err = store
            .commit(Tx {
                records_put: rows,
                query_index: Some(QueryIndexTx {
                    generation: [7; 32],
                    replace_specs: None,
                    rows: projected,
                    publish_at: None,
                    completes_backfill: false,
                }),
                ..Tx::default()
            })
            .unwrap_err();
        assert!(
            matches!(&err, StoreError::Io(detail) if detail.contains("UNIQUE constraint failed: st_field.sort")),
            "{err:?}"
        );
        assert_eq!(
            captured
                .borrow()
                .iter()
                .filter(|(sql, _)| sql.contains("INTO st_field("))
                .count(),
            1,
            "both field rows must share the failing statement"
        );
        if deferred {
            assert!(index.borrow_mut().inner.defer_sync(false).unwrap());
        }
        assert_eq!(store.meta("prior").unwrap(), Some(vec![1]));
        assert_eq!(store.record_count().unwrap(), 0);
        let counts = index
            .borrow_mut()
            .run(&Batch {
                mode: BatchMode::Autocommit,
                stmts: vec![Stmt::new(
                    "SELECT (SELECT count(*) FROM st_qrecord), (SELECT count(*) FROM st_field)",
                    vec![],
                )],
            })
            .unwrap();
        assert_eq!(counts[0].values, vec![SqlValue::Integer(0); 2]);
    }
}

/// A local edit under a ready index verifies only the records it touches:
/// before, every commit re-proved coverage with whole-table counts and joins
/// (75 ms of an 85 ms edit at 3k notes, perf baseline 2026-10-08). Coverage
/// faults on touched records must still unpublish the index.
#[test]
fn incremental_publication_checks_touched_records_only() {
    let (mut store, index, _, _, refs) = open(
        "query_index_incremental",
        vec![
            row(1, "priority: 4"),
            row(2, "priority: 5"),
            row(3, "priority: 6"),
        ],
        &["priority"],
    );
    let full = || index.borrow().full_coverage_checks.get();
    let before = full();
    let publish =
        |store: &mut SqlStore<Trace>, put: Vec<RecordRow>, rows: Vec<RecordRow>, del: Vec<B16>| {
            let projected = rows
                .iter()
                .map(|r| project_record_query_index_row(&catalog(), r, &refs, 8192).unwrap())
                .collect();
            store
                .commit(Tx {
                    records_put: put,
                    records_del: del,
                    query_index: Some(QueryIndexTx {
                        generation: [7; 32],
                        replace_specs: None,
                        rows: projected,
                        publish_at: Some(Head::GENESIS),
                        completes_backfill: false,
                    }),
                    ..Tx::default()
                })
                .unwrap();
        };
    // An edit and a delete keep the index ready without a whole-table check.
    let edited = row(2, "priority: 9");
    publish(&mut store, vec![edited.clone()], vec![edited], vec![]);
    assert!(store.query_index_state().unwrap().unwrap().ready);
    publish(&mut store, vec![], vec![], vec![id(3)]);
    assert!(store.query_index_state().unwrap().unwrap().ready);
    assert_eq!(full(), before, "incremental commits scan only touched IDs");
    let mut req = request(&store, &refs);
    req.predicate = QueryPredicate::Compare {
        column: req.order[0].column.clone(),
        op: QueryCompare::Eq,
        value: atom(CoreValue::Int(9)),
    };
    assert_eq!(
        store.query_index_page(&req).unwrap().unwrap().total_matches,
        Some(1)
    );
    // A published projection for a record that is not live breaks coverage.
    publish(&mut store, vec![], vec![row(99, "priority: 8")], vec![]);
    assert!(
        !store.query_index_state().unwrap().unwrap().ready,
        "a non-live touched projection unpublishes"
    );
    // Once unpublished, the next publication proves coverage over everything.
    let again = row(1, "priority: 4");
    publish(&mut store, vec![again.clone()], vec![again], vec![]);
    assert_eq!(full(), before + 1);
    assert!(!store.query_index_state().unwrap().unwrap().ready);
}

#[test]
fn indexed_mtime_ordering_handles_asc_desc_ties_cursors_and_absent_mtime() {
    let mut rows = vec![
        row(1, "priority: 1"),
        row(2, "priority: 2"),
        row(3, "priority: 3"),
        row(4, "priority: 4"),
        row(5, "priority: 5"),
        row(6, "priority: 6"),
    ];
    rows[0].mtime = Some(1_700_000_001_000); // tasks/0001.md: oldest
    rows[1].mtime = Some(1_700_000_002_000); // tasks/0002.md: tie
    rows[2].mtime = Some(1_700_000_002_000); // tasks/0003.md: tie
    rows[3].mtime = Some(1_700_000_003_000); // tasks/0004.md: newest
    rows[4].mtime = None; // tasks/0005.md: absent (legacy snapshot)
    rows[5].mtime = None; // tasks/0006.md: absent (tie on null)

    let (store, _, blobs, _, _refs) = open("query_index_mtime", rows.clone(), &["priority"]);
    assert_eq!(blobs.get(), 0);
    let state = store.query_index_state().unwrap().unwrap();
    for (descending, expected_paths) in [
        (
            true,
            vec![
                "tasks/0005.md",
                "tasks/0006.md",
                "tasks/0004.md",
                "tasks/0002.md",
                "tasks/0003.md",
                "tasks/0001.md",
            ],
        ),
        (
            false,
            vec![
                "tasks/0001.md",
                "tasks/0002.md",
                "tasks/0003.md",
                "tasks/0004.md",
                "tasks/0005.md",
                "tasks/0006.md",
            ],
        ),
    ] {
        // Page size 2 crosses null->temporal, distinct->tie, and tie->distinct boundaries.
        let mut after = None;
        let mut got = Vec::new();
        loop {
            let page = store
                .query_index_page(&QueryIndexRequest {
                    generation: state.generation,
                    head: state.head,
                    predicate: QueryPredicate::Types(vec!["task".into()]),
                    order: vec![QueryOrder {
                        column: QueryColumn::Mtime,
                        descending,
                    }],
                    after,
                    offset: 0,
                    limit: 2,
                    max_key_bytes: 1 << 20,
                    count_matches: false,
                })
                .unwrap()
                .unwrap();
            got.extend(page.rows.iter().map(|r| r.path.clone()));
            if !page.has_more {
                break;
            }
            after = page.rows.last().cloned();
        }
        assert_eq!(got, expected_paths, "descending={descending}");
        assert_eq!(blobs.get(), 0, "selection reads no record blobs");
    }
}

#[test]
fn descending_mtime_continuation_seeks_tie_bucket_by_path_and_null_mtime_path_uses_index() {
    // 250 unknown-mtime rows (one large null tie bucket), 100 tied known-mtime
    // rows, and 50 distinct known-mtime rows.
    let mut rows = Vec::with_capacity(400);
    for n in 1u16..=400 {
        let mut r = row(n, "priority: 1");
        r.mtime = if n <= 250 {
            None
        } else if n <= 350 {
            Some(1_700_000_002_000)
        } else {
            Some(1_700_000_000_000 + i64::from(n) * 1_000)
        };
        rows.push(r);
    }
    let (store, index, blobs, _, _refs) = open("query_index_mtime_ties", rows, &["priority"]);
    let state = store.query_index_state().unwrap().unwrap();

    // 1) Unfiltered DESC paging across null tie bucket -> distinct temporal -> tied temporal.
    let mut after = None;
    let mut got = Vec::new();
    while {
        let page = store
            .query_index_page(&QueryIndexRequest {
                generation: state.generation,
                head: state.head,
                predicate: QueryPredicate::Types(vec!["task".into()]),
                order: vec![QueryOrder {
                    column: QueryColumn::Mtime,
                    descending: true,
                }],
                after: after.clone(),
                offset: 0,
                limit: 30,
                max_key_bytes: 1 << 20,
                count_matches: false,
            })
            .unwrap()
            .unwrap();
        got.extend(page.rows.iter().map(|r| r.path.clone()));
        after = page.rows.last().cloned();
        page.has_more
    } {}
    assert_eq!(got.len(), 400);
    assert_eq!(got[0], "tasks/0001.md");
    assert_eq!(got[249], "tasks/0250.md");
    assert_eq!(got[250], "tasks/0400.md");
    assert_eq!(got[299], "tasks/0351.md");
    assert_eq!(got[300], "tasks/0251.md");
    assert_eq!(got[399], "tasks/0350.md");

    // 2) Phase (a): `has(file.mtime)` + `file.mtime DESC` returns only the 150 known rows.
    let has_mtime = QueryPredicate::Not(Box::new(QueryPredicate::Compare {
        column: QueryColumn::Mtime,
        op: QueryCompare::Eq,
        value: QueryAtom {
            kind: 255,
            key: vec![],
        },
    }));
    let mut after = None;
    let mut known = Vec::new();
    while {
        let page = store
            .query_index_page(&QueryIndexRequest {
                generation: state.generation,
                head: state.head,
                predicate: QueryPredicate::And(vec![
                    QueryPredicate::Types(vec!["task".into()]),
                    has_mtime.clone(),
                ]),
                order: vec![QueryOrder {
                    column: QueryColumn::Mtime,
                    descending: true,
                }],
                after: after.clone(),
                offset: 0,
                limit: 40,
                max_key_bytes: 1 << 20,
                count_matches: false,
            })
            .unwrap()
            .unwrap();
        known.extend(page.rows.iter().map(|r| r.path.clone()));
        after = page.rows.last().cloned();
        page.has_more
    } {}
    assert_eq!(known.len(), 150);
    assert_eq!(known[0], "tasks/0400.md");
    assert_eq!(known[49], "tasks/0351.md");
    assert_eq!(known[50], "tasks/0251.md");
    assert_eq!(known[149], "tasks/0350.md");

    // 3) Phase (b): `!has(file.mtime)` + `file.path ASC` returns only the 250 unknown rows
    // via `st_qmtime_asc` without scanning known-mtime rows.
    let no_mtime = QueryPredicate::Compare {
        column: QueryColumn::Mtime,
        op: QueryCompare::Eq,
        value: QueryAtom {
            kind: 255,
            key: vec![],
        },
    };
    let mut after = None;
    let mut unknown = Vec::new();
    while {
        let page = store
            .query_index_page(&QueryIndexRequest {
                generation: state.generation,
                head: state.head,
                predicate: QueryPredicate::And(vec![
                    QueryPredicate::Types(vec!["task".into()]),
                    no_mtime.clone(),
                ]),
                order: vec![QueryOrder {
                    column: QueryColumn::Path,
                    descending: false,
                }],
                after: after.clone(),
                offset: 0,
                limit: 40,
                max_key_bytes: 1 << 20,
                count_matches: false,
            })
            .unwrap()
            .unwrap();
        unknown.extend(page.rows.iter().map(|r| r.path.clone()));
        after = page.rows.last().cloned();
        page.has_more
    } {}
    assert_eq!(unknown.len(), 250);
    assert_eq!(unknown[0], "tasks/0001.md");
    assert_eq!(unknown[249], "tasks/0250.md");
    assert_eq!(blobs.get(), 0, "selection reads no record blobs");
    let _ = index;
}

fn explain_details(index: &RefCell<Trace>, sql: &str, params: &[SqlValue]) -> Vec<String> {
    let res = index
        .borrow_mut()
        .inner
        .run(&Batch {
            mode: BatchMode::Autocommit,
            stmts: vec![Stmt::new(
                format!("EXPLAIN QUERY PLAN {sql}"),
                params.to_vec(),
            )],
        })
        .unwrap();
    let cols = usize::try_from(res[0].columns).unwrap();
    res[0]
        .values
        .chunks_exact(cols)
        .filter_map(|row| match &row[cols - 1] {
            SqlValue::Text(t) => Some(t.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn a_path_ordered_body_search_matches_text_once_per_page() {
    // Insert IDs in the opposite order to the paths. The second fetch must
    // preserve the ordering of the matched page across parameter-sized batches.
    let mut rows = Vec::new();
    let mut matches = Vec::new();
    for n in 1..=125 {
        let mut record = row(n, "priority: 1");
        record.id = id(126 - n);
        if n % 10 != 0 {
            record.doc.push_str("searchable needle");
            record.revision = revision(record.doc.as_bytes());
            matches.push(record.id);
        }
        rows.push(record);
    }
    let (store, index, _, _, _) = open("query_index_body_page", rows, &[]);
    let state = store.query_index_state().unwrap().unwrap();
    let mut request = QueryIndexRequest {
        generation: state.generation,
        head: state.head,
        predicate: QueryPredicate::BodyContains("needle".into()),
        order: vec![],
        after: None,
        offset: 0,
        limit: 60,
        max_key_bytes: 1 << 20,
        count_matches: false,
    };
    let captured = Rc::new(RefCell::new(Vec::new()));
    index.borrow_mut().captured = Some(captured.clone());
    for expected in matches.chunks(60) {
        captured.borrow_mut().clear();
        let page = store.query_index_page(&request).unwrap().unwrap();
        assert_eq!(page.rows.iter().map(|r| r.id).collect::<Vec<_>>(), expected);
        assert_eq!(page.has_more, expected.len() == 60);
        assert_eq!(
            captured
                .borrow()
                .iter()
                .filter(|(sql, _)| sql.contains("st_qbody MATCH"))
                .count(),
            1
        );
        let path_reads = captured
            .borrow()
            .iter()
            .filter(|(sql, _)| sql.contains("SELECT q.id,length(r.row),q.path"))
            .count();
        assert!(
            path_reads <= 2,
            "expected bounded batches for {} paths, got {path_reads}",
            expected.len()
        );
        request.after = page.rows.last().cloned();
    }
}

#[test]
fn path_continuation_seeks_past_the_last_returned_note() {
    let (store, index, _, _, _) = open(
        "query_index_path_seek",
        (1..=200).map(|n| row(n, "priority: 1")).collect(),
        &[],
    );
    let state = store.query_index_state().unwrap().unwrap();
    let mut request = QueryIndexRequest {
        generation: state.generation,
        head: state.head,
        predicate: QueryPredicate::All,
        order: vec![],
        after: None,
        offset: 0,
        limit: 100,
        max_key_bytes: 1 << 20,
        count_matches: false,
    };
    let first = store.query_index_page(&request).unwrap().unwrap();
    request.after = first.rows.last().cloned();
    let captured = Rc::new(RefCell::new(Vec::new()));
    index.borrow_mut().captured = Some(captured.clone());
    let second = store.query_index_page(&request).unwrap().unwrap();
    assert_eq!(second.rows.len(), 100);
    assert_eq!(second.rows[0].path, "tasks/0101.md");
    assert!(!second.has_more);
    let queries: Vec<_> = captured
        .borrow()
        .iter()
        .filter(|(sql, _)| sql.contains("FROM st_qrecord q JOIN st_rec r"))
        .cloned()
        .collect();
    assert_eq!(queries.len(), 2, "preflight and data reads");
    for (sql, params) in queries {
        let plan = explain_details(&index, &sql, &params);
        assert!(
            plan.iter()
                .any(|step| step.contains("st_qrecord_path (path>?)")),
            "a later page must seek to its cursor: {plan:?}"
        );
    }
}

#[test]
fn filtered_asc_mtime_continuation_seeks_sort_and_path_within_fixed_kind() {
    let mut rows = Vec::with_capacity(200);
    for n in 1u16..=200 {
        let mut r = row(n, "priority: 1");
        r.mtime = if n <= 50 {
            None
        } else if n <= 120 {
            Some(1_700_000_002_000)
        } else {
            Some(1_700_000_000_000 + i64::from(n) * 1_000)
        };
        rows.push(r);
    }
    let (store, index, blobs, _, _refs) = open("query_index_mtime_asc_seek", rows, &["priority"]);
    let state = store.query_index_state().unwrap().unwrap();
    let captured = Rc::new(RefCell::new(Vec::new()));
    index.borrow_mut().captured = Some(captured.clone());

    // 1) `has(file.mtime)` + `file.mtime ASC`: exact pagination and continuation seeks `(sort, path)` within `kind=?`.
    let has_mtime = QueryPredicate::Not(Box::new(QueryPredicate::Compare {
        column: QueryColumn::Mtime,
        op: QueryCompare::Eq,
        value: QueryAtom {
            kind: 255,
            key: vec![],
        },
    }));
    let mut after = None;
    let mut got = Vec::new();
    let mut continuation_checked = false;
    while {
        captured.borrow_mut().clear();
        let page = store
            .query_index_page(&QueryIndexRequest {
                generation: state.generation,
                head: state.head,
                predicate: QueryPredicate::And(vec![
                    QueryPredicate::Types(vec!["task".into()]),
                    has_mtime.clone(),
                ]),
                order: vec![QueryOrder {
                    column: QueryColumn::Mtime,
                    descending: false,
                }],
                after: after.clone(),
                offset: 0,
                limit: 30,
                max_key_bytes: 1 << 20,
                count_matches: false,
            })
            .unwrap()
            .unwrap();
        if after.is_some() && !continuation_checked {
            let stmts: Vec<_> = captured
                .borrow()
                .iter()
                .filter(|(sql, _)| sql.contains("INDEXED BY st_qmtime_asc"))
                .cloned()
                .collect();
            assert!(!stmts.is_empty());
            for (sql, params) in stmts {
                let details = explain_details(&index, &sql, &params);
                assert!(
                    details.iter().any(|d| {
                        d.contains("COVERING INDEX st_qmtime_asc (kind=? AND (sort,path)>(?,?))")
                    }),
                    "expected (kind, (sort, path)) seek in plan: {details:?}\nSQL: {sql}"
                );
                assert!(
                    !details.iter().any(|d| d.contains("TEMP B-TREE")),
                    "unexpected temp sort in plan: {details:?}"
                );
            }
            continuation_checked = true;
        }
        got.extend(page.rows.iter().map(|r| r.path.clone()));
        after = page.rows.last().cloned();
        page.has_more
    } {}
    assert!(continuation_checked);
    assert_eq!(got.len(), 150);
    assert_eq!(got[0], "tasks/0051.md");
    assert_eq!(got[69], "tasks/0120.md");
    assert_eq!(got[70], "tasks/0121.md");
    assert_eq!(got[149], "tasks/0200.md");

    // 2) `!has(file.mtime)` + `file.mtime ASC`: continuation seeks `path>?` within fixed `(kind, sort)`.
    let no_mtime = QueryPredicate::Compare {
        column: QueryColumn::Mtime,
        op: QueryCompare::Eq,
        value: QueryAtom {
            kind: 255,
            key: vec![],
        },
    };
    let mut after = None;
    let mut unknown = Vec::new();
    let mut null_continuation_checked = false;
    while {
        captured.borrow_mut().clear();
        let page = store
            .query_index_page(&QueryIndexRequest {
                generation: state.generation,
                head: state.head,
                predicate: QueryPredicate::And(vec![
                    QueryPredicate::Types(vec!["task".into()]),
                    no_mtime.clone(),
                ]),
                order: vec![QueryOrder {
                    column: QueryColumn::Mtime,
                    descending: false,
                }],
                after: after.clone(),
                offset: 0,
                limit: 20,
                max_key_bytes: 1 << 20,
                count_matches: false,
            })
            .unwrap()
            .unwrap();
        if after.is_some() && !null_continuation_checked {
            let stmts: Vec<_> = captured
                .borrow()
                .iter()
                .filter(|(sql, _)| sql.contains("INDEXED BY st_qmtime_asc"))
                .cloned()
                .collect();
            assert!(!stmts.is_empty());
            for (sql, params) in stmts {
                let details = explain_details(&index, &sql, &params);
                assert!(
                    details.iter().any(|d| {
                        d.contains("COVERING INDEX st_qmtime_asc (kind=? AND sort=? AND path>?)")
                    }),
                    "expected (kind, sort, path) seek in plan: {details:?}\nSQL: {sql}"
                );
                assert!(
                    !details.iter().any(|d| d.contains("TEMP B-TREE")),
                    "unexpected temp sort in plan: {details:?}"
                );
            }
            null_continuation_checked = true;
        }
        unknown.extend(page.rows.iter().map(|r| r.path.clone()));
        after = page.rows.last().cloned();
        page.has_more
    } {}
    assert!(null_continuation_checked);
    assert_eq!(unknown.len(), 50);
    assert_eq!(unknown[0], "tasks/0001.md");
    assert_eq!(unknown[49], "tasks/0050.md");
    assert_eq!(blobs.get(), 0, "selection reads no record blobs");
}
