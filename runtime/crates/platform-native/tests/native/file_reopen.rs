//! Restart cleanup must respect persisted File identity, not current extensions.
//! Uses real FileStore/SQLite. Seeded confirmed rows model an existing file plus
//! a later catalog update; this is not native public capture activation evidence.
use super::*;
use mdbn_store_file::{
    FileStore, SqlStore,
    testing::{replica as r, wire as w},
};
use r::{
    DeviceSecrets, Host, Replica, ReplicaConfig, UtcOnly,
    log::{EndpointId, pump},
    store::{Content, Expect, FileLocal, FileRow, Publish, bucket16},
};
use w::{
    attachment::FileContent,
    common::{B16, B32},
    intent::{BlobRef, MediaClass},
    unindexed_markdown::FileKindV1,
};
const COL: B16 = B16([7; 16]);
const DEV: B16 = B16([101; 16]);
type DiskStore = FileStore<NativePlatform, SqlStore<SqliteIndex>, SqlDiskDb<SqliteIndex>>;
fn open_store(dir: &std::path::Path) -> DiskStore {
    let idx = Rc::new(RefCell::new(
        SqliteIndex::open(dir.join("state.db"), IndexDurability::Durable).unwrap(),
    ));
    let inner = SqlStore::open(idx.clone()).unwrap();
    FileStore::open(
        Rc::new(platform(&dir.join("vault"))),
        inner,
        SqlDiskDb::open(idx).unwrap(),
        Box::new(mdbn_core::host::FixedClock(1700000000000)),
        mdbn_store_file::Config::default(),
    )
    .unwrap()
}
fn open_replica(store: DiskStore) -> Replica<DiskStore> {
    Replica::open(
        ReplicaConfig {
            collection: COL,
            device_id: DEV,
            replica_id: B16([2; 16]),
            mode: w::client::SyncMode::Synced,
            log_endpoint: EndpointId(1),
            verify: true,
            runtime_version: "file-reopen-test".into(),
            trusted_roots: vec![r::testkit::signed_root()],
            trusted_signers: vec![],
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
            clock: Box::new(mdbn_core::host::FixedClock(1700000000000)),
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
#[test]
fn live_files_survive_catalog_reclassification_and_cold_reopen_without_deleting_user_files() {
    let dir = scratch("live-file-reopen");
    let vault = dir.join("vault");
    fs::create_dir_all(&vault).unwrap();
    let svc = r::fake::FakeLogService::new();
    r::testkit::TestControlPlane::signed(COL).genesis_with_keys(
        &svc,
        w::policy::CState::E2e,
        DEV,
        &[0x31; 32],
        &[0x32; 32],
    );
    let mut a = open_replica(open_store(&dir));
    let mut log = svc.client(DEV);
    pump(&mut a, &mut log, 200);
    a.tick();
    pump(&mut a, &mut log, 200);
    let mut store = a.into_store();
    let cases = [
        (
            FileKindV1::Ordinary,
            "saved.note",
            "ordinary exact bytes".to_string(),
        ),
        (
            FileKindV1::UnindexedOversizedMarkdown,
            "huge.md",
            "native exact bytes\r\n🪴\0".repeat(60_000),
        ),
    ];
    for (i, (kind, path, bytes)) in cases.iter().enumerate() {
        let id = B16([i as u8 + 60; 16]);
        let hash = revision(bytes.as_bytes());
        let row = FileRow {
            mtime: None,
            kind: *kind,
            id,
            path: (*path).into(),
            path_key: (*path).into(),
            content: FileContent::Blob(BlobRef {
                plain_hash: hash,
                size: bytes.len() as u64,
                blob_id: B32([71; 32]),
                id_epoch: 1,
                part_size: 1 << 20,
            }),
            media: MediaClass::Other,
            modified_seq: 1,
            bucket: bucket16(&id),
            local: FileLocal::Materialized,
        };
        store
            .commit(Tx {
                files_put: vec![row],
                publish: vec![Publish::Write {
                    id: Some(id),
                    path: (*path).into(),
                    expect: Expect::Absent,
                    content: Content::Text(bytes.clone()),
                }],
                ..Tx::default()
            })
            .unwrap();
    }
    // A legitimate catalog update changes classification but does not promote
    // or delete the live Ordinary file (promotion is an independent operation).
    store
        .commit(Tx {
            resources_put: vec![(
                "mdbase.yaml".into(),
                "spec_version: '0.3.0'\nsettings:\n  record_extensions: [md, note]\n".into(),
            )],
            ..Tx::default()
        })
        .unwrap();
    // Unknown paths have no managed revision. A former managed stray whose
    // bytes were edited must fail the existing conditional-delete comparison.
    fs::write(vault.join("unowned.md"), b"unowned exact bytes").unwrap();
    store
        .commit(Tx {
            publish: vec![
                Publish::Write {
                    id: None,
                    path: "edited-stray.md".into(),
                    expect: Expect::Absent,
                    content: Content::Text("previously managed".into()),
                },
                Publish::Write {
                    id: None,
                    path: "owned-stray.md".into(),
                    expect: Expect::Absent,
                    content: Content::Text("stale managed revision".into()),
                },
            ],
            ..Tx::default()
        })
        .unwrap();
    fs::write(vault.join("edited-stray.md"), b"new user bytes").unwrap();
    drop(store);
    for _ in 0..2 {
        let a = open_replica(open_store(&dir));
        for (i, (kind, path, bytes)) in cases.iter().enumerate() {
            assert_eq!(fs::read(vault.join(path)).unwrap(), bytes.as_bytes());
            let f = a.store().file(&B16([i as u8 + 60; 16])).unwrap().unwrap();
            assert_eq!(f.kind, *kind);
            assert!(a.store().record(&f.id).unwrap().is_none());
        }
        assert_eq!(
            fs::read(vault.join("unowned.md")).unwrap(),
            b"unowned exact bytes"
        );
        assert_eq!(
            fs::read(vault.join("edited-stray.md")).unwrap(),
            b"new user bytes"
        );
        assert!(
            !vault.join("owned-stray.md").exists(),
            "real managed leftovers still cleaned"
        );
        drop(a);
    }
    fs::remove_dir_all(dir).unwrap();
}

mod review_r3 {
    use super::*;
    use r::api::{ClientApi, FenceEditor, FenceResult, Push, SessionAuth, SessionId};
    use r::fake::{FakeLog, FakeLogService};
    use r::log::{LogClient, LogPort, LogPush};
    use std::cell::Cell;
    use w::client::{HelloParams, PublishState, Receipt, SubmitParams};
    use w::common::{Text, Version};
    use w::intent::{Create, DocVersion, Document, FileInclusion, Op, SyncSettings};
    const PATH: &str = "notes/a.md";
    const RID: B16 = B16([13; 16]);
    type ClockHook = Rc<RefCell<Option<Box<dyn Fn() -> bool>>>>;
    #[derive(Clone)]
    struct Now(Rc<Cell<u64>>, ClockHook);
    impl mdbn_core::host::Clock for Now {
        fn now_ms(&self) -> u64 {
            if self.1.borrow().as_ref().is_some_and(|hook| hook()) {
                self.1.borrow_mut().take();
            }
            self.0.get()
        }
    }
    struct Node {
        r: Replica<DiskStore>,
        log: FakeLog,
        s: SessionId,
        dir: PathBuf,
        now: Now,
        n: u8,
    }
    fn service() -> FakeLogService {
        let svc = FakeLogService::new();
        r::testkit::TestControlPlane::new(COL).bootstrap(
            &svc,
            w::policy::CState::E2e,
            &[B16([101; 16]), B16([102; 16])],
        );
        svc
    }
    fn start(svc: &FakeLogService, tag: &str, n: u8) -> Node {
        let dir = scratch(tag);
        fs::create_dir_all(dir.join("vault/notes")).unwrap();
        reopen(
            svc,
            dir,
            n,
            Now(Rc::new(Cell::new(1700000000000)), Default::default()),
        )
    }
    fn reopen(svc: &FakeLogService, dir: PathBuf, n: u8, now: Now) -> Node {
        let dev = B16([100 + n; 16]);
        let idx = Rc::new(RefCell::new(
            SqliteIndex::open(dir.join("state.db"), IndexDurability::Durable).unwrap(),
        ));
        let store = FileStore::open(
            Rc::new(platform(&dir.join("vault"))),
            SqlStore::open(idx.clone()).unwrap(),
            SqlDiskDb::open(idx).unwrap(),
            Box::new(now.clone()),
            mdbn_store_file::Config::default(),
        )
        .unwrap();
        let mut r = Replica::open(
            ReplicaConfig {
                collection: COL,
                replica_id: B16([n; 16]),
                device_id: dev,
                mode: w::client::SyncMode::Synced,
                log_endpoint: EndpointId(1),
                verify: false,
                runtime_version: "test".into(),
                trusted_roots: vec![r::testkit::TEST_ROOT],
                trusted_signers: vec![B16([101; 16]), B16([102; 16])],
                e2e: false,
                user_enabled_cloud_copy: false,
                chosen_state: None,
                key_grants_only: false,
                expected_genesis: None,
                policy_pins: None,
            },
            store,
            Box::new(r::plan::CorePlanner),
            Box::new(r::seal::PlainSealer::for_device(dev)),
            Host {
                clock: Box::new(now.clone()),
                entropy: Box::new(r::crypto::TestEntropy::new(n)),
                zones: Box::new(UtcOnly),
            },
            DeviceSecrets {
                sign_sk: [n; 32],
                kem_sk: [n; 32],
            },
        )
        .unwrap();
        let s = session(&mut r);
        let mut node = Node {
            r,
            s,
            log: svc.client(dev),
            dir,
            now,
            n,
        };
        node.drive();
        node
    }
    fn session(r: &mut Replica<DiskStore>) -> SessionId {
        let (s, h) = r
            .hello(
                SessionAuth::Host,
                HelloParams {
                    versions: vec![Version { major: 1, minor: 0 }],
                    client_name: "r3".into(),
                    client_version: "1".into(),
                    features: Some(vec!["fence".into()]),
                    timezone: None,
                },
            )
            .unwrap();
        assert!(h.features.contains(&"fence".into()));
        s
    }
    impl Node {
        fn drive(&mut self) {
            for _ in 0..8 {
                pump(&mut self.r, &mut self.log, 100);
                self.r.tick();
            }
        }
        fn advance(&mut self, ms: u64) {
            self.now.0.set(self.now.0.get() + ms);
            self.drive();
        }
        fn observe(&mut self) {
            self.r.store_mut().request_rescan();
            self.r.observe(None).unwrap();
            self.drive();
        }
        fn file(&self) -> PathBuf {
            self.dir.join("vault").join(PATH)
        }
        fn report(&mut self, who: SessionId, text: &str) -> r::api::ApiResult<()> {
            self.r.fence_report(
                who,
                vec![FenceEditor {
                    path: PATH.into(),
                    dirty: true,
                    buffer: revision(text.as_bytes()),
                }],
            )
        }
        fn change(&mut self, base: Option<&str>, target: &str) -> Receipt {
            let version = |s: &str| DocVersion {
                path: PATH.into(),
                doc: Text::Inline(s.into()),
            };
            let op = match base {
                None => Op::Create(Create {
                    id: RID,
                    path: Some(PATH.into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline(target.into())),
                }),
                Some(s) => Op::Document(Document {
                    id: RID,
                    base: Some(version(s)),
                    new: Some(version(target)),
                    if_revision: None,
                }),
            };
            self.op(op)
        }
        fn op(&mut self, op: Op) -> Receipt {
            self.r
                .submit(
                    self.s,
                    SubmitParams {
                        ops: vec![op],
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
                .unwrap()
                .remove(0)
        }
        fn exclude(&mut self) {
            self.op(Op::SyncSettings(SyncSettings {
                inclusion: FileInclusion {
                    include: vec![],
                    exclude: Some(vec!["notes".into()]),
                    max_size: None,
                },
            }));
            self.drive();
        }
        fn callback(&mut self) -> (r::api::CallbackId, r::api::FenceApply) {
            self.r
                .take_pushes()
                .into_iter()
                .find_map(|(_, p)| {
                    if let Push::FenceApply { id, apply } = p {
                        Some((id, apply))
                    } else {
                        None
                    }
                })
                .expect("expected fence_apply")
        }
        fn no_callback(&mut self) {
            assert!(
                !self
                    .r
                    .take_pushes()
                    .iter()
                    .any(|(_, p)| matches!(p, Push::FenceApply { .. }))
            );
        }
        fn publication(&mut self, m: B16) -> Option<PublishState> {
            self.r.receipt(self.s, m).unwrap().published
        }
    }
    #[test]
    fn binary_truncate_and_reopen() {
        let svc = service();
        for timed_out in [false, true] {
            let mut a = start(
                &svc,
                if timed_out {
                    "r3-binary1"
                } else {
                    "r3-binary0"
                },
                1,
            );
            if !timed_out {
                a.change(None, "A");
                a.drive();
            }
            let old = fs::read_to_string(a.file()).unwrap();
            let target = format!("{old} change");
            a.report(a.s, &old).unwrap();
            let m = a.change(Some(&old), &target).mutation;
            a.drive();
            let (cb, _) = a.callback();
            let f = a.file();
            fs::write(&f, []).unwrap();
            a.observe();
            fs::write(&f, [0xff, 0xfe]).unwrap();
            a.advance(1000);
            a.observe();
            assert!(a.r.fence_result(a.s, cb, FenceResult::NotOpen).is_err());
            assert_eq!(a.r.store().editor_writes().unwrap()[0].disk, None);
            let (dir, n, now) = (a.dir.clone(), a.n, a.now.clone());
            drop(a);
            let mut a = reopen(&svc, dir, n, now);
            a.report(a.s, &old).unwrap();
            a.no_callback();
            let other = session(&mut a.r);
            assert!(a.report(other, &old).is_err());
            assert_eq!(a.publication(m), Some(PublishState::Publishing));
            if timed_out {
                a.advance(300_001);
            }
            assert_eq!(fs::read(&f).unwrap(), [0xff, 0xfe]);
            let tmp = f.with_extension("swap");
            fs::write(&tmp, &target).unwrap();
            fs::rename(tmp, &f).unwrap();
            a.observe();
            a.advance(1000);
            a.observe();
            assert!(a.r.store().editor_writes().unwrap().is_empty());
            assert_eq!(
                a.publication(m),
                Some(if timed_out {
                    PublishState::NotPublished
                } else {
                    PublishState::Published
                })
            );
        }
    }
    #[test]
    fn exclusion_normal_and_staged_snapshot() {
        for snapshot in [false, true] {
            let svc = service();
            let mut a = start(&svc, "r3-exclude-a", 1);
            let mut b = start(&svc, "r3-exclude-b", 2);
            a.change(None, "A");
            a.drive();
            b.drive();
            b.report(b.s, "A").unwrap();
            a.change(Some("A"), "B");
            a.drive();
            b.drive();
            let (cb, _) = b.callback();
            assert_eq!(fs::read(b.file()).unwrap(), b"A");
            a.exclude();
            if snapshot {
                let seq = a.r.head().seq;
                a.r.build_snapshot_now().unwrap();
                a.drive();
                svc.compact(&COL, seq);
                let _ = b.log.poll_pushes();
                b.r.on_log_push(LogPush::Reconnected);
            }
            b.drive();
            if snapshot {
                assert_eq!(b.r.stats.snapshots_installed, 1);
            }
            assert!(
                b.r.store()
                    .settings()
                    .unwrap()
                    .unwrap()
                    .exclude
                    .unwrap()
                    .contains(&"notes".to_string())
            );
            assert!(
                b.r.store().editor_writes().unwrap().is_empty(),
                "installed exclusion kept a durable row; snapshot={snapshot}, file={:?}",
                fs::read_to_string(b.file())
            );
            assert!(b.r.fence_result(b.s, cb, FenceResult::Applied).is_err());
            assert_eq!(fs::read(b.file()).unwrap(), b"B");
            let s2 = session(&mut b.r);
            b.report(b.s, "B").unwrap();
            b.report(s2, "B").unwrap();
            a.change(Some("B"), "C");
            a.drive();
            b.drive();
            assert_eq!(fs::read(b.file()).unwrap(), b"C");
            b.no_callback();
        }
    }
    #[test]
    fn expired_reverse_and_stale_buffer_save() {
        let svc = service();
        let mut a = start(&svc, "r3-aba", 1);
        a.change(None, "A");
        a.drive();
        a.report(a.s, "A").unwrap();
        let m1 = a.change(Some("A"), "B").mutation;
        let (cb, _) = a.callback();
        a.r.fence_result(a.s, cb, FenceResult::Applied).unwrap();
        a.drive();
        a.advance(300_001);
        assert_eq!(a.publication(m1), Some(PublishState::NotPublished));
        let m2 = a.change(Some("B"), "A").mutation;
        a.no_callback();
        fs::write(a.file(), "B").unwrap();
        a.observe();
        assert_ne!(
            a.publication(m2),
            Some(PublishState::Published),
            "stale B proved the requested reversal to A; file={:?}, view={:?}",
            fs::read_to_string(a.file()),
            a.r.store().record(&RID).unwrap()
        );
    }

    #[test]
    fn file_temporarily_absent_at_grace_expiry() {
        let svc = service();
        let mut a = start(&svc, "r3-grace-gap", 1);
        a.change(None, "A");
        a.drive();
        let editor = session(&mut a.r);
        a.report(editor, "A").unwrap();
        let m = a.change(Some("A"), "B").mutation;
        let (cb, _) = a.callback();
        a.drive();
        a.r.close(editor);
        assert!(a.r.fence_result(editor, cb, FenceResult::Applied).is_err());
        let f = a.file();
        let aside = f.with_extension("save");
        fs::rename(&f, &aside).unwrap();
        a.advance(5000);
        fs::rename(&aside, &f).unwrap();
        for _ in 0..5 {
            a.observe();
            a.advance(2_000);
        }
        let rows = a.r.store().editor_writes().unwrap();
        assert_eq!(
            fs::read_to_string(&f).unwrap(),
            "B",
            "the path returned with its known precondition; row={rows:?}, receipt={:?}",
            a.publication(m)
        );
    }
    #[test]
    fn editing_an_existing_record_over_the_size_limit_does_not_index_it_as_a_large_record() {
        let svc = service();
        let mut a = start(&svc, "r4-oversize-disk", 1);
        a.change(None, "A");
        a.drive();
        a.report(a.s, "A").unwrap();
        let large = vec![b'x'; mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES + 1];
        fs::write(a.file(), &large).unwrap();
        a.observe();
        a.advance(3500);
        a.observe();
        assert_eq!(a.r.store().record(&RID).unwrap().unwrap().doc, "A");
        assert_eq!(a.r.store().disk_revision(PATH), Some(revision(b"A")));
        assert_eq!(fs::read(a.file()).unwrap(), large);
    }

    #[test]
    fn admitted_smaller_edit_of_a_historical_large_record() {
        let svc = service();
        let mut a = start(&svc, "r3-bigbase", 1);
        use r::{
            Sealer,
            replica::gen0::{DigestCounts, Gen0Record, Gen0Writer, StateDigestStream},
        };
        use w::{
            common::{B64, Bytes},
            envelope::{Item, ItemKind},
            schema::Wire,
        };
        let large = "x".repeat(mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES + 1);
        // Replay a historical generation-zero record through the log and the
        // native snapshot installer. New-write admission does not apply to replay.
        let settings = r::convert::winclusion(&Default::default());
        let mut digest = StateDigestStream::new(
            DigestCounts {
                records: 1,
                ..Default::default()
            },
            &settings,
        );
        digest
            .record(RID, PATH, revision(large.as_bytes()))
            .unwrap();
        let mut writer = Gen0Writer::new(COL, 0, false, false);
        let mut sealer = r::seal::PlainSealer::for_device(DEV);
        sealer.import(&1u64.to_be_bytes()).unwrap();
        sealer.set_epoch(1);
        let mut entropy = r::crypto::TestEntropy::new(5);
        let mut objects = writer.resources(&mut sealer, &mut entropy, vec![]).unwrap();
        objects.extend(
            writer
                .bucket(
                    &mut sealer,
                    &mut entropy,
                    0,
                    vec![Gen0Record {
                        id: RID,
                        path: PATH.into(),
                        doc: large.clone(),
                    }],
                    vec![],
                    &[],
                )
                .unwrap(),
        );
        let (rest, manifest) = writer
            .finish(
                &mut sealer,
                &mut entropy,
                digest.finish().unwrap(),
                settings,
                DEV,
            )
            .unwrap();
        objects.extend(rest);
        objects.push(manifest.manifest.clone());
        for obj in objects {
            a.log
                .call(r::log::LogRequest::PutObject {
                    collection: COL,
                    address: obj.address,
                    kind: obj.kind,
                    bytes: obj.bytes,
                })
                .unwrap();
        }
        let base = r::Gen0Base::new(
            manifest.manifest.address,
            manifest.state_digest,
            w::snapshot::BaseSource::Folder,
        );
        let (base, _) = r::build_base(B16([1; 16]), &base, &|_| Some(vec![])).unwrap();
        let (seq, prev) = svc.head(&COL);
        let item = Item {
            kind: ItemKind::Base,
            collection: COL,
            seq: Some(seq + 1),
            prev: Some(prev),
            epoch: Some(1),
            signer: Some(DEV),
            salt: Some(B16([0; 16])),
            idem: None,
            refs: Some(manifest.base_refs),
            stream: None,
            body: Bytes(base.to_bytes().unwrap()),
            sig: Some(B64([0; 64])),
        };
        a.log
            .call(r::log::LogRequest::Append(w::log_service::AppendParams {
                collection: COL,
                expect_seq: seq + 1,
                expect_prev: prev,
                items: vec![Bytes(item.to_bytes().unwrap())],
            }))
            .unwrap();
        a.drive();
        assert_eq!(
            a.r.store().record(&RID).unwrap().unwrap().doc.len(),
            large.len()
        );
        assert_eq!(
            a.r.store().disk_revision(PATH),
            Some(revision(large.as_bytes()))
        );
        a.report(a.s, &large).unwrap();
        let m = a.change(Some(&large), "small").mutation;
        let rows = a.r.store().editor_writes().unwrap();
        assert!(
            !rows.is_empty(),
            "shrinking a historical record should be admitted: {:?}",
            a.publication(m)
        );
        assert!(
            rows[0].disk.is_none(),
            "historical oversized text entered the path row"
        );
    }

    #[test]
    fn snapshot_reversal_after_applied_receipt_expiry() {
        let svc = service();
        let mut a = start(&svc, "r3-revert-snap-a", 1);
        let mut b = start(&svc, "r3-revert-snap-b", 2);
        a.change(None, "A");
        a.drive();
        b.drive();
        b.report(b.s, "A").unwrap();
        let m = a.change(Some("A"), "B").mutation;
        a.drive();
        b.drive();
        let (cb, _) = b.callback();
        b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
        b.advance(300_001);
        assert_eq!(b.publication(m), Some(PublishState::NotPublished));
        assert_eq!(fs::read(b.file()).unwrap(), b"A");
        a.change(Some("B"), "A");
        a.drive();
        let seq = a.r.head().seq;
        a.r.build_snapshot_now().unwrap();
        a.drive();
        svc.compact(&COL, seq);
        let _ = b.log.poll_pushes();
        b.r.on_log_push(LogPush::Reconnected);
        b.drive();
        assert_eq!(b.r.stats.snapshots_installed, 1);
        assert_eq!(b.r.store().record(&RID).unwrap().unwrap().doc, "A");
        b.no_callback();
        fs::write(b.file(), "B").unwrap();
        b.observe();
        let (_, request) = b.callback();
        assert_eq!(
            (request.base, request.expected),
            (revision(b"B"), revision(b"A"))
        );
    }

    #[test]
    fn exact_save_of_a_merged_retry_keeps_the_persons_typing() {
        let svc = service();
        let mut a = start(&svc, "r4-retry-save", 1);
        let base = "---\nstate: old\n---\nbody";
        let wanted = base.replace("old", "new");
        a.change(None, base);
        a.drive();
        a.report(a.s, base).unwrap();
        let m = a.change(Some(base), &wanted).mutation;
        let (cb, _) = a.callback();
        a.r.fence_result(
            a.s,
            cb,
            FenceResult::BufferChanged(format!("{base} typing")),
        )
        .unwrap();
        let (retry, apply) = a.callback();
        let saved = format!("{wanted} typing");
        assert_eq!(apply.expected, revision(saved.as_bytes()));
        a.r.fence_result(a.s, retry, FenceResult::Applied).unwrap();
        fs::write(a.file(), &saved).unwrap();
        a.observe();
        assert_eq!(a.r.store().record(&RID).unwrap().unwrap().doc, saved);
        assert_eq!(a.publication(m), Some(PublishState::Published));
    }

    fn restart_before_report(snapshot: bool) {
        let svc = service();
        let mut a = start(
            &svc,
            if snapshot {
                "r4-snap-peer"
            } else {
                "r4-log-peer"
            },
            1,
        );
        let mut b = start(
            &svc,
            if snapshot {
                "r4-snap-writer"
            } else {
                "r4-log-writer"
            },
            2,
        );
        a.change(None, "A");
        a.drive();
        b.drive();
        b.report(b.s, "A").unwrap();
        let first = a.change(Some("A"), "B").mutation;
        a.drive();
        b.drive();
        let (cb, _) = b.callback();
        b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
        b.advance(300_001);
        assert_eq!(b.publication(first), Some(PublishState::NotPublished));
        let reversal = a.change(Some("B"), "A").mutation;
        a.drive();
        if snapshot {
            let seq = a.r.head().seq;
            a.r.build_snapshot_now().unwrap();
            a.drive();
            svc.compact(&COL, seq);
            let _ = b.log.poll_pushes();
            b.r.on_log_push(LogPush::Reconnected);
        }
        b.drive();
        assert_eq!(b.r.store().record(&RID).unwrap().unwrap().doc, "A");
        assert_eq!(fs::read(b.file()).unwrap(), b"A");
        let (dir, now) = (b.dir.clone(), b.now.clone());
        drop(b);
        let mut b = reopen(&svc, dir, 2, now);
        // The editor's outstanding autosave beats its reconnect and report.
        fs::write(b.file(), "B").unwrap();
        b.observe();
        b.advance(1000);
        b.observe();
        assert_eq!(
            b.r.store().record(&RID).unwrap().unwrap().doc,
            "A",
            "old acknowledged B was captured before any new session reported"
        );
        if !snapshot {
            assert_eq!(b.publication(reversal), Some(PublishState::Published));
        }
    }
    #[test]
    fn restart_before_report_after_a_reversal_keeps_the_wanted_record() {
        restart_before_report(false);
    }
    #[test]
    fn restart_before_report_after_a_snapshot_reversal_keeps_the_wanted_record() {
        restart_before_report(true);
    }
    #[test]
    fn a_reclaimed_buffer_saves_its_typing_before_the_next_field_change() {
        for typed in [false, true] {
            let svc = service();
            let mut a = start(&svc, "r4-hash-peer", 1);
            let mut b = start(&svc, "r4-hash-holder", 2);
            let base = "---\nstate: old\n---\nbody";
            let logical = base.replace("old", "new");
            let suffix = if typed { " typing" } else { "" };
            let ack = format!("{logical}{suffix}");
            a.change(None, base);
            a.drive();
            b.drive();
            b.report(b.s, base).unwrap();
            a.change(Some(base), &logical);
            a.drive();
            b.drive();
            let (cb, _) = b.callback();
            let cb = if typed {
                b.r.fence_result(
                    b.s,
                    cb,
                    FenceResult::BufferChanged(format!("{base}{suffix}")),
                )
                .unwrap();
                let (cb, retry) = b.callback();
                assert_eq!(retry.expected, revision(ack.as_bytes()));
                cb
            } else {
                cb
            };
            b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
            b.advance(300_001);
            let rows = b.r.store().editor_writes().unwrap();
            assert!(rows[0].steps.is_empty());
            assert_eq!(
                rows[0].acknowledged.as_ref().unwrap().buffer,
                revision(ack.as_bytes())
            );
            let (dir, now) = (b.dir.clone(), b.now.clone());
            drop(b);
            let mut b = reopen(&svc, dir, 2, now);
            b.report(b.s, &ack).unwrap();
            b.no_callback();
            let next = logical.replace("new", "next");
            a.change(Some(&logical), &next);
            a.drive();
            b.drive();
            assert_eq!(b.r.store().record(&RID).unwrap().unwrap().doc, next);
            assert_eq!(fs::read_to_string(b.file()).unwrap(), base);
            b.no_callback();
            let seq = b.r.head().seq;
            fs::write(b.file(), &ack).unwrap();
            b.observe();
            let (cb, ask) = b.callback();
            assert_eq!(ask.base, revision(ack.as_bytes()));
            assert_eq!(ask.expected, revision(format!("{next}{suffix}").as_bytes()));
            b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
            let saved = format!("{next}{suffix}");
            fs::write(b.file(), &saved).unwrap();
            b.observe();
            a.drive();
            b.drive();
            assert_eq!(fs::read_to_string(b.file()).unwrap(), saved);
            assert_eq!(a.r.store().record(&RID).unwrap().unwrap().doc, saved);
            assert_eq!(b.r.head().seq - seq, u64::from(typed));
        }
    }

    mod delivery {
        use super::*;
        mod seventh_ownership {
            include!("file_reopen/seventh_ownership.rs");
        }

        #[test]
        fn seventh_ordinary_atomic_save_and_peer_title_after_reopen() {
            let old = "---\ntitle: one\n---\nbody";
            let title = old.replace("one", "two");
            let saved = old.replace("body", "local body");
            let wanted = saved.replace("one", "two");
            for crash in [false, true] {
                let (svc, mut p, mut h) = open_pair("seventh-ordinary", old);
                h.r.fence_report(h.s, vec![]).unwrap();
                h.log.faults.offline = true;
                let tmp = h.file().with_extension("saving");
                fs::write(&tmp, &saved).unwrap();
                fs::rename(tmp, h.file()).unwrap();
                observe_pair(&mut p, &mut h);
                p.change(Some(old), &title);
                p.drive();
                if crash {
                    let (dir, now) = (h.dir.clone(), h.now.clone());
                    now.0.set(now.0.get() + 1);
                    drop(h);
                    h = reopen(&svc, dir, 2, now);
                } else {
                    h.log.faults.offline = false;
                    h.r.on_log_push(LogPush::Reconnected);
                }
                observe_pair(&mut p, &mut h);
                for n in [&mut h, &mut p] {
                    assert!(n.r.list_holds(n.s).unwrap().is_empty());
                    assert_eq!(n.r.store().record(&RID).unwrap().unwrap().doc, wanted);
                    assert_eq!(fs::read_to_string(n.file()).unwrap(), wanted);
                }
                let later = format!("{wanted} later");
                p.change(Some(&wanted), &later);
                observe_pair(&mut p, &mut h);
                assert_eq!(fs::read_to_string(h.file()).unwrap(), later);
            }
        }

        #[test]
        fn a_field_reverted_before_save_is_offered_again_and_later_typing_is_captured_once() {
            for restart in [false, true] {
                let old = "---\nstate: draft\n---\nFirst";
                let target = "---\nstate: done\n---\nSecond";
                let partial = "---\nstate: draft\n---\nSecond";
                let (svc, mut peer, mut holder) = open_pair("partial-typing", old);
                acknowledge_change(&mut peer, &mut holder, old, target);
                let seq = holder.r.head().seq;
                save_file(&mut peer, &mut holder, partial);
                holder.no_callback();
                assert_eq!(holder.r.head().seq, seq);
                if restart {
                    let (dir, now) = (holder.dir.clone(), holder.now.clone());
                    drop(holder);
                    holder = reopen(&svc, dir, 2, now);
                }
                let typed = format!("{partial}!");
                save_file(&mut peer, &mut holder, &typed);
                holder.no_callback();
                assert_eq!(holder.r.head().seq, seq + 1);
                holder
                    .r
                    .fence_report(
                        holder.s,
                        vec![FenceEditor {
                            path: PATH.into(),
                            dirty: false,
                            buffer: revision(typed.as_bytes()),
                        }],
                    )
                    .unwrap();
                let (cb, req) = holder.callback();
                let wanted = format!("{target}!");
                assert_eq!(
                    (req.base, req.expected),
                    (revision(typed.as_bytes()), revision(wanted.as_bytes()))
                );
                holder
                    .r
                    .fence_result(holder.s, cb, FenceResult::Applied)
                    .unwrap();
                save_file(&mut peer, &mut holder, &wanted);
                for n in [&peer, &holder] {
                    assert_eq!(n.r.store().record(&RID).unwrap().unwrap().doc, wanted);
                    assert_eq!(fs::read_to_string(n.file()).unwrap(), wanted);
                }
                assert_eq!(holder.r.head().seq, seq + 1);
                // The same field reversal after the delivery has been saved sticks.
                save_file(&mut peer, &mut holder, &typed);
                assert_eq!(peer.r.store().record(&RID).unwrap().unwrap().doc, typed);
                assert_eq!(holder.r.head().seq, seq + 2);
            }
        }
        #[test]
        fn a_noop_delivery_publishes_from_a_read_without_another_editor_save() {
            let (_svc, mut peer, mut holder) = open_pair("noop-after-failure", "A");
            peer.change(Some("A"), "B");
            peer.drive();
            holder.drive();
            let (cb, _) = holder.callback();
            holder
                .r
                .fence_result(holder.s, cb, FenceResult::Failed)
                .unwrap();
            let last = peer.change(Some("B"), "A").mutation;
            peer.drive();
            holder.drive();
            holder.report(holder.s, "A").unwrap();
            let (cb, req) = holder.callback();
            assert_eq!((req.base, req.expected), (revision(b"A"), revision(b"A")));
            holder
                .r
                .fence_result(holder.s, cb, FenceResult::Applied)
                .unwrap();
            assert_eq!(holder.publication(last), Some(PublishState::Published));
            assert!(holder.r.store().editor_writes().unwrap().is_empty());
        }

        #[test]
        fn the_save_replacing_a_read_file_is_ingested_as_an_edit_on_that_file() {
            let (_svc, mut peer, mut holder) = open_pair("handle-save", "A");
            let m = acknowledge_change(&mut peer, &mut holder, "A", "B");
            fs::write(holder.file(), "B").unwrap();
            let replacement = holder.file().with_file_name(".r5-next-autosave");
            fs::write(&replacement, "C").unwrap();
            let read = holder.r.store_mut().observe_editor_file(PATH).unwrap();
            // The handle's bytes and metadata describe B. Replace it before the
            // consumer acknowledges the read, even though the name now holds C.
            fs::rename(replacement, holder.file()).unwrap();
            assert_eq!(fs::read_to_string(holder.file()).unwrap(), "C");
            holder.r.ingest(read);
            assert_eq!(holder.publication(m), Some(PublishState::Published));
            assert_eq!(holder.r.store().disk_revision(PATH), Some(revision(b"B")));
            holder.observe();
            peer.drive();
            assert_eq!(peer.r.store().record(&RID).unwrap().unwrap().doc, "C");
            assert!(holder.r.store().hold(&RID).unwrap().is_none());
        }
        #[test]
        fn original11_shared_ordinary_operations() {
            for renamed in [false, true] {
                for custom in [false, true] {
                    let (_, mut p, mut h) =
                        open_pair(&format!("r11-doc-{renamed}-{custom}"), "pear");
                    h.r.fence_report(h.s, vec![]).unwrap();
                    h.log.faults.offline = true;
                    save_file(&mut p, &mut h, "lemon");
                    p.change(Some("pear"), "apple");
                    p.drive();
                    h.log.faults.offline = false;
                    h.r.on_log_push(LogPush::Reconnected);
                    observe_pair(&mut p, &mut h);
                    if renamed {
                        p.op(Op::Rename(w::intent::Rename {
                            id: RID,
                            from: PATH.into(),
                            to: "notes/b.md".into(),
                            update_refs: false,
                            if_revision: None,
                        }));
                        for _ in 0..3 {
                            observe_pair(&mut p, &mut h);
                        }
                    }
                    let current = h.r.store().record(&RID).unwrap().unwrap();
                    let text = if custom { "novel\nbytes" } else { "lemon" };
                    let how = if custom {
                        r::api::HoldResolution::Use(text.into())
                    } else {
                        r::api::HoldResolution::KeepMine
                    };
                    let receipt = h.r.resolve_hold(h.s, RID, how).unwrap();
                    let q =
                        h.r.store()
                            .pending_get(&receipt.mutation)
                            .unwrap()
                            .unwrap()
                            .mutation
                            .ops;
                    eprintln!("ORDINARY_OP {renamed} {custom} {q:?}");
                    let d = q
                        .iter()
                        .find_map(|op| match op {
                            w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) => Some(d),
                            _ => None,
                        })
                        .unwrap();
                    assert_eq!(d.id, RID);
                    assert_eq!(d.if_revision, None);
                    assert_eq!(
                        d.base,
                        Some(DocVersion {
                            path: current.path,
                            doc: Text::Inline(current.doc)
                        })
                    );
                    assert_eq!(
                        d.new,
                        Some(DocVersion {
                            path: PATH.into(),
                            doc: Text::Inline(text.into())
                        })
                    );
                }
            }
        }

        #[test]
        fn original11_ordinary_op_without_surviving_record() {
            for renamed in [false, true] {
                for custom in [false, true] {
                    let (_, mut p, mut h) =
                        open_pair(&format!("r11-gone-{renamed}-{custom}"), "pear");
                    h.r.fence_report(h.s, vec![]).unwrap();
                    h.log.faults.offline = true;
                    save_file(&mut p, &mut h, "lemon");
                    p.change(Some("pear"), "apple");
                    p.drive();
                    h.log.faults.offline = false;
                    h.r.on_log_push(LogPush::Reconnected);
                    observe_pair(&mut p, &mut h);
                    if renamed {
                        p.op(Op::Rename(w::intent::Rename {
                            id: RID,
                            from: PATH.into(),
                            to: "notes/b.md".into(),
                            update_refs: false,
                            if_revision: None,
                        }));
                        for _ in 0..3 {
                            observe_pair(&mut p, &mut h);
                        }
                    }
                    p.op(Op::Delete(w::intent::Delete {
                        id: RID,
                        base_revision: None,
                        if_revision: None,
                    }));
                    p.drive();
                    for _ in 0..3 {
                        h.drive();
                        p.drive();
                    }
                    assert!(h.r.store().record(&RID).unwrap().is_none());
                    assert!(h.r.store().hold(&RID).unwrap().is_some());

                    let text = if custom { "novel\nbytes" } else { "lemon" };
                    let how = if custom {
                        r::api::HoldResolution::Use(text.into())
                    } else {
                        r::api::HoldResolution::KeepMine
                    };
                    let receipt = h.r.resolve_hold(h.s, RID, how).unwrap();
                    let q =
                        h.r.store()
                            .pending_get(&receipt.mutation)
                            .unwrap()
                            .unwrap()
                            .mutation
                            .ops;
                    eprintln!("GONE_OP {renamed} {custom} {q:?}");
                    let d = q
                        .iter()
                        .find_map(|op| match op {
                            w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) => Some(d),
                            _ => None,
                        })
                        .unwrap();
                    assert_eq!(d.id, RID);
                    assert_eq!(d.if_revision, None);
                    assert_eq!(d.base, None);
                    assert_eq!(
                        d.new,
                        Some(DocVersion {
                            path: PATH.into(),
                            doc: Text::Inline(text.into())
                        })
                    );
                }
            }
        }

        #[cfg(unix)]
        #[test]
        fn ordinary_scan_reports_the_native_file_read_error() {
            use std::os::unix::fs::PermissionsExt;
            let (_, _, mut h) = open_pair("ordinary-scan-denied", "base");
            let file = h.file();
            fs::write(&file, "unobserved edit").unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
            let denied = fs::read(&file).unwrap_err();
            let observed = h.r.store_mut().observe(Some(&[PATH.into()]));
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
            assert_eq!(denied.kind(), std::io::ErrorKind::PermissionDenied);
            assert_eq!(
                observed.unwrap_err(),
                r::store::StoreError::Io(format!("PermissionDenied(read: {denied})"))
            );
        }

        mod room_file {
            include!("file_reopen/room_file.rs");
        }

        mod conflict_sequences {
            include!("file_reopen/conflict_sequences.rs");
        }

        fn open_pair(tag: &str, base: &str) -> (FakeLogService, Node, Node) {
            let svc = service();
            let mut a = start(&svc, &format!("r4-p-{tag}"), 1);
            let mut b = start(&svc, &format!("r4-h-{tag}"), 2);
            a.change(None, base);
            a.drive();
            b.drive();
            b.report(b.s, base).unwrap();
            (svc, a, b)
        }
        fn acknowledge_change(a: &mut Node, b: &mut Node, base: &str, next: &str) -> B16 {
            let m = a.change(Some(base), next).mutation;
            a.drive();
            b.drive();
            let (id, req) = b.callback();
            assert_eq!(req.expected, revision(next.as_bytes()));
            b.r.fence_result(b.s, id, FenceResult::Applied).unwrap();
            m
        }
        #[test]
        fn a_returned_buffer_keeping_deleted_text_is_not_acknowledged_as_applied() {
            let base = "A note.\n";
            let target = "A note\n";
            let buffer = "A note. local\n";
            let (_, mut a, mut b) = open_pair("buffer-kept-deletion", base);
            a.change(Some(base), target);
            a.drive();
            b.drive();
            let (id, _) = b.callback();
            b.r.fence_result(b.s, id, FenceResult::BufferChanged(buffer.into()))
                .unwrap();
            let row = b.r.store().editor_writes().unwrap().pop().unwrap();
            assert!(row.acknowledged.is_none());
            save_file(&mut a, &mut b, buffer);
            assert!(b.r.store().hold(&RID).unwrap().is_some());
        }

        #[test]
        fn a_save_keeping_deleted_text_uses_the_verified_file_as_its_base() {
            let base = "A note.\n";
            let target = "A note\n";
            let (_, mut a, mut b) = open_pair("save-kept-deletion", base);
            acknowledge_change(&mut a, &mut b, base, target);
            save_file(&mut a, &mut b, "A note. local\n");
            let hold = b.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(hold.base, Some(w::snapshot::TextOrBlob::Text(base.into())));
        }
        fn answer_requests(b: &mut Node, buf: &mut String) {
            for _ in 0..8 {
                let req = b.r.take_pushes().into_iter().find_map(|(_, p)| match p {
                    Push::FenceApply { id, apply } => Some((id, apply)),
                    _ => None,
                });
                let Some((id, req)) = req else { return };
                let reply = if req.expected == revision(buf.as_bytes()) {
                    FenceResult::Applied
                } else if req.base == revision(buf.as_bytes()) {
                    *buf = req.edits[0].2.clone();
                    assert_eq!(req.expected, revision(buf.as_bytes()));
                    FenceResult::Applied
                } else {
                    FenceResult::BufferChanged(buf.clone())
                };
                b.r.fence_result(b.s, id, reply).unwrap();
            }
            panic!("unbounded callback sequence")
        }
        fn save_file(a: &mut Node, b: &mut Node, text: &str) {
            fs::write(b.file(), text).unwrap();
            observe_pair(a, b);
        }
        fn observe_pair(a: &mut Node, b: &mut Node) {
            for _ in 0..3 {
                b.observe();
                b.advance(1000);
                a.drive();
            }
        }
        #[test]
        fn a_clean_new_editor_inside_grace_starts_from_the_file() {
            let (_svc, mut a, mut b) = open_pair("handoff", "A");
            let first = acknowledge_change(&mut a, &mut b, "A", "B");
            b.r.close(b.s);
            b.advance(2000);
            b.s = session(&mut b.r);
            let mut buffer = fs::read_to_string(b.file()).unwrap();
            assert_eq!(buffer, "A");
            b.r.fence_report(
                b.s,
                vec![FenceEditor {
                    path: PATH.into(),
                    dirty: false,
                    buffer: revision(buffer.as_bytes()),
                }],
            )
            .unwrap();
            answer_requests(&mut b, &mut buffer);
            save_file(&mut a, &mut b, &buffer);
            eprintln!(
                "clean owner: buffer={buffer:?} peer={:?} first={:?}",
                a.r.store().record(&RID).unwrap().unwrap().doc,
                b.publication(first)
            );
            assert_eq!(
                buffer, "B",
                "newly opened file with no user edits must receive the other device's change"
            );
        }
        #[test]
        fn reclaim_after_five_seconds() {
            let (_svc, mut a, mut b) = open_pair("late", "A");
            let first = acknowledge_change(&mut a, &mut b, "A", "B");
            b.r.close(b.s);
            b.advance(5001);
            assert_eq!(fs::read_to_string(b.file()).unwrap(), "B");
            b.s = session(&mut b.r);
            b.report(b.s, "B").unwrap();
            b.no_callback();
            assert_eq!(b.publication(first), Some(PublishState::Published));
        }
        #[test]
        fn a_binary_file_at_reopen_guards_the_path_before_any_report() {
            let (svc, mut a, mut b) = open_pair("restart-binary", "A");
            acknowledge_change(&mut a, &mut b, "A", "B");
            let (dir, now, f) = (b.dir.clone(), b.now.clone(), b.file());
            drop(b);
            fs::write(f, [0xff, 0xfe]).unwrap();
            let mut b = reopen(&svc, dir, 2, now);
            b.report(b.s, "B").unwrap();
            a.change(Some("B"), "C");
            a.drive();
            b.drive();
            let rows = b.r.store().editor_writes().unwrap();
            let asks =
                b.r.take_pushes()
                    .into_iter()
                    .filter(|(_, p)| matches!(p, Push::FenceApply { .. }))
                    .count();
            assert_eq!(
                (asks, rows[0].disk.as_deref()),
                (0, None),
                "the live path was already nontext at open"
            );
        }
        #[test]
        fn a_mixed_save_waits_for_the_original_buffers_save_without_a_request() {
            let old = "---\nstate: red\n---\nbody";
            let wanted = "---\nstate: blue\n---\nnew";
            let partial = "---\nstate: red\n---\nnew";
            let (_svc, mut a, mut b) = open_pair("partial-confirm", old);
            let m = acknowledge_change(&mut a, &mut b, old, wanted);
            save_file(&mut a, &mut b, partial);
            b.report(b.s, wanted).unwrap();
            b.no_callback();
            save_file(&mut a, &mut b, wanted);
            assert_eq!(b.publication(m), Some(PublishState::Published));
            assert!(b.r.store().editor_writes().unwrap().is_empty());
        }
        #[test]
        fn clean_report_confirms_the_old_ack_is_no_longer_in_the_editor() {
            let old = "---\nx: old\n---\nbody";
            let wanted = "---\nx: new\n---\nbody";
            let (_svc, mut a, mut b) = open_pair("obsolete-ack", old);
            let m = a.change(Some(old), wanted).mutation;
            a.drive();
            b.drive();
            let (cb, _) = b.callback();
            b.r.fence_result(b.s, cb, FenceResult::BufferChanged(format!("{old} typing")))
                .unwrap();
            let (cb, ask) = b.callback();
            assert_eq!(
                ask.expected,
                revision(format!("{wanted} typing").as_bytes())
            );
            b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
            // User intentionally removes just the suffix, saves, and reports the clean actual buffer.
            save_file(&mut a, &mut b, wanted);
            b.r.fence_report(
                b.s,
                vec![FenceEditor {
                    path: PATH.into(),
                    dirty: false,
                    buffer: revision(wanted.as_bytes()),
                }],
            )
            .unwrap();
            let mut buffer = wanted.to_owned();
            answer_requests(&mut b, &mut buffer);
            assert_eq!(b.publication(m), Some(PublishState::Published));
            assert_eq!(fs::read_to_string(b.file()).unwrap(), wanted);
            assert_eq!(a.r.store().record(&RID).unwrap().unwrap().doc, wanted);
            let rows = b.r.store().editor_writes().unwrap();
            assert!(
                rows.is_empty(),
                "confirmed clean buffer and file both match wanted; obsolete acknowledgement still present: {rows:?}"
            );
        }
        #[test]
        fn a_clean_undo_before_save_is_offered_the_change_again() {
            let (_svc, mut a, mut b) = open_pair("undo-same", "A");
            let m = acknowledge_change(&mut a, &mut b, "A", "B");
            // Real editor read supplies the same A, once as delayed pre-delivery evidence.
            let observed = b.r.store_mut().observe_editor_file(PATH).unwrap();
            b.r.ingest(observed);
            assert_eq!(b.publication(m), Some(PublishState::Publishing));
            assert_eq!(a.r.store().record(&RID).unwrap().unwrap().doc, "B");
            // Now the person actually undoes B, saves and reports the same A as their current buffer.
            let mut buf = "A".to_string();
            for _ in 0..2 {
                save_file(&mut a, &mut b, &buf);
                b.r.fence_report(
                    b.s,
                    vec![FenceEditor {
                        path: PATH.into(),
                        dirty: false,
                        buffer: revision(buf.as_bytes()),
                    }],
                )
                .unwrap();
                answer_requests(&mut b, &mut buf);
            }
            b.advance(300001);
            a.drive();
            assert_eq!(
                a.r.store().record(&RID).unwrap().unwrap().doc,
                buf,
                "explicitly reported, clean editor and peer still diverge after deadline"
            );
        }
        fn unlink_open_file(peer: &mut Node, holder: &mut Node) {
            fs::remove_file(holder.file()).unwrap();
            for _ in 0..5 {
                holder.observe();
                holder.advance(2000);
                peer.drive();
            }
        }

        #[test]
        fn verified_local_unlink_releases_claim_even_when_a_conflict_is_held() {
            let (_svc, mut a, mut b) = open_pair("absent-owner", "A");
            acknowledge_change(&mut a, &mut b, "A", "B");
            fs::remove_file(b.file()).unwrap();
            for _ in 0..8 {
                b.observe();
                b.advance(2000);
                a.drive();
            }
            assert!(!b.file().exists());
            assert!(b.r.store().hold(&RID).unwrap().is_some());
            assert_eq!(b.r.store().disk_revision(PATH), None);
            let other = session(&mut b.r);
            assert!(
                b.report(other, "").is_ok(),
                "verified absent path is still owned by old session"
            );
        }
        #[test]
        fn reconnect_and_restart_wait_for_the_acknowledged_save() {
            use std::panic::{AssertUnwindSafe, catch_unwind};
            let mut failures = Vec::new();
            for restart in [false, true] {
                for expired in [false, true] {
                    for route in ["none", "log", "snapshot"] {
                        for early in [false, true] {
                            let tag = format!("matrix-{restart}-{expired}-{route}-{early}");
                            let result = catch_unwind(AssertUnwindSafe(|| {
                                let (svc, mut a, mut b) = open_pair(&tag, "A");
                                let m = acknowledge_change(&mut a, &mut b, "A", "B");
                                if expired {
                                    b.advance(300001);
                                }
                                if restart {
                                    let (dir, now) = (b.dir.clone(), b.now.clone());
                                    drop(b);
                                    b = reopen(&svc, dir, 2, now);
                                } else {
                                    b.r.close(b.s);
                                    b.s = session(&mut b.r);
                                }
                                let wanted = if route == "none" {
                                    "B"
                                } else {
                                    a.change(Some("B"), "C");
                                    a.drive();
                                    if route == "snapshot" {
                                        let seq = a.r.head().seq;
                                        a.r.build_snapshot_now().unwrap();
                                        a.drive();
                                        svc.compact(&COL, seq);
                                        let _ = b.log.poll_pushes();
                                        b.r.on_log_push(LogPush::Reconnected);
                                    }
                                    b.drive();
                                    if route == "snapshot" {
                                        assert_eq!(b.r.stats.snapshots_installed, 1);
                                    }
                                    "C"
                                };
                                b.advance(if early { 2000 } else { 5001 });
                                let mut buffer = if early {
                                    "B".to_owned()
                                } else {
                                    fs::read_to_string(b.file()).unwrap()
                                };
                                b.report(b.s, &buffer).unwrap();
                                if early {
                                    b.no_callback();
                                    save_file(&mut a, &mut b, &buffer);
                                }
                                answer_requests(&mut b, &mut buffer);
                                save_file(&mut a, &mut b, &buffer);
                                assert_eq!(fs::read_to_string(b.file()).unwrap(), wanted);
                                assert_eq!(a.r.store().record(&RID).unwrap().unwrap().doc, wanted);
                                assert!(b.r.store().editor_writes().unwrap().is_empty());
                                if expired {
                                    assert_eq!(b.publication(m), Some(PublishState::NotPublished));
                                }
                            }));
                            eprintln!("{tag} {}", if result.is_ok() { "PASS" } else { "FAIL" });
                            if result.is_err() {
                                failures.push(tag);
                            }
                        }
                    }
                }
            }
            assert!(failures.is_empty(), "matrix failures: {failures:?}");
        }
        #[test]
        fn daemon_first_scan_with_truncated_file_during_reopen() {
            let (svc, mut a, mut b) = open_pair("firstscan-gap", "A");
            acknowledge_change(&mut a, &mut b, "A", "B");
            let (dir, now, f) = (b.dir.clone(), b.now.clone(), b.file());
            drop(b);
            fs::write(&f, b"").unwrap();
            let mut b = reopen(&svc, dir, 2, now);
            b.r.observe(None).unwrap(); // runtime/open.rs first scan
            b.report(b.s, "B").unwrap();
            a.change(Some("B"), "C");
            a.drive();
            b.drive();
            let rows = b.r.store().editor_writes().unwrap();
            let asks =
                b.r.take_pushes()
                    .into_iter()
                    .filter(|(_, p)| matches!(p, Push::FenceApply { .. }))
                    .count();
            assert_eq!(
                (asks, rows[0].disk.as_deref()),
                (0, None),
                "file was in the store's truncate quiet window throughout"
            );
        }
        #[test]
        fn daemon_first_scan_binary_replacement_control() {
            let (svc, mut a, mut b) = open_pair("firstscan-binary", "A");
            acknowledge_change(&mut a, &mut b, "A", "B");
            let (dir, now, f) = (b.dir.clone(), b.now.clone(), b.file());
            drop(b);
            fs::write(&f, [0xff, 0xfe]).unwrap();
            let mut b = reopen(&svc, dir, 2, now);
            b.r.observe(None).unwrap();
            b.report(b.s, "B").unwrap();
            a.change(Some("B"), "C");
            a.drive();
            b.drive();
            let rows = b.r.store().editor_writes().unwrap();
            let asks =
                b.r.take_pushes()
                    .into_iter()
                    .filter(|(_, p)| matches!(p, Push::FenceApply { .. }))
                    .count();
            assert_eq!((asks, rows[0].disk.as_deref()), (0, None));
        }

        #[test]
        fn a_successor_waits_for_the_first_save_even_after_expiry_or_eviction() {
            for last in [
                "---\nstate: red\n---\nlatest",
                "---\nstate: red\n---\noriginal",
            ] {
                for count in [1, 16] {
                    let old = "---\nstate: red\n---\noriginal";
                    let first = old.replace("red", "blue");
                    let (_svc, mut peer, mut holder) = open_pair("queued-targets", old);
                    let m = acknowledge_change(&mut peer, &mut holder, old, &first);
                    if count == 1 {
                        holder.advance(300_001);
                    }
                    let mut prev = first.clone();
                    for i in 1..=count {
                        let target = if i == count {
                            last.to_owned()
                        } else {
                            format!("{first} {i}")
                        };
                        peer.change(Some(&prev), &target);
                        peer.drive();
                        holder.drive();
                        holder.no_callback();
                        prev = target;
                    }
                    assert_eq!(holder.publication(m), Some(PublishState::NotPublished));
                    assert_eq!(
                        holder.r.store().editor_writes().unwrap()[0].steps.len(),
                        count
                    );
                    save_file(&mut peer, &mut holder, &first);
                    let (cb, req) = holder.callback();
                    assert_eq!(
                        (req.base, req.expected),
                        (revision(first.as_bytes()), revision(last.as_bytes()))
                    );
                    holder
                        .r
                        .fence_result(holder.s, cb, FenceResult::Applied)
                        .unwrap();
                    save_file(&mut peer, &mut holder, last);
                    assert_eq!(fs::read_to_string(holder.file()).unwrap(), last);
                    assert_eq!(peer.r.store().record(&RID).unwrap().unwrap().doc, last);
                }
            }
        }

        #[test]
        fn a_disconnected_editors_save_can_arrive_after_a_clean_handoff() {
            let svc = service();
            let mut peer = start(&svc, "r5-old-save-peer", 1);
            let mut holder = start(&svc, "r5-old-save-holder", 2);
            let file = "---\nstate: red\n---\noriginal";
            let first = file.replace("red", "blue");
            let latest = file.replace("original", "latest");
            peer.change(None, file);
            peer.drive();
            holder.drive();
            holder.report(holder.s, file).unwrap();
            let w1 = peer.change(Some(file), &first).mutation;
            peer.drive();
            holder.drive();
            let (cb, req) = holder.callback();
            assert_eq!(
                (req.base, req.expected),
                (revision(file.as_bytes()), revision(first.as_bytes()))
            );
            holder
                .r
                .fence_result(holder.s, cb, FenceResult::Applied)
                .unwrap();
            holder.advance(300_001);
            assert_eq!(holder.publication(w1), Some(PublishState::NotPublished));
            let live = holder.r.store_mut().observe_editor_file(PATH).unwrap();
            holder.r.ingest(live);
            assert_eq!(fs::read_to_string(holder.file()).unwrap(), file);
            // Prepare the old editor's atomic save on the vault's filesystem.
            let pending_save = holder.dir.join("pending-save");
            fs::write(&pending_save, &first).unwrap();
            holder.r.close(holder.s);
            holder.advance(2_000);
            let w2 = peer.change(Some(&first), &latest).mutation;
            peer.drive();
            holder.drive();
            holder.no_callback();
            holder.s = session(&mut holder.r);
            holder
                .r
                .fence_report(
                    holder.s,
                    vec![FenceEditor {
                        path: PATH.into(),
                        dirty: false,
                        buffer: revision(file.as_bytes()),
                    }],
                )
                .unwrap();
            let (cb, req) = holder.callback();
            assert_eq!(
                (req.base, req.expected),
                (revision(file.as_bytes()), revision(latest.as_bytes()))
            );
            holder
                .r
                .fence_result(holder.s, cb, FenceResult::Applied)
                .unwrap();
            holder.no_callback();
            assert_eq!(fs::read_to_string(holder.file()).unwrap(), file);
            let rows = holder.r.store().editor_writes().unwrap();
            let ack = rows[0].acknowledged.as_ref().unwrap();
            assert_eq!(ack.logical, latest);
            assert_eq!(ack.buffer, revision(latest.as_bytes()));
            assert_eq!(rows[0].disk.as_deref(), Some(file));
            assert_eq!(rows[0].steps.len(), 1);
            assert_eq!(holder.publication(w2), Some(PublishState::Publishing));
            // The first editor is disconnected. Its delayed save still writes the path.
            fs::rename(pending_save, holder.file()).unwrap();
            holder.observe();
            peer.drive();
            holder.drive();
            assert_eq!(fs::read_to_string(holder.file()).unwrap(), first);
            let remote = peer.r.store().record(&RID).unwrap().unwrap().doc;
            let merged = latest.replace("red", "blue");
            assert_eq!(remote, merged);
            let mut buffer = latest;
            save_file(&mut peer, &mut holder, &buffer);
            answer_requests(&mut holder, &mut buffer);
            save_file(&mut peer, &mut holder, &buffer);
            assert_eq!(buffer, merged);
            assert_eq!(fs::read_to_string(peer.file()).unwrap(), merged);
            assert_eq!(fs::read_to_string(holder.file()).unwrap(), merged);
        }

        fn clean(n: &mut Node, buf: &str) {
            n.r.fence_report(
                n.s,
                vec![FenceEditor {
                    path: PATH.into(),
                    dirty: false,
                    buffer: revision(buf.as_bytes()),
                }],
            )
            .unwrap();
        }
        const OLD: &str = "---\ncolor: red\n---\napple";
        const BOTH: &str = "---\ncolor: blue\n---\npear";
        const MIXED: &str = "---\ncolor: red\n---\npear";

        #[test]
        fn a_clean_mixed_save_reoffers_the_missing_field_in_either_order() {
            for report_first in [false, true] {
                let (_svc, mut a, mut b) = open_pair("h-order", OLD);
                let m = acknowledge_change(&mut a, &mut b, OLD, BOTH);
                b.advance(2_000);
                fs::write(b.file(), MIXED).unwrap();
                if report_first {
                    clean(&mut b, MIXED);
                }
                observe_pair(&mut a, &mut b);
                if !report_first {
                    clean(&mut b, MIXED);
                }
                let mut buffer = MIXED.to_string();
                answer_requests(&mut b, &mut buffer);
                if buffer != MIXED {
                    save_file(&mut a, &mut b, &buffer);
                    clean(&mut b, &buffer);
                }
                b.advance(300_001);
                b.observe();
                assert_eq!(buffer, BOTH);
                assert_eq!(b.publication(m), Some(PublishState::Published));
            }
        }

        #[test]
        fn taking_the_peers_text_after_an_outside_unlink_restores_the_file_and_publishes() {
            let (_s, mut a, mut b) = open_pair("unlink-pending", "A");
            let m = acknowledge_change(&mut a, &mut b, "A", "B");
            unlink_open_file(&mut a, &mut b);
            let hold = b.r.store().hold(&RID).unwrap().unwrap();
            assert!(!b.file().exists());
            assert_eq!(b.publication(m), Some(PublishState::Publishing));
            b.r.resolve_hold(b.s, hold.id, r::api::HoldResolution::TakeTheirs)
                .unwrap();
            observe_pair(&mut a, &mut b);
            assert_eq!(fs::read(b.file()).unwrap(), b"B");
            assert_eq!(b.publication(m), Some(PublishState::Published));
        }

        #[test]
        fn typing_on_the_acknowledged_body_publishes_both_writes_without_a_hold() {
            let (_s, mut a, mut b) = open_pair("prefix-edit", OLD);
            let head_only = OLD.replace("red", "blue");
            let one = a.change(Some(OLD), &head_only).mutation;
            a.drive();
            b.drive();
            let (cb, _) = b.callback();
            b.r.fence_result(b.s, cb, FenceResult::Failed).unwrap();
            let two = a.change(Some(&head_only), BOTH).mutation;
            a.drive();
            b.drive();
            b.report(b.s, OLD).unwrap();
            let (cb, req) = b.callback();
            assert_eq!(req.expected, revision(BOTH.as_bytes()));
            b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
            let typed = format!("{BOTH} with cream");
            save_file(&mut a, &mut b, &typed);
            clean(&mut b, &typed);
            assert!(b.r.store().hold(&RID).unwrap().is_none());
            assert_eq!(b.publication(one), Some(PublishState::Published));
            assert_eq!(a.r.store().record(&RID).unwrap().unwrap().doc, typed);
            assert_eq!(b.publication(two), Some(PublishState::Published));
        }

        #[test]
        fn a_matching_body_receipt_does_not_turn_a_peers_field_into_typing() {
            let original = "---\nstate: old\ntitle: X\n---\napple";
            let first = original.replace("apple", "pear");
            let delivered = first.replace("old", "new");
            let (_s, mut a, mut b) = open_pair("field-reversal", original);
            a.change(Some(original), &first);
            a.drive();
            b.drive();
            let (cb, _) = b.callback();
            b.r.fence_result(b.s, cb, FenceResult::Failed).unwrap();
            a.change(Some(&first), &delivered);
            a.drive();
            b.drive();
            b.report(b.s, original).unwrap();
            let (cb, req) = b.callback();
            assert_eq!(req.expected, revision(delivered.as_bytes()));
            b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
            let reverted = a.change(Some(&delivered), &first).mutation;
            a.drive();
            b.drive();
            let typed = delivered.replace("title: X", "title: typed");
            let expected = first.replace("title: X", "title: typed");
            save_file(&mut a, &mut b, &typed);
            assert_eq!(a.r.store().record(&RID).unwrap().unwrap().doc, expected);
            assert_eq!(b.publication(reverted), Some(PublishState::Publishing));
        }

        #[test]
        fn a_dirty_or_stale_clean_report_cannot_confirm_the_file() {
            let (_s, mut a, mut b) = open_pair("stale-clean", "A");
            let m = acknowledge_change(&mut a, &mut b, "A", "B");
            a.change(Some("B"), "C");
            a.drive();
            b.drive();
            b.report(b.s, "A").unwrap();
            b.no_callback();
            clean(&mut b, "different buffer");
            b.no_callback();
            b.advance(2000);
            fs::write(b.file(), "B").unwrap();
            clean(&mut b, "A"); // old clean report arrives while the physical file has changed
            b.no_callback();
            assert_eq!(b.publication(m), Some(PublishState::Publishing));
            observe_pair(&mut a, &mut b);
            let (cb, req) = b.callback();
            assert_eq!((req.base, req.expected), (revision(b"B"), revision(b"C")));
            b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
            save_file(&mut a, &mut b, "C");
            assert_eq!(b.publication(m), Some(PublishState::Published));
        }

        #[test]
        fn a_clean_properties_save_allows_the_next_change_in_either_order() {
            let original = "---\nstate: old\ntitle: X\n---\napple";
            let delivered = original.replace("old", "blue");
            let typed = delivered.replace("title: X", "title: typed");
            let latest = typed.replace("blue", "green");
            for early in [false, true] {
                let (_s, mut a, mut b) = open_pair("clean-independent", original);
                let first = acknowledge_change(&mut a, &mut b, original, &delivered);
                b.report(b.s, &typed).unwrap(); // editor is dirty; typing leaves the delivered field intact
                b.advance(2000);
                fs::write(b.file(), &typed).unwrap();
                if early {
                    clean(&mut b, &typed);
                }
                observe_pair(&mut a, &mut b);
                if !early {
                    clean(&mut b, &typed);
                }
                let mut buf = typed.clone();
                answer_requests(&mut b, &mut buf);
                assert_eq!(b.publication(first), Some(PublishState::Published));
                assert_eq!(a.r.store().record(&RID).unwrap().unwrap().doc, typed);
                let next = a.change(Some(&typed), &latest).mutation;
                a.drive();
                b.drive();
                answer_requests(&mut b, &mut buf);
                if buf != typed {
                    save_file(&mut a, &mut b, &buf);
                    clean(&mut b, &buf);
                }
                b.advance(300001);
                observe_pair(&mut a, &mut b);
                assert_eq!(buf, latest);
                assert_eq!(b.publication(next), Some(PublishState::Published));
            }
        }

        #[test]
        fn typing_on_the_old_file_is_captured_once_while_a_delivery_is_unsaved() {
            let (_s, mut a, mut b) = open_pair("no-delivered", OLD);
            let first = OLD.replace("red", "blue");
            let next = OLD.replace("red", "green");
            let m = acknowledge_change(&mut a, &mut b, OLD, &first);
            let last = a.change(Some(&first), &next).mutation;
            a.drive();
            b.drive();
            b.no_callback();
            let seq = a.r.head().seq;
            let stale = format!("{OLD} typing");
            save_file(&mut a, &mut b, &stale);
            b.report(b.s, &first).unwrap();
            b.no_callback();
            assert_eq!(b.publication(m), Some(PublishState::Publishing));
            assert_eq!(b.r.head().seq, seq + 1);
            save_file(&mut a, &mut b, &first);
            let mut buf = first;
            answer_requests(&mut b, &mut buf);
            let expected = format!("{next} typing");
            assert_eq!(buf, expected);
            save_file(&mut a, &mut b, &buf);
            clean(&mut b, &buf);
            for n in [&a, &b] {
                assert_eq!(n.r.store().record(&RID).unwrap().unwrap().doc, expected);
                assert_eq!(fs::read_to_string(n.file()).unwrap(), expected);
                assert!(n.r.store().hold(&RID).unwrap().is_none());
                assert_eq!(n.r.head().seq, seq + 1);
            }
            assert_eq!(b.publication(last), Some(PublishState::Published));
        }

        #[test]
        fn a_newer_report_withdraws_clean_confirmation_before_the_file_is_read() {
            for dirty in [false, true] {
                let (_svc, mut peer, mut holder) = open_pair("withdraw-clean", OLD);
                acknowledge_change(&mut peer, &mut holder, OLD, BOTH);
                fs::write(holder.file(), MIXED).unwrap();
                clean(&mut holder, MIXED);
                if dirty {
                    holder.report(holder.s, MIXED).unwrap();
                } else {
                    clean(&mut holder, BOTH);
                }
                observe_pair(&mut peer, &mut holder);
                holder.no_callback();
                assert!(
                    holder.r.store().editor_writes().unwrap()[0]
                        .acknowledged
                        .is_some()
                );
                clean(&mut holder, MIXED);
                // The person typed after that report. The fresh request is
                // based on MIXED, so an ordinary retry preserves the addition.
                let mut typed = format!("{MIXED}!");
                answer_requests(&mut holder, &mut typed);
                assert_eq!(typed, format!("{BOTH}!"));
                save_file(&mut peer, &mut holder, &typed);
                assert_eq!(peer.r.store().record(&RID).unwrap().unwrap().doc, typed);
            }
        }

        #[test]
        fn the_exact_merged_buffer_identifies_its_edit_even_when_no_source_piece_matches() {
            let initial = "---\nstate: old\ntitle: X\n---\napple";
            let blue = initial.replace("old", "blue");
            let green = initial.replace("old", "green");
            let (_svc, mut peer, mut holder) = open_pair("merged-hash", initial);
            let first = peer.change(Some(initial), &blue).mutation;
            peer.drive();
            holder.drive();
            let mut buffer = initial.replace("title: X", "title: typed");
            answer_requests(&mut holder, &mut buffer);
            assert_eq!(buffer, blue.replace("title: X", "title: typed"));
            let next = peer.change(Some(&blue), &green).mutation;
            peer.drive();
            holder.drive();
            holder.no_callback();
            save_file(&mut peer, &mut holder, &buffer);
            let wanted = green.replace("title: X", "title: typed");
            assert_eq!(peer.r.store().record(&RID).unwrap().unwrap().doc, wanted);
            assert_eq!(holder.publication(next), Some(PublishState::Publishing));
            answer_requests(&mut holder, &mut buffer);
            assert_eq!(buffer, wanted);
            save_file(&mut peer, &mut holder, &buffer);
            for m in [first, next] {
                assert_eq!(holder.publication(m), Some(PublishState::Published));
            }
        }

        #[test]
        fn a_clean_report_before_a_retry_applies_cannot_confirm_the_later_acknowledgement() {
            let initial = "---\nstate: old\n---\nbody";
            let blue = initial.replace("old", "blue");
            let green = blue.replace("blue", "green");
            let typed = format!("{initial}!");
            let accepted = format!("{blue}!");
            let (_svc, mut peer, mut holder) = open_pair("clean-before-applied", initial);
            peer.change(Some(initial), &blue);
            peer.drive();
            holder.drive();
            let (id, _) = holder.callback();
            holder
                .r
                .fence_result(holder.s, id, FenceResult::BufferChanged(typed.clone()))
                .unwrap();
            let (id, req) = holder.callback();
            assert_eq!(req.base, revision(typed.as_bytes()));
            assert_eq!(req.expected, revision(accepted.as_bytes()));
            // The editor saves X before it receives the retry; the watcher
            // delivers that save only after the editor has accepted blue + X.
            fs::write(holder.file(), &typed).unwrap();
            clean(&mut holder, &typed);
            holder
                .r
                .fence_result(holder.s, id, FenceResult::Applied)
                .unwrap();
            peer.change(Some(&blue), &green);
            peer.drive();
            holder.drive();
            assert!(
                holder.r.store().editor_writes().unwrap()[0]
                    .acknowledged
                    .is_some()
            );
            holder.no_callback();
            observe_pair(&mut peer, &mut holder);
            let pending = holder.r.take_pushes();
            assert!(
                !pending
                    .iter()
                    .any(|(_, p)| matches!(p, Push::FenceApply { .. })),
                "after observing X, before saving the acknowledged buffer: {pending:?}"
            );
            save_file(&mut peer, &mut holder, &accepted);
            let mut buffer = accepted;
            answer_requests(&mut holder, &mut buffer);
            assert_eq!(buffer, format!("{green}!"));
        }

        #[test]
        fn a_clean_report_can_be_confirmed_by_a_later_reread_of_the_known_text() {
            let (_svc, mut peer, mut holder) = open_pair("confirm-reread", "A");
            acknowledge_change(&mut peer, &mut holder, "A", "B");
            fs::write(holder.file(), "X").unwrap();
            clean(&mut holder, "A");
            holder.no_callback();
            fs::write(holder.file(), "A").unwrap();
            let read = holder.r.store_mut().observe_editor_file(PATH).unwrap();
            holder.r.ingest(read);
            let (_, request) = holder.callback();
            assert_eq!(
                (request.base, request.expected),
                (revision(b"A"), revision(b"B"))
            );
        }

        #[test]
        fn rereading_the_logical_target_waits_for_the_typing_in_its_acknowledged_buffer() {
            let (_svc, mut peer, mut holder) = open_pair("reread-with-unsaved-typing", "A");
            peer.change(Some("A"), "B");
            peer.drive();
            holder.drive();
            let (id, _) = holder.callback();
            holder
                .r
                .fence_result(holder.s, id, FenceResult::Failed)
                .unwrap();
            peer.change(Some("B"), "A");
            peer.drive();
            holder.drive();
            holder.report(holder.s, "A!").unwrap();
            let mut buffer = "A!".to_string();
            answer_requests(&mut holder, &mut buffer);
            assert_eq!(buffer, "A!");
            let read = holder.r.store_mut().observe_editor_file(PATH).unwrap();
            holder.r.ingest(read);
            assert_eq!(
                holder.r.store().editor_writes().unwrap()[0]
                    .acknowledged
                    .as_ref()
                    .unwrap()
                    .buffer,
                revision(b"A!")
            );
            save_file(&mut peer, &mut holder, &buffer);
            assert_eq!(peer.r.store().record(&RID).unwrap().unwrap().doc, "A!");
        }

        #[test]
        fn saving_an_expired_target_adds_no_duplicate_external_edit() {
            let (_svc, mut peer, mut holder) = open_pair("expired-target-capture", "A");
            let m = peer.change(Some("A"), "B").mutation;
            peer.drive();
            holder.drive();
            let (id, _) = holder.callback();
            holder
                .r
                .fence_result(holder.s, id, FenceResult::Failed)
                .unwrap();
            holder.advance(300_001);
            let seq = peer.r.head().seq;
            save_file(&mut peer, &mut holder, "B");
            assert_eq!(peer.r.head().seq, seq);
            assert_eq!(holder.r.head().seq, seq);
            assert_eq!(holder.publication(m), Some(PublishState::NotPublished));
            assert!(holder.r.store().editor_writes().unwrap().is_empty());
        }

        fn reported_editor(s: &str, dirty: bool) -> FenceEditor {
            FenceEditor {
                path: PATH.into(),
                buffer: revision(s.as_bytes()),
                dirty,
            }
        }

        fn record_text(n: &Node) -> Option<String> {
            n.r.store().record(&RID).unwrap().map(|r| r.doc)
        }

        fn ack_pending(n: &Node) -> bool {
            n.r.store()
                .editor_writes()
                .unwrap()
                .iter()
                .any(|r| r.acknowledged.is_some())
        }

        const ORIGINAL_HEADER_NOTE: &str = "---\nstate: old\ntitle: X\n---\nbody";

        fn assert_note_on_both_replicas(peer: &Node, holder: &Node, expected: &str) {
            for node in [peer, holder] {
                assert_eq!(record_text(node).as_deref(), Some(expected));
                assert_eq!(fs::read_to_string(node.file()).unwrap(), expected);
                assert!(node.r.store().hold(&RID).unwrap().is_none());
                assert!(node.r.store().conflicts(Some(&RID)).unwrap().is_empty());
            }
        }

        fn outside_save_repeats_blue(later_state: &str) {
            let (_svc, mut peer, mut holder) = open_pair(later_state, ORIGINAL_HEADER_NOTE);
            let blue = ORIGINAL_HEADER_NOTE.replace("old", "blue");
            let first = acknowledge_change(&mut peer, &mut holder, ORIGINAL_HEADER_NOTE, &blue);
            let later = ORIGINAL_HEADER_NOTE.replace("old", later_state);
            let second = peer.change(Some(&blue), &later).mutation;
            peer.drive();
            holder.drive();
            holder.no_callback();
            assert!(ack_pending(&holder));

            // §14 attributes a save containing the delivery to the acknowledged buffer.
            // A second writer can produce identical bytes by editing the still-old file.
            let outside_base = fs::read_to_string(holder.file()).unwrap();
            assert_eq!(outside_base, ORIGINAL_HEADER_NOTE);
            let outside = outside_base.replace("old", "blue").replace("X", "typed");
            fs::write(holder.file(), outside).unwrap();
            let mut reloaded = fs::read_to_string(holder.file()).unwrap();
            clean(&mut holder, &reloaded);
            observe_pair(&mut peer, &mut holder);
            assert!(holder.r.store().hold(&RID).unwrap().is_none());
            answer_requests(&mut holder, &mut reloaded);
            let expected = later.replace("X", "typed");
            assert_eq!(reloaded, expected);
            save_file(&mut peer, &mut holder, &reloaded);
            assert_note_on_both_replicas(&peer, &holder, &expected);
            for receipt in [first, second] {
                assert_eq!(holder.publication(receipt), Some(PublishState::Published));
            }
        }

        #[test]
        fn an_outside_save_that_repeats_the_delivered_change_is_read_as_the_editors_save() {
            outside_save_repeats_blue("old");
        }

        #[test]
        fn an_outside_save_repeating_the_delivery_preserves_a_third_peer_value_without_conflict() {
            outside_save_repeats_blue("green");
        }

        #[test]
        fn a_previous_holders_delayed_save_is_attributed_to_the_new_holders_delivery() {
            let (_svc, mut peer, mut holder) =
                open_pair("former-holder-save", ORIGINAL_HEADER_NOTE);
            let file = fs::read_to_string(holder.file()).unwrap();
            let pending_save = file.replace("old", "blue").replace("X", "typed");
            holder.report(holder.s, &pending_save).unwrap();
            holder.r.close(holder.s);

            holder.s = session(&mut holder.r);
            clean(&mut holder, &file);
            let blue = file.replace("old", "blue");
            acknowledge_change(&mut peer, &mut holder, &file, &blue);
            peer.change(Some(&blue), &file);
            peer.drive();
            holder.drive();
            holder.no_callback();
            assert!(ack_pending(&holder));
            assert_eq!(fs::read_to_string(holder.file()).unwrap(), file);

            holder.advance(500);
            save_file(&mut peer, &mut holder, &pending_save);
            let expected = file.replace("X", "typed");
            assert_eq!(record_text(&peer).as_deref(), Some(expected.as_str()));
            assert_eq!(fs::read_to_string(holder.file()).unwrap(), pending_save);
            holder.r.close(holder.s);
            holder.advance(5_001);
            observe_pair(&mut peer, &mut holder);
            assert_note_on_both_replicas(&peer, &holder, &expected);
        }

        #[test]
        fn typing_in_the_changed_header_does_not_undo_a_later_peer_edit() {
            let base = "---\nstate: old\ntitle: X\n---\nbody";
            let accepted = base.replace("old", "blue");
            let typed = accepted.replace("title: X", "title: typed");
            let expected = base.replace("title: X", "title: typed");
            let (_svc, mut a, mut b) = open_pair("header", base);
            clean(&mut b, base);
            let first = acknowledge_change(&mut a, &mut b, base, &accepted);
            b.report(b.s, &accepted).unwrap();
            let later = a.change(Some(&accepted), base).mutation;
            a.drive();
            b.drive();
            b.no_callback();
            b.advance(2000);
            fs::write(b.file(), &typed).unwrap();
            clean(&mut b, &typed);
            observe_pair(&mut a, &mut b);
            let peer = a.r.store().record(&RID).unwrap().unwrap().doc;

            assert_eq!(peer, expected);
            // No complete header has shown either target yet.
            assert_eq!(b.publication(first), Some(PublishState::Publishing));
            assert_eq!(b.publication(later), Some(PublishState::Publishing));
        }

        #[test]
        fn last_report_for_a_path_controls_confirmation_inside_one_report_or_separate_calls() {
            for same in [false, true] {
                for dirty in [false, true] {
                    let (_svc, mut a, mut b) = open_pair(&format!("rapid-{same}-{dirty}"), OLD);
                    acknowledge_change(&mut a, &mut b, OLD, BOTH);
                    fs::write(b.file(), MIXED).unwrap();
                    let latest = if dirty {
                        reported_editor(MIXED, true)
                    } else {
                        reported_editor(BOTH, false)
                    };
                    if same {
                        b.r.fence_report(b.s, vec![reported_editor(MIXED, false), latest])
                            .unwrap();
                    } else {
                        clean(&mut b, MIXED);
                        b.r.fence_report(b.s, vec![latest]).unwrap();
                    }
                    observe_pair(&mut a, &mut b);
                    b.no_callback();
                    assert!(ack_pending(&b));
                    if same {
                        // Same physical file and same stored disk text: only the last duplicate counts.
                        b.r.fence_report(
                            b.s,
                            vec![reported_editor(MIXED, false), reported_editor(MIXED, true)],
                        )
                        .unwrap();
                        assert!(ack_pending(&b));
                        b.no_callback();
                    }
                    clean(&mut b, MIXED);
                    let mut buf = MIXED.to_string();
                    answer_requests(&mut b, &mut buf);
                    assert_eq!(buf, BOTH);
                }
            }
        }

        #[test]
        fn same_header_typing_after_a_buffer_changed_retry_cannot_publish_an_unseen_header() {
            let base = "---\nstate: old\ntitle: X\n---\nbody";
            let blue = base.replace("old", "blue");
            let before = base.replace("title: X", "title: draft");
            let delivered = blue.replace("title: X", "title: draft");
            let saved = delivered.replace("draft", "final");
            let peer_target = base.replace("title: X", "title: final");
            let (_s, mut a, mut b) = open_pair("retry-receipt", base);
            a.change(Some(base), &blue);
            a.drive();
            b.drive();
            let (cb, _) = b.callback();
            b.r.fence_result(b.s, cb, FenceResult::BufferChanged(before.clone()))
                .unwrap();
            let (cb, req) = b.callback();
            assert_eq!(req.expected, revision(delivered.as_bytes()));
            b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
            let last = a.change(Some(&blue), &peer_target).mutation;
            a.drive();
            b.drive();
            b.report(b.s, &saved).unwrap();
            b.advance(2000);
            fs::write(b.file(), &saved).unwrap();
            clean(&mut b, &saved);
            observe_pair(&mut a, &mut b);

            assert_eq!(b.publication(last), Some(PublishState::Publishing));
            assert_eq!(record_text(&a), Some(peer_target));
        }

        #[test]
        fn a_saved_merged_header_and_new_body_typing_preserve_the_peers_reversal() {
            merged_header_case(false)
        }

        #[test]
        fn a_matched_retry_prefix_cannot_publish_a_header_never_on_the_holder() {
            merged_header_case(true)
        }

        fn merged_header_case(peer_sets_title: bool) {
            let base = "---\nstate: old\ntitle: X\n---\nbody";
            let blue = base.replace("old", "blue");
            let draft = base.replace("title: X", "title: draft");
            let merged = blue.replace("title: X", "title: draft");
            let (_svc, mut a, mut b) = open_pair(&format!("merged-prefix-{peer_sets_title}"), base);
            b.report(b.s, &draft).unwrap();
            let m = a.change(Some(base), &blue).mutation;
            a.drive();
            b.drive();
            let (id, req) = b.callback();
            assert_eq!(req.base, revision(base.as_bytes()));
            b.r.fence_result(b.s, id, FenceResult::BufferChanged(draft.clone()))
                .unwrap();
            let (id, req) = b.callback();
            assert_eq!(req.expected, revision(merged.as_bytes()));
            b.r.fence_result(b.s, id, FenceResult::Applied).unwrap();
            let requested = if peer_sets_title { &draft } else { base };
            let next = a.change(Some(&blue), requested).mutation;
            a.drive();
            b.drive();
            b.no_callback();
            let saved = format!("{merged}!");
            let expected = format!("{draft}!");
            let row = b.r.store().editor_writes().unwrap().pop().unwrap();

            assert_eq!(row.published_prefix(Some(&saved)), 1);
            b.advance(2000);
            fs::write(b.file(), &saved).unwrap();
            clean(&mut b, &saved);
            observe_pair(&mut a, &mut b);

            assert_eq!(record_text(&a), Some(expected.clone()));
            assert_eq!(b.publication(m), Some(PublishState::Published));
            assert_eq!(b.publication(next), Some(PublishState::Publishing));
            let mut buf = saved;
            answer_requests(&mut b, &mut buf);
            assert_eq!(buf, expected);
            save_file(&mut a, &mut b, &buf);
            clean(&mut b, &buf);
            assert_eq!(b.publication(next), Some(PublishState::Published));
        }

        #[test]
        fn a_second_open_documents_clean_hash_cannot_confirm_the_dirty_document() {
            let (_svc, mut a, mut b) = open_pair("two-paths", OLD);
            a.op(Op::Create(Create {
                id: B16([97; 16]),
                path: Some("a.md".into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline(MIXED.into())),
            }));
            a.drive();
            b.drive();
            let other = || FenceEditor {
                path: "a.md".into(),
                buffer: revision(MIXED.as_bytes()),
                dirty: false,
            };
            b.r.fence_report(b.s, vec![other(), reported_editor(OLD, false)])
                .unwrap();
            let m = acknowledge_change(&mut a, &mut b, OLD, BOTH);
            fs::write(b.file(), MIXED).unwrap();
            b.r.fence_report(b.s, vec![other(), reported_editor(MIXED, true)])
                .unwrap();
            observe_pair(&mut a, &mut b);
            b.no_callback();
            assert!(ack_pending(&b));
            b.r.fence_report(b.s, vec![other(), reported_editor(MIXED, false)])
                .unwrap();
            let mut buf = MIXED.to_string();
            answer_requests(&mut b, &mut buf);
            assert_eq!(buf, BOTH);
            save_file(&mut a, &mut b, &buf);
            assert_eq!(b.publication(m), Some(PublishState::Published));
        }

        #[test]
        fn clean_report_for_old_file_cannot_confirm_absent_or_binary_live_file() {
            for absent in [true, false] {
                let (_svc, mut a, mut b) = open_pair(&format!("live-kind-{absent}"), "A");
                acknowledge_change(&mut a, &mut b, "A", "B");
                a.change(Some("B"), "C");
                a.drive();
                b.drive();
                // A delayed report for A arrives after its path was removed or replaced.
                if absent {
                    fs::remove_file(b.file()).unwrap()
                } else {
                    fs::write(b.file(), [0xff]).unwrap()
                }
                clean(&mut b, "A");
                b.no_callback();
                assert!(ack_pending(&b));
            }
        }

        #[test]
        fn keeping_an_unlink_after_an_unsaved_delivery_deletes_the_record_on_both_replicas() {
            let (_svc, mut peer, mut holder) = open_pair("keep-unlink", "A");
            acknowledge_change(&mut peer, &mut holder, "A", "B");
            unlink_open_file(&mut peer, &mut holder);
            assert!(holder.r.store().hold(&RID).unwrap().is_some());
            assert!(holder.r.store().disk_revision(PATH).is_none());
            holder
                .r
                .resolve_hold(holder.s, RID, r::api::HoldResolution::KeepMine)
                .unwrap();
            observe_pair(&mut peer, &mut holder);
            for n in [&peer, &holder] {
                assert_eq!(record_text(n), None);
                assert!(!n.file().exists());
                assert!(n.r.store().hold(&RID).unwrap().is_none());
            }
        }

        #[test]
        fn a_clean_report_confirms_an_acknowledgement_when_a_held_file_becomes_text_again() {
            let (_svc, mut peer, mut holder) = open_pair("held-reverified", "original");
            acknowledge_change(&mut peer, &mut holder, "original", "remote");
            save_file(&mut peer, &mut holder, "conflicting local text");
            assert!(holder.r.store().hold(&RID).unwrap().is_some());
            assert!(ack_pending(&holder));
            fs::write(holder.file(), [0xff]).unwrap();
            observe_pair(&mut peer, &mut holder);
            assert_eq!(holder.r.store().editor_writes().unwrap()[0].disk, None);
            let restored = "new local text";
            fs::write(holder.file(), restored).unwrap();
            clean(&mut holder, restored);
            assert!(ack_pending(&holder));
            observe_pair(&mut peer, &mut holder);
            let row = holder.r.store().editor_writes().unwrap().pop().unwrap();
            assert_eq!(row.disk.as_deref(), Some(restored));
            assert!(row.acknowledged.is_none());
            assert!(holder.r.store().hold(&RID).unwrap().is_some());
        }

        #[test]
        fn retained_bytes_in_an_unlink_hold_survive_keep_mine_on_an_absent_path() {
            use std::io::Write;
            let (svc, mut peer, mut holder) = open_pair("retained-mine", "A");
            holder.r.fence_report(holder.s, vec![]).unwrap();
            let mut previous = fs::OpenOptions::new()
                .append(true)
                .open(holder.file())
                .unwrap();
            peer.change(Some("A"), "B");
            peer.drive();
            holder.drive();
            assert_eq!(fs::read_to_string(holder.file()).unwrap(), "B");
            holder.report(holder.s, "B").unwrap();
            acknowledge_change(&mut peer, &mut holder, "B", "C");
            unlink_open_file(&mut peer, &mut holder);
            assert!(holder.r.store().hold(&RID).unwrap().is_some());
            assert!(holder.r.store().disk_revision(PATH).is_none());
            previous.write_all(b" saved late").unwrap();
            drop(previous);
            let (dir, now) = (holder.dir.clone(), holder.now.clone());
            drop(holder);
            let mut holder = reopen(&svc, dir, 2, now);
            observe_pair(&mut peer, &mut holder);
            let mine = holder.r.store().hold(&RID).unwrap().unwrap().mine;
            assert_eq!(mine, w::snapshot::TextOrBlob::Text("A saved late".into()));
            assert!(holder.r.store().disk_revision(PATH).is_none());
            holder
                .r
                .resolve_hold(holder.s, RID, r::api::HoldResolution::KeepMine)
                .unwrap();
            observe_pair(&mut peer, &mut holder);
            for n in [&peer, &holder] {
                assert_eq!(record_text(n).as_deref(), Some("A saved late"));
                assert_eq!(fs::read_to_string(n.file()).unwrap(), "A saved late");
                assert!(n.r.store().hold(&RID).unwrap().is_none());
            }
        }

        #[test]
        fn ordinary_keep_mine_syncs_the_difference_between_an_unlink_and_an_empty_note() {
            for local in [None, Some("")] {
                let (_svc, mut peer, mut holder) = open_pair("ordinary-keep-mine", "A");
                holder.r.fence_report(holder.s, vec![]).unwrap();
                peer.change(Some("A"), "B");
                peer.drive();
                match local {
                    None => fs::remove_file(holder.file()).unwrap(),
                    Some(text) => fs::write(holder.file(), text).unwrap(),
                }
                // Capture the local change against A before receiving the peer's B.
                for _ in 0..6 {
                    holder.now.0.set(holder.now.0.get() + 2000);
                    holder.r.store_mut().request_rescan();
                    holder.r.observe(None).unwrap();
                    holder.r.tick();
                }
                holder.drive();
                observe_pair(&mut peer, &mut holder);
                assert!(holder.r.store().hold(&RID).unwrap().is_some());
                assert_eq!(
                    holder.r.store().disk_revision(PATH),
                    local.map(|s| revision(s.as_bytes()))
                );
                holder
                    .r
                    .resolve_hold(holder.s, RID, r::api::HoldResolution::KeepMine)
                    .unwrap();
                observe_pair(&mut peer, &mut holder);
                for n in [&peer, &holder] {
                    assert_eq!(record_text(n).as_deref(), local);
                    assert_eq!(fs::read_to_string(n.file()).ok().as_deref(), local);
                    assert!(n.r.store().hold(&RID).unwrap().is_none());
                }
            }
        }
    }
}
