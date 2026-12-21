//! The shared indexed query driver over the real SQL store and SQLite: answers
//! must equal the per-record path, pending edits included, and the index must
//! be used (not silently declined). Stores live under `CARGO_TARGET_TMPDIR`; the
//! manual timing test measures wall time, hence the std fs/time allowances.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use mdbn_platform_native::SqliteIndex;
use mdbn_replica::api::{ClientApi, SessionAuth, SessionId};
use mdbn_replica::fake::{FakeLog, FakeLogService};
use mdbn_replica::log::{EndpointId, pump};
use mdbn_replica::replica::{DeviceSecrets, Host, Replica, ReplicaConfig, UtcOnly};
use mdbn_replica::seal::PlainSealer;
use mdbn_replica::store_query::QueryPredicate;
use mdbn_replica::testkit::{TEST_ROOT, TestControlPlane, signed_root};
use mdbn_replica::{Clock, CorePlanner};
use mdbn_store_file::SqlStore;
use mdbn_store_file::index::{
    Batch, BatchMode, IndexDurability, IndexError, IndexErrorKind, IndexInfo, IndexStorage,
    SqlValue, Stmt, StmtResult,
};
use mdbn_store_file::index_codec::{CodecLimits, IndexRequest, encode_request};
use mdbn_wire::client::{HelloParams, IncidentKind, Include, QueryResult, SubmitParams};
use mdbn_wire::common::{B16, Text, Value, Version};
use mdbn_wire::intent::{Create, Op, ResourcePut};

const COL: B16 = B16([7; 16]);
const TASK: &str = "---\nkind: mdbase.type\nname: task\nmatch: {path_glob: 'tasks/*.md'}\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      priority: {}\n      status: {type: string}\n---\n";

// Test-only interception of the ACTUAL generated selector, no reconstructed SQL.
struct ProfiledIndex {
    inner: SqliteIndex,
    explain: bool,
    /// Query-index pages to admit before refusing the rest as over budget.
    backfill_pages_left: Option<usize>,
    /// Refuse what the Durable Object transport refuses, before any SQL runs.
    hosted_transport: bool,
    /// While set: every statement run, with the rows it returned.
    statements: Option<Vec<(String, u64)>>,
}
impl IndexStorage for ProfiledIndex {
    fn info(&self) -> IndexInfo {
        self.inner.info()
    }
    fn reset(&mut self) -> Result<(), IndexError> {
        self.inner.reset()
    }
    fn defer_sync(&mut self, on: bool) -> Result<bool, IndexError> {
        self.inner.defer_sync(on)
    }
    fn run(&mut self, batch: &Batch) -> Result<Vec<StmtResult>, IndexError> {
        if self.explain {
            for statement in &batch.stmts {
                if statement.sql.contains("FROM st_qrecord q JOIN st_rec r")
                    || statement.sql.contains("/* generic ordered seek */")
                {
                    let plan = self.inner.run(&Batch {
                        mode: BatchMode::Autocommit,
                        stmts: vec![Stmt::new(
                            format!("EXPLAIN QUERY PLAN {}", statement.sql),
                            statement.params.clone(),
                        )],
                    })?;
                    println!(
                        "GENERIC_QUERY_SQL {}\nEXPLAIN_QUERY_PLAN {:?}",
                        statement.sql, plan
                    );
                }
            }
        }
        if self.hosted_transport
            && encode_request(&IndexRequest::Run(batch.clone()), CodecLimits::HOSTED).is_err()
        {
            return Err(IndexError::new(IndexErrorKind::Full, "request over budget"));
        }
        if let Some(left) = &mut self.backfill_pages_left
            && batch
                .stmts
                .iter()
                .any(|s| s.sql.starts_with("INSERT OR FAIL INTO st_qrecord"))
        {
            if *left == 0 {
                return Err(IndexError::new(IndexErrorKind::Full, "request over budget"));
            }
            *left -= 1;
        }
        let results = self.inner.run(batch)?;
        if let Some(log) = &mut self.statements {
            for (statement, result) in batch.stmts.iter().zip(&results) {
                log.push((statement.sql.clone(), result.row_count()));
            }
        }
        Ok(results)
    }
}
type Store = SqlStore<ProfiledIndex>;

struct TestClock(Rc<Cell<u64>>);
impl Clock for TestClock {
    fn now_ms(&self) -> u64 {
        self.0.get()
    }
}

struct Node {
    r: Replica<Store>,
    log: FakeLog,
    s: SessionId,
    clock: Rc<Cell<u64>>,
}

fn store(name: &str) -> Store {
    store_and_index(name).0
}

fn store_and_index(name: &str) -> (Store, Rc<RefCell<ProfiledIndex>>) {
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let index = SqliteIndex::open(dir.join("index.sqlite"), IndexDurability::Durable).unwrap();
    let index = Rc::new(RefCell::new(ProfiledIndex {
        inner: index,
        explain: false,
        backfill_pages_left: None,
        hosted_transport: false,
        statements: None,
    }));
    (SqlStore::open(index.clone()).unwrap(), index)
}

fn open(svc: &FakeLogService, store: Store) -> Node {
    let devices: Vec<B16> = (101..=109u8).map(|d| B16([d; 16])).collect();
    if svc.head(&COL).0 == 0 {
        TestControlPlane::new(COL).bootstrap(svc, mdbn_wire::policy::CState::E2e, &devices);
    }
    let cfg = ReplicaConfig {
        collection: COL,
        replica_id: B16([1; 16]),
        device_id: B16([101; 16]),
        mode: mdbn_wire::client::SyncMode::Synced,
        log_endpoint: EndpointId(1),
        verify: true,
        runtime_version: "test".into(),
        trusted_roots: vec![TEST_ROOT, signed_root()],
        e2e: false,
        trusted_signers: devices,
        user_enabled_cloud_copy: false,
        chosen_state: None,
        expected_genesis: None,
        key_grants_only: false,
        policy_pins: None,
    };
    let clock = Rc::new(Cell::new(1_700_000_000_000));
    let host = Host {
        clock: Box::new(TestClock(clock.clone())),
        entropy: Box::new(mdbn_replica::crypto::TestEntropy::new(1)),
        zones: Box::new(UtcOnly),
    };
    let mut r = Replica::open(
        cfg,
        store,
        Box::new(CorePlanner),
        Box::new(PlainSealer::for_device(B16([101; 16]))),
        host,
        DeviceSecrets {
            sign_sk: [1; 32],
            kem_sk: [1; 32],
        },
    )
    .expect("open");
    // The native desktop host: its non-indexed queries keep the unbudgeted scan.
    r.set_query_execution_profile(mdbn_replica::QueryExecutionProfile::Desktop);
    let (s, _) = r
        .hello(
            SessionAuth::Host,
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "bench".into(),
                client_version: "0".into(),
                features: None,
                timezone: None,
            },
        )
        .expect("hello");
    Node {
        r,
        log: svc.client(B16([101; 16])),
        s,
        clock,
    }
}

fn id(n: u32) -> B16 {
    let mut b = [0u8; 16];
    b[..4].copy_from_slice(&n.to_be_bytes());
    // Spread IDs so ID order differs from creation order.
    b[4..8].copy_from_slice(&n.wrapping_mul(2_654_435_761).to_be_bytes());
    B16(b)
}

fn create(n: u32, path: &str, doc: String) -> Op {
    Op::Create(Create {
        id: id(n),
        path: Some(path.into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline(doc)),
    })
}

/// Set one frontmatter field of record `n`.
fn set(n: u32, field: &str, value: Value) -> Op {
    Op::Update(mdbn_wire::intent::Update {
        id: id(n),
        patch: Some(mdbn_wire::common::DataMap(vec![(field.into(), value)])),
        unset: None,
        add: None,
        remove: None,
        body: None,
        body_edits: None,
        body_base: None,
        body_base_text: None,
        base: None,
        if_revision: None,
        update_refs: None,
    })
}

fn submit(node: &mut Node, ops: Vec<Op>) {
    let receipts = node
        .r
        .submit(
            node.s,
            SubmitParams {
                ops,
                mutation_id: None,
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
            },
        )
        .expect("submit");
    for r in &receipts {
        assert!(r.problem.is_none(), "submit refused: {:?}", r.problem);
    }
}

impl Node {
    fn pump(&mut self) {
        for _ in 0..20 {
            pump(&mut self.r, &mut self.log, 100);
            self.r.tick();
        }
    }
}

fn task(n: u32) -> String {
    // Mixed kinds on purpose: a few text and missing priorities.
    let priority = match n % 17 {
        0 => "priority: high\n".to_string(),
        1 => String::new(),
        _ => format!("priority: {}\n", n % 7),
    };
    let status = if n.is_multiple_of(3) { "done" } else { "open" };
    format!("---\n{priority}status: {status}\n---\nTask {n}\n")
}

/// Seed `count` tasks in batches, confirmed through the log.
fn seed(node: &mut Node, count: u32) {
    seed_with(node, count, task);
}

fn seed_with(node: &mut Node, count: u32, document: fn(u32) -> String) {
    seed_notes(node, count, |i| (format!("tasks/t{i:05}.md"), document(i)));
}

/// Seed `count` records, each at the path and with the document `note` gives.
fn seed_notes(node: &mut Node, count: u32, note: impl Fn(u32) -> (String, String)) {
    submit(
        node,
        vec![Op::ResourcePut(ResourcePut {
            path: "_types/task.md".into(),
            doc: Text::Inline(TASK.into()),
            base_revision: None,
            must_not_exist: None,
        })],
    );
    node.pump();
    let mut n = 1;
    while n <= count {
        let ops = (n..(n + 100).min(count + 1))
            .map(|i| {
                let (path, document) = note(i);
                create(i, &path, document)
            })
            .collect();
        submit(node, ops);
        node.pump();
        n += 100;
    }
}

fn q(y: &[(&str, Value)]) -> Value {
    Value::Map(y.iter().map(|(k, v)| (k.to_string(), v.clone())).collect())
}

fn order(field: &str, dir: &str) -> Value {
    Value::List(vec![Value::Map(vec![
        ("field".into(), Value::Text(field.into())),
        ("direction".into(), Value::Text(dir.into())),
    ])])
}

/// The indexed answer for `query`, and the per-record answer for the same query
/// (no limit declines the index), cut to the same window.
fn both(
    node: &mut Node,
    query: &[(&str, Value)],
    offset: usize,
    limit: usize,
) -> (Vec<B16>, Vec<B16>) {
    let before = node.r.query_stats();
    let mut windowed: Vec<(&str, Value)> = query.to_vec();
    windowed.push(("limit", Value::Int(limit as i64)));
    windowed.push(("offset", Value::Int(offset as i64)));
    let indexed = node
        .r
        .query(node.s, q(&windowed), none())
        .expect("indexed query");
    assert_eq!(
        node.r.query_stats().indexed,
        before.indexed + 1,
        "the index answered {query:?}: {:?}",
        node.r.query_stats().last_decline
    );
    let full = node.r.query(node.s, q(query), none()).expect("full query");
    assert_eq!(node.r.query_stats().declined, before.declined + 1);
    assert!(
        offset >= full.records.len() || !indexed.records.is_empty(),
        "a non-empty window: {query:?}"
    );
    let a = indexed.records.iter().map(|r| r.id).collect();
    let b = full
        .records
        .iter()
        .skip(offset)
        .take(limit)
        .map(|r| r.id)
        .collect();
    (a, b)
}

#[test]
fn indexed_answers_equal_the_per_record_path_with_pending_edits() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("indexed_query_equal"));
    seed(&mut node, 600);

    let types = ("types", Value::List(vec![Value::Text("task".into())]));
    let cases: Vec<Vec<(&str, Value)>> = vec![
        vec![types.clone(), ("order_by", order("priority", "desc"))],
        vec![
            types.clone(),
            ("where", Value::Text("priority >= 3".into())),
            ("order_by", order("priority", "asc")),
        ],
        vec![
            (
                "where",
                Value::Text("status == \"open\" && priority < 4".into()),
            ),
            ("order_by", order("file.path", "desc")),
        ],
        vec![types.clone()],
        // Negation and `in` (TaskNotes' open tasks), answered from the index.
        vec![
            types.clone(),
            ("where", Value::Text("status != \"done\"".into())),
            ("order_by", order("priority", "asc")),
        ],
        vec![
            (
                "where",
                Value::Text("!(status == \"done\") && priority != 4".into()),
            ),
            ("order_by", order("priority", "desc")),
        ],
        vec![
            types.clone(),
            (
                "where",
                Value::Text("status in [\"open\", \"waiting\"]".into()),
            ),
            ("order_by", order("file.path", "asc")),
        ],
        // Path order with a filter on another field (SQLite once read the
        // constant path kind in ORDER BY as a column index).
        vec![
            types.clone(),
            (
                "where",
                Value::Text("status == \"open\" || priority == 2".into()),
            ),
            ("order_by", order("file.path", "asc")),
        ],
    ];
    for case in &cases {
        for (offset, limit) in [(0, 50), (37, 50), (590, 50)] {
            let (a, b) = both(&mut node, case, offset, limit);
            assert_eq!(a, b, "{case:?} offset {offset}");
        }
    }

    // Pending (unconfirmed) edits: a new high-priority task and a re-prioritised one.
    submit(
        &mut node,
        vec![create(
            9001,
            "tasks/pending.md",
            task(9001).replace("Task", "Pending").replacen(
                &format!("priority: {}", 9001 % 7),
                "priority: 6",
                1,
            ),
        )],
    );
    for case in &cases {
        let (a, b) = both(&mut node, case, 0, 50);
        assert_eq!(a, b, "pending: {case:?}");
    }
    let sixes = vec![
        types.clone(),
        ("where", Value::Text("priority == 6".into())),
        ("order_by", order("priority", "desc")),
    ];
    let (a, b) = both(&mut node, &sixes, 0, 200);
    assert_eq!(a, b);
    assert!(a.contains(&id(9001)), "the pending task is in the answer");
    node.pump();
    for case in &cases {
        let (a, b) = both(&mut node, case, 0, 50);
        assert_eq!(a, b, "confirmed: {case:?}");
    }
}

#[test]
fn reopen_backfills_and_deep_windows_are_paged_by_the_index() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("indexed_query_reopen"));
    seed(&mut node, 300);
    let store = node.r.into_store();
    let mut node = open(&svc, store);
    node.pump();
    let types = ("types", Value::List(vec![Value::Text("task".into())]));
    let (a, b) = both(
        &mut node,
        &[types.clone(), ("order_by", order("priority", "desc"))],
        0,
        50,
    );
    assert_eq!(a, b);
    // A window beyond the 1000-record selection cap is paged by the store
    // (offset skipped by key), not declined: equal to the per-record answer.
    let (a, b) = both(&mut node, &[types], 250, 50);
    assert_eq!(a, b);
}

fn sql_count(index: &Rc<RefCell<ProfiledIndex>>, sql: &str) -> i64 {
    let rows = index
        .borrow_mut()
        .inner
        .run(&Batch {
            mode: BatchMode::Autocommit,
            stmts: vec![Stmt::new(sql, vec![])],
        })
        .unwrap();
    match rows[0].values.as_slice() {
        [SqlValue::Integer(n)] => *n,
        other => panic!("{other:?}"),
    }
}

/// A refused backfill must not stop the open, and the partial index it leaves
/// must never answer: every query stays complete or declines, and it says so.
#[test]
fn reopen_with_a_refused_backfill_serves_complete_answers_and_reports_it() {
    let svc = FakeLogService::new();
    let (seeded, index) = store_and_index("indexed_query_refused_backfill");
    let mut node = open(&svc, seeded);
    seed(&mut node, 300);
    let tasks = ("types", Value::List(vec![Value::Text("task".into())]));
    let done = ("where", Value::Text("status == \"done\"".into()));
    let by_priority = ("order_by", order("priority", "desc"));
    let query = |node: &mut Node, y: &[(&str, Value)]| -> Vec<B16> {
        let answer = node.r.query(node.s, q(y), none()).unwrap();
        answer.records.iter().map(|r| r.id).collect()
    };
    let everything = query(&mut node, std::slice::from_ref(&tasks));
    assert_eq!(everything.len(), 300);
    let matching = query(&mut node, &[tasks.clone(), done.clone()]);
    let window = query(
        &mut node,
        &[
            tasks.clone(),
            by_priority.clone(),
            ("limit", Value::Int(50)),
        ],
    );
    let ready = sql_count(&index, "SELECT ready FROM st_qstate");
    assert_eq!(ready, 1);

    let store = node.r.into_store();
    exec(&index, "UPDATE st_qstate SET ready=0");
    index.borrow_mut().backfill_pages_left = Some(3);
    let mut node = open(&svc, store);
    node.pump();

    let partial = sql_count(&index, "SELECT count(*) FROM st_qrecord");
    assert!(partial > 0 && partial < 300, "partial index: {partial}");
    assert_eq!(sql_count(&index, "SELECT ready FROM st_qstate"), 0);
    let incidents = node.r.sync_status().incidents;
    assert!(
        incidents.iter().any(|i| i.kind == IncidentKind::Integrity),
        "{incidents:?}"
    );

    assert_eq!(query(&mut node, std::slice::from_ref(&tasks)), everything);
    assert_eq!(query(&mut node, &[tasks.clone(), done.clone()]), matching);
    assert_eq!(
        query(
            &mut node,
            &[
                tasks.clone(),
                by_priority.clone(),
                ("limit", Value::Int(50))
            ]
        ),
        window
    );
    assert_eq!(node.r.query_stats().indexed, 0);
    assert_eq!(
        node.r.query_stats().last_decline,
        Some(mdbn_replica::replica::QueryDecline::NotReady.label())
    );
    assert_eq!(
        node.r
            .indexed_projection(QueryPredicate::All, vec![], false, None, 128, 1 << 20)
            .unwrap()
            .unwrap_err(),
        mdbn_replica::replica::QueryDecline::NotReady
    );

    // A write on the partial index neither certifies it nor loses the record.
    // Only the oversized backfill page was refused; one record's commit fits.
    // A reopened node restarts its entropy: move the clock for a new mutation ID.
    index.borrow_mut().backfill_pages_left = None;
    node.clock.set(node.clock.get() + 1_000);
    submit(&mut node, vec![create(301, "tasks/t00301.md", task(301))]);
    assert_eq!(query(&mut node, std::slice::from_ref(&tasks)).len(), 301);
    node.pump();
    assert_eq!(sql_count(&index, "SELECT ready FROM st_qstate"), 0);
    assert_eq!(query(&mut node, std::slice::from_ref(&tasks)).len(), 301);

    // The next open with room completes the index.
    let store = node.r.into_store();
    let mut node = open(&svc, store);
    node.pump();
    assert_eq!(sql_count(&index, "SELECT ready FROM st_qstate"), 1);
    assert!(node.r.sync_status().incidents.is_empty());
    let (a, b) = both(&mut node, &[tasks, by_priority], 0, 50);
    assert_eq!(a, b);
}

/// Wide tasks whose 128-record and 16-record pages exceed one hosted request.
fn seed_wide(node: &mut Node, count: u32, strings: usize) {
    seed_with(node, 0, task);
    let notes: String = (0..strings)
        .map(|i| format!("note{i}: {}\n", "x".repeat(60 << 10)))
        .collect();
    for n in 1..=count {
        let wide = format!("---\npriority: {n}\n{notes}---\nTask {n}\n");
        submit(node, vec![create(n, &format!("tasks/t{n:05}.md"), wide)]);
        node.pump();
    }
}

fn exec(index: &Rc<RefCell<ProfiledIndex>>, sql: &str) {
    index
        .borrow_mut()
        .inner
        .run(&Batch {
            mode: BatchMode::Autocommit,
            stmts: vec![Stmt::new(sql, vec![])],
        })
        .unwrap();
}

#[test]
fn reopen_reindexes_a_page_larger_than_one_hosted_request() {
    let svc = FakeLogService::new();
    let (seeded, index) = store_and_index("indexed_query_reindex_budget");
    let mut node = open(&svc, seeded);
    seed_wide(&mut node, 130, 1);
    let store = node.r.into_store();
    exec(
        &index,
        "DELETE FROM st_meta WHERE k='replica.derived_version'",
    );
    index.borrow_mut().hosted_transport = true;
    let mut node = open(&svc, store);
    assert_eq!(node.r.stats.reindexed, 130);
    assert!(node.r.sync_status().incidents.is_empty());
    assert_eq!(sql_count(&index, "SELECT ready FROM st_qstate"), 1);
    assert_eq!(
        sql_count(
            &index,
            "SELECT count(*) FROM st_meta WHERE k='replica.derived_version'"
        ),
        1
    );
    index.borrow_mut().hosted_transport = false;
    let all = q(&[("types", Value::List(vec![Value::Text("task".into())]))]);
    assert_eq!(
        node.r.query(node.s, all, none()).unwrap().records.len(),
        130
    );
}

/// Derived data is rebuilt whole or the open stops: stale links and unique keys
/// would answer silently. The error names the step for the next diagnosis.
#[test]
#[should_panic(expected = r#"StoreAt("reindex", Full)"#)]
fn a_refused_reindex_stops_the_open_and_names_its_step() {
    let svc = FakeLogService::new();
    let (seeded, index) = store_and_index("indexed_query_reindex_refused");
    let mut node = open(&svc, seeded);
    seed(&mut node, 20);
    let store = node.r.into_store();
    exec(
        &index,
        "DELETE FROM st_meta WHERE k='replica.derived_version'",
    );
    index.borrow_mut().backfill_pages_left = Some(0);
    open(&svc, store);
}

#[test]
fn reopen_backfills_a_page_larger_than_one_hosted_request() {
    let svc = FakeLogService::new();
    let (seeded, index) = store_and_index("indexed_query_backfill_budget");
    let mut node = open(&svc, seeded);
    seed_wide(&mut node, 20, 8);
    let store = node.r.into_store();
    exec(&index, "UPDATE st_qstate SET ready=0");
    exec(&index, "UPDATE st_qraw_state SET ready=0,version=0");
    index.borrow_mut().hosted_transport = true;
    let node = open(&svc, store);
    assert!(node.r.sync_status().incidents.is_empty());
    assert_eq!(sql_count(&index, "SELECT ready FROM st_qstate"), 1);
    assert_eq!(sql_count(&index, "SELECT ready FROM st_qraw_state"), 1);
    assert_eq!(sql_count(&index, "SELECT count(*) FROM st_qrecord"), 20);
}

#[test]
fn budgeted_fallback_refuses_explicitly_and_unbudgeted_answers() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("indexed_query_fallback"));
    seed(&mut node, 1200);
    // No limit: the index declines; the fallback scans every task.
    let all = q(&[("types", Value::List(vec![Value::Text("task".into())]))]);
    assert_eq!(
        node.r.query_execution_profile(),
        mdbn_replica::QueryExecutionProfile::Desktop
    );
    let full = node.r.query(node.s, all.clone(), none()).unwrap();
    assert_eq!(full.records.len(), 1200);
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    let e = node.r.query(node.s, all, none()).unwrap_err();
    assert_eq!(e.code(), Some(mdbn_replica::ErrorCode::TooLarge));
    assert_eq!(e.problem().reason.as_deref(), Some("query_budget_exceeded"));
    // An indexed window still answers under the budgeted profile.
    let (a, b) = {
        let windowed = q(&[
            ("types", Value::List(vec![Value::Text("task".into())])),
            ("order_by", order("priority", "desc")),
            ("limit", Value::Int(50)),
        ]);
        let r = node.r.query(node.s, windowed, none()).unwrap();
        (r.records.len(), node.r.query_stats().indexed)
    };
    assert_eq!(a, 50);
    assert!(b >= 1);
}

/// The statements one query ran against the index, with the rows each returned.
fn counted(node: &mut Node, query: Value) -> (QueryResult, Vec<(String, u64)>) {
    let index = node.r.store().index();
    index.borrow_mut().statements = Some(Vec::new());
    let result = node.r.query(node.s, query, none());
    let log = index.borrow_mut().statements.take().unwrap();
    (result.expect("query"), log)
}

/// Statements starting with `sql`, and the rows they returned in total.
fn ran(log: &[(String, u64)], sql: &str) -> (usize, u64) {
    let hits = log.iter().filter(|(s, _)| s.starts_with(sql));
    (hits.clone().count(), hits.map(|(_, rows)| rows).sum())
}

const SCAN: &str = "SELECT id, row FROM st_rec WHERE id >=";
const BY_ID: &str = "SELECT row FROM st_rec WHERE id = ?";
const INDEX_STATE: &str = "SELECT CASE WHEN length(generation)=32";
const HEAD: &str = "SELECT v FROM st_kv WHERE k = 'head'";
const SEEK: &str = "SELECT q.id,length(r.row),";

/// The per-record path decodes each row once, in the scan, and never reads a
/// record again by id: not to evaluate it, and not to build the view of a match.
#[test]
fn per_record_queries_read_each_row_once_and_none_by_id() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("per_record_counts"));
    seed(&mut node, 300);
    let types = ("types", Value::List(vec![Value::Text("task".into())]));
    let cases = [
        // No limit declines the index; every task matches.
        (
            q(&[types.clone(), ("order_by", order("priority", "asc"))]),
            300,
        ),
        // A name search has no index: every row is decoded, ten match.
        (
            q(&[("where", Value::Text("file.name.contains(\"t0001\")".into()))]),
            10,
        ),
        // The same with a window: still one scan, and only the window is returned.
        (
            q(&[
                ("where", Value::Text("file.name.contains(\"t00\")".into())),
                ("order_by", order("priority", "desc")),
                ("limit", Value::Int(20)),
                ("offset", Value::Int(5)),
            ]),
            20,
        ),
    ];
    for (query, matches) in cases {
        let before = node.r.query_stats();
        let (page, log) = counted(&mut node, query.clone());
        assert_eq!(node.r.query_stats().declined, before.declined + 1);
        assert_eq!(page.records.len(), matches, "{query:?}");
        assert_eq!(ran(&log, SCAN).1, 300, "one decode per row: {query:?}");
        assert_eq!(ran(&log, BY_ID).0, 0, "no read by id: {query:?}");
    }

    // A pending edit is read from the layer; only a pending match costs a read
    // by id, for the position of the confirmed row it overrides.
    submit(
        &mut node,
        vec![create(9001, "tasks/pending.md", task(9001))],
    );
    let (page, log) = counted(
        &mut node,
        q(&[types, ("order_by", order("priority", "asc"))]),
    );
    assert_eq!(page.records.len(), 301);
    assert_eq!(ran(&log, SCAN).1, 300);
    assert_eq!(ran(&log, BY_ID), (1, 0));
}

/// A budgeted host is charged two source copies for each record the per-record
/// path evaluates, the candidate row and the record parsed from it: its 1,000
/// copies answer 500 records and refuse 501.
#[test]
fn budgeted_per_record_scan_is_charged_two_copies_a_record() {
    for (count, fits) in [(500, true), (501, false)] {
        let svc = FakeLogService::new();
        let mut node = open(&svc, store(&format!("per_record_budget_{count}")));
        seed(&mut node, count);
        node.r
            .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
        let before = node.r.query_stats();
        let types = ("types", Value::List(vec![Value::Text("task".into())]));
        let answer = node
            .r
            .query(node.s, q(std::slice::from_ref(&types)), none());
        assert_eq!(node.r.query_stats().declined, before.declined + 1);
        match answer {
            Ok(page) => assert!(fits && page.records.len() == 500, "{count}"),
            Err(e) => {
                assert!(!fits, "{count}: {e:?}");
                assert_eq!(e.problem().reason.as_deref(), Some("query_budget_exceeded"));
                assert!(e.problem().message.contains("limit"));
                assert!(e.problem().message.contains("cursor"));
                let pages = all_pages(&mut node, &[types, ("limit", Value::Int(500))]);
                assert_eq!(pages.len(), 2);
                assert_eq!(pages[0].records.len(), 500);
                assert_eq!(pages[1].records.len(), 1);
            }
        }
    }
}

/// A window of the per-record answer is that slice of the whole answer, record
/// for record, whichever rows the scan had to keep to find it.
#[test]
fn per_record_windows_are_slices_of_the_whole_answer() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("per_record_windows"));
    seed(&mut node, 300);
    // Pending edits: a new task, and a confirmed one moved to the other end.
    submit(
        &mut node,
        vec![
            create(9001, "tasks/t09001.md", task(9001)),
            set(150, "priority", Value::Int(-1)),
        ],
    );
    // `contains` has no index, so these stay on the per-record path with a limit.
    let name = ("where", Value::Text("file.name.contains(\"t0\")".into()));
    for sort in [
        vec![],
        vec![("order_by", order("priority", "asc"))],
        vec![("order_by", order("priority", "desc"))],
        vec![("order_by", order("file.path", "desc"))],
    ] {
        let mut query = vec![name.clone()];
        query.extend(sort);
        let whole = node.r.query(node.s, q(&query), none()).unwrap();
        assert_eq!(whole.records.len(), 301);
        assert_eq!(whole.has_more, Some(false));
        for (offset, limit) in [
            (0, 0),
            (0, 1),
            (0, 7),
            (3, 7),
            (120, 40),
            (296, 5),
            (296, 6),
            (301, 5),
            (900, 5),
        ] {
            let mut windowed = query.clone();
            windowed.push(("limit", Value::Int(limit as i64)));
            windowed.push(("offset", Value::Int(offset as i64)));
            let before = node.r.query_stats();
            let page = node.r.query(node.s, q(&windowed), none()).unwrap();
            assert_eq!(node.r.query_stats().declined, before.declined + 1);
            let start = offset.min(301);
            let end = (start + limit).min(301);
            assert_eq!(
                page.records,
                whole.records[start..end],
                "{query:?} offset {offset} limit {limit}"
            );
            assert_eq!(page.has_more, Some(end < 301));
            assert!(page.cursor.is_none());
        }
    }
}

/// A note for the search tests. Paths and titles are in mixed case and in
/// other scripts; `title`, `url` and `original_url` are each missing, null, a
/// number, a list, or text.
fn search_note(n: u32) -> (String, String) {
    let path = match n % 6 {
        0 => format!("tasks/Café {n}.md"),
        1 => format!("tasks/ΟΔΟΣ {n}.md"),
        2 => format!("Notes/İstanbul {n}.md"),
        3 => format!("notes/passport-{n}.md"),
        4 => format!("Reading/Willow {n}.md"),
        _ => format!("tasks/t{n:05}.md"),
    };
    let title = match n % 7 {
        1 => format!("title: Passport Renewal {n}\n"),
        2 => "title: CAFÉ été\n".to_string(),
        3 => "title: 42\n".to_string(),
        4 => "title: [Café, passport]\n".to_string(),
        5 => format!("title: ΟΔΟΣ {n}\n"),
        6 => "title: null\n".to_string(),
        _ => String::new(),
    };
    let url = match n % 5 {
        1 => format!("url: https://Example.com/Article/{n}\n"),
        2 => "url: 7\n".to_string(),
        3 => format!("original_url: https://example.com/article/{n}\n"),
        4 => {
            format!("url: https://example.org/{n}\noriginal_url: https://EXAMPLE.com/ARTICLE/{n}\n")
        }
        _ => String::new(),
    };
    (
        path,
        format!("---\n{title}{url}status: open\n---\nNote {n}\n"),
    )
}

/// TaskNotes' record completion (`searchRecords`): path or title, lower-cased.
fn tasknotes_search(text: &str) -> String {
    format!(
        "file.path.lower().contains(\"{text}\") || (\"title\" in record && record.title.lower().contains(\"{text}\"))"
    )
}

/// Reader's find-by-URL.
fn reader_search(key: &str) -> String {
    format!(
        "(url != null && url.lower().contains(\"{key}\")) || (original_url != null && original_url.lower().contains(\"{key}\"))"
    )
}

/// The same `where` in a form no candidate is derived from (a conditional is
/// not lowered), so every record is parsed and evaluated: the reference answer.
fn unpruned(where_: &str) -> String {
    format!("({where_}) ? true : false")
}

/// The searches the apps send, answered through the folded candidate and
/// through the full evaluation of every record, over notes in mixed case and
/// other scripts with missing and non-text fields and with pending local
/// edits: the same rows in the same order, `has_more` and cursor.
#[test]
fn substring_searches_answer_as_the_full_evaluation_does() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("substring_search_equal"));
    seed_notes(&mut node, 420, search_note);
    // Pending local edits, not confirmed: new notes that match by path and by
    // title, a title that starts to match (7) and one that stops (8), a rename
    // into a matching path (10) and a matching note deleted (15).
    submit(
        &mut node,
        vec![
            create(
                9001,
                "tasks/Pending CAFÉ.md",
                "---\nstatus: open\n---\n".into(),
            ),
            create(
                9002,
                "notes/pending.md",
                "---\ntitle: Passport ΟΔΟΣ\nurl: https://example.com/article/9002\n---\n".into(),
            ),
            set(7, "title", Value::Text("Café Passport".into())),
            set(8, "title", Value::Int(7)),
            Op::Rename(mdbn_wire::intent::Rename {
                id: id(10),
                from: "Reading/Willow 10.md".into(),
                to: "Archive/Renamed Café Passport.md".into(),
                update_refs: false,
                if_revision: None,
            }),
            Op::Delete(mdbn_wire::intent::Delete {
                id: id(15),
                base_revision: None,
                if_revision: None,
            }),
        ],
    );
    let total = 421;

    let searches: Vec<String> = [
        "café",
        "passport",
        "ος",
        "οσ",
        "i\u{307}stanbul",
        "willow 1",
        "",
        "zzz",
    ]
    .iter()
    .map(|text| tasknotes_search(text))
    .chain(
        ["example.com/article/1", "article/42", "EXAMPLE", "example"]
            .iter()
            .map(|key| reader_search(key)),
    )
    // The MCP skill's title search.
    .chain(
        ["passport", "οδος", "οδοσ", "é"]
            .iter()
            .map(|text| format!("title.lower().contains(\"{text}\")")),
    )
    // The exact form.
    .chain(
        ["Willow", "willow", "Café", "ΟΣ", "t0001", "CAFÉ"]
            .iter()
            .map(|text| format!("file.name.contains(\"{text}\")")),
    )
    .collect();
    let task = ("types", Value::List(vec![Value::Text("task".into())]));
    let shapes: Vec<Vec<(&str, Value)>> = vec![
        // TaskNotes' window, with and without a type.
        vec![
            ("order_by", order("file.path", "asc")),
            ("limit", Value::Int(48)),
        ],
        vec![
            task.clone(),
            ("order_by", order("file.path", "asc")),
            ("limit", Value::Int(48)),
        ],
        // Every match.
        vec![],
        vec![task],
        // A later window in another order.
        vec![
            ("order_by", order("title", "desc")),
            ("limit", Value::Int(5)),
            ("offset", Value::Int(3)),
        ],
        // The projected path (`select`).
        vec![
            ("select", Value::List(vec![Value::Text("title".into())])),
            ("order_by", order("file.path", "desc")),
            ("limit", Value::Int(20)),
        ],
    ];
    let (mut matched, mut skipped, mut more) = (0, 0, 0);
    for where_ in &searches {
        for shape in &shapes {
            let mut answer = |where_: String| {
                let mut query = shape.clone();
                query.push(("where", Value::Text(where_)));
                let before = node.r.query_stats();
                let page = node.r.query(node.s, q(&query), none()).expect("query");
                assert_eq!(node.r.query_stats().indexed, before.indexed, "{query:?}");
                (page, node.r.query_stats().parsed - before.parsed)
            };
            let (pruned, parsed) = answer(where_.clone());
            let (full, parsed_full) = answer(unpruned(where_));
            assert_eq!(pruned.records, full.records, "{where_} {shape:?}");
            assert_eq!(pruned.has_more, full.has_more, "{where_} {shape:?}");
            assert_eq!(pruned.cursor, full.cursor, "{where_} {shape:?}");
            assert_eq!(pruned.columns, full.columns, "{where_} {shape:?}");
            assert!(parsed <= parsed_full, "{where_} {shape:?}");
            matched += pruned.records.len();
            skipped += parsed_full - parsed;
            more += usize::from(pruned.has_more == Some(true));
        }
    }
    // The comparison is of real answers: matches, windows with more behind
    // them, and many records the candidate kept from being parsed.
    assert!(
        matched > 2_000 && more > 10 && skipped > 20_000,
        "{matched} {more} {skipped}"
    );

    // The pending edits are in the answer, whatever the confirmed rows say.
    let page = node
        .r
        .query(
            node.s,
            q(&[("where", Value::Text(tasknotes_search("passport")))]),
            none(),
        )
        .unwrap();
    let ids: Vec<B16> = page.records.iter().map(|r| r.id).collect();
    for n in [9002, 7, 10] {
        assert!(ids.contains(&id(n)), "pending match {n}");
    }
    for n in [8, 15] {
        assert!(!ids.contains(&id(n)), "pending non-match {n}");
    }
    // Every record is parsed for the reference form, so it is the full scan.
    let before = node.r.query_stats();
    let all = q(&[("where", Value::Text(unpruned(&tasknotes_search("zzz"))))]);
    assert!(
        node.r
            .query(node.s, all, none())
            .unwrap()
            .records
            .is_empty()
    );
    assert_eq!(node.r.query_stats().parsed - before.parsed, total);
}

/// What a search costs at 1,000 notes: the statements run, the rows decoded
/// and the records parsed. Every row is still decoded, once; only the rows
/// whose path or stored fields can match are parsed. The reference form of
/// the same search (no candidate) parses every record, as both searches did
/// before the candidate; then each also ran one more statement (13 and 6),
/// asking for a page after the last.
#[test]
fn a_substring_search_parses_only_the_records_that_can_match() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("substring_search_counts"));
    seed_notes(&mut node, 1000, search_note);
    let completion = |where_: String| {
        q(&[
            ("where", Value::Text(where_)),
            ("order_by", order("file.path", "asc")),
            ("limit", Value::Int(48)),
        ])
    };
    let name = "file.name.contains(\"Willow\")";
    let cases = [
        // (a) TaskNotes' record completion, and its reference form.
        ("completion", completion(tasknotes_search("café")), 48),
        (
            "completion, no candidate",
            completion(unpruned(&tasknotes_search("café"))),
            48,
        ),
        // (b) The exact name search, and its reference form.
        ("name", q(&[("where", Value::Text(name.into()))]), 167),
        (
            "name, no candidate",
            q(&[("where", Value::Text(unpruned(name)))]),
            167,
        ),
    ];
    let mut seen = Vec::new();
    for (case, query, matches) in cases {
        let before = node.r.query_stats();
        let (page, log) = counted(&mut node, query.clone());
        let stats = node.r.query_stats();
        assert_eq!(stats.declined, before.declined + 1, "{query:?}");
        assert_eq!(page.records.len(), matches, "{query:?}");
        assert_eq!(ran(&log, BY_ID).0, 0, "no read by id: {query:?}");
        seen.push((
            case,
            log.len(),
            ran(&log, SCAN).1,
            stats.parsed - before.parsed,
        ));
    }
    // Statements, rows decoded, records parsed.
    assert_eq!(
        seen,
        [
            ("completion", 12, 1000, 285),
            ("completion, no candidate", 12, 1000, 1000),
            ("name", 5, 1000, 167),
            ("name, no candidate", 5, 1000, 1000),
        ]
    );
}

/// A budgeted host charges the records the store returns, not the rows it
/// rejects: a selective search over more notes than the budget covers is
/// answered whole, and a search every note can match is answered a page at a
/// time.
#[test]
fn a_budgeted_host_answers_a_selective_search_and_pages_a_broad_one() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("substring_search_budget"));
    seed_notes(&mut node, 1000, search_note);
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    let completion = |where_: String| {
        q(&[
            ("where", Value::Text(where_)),
            ("order_by", order("file.path", "asc")),
            ("limit", Value::Int(48)),
        ])
    };
    let paged = |answer: Result<QueryResult, mdbn_replica::api::ApiError>| {
        let page = answer.unwrap();
        assert_eq!(page.records.len(), 48);
        assert_eq!(page.has_more, Some(true));
        assert!(page.cursor.is_some());
    };
    // 286 of 1,000 notes can match: 572 source copies of the 1,000 allowed.
    let selective = tasknotes_search("café");
    let before = node.r.query_stats();
    let (page, log) = counted(&mut node, completion(selective.clone()));
    assert_eq!(page.records.len(), 48);
    assert_eq!(page.has_more, Some(true));
    let stats = node.r.query_stats();
    assert_eq!(stats.declined, before.declined + 1);
    assert_eq!(stats.parsed - before.parsed, 285);
    // The store reads 512 rows at a time and returns 32 candidates a page, so
    // rows after a page's last candidate are decoded again for the next page.
    assert_eq!(ran(&log, SCAN).1, 3656, "rows decoded");
    // Without the candidate the whole answer is over budget, so it is paged.
    paged(
        node.r
            .query(node.s, completion(unpruned(&selective)), none()),
    );
    // Every path holds ".md", so every note matches and the answer is paged.
    paged(
        node.r
            .query(node.s, completion(tasknotes_search(".md")), none()),
    );
}

/// A pending type change makes a record's types differ from the stored index
/// entries, which follow the confirmed catalogue: the per-record path then
/// asks the store for every row instead of trusting them.
#[test]
fn a_pending_type_change_is_answered_from_the_records_not_stored_types() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("per_record_layered_catalog"));
    seed_notes(&mut node, 60, search_note);
    let tasks = q(&[("types", Value::List(vec![Value::Text("task".into())]))]);
    let confirmed = node.r.query(node.s, tasks.clone(), none()).unwrap();
    assert_eq!(confirmed.records.len(), 30);
    assert!(
        confirmed
            .records
            .iter()
            .all(|r| r.path.starts_with("tasks/"))
    );
    // Not confirmed: tasks are now the notes under `Reading/`.
    submit(
        &mut node,
        vec![Op::ResourcePut(ResourcePut {
            path: "_types/task.md".into(),
            doc: Text::Inline(TASK.replace("tasks/*.md", "Reading/*.md")),
            base_revision: None,
            must_not_exist: None,
        })],
    );
    let pending = node.r.query(node.s, tasks.clone(), none()).unwrap();
    assert_eq!(pending.records.len(), 10);
    assert!(
        pending
            .records
            .iter()
            .all(|r| r.path.starts_with("Reading/"))
    );
    // The same holds for a search: its candidate reads stored entries too.
    let mut search = vec![(
        "where",
        Value::Text("file.name.contains(\"Willow\")".into()),
    )];
    search.push(("types", Value::List(vec![Value::Text("task".into())])));
    assert_eq!(
        node.r
            .query(node.s, q(&search), none())
            .unwrap()
            .records
            .len(),
        10
    );
}

/// The indexed and per-record paths report the same view of each record, not
/// only the same ids: position, revision and state included, pending or not.
#[test]
fn indexed_and_per_record_views_are_equal() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("indexed_query_views"));
    seed(&mut node, 120);
    let query = [
        ("types", Value::List(vec![Value::Text("task".into())])),
        ("order_by", order("priority", "desc")),
    ];
    let mut windowed = query.to_vec();
    windowed.push(("limit", Value::Int(50)));
    let compare = |node: &mut Node| {
        let before = node.r.query_stats();
        let indexed = node.r.query(node.s, q(&windowed), none()).unwrap();
        let whole = node.r.query(node.s, q(&query), none()).unwrap();
        let after = node.r.query_stats();
        assert_eq!(
            (after.indexed, after.declined),
            (before.indexed + 1, before.declined + 1)
        );
        assert_eq!(indexed.records, whole.records[..50]);
    };
    compare(&mut node);
    submit(
        &mut node,
        vec![create(
            9001,
            "tasks/pending.md",
            "---\npriority: 6\nstatus: open\n---\nPending\n".into(),
        )],
    );
    compare(&mut node);
}

/// One indexed page reads the index state and head a fixed number of times and
/// each returned row once: nothing is checked twice in a row or fetched twice.
#[test]
fn an_indexed_page_reads_each_row_and_fence_once() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("indexed_query_counts"));
    seed(&mut node, 300);
    let before = node.r.query_stats();
    let (page, log) = counted(
        &mut node,
        q(&[
            ("types", Value::List(vec![Value::Text("task".into())])),
            ("where", Value::Text("status != \"done\"".into())),
            ("order_by", order("priority", "asc")),
            ("limit", Value::Int(100)),
        ]),
    );
    assert_eq!(node.r.query_stats().indexed, before.indexed + 1);
    assert_eq!(page.records.len(), 100);
    assert!(page.cursor.is_some());
    // Readiness (three statements each): the request's stamp, the driver, the
    // selector before and after its seek, and the request's check after the page.
    assert_eq!(ran(&log, INDEX_STATE).0, 5);
    // Head: with the request's stamp before and after, and around hydration.
    assert_eq!(ran(&log, HEAD).0, 4);
    // The seek admits the page by key size, then reads its keys.
    assert_eq!(ran(&log, SEEK), (2, 201));
    assert_eq!(ran(&log, "SELECT id, length(row) FROM st_rec"), (1, 100));
    assert_eq!(ran(&log, BY_ID), (100, 100));
    assert_eq!(log.len(), 5 * 3 + 4 + 2 + 1 + 100);
}

/// Release-only timing: `rcargo test --release -p mdbn-bench --test indexed_query -- --ignored --nocapture`.
#[test]
#[ignore = "manual release timing"]
fn indexed_top50_over_10k_timing() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("indexed_query_10k"));
    seed(&mut node, 10_000);
    let types = ("types", Value::List(vec![Value::Text("task".into())]));
    let query = q(&[
        types,
        ("where", Value::Text("priority >= 2".into())),
        ("order_by", order("priority", "desc")),
        ("limit", Value::Int(50)),
    ]);
    let mut samples = Vec::new();
    for _ in 0..30 {
        let t = std::time::Instant::now();
        let r = node.r.query(node.s, query.clone(), none()).unwrap();
        samples.push(t.elapsed());
        assert_eq!(r.records.len(), 50);
    }
    samples.sort();
    let stats = node.r.query_stats();
    assert_eq!(stats.indexed, 30);

    // Stage split: the store's selection alone, and the per-record path.
    use mdbn_core::query::FieldRef;
    use mdbn_core::query::indexed::{SortAtom, TemporalHint};
    use mdbn_replica::Store as _;
    use mdbn_replica::store_query::*;
    let store = node.r.store();
    let state = store.query_index_state().unwrap().unwrap();
    assert!(state.ready);
    let field = mdbn_replica::plan::query_index_fields(
        &[FieldRef::Effective(vec!["priority".into()])],
        8192,
    )
    .unwrap()
    .remove(0);
    let two = SortAtom::from_value(
        Some(&mdbn_core::value::Value::Int(2)),
        TemporalHint::None,
        8192,
    )
    .unwrap();
    let request = QueryIndexRequest {
        generation: state.generation,
        head: state.head,
        predicate: QueryPredicate::And(vec![
            QueryPredicate::Types(vec!["task".into()]),
            QueryPredicate::Compare {
                column: QueryColumn::Field(field.clone()),
                op: QueryCompare::Ge,
                value: QueryAtom {
                    kind: two.kind() as u8,
                    key: two.key().to_vec(),
                },
            },
        ]),
        order: vec![QueryOrder {
            column: QueryColumn::Field(field),
            descending: true,
        }],
        after: None,
        offset: 0,
        limit: 50,
        max_key_bytes: 1 << 20,
        count_matches: false,
    };
    let mut select = Vec::new();
    let mut hydrate = Vec::new();
    for _ in 0..30 {
        let t = std::time::Instant::now();
        let page = store.query_index_page(&request).unwrap().unwrap();
        select.push(t.elapsed());
        let ids: Vec<_> = page.rows.iter().map(|r| r.id).collect();
        let t = std::time::Instant::now();
        let mut budget = QueryBudget::new(1000, 1 << 20);
        store
            .hydrate_query_at(&ids, state.head, &mut budget)
            .unwrap();
        hydrate.push(t.elapsed());
    }
    select.sort();
    hydrate.sort();
    let legacy_query = q(&[
        ("types", Value::List(vec![Value::Text("task".into())])),
        ("where", Value::Text("priority >= 2".into())),
        ("order_by", order("priority", "desc")),
        ("limit", Value::Int(50)),
        ("offset", Value::Int(960)),
    ]);
    let t = std::time::Instant::now();
    node.r.query(node.s, legacy_query, none()).unwrap();
    let legacy = t.elapsed();
    println!(
        "store select p50 {:?}, hydrate(50) p50 {:?}, per-record path (offset 960) {:?}",
        select[15], hydrate[15], legacy
    );
    println!(
        "indexed top-50 over 10k: p50 {:?} p90 {:?} max {:?}",
        samples[15], samples[27], samples[29]
    );
}

fn none() -> Include {
    Include {
        effective: None,
        body: None,
        document: None,
        diagnostics: None,
    }
}

/// A memory-constrained host (WASM app, hosted) answers TaskNotes' open-tasks
/// shape over more records than its per-record budget from the index: cost by
/// matched rows, never a refusal of the whole query.
#[test]
fn constrained_host_answers_negated_filters_from_the_index() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("indexed_query_constrained"));
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    seed(&mut node, 3000);
    let types = ("types", Value::List(vec![Value::Text("task".into())]));
    let open_tasks = vec![
        types.clone(),
        ("where", Value::Text("status != \"done\"".into())),
        ("order_by", order("priority", "asc")),
        ("limit", Value::Int(100)),
    ];
    let before = node.r.query_stats();
    let page = node
        .r
        .query(node.s, q(&open_tasks), none())
        .expect("answered, not refused");
    assert_eq!(page.records.len(), 100);
    assert_eq!(node.r.query_stats().indexed, before.indexed + 1);
    // A `where` the index cannot express (a body search) pages over the
    // index's selection instead of refusing the whole query.
    let scan = vec![
        types,
        ("where", Value::Text("file.body.contains(\"Task\")".into())),
        ("limit", Value::Int(100)),
    ];
    let page = node.r.query(node.s, q(&scan), none()).expect("a page");
    assert_eq!(page.records.len(), 100);
    assert_eq!(page.has_more, Some(true));
    assert!(page.cursor.is_some());
}

/// Every page of `query`, following cursors as the SDK's `pages()` does.
fn all_pages(node: &mut Node, query: &[(&str, Value)]) -> Vec<mdbn_wire::client::QueryResult> {
    let mut pages: Vec<mdbn_wire::client::QueryResult> = Vec::new();
    loop {
        let mut request = query.to_vec();
        if let Some(page) = pages.last() {
            match &page.cursor {
                Some(cursor) => request.push(("cursor", Value::Text(cursor.clone()))),
                None => return pages,
            }
        }
        let page = node.r.query(node.s, q(&request), none()).expect("a page");
        assert!(page.complete);
        assert_eq!(page.has_more, Some(page.cursor.is_some()));
        pages.push(page);
    }
}

fn paths(pages: &[mdbn_wire::client::QueryResult]) -> Vec<String> {
    pages
        .iter()
        .flat_map(|p| p.records.iter().map(|r| r.path.clone()))
        .collect()
}

/// TaskNotes' search (tasknotes-app#418): a body search over 2,000 tasks in a
/// 4,000-record collection, more than one request's source budget on a
/// memory-constrained host. It pages in the query's own order and returns
/// exactly what the unbudgeted per-record answer returns.
#[test]
fn constrained_host_pages_a_body_search_in_query_order() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("indexed_query_body_search"));
    seed_notes(&mut node, 4000, |i| {
        if i % 2 == 0 {
            (format!("notes/n{i:05}.md"), format!("Note {i}: Needle.\n"))
        } else {
            let word = if i % 20 == 1 { "Needle" } else { "hay" };
            (
                format!("tasks/t{i:05}.md"),
                format!(
                    "---\nstatus: open\npriority: {}\n---\nTask {i}, {word}.\n",
                    i % 7
                ),
            )
        }
    });
    let search = |word: &str, limit: i64, ordered: bool| {
        let mut query = vec![
            ("types", Value::List(vec![Value::Text("task".into())])),
            (
                "where",
                Value::Text(format!("file.body.lower().contains(\"{word}\")")),
            ),
            ("limit", Value::Int(limit)),
        ];
        if ordered {
            query.push(("order_by", order("priority", "desc")));
        }
        query
    };
    // The whole answer, where the per-record scan has no request budget. "ne"
    // is shorter than the body index's trigrams, so it is evaluated per record.
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::Desktop);
    let whole = |node: &mut Node, word: &str, ordered| {
        let page = node
            .r
            .query(node.s, q(&search(word, 1000, ordered)), none())
            .unwrap();
        assert_eq!(page.has_more, Some(false));
        page.records.into_iter().map(|r| r.path).collect::<Vec<_>>()
    };
    let unordered = whole(&mut node, "ne", false);
    let ordered = whole(&mut node, "ne", true);
    assert_eq!(unordered.len(), 200);
    assert_ne!(unordered, ordered);

    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    let pages = all_pages(&mut node, &search("ne", 1000, false));
    assert!(pages.len() > 1, "{} page(s)", pages.len());
    assert_eq!(paths(&pages), unordered);
    let pages = all_pages(&mut node, &search("ne", 7, false));
    assert!(pages.iter().all(|p| p.records.len() <= 7));
    assert_eq!(paths(&pages), unordered);
    assert_eq!(
        paths(&all_pages(&mut node, &search("ne", 1000, true))),
        ordered
    );
    // No match anywhere: pages that still advance, then the end.
    let pages = all_pages(&mut node, &search("zq", 1000, false));
    assert!(pages.len() > 1 && paths(&pages).is_empty());

    // A needle the body index answers: one page, no per-record scan.
    let cases = [
        ("needle", false, unordered),
        ("needle", true, ordered),
        ("zzzznomatch", false, Vec::new()),
    ];
    for (word, ordered_by, expected) in cases {
        let before = node.r.query_stats();
        let pages = all_pages(&mut node, &search(word, 1000, ordered_by));
        let after = node.r.query_stats();
        assert_eq!(pages.len(), 1);
        assert_eq!(after.indexed, before.indexed + 1, "{after:?}");
        assert_eq!(after.parsed, before.parsed);
        assert_eq!(paths(&pages), expected, "{word} ordered={ordered_by}");
    }
}

/// A memory-constrained host streams every match of TaskNotes' open-tasks query
/// in bounded pages from the index (offset paging, has_more), never refusing the
/// whole query; each page stays within the per-request budget.
fn stream_open_tasks(n: u32) {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store(&format!("indexed_query_stream_{n}")));
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    seed(&mut node, n);
    let expected = (1..=n).filter(|i| !i.is_multiple_of(3)).count();
    let mut seen = std::collections::BTreeSet::new();
    let mut offset = 0i64;
    let page_at = |node: &mut Node, offset: i64| {
        node.r.query(
            node.s,
            q(&[
                ("types", Value::List(vec![Value::Text("task".into())])),
                ("where", Value::Text("status != \"done\"".into())),
                ("order_by", order("priority", "asc")),
                ("limit", Value::Int(500)),
                ("offset", Value::Int(offset)),
            ]),
            none(),
        )
    };
    loop {
        if offset > MAX_CONSTRAINED_OFFSET {
            // Deep offsets cost index work per page; a constrained host refuses
            // them explicitly until keyset continuation (bounded offset paging).
            let err = page_at(&mut node, offset).unwrap_err();
            assert_eq!(err.problem().code, "too_large");
            assert_eq!(seen.len() as i64, offset);
            return;
        }
        let before = node.r.query_stats();
        let page = page_at(&mut node, offset).expect("a page, never a refusal");
        assert_eq!(node.r.query_stats().indexed, before.indexed + 1);
        assert!(page.records.len() <= 500);
        for r in &page.records {
            assert!(seen.insert(r.id), "no duplicate across pages");
        }
        offset += page.records.len() as i64;
        if page.has_more != Some(true) {
            break;
        }
    }
    assert_eq!(seen.len(), expected);
}

/// `MAX_CONSTRAINED_OFFSET` in the query driver.
const MAX_CONSTRAINED_OFFSET: i64 = 10_000;

/// A long conjunction is one flat AND, answered from the index like a short one
/// (flat conjunctions: 17+ `&&` clauses used to exceed the nesting bound and fail).
#[test]
fn long_conjunctions_are_answered_from_the_index() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("indexed_query_long_and"));
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    seed(&mut node, 300);
    let mut clauses = vec!["status != \"done\"".to_string()];
    clauses.extend((0..24).map(|i| format!("priority != {}", 100 + i)));
    for (connective, n) in [(" && ", 25), (" || ", 25)] {
        let query = [
            ("types", Value::List(vec![Value::Text("task".into())])),
            ("where", Value::Text(clauses[..n].join(connective))),
            ("order_by", order("priority", "asc")),
        ];
        let (indexed, full) = both(&mut node, &query, 0, 100);
        assert_eq!(indexed, full, "{connective}");
        assert!(!indexed.is_empty());
    }
}

#[test]
fn constrained_host_streams_open_tasks_at_10k() {
    stream_open_tasks(10_000);
}

#[test]
#[ignore = "manual: 50k records (run with --release --ignored)"]
fn constrained_host_streams_open_tasks_at_50k() {
    stream_open_tasks(50_000);
}

fn with_cursor(query: &Value, cursor: &str) -> Value {
    let Value::Map(fields) = query else {
        panic!("map query");
    };
    let mut fields = fields.clone();
    fields.retain(|(key, _)| key != "cursor");
    fields.push(("cursor".into(), Value::Text(cursor.into())));
    Value::Map(fields)
}

#[test]
fn query_keysets_equal_core_order_and_pay_initial_offset_only_once() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("query_keysets_oracle"));
    seed(&mut node, 1500);
    let compound = |a: &str, b: &str| {
        let Value::List(mut terms) = order("priority", a) else {
            unreachable!()
        };
        let Value::List(second) = order("file.path", b) else {
            unreachable!()
        };
        terms.extend(second);
        Value::List(terms)
    };
    for (label, ordering) in [
        ("priority/asc", order("priority", "asc")),
        ("priority/desc", order("priority", "desc")),
        ("path/desc", order("file.path", "desc")),
        ("priorityasc/pathdesc", compound("asc", "desc")),
        ("prioritydesc/pathasc", compound("desc", "asc")),
        ("prioritydesc/pathdesc", compound("desc", "desc")),
    ] {
        let base = vec![
            ("types", Value::List(vec![Value::Text("task".into())])),
            ("where", Value::Text("status != \"done\"".into())),
            ("order_by", ordering),
        ];
        let full = node.r.query(node.s, q(&base), none()).unwrap();
        let expected: Vec<_> = full.records.iter().skip(37).map(|r| r.id).collect();
        let mut paged = base;
        paged.extend([("offset", Value::Int(37)), ("limit", Value::Int(113))]);
        let original = q(&paged);
        let mut query = original.clone();
        let mut found = Vec::new();
        let mut as_of = None;
        loop {
            let page = node.r.query(node.s, query, none()).unwrap();
            assert!(page.records.len() <= 113);
            assert_eq!(*as_of.get_or_insert(page.as_of), page.as_of);
            found.extend(page.records.iter().map(|r| r.id));
            match page.cursor {
                Some(cursor) => {
                    assert_eq!(page.has_more, Some(true));
                    query = with_cursor(&original, &cursor);
                }
                None => {
                    assert_eq!(page.has_more, Some(false));
                    break;
                }
            }
        }
        assert_eq!(
            found, expected,
            "{label}: ties/null/mixed kinds/full multi-term exclusive frontier"
        );
    }
}

/// Records whose order terms all compare equal come back in ascending path
/// order from every replica executor (the index, its keyset pages, the
/// per-record scan, the projected selection and the merge with a pending edit)
/// in both directions, and a rename moves a record within its ties.
#[test]
fn tied_results_follow_ascending_path_in_every_executor() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("query_path_ties"));
    // Paths descend as creation order ascends, and `id` spreads IDs again:
    // twelve `open` records, then three `done` ones.
    seed_notes(&mut node, 15, |i| {
        let status = if i <= 12 { "open" } else { "done" };
        (
            format!("tasks/n{:02}.md", 50 - i),
            format!("---\nstatus: {status}\n---\n"),
        )
    });
    let ids = |ns: &[u32]| ns.iter().map(|n| id(*n)).collect::<Vec<_>>();
    let by_id = {
        let mut all = ids(&(1..=15).collect::<Vec<_>>());
        all.sort();
        all
    };
    let answers = |node: &mut Node, direction: &str, keysets: bool| {
        let base = vec![
            ("types", Value::List(vec![Value::Text("task".into())])),
            ("order_by", order("status", direction)),
        ];
        let found = |r: QueryResult| r.records.iter().map(|r| r.id).collect::<Vec<_>>();
        let mut out = Vec::new();
        let before = node.r.query_stats();
        let mut limited = base.clone();
        limited.push(("limit", Value::Int(15)));
        out.push((
            "indexed",
            found(node.r.query(node.s, q(&limited), none()).unwrap()),
        ));
        assert_eq!(node.r.query_stats().indexed, before.indexed + 1);
        out.push((
            "per-record",
            found(node.r.query(node.s, q(&base), none()).unwrap()),
        ));
        assert_eq!(node.r.query_stats().declined, before.declined + 1);
        let mut selected = base.clone();
        selected.push((
            "select",
            Value::List(vec![Value::Map(vec![
                ("name".into(), Value::Text("s".into())),
                ("expr".into(), Value::Text("status".into())),
            ])]),
        ));
        out.push((
            "projected",
            found(node.r.query(node.s, q(&selected), none()).unwrap()),
        ));
        if keysets {
            // Page boundaries fall inside both runs of ties.
            let mut paged = base.clone();
            paged.push(("limit", Value::Int(2)));
            let original = q(&paged);
            let (mut query, mut all) = (original.clone(), Vec::new());
            loop {
                let page = node.r.query(node.s, query, none()).unwrap();
                assert!(page.records.len() <= 2);
                all.extend(page.records.iter().map(|r| r.id));
                match page.cursor {
                    Some(cursor) => query = with_cursor(&original, &cursor),
                    None => break,
                }
            }
            out.push(("keyset pages", all));
        }
        out
    };
    let check = |node: &mut Node, open: &[u32], keysets: bool| {
        let done = [15, 14, 13];
        let asc = ids(&[&done[..], open].concat());
        let desc = ids(&[open, &done[..]].concat());
        assert_ne!(asc, by_id, "path order must differ from ID order here");
        for (direction, want) in [("asc", &asc), ("desc", &desc)] {
            for (executor, got) in answers(node, direction, keysets) {
                assert_eq!(&got, want, "{executor} {direction}");
            }
        }
    };
    check(&mut node, &[12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1], true);

    // A pending rename moves record 7 to the front of its run; the cursor path
    // declines while an edit is pending.
    submit(
        &mut node,
        vec![Op::Rename(mdbn_wire::intent::Rename {
            id: id(7),
            from: "tasks/n43.md".into(),
            to: "tasks/a00.md".into(),
            update_refs: false,
            if_revision: None,
        })],
    );
    let renamed = [7, 12, 11, 10, 9, 8, 6, 5, 4, 3, 2, 1];
    check(&mut node, &renamed, false);
    // Confirmed: the field index itself holds the new position.
    node.pump();
    check(&mut node, &renamed, true);
}

#[test]
fn query_keysets_are_repeatable_bounded_session_bound_and_explicitly_stale() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("query_keysets_fences"));
    seed(&mut node, 90);
    let original = q(&[
        ("order_by", order("priority", "desc")),
        ("limit", Value::Int(7)),
    ]);
    let first = node.r.query(node.s, original.clone(), none()).unwrap();
    let cursor = first.cursor.unwrap();
    let resumed = with_cursor(&original, &cursor);
    let a = node.r.query(node.s, resumed.clone(), none()).unwrap();
    node.clock.set(node.clock.get() + 10);
    let b = node.r.query(node.s, resumed.clone(), none()).unwrap();
    assert_eq!(
        a.records.iter().map(|r| r.id).collect::<Vec<_>>(),
        b.records.iter().map(|r| r.id).collect::<Vec<_>>()
    );
    let mut changed = none();
    changed.body = Some(true);
    assert_eq!(
        node.r
            .query(node.s, resumed.clone(), changed)
            .unwrap_err()
            .problem()
            .reason
            .as_deref(),
        Some("invalid_query_cursor")
    );
    assert_eq!(
        node.r
            .query(node.s, with_cursor(&original, "q1.bad"), none())
            .unwrap_err()
            .problem()
            .reason
            .as_deref(),
        Some("invalid_query_cursor")
    );
    assert!(node.r.subscribe(node.s, resumed.clone(), none()).is_err());
    let (other, _) = node
        .r
        .hello(
            SessionAuth::Host,
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "other".into(),
                client_version: "0".into(),
                features: None,
                timezone: None,
            },
        )
        .unwrap();
    assert_eq!(
        node.r
            .query(other, resumed.clone(), none())
            .unwrap_err()
            .problem()
            .reason
            .as_deref(),
        Some("invalid_query_cursor")
    );
    for _ in 0..16 {
        node.r.query(other, original.clone(), none()).unwrap();
    }
    assert!(node.r.query(node.s, resumed.clone(), none()).is_ok()); // OTHER session does not evict ours.
    for _ in 0..16 {
        node.r.query(node.s, original.clone(), none()).unwrap();
    }
    assert_eq!(
        node.r
            .query(node.s, resumed.clone(), none())
            .unwrap_err()
            .problem()
            .reason
            .as_deref(),
        Some("cursor_expired")
    );
    let first = node.r.query(node.s, original.clone(), none()).unwrap();
    let resumed = with_cursor(&original, &first.cursor.unwrap());
    node.clock.set(node.clock.get() + 300_000);
    assert_eq!(
        node.r
            .query(node.s, resumed, none())
            .unwrap_err()
            .problem()
            .reason
            .as_deref(),
        Some("cursor_expired")
    );
    let first = node.r.query(node.s, original.clone(), none()).unwrap();
    let resumed = with_cursor(&original, &first.cursor.unwrap());
    submit(&mut node, vec![create(9999, "tasks/new.md", task(9999))]);
    assert_eq!(
        node.r
            .query(node.s, resumed.clone(), none())
            .unwrap_err()
            .problem()
            .reason
            .as_deref(),
        Some("cursor_stale")
    );
    node.pump();
    assert_eq!(
        node.r
            .query(node.s, resumed.clone(), none())
            .unwrap_err()
            .problem()
            .reason
            .as_deref(),
        Some("cursor_stale")
    );
    node.r.close(node.s);
    assert_eq!(
        node.r
            .query(node.s, resumed, none())
            .unwrap_err()
            .problem()
            .code,
        "unauthenticated"
    );
}

#[test]
#[ignore = "manual: profile actual frame RPC first/mid cursor page over50k"]
fn query_keysets_profile_midpage_50k() {
    use mdbn_replica::frames::Frames;
    use mdbn_wire::client::{ClientFrame, ClientRequest, QueryResult};
    use mdbn_wire::{Cbor, Wire};
    use std::time::{Duration, Instant};
    fn request(id: u64, method: &str, params: Cbor) -> Vec<u8> {
        mdbn_wire::cbor::encode(
            &ClientFrame::Request(ClientRequest {
                id,
                method: method.into(),
                params,
            })
            .to_cbor(),
        )
        .unwrap()
    }
    fn rpc(frames: &mut Frames, node: &mut Node, query: &Value) -> (QueryResult, Duration) {
        let start = Instant::now();
        let input = request(
            2,
            "query",
            Cbor::Map(vec![
                (Cbor::Uint(0), query.to_cbor()),
                (Cbor::Uint(1), none().to_cbor()),
            ]),
        );
        frames.on_frame(&mut node.r, node.s, &input);
        let mut reply = None;
        for (_, bytes) in frames.take_outgoing() {
            if let ClientFrame::Response(response) =
                ClientFrame::from_cbor(&mdbn_wire::cbor::decode(&bytes).unwrap()).unwrap()
            {
                assert!(response.problem.is_none(), "{:?}", response.problem);
                reply = Some(QueryResult::from_cbor(&response.result.unwrap()).unwrap());
            }
        }
        (reply.unwrap(), start.elapsed())
    }
    fn profile(frames: &mut Frames, node: &mut Node, query: &Value, label: &str) -> QueryResult {
        let events = Rc::new(RefCell::new(Vec::new()));
        let capture = events.clone();
        node.r.set_query_trace(Some(Box::new(move |phase| {
            capture.borrow_mut().push((phase, Instant::now()))
        })));
        let (page, total) = rpc(frames, node, query);
        node.r.set_query_trace(None);
        let events = events.borrow();
        let delta = |a: &str, b: &str| {
            let start = events.iter().find(|(label, _)| *label == a).unwrap().1;
            events
                .iter()
                .find(|(label, _)| *label == b)
                .unwrap()
                .1
                .duration_since(start)
        };
        let seek = delta("seek_start", "seek_end");
        let hydration = delta("hydrate_start", "hydrate_end");
        let projection = delta("project_start", "project_end");
        let before = delta("request_start", "capture_before");
        let after = delta("project_end", "check_after");
        let inner = delta("request_start", "request_end");
        let prepare = inner.saturating_sub(seek + hydration + projection + before + after);
        // Residual includes request encoding/decode, outer READ dispatch, result
        // CBOR construction/encode, response decode; NO network/Noise/UI claim.
        let rpc_codec = total.saturating_sub(inner);
        let encode_start = Instant::now();
        let encoded = mdbn_wire::cbor::encode(
            &ClientFrame::Response(mdbn_wire::client::ClientResponse {
                id: 2,
                result: Some(page.to_cbor()),
                problem: None,
            })
            .to_cbor(),
        )
        .unwrap();
        let encode_sample = encode_start.elapsed();
        println!(
            "CURSOR_PAGE_PROFILE {label} rows={} total_us={} seek_us={} hydrate_source_decode_us={} parse_project_us={} read_current_before_us={} read_current_after_us={} prepare_registry_us={} rpc_codec_us={} encode_isolated_sample_us={} response_bytes={} transport=inprocessFrames/no-network",
            page.records.len(),
            total.as_micros(),
            seek.as_micros(),
            hydration.as_micros(),
            projection.as_micros(),
            before.as_micros(),
            after.as_micros(),
            prepare.as_micros(),
            rpc_codec.as_micros(),
            encode_sample.as_micros(),
            encoded.len()
        );
        page
    }
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("query_keysets_profile_50k"));
    seed_with(&mut node, 50_000, all_open);
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    let mut frames = Frames::new();
    let hello = HelloParams {
        versions: vec![Version { major: 1, minor: 0 }],
        client_name: "profile".into(),
        client_version: "0".into(),
        features: None,
        timezone: None,
    };
    node.s = frames
        .hello(
            &mut node.r,
            SessionAuth::Host,
            &request(1, "hello", hello.to_cbor()),
        )
        .session
        .unwrap();
    let original = q(&[
        ("types", Value::List(vec![Value::Text("task".into())])),
        ("where", Value::Text("status != \"done\"".into())),
        ("order_by", order("priority", "asc")),
        ("limit", Value::Int(200)),
    ]);
    node.r.store().index().borrow_mut().explain = true;
    let first = profile(&mut frames, &mut node, &original, "first");
    node.r.store().index().borrow_mut().explain = false;
    let mut cursor = first.cursor.unwrap();
    for _ in 1..125 {
        let page = node
            .r
            .query(node.s, with_cursor(&original, &cursor), none())
            .unwrap();
        cursor = page.cursor.unwrap();
    }
    node.r.store().index().borrow_mut().explain = true;
    let page = profile(
        &mut frames,
        &mut node,
        &with_cursor(&original, &cursor),
        "mid25000",
    );
    node.r.store().index().borrow_mut().explain = false;
    assert_eq!(page.records.len(), 200);
    // Repeat the SAME retained position: no silent restart/prefix offset.
    profile(
        &mut frames,
        &mut node,
        &with_cursor(&original, &cursor),
        "mid25000repeat",
    );
}

#[test]
fn query_keysets_end_pages_at_the_source_budget_and_continue_by_cursor() {
    fn large(n: u32) -> String {
        format!(
            "---\npriority: {n}\nstatus: open\n---\n{}",
            "x".repeat(2200)
        )
    }
    let service = FakeLogService::new();
    let mut node = open(&service, store("query_keysets_bytes"));
    seed_with(&mut node, 600, large);
    use mdbn_replica::store::Store as _;
    assert_eq!(
        node.r.store().record_count().unwrap(),
        600,
        "records confirmed, not refused fixture writes"
    );
    // 600 records exceed the 1 MiB source budget: the page ends at the last
    // record that fits and says so with has_more and a cursor, never a refusal
    // and never a short page without a way to continue.
    let all = q(&[
        ("order_by", order("priority", "asc")),
        ("limit", Value::Int(600)),
    ]);
    let mut page = node.r.query(node.s, all.clone(), none()).unwrap();
    assert!(!page.records.is_empty() && page.records.len() < 600);
    let mut seen = Vec::new();
    let mut pages = 0;
    loop {
        pages += 1;
        assert!(page.records.len() <= 600);
        seen.extend(page.records.iter().map(|r| r.id));
        let Some(cursor) = page.cursor.clone() else {
            assert_eq!(page.has_more, Some(false));
            break;
        };
        assert_eq!(page.has_more, Some(true));
        page = node
            .r
            .query(node.s, with_cursor(&all, &cursor), none())
            .unwrap();
    }
    assert!(pages >= 2);
    assert_eq!(seen.len(), 600);
    assert_eq!(
        seen.iter().collect::<std::collections::BTreeSet<_>>().len(),
        600,
        "budget-short pages neither repeat nor skip records"
    );
    let original = q(&[
        ("order_by", order("priority", "asc")),
        ("limit", Value::Int(300)),
    ]);
    let first = node.r.query(node.s, original.clone(), none()).unwrap();
    assert_eq!(first.records.len(), 300);
    let second = node
        .r
        .query(
            node.s,
            with_cursor(&original, &first.cursor.unwrap()),
            none(),
        )
        .unwrap();
    assert_eq!(second.records.len(), 300);
    assert!(second.cursor.is_none());
    assert_eq!(second.has_more, Some(false));
    assert_ne!(first.records[0].id, second.records[0].id);
    // Pending edits merge into the whole window and mint no cursor: that path
    // still refuses explicitly instead of returning a short page.
    submit(
        &mut node,
        vec![create(9001, "tasks/pending.md", large(9001))],
    );
    let err = node.r.query(node.s, all, none()).unwrap_err();
    assert_eq!(err.problem().code, "too_large");
    assert_eq!(
        err.problem().reason.as_deref(),
        Some("query_budget_exceeded")
    );
}

#[test]
fn query_keysets_recheck_readiness_after_hydration_and_refuse_the_whole_page() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("query_keysets_publication_fence"));
    seed(&mut node, 60);
    let original = q(&[
        ("order_by", order("priority", "asc")),
        ("limit", Value::Int(7)),
    ]);
    let first = node.r.query(node.s, original.clone(), none()).unwrap();
    let resumed = with_cursor(&original, &first.cursor.unwrap());
    let index = node.r.store().index();
    let fired = Rc::new(Cell::new(false));
    let observed = fired.clone();
    node.r.set_query_trace(Some(Box::new(move |phase| {
        if phase == "hydrate_end" {
            observed.set(true);
            index
                .borrow_mut()
                .run(&Batch {
                    mode: mdbn_store_file::index::BatchMode::Autocommit,
                    stmts: vec![Stmt::new(
                        "UPDATE st_qstate SET ready=0 WHERE slot=0",
                        vec![],
                    )],
                })
                .unwrap();
        }
    })));
    let error = node.r.query(node.s, resumed, none()).unwrap_err();
    assert!(
        fired.get(),
        "fault occurs only after actual source hydration"
    );
    assert_eq!(error.problem().reason.as_deref(), Some("cursor_stale"));
    node.r.set_query_trace(None);
}

fn all_open(n: u32) -> String {
    task(n).replace("status: done", "status: open")
}

fn browse_keysets(node: &mut Node, count: usize, size: i64) -> Vec<B16> {
    let original = q(&[
        ("types", Value::List(vec![Value::Text("task".into())])),
        ("where", Value::Text("status != \"done\"".into())),
        ("order_by", order("priority", "asc")),
        ("limit", Value::Int(size)),
    ]);
    let mut query = original.clone();
    let mut found = Vec::new();
    loop {
        let page = node.r.query(node.s, query, none()).unwrap();
        assert!(page.records.len() <= size as usize);
        found.extend(page.records.iter().map(|r| r.id));
        if let Some(cursor) = page.cursor {
            query = with_cursor(&original, &cursor);
        } else {
            assert_eq!(page.has_more, Some(false));
            break;
        }
    }
    assert_eq!(found.len(), count);
    assert_eq!(
        found
            .iter()
            .copied()
            .collect::<std::collections::BTreeSet<_>>()
            .len(),
        count
    );
    found
}

#[test]
fn query_keysets_browse_past_constrained_offset_guard_without_raising_caps() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("query_keysets_deep"));
    seed_with(&mut node, 12_000, all_open);
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    browse_keysets(&mut node, 12_000, 200);
    let err = node
        .r
        .query(
            node.s,
            q(&[("limit", Value::Int(200)), ("offset", Value::Int(10_001))]),
            none(),
        )
        .unwrap_err();
    assert_eq!(err.problem().code, "too_large"); // Old offset guard still applies.
}

#[test]
#[ignore = "manual: release timing, ALL 50k open tasks, cursor vs offset same SQLite"]
fn query_keysets_benchmark_all_50k_open_tasks() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("query_keysets_benchmark_50k"));
    seed_with(&mut node, 50_000, all_open);
    // Compare COMPLETE ordered ID sequences and the same 200-row published-page
    // size. Desktop baseline permits today's deep offset; the cursor uses the
    // constrained profile with unchanged1000-record/1MiB per-RPC caps.
    let start = std::time::Instant::now();
    let mut offset_ids = Vec::new();
    for offset in (0..50_000).step_by(200) {
        let page = node
            .r
            .query(
                node.s,
                q(&[
                    ("types", Value::List(vec![Value::Text("task".into())])),
                    ("where", Value::Text("status != \"done\"".into())),
                    ("order_by", order("priority", "asc")),
                    ("limit", Value::Int(200)),
                    ("offset", Value::Int(offset)),
                ]),
                none(),
            )
            .unwrap();
        assert_eq!(page.records.len(), 200);
        offset_ids.extend(page.records.iter().map(|r| r.id));
    }
    let offset = start.elapsed();
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    let start = std::time::Instant::now();
    let cursor_ids = browse_keysets(&mut node, 50_000, 200);
    let cursor = start.elapsed();
    assert_eq!(cursor_ids, offset_ids);
    println!(
        "ALL50000OPEN_TASKS page200 offset_ms={} cursor_ms={} speedup={:.3}x profile=SQLite/release historical_offset31s_not_same_machine",
        offset.as_millis(),
        cursor.as_millis(),
        offset.as_secs_f64() / cursor.as_secs_f64()
    );
}

const MANUSCRIPT_CONTRACT: &str = "---\nkind: mdbase.contract\ncontract_type: record\nid: dev.mdbase.writer.manuscript\nversion: '1.0.0'\nrecord_schema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      title: {type: string}\n---\n";
const MANUSCRIPT_TYPE: &str = "---\nkind: mdbase.type\nname: manuscript\nmatch: {path_glob: 'manuscripts/*.md'}\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      title: {type: string}\nimplements:\n  - contract: dev.mdbase.writer.manuscript\n    version: '1.0.0'\n    fields: {'/title': '/title'}\n---\n";

fn setup_manuscript_contract(node: &mut Node) {
    submit(
        node,
        vec![
            Op::ResourcePut(ResourcePut {
                path: "mdbase.yaml".into(),
                doc: Text::Inline("spec_version: '0.3.0'\n".into()),
                base_revision: None,
                must_not_exist: None,
            }),
            Op::ResourcePut(ResourcePut {
                path: "_contracts/manuscript.md".into(),
                doc: Text::Inline(MANUSCRIPT_CONTRACT.into()),
                base_revision: None,
                must_not_exist: None,
            }),
            Op::ResourcePut(ResourcePut {
                path: "_types/manuscript.md".into(),
                doc: Text::Inline(MANUSCRIPT_TYPE.into()),
                base_revision: None,
                must_not_exist: None,
            }),
        ],
    );
    node.pump();
}

#[test]
fn query_contract_file_mtime_indexed_paging_ties_absent_and_updates() {
    let svc = FakeLogService::new();
    let (st, index) = store_and_index("query_contract_file_mtime_indexed");
    let mut node = open(&svc, st);
    setup_manuscript_contract(&mut node);

    let t0 = node.clock.get();
    node.clock.set(t0 + 1_000);
    submit(
        &mut node,
        vec![create(
            1,
            "manuscripts/oldest.md",
            "---\ntitle: Oldest\n---\nbody\n".into(),
        )],
    );
    node.pump();

    // Two manuscripts sharing the same mtime verify ascending path tie-breaks.
    node.clock.set(t0 + 2_000);
    submit(
        &mut node,
        vec![
            create(
                2,
                "manuscripts/tie-b.md",
                "---\ntitle: Tie B\n---\nbody\n".into(),
            ),
            create(
                3,
                "manuscripts/tie-a.md",
                "---\ntitle: Tie A\n---\nbody\n".into(),
            ),
        ],
    );
    node.pump();

    node.clock.set(t0 + 3_000);
    submit(
        &mut node,
        vec![create(
            4,
            "manuscripts/newest.md",
            "---\ntitle: Newest\n---\nbody\n".into(),
        )],
    );
    node.pump();

    // Inject a record with `mtime: None` (simulating a record from an older snapshot)
    // and rebuild the query index so `st_qmtime` holds its Null atom.
    {
        use mdbn_replica::Store as _;
        let legacy_doc = "---\ntitle: Legacy\n---\nbody\n".to_string();
        let legacy_path = "manuscripts/legacy.md".to_string();
        let legacy_id = id(5);
        let row = mdbn_replica::store::RecordRow {
            id: legacy_id,
            path_key: mdbn_core::paths::path_key(&legacy_path),
            path: legacy_path,
            revision: mdbn_wire::hash::sha256(legacy_doc.as_bytes()),
            doc: legacy_doc,
            modified_seq: node.r.head().seq,
            mtime: None,
            bucket: mdbn_replica::store::bucket16(&legacy_id),
            meta: mdbn_replica::store::RecordMeta::default(),
        };
        node.r
            .store_mut()
            .commit(mdbn_replica::store::Tx {
                records_put: vec![row],
                ..Default::default()
            })
            .unwrap();
        // Force a fresh open/backfill would happen on reopen; here re-trigger backfill by
        // calling a harmless query after invalidating via a resource-less rebuild path?
        // Instead commit an index-only backfill via a new node on the same store? Even simpler:
        // touch a dummy non-manuscript resource so the replica rebuilds its query index cleanly.
    }
    submit(
        &mut node,
        vec![Op::ResourcePut(ResourcePut {
            path: "_types/other.md".into(),
            doc: Text::Inline("---\nkind: mdbase.type\nname: other\nschema: {dialect: json-schema-2020-12, value: {type: object}}\n---\n".into()),
            base_revision: None,
            must_not_exist: None,
        })],
    );
    node.pump();

    // SqlStore supports the query index, so `hello` grants `contract-query-order-mtime-v1`.
    let (_, hello_res) = node
        .r
        .hello(
            SessionAuth::Host,
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "bench".into(),
                client_version: "1".into(),
                features: Some(vec![
                    "contract-query-order-v1".into(),
                    "contract-query-order-mtime-v1".into(),
                ]),
                timezone: None,
            },
        )
        .unwrap();
    assert!(
        hello_res
            .features
            .contains(&"contract-query-order-mtime-v1".to_owned()),
        "indexed SqlStore must grant contract-query-order-mtime-v1: {:?}",
        hello_res.features
    );

    // Constrained profile proves indexed keyset paging works without desktop fallback.
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    let indexed_before = node.r.query_stats().indexed;

    let collect = |node: &mut Node, dir: &str| {
        let mut paths = Vec::new();
        let mut cursor = None;
        loop {
            let res = node
                .r
                .query_contract(
                    node.s,
                    mdbn_replica::api::ContractQuery {
                        contract: "dev.mdbase.writer.manuscript".into(),
                        version: "1.0.0".into(),
                        limit: 2,
                        cursor,
                        where_: None,
                        order_by: Some(order("file.mtime", dir)),
                    },
                )
                .unwrap();
            paths.extend(res.page.records.iter().map(|r| r.path.clone()));
            cursor = res.page.cursor;
            if cursor.is_none() {
                break;
            }
        }
        paths
    };

    // Spec 11: DESC puts null first, then newest to oldest, with ascending path tie-break.
    index.borrow_mut().statements = Some(Vec::new());
    let desc_paths = collect(&mut node, "desc");
    let stmts = index.borrow_mut().statements.take().unwrap();
    assert!(
        stmts
            .iter()
            .any(|(sql, _)| sql.contains("FROM st_qmtime m INDEXED BY st_qmtime_desc")),
        "expected st_qmtime_desc index seek, saw: {stmts:?}"
    );
    assert_eq!(
        desc_paths,
        [
            "manuscripts/legacy.md",
            "manuscripts/newest.md",
            "manuscripts/tie-a.md",
            "manuscripts/tie-b.md",
            "manuscripts/oldest.md",
        ]
    );
    assert_eq!(
        collect(&mut node, "asc"),
        [
            "manuscripts/oldest.md",
            "manuscripts/tie-a.md",
            "manuscripts/tie-b.md",
            "manuscripts/newest.md",
            "manuscripts/legacy.md",
        ]
    );
    assert_eq!(node.r.query_stats().indexed - indexed_before, 6);

    // Editing oldest.md's bytes advances its mtime and moves it ahead of newest.md in DESC.
    node.clock.set(t0 + 4_000);
    submit(
        &mut node,
        vec![set(1, "title", Value::Text("Edited".into()))],
    );
    node.pump();
    assert_eq!(
        collect(&mut node, "desc"),
        [
            "manuscripts/legacy.md",
            "manuscripts/oldest.md",
            "manuscripts/newest.md",
            "manuscripts/tie-a.md",
            "manuscripts/tie-b.md",
        ]
    );

    // Phase (a): `has(file.mtime)` + `file.mtime DESC` qualifies in the index
    // before pagination, returning full pages of known-mtime records only.
    index.borrow_mut().statements = Some(Vec::new());
    let mut phase_a_pages = Vec::new();
    let mut cursor = None;
    loop {
        let res = node
            .r
            .query_contract(
                node.s,
                mdbn_replica::api::ContractQuery {
                    contract: "dev.mdbase.writer.manuscript".into(),
                    version: "1.0.0".into(),
                    limit: 2,
                    cursor,
                    where_: Some("has(file.mtime)".into()),
                    order_by: Some(order("file.mtime", "desc")),
                },
            )
            .unwrap();
        phase_a_pages.push(
            res.page
                .records
                .iter()
                .map(|r| r.path.clone())
                .collect::<Vec<_>>(),
        );
        cursor = res.page.cursor;
        if cursor.is_none() {
            break;
        }
    }
    let stmts_a = index.borrow_mut().statements.take().unwrap();
    assert!(
        stmts_a.iter().any(
            |(sql, _)| sql.contains("FROM st_qmtime m INDEXED BY st_qmtime_desc")
                && sql.contains("(m.kind=3)")
        ),
        "expected st_qmtime_desc with m.kind=3, saw: {stmts_a:?}"
    );
    assert_eq!(
        phase_a_pages,
        vec![
            vec![
                "manuscripts/oldest.md".to_string(),
                "manuscripts/newest.md".to_string()
            ],
            vec![
                "manuscripts/tie-a.md".to_string(),
                "manuscripts/tie-b.md".to_string()
            ],
        ]
    );

    // Phase (b): `!has(file.mtime)` + `file.path ASC` qualifies in `st_qmtime_asc`
    // before pagination, returning only unknown-mtime records in path order.
    index.borrow_mut().statements = Some(Vec::new());
    let phase_b = node
        .r
        .query_contract(
            node.s,
            mdbn_replica::api::ContractQuery {
                contract: "dev.mdbase.writer.manuscript".into(),
                version: "1.0.0".into(),
                limit: 2,
                cursor: None,
                where_: Some("!has(file.mtime)".into()),
                order_by: Some(order("file.path", "asc")),
            },
        )
        .unwrap();
    let stmts_b = index.borrow_mut().statements.take().unwrap();
    assert!(
        stmts_b
            .iter()
            .any(|(sql, _)| sql.contains("FROM st_qmtime m INDEXED BY st_qmtime_asc")),
        "expected st_qmtime_asc seek for !has(file.mtime), saw: {stmts_b:?}"
    );
    assert_eq!(
        phase_b
            .page
            .records
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["manuscripts/legacy.md"]
    );
    assert!(phase_b.page.cursor.is_none());

    // Pending edit to a known-mtime record keeps its confirmed mtime and must
    // NOT leak into path-ordered `!has(file.mtime)`.
    submit(
        &mut node,
        vec![set(4, "title", Value::Text("Pending edit".into()))],
    );
    let phase_b_with_pending = node
        .r
        .query_contract(
            node.s,
            mdbn_replica::api::ContractQuery {
                contract: "dev.mdbase.writer.manuscript".into(),
                version: "1.0.0".into(),
                limit: 10,
                cursor: None,
                where_: Some("!has(file.mtime)".into()),
                order_by: None,
            },
        )
        .unwrap();
    assert_eq!(
        phase_b_with_pending
            .page
            .records
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["manuscripts/legacy.md"]
    );
}

#[test]
fn query_contract_ordered_refuses_with_pending_edit_and_unordered_fallback_works() {
    let svc = FakeLogService::new();
    let st = store("query_contract_ordered_pending_refusal");
    let mut node = open(&svc, st);
    setup_manuscript_contract(&mut node);

    let ops: Vec<_> = (1u32..=55)
        .map(|i| {
            create(
                i,
                &format!("manuscripts/m-{i:03}.md"),
                format!("---\ntitle: Manuscript {i}\n---\nbody\n"),
            )
        })
        .collect();
    submit(&mut node, ops);
    node.pump();
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);

    // Submit an unrelated pending write (not pumped to log yet).
    submit(
        &mut node,
        vec![create(
            999,
            "notes/unrelated.md",
            "---\ntitle: Unrelated\n---\nbody\n".into(),
        )],
    );

    // Ordered contract query exceeding `limit` refuses with `contract_query_cursor_required`
    // because ordered keyset paging does not currently merge pending local edits.
    let err = node
        .r
        .query_contract(
            node.s,
            mdbn_replica::api::ContractQuery {
                contract: "dev.mdbase.writer.manuscript".into(),
                version: "1.0.0".into(),
                limit: 50,
                cursor: None,
                where_: None,
                order_by: Some(order("file.mtime", "desc")),
            },
        )
        .unwrap_err();
    assert_eq!(err.problem().code, "upgrade_required");
    assert_eq!(
        err.problem().reason.as_deref(),
        Some("contract_query_cursor_required")
    );

    // Unordered (path-ordered) fallback succeeds with a continuation cursor.
    let unordered = node
        .r
        .query_contract(
            node.s,
            mdbn_replica::api::ContractQuery {
                contract: "dev.mdbase.writer.manuscript".into(),
                version: "1.0.0".into(),
                limit: 50,
                cursor: None,
                where_: None,
                order_by: None,
            },
        )
        .unwrap();
    assert_eq!(unordered.page.records.len(), 50);
    assert!(unordered.page.cursor.is_some());

    // Once the pending edit confirms, ordered paging works again.
    node.pump();
    let ordered = node
        .r
        .query_contract(
            node.s,
            mdbn_replica::api::ContractQuery {
                contract: "dev.mdbase.writer.manuscript".into(),
                version: "1.0.0".into(),
                limit: 50,
                cursor: None,
                where_: None,
                order_by: Some(order("file.mtime", "desc")),
            },
        )
        .unwrap();
    assert_eq!(ordered.page.records.len(), 50);
    assert!(ordered.page.cursor.is_some());
}

#[test]
fn populated_v3_store_backfills_st_qmtime_and_interrupted_reopen_recovers() {
    use mdbn_replica::Store as _;
    let svc = FakeLogService::new();
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("v3_mtime_backfill_reopen");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("index.sqlite");

    let open_raw = |backfill_pages_left: Option<usize>| {
        let index = SqliteIndex::open(&db_path, IndexDurability::Durable).unwrap();
        let index = Rc::new(RefCell::new(ProfiledIndex {
            inner: index,
            explain: false,
            backfill_pages_left,
            hosted_transport: false,
            statements: None,
        }));
        (SqlStore::open(index.clone()).unwrap(), index)
    };

    // 1) Seed 40 manuscripts: 20 with known mtime and 20 with unknown mtime
    //    (exceeds BACKFILL_PAGE=32 so backfill spans multiple transactions).
    let v4_generation = {
        let (st, _) = open_raw(None);
        let mut node = open(&svc, st);
        setup_manuscript_contract(&mut node);
        let base_t = node.clock.get();
        for i in 1u32..=20 {
            node.clock.set(base_t + u64::from(i) * 1_000);
            submit(
                &mut node,
                vec![create(
                    i,
                    &format!("manuscripts/known-{i:02}.md"),
                    format!("---\ntitle: Known {i}\n---\nbody\n"),
                )],
            );
            node.pump();
        }
        let mut legacy = Vec::new();
        for i in 21u32..=40 {
            let doc = format!("---\ntitle: Legacy {i}\n---\nbody\n");
            let path = format!("manuscripts/legacy-{i:02}.md");
            let rec_id = id(i);
            legacy.push(mdbn_replica::store::RecordRow {
                id: rec_id,
                path_key: mdbn_core::paths::path_key(&path),
                path,
                revision: mdbn_wire::hash::sha256(doc.as_bytes()),
                doc,
                modified_seq: node.r.head().seq,
                mtime: None,
                bucket: mdbn_replica::store::bucket16(&rec_id),
                meta: mdbn_replica::store::RecordMeta::default(),
            });
        }
        node.r
            .store_mut()
            .commit(mdbn_replica::store::Tx {
                records_put: legacy,
                ..Default::default()
            })
            .unwrap();
        drop(node);
        let (st2, _) = open_raw(None);
        let node2 = open(&svc, st2);
        node2
            .r
            .store()
            .query_index_state()
            .unwrap()
            .unwrap()
            .generation
    };

    let downgrade_to_populated_v3 = || {
        let mut idx = SqliteIndex::open(&db_path, IndexDurability::Durable).unwrap();
        // Simulate a populated v3 store: ready under a v3 generation and no `st_qmtime` table.
        idx.run(&Batch {
            mode: BatchMode::Transaction,
            stmts: vec![
                Stmt::new("DROP TABLE IF EXISTS st_qmtime", vec![]),
                Stmt::new(
                    "UPDATE st_qstate SET generation=?, ready=1 WHERE slot=0",
                    vec![SqlValue::Blob(vec![0x33; 32])],
                ),
            ],
        })
        .unwrap();
    };

    // 2) Clean populated-v3 upgrade: opening backfills `st_qmtime` and serves both phases.
    downgrade_to_populated_v3();
    {
        let (st, _) = open_raw(None);
        let mut node = open(&svc, st);
        let state = node.r.store().query_index_state().unwrap().unwrap();
        assert!(state.ready);
        assert_eq!(state.generation, v4_generation);
        node.r
            .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
        let known = node
            .r
            .query_contract(
                node.s,
                mdbn_replica::api::ContractQuery {
                    contract: "dev.mdbase.writer.manuscript".into(),
                    version: "1.0.0".into(),
                    limit: 50,
                    cursor: None,
                    where_: Some("has(file.mtime)".into()),
                    order_by: Some(order("file.mtime", "desc")),
                },
            )
            .unwrap();
        assert_eq!(known.page.records.len(), 20);
        assert_eq!(known.page.records[0].path, "manuscripts/known-20.md");
        assert_eq!(known.page.records[19].path, "manuscripts/known-01.md");
        let unknown = node
            .r
            .query_contract(
                node.s,
                mdbn_replica::api::ContractQuery {
                    contract: "dev.mdbase.writer.manuscript".into(),
                    version: "1.0.0".into(),
                    limit: 50,
                    cursor: None,
                    where_: Some("!has(file.mtime)".into()),
                    order_by: Some(order("file.path", "asc")),
                },
            )
            .unwrap();
        assert_eq!(unknown.page.records.len(), 20);
        assert_eq!(unknown.page.records[0].path, "manuscripts/legacy-21.md");
        assert_eq!(unknown.page.records[19].path, "manuscripts/legacy-40.md");
    }

    // 3) Interrupted v3 -> v4 backfill: abort after 1 backfill page, leaving
    //    `st_qstate.ready = 0` and partial `st_qmtime` rows, then reopen and
    //    verify complete recovery.
    downgrade_to_populated_v3();
    {
        let (st, index) = open_raw(Some(1));
        let node = open(&svc, st);
        let state = node.r.store().query_index_state().unwrap().unwrap();
        assert!(
            !state.ready,
            "interrupted backfill must leave index unready"
        );
        let partial_rows = index
            .borrow_mut()
            .inner
            .run(&Batch {
                mode: BatchMode::Autocommit,
                stmts: vec![Stmt::new("SELECT count(*) FROM st_qmtime", vec![])],
            })
            .unwrap()[0]
            .values
            .clone();
        assert_eq!(
            partial_rows,
            vec![SqlValue::Integer(32)],
            "first page committed before interruption"
        );
    }
    {
        let (st, index) = open_raw(None);
        let mut node = open(&svc, st);
        let state = node.r.store().query_index_state().unwrap().unwrap();
        assert!(state.ready, "reopen must finish interrupted backfill");
        assert_eq!(state.generation, v4_generation);
        let total_rows = index
            .borrow_mut()
            .inner
            .run(&Batch {
                mode: BatchMode::Autocommit,
                stmts: vec![Stmt::new("SELECT count(*) FROM st_qmtime", vec![])],
            })
            .unwrap()[0]
            .values
            .clone();
        assert_eq!(total_rows, vec![SqlValue::Integer(40)]);
        node.r
            .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
        let known = node
            .r
            .query_contract(
                node.s,
                mdbn_replica::api::ContractQuery {
                    contract: "dev.mdbase.writer.manuscript".into(),
                    version: "1.0.0".into(),
                    limit: 50,
                    cursor: None,
                    where_: Some("has(file.mtime)".into()),
                    order_by: Some(order("file.mtime", "desc")),
                },
            )
            .unwrap();
        assert_eq!(known.page.records.len(), 20);
        let unknown = node
            .r
            .query_contract(
                node.s,
                mdbn_replica::api::ContractQuery {
                    contract: "dev.mdbase.writer.manuscript".into(),
                    version: "1.0.0".into(),
                    limit: 50,
                    cursor: None,
                    where_: Some("!has(file.mtime)".into()),
                    order_by: Some(order("file.path", "asc")),
                },
            )
            .unwrap();
        assert_eq!(unknown.page.records.len(), 20);
    }
}

#[test]
#[ignore = "manual: release timing, 10k manuscripts top-50 by file.mtime DESC vs loading all"]
fn query_contract_mtime_benchmark_10k_top50_vs_load_all() {
    let svc = FakeLogService::new();
    let (st, index) = store_and_index("query_contract_mtime_bench_10k");
    let mut node = open(&svc, st);
    setup_manuscript_contract(&mut node);

    let total = 10_000u32;
    let base_time = node.clock.get();
    // Seed 10,000 manuscripts in batches of 100, with deterministic varied mtimes
    // (out of path order so sorting is genuinely non-trivial).
    for start in (0..total).step_by(100) {
        // Permute timestamps across batches so newest records are scattered across paths.
        let batch_idx = start / 100;
        let permuted = (batch_idx * 37) % 100;
        node.clock
            .set(base_time + u64::from(permuted) * 60_000 + 1_000);
        let ops: Vec<_> = (start..(start + 100).min(total))
            .map(|i| {
                create(
                    i + 1,
                    &format!("manuscripts/m-{i:05}.md"),
                    format!(
                        "---\ntitle: Manuscript {i:05}\n---\nBody text for manuscript {i:05}.\n"
                    ),
                )
            })
            .collect();
        submit(&mut node, ops);
        node.pump();
    }
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);

    // Verify EXPLAIN QUERY PLAN uses st_qmtime_desc without a temp B-tree.
    index.borrow_mut().explain = true;
    let first_50 = node
        .r
        .query_contract(
            node.s,
            mdbn_replica::api::ContractQuery {
                contract: "dev.mdbase.writer.manuscript".into(),
                version: "1.0.0".into(),
                limit: 50,
                cursor: None,
                where_: None,
                order_by: Some(order("file.mtime", "desc")),
            },
        )
        .unwrap();
    index.borrow_mut().explain = false;
    assert_eq!(first_50.page.records.len(), 50);
    assert!(first_50.page.cursor.is_some());

    // Measure warm top-50 by file.mtime DESC (average over 20 runs) + next-page cursor latency.
    let runs = 20;
    let t_top50 = std::time::Instant::now();
    let mut page1_cursor = None;
    for _ in 0..runs {
        let res = node
            .r
            .query_contract(
                node.s,
                mdbn_replica::api::ContractQuery {
                    contract: "dev.mdbase.writer.manuscript".into(),
                    version: "1.0.0".into(),
                    limit: 50,
                    cursor: None,
                    where_: None,
                    order_by: Some(order("file.mtime", "desc")),
                },
            )
            .unwrap();
        assert_eq!(res.page.records.len(), 50);
        page1_cursor = res.page.cursor;
    }
    let top50_ms = t_top50.elapsed().as_secs_f64() * 1000.0 / runs as f64;

    let t_page2 = std::time::Instant::now();
    let page2 = node
        .r
        .query_contract(
            node.s,
            mdbn_replica::api::ContractQuery {
                contract: "dev.mdbase.writer.manuscript".into(),
                version: "1.0.0".into(),
                limit: 50,
                cursor: page1_cursor,
                where_: None,
                order_by: Some(order("file.mtime", "desc")),
            },
        )
        .unwrap();
    let page2_ms = t_page2.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(page2.page.records.len(), 50);
    assert!(first_50.page.records.last().unwrap().mtime >= page2.page.records[0].mtime);

    // Measure loading all 10,000 records (1000/page, path order, as an app would before sorting in JS).
    let t_all = std::time::Instant::now();
    let mut loaded = 0usize;
    let mut cursor = None;
    loop {
        let res = node
            .r
            .query_contract(
                node.s,
                mdbn_replica::api::ContractQuery {
                    contract: "dev.mdbase.writer.manuscript".into(),
                    version: "1.0.0".into(),
                    limit: 1000,
                    cursor,
                    where_: None,
                    order_by: None,
                },
            )
            .unwrap();
        loaded += res.page.records.len();
        cursor = res.page.cursor;
        if cursor.is_none() {
            break;
        }
    }
    let load_all_ms = t_all.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(loaded, total as usize);

    println!(
        "CONTRACT_MTIME_10K top50_avg_ms={top50_ms:.2} page2_ms={page2_ms:.2} load_all_10k_ms={load_all_ms:.2} speedup={:.1}x",
        load_all_ms / top50_ms
    );
}

#[test]
#[ignore = "manual: release timing, 10k two-phase benchmarks (all-unknown, half-known) and v3->v4 rebuild"]
fn query_contract_mtime_benchmark_10k_phases_and_v3_rebuild() {
    use mdbn_replica::Store as _;

    let seed_collection = |name: &str, known_count: u32, total: u32| {
        let svc = FakeLogService::new();
        let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("index.sqlite");
        let index = SqliteIndex::open(&db_path, IndexDurability::Durable).unwrap();
        let index = Rc::new(RefCell::new(ProfiledIndex {
            inner: index,
            explain: false,
            backfill_pages_left: None,
            hosted_transport: false,
            statements: None,
        }));
        let st = SqlStore::open(index.clone()).unwrap();
        let mut node = open(&svc, st);
        setup_manuscript_contract(&mut node);

        let base_time = node.clock.get() as i64;
        // Write all 10k records directly to the store (mixed known/unknown mtimes,
        // interleaved so half-known is genuinely scattered across paths) and backfill once.
        for start in (0..total).step_by(500) {
            let mut batch = Vec::new();
            for i in start..(start + 500).min(total) {
                let rec_id = id(i + 1);
                let path = format!("manuscripts/m-{i:05}.md");
                let doc = format!(
                    "---\ntitle: Manuscript {i:05}\n---\nBody text for manuscript {i:05}.\n"
                );
                let is_known = if known_count == 0 {
                    false
                } else if known_count == total {
                    true
                } else {
                    i % 2 == 0
                };
                // 50 buckets of 100 ties each when half-known, permuted out of path order.
                let mtime = is_known.then(|| {
                    let bucket = ((i / 2) / 100 * 37) % 50;
                    base_time + i64::from(bucket) * 60_000 + 1_000
                });
                batch.push(mdbn_replica::store::RecordRow {
                    id: rec_id,
                    path_key: mdbn_core::paths::path_key(&path),
                    path,
                    revision: mdbn_wire::hash::sha256(doc.as_bytes()),
                    doc,
                    modified_seq: node.r.head().seq,
                    mtime,
                    bucket: mdbn_replica::store::bucket16(&rec_id),
                    meta: mdbn_replica::store::RecordMeta::default(),
                });
            }
            node.r
                .store_mut()
                .commit(mdbn_replica::store::Tx {
                    records_put: batch,
                    ..Default::default()
                })
                .unwrap();
        }
        drop(node);
        drop(index);
        let index = Rc::new(RefCell::new(ProfiledIndex {
            inner: SqliteIndex::open(&db_path, IndexDurability::Durable).unwrap(),
            explain: false,
            backfill_pages_left: None,
            hosted_transport: false,
            statements: None,
        }));
        let st = SqlStore::open(index.clone()).unwrap();
        let mut node = open(&svc, st);
        assert!(node.r.store().query_index_state().unwrap().unwrap().ready);
        node.r
            .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
        (svc, db_path, node, index)
    };

    let run_phase = |node: &mut Node,
                     index: &Rc<RefCell<ProfiledIndex>>,
                     label: &str,
                     where_: Option<&str>,
                     order_field: &str,
                     order_dir: &str,
                     late_page_idx: usize| {
        let mut cursor = None;
        let mut page1_ms = 0.0;
        let mut late_ms = 0.0;
        let mut total_rows = 0usize;
        let mut pages = 0usize;
        loop {
            let is_first = pages == 0;
            let is_late = pages == late_page_idx;
            if is_first || is_late {
                index.borrow_mut().explain = true;
            }
            let t = std::time::Instant::now();
            let res = node
                .r
                .query_contract(
                    node.s,
                    mdbn_replica::api::ContractQuery {
                        contract: "dev.mdbase.writer.manuscript".into(),
                        version: "1.0.0".into(),
                        limit: 50,
                        cursor,
                        where_: where_.map(str::to_owned),
                        order_by: Some(order(order_field, order_dir)),
                    },
                )
                .unwrap();
            let elapsed = t.elapsed().as_secs_f64() * 1000.0;
            if is_first || is_late {
                index.borrow_mut().explain = false;
            }
            if is_first {
                page1_ms = elapsed;
            }
            if is_late {
                late_ms = elapsed;
            }
            total_rows += res.page.records.len();
            pages += 1;
            cursor = res.page.cursor;
            if cursor.is_none() || (pages > late_page_idx && late_page_idx > 0) {
                break;
            }
        }
        println!(
            "BENCH {label}: page1_ms={page1_ms:.2} late_page({late_page_idx})_ms={late_ms:.2} sampled_rows={total_rows}"
        );
    };

    // Scenario 1: 10,000 manuscripts, every mtime unknown.
    {
        let (_svc, _db, mut node, index) = seed_collection("bench_10k_all_unknown", 0, 10_000);
        run_phase(
            &mut node,
            &index,
            "all_unknown_phase_a_has_mtime_desc",
            Some("has(file.mtime)"),
            "file.mtime",
            "desc",
            0,
        );
        run_phase(
            &mut node,
            &index,
            "all_unknown_phase_b_no_mtime_path_asc",
            Some("!has(file.mtime)"),
            "file.path",
            "asc",
            180,
        );
        run_phase(
            &mut node,
            &index,
            "all_unknown_unfiltered_mtime_desc",
            None,
            "file.mtime",
            "desc",
            180,
        );
    }

    // Scenario 2: 10,000 manuscripts, half known (5,000) and half unknown (5,000).
    let (svc, db_path, mut node, index) = seed_collection("bench_10k_half_known", 5_000, 10_000);
    run_phase(
        &mut node,
        &index,
        "half_known_phase_a_has_mtime_desc",
        Some("has(file.mtime)"),
        "file.mtime",
        "desc",
        90,
    );
    run_phase(
        &mut node,
        &index,
        "half_known_phase_b_no_mtime_path_asc",
        Some("!has(file.mtime)"),
        "file.path",
        "asc",
        90,
    );

    // Scenario 3: Measure synchronous v3 -> v4 query projection rebuild on first open at 10k.
    drop(node);
    drop(index);
    {
        let mut idx = SqliteIndex::open(&db_path, IndexDurability::Durable).unwrap();
        idx.run(&Batch {
            mode: BatchMode::Transaction,
            stmts: vec![
                Stmt::new("DROP TABLE IF EXISTS st_qmtime", vec![]),
                Stmt::new(
                    "UPDATE st_qstate SET generation=?, ready=1 WHERE slot=0",
                    vec![SqlValue::Blob(vec![0x33; 32])],
                ),
            ],
        })
        .unwrap();
    }
    let reopen_idx = Rc::new(RefCell::new(ProfiledIndex {
        inner: SqliteIndex::open(&db_path, IndexDurability::Durable).unwrap(),
        explain: false,
        backfill_pages_left: None,
        hosted_transport: false,
        statements: Some(Vec::new()),
    }));
    let t_rebuild = std::time::Instant::now();
    let reopened_store = SqlStore::open(reopen_idx.clone()).unwrap();
    let reopened = open(&svc, reopened_store);
    let rebuild_ms = t_rebuild.elapsed().as_secs_f64() * 1000.0;
    let stmts = reopen_idx.borrow_mut().statements.take().unwrap();
    let rec_reads = stmts
        .iter()
        .filter(|(sql, _)| sql.contains("FROM st_rec"))
        .count();
    assert!(
        reopened
            .r
            .store()
            .query_index_state()
            .unwrap()
            .unwrap()
            .ready
    );
    println!("BENCH v3_to_v4_rebuild_10k: rebuild_ms={rebuild_ms:.2} st_rec_reads={rec_reads}");
}

// Each 100-note submission shares a capture time, so both directions also
// exercise ascending path ties. Refuse any index backfill on reopen.
fn large_notes(svc: &FakeLogService, name: &str) -> Node {
    let mut node = open(svc, store(name));
    let clock = node.clock.clone();
    seed_notes(&mut node, 1500, |i| {
        clock.set(clock.get() + 1000);
        let cohort = if i % 2 == 0 { "even" } else { "odd" };
        let mut doc = format!("---\ntitle: Note {i}\ncohort: {cohort}\nordinal: {i}\n---\n");
        doc.push_str(&"x".repeat(1528 - doc.len()));
        (format!("notes/{i:04}.md"), doc)
    });
    let index = node.r.store().index();
    index.borrow_mut().hosted_transport = true;
    index.borrow_mut().backfill_pages_left = Some(0);
    node
}

#[test]
fn large_notes_unmaterialized_filter() {
    check_large_notes("notes_filter", true, false);
}

#[test]
fn large_notes_selection() {
    check_large_notes("notes_select", false, true);
}

#[test]
fn large_notes_filtered_selection() {
    check_large_notes("notes_filtered_select", true, true);
}

fn check_large_notes(name: &str, filter: bool, select: bool) {
    let svc = FakeLogService::new();
    let mut node = large_notes(&svc, name);
    for reopened in [false, true] {
        if reopened {
            node = open(&svc, node.r.into_store());
            node.pump();
        }
        node.r
            .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
        for (dir, base) in [("asc", 0), ("desc", 1400)] {
            let mut query = vec![
                ("order_by", order("file.mtime", dir)),
                ("limit", Value::Int(3)),
            ];
            let (plain, _) = counted(&mut node, q(&query));
            assert_eq!(plain.records[0].id, id(base + 1));
            assert!(plain.columns.is_none());
            if filter {
                query.push(("where", Value::Text("cohort == 'even'".into())));
            }
            if select {
                query.push((
                    "select",
                    Value::List(vec![
                        Value::Text("title".into()),
                        Value::Text("file.mtime".into()),
                    ]),
                ));
            }
            let request = q(&query);
            let (first, log) = counted(&mut node, request.clone());
            assert_eq!(ran(&log, SCAN).0, 0);
            let hydrated = ran(&log, BY_ID).1;
            if filter {
                assert!((6..=32).contains(&hydrated));
            } else {
                assert_eq!(hydrated, 3);
            }
            let (second, _) = counted(
                &mut node,
                with_cursor(&request, first.cursor.as_ref().unwrap()),
            );
            for (page, offset) in [(&first, 0), (&second, 3)] {
                assert_eq!(page.has_more, Some(true));
                assert_eq!(page.records.len(), 3);
                for (i, row) in page.records.iter().enumerate() {
                    let n = base + (offset + i as u32 + 1) * if filter { 2 } else { 1 };
                    assert_eq!(row.id, id(n));
                    if select {
                        assert_eq!(page.columns.as_ref().unwrap(), &["title", "mtime"]);
                        assert!(page.diagnostics.as_ref().unwrap().is_empty());
                        let values = &row.values.as_ref().unwrap().0;
                        assert!(
                            values.contains(&("title".into(), Value::Text(format!("Note {n}"))))
                        );
                        let timestamp =
                            mdbn_core::cel::time::Timestamp::from_millis(row.mtime.unwrap())
                                .unwrap();
                        assert!(
                            values.contains(&("mtime".into(), Value::Text(timestamp.to_rfc3339())))
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn large_notes_sparse_selection_advances_through_empty_pages() {
    let svc = FakeLogService::new();
    let mut node = large_notes(&svc, "notes_sparse");
    node.r
        .set_query_execution_profile(mdbn_replica::QueryExecutionProfile::MemoryConstrained);
    let pages = all_pages(
        &mut node,
        &[
            ("where", Value::Text("ordinal == 1499".into())),
            ("order_by", order("file.mtime", "asc")),
            ("select", Value::List(vec![Value::Text("title".into())])),
            ("limit", Value::Int(3)),
        ],
    );
    assert!(pages[0].records.is_empty());
    assert_eq!(paths(&pages), ["notes/1499.md"]);
    assert!(
        pages
            .iter()
            .all(|page| page.columns.as_ref().unwrap() == &["title"])
    );
    let row = &pages.last().unwrap().records[0];
    assert_eq!(
        row.values.as_ref().unwrap().0,
        [("title".into(), Value::Text("Note 1499".into()))]
    );
}

#[test]
fn selected_pages_keep_defaults_and_decline_diagnostic_predicates() {
    let svc = FakeLogService::new();
    let mut node = open(&svc, store("query_selection_defaults"));
    submit(
        &mut node,
        vec![Op::ResourcePut(ResourcePut {
            path: "_types/task.md".into(),
            doc: Text::Inline(TASK.replace(
                "\n---\n",
                "\ncollection:\n  read_defaults: {status: open}\n---\n",
            )),
            base_revision: None,
            must_not_exist: None,
        })],
    );
    node.pump();
    submit(
        &mut node,
        vec![
            create(1, "tasks/a.md", "---\npriority: 1\n---\n".into()),
            create(2, "tasks/b.md", "---\npriority: 2\n---\n".into()),
            create(3, "tasks/c.md", "---\npriority: low\n---\n".into()),
        ],
    );
    node.pump();
    let select = ("select", Value::List(vec![Value::Text("status".into())]));
    let limit = ("limit", Value::Int(1));
    let pages = all_pages(
        &mut node,
        &[select.clone(), limit.clone(), ("offset", Value::Int(1))],
    );
    assert_eq!(paths(&pages), ["tasks/b.md", "tasks/c.md"]);
    for page in pages {
        let row = &page.records[0];
        assert_eq!(
            row.values.as_ref().unwrap().0,
            [("status".into(), Value::Text("open".into()))]
        );
        assert!(row.effective.is_none());
        assert!(!row.frontmatter.0.iter().any(|(k, _)| k == "status"));
    }
    // A diagnostic beyond the first page must survive the limit.
    let result = node
        .r
        .query(
            node.s,
            q(&[select, limit, ("where", Value::Text("priority > 0".into()))]),
            none(),
        )
        .unwrap();
    assert_eq!(result.records.len(), 1);
    assert!(result.cursor.is_none());
    assert_eq!(
        result.diagnostics.unwrap()[0].code,
        "expression_evaluation_error"
    );
}
