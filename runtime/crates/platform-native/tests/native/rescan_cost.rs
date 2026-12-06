//! What a no-change rescan and a warm open cost per file, as counts.
//!
//! Timing a scan depends on the machine; these are the SQL statements,
//! directory opens, `fstatat` calls and document reads of the shipped
//! composition (replica over `FileStore`, `SqlStore` on real SQLite and the
//! real file system), taken at two collection sizes with the same folders. The
//! difference between the sizes is the cost of one more file, free of whatever
//! an open or a pass costs once.
//!
//! Per file added, notes two folders down:
//!
//! | | SQL statements | directory opens | `fstatat` | files read |
//! |---|---|---|---|---|
//! | rescan, a `stat` per file | 1 (admission fence) | 3 | 1 | 0 |
//! | rescan, metadata from the listing | 0 | 0 | 1 | 0 |
//! | warm open, a `stat` per file | 3 (fence, two record reads) | 3 | 1 | 0 |
//! | warm open, metadata from the listing | 1 per 1024 records | 0 | 1 | 0 |
use super::*;
use mdbn_store_file::index::{BorrowedBlob, IndexError, IndexInfo, StmtResult};
use mdbn_store_file::{
    SqlStore,
    testing::{replica as r, wire as w},
};
use r::mirror_admission::META;
use r::{DeviceSecrets, Host, Replica, ReplicaConfig, UtcOnly};
use std::collections::BTreeMap;
use w::common::B16;

const COL: B16 = B16([7; 16]);
const DEV: B16 = B16([101; 16]);
/// Every note is two folders down: resolving one path opens the root and both.
const FOLDERS: [&str; 4] = ["a/x", "a/y", "b/x", "b/y"];

/// SQL statements by text; the admission fence's read is keyed apart from
/// other metadata reads.
type Statements = Rc<RefCell<BTreeMap<String, u64>>>;

struct Counted {
    inner: SqliteIndex,
    statements: Statements,
}
impl IndexStorage for Counted {
    fn info(&self) -> IndexInfo {
        self.inner.info()
    }
    fn run(&mut self, batch: &Batch) -> Result<Vec<StmtResult>, IndexError> {
        let mut statements = self.statements.borrow_mut();
        for s in &batch.stmts {
            let fence = s.sql == "SELECT v FROM st_meta WHERE k = ?"
                && s.params.first() == Some(&SqlValue::Text(META.into()));
            let key = if fence { FENCE } else { s.sql.as_str() };
            *statements.entry(key.to_string()).or_default() += 1;
        }
        drop(statements);
        let result = self.inner.run(batch)?;
        R7_ROWS.with(|rows| {
            rows.set(rows.get() + result.iter().map(StmtResult::row_count).sum::<u64>())
        });
        Ok(result)
    }
    fn run_with_borrowed_blob(
        &mut self,
        batch: &Batch,
        blob: BorrowedBlob<'_>,
    ) -> Result<Vec<StmtResult>, IndexError> {
        self.inner.run_with_borrowed_blob(batch, blob)
    }
    fn reset(&mut self) -> Result<(), IndexError> {
        self.inner.reset()
    }
    fn defer_sync(&mut self, on: bool) -> Result<bool, IndexError> {
        self.inner.defer_sync(on)
    }
}
thread_local! { static R7_ROWS: Cell<u64> = const { Cell::new(0) }; }
fn seventh_counts(label: &str, notes: u64, probe: &Probe) {
    let sql = probe.statements.borrow();
    let reads: u64 = sql
        .iter()
        .filter(|(s, _)| s.starts_with("SELECT") || s.starts_with("WITH") || s.as_str() == FENCE)
        .map(|(_, n)| n)
        .sum();
    let rows = R7_ROWS.with(|c| c.replace(0));
    eprintln!(
        "MEASURE {label} notes={notes} statements={} reads={reads} returned_rows={rows}",
        sql.values().sum::<u64>()
    );
    let mut groups: Vec<_> = sql.iter().collect();
    groups.sort_by_key(|(_, n)| std::cmp::Reverse(**n));
    eprintln!("TOP {label} {:?}", &groups[..groups.len().min(12)]);
}
const FENCE: &str = "admission fence read";

type DiskStore = FileStore<NativePlatform, SqlStore<Counted>, SqlDiskDb<Counted>>;

/// One measured step.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Cost {
    /// Every SQL statement.
    statements: u64,
    /// Of those, reads of the admission fence.
    fence_reads: u64,
    /// Of those, reads of one record by ID.
    record_point_reads: u64,
    dir_opens: u64,
    stats: u64,
    file_opens: u64,
    /// Documents read and hashed by the file store.
    files_read: u64,
}

struct Probe {
    statements: Statements,
    clock: WallClock,
    dir: PathBuf,
}
impl Probe {
    fn open(&self) -> Replica<DiskStore> {
        let idx = Rc::new(RefCell::new(Counted {
            inner: SqliteIndex::open(self.dir.join("state.db"), IndexDurability::Durable).unwrap(),
            statements: self.statements.clone(),
        }));
        let inner = SqlStore::open(idx.clone()).unwrap();
        let store = FileStore::open(
            Rc::new(platform(&self.dir.join("vault"))),
            inner,
            SqlDiskDb::open(idx).unwrap(),
            Box::new(self.clock.clone()),
            mdbn_store_file::Config::default(),
        )
        .unwrap();
        Replica::open(
            ReplicaConfig {
                collection: COL,
                device_id: DEV,
                replica_id: B16([2; 16]),
                mode: w::client::SyncMode::LocalOnly,
                log_endpoint: r::log::EndpointId(0),
                verify: false,
                runtime_version: "rescan-cost-test".into(),
                trusted_roots: Vec::new(),
                trusted_signers: vec![DEV],
                e2e: false,
                user_enabled_cloud_copy: false,
                chosen_state: None,
                expected_genesis: None,
                key_grants_only: false,
                policy_pins: None,
            },
            store,
            Box::new(r::plan::CorePlanner),
            Box::new(r::seal::KeyringSealer::new(
                COL,
                DEV,
                &[0x31; 32],
                &[0x32; 32],
            )),
            Host {
                clock: Box::new(self.clock.clone()),
                entropy: Box::new(r::crypto::TestEntropy::new(2)),
                zones: Box::new(UtcOnly),
            },
            DeviceSecrets {
                sign_sk: [0x31; 32],
                kem_sk: [0x32; 32],
            },
        )
        .unwrap()
    }

    /// The counters now: SQL since the last [`Probe::reset`], the platform's
    /// and the store's since `rep` was opened.
    fn cost(&self, rep: &Replica<DiskStore>) -> Cost {
        let statements = self.statements.borrow();
        let sys = rep.store().platform().syscalls();
        Cost {
            statements: statements.values().sum(),
            fence_reads: statements.get(FENCE).copied().unwrap_or(0),
            record_point_reads: statements
                .iter()
                .filter(|(sql, _)| sql.as_str() == "SELECT row FROM st_rec WHERE id = ?")
                .map(|(_, n)| n)
                .sum(),
            dir_opens: sys.dir_opens,
            stats: sys.stats,
            file_opens: sys.file_opens,
            files_read: rep.store().stats.files_read,
        }
    }

    fn reset(&self) {
        self.statements.borrow_mut().clear();
    }
}

impl std::ops::Sub for Cost {
    type Output = Cost;
    fn sub(self, o: Cost) -> Cost {
        Cost {
            statements: self.statements - o.statements,
            fence_reads: self.fence_reads - o.fence_reads,
            record_point_reads: self.record_point_reads - o.record_point_reads,
            dir_opens: self.dir_opens - o.dir_opens,
            stats: self.stats - o.stats,
            file_opens: self.file_opens - o.file_opens,
            files_read: self.files_read - o.files_read,
        }
    }
}

/// Ingest a folder of `per_folder` notes in each of [`FOLDERS`], then measure
/// one no-change rescan and one warm open (store open, replica open, first
/// scan) of it.
fn measure(tag: &str, per_folder: usize) -> (Cost, Cost) {
    let dir = scratch(tag);
    let vault = dir.join("vault");
    for folder in FOLDERS {
        fs::create_dir_all(vault.join(folder)).unwrap();
        for i in 0..per_folder {
            fs::write(
                vault.join(folder).join(format!("note-{i:04}.md")),
                format!("---\ntitle: {folder} {i}\n---\nBody of {folder} {i}.\n"),
            )
            .unwrap();
        }
    }
    let files = (FOLDERS.len() * per_folder) as u64;
    let probe = Probe {
        statements: Statements::default(),
        clock: WallClock::default(),
        dir,
    };
    probe.clock.0.set(1_700_000_000_000);
    R7_ROWS.with(|c| c.set(0));
    let mut rep = probe.open();
    for _ in 0..512 {
        if rep.store().record_count().unwrap() == files {
            break;
        }
        rep.store_mut().request_rescan();
        rep.observe(None).unwrap();
        rep.tick();
        probe.clock.0.set(probe.clock.0.get() + 5_000);
    }
    assert_eq!(rep.store().record_count().unwrap(), files);
    if tag.starts_with("seventh") {
        seventh_counts("ingest", files, &probe);
    }
    // Let every timer of the first ingest run down: the measured pass must be
    // a rescan of a folder nothing is happening in.
    for _ in 0..4 {
        probe.clock.0.set(probe.clock.0.get() + 5_000);
        rep.store_mut().request_rescan();
        rep.observe(None).unwrap();
        rep.tick();
    }

    probe.reset();
    R7_ROWS.with(|c| c.set(0));
    let before = probe.cost(&rep);
    rep.store_mut().request_rescan();
    rep.observe(None).unwrap();
    let rescan = probe.cost(&rep) - before;
    if tag.starts_with("seventh") {
        seventh_counts("rescan", files, &probe);
    }
    assert_eq!(rep.store().record_count().unwrap(), files);

    drop(rep);
    probe.reset();
    let mut rep = probe.open();
    rep.observe(None).unwrap();
    let warm = probe.cost(&rep);
    if tag.starts_with("seventh") {
        seventh_counts("warm_open", files, &probe);
    }
    assert_eq!(rep.store().record_count().unwrap(), files);
    for folder in FOLDERS {
        assert_eq!(
            fs::read_to_string(vault.join(folder).join("note-0000.md")).unwrap(),
            format!("---\ntitle: {folder} 0\n---\nBody of {folder} 0.\n"),
            "a warm open leaves an unchanged file alone"
        );
    }
    drop(rep);
    fs::remove_dir_all(&probe.dir).unwrap();
    (rescan, warm)
}

#[cfg(unix)]
#[test]
fn a_no_change_rescan_and_a_warm_open_cost_one_stat_per_file() {
    const SMALL: usize = 40;
    const LARGE: usize = 340;
    let added = (FOLDERS.len() * (LARGE - SMALL)) as u64;
    let (rescan_small, warm_small) = measure("rescan-cost-small", SMALL);
    let (rescan_large, warm_large) = measure("rescan-cost-large", LARGE);
    // Shown with `--nocapture`.
    eprintln!(
        "rescan: {SMALL} per folder {rescan_small:?}\n        {LARGE} per folder {rescan_large:?}"
    );
    eprintln!(
        "warm open: {SMALL} per folder {warm_small:?}\n           {LARGE} per folder {warm_large:?}"
    );

    // One more unchanged file costs a rescan one `fstatat` through the handle
    // its folder is listed with: no statement, no path resolution, no read.
    assert_eq!(
        rescan_large - rescan_small,
        Cost {
            stats: added,
            ..Cost::default()
        },
        "rescan of {SMALL} per folder {rescan_small:?}, of {LARGE} {rescan_large:?}"
    );
    // The admission fence is still read before every platform operation of a
    // pass: there is one per folder listed, not one per file.
    assert!(rescan_small.fence_reads >= FOLDERS.len() as u64);

    // A warm open reads the records in pages to compare them with what the
    // folder was last known to hold, then scans as above.
    let warm = warm_large - warm_small;
    assert_eq!(
        Cost {
            statements: 0,
            ..warm
        },
        Cost {
            stats: added,
            ..Cost::default()
        },
        "warm open of {SMALL} per folder {warm_small:?}, of {LARGE} {warm_large:?}"
    );
    assert!(
        warm.statements <= added / 256,
        "{} statements for {added} more records",
        warm.statements
    );
}

#[test]
#[ignore = "matched counts on two revisions"]
fn seventh_count_collection_sizes() {
    for size in [1000, 10000] {
        let (scan, open) = measure(&format!("seventh-cost-{size}"), size / 4);
        eprintln!("PHYSICAL notes={size} rescan={scan:?} warm_open={open:?}");
    }
}

#[test]
#[ignore = "real log and snapshot at two collection sizes"]
fn seventh_log_and_snapshot_counts() {
    use super::apply_window as fixture;
    use r::api::ClientApi;
    for count in [1000u16, 10000] {
        let root = scratch(&format!("seventh-log-{count}"));
        let service = r::fake::FakeLogService::new();
        r::testkit::TestControlPlane::signed(fixture::COL).genesis_with_keys(
            &service,
            w::policy::CState::E2e,
            fixture::DEV,
            &fixture::SIGN,
            &fixture::KEM,
        );
        let sql = SqlStore::open(Rc::new(RefCell::new(
            SqliteIndex::open(root.join("writer.db"), IndexDurability::Durable).unwrap(),
        )))
        .unwrap();
        let mut writer = fixture::open(sql, 1);
        let mut link = service.client(fixture::DEV);
        fixture::settle(&mut writer, &mut link);
        let session = fixture::host_session(&mut writer);
        for first in (0..count).step_by(20) {
            let mut submit = fixture::note(first);
            for n in first + 1..first + 20 {
                submit.ops.extend(fixture::note(n).ops);
            }
            writer.submit(session, submit).unwrap();
            fixture::settle(&mut writer, &mut link);
        }
        assert_eq!(writer.store().record_count().unwrap(), u64::from(count));
        for mode in ["log", "snapshot"] {
            if mode == "snapshot" {
                writer.build_snapshot_now().unwrap();
                fixture::settle(&mut writer, &mut link);
                service.compact(&fixture::COL, writer.head().seq);
            }
            let dir = root.join(mode);
            fs::create_dir_all(dir.join("vault")).unwrap();
            let probe = Probe {
                statements: Statements::default(),
                clock: WallClock::default(),
                dir,
            };
            let idx = Rc::new(RefCell::new(Counted {
                inner: SqliteIndex::open(probe.dir.join("index.db"), IndexDurability::Durable)
                    .unwrap(),
                statements: probe.statements.clone(),
            }));
            let store = FileStore::open(
                Rc::new(platform(&probe.dir.join("vault"))),
                SqlStore::open(idx.clone()).unwrap(),
                SqlDiskDb::open(idx).unwrap(),
                Box::new(mdbn_core::host::FixedClock(1_700_000_000_000)),
                Config::default(),
            )
            .unwrap();
            let mut reader = fixture::open(store, 2);
            let mut client = service.client(fixture::DEV);
            probe.reset();
            R7_ROWS.with(|r| r.set(0));
            fixture::settle(&mut reader, &mut client);
            seventh_counts(mode, count.into(), &probe);
            assert_eq!(reader.head().seq, writer.head().seq);
            assert_eq!(
                reader.stats.snapshots_installed,
                u64::from(mode == "snapshot")
            );
            assert_eq!(reader.store().record_count().unwrap(), u64::from(count));
            for n in 0..count {
                assert_eq!(
                    fs::read_to_string(probe.dir.join(format!("vault/note-{n}.md"))).unwrap(),
                    format!("note {n}\n")
                );
            }
            if mode == "snapshot" {
                let session = fixture::host_session(&mut reader);
                let mut previous = 0;
                for hcount in [0, 16, 128] {
                    let mut tx = Tx::default();
                    for n in previous..hcount {
                        let p = format!("note-{n}.md");
                        let id = reader.store().record_at(&p).unwrap().unwrap();
                        let mine = w::snapshot::TextOrBlob::Text(format!("draft {n}"));
                        fs::write(probe.dir.join("vault").join(&p), format!("draft {n}")).unwrap();
                        tx.holds_put.push(w::client::Hold {
                            id,
                            path: p,
                            reason: w::client::HoldReason::Conflict,
                            since: 1_700_000_000_000,
                            base: Some(w::snapshot::TextOrBlob::Text("base".into())),
                            mine,
                            theirs: Some(w::snapshot::TextOrBlob::Text(format!("note {n}\n"))),
                            saves: 1,
                        });
                    }
                    reader.store_mut().commit(tx).unwrap();
                    previous = hcount;
                    probe.reset();
                    R7_ROWS.with(|r| r.set(0));
                    let n = 50_000 + hcount;
                    reader.submit(session, fixture::note(n)).unwrap();
                    fixture::settle(&mut reader, &mut client);
                    seventh_counts(
                        &format!("unrelated_write_{hcount}_holds"),
                        count.into(),
                        &probe,
                    );
                    assert_eq!(
                        fs::read_to_string(probe.dir.join(format!("vault/note-{n}.md"))).unwrap(),
                        format!("note {n}\n")
                    );
                }
            }
        }
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
#[ignore = "conflict inventory rows returned for a single unrelated file creation"]
fn seventh_conflicts_per_file() {
    use super::apply_window as fixture;
    use r::api::ClientApi;
    for size in [16u16, 128] {
        let dir = scratch(&format!("seventh-cross-{size}"));
        fs::create_dir_all(dir.join("vault")).unwrap();
        let probe = Probe {
            statements: Statements::default(),
            clock: WallClock::default(),
            dir,
        };
        probe.clock.0.set(1_700_000_000_000);
        let mut replica = probe.open();
        let session = fixture::host_session(&mut replica);
        let mut tx = Tx::default();
        for n in 0..size {
            replica.submit(session, fixture::note(n)).unwrap();
            let path = format!("note-{n}.md");
            let id = replica.store().record_at(&path).unwrap().unwrap();
            let side = |s: &str| {
                w::attachment_runtime_v1::ConflictValue::Legacy(w::entry::ConflictValue::Text(
                    w::common::Text::Inline(s.into()),
                ))
            };
            tx.conflicts_put.push(r::store::ConflictRow {
                mutation: B16((70_000u128 + u128::from(n)).to_be_bytes()),
                seq: 1 + u64::from(n),
                conflict: w::attachment_runtime_v1::Conflict {
                    id,
                    kind: w::entry::ConflictKind::Body,
                    field: None,
                    base: Some(side("base")),
                    kept: side("peer"),
                    lost: side("draft"),
                },
            });
            fs::write(probe.dir.join("vault").join(&path), "draft").unwrap();
            tx.holds_put.push(w::client::Hold {
                id,
                path,
                reason: w::client::HoldReason::Conflict,
                since: 1_700_000_000_000,
                base: Some(w::snapshot::TextOrBlob::Text("base".into())),
                mine: w::snapshot::TextOrBlob::Text("draft".into()),
                theirs: Some(w::snapshot::TextOrBlob::Text(format!("note {n}\n"))),
                saves: 1,
            });
        }
        replica.store_mut().commit(tx).unwrap();
        probe.reset();
        R7_ROWS.with(|r| r.set(0));
        replica.submit(session, fixture::note(50000)).unwrap();
        seventh_counts(
            "create_with_equal_hold_and_conflict_counts",
            size.into(),
            &probe,
        );
        assert!(probe.dir.join("vault/note-50000.md").is_file());
        drop(replica);
        fs::remove_dir_all(probe.dir).unwrap();
    }
}

#[test]
#[ignore = "store calls for an unrelated write and reopen with pending changes"]
fn seventh_pending_and_editor_rows() {
    use super::apply_window as fixture;
    use r::api::{ClientApi, FenceEditor, SessionAuth};
    use w::common::Text;
    use w::intent::{DocVersion, Document, Op};
    for size in [16u16, 128] {
        for claimed in [false, true] {
            let dir = scratch(&format!("seventh-queue-{size}-{claimed}"));
            fs::create_dir_all(dir.join("vault")).unwrap();
            let probe = Probe {
                statements: Statements::default(),
                clock: WallClock::default(),
                dir,
            };
            let open = || {
                let idx = Rc::new(RefCell::new(Counted {
                    inner: SqliteIndex::open(probe.dir.join("queue.db"), IndexDurability::Durable)
                        .unwrap(),
                    statements: probe.statements.clone(),
                }));
                let store = FileStore::open(
                    Rc::new(platform(&probe.dir.join("vault"))),
                    SqlStore::open(idx.clone()).unwrap(),
                    SqlDiskDb::open(idx).unwrap(),
                    Box::new(mdbn_core::host::FixedClock(1_700_000_000_000)),
                    Config::default(),
                )
                .unwrap();
                fixture::open(store, 1)
            };
            let service = r::fake::FakeLogService::new();
            r::testkit::TestControlPlane::signed(fixture::COL).genesis_with_keys(
                &service,
                w::policy::CState::E2e,
                fixture::DEV,
                &fixture::SIGN,
                &fixture::KEM,
            );
            let mut n = open();
            let mut link = service.client(fixture::DEV);
            fixture::settle(&mut n, &mut link);
            let (session, _) = n
                .hello(
                    SessionAuth::Host,
                    w::client::HelloParams {
                        versions: vec![w::common::Version { major: 1, minor: 0 }],
                        client_name: "seventh".into(),
                        client_version: "1".into(),
                        features: Some(vec!["fence".into()]),
                        timezone: None,
                    },
                )
                .unwrap();
            for first in (0..size).step_by(16) {
                let mut s = fixture::note(first);
                for i in first + 1..first + 16 {
                    s.ops.extend(fixture::note(i).ops);
                }
                n.submit(session, s).unwrap();
                fixture::settle(&mut n, &mut link);
            }
            if claimed {
                let claims = (0..size)
                    .map(|i| FenceEditor {
                        path: format!("note-{i}.md"),
                        dirty: false,
                        buffer: revision(format!("note {i}\n").as_bytes()),
                    })
                    .collect();
                n.fence_report(session, claims).unwrap();
            }
            // The log receives nothing more before restart.
            for i in 0..size {
                let mut s = fixture::note(40_000 + i);
                let path = format!("note-{i}.md");
                let id = n.store().record_at(&path).unwrap().unwrap();
                let v = |s: String| DocVersion {
                    path: path.clone(),
                    doc: Text::Inline(s),
                };
                s.ops = vec![Op::Document(Document {
                    id,
                    base: Some(v(format!("note {i}\n"))),
                    new: Some(v(format!("edited {i}\n"))),
                    if_revision: None,
                })];
                n.submit(session, s).unwrap();
            }
            assert_eq!(n.store().pending_count().unwrap(), u64::from(size));
            let editors = n.store().editor_writes().unwrap().len();
            probe.reset();
            R7_ROWS.with(|r| r.set(0));
            n.submit(session, fixture::note(50_000)).unwrap();
            seventh_counts(
                &format!("unrelated_with_{size}_pending_{editors}_editor_rows"),
                size.into(),
                &probe,
            );
            drop(n);
            probe.reset();
            R7_ROWS.with(|r| r.set(0));
            let again = open();
            seventh_counts(
                &format!("reopen_with_{}_pending_{editors}_editor_rows", size + 1),
                size.into(),
                &probe,
            );
            assert_eq!(again.store().pending_count().unwrap(), u64::from(size) + 1);
            drop(again);
            fs::remove_dir_all(probe.dir).unwrap();
        }
    }
}
