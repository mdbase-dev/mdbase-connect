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
    #[derive(Clone)]
    struct Now(Rc<Cell<u64>>);
    impl mdbn_core::host::Clock for Now {
        fn now_ms(&self) -> u64 {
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
        reopen(svc, dir, n, Now(Rc::new(Cell::new(1700000000000))))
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
        let (_, second) = a.callback();
        assert_eq!(second.expected, revision(b"A"));
        // Delayed save of the first acknowledged buffer, before second is applied.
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
        let pushes = b.r.take_pushes();
        let ask=pushes.iter().any(|(_,p)|matches!(p,Push::FenceApply{apply,..} if apply.base==revision(b"B") && apply.expected==revision(b"A")));
        if !ask {
            fs::write(b.file(), "B").unwrap();
            b.observe();
            b.drive();
            a.drive();
        }
        assert!(
            ask,
            "snapshot never corrected the acknowledged buffer B; record on peer after delayed save = {:?}",
            a.r.store().record(&RID).unwrap().unwrap().doc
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
            assert_ne!(b.publication(reversal), Some(PublishState::Published));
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
    fn reclaim_after_expiry_recovers_typing_and_a_matching_logical_buffer_applies_directly() {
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
            let (cb, ask) = b.callback();
            assert_eq!(ask.base, revision(logical.as_bytes()));
            assert_eq!(ask.expected, revision(next.as_bytes()));
            let cb = if typed {
                b.r.fence_result(b.s, cb, FenceResult::BufferChanged(ack))
                    .unwrap();
                let (cb, retry) = b.callback();
                assert_eq!(
                    retry.base,
                    revision(format!("{logical}{suffix}").as_bytes())
                );
                assert_eq!(
                    retry.expected,
                    revision(format!("{next}{suffix}").as_bytes())
                );
                cb
            } else {
                cb
            };
            b.r.fence_result(b.s, cb, FenceResult::Applied).unwrap();
            b.no_callback();
            let seq = b.r.head().seq;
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
}
