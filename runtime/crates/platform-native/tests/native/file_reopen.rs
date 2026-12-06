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
        mod room_file {
            use super::*;
            use r::replica::ROOM_FILE_RECLAIM_MS;

            const OLD: &str = "---\nstatus: old\n---\nbase";
            const HEADER: &str = "---\nstatus: new\n---\nbase";
            const AHEAD: &str = "---\nstatus: old\n---\ntyping";
            const BOTH: &str = "---\nstatus: new\n---\ntyping";

            fn checkpoint(n: &mut Node, from: &str, to: &str) -> B16 {
                // Model actual typing edits, including insertions at either end.
                let before: Vec<_> = from.chars().collect();
                let after: Vec<_> = to.chars().collect();
                let start = before
                    .iter()
                    .zip(&after)
                    .take_while(|(a, b)| a == b)
                    .count();
                let suffix = before[start..]
                    .iter()
                    .rev()
                    .zip(after[start..].iter().rev())
                    .take_while(|(a, b)| a == b)
                    .count();
                let u = w::intent::Update {
                    id: RID,
                    patch: None,
                    unset: None,
                    add: None,
                    remove: None,
                    body: None,
                    body_base: Some(revision(from.as_bytes())),
                    body_base_text: None,
                    base: None,
                    body_edits: Some(vec![w::intent::BodyEdit {
                        start: start as u64,
                        end: (before.len() - suffix) as u64,
                        insert: after[start..after.len() - suffix].iter().collect(),
                    }]),
                    if_revision: Some(n.r.store().record(&RID).unwrap().unwrap().revision),
                    update_refs: None,
                };
                n.r.submit(
                    n.s,
                    SubmitParams {
                        ops: vec![Op::Update(u)],
                        room: Some(w::common::Bytes(vec![7])),
                        wait: None,
                        mutation_id: None,
                        conflict_mode: None,
                        timezone: None,
                        allow_partial: None,
                        mutation_ids: None,
                        dry_run: None,
                        include: None,
                        validation: None,
                        source: None,
                    },
                )
                .unwrap()
                .remove(0)
                .mutation
            }

            fn observe_now(h: &mut Node) {
                let read = h.r.store_mut().observe_editor_file(PATH).unwrap();
                h.r.ingest(read);
            }

            #[test]
            fn regression_stale_autosave_must_not_erase_peer_keystroke() {
                let (_, mut p, mut h) = bound("red-stale");
                p.r.room_join(p.s, RID).unwrap();
                checkpoint(&mut p, "base", "bas");
                p.drive();
                h.drive();
                fs::write(h.file(), OLD.replace("base", "bas")).unwrap();
                checkpoint(&mut p, "bas", "base");
                p.drive();
                h.drive();
                observe_now(&mut h);
                h.r.fence_report(h.s, vec![]).unwrap();
                h.drive();
                p.drive();
                assert_eq!(record_text(&p).as_deref(), Some(OLD));
            }

            #[test]
            fn regression_stale_autosave_must_not_publish_typed_suffix_twice_after_restart() {
                let (svc, mut p, mut h) = bound("red-restart");
                p.r.room_join(p.s, RID).unwrap();
                checkpoint(&mut p, "base", "base first");
                p.drive();
                h.drive();
                fs::write(h.file(), OLD.replace("base", "base first")).unwrap();
                checkpoint(&mut p, "base first", "base first second");
                p.drive();
                h.drive();
                observe_now(&mut h);
                let seq = p.r.head().seq;
                let (dir, now) = (h.dir.clone(), h.now.clone());
                drop(h);
                let mut h = reopen(&svc, dir, 2, now);
                h.advance(ROOM_FILE_RECLAIM_MS);
                p.drive();
                assert_eq!(p.r.head().seq, seq);
            }

            #[test]
            fn regression_rejected_body_must_not_block_verified_header() {
                let (_, mut p, mut h) = bound("red-rejected");
                p.r.room_join(p.s, RID).unwrap();
                let mine = checkpoint(&mut h, "base", "typing");
                fs::write(h.file(), AHEAD).unwrap();
                observe_now(&mut h);
                checkpoint(&mut p, "base", "other");
                p.drive();
                h.drive();
                assert_eq!(
                    h.r.receipt(h.s, mine).unwrap().state,
                    w::client::ReceiptState::Rejected
                );
                let old = record_text(&p).unwrap();
                let m = p.change(Some(&old), &old.replace("old", "new")).mutation;
                p.drive();
                h.drive();
                let mut buf = old;
                answer_requests(&mut h, &mut buf);
                save_file(&mut p, &mut h, &buf);
                assert_eq!(h.publication(m), Some(PublishState::Published));
            }

            #[test]
            fn regression_clean_merged_header_save_must_publish() {
                let (_, mut p, mut h) = bound("red-header");
                let m = acknowledge_change(&mut p, &mut h, OLD, HEADER);
                save_file(&mut p, &mut h, &HEADER.replace("new", "new\nextra: mine"));
                assert_eq!(h.publication(m), Some(PublishState::Published));
            }

            #[test]
            #[cfg(unix)]
            fn regression_room_handoff_must_publish_despite_transient_read_error() {
                use std::os::unix::fs::PermissionsExt;
                let (_, mut p, mut h) = bound("red-io");
                let perms = fs::metadata(h.file()).unwrap().permissions();
                fs::set_permissions(h.file(), fs::Permissions::from_mode(0o000)).unwrap();
                assert!(fs::read(h.file()).is_err());
                let m = update_body(&mut p, false);
                p.drive();
                h.drive();
                fs::set_permissions(h.file(), perms).unwrap();
                let pushes = h.r.take_pushes();
                assert!(
                    pushes.iter().any(
                        |(_, ev)| matches!(ev,Push::RoomEntry{body:Some(b),..} if b=="typing")
                    )
                );
                save_file(&mut p, &mut h, AHEAD);
                assert_eq!(h.publication(m), Some(PublishState::Published));
            }
            #[test]
            fn regression_keep_mine_must_not_submit_room_body() {
                for explicit in [false, true] {
                    let (_, mut p, mut h) = bound("red-header-hold");
                    p.r.room_join(p.s, RID).unwrap();
                    p.change(Some(OLD), HEADER);
                    p.drive();
                    h.drive();
                    let (cb, _) = h.callback();
                    let mine = AHEAD.replace("old", "mine");
                    h.r.fence_result(h.s, cb, FenceResult::BufferChanged(mine.clone()))
                        .unwrap();
                    save_file(&mut p, &mut h, &mine);
                    assert!(h.r.store().hold(&RID).unwrap().is_some());
                    confirm_body(&mut p, &mut h, "base", "checkpoint during hold");
                    if explicit {
                        checkpoint(&mut h, "checkpoint during hold", "own pending body");
                    }
                    h.r.resolve_hold(
                        h.s,
                        RID,
                        if explicit {
                            r::api::HoldResolution::Use(mine.clone())
                        } else {
                            r::api::HoldResolution::KeepMine
                        },
                    )
                    .unwrap();
                    h.drive();
                    p.drive();
                    h.drive();
                    assert_eq!(
                        record_text(&p),
                        Some(OLD.replace("old", "mine").replace(
                            "base",
                            if explicit {
                                "own pending body"
                            } else {
                                "checkpoint during hold"
                            }
                        ))
                    );
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), mine);
                }
            }
            #[test]
            fn regression_take_theirs_must_resume_header_delivery() {
                let (_, mut p, mut h) = open_pair("take-theirs-live", OLD);
                h.r.room_join(h.s, RID).unwrap();
                p.r.room_join(p.s, RID).unwrap();
                p.change(Some(OLD), HEADER);
                p.drive();
                h.drive();
                let (cb, _) = h.callback();
                let mut buf = AHEAD.replace("old", "mine");
                h.r.fence_result(h.s, cb, FenceResult::BufferChanged(buf.clone()))
                    .unwrap();
                save_file(&mut p, &mut h, &buf);
                assert!(h.r.store().hold(&RID).unwrap().is_some());
                h.r.resolve_hold(h.s, RID, r::api::HoldResolution::TakeTheirs)
                    .unwrap();
                h.drive();
                p.drive();
                h.drive();
                for _ in 0..4 {
                    answer_requests(&mut h, &mut buf);
                    h.report(h.s, &buf).unwrap();
                    answer_requests(&mut h, &mut buf);
                    buf.push('x');
                    save_file(&mut p, &mut h, &buf);
                }
                h.advance(300_001);
                answer_requests(&mut h, &mut buf);
                save_file(&mut p, &mut h, &buf);
                let old = record_text(&p).unwrap();
                let latest = old.replace("status: new", "status: latest");
                let m = p.change(Some(&old), &latest).mutation;
                p.drive();
                h.drive();
                for _ in 0..3 {
                    answer_requests(&mut h, &mut buf);
                    save_file(&mut p, &mut h, &buf);
                }
                h.advance(300_001);
                assert_eq!(h.publication(m), Some(PublishState::Published));
            }
            #[test]
            fn regression_historical_snapshot_must_preserve_ahead_edit() {
                for historical in [false, true] {
                    let (svc, mut p, mut h) = bound("snapshot-ahead");
                    save_file(&mut p, &mut h, AHEAD);
                    let doc = if historical {
                        "L".repeat(1024 * 1024 + 1)
                    } else {
                        OLD.replace("base", "peer changed")
                    };
                    if historical {
                        p.op(Op::Create(Create {
                            id: B16([44; 16]),
                            path: Some("notes/other.md".into()),
                            type_name: None,
                            frontmatter: None,
                            body: None,
                            document: Some(Text::Inline("other".into())),
                        }));
                        p.drive();
                        let mut row = p.r.store().record(&RID).unwrap().unwrap();
                        row.doc = doc.clone();
                        row.revision = revision(doc.as_bytes());
                        row.modified_seq = p.r.head().seq;
                        p.r.store_mut()
                            .commit(Tx {
                                records_put: vec![row],
                                ..Tx::default()
                            })
                            .unwrap();
                        fs::write(p.file(), &doc).unwrap();
                    } else {
                        p.change(Some(OLD), &doc);
                        p.drive();
                    }
                    p.r.build_snapshot_now().unwrap();
                    p.drive();
                    svc.compact(&COL, p.r.head().seq);
                    let _ = h.log.poll_pushes();
                    h.r.on_log_push(LogPush::Reconnected);
                    h.drive();
                    assert_eq!(h.r.stats.snapshots_installed, 1);
                    for _ in 0..5 {
                        h.advance(60_001);
                        observe_pair(&mut p, &mut h);
                        p.drive();
                    }
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
                    if historical {
                        clean(&mut h, AHEAD);
                        h.advance(ROOM_FILE_RECLAIM_MS);
                        p.drive();
                        assert!(h.r.store().hold(&RID).unwrap().is_none());
                        // The snapshot removed the header. Verify its delivery
                        // before the body conflict offers either whole file.
                        let (cb, _) = h.callback();
                        h.r.fence_result(h.s, cb, FenceResult::BufferChanged(AHEAD.into()))
                            .unwrap();
                        let (retry, apply) = h.callback();
                        assert_eq!(apply.edits[0].2, "typing");
                        h.r.fence_result(h.s, retry, FenceResult::Applied).unwrap();
                        save_file(&mut p, &mut h, "typing");
                        clean(&mut h, "typing");
                        let hold = h.r.store().hold(&RID).unwrap().unwrap();
                        assert_eq!(hold.reason, w::client::HoldReason::Conflict);
                        assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text("typing".into()));
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), "typing");
                    }
                }
            }

            fn clean(h: &mut Node, file: &str) {
                h.r.fence_report(
                    h.s,
                    vec![FenceEditor {
                        path: PATH.into(),
                        dirty: false,
                        buffer: revision(file.as_bytes()),
                    }],
                )
                .unwrap();
            }

            fn confirm_body(p: &mut Node, h: &mut Node, from: &str, to: &str) {
                checkpoint(p, from, to);
                p.drive();
                h.drive();
            }

            #[test]
            fn binding_with_an_outstanding_body_holds_divergent_typing() {
                let confirmed = OLD.replace("base", "base first");
                let file = OLD.replace("base", "base local");
                for keep in [false, true] {
                    let (_, mut p, mut h) = open_pair("room-file-bind-gap", OLD);
                    acknowledge_change(&mut p, &mut h, OLD, &confirmed);
                    let seq = p.r.head().seq;
                    h.r.room_join(h.s, RID).unwrap();
                    save_file(&mut p, &mut h, &file);
                    h.r.fence_report(h.s, vec![]).unwrap();
                    h.drive();
                    p.drive();
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    let hold = h.r.store().hold(&RID).unwrap().unwrap();
                    assert_eq!(hold.reason, w::client::HoldReason::Conflict);
                    assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(file.clone()));
                    assert_eq!(record_text(&p).as_ref(), Some(&confirmed));
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), file);
                    assert_eq!(p.r.head().seq, seq);
                    h.r.resolve_hold(
                        h.s,
                        RID,
                        if keep {
                            r::api::HoldResolution::KeepMine
                        } else {
                            r::api::HoldResolution::TakeTheirs
                        },
                    )
                    .unwrap();
                    h.drive();
                    p.drive();
                    h.drive();
                    let wanted = if keep { &file } else { &confirmed };
                    assert_eq!(record_text(&p).as_ref(), Some(wanted));
                    assert_eq!(&fs::read_to_string(h.file()).unwrap(), wanted);
                    assert_eq!(p.r.head().seq, seq + u64::from(keep));
                }
            }

            #[test]
            fn binding_after_an_agreement_allows_a_later_ahead_save() {
                for pending in [true, false] {
                    let (_, mut p, mut h) = open_pair("room-file-bind-agreement", OLD);
                    let mut confirmed = OLD.to_owned();
                    if pending {
                        confirmed.push_str(" first");
                        acknowledge_change(&mut p, &mut h, OLD, &confirmed);
                    }
                    h.r.room_join(h.s, RID).unwrap();
                    if pending {
                        save_file(&mut p, &mut h, &confirmed);
                    }
                    let seq = p.r.head().seq;
                    let file = confirmed.replace("base", "local");
                    save_file(&mut p, &mut h, &file);
                    h.r.fence_report(h.s, vec![]).unwrap();
                    h.drive();
                    p.drive();
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    assert!(h.r.store().hold(&RID).unwrap().is_none());
                    assert_eq!(record_text(&p).as_ref(), Some(&file));
                    assert_eq!(p.r.head().seq, seq + 1);
                }
            }

            #[test]
            fn stale_saves_keep_confirmed_text_at_every_exit() {
                for route in ["leave", "drop", "disconnect", "restart", "move"] {
                    for (first, last) in [("base first", "base first second"), ("bas", "base")] {
                        let (svc, mut p, mut h) = bound("room-file-stale");
                        p.r.room_join(p.s, RID).unwrap();
                        confirm_body(&mut p, &mut h, "base", first);
                        confirm_body(&mut p, &mut h, first, last);
                        let seq = p.r.head().seq;
                        let file = OLD.replace("base", first);
                        let wanted = OLD.replace("base", last);
                        let mut path = h.file();
                        if route == "leave" {
                            h.r.room_leave(h.s, RID).unwrap();
                            clean(&mut h, &file); // report arrives before its save
                        } else if route == "disconnect" {
                            h.r.close(h.s);
                            h.s = session(&mut h.r);
                        } else if route == "restart" {
                            let (dir, now) = (h.dir.clone(), h.now.clone());
                            drop(h);
                            h = reopen(&svc, dir, 2, now);
                        }
                        fs::write(&path, &file).unwrap();
                        observe_now(&mut h);
                        match route {
                            "leave" => {
                                let mut buf = file.clone();
                                answer_requests(&mut h, &mut buf);
                                assert_eq!(buf, wanted);
                                save_file(&mut p, &mut h, &buf);
                            }
                            "drop" => h.r.fence_report(h.s, vec![]).unwrap(),
                            "move" => {
                                let dest = h.dir.join("vault/notes/b.md");
                                fs::rename(&path, &dest).unwrap();
                                path = dest;
                                observe_pair(&mut p, &mut h);
                            }
                            _ => h.advance(ROOM_FILE_RECLAIM_MS),
                        }
                        h.drive();
                        p.drive();
                        h.drive();
                        assert_eq!(record_text(&p), Some(wanted.clone()), "{route} {first}");
                        assert_eq!(
                            fs::read_to_string(&path).unwrap(),
                            wanted,
                            "{route} {first}"
                        );
                        assert_eq!(
                            p.r.head().seq,
                            seq + u64::from(route == "move"),
                            "{route} {first}"
                        );
                    }
                }
            }

            #[test]
            fn clean_report_distinguishes_a_deliberate_restore_from_a_delayed_save() {
                for confirmed_save in [false, true] {
                    let (_, mut p, mut h) = bound("room-file-agreement");
                    p.r.room_join(p.s, RID).unwrap();
                    confirm_body(&mut p, &mut h, "base", "bas");
                    confirm_body(&mut p, &mut h, "bas", "base");
                    let seq = p.r.head().seq;
                    fs::write(h.file(), OLD).unwrap(); // indistinguishable from a touch
                    observe_now(&mut h);
                    if confirmed_save {
                        clean(&mut h, OLD);
                    }
                    let file = OLD.replace("base", "bas");
                    save_file(&mut p, &mut h, &file);
                    h.r.fence_report(h.s, vec![]).unwrap();
                    h.drive();
                    p.drive();
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    assert_eq!(
                        record_text(&p).as_deref(),
                        Some(if confirmed_save { file.as_str() } else { OLD })
                    );
                    assert_eq!(p.r.head().seq, seq + u64::from(confirmed_save));
                    // Once the path's claim and decision have ended this is an ordinary edit.
                    save_file(&mut p, &mut h, "ordinary");
                    assert_eq!(record_text(&p).as_deref(), Some("ordinary"));
                }
            }

            #[test]
            fn divergent_bodies_hold_until_resolved_and_historical_bodies_are_behind() {
                for (file, last, held) in [
                    ("base first s", "base first", true),
                    ("base first second", "base first", false),
                    ("base fir", "base first second", false),
                    ("base LOCAL", "base first second", true),
                ] {
                    for keep in [false, true] {
                        let (_, mut p, mut h) = bound("room-file-direction");
                        p.r.room_join(p.s, RID).unwrap();
                        confirm_body(&mut p, &mut h, "base", "base first second");
                        if last != "base first second" {
                            confirm_body(&mut p, &mut h, "base first second", last);
                        }
                        let seq = p.r.head().seq;
                        let file = OLD.replace("base", file);
                        save_file(&mut p, &mut h, &file);
                        h.r.fence_report(h.s, vec![]).unwrap();
                        h.drive();
                        p.drive();
                        h.advance(ROOM_FILE_RECLAIM_MS);
                        p.drive();
                        let hold = h.r.store().hold(&RID).unwrap();
                        assert_eq!(hold.is_some(), held, "{file}");
                        assert_eq!(p.r.head().seq, seq);
                        if let Some(hold) = hold {
                            assert_eq!(hold.reason, w::client::HoldReason::Conflict);
                            assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(file.clone()));
                            h.r.resolve_hold(
                                h.s,
                                RID,
                                if keep {
                                    r::api::HoldResolution::KeepMine
                                } else {
                                    r::api::HoldResolution::TakeTheirs
                                },
                            )
                            .unwrap();
                            h.drive();
                            p.drive();
                            h.drive();
                        }
                        let wanted = if keep && held {
                            file
                        } else {
                            OLD.replace("base", last)
                        };
                        assert_eq!(record_text(&p), Some(wanted.clone()));
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), wanted);
                        assert_eq!(p.r.head().seq, seq + u64::from(held && keep));
                    }
                }
            }

            #[test]
            fn crash_with_typing_beyond_confirmed_insertions_captures_only_the_remainder() {
                let (svc, mut p, mut h) = bound("room-file-ahead-crash");
                p.r.room_join(p.s, RID).unwrap();
                confirm_body(&mut p, &mut h, "base", "base first");
                confirm_body(&mut p, &mut h, "base first", "base first second");
                let seq = p.r.head().seq;
                let file = OLD.replace("base", "base first second third");
                save_file(&mut p, &mut h, &file);
                let (dir, now) = (h.dir.clone(), h.now.clone());
                drop(h);
                let mut h = reopen(&svc, dir, 2, now);
                h.advance(ROOM_FILE_RECLAIM_MS);
                p.drive();
                assert_eq!(record_text(&p), Some(file.clone()));
                assert_eq!(fs::read_to_string(h.file()).unwrap(), file);
                assert_eq!(p.r.head().seq, seq + 1);
            }

            #[test]
            fn evicted_history_costs_at_most_a_conflict_prompt() {
                for remove in [false, true] {
                    let (_, mut p, mut h) = bound("room-file-history-limit");
                    p.r.room_join(p.s, RID).unwrap();
                    let mut current = "base X".to_owned();
                    confirm_body(&mut p, &mut h, "base", &current);
                    if remove {
                        confirm_body(&mut p, &mut h, &current, "base Y");
                        current = "base Y".into();
                    }
                    for _ in 0..33 {
                        let next = format!("{current}x");
                        confirm_body(&mut p, &mut h, &current, &next);
                        current = next;
                    }
                    let history =
                        h.r.store()
                            .editor_writes()
                            .unwrap()
                            .remove(0)
                            .room_file
                            .unwrap();
                    assert_eq!(history.bodies.len(), 32);
                    assert!(!history.bodies.contains(&revision(b"base X")));
                    let seq = p.r.head().seq;
                    save_file(&mut p, &mut h, &OLD.replace("base", "base X"));
                    h.r.fence_report(h.s, vec![]).unwrap();
                    h.drive();
                    p.drive();
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    assert_eq!(h.r.store().hold(&RID).unwrap().is_some(), remove);
                    assert_eq!(p.r.head().seq, seq);
                    assert_eq!(record_text(&p), Some(OLD.replace("base", &current)));
                }
            }

            #[test]
            fn conflicting_path_spelling_is_refused_in_both_join_orders() {
                for join_first in [true, false] {
                    let (_, mut p, mut h) = open_pair("room-file-spelling", OLD);
                    h.r.fence_report(h.s, vec![]).unwrap();
                    if join_first {
                        h.r.room_join(h.s, RID).unwrap();
                    }
                    let report = h.r.fence_report(
                        h.s,
                        vec![FenceEditor {
                            path: "Notes/a.md".into(),
                            dirty: true,
                            buffer: revision(OLD.as_bytes()),
                        }],
                    );
                    if join_first {
                        assert!(report.is_err());
                    } else {
                        report.unwrap();
                        assert!(h.r.room_join(h.s, RID).is_err());
                        h.r.fence_report(h.s, vec![]).unwrap();
                    }
                    save_file(&mut p, &mut h, AHEAD);
                    assert_eq!(record_text(&p).as_deref(), Some(AHEAD));
                }
            }

            #[test]
            fn source_claim_ends_even_when_ahead_bytes_win_the_conditional_removal() {
                for rename in [false, true] {
                    let (_, mut p, mut h) = bound("room-file-retire");
                    save_file(&mut p, &mut h, AHEAD);
                    if rename {
                        p.op(Op::Rename(w::intent::Rename {
                            id: RID,
                            from: PATH.into(),
                            to: "notes/b.md".into(),
                            update_refs: false,
                            if_revision: None,
                        }));
                    } else {
                        p.op(Op::Delete(w::intent::Delete {
                            id: RID,
                            base_revision: None,
                            if_revision: None,
                        }));
                    }
                    p.drive();
                    h.drive();
                    observe_pair(&mut p, &mut h);
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
                    assert!(
                        h.r.store()
                            .holds()
                            .unwrap()
                            .iter()
                            .any(|h| h.mine == w::snapshot::TextOrBlob::Text(AHEAD.into()))
                    );
                    let other = session(&mut h.r);
                    if rename {
                        assert!(h.report(other, AHEAD).is_err());
                        h.r.fence_report(h.s, vec![]).unwrap();
                    }
                    h.report(other, AHEAD).unwrap();
                }
            }

            #[test]
            fn a_leave_waits_for_the_clean_buffer_while_a_peer_types() {
                let (_, mut p, mut h) = bound("room-file-late-save");
                p.r.room_join(p.s, RID).unwrap();
                confirm_body(&mut p, &mut h, "base", "bas");
                confirm_body(&mut p, &mut h, "bas", "base");
                let stale = OLD.replace("base", "bas");
                save_file(&mut p, &mut h, &stale);
                h.r.room_leave(h.s, RID).unwrap();
                confirm_body(&mut p, &mut h, "base", "base now");
                let seq = p.r.head().seq;
                let final_save = OLD.replace("base", "base now");
                fs::write(h.file(), &final_save).unwrap();
                observe_now(&mut h);
                assert!(h.r.store().editor_writes().unwrap()[0].room_file.is_some());
                clean(&mut h, &final_save);
                h.drive();
                p.drive();
                assert_eq!(p.r.head().seq, seq);
                assert_eq!(fs::read_to_string(h.file()).unwrap(), final_save);
                assert!(h.r.store().editor_writes().unwrap().is_empty());
            }

            fn bound(tag: &str) -> (FakeLogService, Node, Node) {
                let (svc, peer, mut holder) = open_pair(tag, OLD);
                holder.r.room_join(holder.s, RID).unwrap();
                (svc, peer, holder)
            }

            mod exit_regressions {
                use super::*;

                fn drop_path(p: &mut Node, h: &mut Node) {
                    h.r.fence_report(h.s, vec![]).unwrap();
                    h.drive();
                    p.drive();
                    h.drive();
                }
                fn snapshot(p: &mut Node, h: &mut Node, svc: &FakeLogService) {
                    p.r.build_snapshot_now().unwrap();
                    p.drive();
                    svc.compact(&COL, p.r.head().seq);
                    let _ = h.log.poll_pushes();
                    h.r.on_log_push(LogPush::Reconnected);
                    h.drive();
                    assert_eq!(h.r.stats.snapshots_installed, 1);
                }
                #[test]
                fn dirty_reclaim_after_restart_preserves_the_restored_letter() {
                    let (svc, mut p, mut h) = bound("r2-dirty-return");
                    p.r.room_join(p.s, RID).unwrap();
                    confirm_body(&mut p, &mut h, "base", "bas");
                    confirm_body(&mut p, &mut h, "bas", "base");
                    let seq = p.r.head().seq;
                    let (dir, now) = (h.dir.clone(), h.now.clone());
                    drop(h);
                    let mut h = reopen(&svc, dir, 2, now);
                    let delayed = OLD.replace("base", "bas");
                    h.report(h.s, &delayed).unwrap(); // reclaimed the path, the buffer is still dirty
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    save_file(&mut p, &mut h, &delayed);
                    clean(&mut h, &delayed);
                    h.drive();
                    p.drive();
                    assert_eq!(record_text(&p).as_deref(), Some(OLD));
                    assert_eq!(p.r.head().seq, seq);
                }
                #[test]
                fn clean_report_after_leave_survives_a_peer_checkpoint_before_the_save() {
                    let (_, mut p, mut h) = bound("r2-clean-peer");
                    p.r.room_join(p.s, RID).unwrap();
                    h.r.room_leave(h.s, RID).unwrap();
                    let file = OLD.replace("base", "base PS");
                    clean(&mut h, &file);
                    let m = checkpoint(&mut p, "base", "base P");
                    p.drive();
                    h.drive();
                    h.no_callback(); // no change was delivered to the reporting editor
                    save_file(&mut p, &mut h, &file);
                    assert_eq!(h.publication(m), Some(PublishState::Published));
                    for _ in 0..6 {
                        h.advance(60_001);
                    }
                    p.drive();
                    assert_eq!(record_text(&p).as_ref(), Some(&file));
                }
                #[test]
                #[cfg(unix)]
                fn failed_report_keeps_the_claim_and_the_asked_callback() {
                    use std::os::unix::fs::PermissionsExt;
                    let (_, mut p, mut h) = bound("r2-report-read");
                    p.change(Some(OLD), HEADER);
                    p.drive();
                    h.drive();
                    let (cb, _) = h.callback();
                    let perms = fs::metadata(h.file()).unwrap().permissions();
                    fs::set_permissions(h.file(), fs::Permissions::from_mode(0o000)).unwrap();
                    let result = h.r.fence_report(h.s, vec![]);
                    fs::set_permissions(h.file(), perms).unwrap();
                    let other = session(&mut h.r);
                    let competitor = h.report(other, OLD);
                    let answer = h.r.fence_result(h.s, cb, FenceResult::Applied);
                    assert_eq!(
                        result.unwrap_err().code(),
                        Some(r::api::ErrorCode::Unavailable)
                    );
                    assert_eq!(
                        competitor.unwrap_err().code(),
                        Some(r::api::ErrorCode::Conflict)
                    );
                    answer.unwrap();
                }
                #[test]
                fn snapshot_body_is_retained_when_a_later_checkpoint_replaces_it() {
                    let (svc, mut p, mut h) = bound("r2-snap-history");
                    p.r.room_join(p.s, RID).unwrap();
                    checkpoint(&mut p, "base", "SNAP");
                    p.drive();
                    snapshot(&mut p, &mut h, &svc);
                    confirm_body(&mut p, &mut h, "SNAP", "NEXT");
                    let seq = p.r.head().seq;
                    save_file(&mut p, &mut h, &OLD.replace("base", "SNAP"));
                    drop_path(&mut p, &mut h);
                    assert_eq!(p.r.head().seq, seq);
                    assert!(
                        h.r.store().hold(&RID).unwrap().is_none(),
                        "actual retained snapshot body produced a conflict"
                    );
                    assert_eq!(
                        fs::read_to_string(h.file()).unwrap(),
                        OLD.replace("base", "NEXT")
                    );
                }
                #[test]
                fn agreement_during_a_header_hold_allows_a_later_backspace() {
                    let (_, mut p, mut h) = bound("r2-header-agree");
                    p.r.room_join(p.s, RID).unwrap();
                    confirm_body(&mut p, &mut h, "base", "bas");
                    confirm_body(&mut p, &mut h, "bas", "base");
                    p.change(Some(OLD), HEADER);
                    p.drive();
                    h.drive();
                    let (cb, _) = h.callback();
                    let mine = AHEAD.replace("old", "mine");
                    h.r.fence_result(h.s, cb, FenceResult::BufferChanged(mine.clone()))
                        .unwrap();
                    save_file(&mut p, &mut h, &mine);
                    assert!(h.r.store().hold(&RID).unwrap().is_some());
                    let agreed = OLD.replace("old", "mine");
                    save_file(&mut p, &mut h, &agreed);
                    clean(&mut h, &agreed); // fresh, verified save at confirmed base
                    let final_file = agreed.replace("base", "bas");
                    h.report(h.s, &final_file).unwrap();
                    save_file(&mut p, &mut h, &final_file);
                    h.r.resolve_hold(h.s, RID, r::api::HoldResolution::KeepMine)
                        .unwrap();
                    h.drive();
                    p.drive();
                    h.drive();
                    assert!(h.r.store().hold(&RID).unwrap().is_none());
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), final_file);
                    drop_path(&mut p, &mut h);
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    assert_eq!(record_text(&p).as_ref(), Some(&final_file));
                }
                #[test]
                fn a_checkpoint_with_an_explicit_removal_cannot_restore_the_deleted_prefix() {
                    let (_, mut p, mut h) = open_pair("r2-explicit-removal", "ab");
                    h.r.room_join(h.s, RID).unwrap();
                    p.r.room_join(p.s, RID).unwrap();
                    // The holder saved the visible insertion before the peer's delete of the leading a.
                    fs::write(h.file(), "abaab").unwrap();
                    observe_now(&mut h);
                    let op = Op::Update(w::intent::Update {
                        id: RID,
                        patch: None,
                        unset: None,
                        add: None,
                        remove: None,
                        body: None,
                        body_base: Some(revision(b"ab")),
                        body_base_text: None,
                        base: None,
                        body_edits: Some(vec![
                            w::intent::BodyEdit {
                                start: 0,
                                end: 1,
                                insert: String::new(),
                            },
                            w::intent::BodyEdit {
                                start: 2,
                                end: 2,
                                insert: "aab".into(),
                            },
                        ]),
                        if_revision: Some(p.r.store().record(&RID).unwrap().unwrap().revision),
                        update_refs: None,
                    });
                    let m =
                        p.r.submit(
                            p.s,
                            SubmitParams {
                                ops: vec![op],
                                room: Some(w::common::Bytes(vec![7])),
                                wait: None,
                                mutation_id: None,
                                conflict_mode: None,
                                timezone: None,
                                allow_partial: None,
                                mutation_ids: None,
                                dry_run: None,
                                include: None,
                                validation: None,
                                source: None,
                            },
                        )
                        .unwrap()
                        .remove(0)
                        .mutation;
                    p.drive();
                    h.drive();
                    assert_eq!(record_text(&p).as_deref(), Some("baab"));
                    assert_eq!(h.publication(m), Some(PublishState::Published));
                    let seq = p.r.head().seq;
                    drop_path(&mut p, &mut h);
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    assert_eq!(
                        p.r.head().seq,
                        seq,
                        "a held file must not undo the checkpoint's explicit deletion"
                    );
                    assert!(h.r.store().hold(&RID).unwrap().is_some());
                }
                #[test]
                fn drop_before_local_checkpoint_confirmation_captures_only_unconfirmed_typing() {
                    for (tag, own, file) in [
                        ("exact", "base first", "base first"),
                        ("more", "base first", "base first second"),
                        ("erase", "bas", "bas"),
                        ("newline", "base\nfirst", "base\nfirst\nsecond"),
                    ] {
                        let (_, mut p, mut h) = bound(&format!("r2-outstanding-{tag}"));
                        let seq = h.r.head().seq;
                        let m = checkpoint(&mut h, "base", own);
                        let file = OLD.replace("base", file);
                        fs::write(h.file(), &file).unwrap();
                        observe_now(&mut h);
                        h.r.fence_report(h.s, vec![]).unwrap();
                        h.drive();
                        p.drive();
                        h.drive();
                        h.advance(ROOM_FILE_RECLAIM_MS);
                        p.drive();
                        assert!(h.r.store().hold(&RID).unwrap().is_none(), "{tag}");
                        assert_eq!(
                            h.r.receipt(h.s, m).unwrap().state,
                            w::client::ReceiptState::Confirmed
                        );
                        assert_eq!(record_text(&p).as_ref(), Some(&file), "{tag}");
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), file, "{tag}");
                        assert_eq!(
                            p.r.head().seq,
                            seq + 1 + u64::from(file != OLD.replace("base", own)),
                            "{tag}"
                        );
                    }
                }
                #[test]
                fn snapshot_replacing_record_at_same_path_releases_old_claim() {
                    let (svc, mut p, mut h) = bound("r2-snap-new-id");
                    save_file(&mut p, &mut h, AHEAD);
                    p.op(Op::Delete(w::intent::Delete {
                        id: RID,
                        base_revision: None,
                        if_revision: None,
                    }));
                    p.drive();
                    let new = B16([77; 16]);
                    p.op(Op::Create(Create {
                        id: new,
                        path: Some(PATH.into()),
                        type_name: None,
                        frontmatter: None,
                        body: None,
                        document: Some(Text::Inline("unrelated".into())),
                    }));
                    p.drive();
                    snapshot(&mut p, &mut h, &svc);
                    assert!(h.r.store().record(&RID).unwrap().is_none());
                    assert_eq!(h.r.store().record(&new).unwrap().unwrap().doc, "unrelated");
                    let other = session(&mut h.r);
                    let result = h.report(other, "unrelated");
                    assert_eq!(
                        result.unwrap_err().0.reason.as_deref(),
                        Some("editor_path_claimed")
                    );
                    h.r.fence_report(h.s, vec![]).unwrap();
                    h.report(other, "unrelated").unwrap();
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
                    let hold = h.r.store().hold(&RID).unwrap().unwrap();
                    assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(AHEAD.into()));
                    assert_eq!(hold.reason, w::client::HoldReason::UnknownProvenance);
                }
                #[test]
                fn a_room_valid_snapshot_retains_ownership_until_explicit_leave() {
                    let (svc, mut p, mut h) = bound("r2-snapshot-exit");
                    p.r.room_join(p.s, RID).unwrap();
                    let local = OLD.replace("base", "base local");
                    save_file(&mut p, &mut h, &local);
                    checkpoint(&mut p, "base", "base peer");
                    p.drive();
                    snapshot(&mut p, &mut h, &svc);
                    let reset = h.r.take_pushes().into_iter().any(|(s, push)| {
                        matches!(push, Push::RoomEntry { record, reset: true, .. } if s == h.s && record == RID)
                    });
                    assert!(reset);
                    clean(&mut h, &local);
                    h.advance(300_001);
                    let hold_after_install = h.r.store().hold(&RID).unwrap();
                    let bound_after_install =
                        h.r.store()
                            .editor_writes()
                            .unwrap()
                            .first()
                            .is_some_and(|r| r.room_file.is_some());
                    h.r.room_leave(h.s, RID).unwrap();
                    clean(&mut h, &local);
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    let hold_after_leave = h.r.store().hold(&RID).unwrap();
                    assert!(bound_after_install);
                    assert!(hold_after_install.is_none());
                    let hold = hold_after_leave.unwrap();
                    assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(local));
                    assert_eq!(
                        hold.theirs,
                        Some(w::snapshot::TextOrBlob::Text(
                            OLD.replace("base", "base peer")
                        ))
                    );
                }
            }

            #[test]
            fn pending_checkpoint_waits_across_link_loss_restart_and_refusal() {
                for (offline, restart, refuse) in [
                    (true, false, false),
                    (true, true, false),
                    (false, false, true),
                ] {
                    let (svc, mut p, mut h) = bound("room-exit-checkpoint");
                    p.r.room_join(p.s, RID).unwrap();
                    let seq = p.r.head().seq;
                    h.log.faults.offline = offline;
                    let m = checkpoint(&mut h, "base", "base mine");
                    let file = OLD.replace("base", "base mine more");
                    fs::write(h.file(), &file).unwrap();
                    observe_now(&mut h);
                    h.r.fence_report(h.s, vec![]).unwrap();
                    assert_eq!(h.r.store().pending_count().unwrap(), 1);
                    if refuse {
                        checkpoint(&mut p, "base", "base peer");
                        p.drive();
                    }
                    if offline {
                        h.drive();
                        assert_eq!(p.r.head().seq, seq);
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), file);
                    }
                    if restart {
                        let (dir, now) = (h.dir.clone(), h.now.clone());
                        drop(h);
                        h = reopen(&svc, dir, 2, now);
                        h.advance(ROOM_FILE_RECLAIM_MS);
                    } else if offline {
                        h.log.faults.offline = false;
                        h.r.on_log_push(LogPush::Reconnected);
                        h.advance(ROOM_FILE_RECLAIM_MS);
                    }
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    h.drive();
                    p.drive();
                    h.drive();
                    if refuse {
                        assert_eq!(
                            h.r.receipt(h.s, m).unwrap().state,
                            w::client::ReceiptState::Rejected
                        );
                        let hold = h.r.store().hold(&RID).unwrap().unwrap();
                        assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(file.clone()));
                        assert_eq!(record_text(&p), Some(OLD.replace("base", "base peer")));
                        assert_eq!(p.r.head().seq, seq + 1);
                    } else {
                        assert_eq!(record_text(&p), Some(file.clone()));
                        assert_eq!(record_text(&h), Some(file.clone()));
                        assert_eq!(p.r.head().seq, seq + 2);
                    }
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), file);
                }
            }

            #[test]
            fn outside_move_waits_for_the_pending_checkpoint() {
                let (_, mut p, mut h) = bound("room-move-pending");
                h.log.faults.offline = true;
                checkpoint(&mut h, "base", "base first");
                let seq = p.r.head().seq;
                let file = OLD.replace("base", "base first second");
                fs::write(h.file(), &file).unwrap();
                observe_now(&mut h);
                let dest = h.dir.join("vault/notes/b.md");
                fs::rename(h.file(), &dest).unwrap();
                observe_pair(&mut p, &mut h);
                assert_eq!(h.r.store().pending_count().unwrap(), 2);
                h.log.faults.offline = false;
                h.r.on_log_push(LogPush::Reconnected);
                h.advance(ROOM_FILE_RECLAIM_MS);
                observe_pair(&mut p, &mut h);
                let row = p.r.store().record(&RID).unwrap().unwrap();
                assert_eq!(row.path, "notes/b.md");
                assert_eq!(row.doc, file);
                assert_eq!(fs::read_to_string(dest).unwrap(), file);
                assert!(!h.file().exists());
                assert_eq!(p.r.head().seq, seq + 3);
            }

            #[test]
            fn lost_holder_waits_for_the_peers_five_second_checkpoint() {
                let (_, mut p, mut h) = bound("room-peer-save-grace");
                p.r.set_stream_link(true);
                h.r.set_stream_link(true);
                p.r.room_join(p.s, RID).unwrap();
                let seq = p.r.head().seq;
                h.advance(100);
                p.advance(100);
                h.advance(100);
                // The peer has the room frame; its body has not been checkpointed.
                h.r.room_send(h.s, RID, vec![42]).unwrap();
                h.advance(100);
                p.advance(100);
                assert!(
                    p.r.take_pushes()
                        .iter()
                        .any(|(_, p)| matches!(p,Push::RoomFrame{frame,..} if frame==&[42]))
                );
                save_file(&mut p, &mut h, AHEAD);
                h.r.close(h.s);
                h.s = session(&mut h.r);
                h.advance(5_000);
                p.drive();
                assert_eq!(p.r.head().seq, seq);
                checkpoint(&mut p, "base", "typing");
                p.drive();
                h.drive();
                h.advance(ROOM_FILE_RECLAIM_MS - 5_000);
                p.drive();
                assert_eq!(p.r.head().seq, seq + 1);
                assert_eq!(record_text(&p).as_deref(), Some(AHEAD));
                assert_eq!(record_text(&h).as_deref(), Some(AHEAD));
                assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
                assert_eq!(fs::read_to_string(p.file()).unwrap(), AHEAD);
                assert!(h.r.store().editor_writes().unwrap().is_empty());
            }

            #[test]
            fn a_removal_between_checkpoints_can_return_as_an_outside_edit() {
                let (_, mut p, mut h) = bound("room-unlogged-removal");
                p.r.set_stream_link(true);
                h.r.set_stream_link(true);
                p.r.room_join(p.s, RID).unwrap();
                p.advance(100);
                h.advance(100);
                p.advance(100);
                p.r.room_send(p.s, RID, b" first second".to_vec()).unwrap();
                p.advance(100);
                h.advance(100);
                assert!(h.r.take_pushes().iter().any(|(_, push)|
                    matches!(push, Push::RoomFrame { frame, .. } if frame == b" first second")));
                let file = OLD.replace("base", "base first second");
                save_file(&mut p, &mut h, &file);
                h.r.close(h.s);
                h.s = session(&mut h.r);
                // To the replica both the insertion and its partial undo are
                // opaque. Only the net insertion of " first" reaches the log.
                p.r.room_send(p.s, RID, b"remove second".to_vec()).unwrap();
                checkpoint(&mut p, "base", "base first");
                p.drive();
                h.drive();
                let seq = p.r.head().seq;
                h.advance(ROOM_FILE_RECLAIM_MS);
                p.drive();
                assert_eq!(record_text(&p), Some(file.clone()));
                assert_eq!(record_text(&h), Some(file));
                assert_eq!(p.r.head().seq, seq + 1);
            }

            mod exit_ownership {
                include!("file_reopen/room_exit.rs");
            }

            fn known(holder: &Node) -> String {
                holder.r.store().editor_writes().unwrap()[0]
                    .disk
                    .clone()
                    .unwrap()
            }

            #[test]
            fn ahead_body_is_set_aside_and_only_the_header_is_captured() {
                let (_, mut p, mut h) = bound("rf-split");
                let seq = h.r.head().seq;
                save_file(&mut p, &mut h, AHEAD);
                assert_eq!(p.r.head().seq, seq);
                assert_eq!(known(&h), OLD);
                assert!(h.r.store().hold(&RID).unwrap().is_none());
                save_file(&mut p, &mut h, BOTH);
                assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, HEADER);
                assert_eq!(known(&h), HEADER);
                assert_eq!(fs::read_to_string(h.file()).unwrap(), BOTH);
                assert_eq!(p.r.head().seq, seq + 1);
                h.no_callback();
            }

            #[test]
            fn restart_waits_for_both_parts_of_a_reclaim_before_capturing() {
                for restart in [true, false] {
                    for rejoin in [true, false] {
                        let (svc, mut p, mut h) = bound("rf-return");
                        let seq = p.r.head().seq;
                        if restart {
                            let (dir, now) = (h.dir.clone(), h.now.clone());
                            drop(h);
                            h = reopen(&svc, dir, 2, now);
                        } else {
                            h.r.close(h.s);
                            h.s = session(&mut h.r);
                        }
                        h.report(h.s, OLD).unwrap();
                        fs::write(h.file(), AHEAD).unwrap();
                        h.observe();
                        p.drive();
                        assert_eq!(p.r.head().seq, seq);
                        if rejoin {
                            h.r.room_join(h.s, RID).unwrap();
                        }
                        h.advance(ROOM_FILE_RECLAIM_MS);
                        p.drive();
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
                        assert_eq!(p.r.head().seq, seq);
                        if !rejoin {
                            clean(&mut h, AHEAD);
                            h.drive();
                            p.drive();
                        }
                        assert_eq!(p.r.head().seq, seq + u64::from(!rejoin));
                        assert_eq!(
                            p.r.store().record(&RID).unwrap().unwrap().doc,
                            if rejoin { OLD } else { AHEAD }
                        );
                    }
                }
            }

            #[test]
            fn crash_recovers_ahead_bytes_after_grace_without_rewriting_them() {
                for offline in [AHEAD, BOTH] {
                    let (svc, mut p, mut h) = bound("rf-crash");
                    let seq = p.r.head().seq;
                    save_file(&mut p, &mut h, AHEAD);
                    let (dir, now, file) = (h.dir.clone(), h.now.clone(), h.file());
                    drop(h);
                    fs::write(&file, offline).unwrap();
                    let mut h = reopen(&svc, dir, 2, now);
                    h.observe();
                    p.drive();
                    assert_eq!(fs::read_to_string(&file).unwrap(), offline);
                    assert_eq!(p.r.head().seq, seq);
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    assert_eq!(fs::read_to_string(file).unwrap(), offline);
                    assert_eq!(p.r.head().seq, seq + 1);
                    assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, offline);
                }
            }

            fn update_body(node: &mut Node, checkpoint: bool) -> B16 {
                let mut edit = w::intent::Update {
                    id: RID,
                    patch: None,
                    unset: None,
                    add: None,
                    remove: None,
                    body: None,
                    body_base: Some(revision(b"base")),
                    body_base_text: None,
                    base: None,
                    body_edits: Some(vec![w::intent::BodyEdit {
                        start: 0,
                        end: 4,
                        insert: "typing".into(),
                    }]),
                    if_revision: Some(node.r.store().record(&RID).unwrap().unwrap().revision),
                    update_refs: None,
                };
                if !checkpoint {
                    edit.if_revision = None;
                }
                node.r
                    .submit(
                        node.s,
                        SubmitParams {
                            ops: vec![Op::Update(edit)],
                            room: checkpoint.then(|| w::common::Bytes(vec![7])),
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
                        },
                    )
                    .unwrap()
                    .remove(0)
                    .mutation
            }

            #[test]
            fn checkpoints_and_updates_publish_through_the_room_in_either_save_order() {
                for checkpoint in [true, false] {
                    for save_first in [true, false] {
                        let (_, mut p, mut h) = bound("rf-order");
                        p.r.room_join(p.s, RID).unwrap();
                        let seq = p.r.head().seq;
                        if save_first {
                            save_file(&mut p, &mut h, AHEAD);
                        }
                        let m = update_body(&mut p, checkpoint);
                        p.drive();
                        h.drive();
                        let pushes = h.r.take_pushes();
                        assert!(pushes.iter().any(|(_,event)| matches!(event,Push::RoomEntry {body:Some(b),..} if b=="typing")));
                        assert!(
                            !pushes
                                .iter()
                                .any(|(_, event)| matches!(event, Push::FenceApply { .. }))
                        );
                        assert_eq!(
                            fs::read_to_string(h.file()).unwrap(),
                            if save_first { AHEAD } else { OLD }
                        );
                        assert_eq!(h.publication(m), Some(PublishState::Published));
                        if !save_first {
                            save_file(&mut p, &mut h, AHEAD);
                        }
                        assert_eq!(known(&h), AHEAD);
                        assert_eq!(
                            h.r.store().disk_revision(PATH),
                            Some(revision(AHEAD.as_bytes()))
                        );
                        h.r.room_leave(h.s, RID).unwrap();
                        h.observe();
                        p.drive();
                        h.no_callback();
                        assert_eq!(p.r.head().seq, seq + 1);
                    }
                }
            }

            #[test]
            fn publishing_a_body_does_not_wait_for_an_earlier_header_or_for_typing_to_stop() {
                let (_, mut p, mut h) = bound("rf-publish");
                let header = p.change(Some(OLD), HEADER).mutation;
                p.drive();
                h.drive();
                let (cb, _) = h.callback();
                h.r.fence_result(h.s, cb, FenceResult::Applied).unwrap();
                let body = update_body(&mut p, false);
                p.drive();
                h.drive();
                for n in 1..4 {
                    save_file(&mut p, &mut h, &format!("{AHEAD}{n}"));
                    assert_eq!(h.publication(body), Some(PublishState::Published));
                    assert_eq!(h.publication(header), Some(PublishState::Publishing));
                }
                save_file(&mut p, &mut h, &format!("{BOTH}!"));
                assert_eq!(h.publication(header), Some(PublishState::Published));
            }

            #[test]
            fn expiring_a_header_does_not_transfer_it_to_a_body_waiting_for_confirmation() {
                let (_, mut p, mut h) = bound("rf-expiry-order");
                let clock = h.now.0.get();
                let header = h.change(Some(OLD), HEADER).mutation;
                h.drive();
                p.drive();
                h.callback();
                h.now.0.set(clock + 299_000);
                let body = update_body(&mut h, false);
                fs::write(h.file(), AHEAD).unwrap();
                let read = h.r.store_mut().observe_editor_file(PATH).unwrap();
                h.r.ingest(read);
                assert_eq!(h.publication(body), Some(PublishState::Publishing));
                h.now.0.set(clock + 300_001);
                h.r.tick();
                assert_eq!(h.publication(header), Some(PublishState::NotPublished));
                h.drive();
                p.drive();
                assert_eq!(h.publication(body), Some(PublishState::Published));
                assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, BOTH);
                assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
            }

            #[test]
            fn a_room_member_without_the_claim_does_not_change_file_ownership() {
                for claim in [false, true] {
                    let (_, mut p, mut h) = open_pair("rf-control", OLD);
                    if !claim {
                        h.r.fence_report(h.s, vec![]).unwrap();
                    }
                    let member = session(&mut h.r);
                    h.r.room_join(member, RID).unwrap();
                    save_file(&mut p, &mut h, AHEAD);
                    assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, AHEAD);
                    p.change(Some(AHEAD), OLD);
                    p.drive();
                    h.drive();
                    if claim {
                        assert_eq!(h.callback().1.expected, revision(OLD.as_bytes()));
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
                    } else {
                        h.no_callback();
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), OLD);
                    }
                }
            }

            #[test]
            fn reporting_after_join_binds_the_file_without_requesting_the_marker() {
                let (_, mut p, mut h) = open_pair("rf-join-first", OLD);
                h.r.fence_report(h.s, vec![]).unwrap();
                h.r.room_join(h.s, RID).unwrap();
                h.report(h.s, OLD).unwrap();
                let seq = p.r.head().seq;
                save_file(&mut p, &mut h, AHEAD);
                assert_eq!(p.r.head().seq, seq);
                let (_, hello) =
                    h.r.hello(
                        SessionAuth::Host,
                        HelloParams {
                            versions: vec![Version { major: 1, minor: 0 }],
                            client_name: "probe".into(),
                            client_version: "1".into(),
                            features: Some(vec!["room-file-v1".into()]),
                            timezone: None,
                        },
                    )
                    .unwrap();
                assert_eq!(hello.features, vec!["room-file-v1".to_string()]);
            }

            #[test]
            fn a_released_header_with_an_ahead_body_keeps_its_deadline() {
                let (_, mut p, mut h) = bound("rf-not-open-expiry");
                save_file(&mut p, &mut h, AHEAD);
                let m = p.change(Some(OLD), HEADER).mutation;
                p.drive();
                h.drive();
                let (cb, _) = h.callback();
                h.r.fence_result(h.s, cb, FenceResult::NotOpen).unwrap();
                h.advance(300_001);
                assert_eq!(h.publication(m), Some(PublishState::NotPublished));
                assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
                save_file(&mut p, &mut h, BOTH);
                assert_eq!(h.publication(m), Some(PublishState::NotPublished));
            }

            #[test]
            fn a_split_save_still_requires_the_indexed_file_as_its_predecessor() {
                let (_, mut p, mut h) = bound("rf-provenance");
                save_file(&mut p, &mut h, BOTH);
                let seq = p.r.head().seq;
                fs::write(h.file(), format!("{BOTH} more")).unwrap();
                let mut read = h.r.store_mut().observe_editor_file(PATH).unwrap();
                assert_eq!(read.len(), 1);
                read[0].base = Some(revision(b"unknown file"));
                h.r.ingest(read);
                h.drive();
                p.drive();
                assert_eq!(p.r.head().seq, seq);
                assert_eq!(
                    h.r.store().hold(&RID).unwrap().unwrap().reason,
                    w::client::HoldReason::UnknownProvenance
                );
            }

            #[test]
            fn binary_replacement_invalidates_the_bound_file_base() {
                let (_, mut p, mut h) = bound("rf-binary");
                p.change(Some(OLD), HEADER);
                p.drive();
                h.drive();
                let (cb, _) = h.callback();
                fs::write(h.file(), [0xff, 0xfe]).unwrap();
                observe_pair(&mut p, &mut h);
                assert!(h.r.fence_result(h.s, cb, FenceResult::NotOpen).is_err());
                assert!(h.r.store().editor_writes().unwrap()[0].disk.is_none());
                assert_eq!(fs::read(h.file()).unwrap(), [0xff, 0xfe]);
            }

            #[test]
            fn rename_and_delete_end_the_source_claim() {
                for rename in [false, true] {
                    let (_, mut p, mut h) = bound("rf-remove");
                    let seq = p.r.head().seq;
                    let op = if rename {
                        Op::Rename(w::intent::Rename {
                            id: RID,
                            from: PATH.into(),
                            to: "notes/b.md".into(),
                            update_refs: false,
                            if_revision: None,
                        })
                    } else {
                        Op::Delete(w::intent::Delete {
                            id: RID,
                            base_revision: None,
                            if_revision: None,
                        })
                    };
                    p.op(op);
                    p.drive();
                    h.drive();
                    assert!(!h.file().exists());
                    assert!(h.r.store().editor_writes().unwrap().is_empty());
                    let other = session(&mut h.r);
                    h.report(other, OLD).unwrap();
                    h.r.fence_report(other, vec![]).unwrap();
                    let path = if rename {
                        h.dir.join("vault/notes/b.md")
                    } else {
                        h.file()
                    };
                    fs::write(path, AHEAD).unwrap();
                    observe_pair(&mut p, &mut h);
                    assert_eq!(p.r.head().seq, seq + 2);
                }
            }

            #[test]
            fn header_delivery_waits_when_joining_its_pieces_would_reparse_the_body() {
                let old = "---\nouter: yes\n---\n---\ntitle: example\n---\ntext";
                let (_, mut p, mut h) = open_pair("rf-pieces", old);
                h.r.room_join(h.s, RID).unwrap();
                let m = p.change(Some(old), "new body").mutation;
                p.drive();
                h.drive();
                h.no_callback();
                assert_eq!(fs::read_to_string(h.file()).unwrap(), old);
                assert_eq!(h.publication(m), Some(PublishState::Publishing));
                h.advance(300_001);
                assert_eq!(h.publication(m), Some(PublishState::NotPublished));
                save_file(&mut p, &mut h, "new body");
                h.r.room_leave(h.s, RID).unwrap();
                assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, "new body");
            }

            #[test]
            fn property_and_combined_changes_ask_only_for_the_header() {
                for target in [HEADER, BOTH] {
                    let (_, mut p, mut h) = bound("rf-header");
                    let m = p.change(Some(OLD), target).mutation;
                    p.drive();
                    h.drive();
                    let (cb, req) = h.callback();
                    assert_eq!(req.base, revision(OLD.as_bytes()));
                    assert_eq!(req.edits[0].2, HEADER);
                    h.r.fence_result(h.s, cb, FenceResult::Applied).unwrap();
                    let typing = format!("{HEADER} live");
                    save_file(&mut p, &mut h, &typing);
                    assert_eq!(h.publication(m), Some(PublishState::Published));
                    assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, target);
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), typing);
                    h.no_callback();
                }
            }

            #[test]
            fn owner_leaving_captures_once_even_when_another_member_stays() {
                for drop_path in [false, true] {
                    let (_, mut p, mut h) = bound("rf-leave");
                    let spectator = session(&mut h.r);
                    h.r.room_join(spectator, RID).unwrap();
                    let seq = p.r.head().seq;
                    save_file(&mut p, &mut h, AHEAD);
                    assert_eq!(p.r.head().seq, seq);
                    if drop_path {
                        h.r.fence_report(h.s, vec![]).unwrap();
                    } else {
                        h.r.room_leave(h.s, RID).unwrap();
                        assert_eq!(p.r.head().seq, seq);
                        clean(&mut h, AHEAD);
                    }
                    h.advance(ROOM_FILE_RECLAIM_MS);
                    p.drive();
                    h.drive();
                    p.drive();
                    assert_eq!(p.r.head().seq, seq + 1);
                    save_file(&mut p, &mut h, BOTH);
                    assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, BOTH);
                    assert_eq!(p.r.head().seq, seq + 2);
                }
            }

            #[test]
            fn not_open_releases_only_the_header_and_preserves_the_claim() {
                for (file, drop_path) in [(OLD, false), (AHEAD, false), (AHEAD, true)] {
                    let (_, mut p, mut h) = bound("rf-not-open");
                    save_file(&mut p, &mut h, file);
                    let target = if file == OLD { BOTH } else { HEADER };
                    let m = p.change(Some(OLD), target).mutation;
                    p.drive();
                    h.drive();
                    let (cb, _) = h.callback();
                    h.r.fence_result(h.s, cb, FenceResult::NotOpen).unwrap();
                    h.drive();
                    let other = session(&mut h.r);
                    assert!(h.report(other, file).is_err());
                    if file == OLD {
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), HEADER);
                    } else {
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
                        assert_eq!(h.publication(m), Some(PublishState::Publishing));
                        if drop_path {
                            h.r.fence_report(h.s, vec![]).unwrap();
                            h.advance(ROOM_FILE_RECLAIM_MS);
                            p.drive();
                            h.drive();
                            p.drive();
                            h.drive();
                        } else {
                            save_file(&mut p, &mut h, BOTH);
                        }
                        assert_eq!(fs::read_to_string(h.file()).unwrap(), BOTH);
                    }
                    assert_eq!(h.publication(m), Some(PublishState::Published));
                }
            }
        }

        #[test]
        fn r11_shared_snapshot_identity() {
            for joined in [false, true] {
                let base = "---\nstatus: old\n---\nbase";
                let head = "---\nstatus: new\n---\nbase";
                let draft = "---\nstatus: holder title\n---\nprivate words only for X";
                let (svc, mut p, mut h) = open_pair(&format!("r11-shared-{joined}"), base);
                if joined {
                    h.r.room_join(h.s, RID).unwrap();
                }
                let sync = |p: &mut Node, h: &mut Node| {
                    for _ in 0..3 {
                        h.drive();
                        p.drive();
                    }
                };
                p.change(Some(base), head);
                sync(&mut p, &mut h);
                let (cb, _) = h.callback();
                h.r.fence_result(h.s, cb, FenceResult::BufferChanged(draft.into()))
                    .unwrap();
                save_file(&mut p, &mut h, draft);
                let rename = |id, from: &str, to: &str| {
                    Op::Rename(w::intent::Rename {
                        id,
                        from: from.into(),
                        to: to.into(),
                        if_revision: None,
                        update_refs: false,
                    })
                };
                let create = |id, path: &str, body: &str| {
                    Op::Create(Create {
                        id,
                        path: Some(path.into()),
                        type_name: None,
                        frontmatter: None,
                        body: None,
                        document: Some(Text::Inline(body.into())),
                    })
                };
                let y = B16([72; 16]);
                let z = B16([73; 16]);
                p.op(rename(RID, PATH, "notes/b.md"));
                p.drive();
                sync(&mut p, &mut h);
                p.op(create(y, PATH, "note Y"));
                p.drive();
                sync(&mut p, &mut h);
                assert_eq!(h.r.store().record(&y).unwrap().unwrap().path, PATH);
                let before = h.r.store().holds().unwrap();
                eprintln!("BEFORE joined={joined} holds={before:?}");
                assert!(before.iter().any(|hold| hold.id == RID
                    && hold.mine == w::snapshot::TextOrBlob::Text(draft.into())));
                assert!(
                    !before.iter().any(|hold| hold.id == y
                        && hold.mine == w::snapshot::TextOrBlob::Text(draft.into()))
                );
                p.op(rename(y, PATH, "notes/y.md"));
                p.drive();
                p.op(create(z, PATH, "note Z"));
                p.drive();
                p.op(Op::Delete(w::intent::Delete {
                    id: RID,
                    base_revision: None,
                    if_revision: None,
                }));
                p.drive();
                p.r.build_snapshot_now().unwrap();
                p.drive();
                svc.compact(&COL, p.r.head().seq);
                let _ = h.log.poll_pushes();
                h.r.on_log_push(LogPush::Reconnected);
                sync(&mut p, &mut h);
                assert_eq!(h.r.stats.snapshots_installed, 1);
                let holds = h.r.store().holds().unwrap();
                let wrong = holds.iter().any(|hold| {
                    hold.id == y && hold.mine == w::snapshot::TextOrBlob::Text(draft.into())
                });
                eprintln!("AFTER joined={joined} wrong={wrong} holds={holds:?}");
                if wrong {
                    p.op(rename(z, PATH, "notes/z.md"));
                    p.drive();
                    sync(&mut p, &mut h);
                    let offer = h.r.store().hold(&y).unwrap();
                    eprintln!("AT ANSWER {offer:?}");
                    if offer.is_some_and(|h| h.mine == w::snapshot::TextOrBlob::Text(draft.into()))
                    {
                        let r =
                            h.r.resolve_hold(h.s, y, r::api::HoldResolution::KeepMine)
                                .unwrap();
                        sync(&mut p, &mut h);
                        eprintln!(
                            "WRONG ANSWER receipt={r:?} peer Y={:?}",
                            p.r.store().record(&y).unwrap()
                        );
                    }
                }
                assert!(!wrong, "snapshot offered X's private draft on Y");
            }
        }

        #[test]
        fn r11_repeated_join_after_record_moves_under_both_claims() {
            let base = "---\nstatus: old\n---\nbase";
            let head = "---\nstatus: new\n---\nbase";
            let draft = "---\nstatus: holder title\n---\nprivate X";
            let mut failures = Vec::new();
            for (bind_x, report_first) in [(false, true), (true, false), (true, true)] {
                let (_, mut p, mut h) =
                    open_pair(&format!("r11-moved-member-{bind_x}-{report_first}"), base);
                let sync = |p: &mut Node, h: &mut Node| {
                    for _ in 0..3 {
                        h.drive();
                        p.drive();
                    }
                };
                if bind_x {
                    h.r.room_join(h.s, RID).unwrap();
                }
                p.change(Some(base), head);
                sync(&mut p, &mut h);
                let (cb, _) = h.callback();
                h.r.fence_result(h.s, cb, FenceResult::BufferChanged(draft.into()))
                    .unwrap();
                save_file(&mut p, &mut h, draft);
                let y = B16([72; 16]);
                let c = "notes/c.md";
                let ytext = "note Y file";
                let mv = |id, from: &str, to: &str| {
                    Op::Rename(w::intent::Rename {
                        id,
                        from: from.into(),
                        to: to.into(),
                        if_revision: None,
                        update_refs: false,
                    })
                };
                p.op(mv(RID, PATH, "notes/b.md"));
                p.drive();
                sync(&mut p, &mut h);
                p.op(Op::Create(Create {
                    id: y,
                    path: Some(c.into()),
                    type_name: None,
                    body: None,
                    frontmatter: None,
                    document: Some(Text::Inline(ytext.into())),
                }));
                p.drive();
                sync(&mut p, &mut h);
                h.r.fence_report(h.s, vec![]).unwrap();
                let s = session(&mut h.r);
                let claim = |path: &str, body: &str| FenceEditor {
                    path: path.into(),
                    dirty: false,
                    buffer: revision(body.as_bytes()),
                };
                let claims = || vec![claim(c, ytext), claim(PATH, draft)];
                h.r.fence_report(s, claims()).unwrap();
                h.r.room_join(s, y).unwrap();
                p.op(mv(y, c, PATH));
                p.drive();
                sync(&mut p, &mut h);
                assert_eq!(h.r.store().record(&y).unwrap().unwrap().path, PATH);
                let observer = session(&mut h.r);
                let claimed =
                    h.r.fence_report(observer, vec![claim(PATH, draft)])
                        .is_err();
                if !claimed {
                    h.r.fence_report(observer, vec![]).unwrap();
                }
                let rejoin = h.r.room_join(s, y);
                let frame = h.r.room_send(s, y, vec![1]);
                let report = if report_first {
                    Some(h.r.fence_report(s, vec![claim(PATH, draft)]))
                } else {
                    None
                };
                let typing = "new words written after opening Y";
                save_file(&mut p, &mut h, typing);
                let x = h.r.store().hold(&RID).unwrap();
                let wrong = x
                    .as_ref()
                    .is_some_and(|hold| hold.mine == w::snapshot::TextOrBlob::Text(typing.into()));
                eprintln!(
                    "MOVED_MEMBER bind_x={bind_x} report_first={report_first} claimed={claimed} rejoin_ok={} frame_ok={} report={report:?} old_hold_received_new_typing={wrong} x={x:?} y={:?}",
                    rejoin.is_ok(),
                    frame.is_ok(),
                    h.r.store().record(&y).unwrap()
                );
                if claimed && rejoin.is_ok() && frame.is_ok() && wrong {
                    failures.push((bind_x, report_first));
                }
            }
            assert!(
                failures.is_empty(),
                "accepted join and fresh typing on X (bound X, repeated report): {failures:?}"
            );
        }

        #[test]
        fn r11_plain_control_for_moving_member() {
            let base = "---\nstatus: old\n---\nbase";
            let head = "---\nstatus: new\n---\nbase";
            let draft = "---\nstatus: holder title\n---\nprivate X";
            let mut failures = Vec::new();
            for (bind_x, report_first) in [(false, false), (false, true)] {
                let (_, mut p, mut h) =
                    open_pair(&format!("r11-never-in-room-{bind_x}-{report_first}"), base);
                let sync = |p: &mut Node, h: &mut Node| {
                    for _ in 0..3 {
                        h.drive();
                        p.drive();
                    }
                };
                if bind_x {
                    h.r.room_join(h.s, RID).unwrap();
                }
                p.change(Some(base), head);
                sync(&mut p, &mut h);
                let (cb, _) = h.callback();
                h.r.fence_result(h.s, cb, FenceResult::BufferChanged(draft.into()))
                    .unwrap();
                save_file(&mut p, &mut h, draft);
                let y = B16([72; 16]);
                let c = "notes/c.md";
                let ytext = "note Y file";
                let mv = |id, from: &str, to: &str| {
                    Op::Rename(w::intent::Rename {
                        id,
                        from: from.into(),
                        to: to.into(),
                        if_revision: None,
                        update_refs: false,
                    })
                };
                p.op(mv(RID, PATH, "notes/b.md"));
                p.drive();
                sync(&mut p, &mut h);
                p.op(Op::Create(Create {
                    id: y,
                    path: Some(c.into()),
                    type_name: None,
                    body: None,
                    frontmatter: None,
                    document: Some(Text::Inline(ytext.into())),
                }));
                p.drive();
                sync(&mut p, &mut h);
                h.r.fence_report(h.s, vec![]).unwrap();
                let s = session(&mut h.r);
                let claim = |path: &str, body: &str| FenceEditor {
                    path: path.into(),
                    dirty: false,
                    buffer: revision(body.as_bytes()),
                };
                let claims = || vec![claim(c, ytext), claim(PATH, draft)];
                h.r.fence_report(s, claims()).unwrap();

                p.op(mv(y, c, PATH));
                p.drive();
                sync(&mut p, &mut h);
                assert_eq!(h.r.store().record(&y).unwrap().unwrap().path, PATH);
                let observer = session(&mut h.r);
                let claimed =
                    h.r.fence_report(observer, vec![claim(PATH, draft)])
                        .is_err();
                if !claimed {
                    h.r.fence_report(observer, vec![]).unwrap();
                }

                let report = if report_first {
                    Some(h.r.fence_report(s, vec![claim(PATH, draft)]))
                } else {
                    None
                };
                let typing = "new words written after opening Y";
                save_file(&mut p, &mut h, typing);
                let x = h.r.store().hold(&RID).unwrap();
                let wrong = x
                    .as_ref()
                    .is_some_and(|hold| hold.mine == w::snapshot::TextOrBlob::Text(typing.into()));
                eprintln!(
                    "MOVED_MEMBER bind_x={bind_x} report_first={report_first} claimed={claimed} rejoin_ok={} frame_ok={} report={report:?} old_hold_received_new_typing={wrong} x={x:?} y={:?}",
                    false,
                    false,
                    h.r.store().record(&y).unwrap()
                );
                if wrong {
                    failures.push((bind_x, report_first));
                }
            }
            assert!(
                failures.is_empty(),
                "accepted join and fresh typing on X (bound X, repeated report): {failures:?}"
            );
        }

        #[test]
        fn r11_shared_reuse_after_unverified_source() {
            let mut unresolved = Vec::new();
            for (joined, shape) in [(false, "binary"), (true, "absent"), (true, "binary")] {
                let (svc, mut p, mut h) =
                    open_pair(&format!("r11-unverified-{joined}-{shape}"), "original");
                if joined {
                    h.r.room_join(h.s, RID).unwrap();
                }
                let sync = |p: &mut Node, h: &mut Node| {
                    for _ in 0..3 {
                        h.drive();
                        p.drive();
                    }
                };
                if shape == "binary" {
                    fs::write(h.file(), b"caf\xe9").unwrap();
                } else {
                    fs::remove_file(h.file()).unwrap();
                }
                let y = B16([78; 16]);
                p.op(Op::Rename(w::intent::Rename {
                    id: RID,
                    from: PATH.into(),
                    to: "notes/b.md".into(),
                    if_revision: None,
                    update_refs: false,
                }));
                p.drive();
                sync(&mut p, &mut h);
                p.op(Op::Create(Create {
                    id: y,
                    path: Some(PATH.into()),
                    type_name: None,
                    body: None,
                    frontmatter: None,
                    document: Some(Text::Inline("valid Y".into())),
                }));
                p.drive();
                sync(&mut p, &mut h);
                p.op(Op::Delete(w::intent::Delete {
                    id: RID,
                    base_revision: None,
                    if_revision: None,
                }));
                p.drive();
                sync(&mut p, &mut h);
                h.r.fence_report(h.s, vec![]).unwrap();
                let cycle = |p: &mut Node, h: &mut Node| {
                    for _ in 0..3 {
                        observe_pair(p, h);
                        h.advance(20_000);
                        sync(p, h);
                    }
                };
                cycle(&mut p, &mut h);
                let attempt = |h: &mut Node| {
                    h.r.fence_report(
                        h.s,
                        vec![FenceEditor {
                            path: PATH.into(),
                            dirty: false,
                            buffer: revision(b"valid Y"),
                        }],
                    )
                    .unwrap();
                    let join = h.r.room_join(h.s, y);
                    let offer = h.r.store().hold(&RID).unwrap();
                    let displayed = h.r.list_holds(h.s).unwrap();
                    let answer = if join.is_err() && offer.is_none() {
                        Some(
                            h.r.resolve_hold(h.s, RID, r::api::HoldResolution::TakeTheirs)
                                .unwrap_err()
                                .0
                                .code,
                        )
                    } else {
                        None
                    };
                    eprintln!(
                        "RESERVATION joined={joined} {shape} accepted={} old_choice={} holds={displayed:?} answer_error={answer:?}",
                        join.is_ok(),
                        offer.is_some()
                    );
                    !(join.is_err() && offer.is_none())
                };
                if !attempt(&mut h) {
                    let (dir, now) = (h.dir.clone(), h.now.clone());
                    drop(h);
                    h = reopen(&svc, dir, 2, now);
                    cycle(&mut p, &mut h);
                    let unrepaired = attempt(&mut h);
                    eprintln!("REOPEN UNREPAIRED joined={joined} {shape} recovered={unrepaired}");
                    // The user restores an ordinary UTF-8 text file, then reopens the editor.
                    fs::write(h.file(), "valid Y").unwrap();
                    cycle(&mut p, &mut h);
                    let warm = attempt(&mut h);
                    let (dir, now) = (h.dir.clone(), h.now.clone());
                    drop(h);
                    h = reopen(&svc, dir, 2, now);
                    cycle(&mut p, &mut h);
                    let cold = attempt(&mut h);
                    eprintln!(
                        "RECOVERY joined={joined} {shape} warm={warm} cold={cold} file={:?}",
                        fs::read(h.file())
                    );
                    unresolved.push((joined, shape, warm, cold));
                }
            }
            assert!(
                unresolved.is_empty(),
                "refused file with no answer on its original ID, and recovery (warm,cold): {unresolved:?}"
            );
        }

        #[derive(Debug, Copy, Clone)]
        enum WindowSave {
            Changed,
            Rewritten,
            Touched,
        }

        #[test]
        fn changed_save_during_a_pending_rename_continues_the_displayed_file() {
            save_with_pending_owner(WindowSave::Changed)
        }

        #[test]
        fn rewriting_the_displayed_draft_during_a_pending_rename_queues_no_document() {
            save_with_pending_owner(WindowSave::Rewritten)
        }

        #[test]
        fn touching_the_displayed_draft_during_a_pending_rename_queues_no_document() {
            save_with_pending_owner(WindowSave::Touched)
        }

        fn save_with_pending_owner(action: WindowSave) {
            use w::snapshot::TextOrBlob;
            let base = "---\nstatus: old\n---\nbase";
            let head = "---\nstatus: new\n---\nbase";
            let draft = "---\nstatus: holder title\n---\nprivate X";

            for &bind_x in &[false, true][..] {
                let (_, mut p, mut h) =
                    open_pair(&format!("optimistic-save-{action:?}-{bind_x}"), base);
                let sync = |p: &mut Node, h: &mut Node| {
                    for _ in 0..3 {
                        h.drive();
                        p.drive();
                    }
                };
                if bind_x {
                    h.r.room_join(h.s, RID).unwrap();
                }
                p.change(Some(base), head);
                sync(&mut p, &mut h);
                let (cb, _) = h.callback();
                h.r.fence_result(h.s, cb, FenceResult::BufferChanged(draft.into()))
                    .unwrap();
                save_file(&mut p, &mut h, draft);
                let y = B16([72; 16]);
                let c = "notes/c.md";
                let ytext = "note Y file";
                let mv = |id, from: &str, to: &str| {
                    Op::Rename(w::intent::Rename {
                        id,
                        from: from.into(),
                        to: to.into(),
                        if_revision: None,
                        update_refs: false,
                    })
                };
                p.op(mv(RID, PATH, "notes/b.md"));
                p.drive();
                sync(&mut p, &mut h);
                p.op(Op::Create(Create {
                    id: y,
                    path: Some(c.into()),
                    type_name: None,
                    body: None,
                    frontmatter: None,
                    document: Some(Text::Inline(ytext.into())),
                }));
                p.drive();
                sync(&mut p, &mut h);
                h.r.fence_report(h.s, vec![]).unwrap();
                let s = session(&mut h.r);
                let claim = |path: &str, body: &str| FenceEditor {
                    path: path.into(),
                    dirty: false,
                    buffer: revision(body.as_bytes()),
                };
                let claims = || vec![claim(c, ytext), claim(PATH, draft)];
                h.r.fence_report(s, claims()).unwrap();
                if bind_x {
                    h.r.room_join(s, y).unwrap();
                }
                h.log.faults.offline = true;
                let rename = h.op(mv(y, c, PATH));
                assert_eq!(h.r.store().pending(None, 100).unwrap().len(), 1);
                let prior = fs::metadata(h.file()).unwrap().modified().unwrap();
                let typing = "new words written after opening Y";
                match action {
                    WindowSave::Changed => fs::write(h.file(), typing).unwrap(),
                    WindowSave::Rewritten => fs::write(h.file(), draft).unwrap(),
                    WindowSave::Touched => (),
                }
                // Force a distinct mtime even on a coarse or very fast filesystem.
                fs::File::open(h.file())
                    .unwrap()
                    .set_modified(prior + std::time::Duration::from_secs(1))
                    .unwrap();
                observe_pair(&mut p, &mut h);
                let queue = h.r.store().pending(None, 100).unwrap();
                let docs: Vec<_> = queue
                    .iter()
                    .flat_map(|p| &p.mutation.ops)
                    .filter_map(|op| match op {
                        w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) => Some(d),
                        _ => None,
                    })
                    .collect();
                assert_eq!(
                    h.r.store().hold(&RID).unwrap().unwrap().mine,
                    TextOrBlob::Text(draft.into())
                );
                match action {
                    WindowSave::Changed => {
                        assert_eq!(docs.len(), 1);
                        let doc = docs[0];
                        assert_eq!(doc.id, y);
                        assert_eq!(doc.base.as_ref().unwrap().doc, Text::Inline(draft.into()));
                        assert_eq!(doc.new.as_ref().unwrap().doc, Text::Inline(typing.into()));
                    }
                    _ => assert!(docs.is_empty(), "{action:?} in room={bind_x}: {docs:?}"),
                }
                h.log.faults.offline = false;
                h.r.on_log_push(LogPush::Reconnected);
                sync(&mut p, &mut h);
                assert_eq!(
                    h.r.receipt(h.s, rename.mutation).unwrap().state,
                    w::client::ReceiptState::Confirmed
                );
                assert_eq!(
                    h.r.store().hold(&RID).unwrap().unwrap().mine,
                    TextOrBlob::Text(draft.into())
                );
                assert_eq!(h.r.store().record(&y).unwrap().unwrap().doc, ytext);
                if matches!(action, WindowSave::Changed) {
                    assert_eq!(
                        h.r.store().hold(&y).unwrap().unwrap().mine,
                        TextOrBlob::Text(typing.into())
                    );
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), typing);
                }
            }
        }

        const R12_ROOM: bool = true;
        #[test]
        fn r13_join_confirmed_y_while_x_draft_is_displayed() {
            const BASE: &str = "---\ntitle: X\n---\nfirst";
            const MINE: &str = "---\ntitle: X\n---\nmatching body";
            const PEER: &str = "---\ntitle: X\n---\npeer body";
            const Y: &str = "---\ntitle: Y\n---\nmatching body";
            let (_, mut p, mut h) = open_pair("r13-confirmed-y-join", BASE);
            h.r.room_join(h.s, RID).unwrap();
            h.log.faults.offline = true;
            save_file(&mut p, &mut h, MINE);
            p.change(Some(BASE), PEER);
            p.drive();
            h.log.faults.offline = false;
            h.r.on_log_push(LogPush::Reconnected);
            r12_sync(&mut p, &mut h);
            h.r.fence_report(
                h.s,
                vec![FenceEditor {
                    path: PATH.into(),
                    buffer: revision(MINE.as_bytes()),
                    dirty: false,
                }],
            )
            .unwrap();
            p.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: "notes/now-x.md".into(),
                update_refs: false,
                if_revision: None,
            }));
            r12_sync(&mut p, &mut h);
            let y = B16([88; 16]);
            p.op(Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline(Y.into())),
            }));
            r12_sync(&mut p, &mut h);
            h.r.fence_report(
                h.s,
                vec![FenceEditor {
                    path: PATH.into(),
                    buffer: revision(MINE.as_bytes()),
                    dirty: false,
                }],
            )
            .unwrap();
            assert_eq!(fs::read_to_string(h.file()).unwrap(), MINE);
            assert_eq!(
                h.r.store().hold(&RID).unwrap().unwrap().mine,
                w::snapshot::TextOrBlob::Text(MINE.into())
            );
            assert_eq!(h.r.store().record_at(PATH).unwrap(), Some(y));
            assert_eq!(h.r.sync_status().pending, 0);
            let join = h.r.room_join(h.s, y);
            assert_eq!(join.unwrap_err().0.code, "conflict");
            h.r.resolve_hold(h.s, RID, r::api::HoldResolution::TakeTheirs)
                .unwrap();
            h.r.room_join(h.s, y).unwrap();
        }

        #[test]
        fn r13_snapshot_delete_and_reuse_keeps_draft_on_original() {
            const BASE: &str = "---\ntitle: start\n---\nbase";
            const MINE: &str = "---\ntitle: start\n---\nX private";
            const PEER: &str = "---\ntitle: start\n---\npeer";
            let (svc, mut p, mut h) = open_pair("snapshot-deleted-room-draft", BASE);
            let y = B16([98; 16]);
            h.r.room_join(h.s, RID).unwrap();
            h.log.faults.offline = true;
            save_file(&mut p, &mut h, MINE);
            p.change(Some(BASE), PEER);
            p.drive();
            h.log.faults.offline = false;
            h.r.on_log_push(LogPush::Reconnected);
            r12_sync(&mut p, &mut h);
            h.r.fence_report(
                h.s,
                vec![FenceEditor {
                    path: PATH.into(),
                    dirty: false,
                    buffer: revision(MINE.as_bytes()),
                }],
            )
            .unwrap();
            h.r.testing_set_entropy(Box::new(r::crypto::TestEntropy::new(84)));
            h.log.faults.offline = true;
            p.op(Op::Delete(w::intent::Delete {
                id: RID,
                base_revision: None,
                if_revision: None,
            }));
            p.drive();
            p.op(Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("new Y".into())),
            }));
            p.drive();
            p.r.build_snapshot_now().unwrap();
            p.drive();
            svc.compact(&COL, p.r.head().seq);
            h.log.faults.offline = false;
            let _ = h.log.poll_pushes();
            h.r.on_log_push(LogPush::Reconnected);
            r12_sync(&mut p, &mut h);
            assert_eq!(h.r.stats.snapshots_installed, 1);
            h.observe();
            h.advance(16_001);
            h.observe();
            r12_sync(&mut p, &mut h);
            let wrong =
                h.r.store()
                    .hold(&y)
                    .unwrap()
                    .is_some_and(|q| q.mine == w::snapshot::TextOrBlob::Text(MINE.into()));
            if wrong {
                h.r.resolve_hold(h.s, y, r::api::HoldResolution::KeepMine)
                    .unwrap();
                r12_sync(&mut p, &mut h);
            }
            assert_eq!(
                p.r.store().record(&y).unwrap().unwrap().doc,
                "new Y",
                "without another write, X's draft reached the peer on Y"
            );
            assert!(!wrong);
        }

        #[test]
        fn r13_empty_observed_draft_crosses_reuse() {
            const BASE: &str = "source before clear";
            let (svc, mut p, mut h) = open_pair("r13-empty-cross", BASE);
            h.r.room_join(h.s, RID).unwrap();
            h.log.faults.offline = true;
            fs::write(h.file(), "").unwrap();
            h.observe();
            for _ in 0..3 {
                h.advance(3100);
                h.r.observe(None).unwrap();
                h.drive();
            }
            p.change(Some(BASE), "other edit");
            p.drive();
            h.log.faults.offline = false;
            h.r.on_log_push(LogPush::Reconnected);
            r12_sync(&mut p, &mut h);
            h.r.fence_report(
                h.s,
                vec![FenceEditor {
                    path: PATH.into(),
                    dirty: false,
                    buffer: revision(b""),
                }],
            )
            .unwrap();
            p.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: "notes/moved-x.md".into(),
                update_refs: false,
                if_revision: None,
            }));
            p.drive();
            let y = B16([98; 16]);
            p.op(Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("nonempty Y".into())),
            }));
            p.drive();
            p.r.build_snapshot_now().unwrap();
            p.drive();
            svc.compact(&COL, p.r.head().seq);
            let _ = h.log.poll_pushes();
            h.r.on_log_push(LogPush::Reconnected);
            r12_sync(&mut p, &mut h);
            assert_eq!(h.r.stats.snapshots_installed, 1);
            for _ in 0..3 {
                h.advance(16_000);
                h.r.observe(None).unwrap();
                h.drive();
                h.observe();
                r12_sync(&mut p, &mut h);
            }
            let wrong =
                h.r.store()
                    .hold(&y)
                    .unwrap()
                    .is_some_and(|h| h.mine == w::snapshot::TextOrBlob::Text(String::new()));
            if wrong {
                h.r.resolve_hold(h.s, y, r::api::HoldResolution::KeepMine)
                    .unwrap();
                r12_sync(&mut p, &mut h);
            }
            let actual = p.r.store().record(&y).unwrap().unwrap().doc;
            assert_eq!(actual, "nonempty Y");
        }
        #[test]
        fn r13_crash_between_inner_rename_and_file_index() {
            interrupted_handoff(false, true, false);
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
        #[test]
        fn r13_snapshot_cut_unclaimed() {
            interrupted_handoff(true, false, false);
        }
        #[test]
        fn a_cut_before_handoff_recovers_from_the_old_room_row() {
            interrupted_handoff(false, true, true);
            interrupted_handoff(true, false, true);
        }

        fn interrupted_handoff(snapshot: bool, claimed: bool, before: bool) {
            const MINE: &str = "unconfirmed X only";
            let (svc, mut p, mut h) = open_pair(
                &format!("r13-crash-window-{snapshot}-{before}-{claimed}"),
                "base",
            );
            h.r.room_join(h.s, RID).unwrap();
            h.log.faults.offline = true;
            save_file(&mut p, &mut h, MINE);
            p.change(Some("base"), "peer text");
            p.drive();
            h.log.faults.offline = false;
            h.r.on_log_push(LogPush::Reconnected);
            r12_sync(&mut p, &mut h);
            if claimed {
                h.r.fence_report(
                    h.s,
                    vec![FenceEditor {
                        path: PATH.into(),
                        buffer: revision(MINE.as_bytes()),
                        dirty: false,
                    }],
                )
                .unwrap();
            } else {
                h.r.close(h.s);
                h.s = session(&mut h.r);
            }
            p.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: "notes/r13crash.md".into(),
                update_refs: false,
                if_revision: None,
            }));
            p.drive();
            let y = B16([98; 16]);
            let create_y = |p: &mut Node| {
                p.op(Op::Create(Create {
                    id: y,
                    path: Some(PATH.into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline("only Y".into())),
                }));
                p.drive();
            };
            if snapshot {
                create_y(&mut p);
                p.r.build_snapshot_now().unwrap();
                p.drive();
                svc.compact(&COL, p.r.head().seq);
                let _ = h.log.poll_pushes();
                h.r.on_log_push(LogPush::Reconnected);
            }
            h.r.store()
                .testing_stop_at_inner_commit("notes/r13crash.md", before);
            assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| h.drive())).is_err());
            let dir = h.dir.clone();
            let now = h.now.clone();
            // Copy the committed database and WAL before any original SQLite handle closes.
            // Reopening this image does not get a graceful Drop of the original connection.
            let cut = dir.join("cut-image");
            fs::create_dir_all(&cut).unwrap();
            for name in ["state.db", "state.db-wal"] {
                let from = dir.join(name);
                if from.exists() {
                    fs::copy(from, cut.join(name)).unwrap();
                }
            }
            drop(h);
            fs::rename(dir.join("vault"), cut.join("vault")).unwrap();
            let durable = open_store(&cut);
            let offered = durable.hold(&RID).unwrap();
            let index = durable.disk_state(PATH).map(|d| (d.id, d.rev));
            assert_ne!(
                index,
                Some((Some(RID), revision(MINE.as_bytes()))),
                "the index cannot durably precede the choice"
            );
            if before {
                assert!(
                    durable
                        .editor_writes()
                        .unwrap()
                        .iter()
                        .any(|r| r.room_file.as_ref().is_some_and(|h| h.record == RID))
                );
            }
            drop(durable);
            if !snapshot {
                create_y(&mut p);
            }
            let mut h = reopen(&svc, cut, 2, now);
            for _ in 0..3 {
                h.observe();
                h.advance(16001);
                r12_sync(&mut p, &mut h);
            }
            if !before {
                assert!(
                    offered.is_some_and(|h| h.mine == w::snapshot::TextOrBlob::Text(MINE.into()))
                );
            }
            let mine = w::snapshot::TextOrBlob::Text(MINE.into());
            assert!(
                h.r.store()
                    .hold(&RID)
                    .unwrap()
                    .is_some_and(|h| h.mine == mine)
            );
            assert_eq!(fs::read_to_string(h.file()).unwrap(), MINE);
            let duplicate = h.r.store().hold(&y).unwrap();
            if !before && snapshot && !claimed {
                assert!(
                    duplicate.is_some(),
                    "pristine main re-offers the unclaimed file on Y"
                );
            }
            if let Some(duplicate) = duplicate {
                assert_eq!(duplicate.mine, mine);
                h.r.resolve_hold(h.s, y, r::api::HoldResolution::TakeTheirs)
                    .unwrap();
                r12_sync(&mut p, &mut h);
                assert_eq!(h.r.store().record(&y).unwrap().unwrap().doc, "only Y");
                for _ in 0..2 {
                    h.advance(16_001);
                    h.observe();
                    r12_sync(&mut p, &mut h);
                }
                assert_eq!(p.r.store().record(&y).unwrap().unwrap().doc, "only Y");
                assert_eq!(fs::read_to_string(h.file()).unwrap(), MINE);
                assert_eq!(
                    h.r.store().disk_state(PATH).map(|d| (d.id, d.rev)),
                    Some((Some(RID), revision(MINE.as_bytes())))
                );
                assert!(h.r.store().hold(&y).unwrap().is_none());
                assert_eq!(h.r.store().hold(&RID).unwrap().unwrap().mine, mine);
            }
        }

        #[test]
        fn r14_keep_both_copies_the_bytes_credited_to_x() {
            replacement_with_a_later_save(r::api::HoldResolution::KeepBoth);
        }

        #[test]
        fn r14_verified_handoff_offers_its_observation() {
            replacement_with_a_later_save(r::api::HoldResolution::KeepMine);
        }

        #[test]
        fn take_theirs_discards_the_newly_offered_body_on_x() {
            replacement_with_a_later_save(r::api::HoldResolution::TakeTheirs);
        }

        fn replacement_with_a_later_save(answer: r::api::HoldResolution) {
            const BASE: &str = "---\ntitle: initial\n---\nparagraph";
            const PEER: &str = "---\ntitle: peer\n---\nparagraph";
            const SHOWN: &str = "---\ntitle: holder\n---\nparagraph";
            const LATE: &str = "---\ntitle: holder\n---\nnever displayed violet";
            let (svc, mut p, mut h) =
                open_pair(&format!("replacement-with-later-save-{answer:?}"), BASE);
            let y = B16([91; 16]);
            h.r.fence_report(h.s, vec![r12_claim(PATH, BASE)]).unwrap();
            assert_eq!(h.r.sync_status().pending, 0);
            assert_eq!(fs::read_to_string(h.file()).unwrap(), BASE);
            h.r.room_join(h.s, RID).unwrap();
            p.change(Some(BASE), PEER);
            r12_sync(&mut p, &mut h);
            let (cb, _) = h.callback();
            h.r.fence_result(h.s, cb, FenceResult::BufferChanged(SHOWN.into()))
                .unwrap();
            save_file(&mut p, &mut h, SHOWN);
            let shown = h.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(shown.mine, w::snapshot::TextOrBlob::Text(SHOWN.into()));
            let owed = h.r.store().editor_writes().unwrap().remove(0).steps;
            assert_eq!(owed.len(), 1);
            h.report(h.s, LATE).unwrap();
            fs::write(h.file(), LATE).unwrap();
            p.op(r12_mv(RID, PATH, "notes/new-x.md"));
            p.drive();
            p.op(Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("successor".into())),
            }));
            p.drive();
            p.r.build_snapshot_now().unwrap();
            p.drive();
            svc.compact(&COL, p.r.head().seq);
            let _ = h.log.poll_pushes();
            h.r.on_log_push(LogPush::Reconnected);
            r12_sync(&mut p, &mut h);
            h.observe();
            h.advance(16001);
            h.observe();
            r12_sync(&mut p, &mut h);
            assert_eq!(
                h.r.store().disk_state(PATH).map(|s| (s.id, s.rev)),
                Some((Some(RID), revision(LATE.as_bytes())))
            );
            let offer = h.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(offer.mine, w::snapshot::TextOrBlob::Text(LATE.into()));
            assert_eq!(offer.base, shown.base);
            assert_eq!(offer.theirs, shown.theirs);
            assert_eq!(h.r.store().editor_writes().unwrap()[0].steps, owed);
            let receipt = h.r.resolve_hold(h.s, RID, answer.clone()).unwrap();
            if matches!(answer, r::api::HoldResolution::KeepMine) {
                assert_eq!(
                    receipt.problem.unwrap().reason.as_deref(),
                    Some("path_conflict")
                );
                assert_eq!(h.r.store().hold(&RID).unwrap().unwrap().mine, offer.mine);
                return;
            }
            r12_sync(&mut p, &mut h);
            h.r.fence_report(h.s, vec![]).unwrap();
            for _ in 0..3 {
                h.advance(16001);
                h.observe();
                p.observe();
                r12_sync(&mut p, &mut h);
            }
            for device in [&p, &h] {
                let docs = device.r.confirmed_records().unwrap();
                assert_eq!(docs.iter().find(|r| r.id == y).unwrap().doc, "successor");
                assert_eq!(
                    docs.iter()
                        .any(|r| r.id != RID && r.id != y && r.doc == LATE),
                    matches!(answer, r::api::HoldResolution::KeepBoth)
                );
            }
        }

        fn concurrent_room_replacement(
            tag: &str,
            replace_inode: bool,
        ) -> (FakeLogService, Node, Node, B16) {
            let (svc, mut p, mut h) = open_pair(
                &format!("concurrent-replacement-{tag}-{replace_inode}"),
                "base",
            );
            h.r.room_join(h.s, RID).unwrap();
            h.log.faults.offline = true;
            save_file(&mut p, &mut h, "first X draft");
            p.change(Some("base"), "peer text");
            p.drive();
            h.log.faults.offline = false;
            h.r.on_log_push(LogPush::Reconnected);
            r12_sync(&mut p, &mut h);
            h.r.fence_report(
                h.s,
                vec![FenceEditor {
                    path: PATH.into(),
                    dirty: false,
                    buffer: revision(b"first X draft"),
                }],
            )
            .unwrap();
            let y = B16([91; 16]);
            p.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: "notes/final-X.md".into(),
                update_refs: false,
                if_revision: None,
            }));
            p.drive();
            p.op(Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("only Y".into())),
            }));
            p.drive();
            p.r.build_snapshot_now().unwrap();
            p.drive();
            svc.compact(&COL, p.r.head().seq);
            let _ = h.log.poll_pushes();
            h.r.on_log_push(LogPush::Reconnected);
            let filename = h.file();
            h.r.store()
                .testing_before_room_observation(Box::new(move || {
                    if replace_inode {
                        let new = filename.with_extension("new");
                        fs::write(&new, "latest X only").unwrap();
                        fs::rename(new, filename).unwrap();
                    } else {
                        fs::write(filename, "latest X only").unwrap();
                    }
                }));
            r12_sync(&mut p, &mut h);
            (svc, p, h, y)
        }
        fn check_save_after_handoff(replace_inode: bool, saved: &str, restart: bool) {
            let (svc, mut p, mut h, y) =
                concurrent_room_replacement(&format!("{saved}-{restart}"), replace_inode);
            if restart {
                let dir = h.dir.clone();
                let now = h.now.clone();
                drop(h);
                h = reopen(&svc, dir, 2, now);
            }
            fs::write(h.file(), saved).unwrap();
            h.r.observe(Some(&[PATH.into()])).unwrap();
            h.advance(16_001);
            h.observe();
            let choices = h.r.store().holds().unwrap();
            let mine = |id| choices.iter().find(|q| q.id == id).map(|q| &q.mine);
            assert_eq!(
                mine(RID),
                Some(&w::snapshot::TextOrBlob::Text("latest X only".into()))
            );
            assert_eq!(mine(y), Some(&w::snapshot::TextOrBlob::Text(saved.into())));
            assert_eq!(fs::read_to_string(h.file()).unwrap(), saved);
            assert!(
                h.r.store()
                    .editor_writes()
                    .unwrap()
                    .iter()
                    .all(|r| r.room_file.is_none())
            );
            r12_sync(&mut p, &mut h);
            assert_eq!(p.r.store().record(&y).unwrap().unwrap().doc, "only Y");
        }
        #[test]
        fn r15_return_to_preliminary_read() {
            check_save_after_handoff(false, "first X draft", false);
        }
        #[test]
        fn r15_replaced_inode_restoration() {
            check_save_after_handoff(true, "first X draft", false);
        }
        #[test]
        fn a_later_in_place_save_at_the_reused_name_leaves_xs_offer_unchanged() {
            for restart in [false, true] {
                check_save_after_handoff(false, "another X draft", restart);
            }
        }

        #[test]
        fn r14_read_race_must_retire_replaced_binding() {
            for replace_inode in [false, true] {
                let (svc, mut p, mut h, y) =
                    concurrent_room_replacement("read-race", replace_inode);
                for _ in 0..3 {
                    h.observe();
                    h.advance(16001);
                    r12_sync(&mut p, &mut h);
                }
                let dir = h.dir.clone();
                let now = h.now.clone();
                drop(h);
                let mut h = reopen(&svc, dir, 2, now);
                for _ in 0..3 {
                    h.observe();
                    h.advance(16001);
                    r12_sync(&mut p, &mut h);
                }
                let offers = h.r.store().holds().unwrap();
                eprintln!(
                    "RACE reopened offers={offers:?} rows={:?}",
                    h.r.store().editor_writes().unwrap()
                );
                // Refuse the foreign draft. Restore the confirmed file, clear any other
                // displayed choices, then report its actual bytes before attempting to join.
                for q in offers {
                    h.r.resolve_hold(h.s, q.id, r::api::HoldResolution::TakeTheirs)
                        .unwrap();
                    r12_sync(&mut p, &mut h);
                }
                fs::write(h.file(), "only Y").unwrap();
                for _ in 0..3 {
                    h.observe();
                    h.advance(16001);
                    r12_sync(&mut p, &mut h);
                }
                let claims = vec![FenceEditor {
                    path: PATH.into(),
                    dirty: false,
                    buffer: revision(b"only Y"),
                }];
                h.r.fence_report(h.s, claims).unwrap();
                for q in h.r.list_holds(h.s).unwrap() {
                    h.r.resolve_hold(h.s, q.id, r::api::HoldResolution::TakeTheirs)
                        .unwrap();
                }
                let accessible = h.r.list_holds(h.s).unwrap();
                let join = h.r.room_join(h.s, y);
                eprintln!(
                    "RACE end Y={:?} file={:?} choices={accessible:?} room_join={join:?} rows={:?} pending={}",
                    h.r.store().record(&y).unwrap().map(|r| r.doc),
                    fs::read_to_string(h.file()).ok(),
                    h.r.store().editor_writes().unwrap(),
                    h.r.sync_status().pending
                );
                assert!(join.is_ok());
                {
                    let dir = h.dir.clone();
                    let now = h.now.clone();
                    drop(h);
                    let mut again = reopen(&svc, dir, 2, now);
                    for _ in 0..3 {
                        again.observe();
                        again.advance(16001);
                        r12_sync(&mut p, &mut again);
                    }
                    let file = fs::read_to_string(again.file()).unwrap();
                    again
                        .r
                        .fence_report(
                            again.s,
                            vec![FenceEditor {
                                path: PATH.into(),
                                dirty: false,
                                buffer: revision(file.as_bytes()),
                            }],
                        )
                        .unwrap();
                    let choices = again.r.list_holds(again.s).unwrap();
                    for q in &choices {
                        again
                            .r
                            .resolve_hold(again.s, q.id, r::api::HoldResolution::TakeTheirs)
                            .unwrap();
                        r12_sync(&mut p, &mut again);
                    }
                    let joined = again.r.room_join(again.s, y);
                    assert!(joined.is_ok());
                    eprintln!(
                        "RACE second reopen Y={:?} file={file:?} choices={choices:?} now_choices={:?} pending={} room_join={joined:?} rows={:?}",
                        again.r.store().record(&y).unwrap().map(|r| r.doc),
                        again.r.list_holds(again.s).unwrap(),
                        again.r.sync_status().pending,
                        again.r.store().editor_writes().unwrap()
                    );
                }
                assert!(
                    join.is_ok(),
                    "confirmed Y cannot bind after answering all choices and restoring Y's verified file"
                );
            }
        }
        #[test]
        fn r14_atomic_reuse_retires_the_restored_source() {
            let (_, mut p, mut h) =
                open_pair("atomic-reuse-malformed", "---\ntitle: initial\n---\nbody");
            h.r.room_join(h.s, RID).unwrap();
            let peer = "---\ntitle: peer\n---\nbody";
            let shown = "---\ntitle: holder\n---\nbody";
            p.change(Some("---\ntitle: initial\n---\nbody"), peer);
            r12_sync(&mut p, &mut h);
            let (cb, _) = h.callback();
            h.r.fence_result(h.s, cb, FenceResult::BufferChanged(shown.into()))
                .unwrap();
            save_file(&mut p, &mut h, shown);
            assert!(h.r.store().hold(&RID).unwrap().is_some());
            fs::write(h.file(), [0xff, 0xfe]).unwrap();
            let y = B16([91; 16]);
            let del = Op::Delete(w::intent::Delete {
                id: RID,
                if_revision: None,
                base_revision: None,
            });
            let create = Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("Y text".into())),
            });

            p.r.submit(
                p.s,
                SubmitParams {
                    ops: vec![del, create],
                    room: None,
                    wait: None,
                    mutation_id: None,
                    mutation_ids: None,
                    conflict_mode: None,
                    timezone: None,
                    allow_partial: None,
                    dry_run: None,
                    include: None,
                    validation: None,
                    source: None,
                },
            )
            .unwrap();
            p.drive();
            r12_sync(&mut p, &mut h);
            for _ in 0..2 {
                h.observe();
                h.advance(16001);
                r12_sync(&mut p, &mut h);
            }
            fs::write(h.file(), "Y text").unwrap();
            h.observe();
            h.advance(16001);
            h.observe();
            assert!(h.r.testing_file_claim(h.s, PATH));
            let leaked =
                h.r.store().editor_writes().unwrap().into_iter().any(|r| {
                    r.path == PATH && r.room_file.as_ref().is_some_and(|f| f.record == RID)
                });
            assert!(
                !leaked,
                "atomic reuse left deleted X bound to readable Y after expiry"
            );
        }
        #[cfg(unix)]
        #[test]
        fn r15_permission_denied_at_expiry() {
            let (_, mut p, mut h) = open_pair("r15-read-denied", "---\ntitle: initial\n---\nbody");
            h.r.room_join(h.s, RID).unwrap();
            let peer = "---\ntitle: peer\n---\nbody";
            let shown = "---\ntitle: holder\n---\nbody";
            p.change(Some("---\ntitle: initial\n---\nbody"), peer);
            r12_sync(&mut p, &mut h);
            let (cb, _) = h.callback();
            h.r.fence_result(h.s, cb, FenceResult::BufferChanged(shown.into()))
                .unwrap();
            save_file(&mut p, &mut h, shown);
            assert!(h.r.store().hold(&RID).unwrap().is_some());
            fs::write(h.file(), [0xff, 0xfe]).unwrap();
            let y = B16([91; 16]);
            let del = Op::Delete(w::intent::Delete {
                id: RID,
                if_revision: None,
                base_revision: None,
            });
            let create = Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("Y text".into())),
            });

            p.r.submit(
                p.s,
                SubmitParams {
                    ops: vec![del, create],
                    room: None,
                    wait: None,
                    mutation_id: None,
                    mutation_ids: None,
                    conflict_mode: None,
                    timezone: None,
                    allow_partial: None,
                    dry_run: None,
                    include: None,
                    validation: None,
                    source: None,
                },
            )
            .unwrap();
            p.drive();
            r12_sync(&mut p, &mut h);
            assert!(h.r.store().record(&y).unwrap().is_some());
            assert!(
                h.r.store()
                    .editor_writes()
                    .unwrap()
                    .iter()
                    .all(|r| r.room_file.is_none())
            );
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(h.file(), fs::Permissions::from_mode(0)).unwrap();
            let err = fs::read(h.file()).unwrap_err();
            assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
            assert!(h.r.store().editor_file_base(PATH).is_err());
            let owed = h.r.store().editor_writes().unwrap()[0].steps.clone();
            assert_eq!(owed.len(), 2);
            for _ in 0..3 {
                h.advance(16_001);
                let rows = h.r.store().editor_writes().unwrap();
                assert_eq!(rows.len(), 1);
                assert!(rows[0].room_file.is_none());
                assert_eq!(rows[0].steps, owed);
                assert!(h.r.testing_file_claim(h.s, PATH));
                assert!(!h.r.testing_room_deadline(PATH));
            }
            fs::set_permissions(h.file(), fs::Permissions::from_mode(0o600)).unwrap();
            for _ in 0..2 {
                h.observe();
                h.advance(16001);
                r12_sync(&mut p, &mut h);
            }
            fs::write(h.file(), "Y text").unwrap();
            h.observe();
            h.advance(16001);
            h.observe();
            let leaked =
                h.r.store().editor_writes().unwrap().into_iter().any(|r| {
                    r.path == PATH && r.room_file.as_ref().is_some_and(|f| f.record == RID)
                });
            assert!(
                !leaked,
                "atomic reuse left deleted X bound to readable Y after expiry"
            );
        }
        #[test]
        fn r14_unreadable_interval() {
            for oversized in [false, true] {
                for second in [false, true] {
                    for reuse in [false, true] {
                        for late in [false, true] {
                            let (_, mut p, mut h) = open_pair(
                                &format!("interval-{oversized}-{second}-{reuse}-{late}"),
                                "base",
                            );
                            h.r.room_join(h.s, RID).unwrap();
                            let other = session(&mut h.r);
                            if second {
                                h.r.room_join(other, RID).unwrap();
                            }
                            h.log.faults.offline = true;
                            save_file(&mut p, &mut h, "blue draft");
                            p.change(Some("base"), "peer");
                            p.drive();
                            h.log.faults.offline = false;
                            h.r.on_log_push(LogPush::Reconnected);
                            r12_sync(&mut p, &mut h);
                            h.r.fence_report(
                                h.s,
                                vec![FenceEditor {
                                    path: PATH.into(),
                                    dirty: false,
                                    buffer: revision(b"blue draft"),
                                }],
                            )
                            .unwrap();
                            let before_move = h.r.store().hold(&RID).unwrap();
                            if oversized {
                                fs::File::create(h.file())
                                    .unwrap()
                                    .set_len(1048577)
                                    .unwrap();
                            } else {
                                fs::write(h.file(), [0xff, 0xfe]).unwrap();
                            }
                            p.op(Op::Rename(w::intent::Rename {
                                id: RID,
                                from: PATH.into(),
                                to: "notes/moved.md".into(),
                                update_refs: false,
                                if_revision: None,
                            }));
                            r12_sync(&mut p, &mut h);
                            assert!(
                                h.r.store()
                                    .editor_writes()
                                    .unwrap()
                                    .iter()
                                    .all(|r| r.room_file.is_none())
                            );
                            let y = B16([91; 16]);
                            if reuse {
                                p.op(Op::Create(Create {
                                    id: y,
                                    path: Some(PATH.into()),
                                    type_name: None,
                                    frontmatter: None,
                                    body: None,
                                    document: Some(Text::Inline("new Y".into())),
                                }));
                                r12_sync(&mut p, &mut h);
                            }
                            let before = h.r.testing_file_claim(h.s, PATH);
                            if late {
                                h.advance(16001);
                                h.observe();
                            }
                            fs::write(h.file(), "restored blue").unwrap();
                            for _ in 0..2 {
                                h.observe();
                                h.advance(16001);
                                r12_sync(&mut p, &mut h);
                            }
                            let ends=h.r.take_pushes().into_iter().filter(|(s,push)|*s==h.s && matches!(push,Push::RoomEnd{record,reason} if *record==RID && *reason=="file_released")).count();
                            let holder = h.r.room_send(h.s, RID, vec![2]).is_ok();
                            let observer = h.r.room_send(other, RID, vec![3]).is_ok();
                            let hold = |id| h.r.store().hold(&id).unwrap().map(|q| q.mine);
                            eprintln!(
                                "INTERVAL {oversized} {second} {reuse} {late} initial_claim={before} final_claim={} rows={:?} x={:?} y={:?} idx={:?} file={:?} ends={ends} holder={holder} observer={observer}",
                                h.r.testing_file_claim(h.s, PATH),
                                h.r.store()
                                    .editor_writes()
                                    .unwrap()
                                    .iter()
                                    .map(|r| (&r.path, &r.disk, &r.steps))
                                    .collect::<Vec<_>>(),
                                hold(RID),
                                hold(y),
                                h.r.store().disk_state(PATH).map(|r| (r.id, r.rev)),
                                fs::read_to_string(h.file()).ok()
                            );
                            if let Some(choice) = &before_move {
                                assert_eq!(hold(RID).as_ref(), Some(&choice.mine));
                            }
                            assert_eq!(
                                hold(y),
                                reuse
                                    .then(|| w::snapshot::TextOrBlob::Text("restored blue".into()))
                            );
                            let rows = h.r.store().editor_writes().unwrap();
                            let [ordinary] = rows.as_slice() else {
                                panic!("expected the claimed ordinary row: {rows:?}")
                            };
                            assert!(ordinary.room_file.is_none());
                            assert_eq!(ordinary.path, PATH);
                            assert_eq!(ordinary.disk.as_deref(), Some("restored blue"));
                            assert_eq!(ordinary.steps.len(), usize::from(reuse));
                            if let Some(owed) = ordinary.steps.first() {
                                assert_eq!(owed.target.as_deref(), Some("new Y"));
                                assert_eq!(owed.expected.as_deref(), Some("new Y"));
                            }
                            assert_eq!(observer, second);
                            assert_eq!(ends, 1);
                            assert!(!holder);
                            assert!(h.r.testing_file_claim(h.s, PATH));
                        }
                    }
                }
            }
        }
        fn r12_sync(p: &mut Node, h: &mut Node) {
            for _ in 0..3 {
                p.drive();
                h.drive();
            }
        }
        fn r12_mv(id: B16, from: &str, to: &str) -> Op {
            Op::Rename(w::intent::Rename {
                id,
                from: from.into(),
                to: to.into(),
                if_revision: None,
                update_refs: false,
            })
        }
        fn r12_claim(path: &str, text: &str) -> FenceEditor {
            FenceEditor {
                path: path.into(),
                buffer: revision(text.as_bytes()),
                dirty: false,
            }
        }
        fn r12_ends(h: &mut Node, id: B16) -> Vec<&'static str> {
            h.r.take_pushes()
                .into_iter()
                .filter_map(|(s, e)| match e {
                    Push::RoomEnd { record, reason } if s == h.s && id == record => Some(reason),
                    _ => None,
                })
                .collect()
        }
        fn r12_member(h: &mut Node, stage: &str) {
            let ends = r12_ends(h, RID);
            let send = h.r.room_send(h.s, RID, vec![8]);
            eprintln!(
                "MEMBER {stage}: ends={ends:?} send={send:?} rows={:?}",
                h.r.store().editor_writes().unwrap()
            );
            assert!(
                ends.is_empty() && send.is_ok(),
                "{stage} lost its membership"
            );
        }
        #[test]
        fn r12_peer_rename_preserves_open_member() {
            let (_, mut p, mut h) = open_pair("r12-peer-clean", "holder");
            h.r.room_join(h.s, RID).unwrap();
            p.op(r12_mv(RID, PATH, "notes/new.md"));
            r12_sync(&mut p, &mut h);
            eprintln!(
                "peer rename record={:?}, old file={:?}, new file={:?}",
                h.r.store().record(&RID).unwrap(),
                fs::read_to_string(h.file()),
                fs::read_to_string(h.dir.join("vault/notes/new.md"))
            );
            r12_member(&mut h, "before reporting renamed path");
            h.r.fence_report(h.s, vec![r12_claim("notes/new.md", "holder")])
                .unwrap();
            r12_member(&mut h, "after reporting renamed path");
        }
        #[test]
        fn r12_local_renames_preserve_open_member() {
            for name in [
                "notes/new.md",
                "notes/A.md",
                "notes/é.md",
                "notes/e\u{301}.md",
            ] {
                let (_, mut p, mut h) = open_pair("r12-local-move", "holder");
                h.r.room_join(h.s, RID).unwrap();
                fs::rename(h.file(), h.dir.join("vault").join(name)).unwrap();
                h.observe();
                h.advance(3100);
                h.observe();
                r12_sync(&mut p, &mut h);
                r12_member(&mut h, name);
                let actual = p.r.store().record(&RID).unwrap().unwrap().path;
                eprintln!("LOCAL {name:?} actual={actual:?}");
                if actual != PATH {
                    h.r.fence_report(h.s, vec![r12_claim(&actual, "holder")])
                        .unwrap();
                    r12_member(&mut h, "local destination claimed");
                }
            }
        }
        #[test]
        fn r12_retiring_old_path_with_current_binding() {
            let base = "---\nstatus: old\n---\nbase";
            let changed = "---\nstatus: peer\n---\nbase";
            let mine = "---\nstatus: old tab\n---\nprivate A";
            let (_, mut p, mut h) = open_pair("r12-two-claims", base);
            if R12_ROOM {
                h.r.room_join(h.s, RID).unwrap();
            }
            p.change(Some(base), changed);
            r12_sync(&mut p, &mut h);
            let (cb, _) = h.callback();
            h.r.fence_result(h.s, cb, FenceResult::BufferChanged(mine.into()))
                .unwrap();
            save_file(&mut p, &mut h, mine);
            let dest = "notes/b.md";
            p.op(r12_mv(RID, PATH, dest));
            r12_sync(&mut p, &mut h);
            let current = h.r.store().record(&RID).unwrap().unwrap();
            fs::write(h.dir.join("vault").join(dest), &current.doc).unwrap();
            h.r.fence_report(
                h.s,
                vec![r12_claim(PATH, mine), r12_claim(dest, &current.doc)],
            )
            .unwrap();
            if R12_ROOM {
                h.r.room_join(h.s, RID).unwrap();
                h.r.room_send(h.s, RID, vec![1]).unwrap();
            }
            eprintln!(
                "TWO before rows={:?}, holds={:?}",
                h.r.store().editor_writes().unwrap(),
                h.r.store().holds().unwrap()
            );
            let _ = r12_ends(&mut h, RID);
            p.op(Op::Create(Create {
                id: B16([87; 16]),
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("Y".into())),
            }));
            r12_sync(&mut p, &mut h);
            let ends = r12_ends(&mut h, RID);
            let send = if R12_ROOM {
                Some(h.r.room_send(h.s, RID, vec![2]))
            } else {
                None
            };
            eprintln!(
                "TWO after rows={:?} ends={ends:?} send={send:?} holds={:?}",
                h.r.store().editor_writes().unwrap(),
                h.r.store().holds().unwrap()
            );
            assert!(
                ends.is_empty() && send.is_none_or(|r| r.is_ok()),
                "Y taking a.md removed the session bound on X at b.md"
            );
        }
        #[test]
        fn r12_canonical_destination_trace() {
            for (from, to) in [
                ("notes/a.md", "notes/A.md"),
                ("notes/Café.md", "notes/Cafe\u{301}.md"),
            ] {
                let (_, mut p, mut h) = open_pair("r12-normalization", "holder");
                if from != PATH {
                    p.op(r12_mv(RID, PATH, from));
                    r12_sync(&mut p, &mut h);
                }
                h.r.fence_report(h.s, vec![r12_claim(from, "holder")])
                    .unwrap();
                h.r.room_join(h.s, RID).unwrap();
                fs::rename(h.dir.join("vault").join(from), h.dir.join("vault").join(to)).unwrap();
                h.observe();
                h.advance(3100);
                h.observe();
                r12_sync(&mut p, &mut h);
                let row = p.r.store().record(&RID).unwrap();
                let ends = r12_ends(&mut h, RID);
                let send = h.r.room_send(h.s, RID, vec![7]);
                eprintln!(
                    "CANON from={from:?} to={to:?} record={row:?} ends={ends:?} send={send:?} disk={:?}",
                    fs::read_to_string(h.dir.join("vault").join(to))
                );
                assert!(ends.is_empty());
                send.unwrap();
            }
        }

        #[test]
        fn r13_retire_after_non_text_source() {
            for restored in [true, false] {
                let (_, mut p, mut h) = open_pair("r13-unver", "original");
                let observer = session(&mut h.r);
                h.r.room_join(h.s, RID).unwrap();
                h.r.room_join(observer, RID).unwrap();
                save_file(&mut p, &mut h, "my draft");
                p.change(Some("original"), "peer");
                r12_sync(&mut p, &mut h);
                fs::write(h.file(), [0xff, 0xfe]).unwrap();
                p.op(Op::Rename(w::intent::Rename {
                    id: RID,
                    from: PATH.into(),
                    to: "notes/r13b.md".into(),
                    update_refs: false,
                    if_revision: None,
                }));
                r12_sync(&mut p, &mut h);
                assert!(h.r.testing_file_claim(h.s, PATH));
                if restored {
                    fs::write(h.file(), "restored draft").unwrap();
                }
                h.observe();
                h.advance(16001);
                h.observe();
                r12_sync(&mut p, &mut h);
                let rows = h.r.store().editor_writes().unwrap();
                let row = rows.iter().find(|r| r.path == PATH);
                if restored {
                    let row = row.unwrap();
                    assert!(row.room_file.is_none());
                    assert_eq!(row.disk.as_deref(), Some("restored draft"));
                } else {
                    let row = row.expect("the holder still claims the unverified file");
                    assert!(row.room_file.is_none() && row.disk.is_none() && row.steps.is_empty());
                    assert!(h.r.testing_file_claim(h.s, PATH));
                    assert_eq!(fs::read(h.file()).unwrap(), [0xff, 0xfe]);
                }
                assert_eq!(r12_ends(&mut h, RID), ["file_released"]);
                assert!(h.r.room_send(observer, RID, vec![3]).is_ok());
                assert!(h.r.room_send(h.s, RID, vec![2]).is_err());
            }
        }

        include!("file_reopen/r12_room_state.rs");

        #[test]
        fn rename_over_x_while_x_owns_the_name_updates_its_choice() {
            use std::os::unix::fs::MetadataExt;
            const OLD: &str = "---\ntitle: initial\n---\nbody";
            const PEER: &str = "---\ntitle: peer\n---\nbody";
            const MINE: &str = "---\ntitle: holder\n---\nonly X owned this private draft";
            for room in [false, true] {
                let (svc, mut p, mut h) = open_pair("older-replacement-main", OLD);
                let file = h.file();
                let backup = h.dir.join("historical-X");
                fs::copy(&file, &backup).unwrap();
                let original_inode = fs::metadata(&file).unwrap().ino();
                let backup_inode = fs::metadata(&backup).unwrap().ino();
                assert_ne!(original_inode, backup_inode);
                if room {
                    h.r.room_join(h.s, RID).unwrap();
                }
                p.change(Some(OLD), PEER);
                for _ in 0..3 {
                    p.drive();
                    h.drive();
                }
                let (cb, _) = h.callback();
                h.r.fence_result(h.s, cb, FenceResult::BufferChanged(MINE.into()))
                    .unwrap();
                save_file(&mut p, &mut h, MINE);
                let hold = h.r.store().hold(&RID).unwrap().unwrap();
                assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(MINE.into()));
                assert_eq!(fs::read_to_string(&file).unwrap(), MINE);
                assert_eq!(fs::metadata(&file).unwrap().ino(), original_inode);
                eprintln!(
                    "BEFORE X.mine={:?} actual inode={original_inode} archived inode={backup_inode}",
                    hold.mine
                );
                assert_eq!(h.r.store().record_at(PATH).unwrap(), Some(RID));
                if room {
                    h.r.store()
                        .testing_before_room_observation(Box::new(move || {
                            fs::rename(backup, file).unwrap();
                        }));
                } else {
                    fs::rename(backup, file).unwrap();
                    h.r.observe(Some(&[PATH.into()])).unwrap();
                    assert_eq!(
                        h.r.store().hold(&RID).unwrap().unwrap().mine,
                        w::snapshot::TextOrBlob::Text(OLD.into())
                    );
                }
                let y = B16([91; 16]);
                p.op(Op::Rename(w::intent::Rename {
                    id: RID,
                    from: PATH.into(),
                    to: "notes/new-x.md".into(),
                    update_refs: false,
                    if_revision: None,
                }));
                p.drive();
                p.op(Op::Create(Create {
                    id: y,
                    path: Some(PATH.into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline("only Y".into())),
                }));
                p.drive();
                p.r.build_snapshot_now().unwrap();
                p.drive();
                svc.compact(&COL, p.r.head().seq);
                let _ = h.log.poll_pushes();
                h.r.on_log_push(LogPush::Reconnected);
                for _ in 0..3 {
                    p.drive();
                    h.drive();
                }
                assert_eq!(h.r.store().record_at(PATH).unwrap(), Some(y));
                let final_hold = h.r.store().hold(&RID).unwrap().unwrap();
                eprintln!("AFTER OWNERSHIP CHANGE mine={:?}", final_hold.mine);
                assert_eq!(final_hold.mine, w::snapshot::TextOrBlob::Text(OLD.into()));
            }
        }
        #[test]
        fn r16_prior_mine_survives_external_replacement() {
            let (_, mut p, mut h) = open_pair("r16-prior-mine", "---\ntitle: initial\n---\nbody");
            h.r.room_join(h.s, RID).unwrap();
            let peer = "---\ntitle: peer\n---\nbody";
            let shown = "---\ntitle: holder\n---\nbody";
            p.change(Some("---\ntitle: initial\n---\nbody"), peer);
            r12_sync(&mut p, &mut h);
            let (cb, _) = h.callback();
            h.r.fence_result(h.s, cb, FenceResult::BufferChanged(shown.into()))
                .unwrap();
            save_file(&mut p, &mut h, shown);
            assert!(h.r.store().hold(&RID).unwrap().is_some());
            let unique = "---\ntitle: holder\n---\nonly X owned this private draft";
            fs::write(h.file(), unique).unwrap();
            h.r.observe(Some(&[PATH.into()])).unwrap();
            assert_eq!(
                h.r.store().hold(&RID).unwrap().unwrap().mine,
                w::snapshot::TextOrBlob::Text(unique.into())
            );
            fs::write(h.file(), [0xff, 0xfe]).unwrap();
            let y = B16([91; 16]);
            let del = Op::Delete(w::intent::Delete {
                id: RID,
                if_revision: None,
                base_revision: None,
            });
            let create = Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("Y text".into())),
            });

            p.r.submit(
                p.s,
                SubmitParams {
                    ops: vec![del, create],
                    room: None,
                    wait: None,
                    mutation_id: None,
                    mutation_ids: None,
                    conflict_mode: None,
                    timezone: None,
                    allow_partial: None,
                    dry_run: None,
                    include: None,
                    validation: None,
                    source: None,
                },
            )
            .unwrap();
            p.drive();
            r12_sync(&mut p, &mut h);
            assert!(h.r.store().record(&y).unwrap().is_some());

            assert!(
                h.r.store()
                    .editor_writes()
                    .unwrap()
                    .iter()
                    .all(|r| r.room_file.is_none())
            );
            let before = h.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(before.mine, w::snapshot::TextOrBlob::Text(unique.into()));
            let new = h.file().with_extension("incoming");
            fs::write(&new, "Y independent replacement").unwrap();
            fs::rename(new, h.file()).unwrap();
            h.r.observe(Some(&[PATH.into()])).unwrap();
            h.advance(16001);
            r12_sync(&mut p, &mut h);
            let mut keep = false;
            for device in [&p, &h] {
                let choices = device.r.store().holds().unwrap();
                let docs = device.r.confirmed_records().unwrap();
                let mut dirs = vec![device.dir.join("vault")];
                let mut matching = Vec::new();
                while let Some(dir) = dirs.pop() {
                    for entry in fs::read_dir(dir).unwrap() {
                        let path = entry.unwrap().path();
                        if path.is_dir() {
                            dirs.push(path);
                        } else if fs::read(&path).ok().is_some_and(|b| b == unique.as_bytes()) {
                            matching.push(path);
                        }
                    }
                }
                let side = w::snapshot::TextOrBlob::Text(unique.into());
                keep |= docs.iter().any(|d| d.doc == unique)
                    || choices.iter().any(|q| {
                        q.mine == side
                            || q.base.as_ref() == Some(&side)
                            || q.theirs.as_ref() == Some(&side)
                    })
                    || !matching.is_empty();
                eprintln!(
                    "LOST side={} choices={choices:?} docs={:?} matching_files={matching:?}",
                    device.n,
                    docs.iter().map(|r| (&r.path, &r.doc)).collect::<Vec<_>>()
                );
            }
            assert!(
                keep,
                "independent replacement removed X's previously offered mine from records, choices, and files on both devices"
            );
        }
        fn r16_successor(atomic: bool, exact: bool, report: bool) {
            r16_successor_on(atomic, exact, report, false);
        }
        #[test]
        fn r16_reopened_successor_replace() {
            r16_successor_on(true, false, false, true);
        }
        #[test]
        fn r16_reopened_successor_exact() {
            r16_successor_on(false, true, false, true);
        }
        #[test]
        fn r16_reopened_successor_edit() {
            r16_successor_on(false, false, true, true);
        }
        fn r16_successor_on(atomic: bool, exact: bool, report: bool, restart: bool) {
            let (svc, mut p, mut h, y) = concurrent_room_replacement(
                &format!("r16-Y-{atomic}-{exact}-{report}-{restart}"),
                false,
            );
            if restart {
                fs::write(h.file(), [0xff, 0xfe]).unwrap();
                let dir = h.dir.clone();
                let now = h.now.clone();
                drop(h);
                h = reopen(&svc, dir, 2, now);
            }

            let body = if exact {
                "only Y"
            } else {
                "only Y plus a Y edit"
            };
            let before = h.r.store().hold(&RID).unwrap();
            let rows = h.r.store().editor_writes().unwrap();
            eprintln!(
                "BEFORE {before:?} {rows:?} y={:?}",
                h.r.store().record(&y).unwrap()
            );
            assert!(rows.iter().all(|r| r.room_file.is_none()));
            if report {
                h.r.fence_report(
                    h.s,
                    vec![FenceEditor {
                        path: PATH.into(),
                        dirty: true,
                        buffer: revision(body.as_bytes()),
                    }],
                )
                .unwrap();
            }
            let inode_before =
                std::os::unix::fs::MetadataExt::ino(&fs::metadata(h.file()).unwrap());
            if atomic {
                let temp = h.file().with_extension("incoming");
                fs::write(&temp, body).unwrap();
                fs::rename(temp, h.file()).unwrap();
            } else {
                fs::write(h.file(), body).unwrap();
            }
            let inode_after = std::os::unix::fs::MetadataExt::ino(&fs::metadata(h.file()).unwrap());
            assert_eq!(inode_before != inode_after, atomic);
            let obs = h.r.store_mut().observe(Some(&[PATH.into()])).unwrap();
            eprintln!("DELIVERY inodes={inode_before}/{inode_after} observations={obs:?}");
            h.r.ingest(obs);
            h.advance(16001);
            h.observe();
            r12_sync(&mut p, &mut h);
            let choices = h.r.store().holds().unwrap();
            eprintln!(
                "OWNER atomic={atomic} exact={exact} report={report} choices={choices:?} index={:?} rows={:?}",
                h.r.store().disk_state(PATH),
                h.r.store().editor_writes().unwrap()
            );
            if h.r
                .store()
                .hold(&RID)
                .unwrap()
                .is_some_and(|q| q.mine == w::snapshot::TextOrBlob::Text(body.into()))
            {
                let a =
                    h.r.resolve_hold(h.s, RID, r::api::HoldResolution::KeepBoth)
                        .unwrap();
                r12_sync(&mut p, &mut h);
                eprintln!(
                    "ANSWER {a:?} records={:?}",
                    p.r.confirmed_records()
                        .unwrap()
                        .iter()
                        .map(|r| (&r.path, &r.doc))
                        .collect::<Vec<_>>()
                );
                panic!("X offers bytes saved for Y");
            }
        }
        #[test]
        fn r16_successor_exact() {
            r16_successor(false, true, false)
        }
        #[test]
        fn r16_successor_editor() {
            r16_successor(false, false, true)
        }
        #[test]
        fn r16_successor_replacement() {
            r16_successor(true, false, false)
        }
        fn r16_churn(close: bool) {
            let (_, _, mut h, y) =
                concurrent_room_replacement(&format!("r16-churn-{close}"), false);
            fs::write(h.file(), [0xff, 0xfe]).unwrap();
            assert!(!h.r.testing_room_deadline(PATH));
            for i in 0..4 {
                h.advance(9000);
                if close {
                    h.r.close(h.s);
                    h.s = session(&mut h.r);
                } else {
                    h.r.fence_report(h.s, vec![]).unwrap();
                }
                h.r.fence_report(
                    h.s,
                    vec![FenceEditor {
                        path: PATH.into(),
                        dirty: true,
                        buffer: revision(b"only Y"),
                    }],
                )
                .unwrap();
                let next = h.r.testing_room_deadline(PATH);
                let room =
                    h.r.store()
                        .editor_writes()
                        .unwrap()
                        .into_iter()
                        .find(|r| r.path == PATH)
                        .and_then(|r| r.room_file);
                eprintln!("CHURN close={close} i={i} next={next:?} room={room:?}");
                assert!(room.is_none());
            }
            // Restore verified Y with a claimed editor and attempt admission after the original wait.
            let bound = h.r.testing_room_deadline(PATH);
            fs::write(h.file(), "only Y").unwrap();
            h.r.fence_report(
                h.s,
                vec![FenceEditor {
                    path: PATH.into(),
                    dirty: false,
                    buffer: revision(b"only Y"),
                }],
            )
            .unwrap();
            eprintln!("CHURN JOIN {:?}", h.r.room_join(h.s, y));
            assert!(
                !bound,
                "report or session churn kept the vacated binding alive without a replica reopen"
            );
        }
        #[test]
        fn r16_report_churn() {
            r16_churn(false)
        }
        #[test]
        fn r16_session_churn() {
            r16_churn(true)
        }
        #[cfg(unix)]
        #[test]
        fn r16_missing_unreadable() {
            use std::os::unix::fs::PermissionsExt;
            let (_, mut p, mut h) = open_pair("r16-missing-denied", "base");
            h.r.room_join(h.s, RID).unwrap();
            fs::remove_file(h.file()).unwrap();
            h.r.observe(Some(&[PATH.into()])).unwrap();
            p.op(r12_mv(RID, PATH, "notes/new-x.md"));
            r12_sync(&mut p, &mut h);
            assert!(h.r.testing_awaiting_room_move(PATH));
            assert_eq!(
                h.r.store().record(&RID).unwrap().unwrap().path,
                "notes/new-x.md"
            );
            fs::write(h.file(), "independent file").unwrap();
            fs::set_permissions(h.file(), fs::Permissions::from_mode(0)).unwrap();
            for _ in 0..3 {
                h.r.store_mut().request_rescan();
                h.advance(16001);
            }
            let waiting = h.r.testing_awaiting_room_move(PATH);
            let rooms = h.r.store().editor_writes().unwrap();
            eprintln!("MOVE WAIT {waiting} {rooms:?}");
            fs::set_permissions(h.file(), fs::Permissions::from_mode(0o600)).unwrap();
            assert!(
                rooms.iter().all(|r| r.room_file.is_none()),
                "vacated missing-source row remains past its move window"
            );
        }
        #[cfg(unix)]
        fn expire_unreadable_move(tag: &str) -> (Node, B16) {
            use std::os::unix::fs::PermissionsExt;
            let (_, mut p, mut h) = open_pair(tag, "base");
            let z = B16([78; 16]);
            let zp = "notes/z.md";
            p.op(Op::Create(Create {
                id: z,
                path: Some(zp.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("z".into())),
            }));
            r12_sync(&mut p, &mut h);
            h.r.fence_report(
                h.s,
                vec![
                    FenceEditor {
                        path: PATH.into(),
                        dirty: false,
                        buffer: revision(b"base"),
                    },
                    FenceEditor {
                        path: zp.into(),
                        dirty: true,
                        buffer: revision(b"z"),
                    },
                ],
            )
            .unwrap();
            h.r.room_join(h.s, RID).unwrap();
            let version = |s: &str| DocVersion {
                path: zp.into(),
                doc: Text::Inline(s.into()),
            };
            let m = h
                .op(Op::Document(Document {
                    id: z,
                    base: Some(version("z")),
                    new: Some(version("Z updated")),
                    if_revision: None,
                }))
                .mutation;
            r12_sync(&mut p, &mut h);
            assert_eq!(h.publication(m), Some(PublishState::Publishing));
            fs::remove_file(h.file()).unwrap();
            h.r.observe(Some(&[PATH.into()])).unwrap();
            p.op(r12_mv(RID, PATH, "notes/new-x.md"));
            r12_sync(&mut p, &mut h);
            assert_eq!(
                h.r.store().record(&RID).unwrap().unwrap().path,
                "notes/new-x.md"
            );
            fs::write(h.file(), "replacement").unwrap();
            fs::set_permissions(h.file(), fs::Permissions::from_mode(0)).unwrap();
            assert!(h.r.observe(Some(&[PATH.into()])).is_err());
            for _ in 0..3 {
                h.advance(310001);
            }
            fs::set_permissions(h.file(), fs::Permissions::from_mode(0o600)).unwrap();
            (h, m)
        }

        #[cfg(unix)]
        #[test]
        fn r16_foreign_receipt() {
            let (mut h, mutation) = expire_unreadable_move("r16-foreign-timeout");
            assert_eq!(h.publication(mutation), Some(PublishState::NotPublished));
        }

        #[cfg(unix)]
        #[test]
        fn r16_failed_move_health() {
            let (mut h, _) = expire_unreadable_move("r16-health-timeout");
            assert!(h.r.list_holds(h.s).is_ok());
        }
        fn r16_cost(other: bool) {
            let (_, mut p, mut h) = open_pair(&format!("r16-cost-{other}"), "base");
            let z = "notes/ordinary.md";
            p.op(Op::Create(Create {
                id: B16([71; 16]),
                path: Some(z.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("z".into())),
            }));
            r12_sync(&mut p, &mut h);
            if other {
                h.r.room_join(h.s, RID).unwrap();
            }
            fs::write(h.dir.join("vault").join(z), "ordinary edit").unwrap();
            let obs = h.r.store_mut().observe(Some(&[z.into()])).unwrap();
            assert_eq!(obs.len(), 1);
            assert_eq!(obs[0].path, z);
            let (checks, paths) = h.r.testing_editor_path_lookups();
            h.r.ingest(obs);
            let (after_checks, after_paths) = h.r.testing_editor_path_lookups();
            eprintln!(
                "unrelated room={other}: room-index checks={}, editor-path probes={}",
                after_checks - checks,
                after_paths - paths
            );
            assert_eq!(after_checks - checks, 1);
            assert_eq!(after_paths - paths, 8 + usize::from(other));
        }
        #[test]
        fn r16_cost_no_room() {
            r16_cost(false)
        }
        #[test]
        fn r16_cost_unrelated_room() {
            r16_cost(true)
        }
        #[cfg(unix)]
        fn held_destination(deny: bool, late: bool) {
            use std::os::unix::fs::PermissionsExt;
            let base = "---\ntitle: initial\n---\nbody";
            let peer = "---\ntitle: peer\n---\nbody";
            let mine = "---\ntitle: holder\n---\nbody";
            let (_, mut p, mut h) = open_pair(&format!("r17-held-destination-{deny}-{late}"), base);
            p.change(Some(base), peer);
            r12_sync(&mut p, &mut h);
            let (cb, _) = h.callback();
            h.r.fence_result(h.s, cb, FenceResult::BufferChanged(mine.into()))
                .unwrap();
            save_file(&mut p, &mut h, mine);
            p.op(r12_mv(RID, PATH, "notes/former.md"));
            r12_sync(&mut p, &mut h);
            let hold = h.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(hold.path, PATH);
            let x = B16([71; 16]);
            let source = "notes/source.md";
            p.op(Op::Create(Create {
                id: x,
                path: Some(source.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("clean X".into())),
            }));
            r12_sync(&mut p, &mut h);
            let source_file = h.dir.join("vault").join(source);
            assert_eq!(fs::read_to_string(&source_file).unwrap(), "clean X");
            h.r.fence_report(h.s, vec![r12_claim(source, "clean X")])
                .unwrap();
            assert_eq!(h.r.sync_status().pending, 0);
            h.r.room_join(h.s, x).unwrap();
            p.op(r12_mv(x, source, PATH));
            r12_sync(&mut p, &mut h);
            let at = h.r.store().record(&x).unwrap().unwrap().path;
            assert_eq!(at, PATH);
            if deny {
                fs::set_permissions(&source_file, fs::Permissions::from_mode(0)).unwrap();
            }
            for _ in 0..4 {
                h.advance(310001);
                r12_sync(&mut p, &mut h);
            }
            if deny {
                fs::set_permissions(&source_file, fs::Permissions::from_mode(0o600)).unwrap();
            }
            let rows = h.r.store().editor_writes().unwrap();
            let ordinary = rows
                .iter()
                .find(|row| row.path == source)
                .expect("claimed source");
            assert!(ordinary.steps.is_empty());
            assert_eq!(ordinary.disk.as_deref(), Some("clean X"));
            assert!(
                !rows
                    .iter()
                    .any(|r| r.path == source && r.room_file.is_some())
            );
            h.r.resolve_hold(h.s, RID, r::api::HoldResolution::TakeTheirs)
                .unwrap();
            for _ in 0..3 {
                h.advance(16001);
                h.observe();
                r12_sync(&mut p, &mut h);
            }
            if late {
                let later = "independent edit of the vacated source";
                fs::write(&source_file, later).unwrap();
                h.r.observe(Some(&[source.into()])).unwrap();
                for _ in 0..3 {
                    h.advance(16001);
                    h.observe();
                    r12_sync(&mut p, &mut h);
                }
                assert!(h.r.store().hold(&x).unwrap().is_none());
                let offers = h.r.store().holds().unwrap();
                assert!(offers.iter().any(|q| q.path == source
                    && q.id != x
                    && q.id != RID
                    && q.mine == w::snapshot::TextOrBlob::Text(later.into())));
            }
        }
        #[cfg(unix)]
        #[test]
        fn r17_held_destination_readable() {
            held_destination(false, false);
        }
        #[cfg(unix)]
        #[test]
        fn r17_held_destination_unreadable() {
            held_destination(true, false);
        }
        #[cfg(unix)]
        #[test]
        fn r17_late_save_at_vacated_source() {
            held_destination(false, true);
        }
        #[cfg(unix)]
        #[test]
        fn r17_live_transient_file_error() {
            use std::os::unix::fs::PermissionsExt;
            let (_, mut p, mut h) = open_pair("r17_live_transient_file_error", "base");
            h.r.room_join(h.s, RID).unwrap();
            let file = h.file();
            fs::write(&file, "X late draft").unwrap();
            let restore = file.clone();
            h.r.store()
                .testing_before_room_observation(Box::new(move || {
                    fs::set_permissions(file, fs::Permissions::from_mode(0)).unwrap()
                }));
            h.r.store()
                .testing_after_room_observation(Box::new(move || {
                    fs::set_permissions(restore, fs::Permissions::from_mode(0o600)).unwrap()
                }));
            p.op(r12_mv(RID, PATH, "notes/new-x.md"));
            r12_sync(&mut p, &mut h);
            for _ in 0..3 {
                h.advance(310001);
                r12_sync(&mut p, &mut h);
            }
            let api = h.r.list_holds(h.s);
            assert!(api.is_ok());
            assert_eq!(h.r.head(), p.r.head());
        }
        #[cfg(unix)]
        #[test]
        fn r17_live_error_foreign_receipt() {
            use std::os::unix::fs::PermissionsExt;
            let (_, mut p, mut h) = open_pair("r17_live_error_foreign_receipt", "base");
            let z = B16([76; 16]);
            let zp = "notes/unrelated-z.md";
            p.op(Op::Create(Create {
                id: z,
                path: Some(zp.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("z".into())),
            }));
            r12_sync(&mut p, &mut h);
            h.r.fence_report(
                h.s,
                vec![
                    r12_claim(PATH, "base"),
                    FenceEditor {
                        path: zp.into(),
                        dirty: true,
                        buffer: revision(b"z"),
                    },
                ],
            )
            .unwrap();
            let v = |t: &str| DocVersion {
                path: zp.into(),
                doc: Text::Inline(t.into()),
            };
            let m = h
                .op(Op::Document(Document {
                    id: z,
                    base: Some(v("z")),
                    new: Some(v("Z updated")),
                    if_revision: None,
                }))
                .mutation;
            r12_sync(&mut p, &mut h);
            assert_eq!(h.publication(m), Some(PublishState::Publishing));
            h.r.room_join(h.s, RID).unwrap();
            let file = h.file();
            fs::write(&file, "X late draft").unwrap();
            let restore = file.clone();
            h.r.store()
                .testing_before_room_observation(Box::new(move || {
                    fs::set_permissions(file, fs::Permissions::from_mode(0)).unwrap()
                }));
            h.r.store()
                .testing_after_room_observation(Box::new(move || {
                    fs::set_permissions(restore, fs::Permissions::from_mode(0o600)).unwrap()
                }));
            p.op(r12_mv(RID, PATH, "notes/new-x.md"));
            r12_sync(&mut p, &mut h);
            for _ in 0..3 {
                h.advance(310001);
                r12_sync(&mut p, &mut h);
            }
            let api = h.r.list_holds(h.s);
            assert!(api.is_ok());
            assert_eq!(h.publication(m), Some(PublishState::NotPublished));
            assert_eq!(h.r.head(), p.r.head());
        }
        #[cfg(unix)]
        #[test]
        fn r17_permission_denied_steadily_during_live_rename() {
            use std::os::unix::fs::PermissionsExt;
            let (_, mut p, mut h) =
                open_pair("r17_permission_denied_steadily_during_live_rename", "base");
            let z = B16([76; 16]);
            let zp = "notes/unrelated-z.md";
            p.op(Op::Create(Create {
                id: z,
                path: Some(zp.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("z".into())),
            }));
            r12_sync(&mut p, &mut h);
            h.r.fence_report(
                h.s,
                vec![
                    r12_claim(PATH, "base"),
                    FenceEditor {
                        path: zp.into(),
                        dirty: true,
                        buffer: revision(b"z"),
                    },
                ],
            )
            .unwrap();
            let v = |t: &str| DocVersion {
                path: zp.into(),
                doc: Text::Inline(t.into()),
            };
            let m = h
                .op(Op::Document(Document {
                    id: z,
                    base: Some(v("z")),
                    new: Some(v("Z updated")),
                    if_revision: None,
                }))
                .mutation;
            r12_sync(&mut p, &mut h);
            assert_eq!(h.publication(m), Some(PublishState::Publishing));
            h.r.room_join(h.s, RID).unwrap();
            let file = h.file();
            fs::write(&file, "X late draft").unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0)).unwrap();
            p.op(r12_mv(RID, PATH, "notes/new-x.md"));
            r12_sync(&mut p, &mut h);
            fs::set_permissions(file, fs::Permissions::from_mode(0o600)).unwrap();
            for _ in 0..3 {
                h.advance(310001);
                r12_sync(&mut p, &mut h);
            }
            let api = h.r.list_holds(h.s);
            assert!(api.is_ok());
            assert_eq!(h.publication(m), Some(PublishState::NotPublished));
            assert_eq!(h.r.head(), p.r.head());
        }
        #[test]
        fn r17_expiry_should_propagate_non_file_error() {
            let (_, mut p, mut h) = open_pair("r17-index-corrupt-expiry", "base");
            h.r.room_join(h.s, RID).unwrap();
            fs::remove_file(h.file()).unwrap();
            h.r.observe(Some(&[PATH.into()])).unwrap();
            p.op(r12_mv(RID, PATH, "notes/new-x.md"));
            r12_sync(&mut p, &mut h);
            assert!(h.r.testing_awaiting_room_move(PATH));
            h.r.store()
                .testing_fail_scan_index(r::store::StoreError::Corrupt("expiry index".into()));
            h.advance(310001);
            let api = h.r.list_holds(h.s);
            assert!(
                api.is_err(),
                "the timer consumed a corrupt-index error as if it were an unreadable file"
            );
        }
        #[test]
        fn r17_handoff_should_propagate_index_failure() {
            let (_, mut p, mut h) = open_pair("r17-handoff-index-full", "base");
            h.r.room_join(h.s, RID).unwrap();
            fs::write(h.file(), "X draft").unwrap();
            h.r.store().testing_fail_room_base();
            h.r.store()
                .testing_fail_scan_index(r::store::StoreError::Full);
            p.op(r12_mv(RID, PATH, "notes/new-x.md"));
            r12_sync(&mut p, &mut h);
            assert!(
                h.r.list_holds(h.s).is_err(),
                "a file read failure masked an independent full index"
            );
            assert_eq!(fs::read_to_string(h.file()).unwrap(), "X draft");
        }

        #[test]
        fn r17_clean_atomic_reuse_preserves_ordinary_claim() {
            let mut claims = Vec::new();
            for value in ["base", "Y text"] {
                let (_, mut p, mut h) = open_pair(&format!("r17-clean-reuse-{value}"), "base");
                h.r.fence_report(h.s, vec![r12_claim(PATH, "base")])
                    .unwrap();
                h.r.room_join(h.s, RID).unwrap();
                assert!(h.r.testing_file_claim(h.s, PATH));
                let y = B16([91; 16]);
                let ops = vec![
                    Op::Delete(w::intent::Delete {
                        id: RID,
                        if_revision: None,
                        base_revision: None,
                    }),
                    Op::Create(Create {
                        id: y,
                        path: Some(PATH.into()),
                        type_name: None,
                        frontmatter: None,
                        body: None,
                        document: Some(Text::Inline(value.into())),
                    }),
                ];
                p.r.submit(
                    p.s,
                    SubmitParams {
                        ops,
                        room: None,
                        wait: None,
                        mutation_id: None,
                        mutation_ids: None,
                        allow_partial: None,
                        dry_run: None,
                        include: None,
                        validation: None,
                        source: None,
                        timezone: None,
                        conflict_mode: None,
                    },
                )
                .unwrap();
                r12_sync(&mut p, &mut h);
                assert_eq!(h.r.store().record_at(PATH).unwrap(), Some(y));
                let held = h.r.testing_file_claim(h.s, PATH);
                assert_eq!(fs::read_to_string(h.file()).unwrap(), "base");
                let pushes = h.r.take_pushes();
                let callbacks = pushes
                    .iter()
                    .filter(|(_, p)| matches!(p, Push::FenceApply { .. }))
                    .count();
                assert_eq!(callbacks, usize::from(value != "base"));
                let rows = h.r.store().editor_writes().unwrap();
                if value != "base" {
                    let [row] = rows.as_slice() else {
                        panic!("owed successor delivery {rows:?}")
                    };
                    assert!(row.room_file.is_none());
                    assert_eq!(row.disk.as_deref(), Some("base"));
                    let [step] = row.steps.as_slice() else {
                        panic!("successor steps {:?}", row.steps)
                    };
                    assert_eq!(step.target.as_deref(), Some(value));
                    assert_eq!(step.changed, [false, true]);
                } else {
                    assert!(rows.is_empty());
                }
                claims.push(held);
            }
            assert_eq!(claims, [true, true], "ordinary editor claim was revoked");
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
            assert_eq!(record_text(&peer).as_deref(), Some("A saved late"));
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
