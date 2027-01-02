//! `FileStore` over the in-memory platform, `MemStore` and `MemDiskDb`.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use mdbn_core::host::Clock;
use mdbn_replica::mem::{MemData, MemStore};
use mdbn_replica::store::{
    AttachmentClass, Content, Expect as RExpect, Observation, Observed, Provenance, Publish, Store,
    Tx,
};
use mdbn_wire::common::{B16, Uuid};

use crate::diskdb::{DiskDb, Kind, MemDiskDb};
use crate::platform::{CaseSensitivity, FileEvent, FileEventKind, RelPath, ReplaceStrategy};
use crate::publish::revision;
use crate::store::{Config, FileStore};
use crate::testing::MemPlatform;

#[derive(Clone, Default)]
struct TestClock(Rc<Cell<u64>>);

impl Clock for TestClock {
    fn now_ms(&self) -> u64 {
        self.0.get()
    }
}

impl TestClock {
    fn advance(&self, ms: u64) {
        self.0.set(self.0.get() + ms);
    }
}

type Fs = FileStore<MemPlatform, MemStore, MemDiskDb>;

struct World {
    p: Rc<MemPlatform>,
    data: Rc<RefCell<MemData>>,
    db: MemDiskDb,
    clock: TestClock,
}

impl World {
    fn new(strategy: ReplaceStrategy, case: CaseSensitivity) -> World {
        World {
            p: Rc::new(MemPlatform::new(strategy, case)),
            data: Rc::new(RefCell::new(MemData::default())),
            db: MemDiskDb::default(),
            clock: TestClock::default(),
        }
    }

    fn open(&self) -> Fs {
        self.open_with(Config::default())
    }

    fn open_with(&self, cfg: Config) -> Fs {
        FileStore::open(
            self.p.clone(),
            MemStore::shared(self.data.clone()),
            self.db.clone(),
            Box::new(self.clock.clone()),
            cfg,
        )
        .unwrap()
    }
}

#[test]
fn watcher_events_refresh_unsupported_name_notices() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open_with(Config {
        quiescence_ms: 0,
        ..Config::default()
    });
    let event = |path: &str, kind| FileEvent {
        path: RelPath::new(path).unwrap(),
        kind,
        id: None,
        cookie: None,
    };
    assert!(s.observe(None).unwrap().is_empty());
    let scanned = w.p.fs.log().len();
    w.p.fs.write_replace("nul.md", b"reserved").unwrap();
    s.on_events(&[event("nul.md", FileEventKind::Created)]);
    assert!(s.observe(None).unwrap().is_empty());
    assert!(s.stats.unsupported_paths["nul.md"].contains("reserved name"));
    w.p.fs.rename_over("nul.md", "null.md");
    s.on_events(&[
        event("nul.md", FileEventKind::Removed),
        event("null.md", FileEventKind::Created),
    ]);
    let observations = s.observe(None).unwrap();
    assert!(!s.stats.unsupported_paths.contains_key("nul.md"));
    assert!(observations.iter().any(|o| o.path == "null.md"));
    w.p.fs.write_replace("nul.md", b"reserved again").unwrap();
    s.on_events(&[event("nul.md", FileEventKind::Created)]);
    s.observe(None).unwrap();
    w.p.fs.unlink("nul.md");
    s.on_events(&[event("nul.md", FileEventKind::Removed)]);
    s.observe(None).unwrap();
    assert!(!s.stats.unsupported_paths.contains_key("nul.md"));
    for _ in 0..3 {
        w.p.fs
            .write_in_place("cache?/autosave.bin", b"cache")
            .unwrap();
        s.on_events(&[event("cache?/autosave.bin", FileEventKind::Changed)]);
        assert!(s.observe(None).unwrap().is_empty());
        assert!(s.stats.unsupported_paths["cache?/autosave.bin"].contains("'?'"));
    }
    assert!(
        w.p.fs.log()[scanned..]
            .iter()
            .all(|line| line.split_whitespace().nth(1) != Some("list")),
        "portable-name notices must not walk the collection on every autosave"
    );
}

#[test]
fn inclusion_leaves_out_media_classes_and_oversized_files_but_never_text() {
    use mdbn_wire::intent::{FileInclusion, MediaClass};
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    s.commit(Tx {
        settings: Some(FileInclusion {
            include: vec![MediaClass::Image, MediaClass::Other],
            exclude: None,
            max_size: Some(4),
        }),
        ..Tx::default()
    })
    .unwrap();
    w.p.fs.write_replace("clip.mp4", b"vid").unwrap();
    w.p.fs.write_replace("big.png", b"too large").unwrap();
    w.p.fs.write_replace("a.png", b"img").unwrap();
    w.p.fs
        .write_replace("long.md", b"longer than the cap\n")
        .unwrap();
    let paths = |obs: Vec<Observation>| {
        let mut p: Vec<String> = obs.into_iter().map(|o| o.path).collect();
        p.sort();
        p
    };
    s.request_rescan();
    assert_eq!(paths(s.observe(None).unwrap()), ["a.png", "long.md"]);
    let watched = ["clip.mp4".into(), "big.png".into()];
    assert!(
        s.observe(Some(&watched)).unwrap().is_empty(),
        "watcher events honour the policy too"
    );
}

#[test]
fn released_refusals_do_not_suppress_reverts_and_report_removal() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    w.p.fs.write_replace("a.bin", b"v1").unwrap();
    let first = s.observe(None).unwrap().remove(0);
    s.release_disk_observation(first.token).unwrap();
    assert!(
        !w.db
            .load()
            .unwrap()
            .iter()
            .any(|(kind, path, _)| *kind == Kind::Disk && path == b"a.bin")
    );
    w.p.fs.write_replace("a.bin", b"v2").unwrap();
    let second = s.observe(Some(&["a.bin".into()])).unwrap();
    assert_eq!(second.len(), 1);
    s.commit(Tx {
        ack_observations: vec![second[0].token],
        ..Tx::default()
    })
    .unwrap();
    w.p.fs.write_replace("a.bin", b"v1").unwrap();
    let reverted = s.observe(Some(&["a.bin".into()])).unwrap();
    assert_eq!(reverted.len(), 1);
    assert_eq!(attachment(&reverted[0]).map(|a| a.0), Some(revision(b"v1")));

    w.p.fs.write_replace("new.bin", b"refused").unwrap();
    let refused = s.observe(Some(&["new.bin".into()])).unwrap().remove(0);
    s.release_disk_observation(refused.token).unwrap();
    w.p.fs.rename_over("new.bin", "renamed.bin");
    let moved = s
        .observe(Some(&["new.bin".into(), "renamed.bin".into()]))
        .unwrap();
    assert!(moved.iter().any(|o| o.path == "new.bin" && o.now.is_none()));
    assert!(
        moved
            .iter()
            .any(|o| o.path == "renamed.bin" && o.now.is_some())
    );
    for o in &moved {
        s.release_disk_observation(o.token).unwrap();
    }
    w.p.fs.unlink("renamed.bin");
    let removed = s.observe(Some(&["renamed.bin".into()])).unwrap();
    assert!(
        removed
            .iter()
            .any(|o| o.path == "renamed.bin" && o.now.is_none())
    );
}

#[test]
fn ordinary_unacknowledged_text_is_not_reoffered_as_a_resource() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    w.p.fs
        .write_replace("ordinary.md", b"ordinary text")
        .unwrap();
    let first = s.observe(None).unwrap();
    assert_eq!(first.len(), 1);
    let original = first[0].token;
    assert!(
        s.observe(Some(&["unrelated.md".into()]))
            .unwrap()
            .is_empty()
    );
    assert!(s.observe(None).unwrap().is_empty());
    // Only explicit resource deferral arms redelivery; the original token remains.
    s.defer_disk_observations(&[original]).unwrap();
    let deferred = s.observe(None).unwrap();
    assert_eq!(deferred.len(), 1);
    assert_eq!(deferred[0].token, original);
    assert_eq!(deferred[0].base, first[0].base);
}

#[test]
fn deferred_resource_reoffers_original_token_and_refuses_changed_source() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    w.p.fs
        .write_replace("_contracts/test.md", b"original source")
        .unwrap();
    let first = s.observe(None).unwrap();
    assert_eq!(first.len(), 1);
    let original = &first[0];
    assert_eq!(
        s.resource_observation_text(original, 1024)
            .unwrap()
            .as_deref(),
        Some("original source")
    );
    let offered = s.observe(None).unwrap();
    assert_eq!(offered.len(), 1);
    assert_eq!(offered[0].token, original.token);
    assert_eq!(offered[0].base, original.base);
    assert!(s.resource_observation_current(original).unwrap());
    w.p.fs
        .write_replace("_contracts/test.md", b"changed source")
        .unwrap();
    assert!(!s.resource_observation_current(original).unwrap());
    assert!(
        s.resource_observation_text(original, 1024)
            .unwrap()
            .is_none()
    );
}

/// A first scan hands over every file in the folder as one round. The store
/// must be able to keep that round deferred and certify its definitions when
/// the folder holds more than 65,536 files.
#[test]
fn a_first_scan_over_65536_files_defers_and_certifies_its_resource_set() {
    let world = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut store = world.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    world
        .p
        .fs
        .write_replace(
            "_types/task.md",
            b"---\nkind: mdbase.type\nname: task\n---\n",
        )
        .unwrap();
    for n in 0..65_536 {
        world
            .p
            .fs
            .write_replace(&format!("n{n}.md"), b"note")
            .unwrap();
    }
    let scan = store.observe(None).unwrap();
    assert_eq!(scan.len(), 65_537);
    let tokens = scan.iter().map(|o| o.token).collect::<Vec<_>>();
    store.defer_disk_observations(&tokens).unwrap();
    let definitions = scan
        .iter()
        .filter(|o| o.path == "_types/task.md")
        .cloned()
        .collect::<Vec<_>>();
    assert!(
        store
            .resource_observation_text(&definitions[0], 1024)
            .unwrap()
            .is_some()
    );
    assert!(
        store
            .resource_observation_batch_complete(&definitions)
            .unwrap()
    );
}

#[test]
fn large_resource_set_certifies_and_reoffers_ahead_of_ordinary_deferred_files() {
    let world = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut store = world.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    // Ordinary files sort alphabetically before `_types/` so their tokens come first.
    for n in 0..100 {
        world
            .p
            .fs
            .write_replace(&format!("A{n:03}.md"), b"note")
            .unwrap();
    }
    for n in 0..80 {
        world
            .p
            .fs
            .write_replace(
                &format!("_types/t{n:03}.md"),
                format!("---\nkind: mdbase.type\nname: t{n:03}\n---\n").as_bytes(),
            )
            .unwrap();
    }
    let scan = store.observe(None).unwrap();
    assert_eq!(scan.len(), 180);
    let tokens = scan.iter().map(|o| o.token).collect::<Vec<_>>();
    store.defer_disk_observations(&tokens).unwrap();
    let definitions = scan
        .iter()
        .filter(|o| o.path.starts_with("_types/"))
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(definitions.len(), 80);
    for def in &definitions {
        assert!(
            store
                .resource_observation_text(def, 1024)
                .unwrap()
                .is_some()
        );
    }
    assert!(
        store
            .resource_observation_batch_complete(&definitions)
            .unwrap(),
        "an 80-file resource set must certify within RESOURCE_INGEST_MAX_OPS"
    );
    let reoffered = store.observe(None).unwrap();
    let reoffered_defs = reoffered
        .iter()
        .filter(|o| o.path.starts_with("_types/"))
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(
        reoffered_defs.len(),
        80,
        "all 80 deferred resources must be reoffered ahead of ordinary deferred notes"
    );
    assert!(
        store
            .resource_observation_batch_complete(&reoffered_defs)
            .unwrap()
    );
    let reoffered_ordinary = reoffered
        .iter()
        .filter(|o| !o.path.starts_with("_types/"))
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(reoffered_ordinary.len(), 64);
    assert_eq!(
        store.deferred_ordinary_more(),
        36,
        "remaining un-reoffered deferred ordinary notes must be reported"
    );
    ack(&mut store, &reoffered);
    let next = store.observe(None).unwrap();
    assert_eq!(next.len(), 36);
    assert_eq!(store.deferred_ordinary_more(), 0);
}

#[test]
fn over_limit_resource_reduction_retires_deleted_tokens_and_certifies_survivors() {
    for remove_head in [false, true] {
        let world = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let mut store = world.open_with(Config {
            move_window_ms: 0,
            quiescence_ms: 0,
            ..Config::default()
        });
        for n in 0..100 {
            world
                .p
                .fs
                .write_replace(&format!("A{n:03}.md"), b"note")
                .unwrap();
        }
        world
            .p
            .fs
            .write_replace("mdbase.yaml", b"spec_version: 0.3.0\n")
            .unwrap();
        for n in 0..1_100 {
            world
                .p
                .fs
                .write_replace(
                    &format!("_types/t{n:04}.md"),
                    format!("---\nkind: mdbase.type\nname: t{n:04}\n---\n").as_bytes(),
                )
                .unwrap();
        }
        let scan = store.observe(None).unwrap();
        assert_eq!(scan.len(), 1_201);
        let all_tokens: Vec<_> = scan.iter().map(|o| o.token).collect();
        let resource_tokens: Vec<_> = scan
            .iter()
            .filter(|o| o.path == "mdbase.yaml" || o.path.starts_with("_types/"))
            .map(|o| o.token)
            .collect();
        store.defer_disk_observations(&all_tokens).unwrap();
        store.defer_resource_observations(&resource_tokens).unwrap();

        let removed_range = if remove_head { 0..120 } else { 980..1_100 };
        let mut events = Vec::new();
        for n in removed_range {
            let path = format!("_types/t{n:04}.md");
            world.p.fs.unlink(&path);
            events.push(FileEvent {
                path: RelPath::new(path).unwrap(),
                kind: FileEventKind::Removed,
                id: None,
                cookie: None,
            });
        }
        store.on_events(&events);

        let after = store.observe(None).unwrap();
        let resources: Vec<_> = after
            .iter()
            .filter(|o| o.path == "mdbase.yaml" || o.path.starts_with("_types/"))
            .cloned()
            .collect();
        assert_eq!(
            resources.len(),
            981,
            "all 981 surviving resources must reoffer together (remove_head={remove_head})"
        );
        assert!(
            store
                .resource_observation_batch_complete(&resources)
                .unwrap(),
            "surviving resources must certify once deleted tokens are retired (remove_head={remove_head})"
        );
        let ordinary: Vec<_> = after
            .iter()
            .filter(|o| o.path.starts_with('A'))
            .cloned()
            .collect();
        assert_eq!(ordinary.len(), 64);
        assert_eq!(store.deferred_ordinary_more(), 36);
    }
}

#[test]
fn resource_restored_to_confirmed_bytes_revalidates_without_acknowledging_old_source() {
    let world = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut store = world.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    let original = b"spec_version: '0.3.0'\n";
    world.p.fs.write_replace("mdbase.yaml", original).unwrap();
    let confirmed = store.observe(None).unwrap();
    ack(&mut store, &confirmed);
    world
        .p
        .fs
        .write_replace("mdbase.yaml", b"spec_version: '99.0.0'\n")
        .unwrap();
    store.request_rescan();
    let invalid = store.observe(None).unwrap();
    assert_eq!(invalid.len(), 1);
    assert!(
        store
            .resource_observation_text(&invalid[0], 1024)
            .unwrap()
            .is_some()
    );
    store.defer_disk_observations(&[invalid[0].token]).unwrap();
    world.p.fs.write_replace("mdbase.yaml", original).unwrap();
    store.request_rescan();
    let corrected = store.observe(None).unwrap();
    assert_eq!(corrected.len(), 1);
    assert_ne!(corrected[0].token, invalid[0].token);
    assert_eq!(corrected[0].base, Some(revision(original)));
    assert_eq!(
        store
            .resource_observation_text(&corrected[0], 1024)
            .unwrap(),
        Some(String::from_utf8(original.to_vec()).unwrap())
    );
    assert!(
        store
            .resource_observation_batch_complete(&corrected)
            .unwrap()
    );
    assert!(!store.resource_observation_current(&invalid[0]).unwrap());
    assert!(store.resource_observation_current(&corrected[0]).unwrap());
    world
        .p
        .fs
        .write_replace("mdbase.yaml", b"spec_version: '99.0.0'\n")
        .unwrap();
    assert!(store.resource_observation_current(&invalid[0]).unwrap());
    assert!(!store.resource_observation_current(&corrected[0]).unwrap());
}

#[test]
fn resource_read_refusals_revalidate_restored_confirmed_bytes() {
    for (invalid_bytes, settling) in [
        (vec![0xff], false),
        (vec![b'x'; 128], false),
        (b"invalid resource".to_vec(), true),
    ] {
        let world = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let mut store = world.open_with(Config {
            move_window_ms: 0,
            quiescence_ms: 100,
            ..Config::default()
        });
        let original = b"spec_version: '0.3.0'\n";
        world.p.fs.write_replace("mdbase.yaml", original).unwrap();
        let confirmed = store.observe(None).unwrap();
        ack(&mut store, &confirmed);
        world
            .p
            .fs
            .write_replace("mdbase.yaml", &invalid_bytes)
            .unwrap();
        store.request_rescan();
        let invalid = store.observe(None).unwrap();
        assert_eq!(invalid.len(), 1);
        if settling {
            store.on_events(&[FileEvent {
                path: RelPath::new("mdbase.yaml").unwrap(),
                kind: FileEventKind::Changed,
                id: None,
                cookie: None,
            }]);
        }
        assert!(
            store
                .resource_observation_text(&invalid[0], 64)
                .unwrap()
                .is_none()
        );
        store.defer_disk_observations(&[invalid[0].token]).unwrap();
        world.p.fs.write_replace("mdbase.yaml", original).unwrap();
        world.clock.advance(101);
        store.request_rescan();
        let corrected = store.observe(None).unwrap();
        assert_eq!(corrected.len(), 1, "refused bytes: {invalid_bytes:?}");
        assert_ne!(corrected[0].token, invalid[0].token);
        assert_eq!(corrected[0].base, Some(revision(original)));
        assert_eq!(
            store
                .resource_observation_text(&corrected[0], 64)
                .unwrap()
                .as_deref(),
            Some(std::str::from_utf8(original).unwrap())
        );
        assert!(store.resource_observation_current(&corrected[0]).unwrap());
        assert!(
            store
                .resource_observation_batch_complete(&corrected)
                .unwrap()
        );
    }
}

#[test]
fn terminal_resource_refusal_blocks_unchanged_observation_attempts() {
    // FileStore binding model only: not a synthesized native receipt.
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    w.p.fs
        .write_replace("mdbase.yaml", b"spec_version: '0.3.0'\n")
        .unwrap();
    let first = s.observe(None).unwrap();
    let mutation = B16([7; 16]);
    s.resource_observation_refused(&[first[0].token], mutation)
        .unwrap();
    assert!(!s.resource_observation_batch_complete(&first).unwrap());
    let offered = s.observe(None).unwrap();
    assert!(!s.resource_observation_batch_complete(&offered).unwrap());
    w.p.fs
        .write_replace(
            "mdbase.yaml",
            b"spec_version: '0.3.0'\n#actual source correction\n",
        )
        .unwrap();
    s.request_rescan();
    let changed = s.observe(None).unwrap();
    assert_ne!(changed[0].token, first[0].token);
    assert!(s.resource_observation_batch_complete(&changed).unwrap());
    assert!(
        !s.resource_observation_batch_complete(&first).unwrap(),
        "original refused set stays blocked"
    );
}

#[test]
fn ordinary_attachment_delivery_survives_resource_deferral_without_a_new_token() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    w.p.fs
        .write_replace("image.bin", b"original attachment bytes")
        .unwrap();
    let original = s.observe(None).unwrap().remove(0);
    assert!(s.observe(None).unwrap().is_empty());
    s.defer_disk_observations(&[original.token]).unwrap();
    let replay = s.observe(None).unwrap().remove(0);
    assert_eq!(replay.token, original.token);
    assert_eq!(replay.base, original.base);
    match (replay.now, original.now) {
        (
            Some(Observed::Attachment {
                digest: a,
                size: b,
                class: c,
            }),
            Some(Observed::Attachment {
                digest: x,
                size: y,
                class: z,
            }),
        ) => {
            assert_eq!((a, b, c), (x, y, z));
        }
        _ => panic!("original attachment metadata must be retained"),
    }
}

#[test]
fn only_authenticated_resource_dependency_reads_arm_redelivery() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open_with(Config {
        move_window_ms: 0,
        quiescence_ms: 0,
        ..Config::default()
    });
    w.p.fs
        .write_replace("schemas/a.json", b"{\"type\":\"object\"}")
        .unwrap();
    let original = s.observe(None).unwrap().remove(0);
    assert!(matches!(original.now, Some(Observed::Attachment { .. })));
    assert!(
        s.observe(None).unwrap().is_empty(),
        "ordinary JSON stays ordinary"
    );
    assert!(s.resource_observation_text(&original, 0).is_err());
    assert!(
        s.resource_observation_text(&original, mdbn_replica::store::RESOURCE_SOURCE_BYTES + 1)
            .is_err()
    );
    assert!(
        s.observe(None).unwrap().is_empty(),
        "invalid read limits cannot arm resource redelivery"
    );
    assert!(s.resource_observation_text(&original, 2).unwrap().is_none());
    let reoffered = s.observe(None).unwrap();
    assert_eq!(reoffered.len(), 1);
    assert_eq!(reoffered[0].token, original.token);
    assert!(matches!(
        reoffered[0].now,
        Some(Observed::Attachment { .. })
    ));
    assert_eq!(
        s.resource_observation_text(&original, 1024)
            .unwrap()
            .as_deref(),
        Some("{\"type\":\"object\"}")
    );
    assert_eq!(s.observe(None).unwrap()[0].token, original.token);
}

#[test]
fn mirror_gate_blocks_resource_read_and_currentness_before_filesystem_io() {
    closed_mirror_effect(|s| {
        let observation = Observation {
            from_replaced_file: false,
            token: mdbn_replica::store::ObservationId(1),
            path: "local.md".into(),
            base: None,
            now: Some(Observed::Text("user bytes".into())),
            moved_from: None,
            provenance: Provenance::Normal,
        };
        s.resource_observation_text(&observation, 1024).is_err()
            && s.resource_observation_current(&observation).is_err()
            && s.resource_observation_batch_complete(std::slice::from_ref(&observation))
                .is_err()
            && s.defer_disk_observations(&[observation.token]).is_err()
            && s.defer_resource_observations(&[observation.token]).is_err()
            && s.resource_observation_refused(&[observation.token], B16([1; 16]))
                .is_err()
    });
}

// Closed mirror gate: each native effect entry point is independently checked,
// in BOTH phases. Injecting through shared MemStore simulates persisted startup
// metadata; the production driver must persist it before the first FileStore open.
fn closed_mirror_effect(effect: fn(&mut Fs) -> bool) {
    use mdbn_replica::mirror_admission::Fence;
    for detached in [false, true] {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let mut s = w.open();
        w.p.fs.write_replace("local.md", b"user bytes").unwrap();
        let mut inner = MemStore::shared(w.data.clone());
        let f = Fence::new([1; 16], 1).unwrap();
        f.persist(&mut inner).unwrap();
        if detached {
            f.detached().persist(&mut inner).unwrap();
        }
        let ops = w.p.fs.ops();
        let paths = w.p.fs.paths();
        let rows = w.db.load().unwrap();
        assert!(
            effect(&mut s),
            "closed entry must refuse, not report success"
        );
        assert_eq!(w.p.fs.ops(), ops, "no native operation may run");
        assert_eq!(w.p.fs.paths(), paths);
        assert_eq!(w.p.fs.get("local.md"), Some(b"user bytes".to_vec()));
        assert_eq!(w.db.load().unwrap(), rows, "no intent/evidence cleanup");
    }
}
#[test]
fn mirror_gate_retains_nonempty_observation_and_later_user_edits_across_reopen() {
    use mdbn_replica::mirror_admission::Fence;
    for detached in [false, true] {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let mut s = w.open();
        assert!(publish(&mut s, write("local.md", RExpect::Absent, "base bytes")).is_empty());
        // A writer opened the old inode before a guarded replacement. Its
        // late write becomes durable retained evidence, not a transient scan.
        let old_inode = w.p.fs.open_fd("local.md").unwrap();
        assert!(
            publish(
                &mut s,
                write("local.md", rev("base bytes"), "confirmed bytes")
            )
            .is_empty()
        );
        w.p.fs.write_inode(old_inode, b"queued user edit");
        w.p.fs.close_fd(old_inode);
        w.clock.advance(Config::default().retention_ms + 1);
        let obs = s.observe(None).unwrap();
        assert_eq!(obs.len(), 1);
        assert_eq!(text(&obs[0]), Some("queued user edit"));
        assert_eq!(obs[0].base, Some(revision(b"base bytes")));
        let rows = w.db.load().unwrap();
        assert!(
            rows.iter().any(|(kind, _, _)| *kind == Kind::Observation),
            "nonempty durable observation fixture"
        );
        let evidence_paths: Vec<_> = rows
            .iter()
            .filter(|(kind, _, _)| *kind == Kind::Observation)
            .map(|(_, _, bytes)| {
                crate::codec::EvidenceRec::from_bytes(bytes)
                    .unwrap()
                    .evidence
            })
            .collect();
        for path in &evidence_paths {
            assert_eq!(
                w.p.fs.get(path.as_str()),
                Some(b"queued user edit".to_vec())
            );
        }
        let mut inner = MemStore::shared(w.data.clone());
        let fence = Fence::new([1; 16], 1).unwrap();
        fence.persist(&mut inner).unwrap();
        if detached {
            fence.detached().persist(&mut inner).unwrap();
        }
        // OS/tool writes remain possible. The older observation must not be
        // acknowledged, replaced or hidden because the user edited again.
        w.p.fs
            .write_in_place("local.md", b"edit while closed")
            .unwrap();
        w.p.fs.write_replace("new.md", b"new while closed").unwrap();
        s.on_events(&[event("local.md"), event("new.md")]);
        let ops = w.p.fs.ops();
        let paths = w.p.fs.paths();
        assert!(s.observe(None).is_err());
        assert!(
            s.commit(Tx {
                ack_observations: vec![obs[0].token],
                ..Tx::default()
            })
            .is_err()
        );
        assert_eq!(
            w.db.load().unwrap(),
            rows,
            "old observation/evidence/known state remain exact"
        );
        assert_eq!(w.p.fs.ops(), ops);
        drop(s);
        let reopened = FileStore::open(
            w.p.clone(),
            MemStore::shared(w.data.clone()),
            w.db.clone(),
            Box::new(w.clock.clone()),
            Config::default(),
        );
        assert!(reopened.is_err());
        assert_eq!(
            w.p.fs.ops(),
            ops,
            "closed reopen cannot settle or clean evidence"
        );
        assert_eq!(w.p.fs.paths(), paths);
        assert_eq!(w.db.load().unwrap(), rows);
        for path in &evidence_paths {
            assert_eq!(
                w.p.fs.get(path.as_str()),
                Some(b"queued user edit".to_vec())
            );
        }
        assert_eq!(w.p.fs.get("local.md"), Some(b"edit while closed".to_vec()));
        assert_eq!(w.p.fs.get("new.md"), Some(b"new while closed".to_vec()));
        let loaded = Fence::load(&inner).unwrap().unwrap();
        assert_eq!(
            loaded.phase,
            if detached {
                mdbn_replica::mirror_admission::Phase::Detached
            } else {
                mdbn_replica::mirror_admission::Phase::Joining
            }
        );
        assert_eq!(loaded.pending, 1);
    }
}

macro_rules! mirror_gate_test {
    ($name:ident, $effect:expr) => {
        #[test]
        fn $name() {
            closed_mirror_effect($effect);
        }
    };
}
mirror_gate_test!(mirror_gate_observe_cleanup, |s| s.observe(None).is_err());
mirror_gate_test!(mirror_gate_attachment_stage, |s| s
    .attachment_stage(&key(2), 0, b"new")
    .is_err());
mirror_gate_test!(mirror_gate_attachment_unstage_cleanup, |s| s
    .attachment_unstage(&key(2))
    .is_err());
mirror_gate_test!(mirror_gate_attachment_publish_adopt, |s| s
    .attachment_publish(&key(2), revision(b"new"), "local.md", RExpect::Absent)
    .is_err());
mirror_gate_test!(mirror_gate_attachment_delete, |s| s
    .attachment_remove(id(2), "local.md", revision(b"user bytes"))
    .is_err());
mirror_gate_test!(mirror_gate_attachment_move, |s| s
    .attachment_move(id(2), "local.md", "new.md", revision(b"user bytes"))
    .is_err());
mirror_gate_test!(mirror_gate_record_resource_publish, |s| s
    .commit(Tx {
        publish: vec![write("local.md", rev("user bytes"), "remote")],
        ..Tx::default()
    })
    .is_err());
mirror_gate_test!(mirror_gate_record_resource_delete, |s| s
    .commit(Tx {
        publish: vec![Publish::Delete {
            id: Some(id(1)),
            path: "local.md".into(),
            expect: rev("user bytes")
        }],
        ..Tx::default()
    })
    .is_err());
mirror_gate_test!(mirror_gate_record_resource_move, |s| s
    .commit(Tx {
        publish: vec![Publish::Move {
            id: id(1),
            from: "local.md".into(),
            to: "new.md".into(),
            expect: rev("user bytes"),
            content: None
        }],
        ..Tx::default()
    })
    .is_err());
mirror_gate_test!(mirror_gate_observation_ack_cleanup, |s| s
    .commit(Tx {
        ack_observations: vec![mdbn_replica::store::ObservationId(1)],
        ..Tx::default()
    })
    .is_err());
mirror_gate_test!(mirror_gate_snapshot_stage, |s| s
    .commit(Tx {
        stage: mdbn_replica::store::Stage::Put,
        resources_put: vec![("type.yaml".into(), "{}".into())],
        ..Tx::default()
    })
    .is_err());
mirror_gate_test!(mirror_gate_snapshot_swap, |s| s
    .commit(Tx {
        stage: mdbn_replica::store::Stage::Swap,
        ..Tx::default()
    })
    .is_err());
mirror_gate_test!(mirror_gate_snapshot_discard_cleanup, |s| s
    .commit(Tx {
        stage: mdbn_replica::store::Stage::Discard,
        ..Tx::default()
    })
    .is_err());
mirror_gate_test!(mirror_gate_adopt_clear_confirmed, |s| s
    .commit(Tx {
        clear_confirmed: true,
        ..Tx::default()
    })
    .is_err());
mirror_gate_test!(mirror_gate_blob_cleanup, |s| s
    .commit(Tx {
        blobs_del: vec![revision(b"user bytes")],
        ..Tx::default()
    })
    .is_err());

#[test]
fn mirror_gate_file_store_open_skips_private_dirs_and_intent_recovery() {
    use mdbn_replica::mirror_admission::Fence;
    for detached in [false, true] {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        w.p.fs.write_replace("local.md", b"user bytes").unwrap();
        let mut inner = MemStore::shared(w.data.clone());
        let f = Fence::new([1; 16], 1).unwrap();
        f.persist(&mut inner).unwrap();
        if detached {
            f.detached().persist(&mut inner).unwrap();
        }
        let ops = w.p.fs.ops();
        assert!(
            FileStore::open(
                w.p.clone(),
                inner,
                w.db.clone(),
                Box::new(w.clock.clone()),
                Config::default()
            )
            .is_err()
        );
        assert_eq!(w.p.fs.ops(), ops);
        assert_eq!(w.p.fs.get("local.md"), Some(b"user bytes".to_vec()));
    }
}

#[test]
fn queued_open_closed_mirror_gate_issues_no_host_operations() {
    use crate::host::QueuedPlatform;
    use crate::platform::FilePlatform;
    use mdbn_replica::mirror_admission::Fence;
    for detached in [false, true] {
        let w = World::new(ReplaceStrategy::GuardedInPlace, CaseSensitivity::Sensitive);
        let mut inner = MemStore::shared(w.data.clone());
        let fence = Fence::new([1; 16], 1).unwrap();
        fence.persist(&mut inner).unwrap();
        if detached {
            fence.detached().persist(&mut inner).unwrap();
        }
        let (platform, queue) = QueuedPlatform::new(w.p.capabilities().clone());
        let before = w.db.load().unwrap();
        let mut opening = FileStore::start_open(
            Rc::new(platform),
            inner,
            w.db.clone(),
            Box::new(w.clock.clone()),
            Config::default(),
        );
        assert!(matches!(opening.poll(0), std::task::Poll::Ready(Err(_))));
        assert!(queue.take_requests().is_empty());
        assert_eq!(queue.in_flight(), 0);
        assert_eq!(w.db.load().unwrap(), before);
    }
}

#[test]
fn retained_observation_closed_mirror_gate_refuses_before_scan_io() {
    use mdbn_replica::mirror_admission::Fence;
    for detached in [false, true] {
        let w = World::new(ReplaceStrategy::GuardedInPlace, CaseSensitivity::Sensitive);
        let mut store = w.open();
        let mut control = MemStore::shared(w.data.clone());
        let fence = Fence::new([1; 16], 1).unwrap();
        fence.persist(&mut control).unwrap();
        if detached {
            fence.detached().persist(&mut control).unwrap();
        }
        // First scan IO would enter read/list hooks; a mirror refusal must not.
        w.p.fs
            .write_replace("unadmitted.md", b"actual unopened source")
            .unwrap();
        let before = w.db.load().unwrap();
        let mut scan = store.start_observe(None);
        assert!(matches!(scan.poll(0), std::task::Poll::Ready(Err(_))));
        assert!(scan.is_complete());
        drop(scan);
        assert_eq!(store.stats.files_read, 0);
        assert_eq!(w.db.load().unwrap(), before);
        assert!(store.disk_state("unadmitted.md").is_none());
    }
}

#[test]
fn retained_observation_mirror_closes_while_original_list_is_pending() {
    use crate::exec::{Timers, run_ready};
    use crate::host::{FileOp, FileOpOutput, QueuedPlatform};
    use crate::platform::FilePlatform;
    use mdbn_replica::mirror_admission::Fence;
    use std::task::Poll;
    // Queued mirror lifecycle unit model; not real files/Obsidian acceptance.
    let w = World::new(ReplaceStrategy::GuardedInPlace, CaseSensitivity::Sensitive);
    let (platform, queue) = QueuedPlatform::new(w.p.capabilities().clone());
    let mut opening = FileStore::start_open(
        Rc::new(platform),
        MemStore::shared(w.data.clone()),
        w.db.clone(),
        Box::new(w.clock.clone()),
        Config::default(),
    );
    let mut ready = None;
    for _ in 0..32 {
        match opening.poll(0) {
            Poll::Ready(Ok(store)) => {
                ready = Some(store);
                break;
            }
            Poll::Ready(Err(e)) => panic!("unexpected unit opening refusal: {e:?}"),
            Poll::Pending => {
                let requests = queue.take_requests();
                assert_eq!(requests.len(), 1);
                let (id, FileOp::CreateDirAll { dir }) = &requests[0] else {
                    panic!("expected original directory IO");
                };
                run_ready(&Timers::default(), w.p.create_dir_all(dir))
                    .unwrap()
                    .unwrap();
                queue.complete(*id, Ok(FileOpOutput::Unit));
            }
        }
    }
    let mut store = ready.expect("bounded unit opening completes");
    w.p.fs
        .write_replace("unadmitted.md", b"actual unit source")
        .unwrap();
    let mut scan = store.start_observe(None);
    assert!(scan.poll(0).is_pending());
    let requests = queue.take_requests();
    assert_eq!(requests.len(), 1);
    let (id, FileOp::List { dir }) = &requests[0] else {
        panic!("expected original list");
    };
    let entries = run_ready(&Timers::default(), w.p.list(dir))
        .unwrap()
        .unwrap();
    let mut control = MemStore::shared(w.data.clone());
    Fence::new([1; 16], 1)
        .unwrap()
        .persist(&mut control)
        .unwrap();
    queue.complete(*id, Ok(FileOpOutput::Entries(entries)));
    assert!(matches!(scan.poll(1), Poll::Ready(Err(_))));
    assert!(scan.is_complete());
    assert!(
        queue.take_requests().is_empty(),
        "closed mirror cannot issue a new stat/read"
    );
    assert_eq!(queue.in_flight(), 0);
}

fn next_launch_config(cap_bytes: u64) -> Config {
    Config {
        release: Some(crate::ReleasePolicy::NextLaunch {
            cap_bytes,
            max_age_ms: 10_000,
        }),
        ..Config::default()
    }
}

#[test]
fn retention_platform_default_and_journaled_directory_survive_reopen() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    w.p.retained_nosync.set(true);
    w.p.release.set(crate::ReleasePolicy::NextLaunch {
        cap_bytes: 100,
        max_age_ms: 10_000,
    });
    let mut s = w.open();
    publish(&mut s, write("a.md", RExpect::Absent, "old"));
    publish(&mut s, write("a.md", rev("old"), "new"));
    assert!(
        w.p.fs
            .paths()
            .iter()
            .any(|p| p.starts_with(".mdbase/retained.nosync/"))
    );
    assert!(
        !w.p.fs
            .paths()
            .iter()
            .any(|p| p.starts_with(".mdbase/stash/"))
    );
    w.clock.advance(3_000);
    assert!(s.observe(None).unwrap().is_empty());
    assert_eq!(s.next_wakeup(), Some(10_000));
    drop(s);
    let mut s = w.open();
    assert!(s.observe(None).unwrap().is_empty());
    assert_eq!(w.p.fs.paths(), vec!["a.md".to_string()]);
}

#[test]
fn retention_intent_recovery_uses_persisted_directory_not_current_recommendation() {
    use crate::codec::{IntentRec, counter_bytes};
    use crate::publish::{Expect, PublishOp};
    use mdbn_wire::cbor::{self, Cbor};
    for legacy in [false, true] {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        // Intentionally opposite to the intent's stored choice.
        w.p.retained_nosync.set(legacy);
        let rec = IntentRec {
            strategy: ReplaceStrategy::Exchange,
            op: PublishOp {
                path: RelPath::new("a.md").unwrap(),
                expect: Expect::Rev(revision(b"old")),
                new: None,
            },
            n: 42,
            id: None,
            retained_nosync: !legacy,
        };
        let mut bytes = rec.to_bytes();
        if legacy {
            let Cbor::Array(mut fields) = cbor::decode(&bytes).unwrap() else {
                panic!("array");
            };
            fields.truncate(6);
            bytes = cbor::encode(&Cbor::Array(fields)).unwrap();
        }
        let retained = if legacy {
            ".mdbase/stash/42"
        } else {
            ".mdbase/retained.nosync/42"
        };
        w.p.fs.write_in_place(retained, b"old").unwrap();
        w.db.clone()
            .apply(vec![
                (Kind::Intent, counter_bytes(42), Some(bytes)),
                (Kind::Counter, b"name".to_vec(), Some(counter_bytes(43))),
            ])
            .unwrap();
        let mut s = w.open_with(next_launch_config(100));
        assert_eq!(s.stats.recovered, 1);
        assert!(
            w.db.load()
                .unwrap()
                .iter()
                .all(|(kind, _, _)| *kind != Kind::Intent)
        );
        let rows: Vec<_> =
            w.db.load()
                .unwrap()
                .into_iter()
                .filter(|(kind, _, _)| *kind == Kind::Retained)
                .collect();
        assert_eq!(rows.len(), 1);
        assert_eq!(String::from_utf8(rows[0].1.clone()).unwrap(), retained);
        // Late writes through the recovered retained inode remain real evidence.
        w.p.fs.write_in_place(retained, b"late user write").unwrap();
        w.clock.advance(3_000);
        drop(s);
        s = w.open_with(next_launch_config(100));
        let observed = s.observe(None).unwrap();
        assert_eq!(observed.len(), 1);
        assert_eq!(text(&observed[0]), Some("late user write"));
        assert_eq!(observed[0].base, Some(revision(b"old")));
        assert!(w.p.fs.paths().contains(&retained.to_string()));
    }
}

#[test]
fn retention_next_launch_keeps_this_sessions_inode_and_preserves_late_write_on_reopen() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open_with(next_launch_config(100));
    publish(&mut s, write("a.md", RExpect::Absent, "old"));
    let inode = w.p.fs.ino("a.md").unwrap();
    publish(&mut s, write("a.md", rev("old"), "new"));
    w.clock.advance(3_000);
    assert!(s.observe(None).unwrap().is_empty());
    assert_eq!(w.p.fs.inode_bytes(inode), Some(b"old".to_vec()));
    assert_eq!(s.next_wakeup(), Some(10_000));
    w.p.fs.write_inode(inode, b"late user write");
    drop(s);
    let mut reopened = w.open_with(next_launch_config(100));
    let observed = reopened.observe(None).unwrap();
    assert_eq!(observed.len(), 1);
    assert_eq!(text(&observed[0]), Some("late user write"));
    assert_eq!(observed[0].base, Some(revision(b"old")));
    assert_eq!(reopened.stats.reclaimed, 0);
    assert_eq!(w.p.fs.inode_bytes(inode), Some(b"late user write".to_vec()));
    ack(&mut reopened, &observed);
    assert_eq!(w.p.fs.paths(), vec!["a.md".to_string()]);
}

#[test]
fn retention_cap_and_age_still_preserve_busy_or_changed_files_and_report_without_paths() {
    for cap in [0, 100] {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let mut s = w.open_with(next_launch_config(cap));
        publish(&mut s, write("private-name.md", RExpect::Absent, "old"));
        let inode = w.p.fs.open_fd("private-name.md").unwrap();
        publish(&mut s, write("private-name.md", rev("old"), "new"));
        w.clock.advance(if cap == 0 { 3_000 } else { 10_001 });
        assert!(s.observe(None).unwrap().is_empty());
        assert_eq!(w.p.fs.inode_bytes(inode), Some(b"old".to_vec()));
        assert_eq!(s.stats.reclaimed, 0);
        w.p.fs.write_inode(inode, b"late");
        w.p.fs.close_fd(inode);
        let observed = s.observe(None).unwrap();
        assert_eq!(observed.len(), 1);
        assert_eq!(text(&observed[0]), Some("late"));
        assert_eq!(s.stats.reclaimed, 1);
        let diagnostics = s.take_reclaimed();
        assert_eq!(diagnostics.len(), 1);
        assert_eq!(diagnostics[0].size, Some(3));
        assert!(!format!("{diagnostics:?}").contains("private-name"));
        assert!(s.take_reclaimed().is_empty());
        assert_eq!(w.p.fs.inode_bytes(inode), Some(b"late".to_vec()));
    }
}

#[test]
fn retention_session_exhaustion_and_future_rows_refuse_before_directory_io() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    w.db.clone()
        .apply(vec![(
            Kind::Counter,
            b"retention-session".to_vec(),
            Some(crate::codec::counter_bytes(u64::MAX)),
        )])
        .unwrap();
    let before = w.p.fs.ops();
    let result = FileStore::open(
        w.p.clone(),
        MemStore::shared(w.data.clone()),
        w.db.clone(),
        Box::new(w.clock.clone()),
        next_launch_config(100),
    );
    assert!(matches!(
        result,
        Err(mdbn_replica::store::StoreError::Corrupt(_))
    ));
    assert_eq!(w.p.fs.ops(), before);
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let row = crate::codec::RetainedRec {
        r: crate::publish::Retained {
            path: RelPath::new(".mdbase/stash/1").unwrap(),
            expect: revision(b"old"),
        },
        user_path: "a.md".into(),
        since: 0,
        session: 1,
        size: Some(3),
        id: None,
    };
    w.db.clone()
        .apply(vec![(
            Kind::Retained,
            row.r.path.as_str().as_bytes().to_vec(),
            Some(row.to_bytes()),
        )])
        .unwrap();
    let before = w.p.fs.ops();
    let result = FileStore::open(
        w.p.clone(),
        MemStore::shared(w.data.clone()),
        w.db.clone(),
        Box::new(w.clock.clone()),
        next_launch_config(100),
    );
    assert!(matches!(
        result,
        Err(mdbn_replica::store::StoreError::Corrupt(_))
    ));
    assert_eq!(w.p.fs.ops(), before);
}

#[test]
fn stable_empty_edit_is_observed_after_one_quiet_recheck() {
    for explicit in [false, true] {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let mut s = w.open();
        assert!(publish(&mut s, write("empty.md", RExpect::Absent, "original\n")).is_empty());
        w.p.fs.write_in_place("empty.md", b"").unwrap();
        s.request_rescan();
        assert!(
            s.observe(None).unwrap().is_empty(),
            "a truncate is not immediately a stable empty edit"
        );
        assert_eq!(s.disk_revision("empty.md"), Some(revision(b"original\n")));
        w.clock.advance(99);
        assert!(
            s.observe(None).unwrap().is_empty(),
            "quiet window has not elapsed"
        );
        w.clock.advance(2);
        let paths = vec!["empty.md".to_string()];
        let obs = s.observe(explicit.then_some(paths.as_slice())).unwrap();
        assert_eq!(
            obs.len(),
            1,
            "stable empty file must not be deferred forever"
        );
        assert_eq!(text(&obs[0]), Some(""));
        assert_eq!(obs[0].base, Some(revision(b"original\n")));
        assert_eq!(
            s.disk_revision("empty.md"),
            Some(revision(b"original\n")),
            "only acknowledgement advances disk state"
        );
        ack(&mut s, &obs);
        assert_eq!(s.disk_revision("empty.md"), Some(revision(b"")));
        w.clock.advance(200);
        s.request_rescan();
        assert!(
            s.observe(None).unwrap().is_empty(),
            "acknowledged empty edit is not emitted twice"
        );
    }
}

#[test]
fn rescan_before_quiet_deadline_retains_dirty_recheck() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    assert!(publish(&mut s, write("later.md", RExpect::Absent, "old\n")).is_empty());
    // A writer signals before finishing its write. A rescan still sees the old
    // bytes, but must retain the future quiet deadline for its final recheck.
    s.on_events(&[event("later.md")]);
    s.request_rescan();
    assert!(s.observe(None).unwrap().is_empty());
    w.clock.advance(50);
    w.p.fs.write_in_place("later.md", b"finished\n").unwrap();
    w.clock.advance(51);
    let obs = s.observe(None).unwrap();
    assert_eq!(obs.len(), 1, "rescan must not retire a future dirty marker");
    assert_eq!(text(&obs[0]), Some("finished\n"));
    assert_eq!(obs[0].base, Some(revision(b"old\n")));
}

#[test]
fn truncate_then_write_during_quiet_recheck_never_emits_empty() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    assert!(publish(&mut s, write("edit.md", RExpect::Absent, "old\n")).is_empty());
    w.p.fs.write_in_place("edit.md", b"").unwrap();
    s.request_rescan();
    assert!(s.observe(None).unwrap().is_empty());
    w.clock.advance(50);
    w.p.fs.write_in_place("edit.md", b"replacement\n").unwrap();
    s.on_events(&[event("edit.md")]);
    w.clock.advance(99);
    assert!(s.observe(None).unwrap().is_empty());
    w.clock.advance(2);
    let obs = s.observe(None).unwrap();
    assert_eq!(obs.len(), 1);
    assert_eq!(text(&obs[0]), Some("replacement\n"));
    assert_eq!(obs[0].base, Some(revision(b"old\n")));
}

fn id(n: u8) -> Uuid {
    B16([n; 16])
}

fn write(path: &str, expect: RExpect, text: &str) -> Publish {
    Publish::Write {
        id: Some(id(1)),
        path: path.into(),
        expect,
        content: Content::Text(text.into()),
    }
}

fn rev(s: &str) -> RExpect {
    RExpect::Revision(revision(s.as_bytes()))
}

fn publish(s: &mut Fs, p: Publish) -> Vec<mdbn_replica::store::Drift> {
    s.commit(Tx {
        publish: vec![p],
        ..Tx::default()
    })
    .unwrap()
    .drifts
}

fn ack(s: &mut Fs, obs: &[Observation]) {
    s.commit(Tx {
        ack_observations: obs.iter().map(|o| o.token).collect(),
        ..Tx::default()
    })
    .unwrap();
}

fn text(o: &Observation) -> Option<&str> {
    match &o.now {
        Some(Observed::Text(t)) => Some(t),
        _ => None,
    }
}

fn event(path: &str) -> FileEvent {
    FileEvent {
        kind: FileEventKind::Changed,
        path: RelPath::new(path).unwrap(),
        id: None,
        cookie: None,
    }
}

const ALL: [ReplaceStrategy; 3] = [
    ReplaceStrategy::Exchange,
    ReplaceStrategy::LockedInPlace,
    ReplaceStrategy::GuardedInPlace,
];

#[test]
fn store_conformance() {
    mdbn_replica::conformance::run(|| {
        World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive).open()
    });
}

#[test]
fn inner_abort_cannot_certify_outer_file_durability() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    s.inner().fail_commits(1);
    // Observing a binary file no longer commits anything to the inner store
    // (it is streamed as an attachment, never staged as a blob).
    w.p.fs.write_replace("photo.png", &[0xff]).unwrap();
    s.request_rescan();
    w.clock.advance(1000);
    s.observe(None).unwrap();
    let error = s.commit(Tx::default()).unwrap_err();
    assert!(
        matches!(error, mdbn_replica::store::StoreError::Io(_)),
        "the forwarding site must downgrade an inner strong abort"
    );
}

#[test]
fn editor_read_of_an_already_reported_save_preserves_its_token_and_base() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    assert!(publish(&mut s, write("a.md", RExpect::Absent, "old")).is_empty());
    w.p.fs.write_replace("a.md", b"saved").unwrap();
    s.request_rescan();
    let queued = s.observe(None).unwrap();
    assert_eq!(queued.len(), 1);
    let read = s.observe_editor_file("a.md").unwrap();
    assert_eq!(read.len(), 1);
    assert_eq!(text(&read[0]), Some("saved"));
    assert_eq!(read[0].token, queued[0].token);
    assert_eq!(read[0].base, Some(revision(b"old")));
    ack(&mut s, &read);
    assert_eq!(s.disk_revision("a.md"), Some(revision(b"saved")));
}

#[test]
fn publish_then_external_edit_round_trip() {
    for strategy in ALL {
        let w = World::new(strategy, CaseSensitivity::Sensitive);
        let mut s = w.open();
        assert!(s.observe(None).unwrap().is_empty());
        assert!(publish(&mut s, write("notes/a.md", RExpect::Absent, "hello\n")).is_empty());
        assert_eq!(w.p.fs.get("notes/a.md").unwrap(), b"hello\n");
        // Our own publish is not observed back.
        s.request_rescan();
        assert!(s.observe(None).unwrap().is_empty(), "{strategy:?}");

        assert!(
            publish(
                &mut s,
                write("notes/a.md", rev("hello\n"), "hello\nworld\n")
            )
            .is_empty()
        );
        w.p.fs
            .write_in_place("notes/a.md", b"hello\nworld\nuser\n")
            .unwrap();
        s.on_events(&[event("notes/a.md")]);
        assert!(
            s.observe(None).unwrap().is_empty(),
            "quiescence not over yet"
        );
        w.clock.advance(150);
        let obs = s.observe(None).unwrap();
        assert_eq!(obs.len(), 1, "{strategy:?} {obs:?}");
        assert_eq!(obs[0].base, Some(revision(b"hello\nworld\n")));
        assert_eq!(text(&obs[0]), Some("hello\nworld\nuser\n"));
        ack(&mut s, &obs);
        s.request_rescan();
        w.clock.advance(5_000);
        assert!(s.observe(None).unwrap().is_empty(), "{strategy:?}");
        // The next publish expects the ingested bytes.
        assert!(
            publish(
                &mut s,
                write("notes/a.md", rev("hello\nworld\nuser\n"), "v3\n")
            )
            .is_empty()
        );
        assert_eq!(w.p.fs.get("notes/a.md").unwrap(), b"v3\n");
    }
}

/// What one store reports for a new file, an edit of it and a rescan with
/// nothing changed, with the per-file `stat`s it issued for that last rescan.
fn ingest_edit_rescan(listed_meta: bool) -> (Vec<(String, Option<String>)>, usize) {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    w.p.listed_meta.set(listed_meta);
    let mut s = w.open();
    let mut reported = Vec::new();
    let mut pass = |s: &mut Fs| {
        s.request_rescan();
        let obs = settle_obs(&w, s);
        reported.extend(
            obs.iter()
                .map(|o| (o.path.clone(), text(o).map(String::from))),
        );
        ack(s, &obs);
    };
    w.p.fs.write_replace("notes/a.md", b"one\n").unwrap();
    w.p.fs.write_replace("notes/b.md", b"b\n").unwrap();
    pass(&mut s);
    w.p.fs.write_in_place("notes/a.md", b"two\n").unwrap();
    pass(&mut s);
    w.p.fs.unlink("notes/b.md");
    pass(&mut s);
    let from = w.p.fs.log().len();
    pass(&mut s);
    let stats = w.p.fs.log()[from..]
        .iter()
        .filter(|op| op.contains(" stat notes/"))
        .count();
    (reported, stats)
}

/// A listing that carries metadata ([`crate::platform::DirEntry::meta`])
/// replaces the `stat` of each listed file and changes nothing reported.
#[test]
fn listed_metadata_replaces_the_stat_of_each_file_and_reports_the_same() {
    let (by_stat, stats) = ingest_edit_rescan(false);
    let (by_listing, listed_stats) = ingest_edit_rescan(true);
    assert_eq!(
        by_stat,
        [
            ("notes/a.md".to_string(), Some("one\n".to_string())),
            ("notes/b.md".to_string(), Some("b\n".to_string())),
            ("notes/a.md".to_string(), Some("two\n".to_string())),
            ("notes/b.md".to_string(), None),
        ]
    );
    assert_eq!(by_listing, by_stat);
    // One scan of the one file left.
    assert_eq!((stats, listed_stats), (1, 0));
}

/// The metadata of a listing is older than a `stat` at the file would be. A
/// file that changes between its listing and its read is not reported from
/// that read: it waits for quiet and is read again, as when it changes
/// between a `stat` and the read.
#[test]
fn a_file_changed_between_its_listing_and_its_read_is_read_again() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    w.p.listed_meta.set(true);
    let mut s = w.open();
    w.p.fs.write_replace("notes/a.md", b"one\n").unwrap();
    let changed = Rc::new(Cell::new(false));
    for n in w.p.fs.ops()..w.p.fs.ops() + 64 {
        let changed = changed.clone();
        w.p.fs.before_op(n, move |fs| {
            let reading = fs
                .log()
                .last()
                .is_some_and(|op| op.ends_with(" read notes/a.md"));
            if reading && !changed.replace(true) {
                fs.write_in_place("notes/a.md", b"two\n").unwrap();
            }
        });
    }
    s.request_rescan();
    let from = w.p.fs.log().len();
    assert!(s.observe(None).unwrap().is_empty());
    assert!(changed.get());
    assert!(
        !w.p.fs.log()[from..]
            .iter()
            .any(|op| op.contains(" stat notes/a.md")),
        "the listing's metadata was used"
    );
    let obs = settle_obs(&w, &mut s);
    assert_eq!(obs.len(), 1, "{obs:?}");
    assert_eq!(text(&obs[0]), Some("two\n"));
}

#[test]
fn drift_reports_and_keeps_user_bytes() {
    for strategy in ALL {
        let w = World::new(strategy, CaseSensitivity::Sensitive);
        let mut s = w.open();
        w.p.fs.write_in_place("a.md", b"user").unwrap();
        let d = publish(&mut s, write("a.md", rev("old"), "new"));
        assert_eq!(d.len(), 1, "{strategy:?}");
        assert_eq!(d[0].reason, "changed");
        assert_eq!(w.p.fs.get("a.md").unwrap(), b"user");
        let d = publish(&mut s, write("b.md", rev("old"), "new"));
        assert_eq!(d[0].reason, "missing", "{strategy:?}");
        let d = publish(&mut s, write("a.md", RExpect::Absent, "new"));
        assert_eq!(d.len(), 1, "{strategy:?}");
        assert_eq!(w.p.fs.get("a.md").unwrap(), b"user");
    }
}

#[test]
fn create_onto_identical_file_records_it_without_writing() {
    for case in [CaseSensitivity::Sensitive, CaseSensitivity::Insensitive] {
        for strategy in ALL {
            let w = World::new(strategy, case);
            let mut s = w.open();
            w.p.fs.write_in_place("notes/a.md", b"same").unwrap();
            w.p.fs.write_in_place("B.md", b"same").unwrap();
            let ino = w.p.fs.ino("notes/a.md");
            let before = w.p.fs.ops();
            assert!(publish(&mut s, write("notes/a.md", RExpect::Absent, "same")).is_empty());
            let log = w.p.fs.log().split_off(before as usize);
            assert!(
                log.iter()
                    .all(|l| !l.contains("write") && !l.contains("rename") && !l.contains("flush")),
                "{case:?} {strategy:?} {log:?}"
            );
            assert_eq!(w.p.fs.ino("notes/a.md"), ino);
            // Known: not observed back, and the next publish expects it.
            s.request_rescan();
            w.clock.advance(5_000);
            assert!(s.observe(None).unwrap().is_empty(), "{case:?} {strategy:?}");
            assert!(publish(&mut s, write("notes/a.md", rev("same"), "v2")).is_empty());
            assert_eq!(w.p.fs.get("notes/a.md").unwrap(), b"v2");
            // Other bytes, or a name that differs only by case, stay a drift.
            w.p.fs.write_in_place("c.md", b"user").unwrap();
            assert_eq!(
                publish(&mut s, write("c.md", RExpect::Absent, "same")).len(),
                1
            );
            let d = publish(&mut s, write("b.md", RExpect::Absent, "same"));
            if case == CaseSensitivity::Insensitive {
                assert_eq!(d.len(), 1, "{strategy:?}");
                assert!(w.p.fs.get("B.md").is_some());
            }
        }
    }
}

/// An install's creates are published as one batch: one barrier and one full
/// flush, never a sync per file; a crash at any point recovers to a folder
/// where each file is absent or complete, and repeating the install finishes.
#[test]
fn create_batch_syncs_once_and_recovers_from_a_crash_anywhere() {
    let creates = || -> Vec<Publish> {
        (0..20)
            .map(|i| {
                write(
                    &format!("d{}/n{i}.md", i % 3),
                    RExpect::Absent,
                    &format!("v{i}"),
                )
            })
            .collect()
    };
    let want: Vec<String> = {
        let mut v: Vec<String> = (0..20).map(|i| format!("d{}/n{i}.md", i % 3)).collect();
        v.push("d1/n4.md".into());
        v.sort();
        v.dedup();
        v
    };
    for strategy in [ReplaceStrategy::Exchange, ReplaceStrategy::LockedInPlace] {
        let w = World::new(strategy, CaseSensitivity::Sensitive);
        let mut s = w.open();
        w.p.fs.write_in_place("d1/n4.md", b"user").unwrap();
        let before = w.p.fs.ops();
        let drifts = s
            .commit(Tx {
                publish: creates(),
                ..Tx::default()
            })
            .unwrap()
            .drifts;
        assert_eq!(drifts.len(), 1, "{strategy:?}: the user's file stays");
        let log = w.p.fs.log().split_off(before as usize);
        let flushes: Vec<&String> = log.iter().filter(|l| l.contains("flush")).collect();
        assert_eq!(flushes.len(), 2, "{strategy:?} {flushes:?}");
        assert!(
            flushes[0].contains("Barrier") && flushes[1].contains("Full"),
            "{flushes:?}"
        );
        let total = w.p.fs.ops() - before;
        assert_eq!(w.p.fs.get("d1/n4.md").unwrap(), b"user");
        assert_eq!(w.p.fs.paths(), want, "{strategy:?}");

        for k in 0..total {
            let w = World::new(strategy, CaseSensitivity::Sensitive);
            let mut s = w.open();
            w.p.fs.crash_at(w.p.fs.ops() + k);
            let _ = s.commit(Tx {
                publish: creates(),
                ..Tx::default()
            });
            drop(s);
            w.p.fs.restart();
            let mut s = w.open();
            for i in 0..20 {
                let path = format!("d{}/n{i}.md", i % 3);
                if let Some(b) = w.p.fs.get(&path) {
                    assert_eq!(b, format!("v{i}").into_bytes(), "{strategy:?} k={k} {path}");
                }
            }
            w.clock.advance(5_000);
            assert!(s.observe(None).unwrap().is_empty(), "{strategy:?} k={k}");
            let drifts = s
                .commit(Tx {
                    publish: creates(),
                    ..Tx::default()
                })
                .unwrap()
                .drifts;
            assert!(drifts.is_empty(), "{strategy:?} k={k}: {drifts:?}");
            w.clock.advance(5_000);
            assert!(s.observe(None).unwrap().is_empty(), "{strategy:?} k={k}");
            let mut paths = w.p.fs.paths();
            paths.push("d1/n4.md".into());
            paths.sort();
            paths.dedup();
            assert_eq!(paths, want, "{strategy:?} k={k}");
        }
    }
}

#[test]
fn delete_needs_recheck_and_window() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    publish(&mut s, write("a.md", RExpect::Absent, "x"));
    w.p.fs.unlink("a.md");
    s.on_events(&[event("a.md")]);
    w.clock.advance(150);
    assert!(
        s.observe(None).unwrap().is_empty(),
        "single missing is not a delete"
    );
    w.clock.advance(300);
    assert!(
        s.observe(None).unwrap().is_empty(),
        "confirmed, waiting for the move window"
    );
    w.clock.advance(3_000);
    let obs = s.observe(None).unwrap();
    assert_eq!(obs.len(), 1);
    assert_eq!(obs[0].now, None);
    assert_eq!(obs[0].base, Some(revision(b"x")));
    ack(&mut s, &obs);
    assert!(s.disk_state("a.md").is_none());
}

#[test]
fn vim_style_save_is_an_edit_not_a_delete() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    publish(&mut s, write("a.md", RExpect::Absent, "x"));
    w.p.fs.rename_over("a.md", "a.md~");
    s.on_events(&[event("a.md")]);
    w.clock.advance(150);
    assert!(s.observe(None).unwrap().is_empty());
    w.p.fs.write_replace("a.md", b"x edited").unwrap();
    w.p.fs.unlink("a.md~");
    s.on_events(&[event("a.md")]);
    w.clock.advance(300);
    let obs = s.observe(None).unwrap();
    assert_eq!(obs.len(), 1, "{obs:?}");
    assert_eq!(text(&obs[0]), Some("x edited"));
    assert_eq!(obs[0].moved_from, None);
}

#[test]
fn moves_pair_by_content_and_by_file_id() {
    // Pure rename, and a rename with an edit (same inode).
    for edit in [false, true] {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let mut s = w.open();
        publish(
            &mut s,
            write("a.md", RExpect::Absent, "line one\nline two\n"),
        );
        w.p.fs.rename_over("a.md", "dir/b.md");
        if edit {
            w.p.fs
                .write_in_place("dir/b.md", b"line one\nline two\nthree\n")
                .unwrap();
        }
        s.on_events(&[event("a.md"), event("dir/b.md")]);
        w.clock.advance(150);
        let mut obs = s.observe(None).unwrap();
        w.clock.advance(300);
        obs.extend(s.observe(None).unwrap());
        assert_eq!(obs.len(), 1, "edit={edit} {obs:?}");
        assert_eq!(obs[0].path, "dir/b.md");
        assert_eq!(obs[0].moved_from.as_deref(), Some("a.md"));
        assert_eq!(obs[0].base, Some(revision(b"line one\nline two\n")));
        ack(&mut s, &obs);
        assert!(s.disk_state("a.md").is_none());
        assert!(s.disk_state("dir/b.md").is_some());
    }
}

#[test]
fn copy_is_a_create() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    publish(&mut s, write("a.md", RExpect::Absent, "same"));
    w.p.fs.write_replace("b.md", b"same").unwrap();
    s.on_events(&[event("b.md")]);
    w.clock.advance(150);
    assert!(
        s.observe(None).unwrap().is_empty(),
        "could be a move: waits"
    );
    w.clock.advance(3_000);
    let obs = s.observe(None).unwrap();
    assert_eq!(obs.len(), 1);
    assert_eq!(obs[0].path, "b.md");
    assert_eq!(obs[0].base, None);
    assert_eq!(obs[0].moved_from, None);
}

#[test]
fn late_write_into_displaced_inode_is_observed() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    publish(&mut s, write("a.md", RExpect::Absent, "v1"));
    let old = w.p.fs.ino("a.md").unwrap();
    publish(&mut s, write("a.md", rev("v1"), "v2"));
    // An editor that opened the file before the swap saves into the old inode.
    w.p.fs.write_inode(old, b"v1 plus typing");
    w.clock.advance(2_100);
    let obs = s.observe(None).unwrap();
    assert_eq!(obs.len(), 1, "{obs:?}");
    assert_eq!(obs[0].path, "a.md");
    assert_eq!(obs[0].base, Some(revision(b"v1")));
    assert_eq!(text(&obs[0]), Some("v1 plus typing"));
    assert_eq!(obs[0].provenance, Provenance::Normal);
    ack(&mut s, &obs);
    // Evidence released: only the user file remains.
    assert_eq!(w.p.fs.paths(), vec!["a.md".to_string()]);
}

#[test]
fn crash_mid_publish_recovers_on_reopen() {
    for strategy in ALL {
        for k in 0..12 {
            let w = World::new(strategy, CaseSensitivity::Sensitive);
            let mut s = w.open();
            publish(&mut s, write("a.md", RExpect::Absent, "old"));
            w.p.fs.crash_at(w.p.fs.ops() + k);
            let r = s.commit(Tx {
                publish: vec![write("a.md", rev("old"), "new")],
                ..Tx::default()
            });
            drop(s);
            w.p.fs.restart();
            let mut s = w.open();
            let at = w.p.fs.get("a.md").unwrap();
            assert!(
                at == b"old" || at == b"new",
                "{strategy:?} k={k} {r:?} {at:?}"
            );
            w.clock.advance(5_000);
            let obs = s.observe(None).unwrap();
            assert!(obs.is_empty(), "{strategy:?} k={k}: {obs:?}");
            // Whatever state it is in, the next publish against it works.
            let cur = String::from_utf8(at).unwrap();
            assert!(
                publish(&mut s, write("a.md", rev(&cur), "next")).is_empty(),
                "{strategy:?} k={k}"
            );
            w.clock.advance(5_000);
            s.observe(None).unwrap();
            assert_eq!(
                w.p.fs.paths(),
                vec!["a.md".to_string()],
                "{strategy:?} k={k}"
            );
        }
    }
}

#[test]
fn move_publish_and_case_only_rename() {
    for strategy in [ReplaceStrategy::Exchange, ReplaceStrategy::LockedInPlace] {
        let w = World::new(strategy, CaseSensitivity::Insensitive);
        let mut s = w.open();
        publish(&mut s, write("a.md", RExpect::Absent, "body"));
        let mv = |from: &str, to: &str| Publish::Move {
            id: id(1),
            from: from.into(),
            to: to.into(),
            expect: rev("body"),
            content: None,
        };
        assert!(
            publish(&mut s, mv("a.md", "dir/b.md")).is_empty(),
            "{strategy:?}"
        );
        assert!(w.p.fs.paths().contains(&"dir/b.md".to_string()));
        assert!(!w.p.fs.paths().contains(&"a.md".to_string()));
        assert!(
            publish(&mut s, mv("dir/b.md", "dir/B.md")).is_empty(),
            "{strategy:?}"
        );
        assert!(
            w.p.fs.paths().contains(&"dir/B.md".to_string()),
            "{:?}",
            w.p.fs.paths()
        );
        assert!(!w.p.fs.paths().contains(&"dir/b.md".to_string()));
        w.clock.advance(5_000);
        s.request_rescan();
        assert!(s.observe(None).unwrap().is_empty(), "{strategy:?}");
        assert_eq!(w.p.fs.paths(), vec!["dir/B.md".to_string()]);
    }
}

#[test]
fn private_and_hidden_paths_are_ignored() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    w.p.fs.write_in_place(".obsidian/app.json", b"{}").unwrap();
    w.p.fs.write_in_place(".mdbase/tmp/99", b"x").unwrap();
    w.p.fs.write_in_place(".hidden:metadata", b"x").unwrap();
    w.p.fs.write_in_place("Icon\r", b"folder icon").unwrap();
    w.p.fs.write_in_place("n.md", b"note").unwrap();
    let obs = s.observe(None).unwrap();
    assert_eq!(obs.len(), 1);
    assert_eq!(obs[0].path, "n.md");
    assert!(s.stats.unsupported_paths.is_empty());
}

#[test]
fn sec033_non_portable_paths_are_never_published() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Insensitive);
    let mut s = w.open();
    for bad in [
        ".obsidian/plugins/x/main.js",
        ".MDBASE/stash/1",
        ".mdbase./x",
        "C:evil.md",
        "CON.md",
        "a/.git/hooks/pre-commit",
    ] {
        let d = publish(&mut s, write(bad, RExpect::Absent, "payload"));
        assert_eq!(d.len(), 1, "{bad}");
        assert_eq!(d[0].reason, "invalid_path", "{bad}");
    }
    assert!(w.p.fs.paths().is_empty(), "{:?}", w.p.fs.paths());
}

/// Crash at op `k` of a publish of "new" over "old" at `path`. If op `k` is the
/// in-place write itself, emulate the write having landed before the process
/// died (the in-memory platform fails crashed ops without effect).
fn crash_publish_at(w: &World, s: &mut Fs, path: &str, k: u64) {
    let base = w.p.fs.ops();
    w.p.fs.crash_at(base + k);
    let _ = s.commit(Tx {
        publish: vec![write(path, rev("old"), "new")],
        ..Tx::default()
    });
    w.p.fs.restart();
    let crashed_write = w.p.fs.log().iter().any(|l| {
        l.starts_with(&format!("{} ", base + k))
            && (l.contains("locked_overwrite") || l.contains("guarded_replace"))
    });
    if crashed_write {
        w.p.fs.write_in_place(path, b"new").unwrap();
    }
}

/// A publish recovered as done is made durable before its
/// bytes are recorded as known: the directory entry for a swap, the file data
/// for an in-place write; then one device-level commit point.
#[test]
fn recovered_publish_is_flushed_before_it_is_recorded() {
    for (strategy, want) in [
        (ReplaceStrategy::Exchange, "flush Dir("),
        (ReplaceStrategy::LockedInPlace, "flush File("),
        (ReplaceStrategy::GuardedInPlace, "flush File("),
    ] {
        let mut checked = 0;
        for k in 0..12 {
            let w = World::new(strategy, CaseSensitivity::Sensitive);
            let mut s = w.open();
            publish(&mut s, write("d/a.md", RExpect::Absent, "old"));
            crash_publish_at(&w, &mut s, "d/a.md", k);
            drop(s);
            let before = w.p.fs.log().len();
            let s = w.open();
            if w.p.fs.get("d/a.md").as_deref() != Some(b"new") || s.stats.recovered == 0 {
                continue;
            }
            let after: Vec<String> = w.p.fs.log()[before..].to_vec();
            assert!(
                after.iter().any(|l| l.contains(want)),
                "{strategy:?} k={k}: {after:?}"
            );
            assert!(
                after.iter().any(|l| l.contains("flush Full")),
                "{strategy:?} k={k}: {after:?}"
            );
            checked += 1;
        }
        assert!(
            checked > 0,
            "{strategy:?}: no crash point recovered a publish"
        );
    }
}

/// Genuine suspension of the recovery future; the filesystem and journal here
/// are unit-test memory implementations, NOT Obsidian/disk durability proof.
#[test]
fn queued_recovery_retains_original_intent_until_final_host_flush() {
    use crate::exec::{Timers, run_ready};
    use crate::host::{FileOp, FileOpOutput, QueuedPlatform};
    use crate::platform::{FilePlatform, FlushScope};
    use std::task::Poll;
    for fail_full in [false, true] {
        let mut checked = false;
        for k in 0..12 {
            let w = World::new(ReplaceStrategy::GuardedInPlace, CaseSensitivity::Sensitive);
            let mut store = w.open();
            publish(&mut store, write("a.md", RExpect::Absent, "old"));
            crash_publish_at(&w, &mut store, "a.md", k);
            drop(store);
            let before = w.db.load().unwrap();
            if w.p.fs.get("a.md").as_deref() != Some(b"new")
                || !before.iter().any(|(kind, _, _)| *kind == Kind::Intent)
            {
                continue;
            }
            w.p.fs.set_fail_full_flushes(fail_full);
            let (platform, queue) = QueuedPlatform::new(w.p.capabilities().clone());
            let mut opening = FileStore::start_open(
                Rc::new(platform),
                MemStore::shared(w.data.clone()),
                w.db.clone(),
                Box::new(w.clock.clone()),
                Config::default(),
            );
            let mut completed = Vec::new();
            let mut full_seen = false;
            let mut result = None;
            for _ in 0..64 {
                match opening.poll(w.clock.now_ms()) {
                    Poll::Ready(value) => {
                        result = Some(value);
                        break;
                    }
                    Poll::Pending => {}
                }
                assert_eq!(
                    w.db.load().unwrap(),
                    before,
                    "pending recovery must not acknowledge or retire its original journal"
                );
                let requests = queue.take_requests();
                assert_eq!(requests.len(), 1);
                let (id, op) = &requests[0];
                assert!(!completed.contains(id));
                assert!(opening.poll(w.clock.now_ms()).is_pending());
                assert!(queue.take_requests().is_empty());
                let timers = Timers::default();
                let done = match op {
                    FileOp::CreateDirAll { dir } => run_ready(&timers, w.p.create_dir_all(dir))
                        .unwrap()
                        .map(|()| FileOpOutput::Unit),
                    FileOp::Read { path } => run_ready(&timers, w.p.read(path))
                        .unwrap()
                        .map(FileOpOutput::Read),
                    FileOp::Stat { path } => run_ready(&timers, w.p.stat(path))
                        .unwrap()
                        .map(FileOpOutput::Meta),
                    FileOp::Flush { scope } => {
                        if *scope == FlushScope::Full {
                            full_seen = true;
                        }
                        run_ready(&timers, w.p.flush(scope.clone()))
                            .unwrap()
                            .map(|()| FileOpOutput::Unit)
                    }
                    other => panic!("unexpected recovered-publish operation: {other:?}"),
                };
                queue.complete(*id, done);
                completed.push(*id);
            }
            assert!(full_seen, "recovery must reach its original final flush");
            let result = result.expect("bounded queued recovery must finish");
            if fail_full {
                assert!(result.is_err());
                assert_eq!(w.db.load().unwrap(), before);
            } else {
                let recovered = result.unwrap();
                assert_eq!(recovered.stats.recovered, 1);
                assert_eq!(recovered.disk_revision("a.md"), Some(revision(b"new")));
                assert!(
                    !w.db
                        .load()
                        .unwrap()
                        .iter()
                        .any(|(kind, _, _)| *kind == Kind::Intent)
                );
            }
            assert!(opening.is_complete());
            assert_eq!(queue.in_flight(), 0);
            assert!(queue.take_requests().is_empty());
            checked = true;
            break;
        }
        assert!(
            checked,
            "fixture must leave one actual original recovery intent"
        );
    }
}

/// A failed device-level commit point cannot retire the recovery intent or
/// record new bytes as known, even if File/Dir fsync succeeded. Reopen retries;
/// if the drive cache rolled back, the old disk view still triggers replica
/// reconciliation rather than treating the rollback as an external user edit.
#[test]
fn failed_full_recovery_flush_keeps_intents_for_retry() {
    for strategy in ALL {
        for power_loss in [false, true] {
            let mut checked = 0;
            for k in 0..12 {
                let w = World::new(strategy, CaseSensitivity::Sensitive);
                let mut s = w.open();
                publish(&mut s, write("a.md", RExpect::Absent, "old"));
                crash_publish_at(&w, &mut s, "a.md", k);
                drop(s);
                let before = w.db.load().unwrap();
                if w.p.fs.get("a.md").as_deref() != Some(b"new")
                    || !before.iter().any(|(kind, _, _)| *kind == Kind::Intent)
                {
                    continue;
                }
                let log_start = w.p.fs.log().len();
                w.p.fs.set_fail_full_flushes(true);
                let opened = FileStore::open(
                    w.p.clone(),
                    MemStore::shared(w.data.clone()),
                    w.db.clone(),
                    Box::new(w.clock.clone()),
                    Config::default(),
                );
                assert!(opened.is_err(), "{strategy:?} k={k}: Full must fail open");
                let log = w.p.fs.log();
                let recovery = &log[log_start..];
                assert!(
                    recovery
                        .iter()
                        .any(|l| l.contains("flush File(") || l.contains("flush Dir(")),
                    "{strategy:?} k={k}: {recovery:?}"
                );
                assert!(
                    recovery.iter().any(|l| l.contains("flush Full")),
                    "{strategy:?} k={k}: {recovery:?}"
                );
                assert_eq!(
                    w.db.load().unwrap(),
                    before,
                    "{strategy:?} k={k}: no known-byte/intent batch may commit"
                );
                w.p.fs.set_fail_full_flushes(false);
                if power_loss {
                    // Emulate a drive-cache rollback after failed Full. File
                    // and directory fsync alone did not guarantee these bytes.
                    w.p.fs.write_in_place("a.md", b"old").unwrap();
                }
                let mut s = w.open();
                if power_loss {
                    assert_eq!(
                        s.disk_revision("a.md"),
                        Some(revision(b"old")),
                        "{strategy:?} k={k}: rollback must not be trusted as new"
                    );
                    // The replica reconciles its confirmed new row against
                    // this old disk revision and republishes it, not vice versa.
                    assert!(publish(&mut s, write("a.md", rev("old"), "new")).is_empty());
                }
                assert_eq!(w.p.fs.get("a.md").as_deref(), Some(b"new".as_slice()));
                assert_eq!(s.disk_revision("a.md"), Some(revision(b"new")));
                drop(s);
                assert!(
                    !w.db
                        .load()
                        .unwrap()
                        .iter()
                        .any(|(kind, _, _)| *kind == Kind::Intent)
                );
                assert_eq!(w.open().disk_revision("a.md"), Some(revision(b"new")));
                checked += 1;
            }
            assert!(checked > 0, "{strategy:?}: no failed-Full recovery checked");
        }
    }
}

/// A recovery flush that fails (e.g. a sharing violation on Windows) does not
/// stop the store opening, and the bytes are not recorded as known: the path
/// is re-observed instead of trusted.
#[test]
fn failed_recovery_flush_is_not_fatal() {
    let mut checked = 0;
    for k in 0..12 {
        let w = World::new(ReplaceStrategy::LockedInPlace, CaseSensitivity::Sensitive);
        let mut s = w.open();
        publish(&mut s, write("a.md", RExpect::Absent, "old"));
        crash_publish_at(&w, &mut s, "a.md", k);
        drop(s);
        if w.p.fs.get("a.md").as_deref() != Some(b"new") {
            continue;
        }
        w.p.fs.set_fail_flushes(true);
        let s = FileStore::open(
            w.p.clone(),
            MemStore::shared(w.data.clone()),
            w.db.clone(),
            Box::new(w.clock.clone()),
            Config::default(),
        )
        .expect("a failed recovery flush must not stop the store opening");
        w.p.fs.set_fail_flushes(false);
        if s.stats.recovered == 0 {
            continue;
        }
        assert_ne!(
            s.disk_state("a.md").map(|d| d.rev),
            Some(revision(b"new")),
            "k={k}: unflushed bytes must not be recorded as known"
        );
        checked += 1;
    }
    assert!(checked > 0);
}

/// The replica reconciles the folder at open from these disk-state queries,
/// including recovery after a crash.
#[test]
fn store_reports_disk_state_through_the_trait() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    publish(&mut s, write("b.md", RExpect::Absent, "b"));
    publish(&mut s, write("a.md", RExpect::Absent, "a"));
    let st: &dyn Store = &s;
    assert_eq!(st.disk_revision("a.md").unwrap(), Some(revision(b"a")));
    assert_eq!(st.disk_revision("c.md").unwrap(), None);
    assert_eq!(
        st.disk_paths().unwrap(),
        vec![
            ("a.md".to_string(), revision(b"a")),
            ("b.md".to_string(), revision(b"b"))
        ]
    );
    drop(s);
    let s = w.open();
    assert_eq!(
        Store::disk_paths(&s).unwrap().len(),
        2,
        "persisted across reopen"
    );
}

/// Non-portable paths found on disk are ignored by ingest,
/// never reported (so never held).
#[test]
fn ingest_ignores_non_portable_paths() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    for p in [
        "GIT~1/config",
        "a\u{200c}.md",
        "CON.md",
        "q?.md",
        "dir /a.md",
        ".obsidian/x.json",
    ] {
        w.p.fs.write_in_place(p, b"x").unwrap();
    }
    w.p.fs.write_in_place("ok.md", b"fine").unwrap();
    let obs = s.observe(None).unwrap();
    let paths: Vec<&str> = obs.iter().map(|o| o.path.as_str()).collect();
    assert_eq!(paths, vec!["ok.md"]);
}

// ---------------------------------------------------------------- attachment-v1 files

fn key(n: u8) -> mdbn_replica::store::StageKey {
    mdbn_replica::store::StageKey {
        file: id(n),
        manifest: mdbn_wire::common::B32([n; 32]),
    }
}

/// Stage `bytes` in pieces of `piece`, as the replica does chunk by chunk.
fn stage(s: &mut Fs, k: &mdbn_replica::store::StageKey, bytes: &[u8], piece: usize) {
    let mut at = 0;
    for p in bytes.chunks(piece) {
        s.attachment_stage(k, at as u64, p).unwrap();
        at += p.len();
        assert_eq!(
            s.attachment_staged(k).unwrap(),
            at as u64,
            "durable resume point"
        );
    }
}

#[test]
fn attachment_files_are_staged_placed_moved_and_removed_without_echo() {
    for strategy in [ReplaceStrategy::Exchange, ReplaceStrategy::LockedInPlace] {
        let w = World::new(strategy, CaseSensitivity::Sensitive);
        let mut s = w.open();
        assert!(s.materializes_attachments());
        assert!(s.observe(None).unwrap().is_empty());
        let v1: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
        let k1 = key(1);
        stage(&mut s, &k1, &v1, 4096);
        // Staging lives in the private directory: never observed.
        s.request_rescan();
        assert!(s.observe(None).unwrap().is_empty(), "{strategy:?}");
        let r1 = revision(&v1);
        assert_eq!(
            s.attachment_publish(&k1, r1, "media/a.bin", RExpect::Absent)
                .unwrap(),
            None
        );
        assert_eq!(w.p.fs.get("media/a.bin").unwrap(), v1);
        assert_eq!(s.attachment_staged(&k1).unwrap(), 0, "staging consumed");
        assert_eq!(Store::disk_revision(&s, "media/a.bin").unwrap(), Some(r1));
        // Echo fence: our own placement is not observed back.
        s.request_rescan();
        assert!(s.observe(None).unwrap().is_empty(), "{strategy:?}");

        // Replace with a new version, conditional on the old one.
        let v2 = b"version two".to_vec();
        let k2 = key(2);
        stage(&mut s, &k2, &v2, 4);
        let r2 = revision(&v2);
        assert_eq!(
            s.attachment_publish(&k2, r2, "media/a.bin", RExpect::Revision(r1))
                .unwrap(),
            None,
            "{strategy:?}"
        );
        assert_eq!(w.p.fs.get("media/a.bin").unwrap(), v2);
        s.request_rescan();
        assert!(s.observe(None).unwrap().is_empty(), "{strategy:?}");

        // Rename: the same inode moves, nothing is rewritten.
        let ino = w.p.fs.ino("media/a.bin");
        assert_eq!(
            s.attachment_move(id(1), "media/a.bin", "media/b/a.bin", r2)
                .unwrap(),
            None
        );
        assert_eq!(w.p.fs.get("media/a.bin"), None);
        assert_eq!(w.p.fs.ino("media/b/a.bin"), ino);
        assert_eq!(Store::disk_revision(&s, "media/a.bin").unwrap(), None);
        assert_eq!(Store::disk_revision(&s, "media/b/a.bin").unwrap(), Some(r2));
        s.request_rescan();
        w.clock.advance(10_000);
        assert!(s.observe(None).unwrap().is_empty(), "{strategy:?}");

        // Delete = unlink, only of the expected bytes.
        assert_eq!(
            s.attachment_remove(id(1), "media/b/a.bin", r2).unwrap(),
            None
        );
        assert_eq!(w.p.fs.get("media/b/a.bin"), None);
        assert_eq!(Store::disk_revision(&s, "media/b/a.bin").unwrap(), None);
        s.request_rescan();
        w.clock.advance(10_000);
        assert!(s.observe(None).unwrap().is_empty(), "{strategy:?}");
    }
}

#[test]
fn attachment_operations_never_clobber_user_bytes() {
    for strategy in [ReplaceStrategy::Exchange, ReplaceStrategy::LockedInPlace] {
        let w = World::new(strategy, CaseSensitivity::Sensitive);
        let mut s = w.open();
        let v1 = b"ours".to_vec();
        let r1 = revision(&v1);
        let k = key(1);
        stage(&mut s, &k, &v1, 2);
        // A user file already at the path: the create drifts, staging is kept.
        w.p.fs.write_replace("a.bin", b"user").unwrap();
        assert_eq!(
            s.attachment_publish(&k, r1, "a.bin", RExpect::Absent)
                .unwrap()
                .as_deref(),
            Some("changed")
        );
        assert_eq!(w.p.fs.get("a.bin").unwrap(), b"user");
        assert_eq!(s.attachment_staged(&k).unwrap(), 4);
        // Replace, remove and move all check the expected revision first.
        assert_eq!(
            s.attachment_publish(&k, r1, "a.bin", RExpect::Revision(revision(b"old")))
                .unwrap()
                .as_deref(),
            Some("changed")
        );
        assert_eq!(
            s.attachment_remove(id(1), "a.bin", revision(b"old"))
                .unwrap()
                .as_deref(),
            Some("changed")
        );
        assert_eq!(
            s.attachment_move(id(1), "a.bin", "b.bin", revision(b"old"))
                .unwrap()
                .as_deref(),
            Some("changed")
        );
        assert_eq!(w.p.fs.get("a.bin").unwrap(), b"user");
        assert_eq!(w.p.fs.get("b.bin"), None);
        // Restaging from zero starts over; unstage drops it.
        s.attachment_stage(&k, 0, b"x").unwrap();
        assert_eq!(s.attachment_staged(&k).unwrap(), 1);
        assert!(
            s.attachment_stage(&k, 5, b"gap").is_err(),
            "contiguous only"
        );
        s.attachment_unstage(&k).unwrap();
        assert_eq!(s.attachment_staged(&k).unwrap(), 0);
    }
}

#[test]
fn the_vault_strategy_does_not_materialize_attachments() {
    let w = World::new(ReplaceStrategy::GuardedInPlace, CaseSensitivity::Sensitive);
    let s = w.open();
    assert!(!s.materializes_attachments());
}

// ---------------------------------------------------------------- attachment ingest (T6)

fn attachment(o: &Observation) -> Option<(mdbn_wire::common::Hash, u64, AttachmentClass)> {
    match &o.now {
        Some(Observed::Attachment {
            digest,
            size,
            class,
        }) => Some((*digest, *size, *class)),
        _ => None,
    }
}

/// Observe after the quiet and move windows.
fn settle_obs(w: &World, s: &mut Fs) -> Vec<Observation> {
    let mut obs = s.observe(None).unwrap();
    w.clock.advance(3_500);
    obs.extend(s.observe(None).unwrap());
    obs
}

#[test]
fn ingest_classifies_text_records_attachments_and_oversized_markdown() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let cap = crate::store::RECORD_CAP_BYTES as usize;
    let small_md = "# note\n".repeat(10);
    let at_cap = "a".repeat(cap);
    let over_cap = "b".repeat(cap + 1);
    let yaml = "k: v\n";
    let bin = [0u8, 1, 2, 255];
    let bad_md = [b'#', b' ', 0xff, 0xfe];
    w.p.fs
        .write_replace("notes/a.md", small_md.as_bytes())
        .unwrap();
    w.p.fs
        .write_replace("notes/cap.md", at_cap.as_bytes())
        .unwrap();
    w.p.fs
        .write_replace("notes/big.md", over_cap.as_bytes())
        .unwrap();
    w.p.fs
        .write_replace("types/t.yaml", yaml.as_bytes())
        .unwrap();
    w.p.fs.write_replace("media/x.bin", &bin).unwrap();
    w.p.fs.write_replace("notes/bad.md", &bad_md).unwrap();
    let mut s = w.open();
    let obs = settle_obs(&w, &mut s);
    let get = |p: &str| obs.iter().find(|o| o.path == p).expect(p);
    assert_eq!(text(get("notes/a.md")), Some(small_md.as_str()));
    assert_eq!(
        text(get("notes/cap.md")).map(str::len),
        Some(cap),
        "exactly the cap is still a record"
    );
    assert_eq!(text(get("types/t.yaml")), Some(yaml));
    assert_eq!(
        attachment(get("notes/big.md")),
        Some((
            revision(over_cap.as_bytes()),
            cap as u64 + 1,
            AttachmentClass::OversizedMarkdown
        ))
    );
    assert_eq!(
        attachment(get("media/x.bin")),
        Some((revision(&bin), 4, AttachmentClass::Ordinary))
    );
    assert_eq!(
        attachment(get("notes/bad.md")),
        Some((revision(&bad_md), 4, AttachmentClass::Ordinary)),
        "undecodable text is not a record"
    );
    // Large files never reach the inner store's blob cache.
    assert_eq!(s.blob_size(&revision(&bin)).unwrap(), None);
    assert_eq!(s.stats.files_streamed, 2);
}

#[test]
fn a_50_mb_file_is_hashed_and_read_in_bounded_pieces_never_whole() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    const LEN: u64 = 50 << 20;
    let ino = w.p.fs.write_synthetic("media/video.mp4", LEN);
    let mut s = w.open();
    let obs = settle_obs(&w, &mut s);
    assert_eq!(obs.len(), 1);
    let (digest, size, class) = attachment(&obs[0]).expect("attachment");
    assert_eq!((size, class), (LEN, AttachmentClass::Ordinary));
    // The expected hash, computed in the same bounded pieces.
    let mut h = mdbn_replica::attachments::WholeFileHasher::default();
    let mut at = 0;
    while at < LEN {
        let b = w.p.fs.synthetic_range(ino, at, 1 << 20);
        at += b.len() as u64;
        h.update(&b);
    }
    assert_eq!(digest, h.finish());
    assert_eq!(w.p.fs.synthetic_whole_reads(), 0, "never read whole");
    assert!(w.p.fs.max_ranged_read() <= crate::platform::MAX_READ_AT as usize);
    assert_eq!(w.p.fs.open_ranges(), 0, "the handle is closed");

    // The upload source streams it the same way, and is refused once the file
    // changes under it.
    let mut src = s
        .attachment_source("media/video.mp4", LEN)
        .unwrap()
        .expect("source");
    assert_eq!(src.len(), LEN);
    let mut buf = vec![0u8; 8 << 20];
    let mut h = mdbn_replica::attachments::WholeFileHasher::default();
    let mut at = 0;
    while at < LEN {
        let n = (LEN - at).min(buf.len() as u64) as usize;
        src.read_at(at, &mut buf[..n]).unwrap();
        h.update(&buf[..n]);
        at += n as u64;
    }
    assert_eq!(h.finish(), digest);
    assert!(src.read_at(LEN - 1, &mut buf[..2]).is_err(), "past the end");
    assert!(
        src.read_at(0, &mut vec![0u8; (8 << 20) + 1]).is_err(),
        "over 8 MiB"
    );
    w.p.fs.write_inode(ino, b"replaced");
    assert!(src.read_at(0, &mut buf[..4]).is_err(), "source_changed");
    drop(src);
    assert_eq!(w.p.fs.open_ranges(), 0);
    assert_eq!(w.p.fs.synthetic_whole_reads(), 0);
    assert!(
        s.attachment_source("media/video.mp4", LEN)
            .unwrap()
            .is_none(),
        "a size change is refused up front"
    );
}

#[test]
fn an_attachment_rename_pairs_as_a_move_without_reading_it_whole() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    w.p.fs.write_synthetic("media/a.bin", 20 << 20);
    let mut s = w.open();
    let obs = settle_obs(&w, &mut s);
    let (digest, _, _) = attachment(&obs[0]).unwrap();
    ack(&mut s, &obs);
    assert_eq!(s.disk_revision("media/a.bin"), Some(digest));

    w.p.fs.rename_over("media/a.bin", "media/b.bin");
    s.on_events(&[event("media/a.bin"), event("media/b.bin")]);
    w.clock.advance(150);
    let mut obs = s.observe(None).unwrap();
    w.clock.advance(300);
    obs.extend(s.observe(None).unwrap());
    assert_eq!(obs.len(), 1, "{obs:?}");
    assert_eq!(obs[0].path, "media/b.bin");
    assert_eq!(obs[0].moved_from.as_deref(), Some("media/a.bin"));
    assert_eq!(obs[0].base, Some(digest));
    assert_eq!(attachment(&obs[0]).map(|a| a.0), Some(digest));
    ack(&mut s, &obs);
    assert_eq!(s.disk_revision("media/b.bin"), Some(digest));
    assert_eq!(s.disk_revision("media/a.bin"), None);
    assert_eq!(w.p.fs.synthetic_whole_reads(), 0);
}

/// Two files with the same bytes, only one of them acknowledged, are not a move
/// in progress: reopening reports the other without waiting out the window.
/// A source that went missing while closed still pairs.
#[test]
fn an_unacknowledged_twin_does_not_wait_for_a_move_at_every_open() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    w.p.fs.write_replace("media/a.bin", b"same").unwrap();
    let mut s = w.open();
    let obs = settle_obs(&w, &mut s);
    let digest = attachment(&obs[0]).unwrap().0;
    ack(&mut s, &obs);
    w.p.fs.write_replace("media/b.bin", b"same").unwrap();
    s.request_rescan();
    let obs = settle_obs(&w, &mut s);
    assert_eq!(attachment(&obs[0]).unwrap().0, digest, "{obs:?}");
    drop(s);

    let mut s = w.open();
    let obs = s.observe(None).unwrap();
    assert_eq!(obs.len(), 1, "{obs:?}");
    assert_eq!(obs[0].path, "media/b.bin");
    assert_eq!(s.next_wakeup(), None);
    drop(s);

    w.p.fs.unlink("media/a.bin");
    let mut s = w.open();
    let early = s.observe(None).unwrap();
    assert!(early.is_empty(), "{early:?}");
    let obs = settle_obs(&w, &mut s);
    assert_eq!(obs.len(), 1, "{obs:?}");
    assert_eq!(obs[0].path, "media/b.bin");
    assert_eq!(obs[0].moved_from.as_deref(), Some("media/a.bin"));
    assert_eq!(obs[0].base, Some(digest));
}

/// Two acknowledged files under `dir`: an attachment-class one and a note.
fn known_folder(w: &World, s: &mut Fs, dir: &str) -> [(String, mdbn_wire::common::Hash); 2] {
    let files = [
        (
            format!("{dir}/task.schema.json"),
            b"{\"title\":\"task\"}".to_vec(),
        ),
        (format!("{dir}/notes/a.md"), b"a note\n".to_vec()),
    ];
    for (path, bytes) in &files {
        w.p.fs.write_replace(path, bytes).unwrap();
    }
    s.request_rescan();
    let obs = settle_obs(w, s);
    assert_eq!(obs.len(), 2, "{obs:?}");
    ack(s, &obs);
    files.map(|(path, bytes)| {
        let rev = revision(&bytes);
        assert_eq!(s.disk_revision(&path), Some(rev));
        (path, rev)
    })
}

/// Observe at the store's own wakeups, never with a requested rescan: the
/// quiet window, the missing re-check, then the move window.
fn observe_windows(w: &World, s: &mut Fs) -> Vec<Observation> {
    let mut obs = Vec::new();
    for step in [150, 300, 3_000, 500] {
        w.clock.advance(step);
        obs.extend(s.observe(None).unwrap());
    }
    obs
}

/// Linux reports a folder renamed or moved out of the collection once, for
/// the folder's path (#1530). Its files are deleted after the usual re-check
/// and move window, without waiting for a periodic full rescan.
#[test]
fn a_folder_moved_out_of_the_collection_deletes_the_files_it_held() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    let known = known_folder(&w, &mut s, "_schemas/tasknotes");
    w.p.fs.rename_dir("_schemas/tasknotes", None);
    s.on_events(&[event("_schemas/tasknotes")]);
    let mut obs = observe_windows(&w, &mut s);
    obs.sort_by(|a, b| a.path.cmp(&b.path));
    let mut want: Vec<_> = known.to_vec();
    want.sort();
    assert_eq!(
        obs.iter()
            .map(|o| (o.path.clone(), o.base, o.now.is_none()))
            .collect::<Vec<_>>(),
        want.into_iter()
            .map(|(path, rev)| (path, Some(rev), true))
            .collect::<Vec<_>>(),
        "a delete for each file"
    );
    ack(&mut s, &obs);
    for (path, _) in &known {
        assert!(s.disk_state(path).is_none());
    }
}

/// The far end of a folder rename is reported for the folder path too: its
/// files pair with the ones that disappeared, as moves.
#[test]
fn a_folder_renamed_inside_the_collection_moves_the_files_it_held() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    let known = known_folder(&w, &mut s, "_schemas/tasknotes");
    w.p.fs.rename_dir("_schemas/tasknotes", Some("archive/tn"));
    s.on_events(&[event("_schemas/tasknotes"), event("archive/tn")]);
    let obs = observe_windows(&w, &mut s);
    assert_eq!(obs.len(), 2, "{obs:?}");
    for (from, rev) in &known {
        let to = from.replace("_schemas/tasknotes/", "archive/tn/");
        let o = obs
            .iter()
            .find(|o| o.path == to)
            .unwrap_or_else(|| panic!("{to}: {obs:?}"));
        assert_eq!(o.moved_from.as_deref(), Some(from.as_str()));
        assert_eq!(o.base, Some(*rev));
    }
    ack(&mut s, &obs);
    for (from, rev) in &known {
        let to = from.replace("_schemas/tasknotes/", "archive/tn/");
        assert!(s.disk_state(from).is_none());
        assert_eq!(s.disk_revision(&to), Some(*rev));
    }
}

/// A folder moved in from outside the collection is reported once, for the
/// folder's path: its files are observed now, not at the next full rescan.
#[test]
fn a_folder_moved_into_the_collection_reports_its_files() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    assert!(settle_obs(&w, &mut s).is_empty());
    w.p.fs.write_replace("inbox/x.bin", &[5u8; 32]).unwrap();
    w.p.fs.write_replace("inbox/sub/y.md", b"y\n").unwrap();
    s.on_events(&[event("inbox")]);
    let mut obs = observe_windows(&w, &mut s);
    obs.sort_by(|a, b| a.path.cmp(&b.path));
    assert_eq!(
        obs.iter().map(|o| o.path.as_str()).collect::<Vec<_>>(),
        ["inbox/sub/y.md", "inbox/x.bin"]
    );
    assert_eq!(text(&obs[0]), Some("y\n"));
    assert_eq!(attachment(&obs[1]).map(|a| a.0), Some(revision(&[5u8; 32])));
}

/// An event for a folder that is still there and holds known files (a
/// Windows parent-folder modification, a permission change) walks nothing
/// and reports nothing: its files carry their own events.
#[test]
fn an_event_for_a_known_folder_does_not_walk_it() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    known_folder(&w, &mut s, "media");
    let ops = w.p.fs.ops();
    s.on_events(&[event("media")]);
    assert!(observe_windows(&w, &mut s).is_empty());
    let listed = w.p.fs.log()[ops as usize..]
        .iter()
        .filter(|l| l.split(' ').nth(1) == Some("list"))
        .count();
    assert_eq!(listed, 0, "{:?}", &w.p.fs.log()[ops as usize..]);
}

/// A deferred-durability window covers plain commits (ingest acknowledgements)
/// and is closed, as a barrier, before anything touches files: a publish, an
/// observe (retained/move settlement), or the caller closing it.
#[test]
fn deferred_window_closes_before_outside_effects() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    w.p.fs.write_in_place("a.md", b"one\n").unwrap();
    w.p.fs.write_in_place("b.md", b"two\n").unwrap();
    let obs = s.observe(None).unwrap();
    assert_eq!(obs.len(), 2);

    s.defer_durability(true).unwrap();
    assert!(w.data.borrow().deferred);
    ack(&mut s, &obs[..1]);
    assert!(
        w.data.borrow().deferred,
        "a plain acknowledgement stays deferred"
    );
    assert!(publish(&mut s, write("c.md", RExpect::Absent, "three\n")).is_empty());
    assert!(
        !w.data.borrow().deferred,
        "a publish closes the window first"
    );
    assert_eq!(w.data.borrow().windows, (1, 1));

    s.defer_durability(true).unwrap();
    ack(&mut s, &obs[1..]);
    s.request_rescan();
    assert!(s.observe(None).unwrap().is_empty());
    assert!(!w.data.borrow().deferred, "observe closes the window first");

    s.defer_durability(true).unwrap();
    s.defer_durability(false).unwrap();
    s.defer_durability(false).unwrap();
    assert_eq!(w.data.borrow().windows, (3, 3));
}

/// A disk database that does not follow the window (an independent one, say)
/// keeps every commit durable: no window opens. One that follows is closed
/// after the inner store, so acknowledgements never outlive their commits.
#[test]
fn deferred_window_needs_a_following_disk_db_and_closes_inner_first() {
    struct Db {
        rows: MemDiskDb,
        follows: bool,
        inner: Rc<RefCell<MemData>>,
        closes: Rc<RefCell<Vec<bool>>>,
    }
    impl DiskDb for Db {
        fn load(&self) -> Result<Vec<crate::diskdb::Row>, crate::diskdb::DbError> {
            self.rows.load()
        }
        fn apply(
            &mut self,
            changes: Vec<crate::diskdb::Change>,
        ) -> Result<(), crate::diskdb::DbError> {
            self.rows.apply(changes)
        }
        fn defer_sync(&mut self, on: bool) -> Result<bool, crate::diskdb::DbError> {
            if !on {
                // Recorded: was the inner store's window already closed?
                self.closes.borrow_mut().push(!self.inner.borrow().deferred);
            }
            Ok(self.follows)
        }
    }
    for follows in [false, true] {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let closes = Rc::new(RefCell::new(Vec::new()));
        let mut s = FileStore::open(
            w.p.clone(),
            MemStore::shared(w.data.clone()),
            Db {
                rows: w.db.clone(),
                follows,
                inner: w.data.clone(),
                closes: closes.clone(),
            },
            Box::new(w.clock.clone()),
            Config::default(),
        )
        .unwrap();
        w.p.fs.write_in_place("a.md", b"one\n").unwrap();
        let obs = s.observe(None).unwrap();
        s.defer_durability(true).unwrap();
        assert_eq!(w.data.borrow().deferred, follows);
        s.commit(Tx {
            ack_observations: obs.iter().map(|o| o.token).collect(),
            ..Tx::default()
        })
        .unwrap();
        s.defer_durability(false).unwrap();
        assert!(!w.data.borrow().deferred);
        if follows {
            assert_eq!(*closes.borrow(), vec![true], "inner closes first");
        } else {
            assert_eq!(w.data.borrow().windows, (0, 0), "no window opened");
        }
    }
}

/// An attachment the replica leaves unacknowledged (local-only) is re-offered
/// by every full scan and after a reopen, but hashed again only when its size,
/// times or file ID change: an outside edit while closed is still seen, a
/// delete drops the memo.
#[test]
fn unacknowledged_attachments_are_not_rehashed_until_they_change() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    w.p.fs.write_replace("media/x.bin", &[1u8; 64]).unwrap();
    w.p.fs.write_replace("media/y.bin", &[2u8; 64]).unwrap();
    let mut s = w.open();
    let obs = settle_obs(&w, &mut s);
    assert_eq!(obs.len(), 2);
    assert_eq!(s.stats.files_streamed, 2);
    s.request_rescan();
    assert!(s.observe(None).unwrap().is_empty(), "still outstanding");
    assert_eq!(s.stats.files_streamed, 2, "a rescan reuses the hashes");
    drop(s);

    // Reopen (memo persisted): both are re-offered without hashing.
    let mut s = w.open();
    let obs = settle_obs(&w, &mut s);
    assert_eq!(obs.len(), 2);
    assert_eq!(attachment(&obs[0]).map(|a| a.0), Some(revision(&[1u8; 64])));
    assert_eq!(s.stats.files_streamed, 0);
    assert_eq!(s.stats.hashes_reused, 2);
    drop(s);

    // Changed while closed (same size, new bytes and times): hashed again.
    w.p.fs.write_in_place("media/x.bin", &[3u8; 64]).unwrap();
    w.p.fs.unlink("media/y.bin");
    let mut s = w.open();
    let obs = settle_obs(&w, &mut s);
    let x = obs.iter().find(|o| o.path == "media/x.bin").unwrap();
    assert_eq!(attachment(x).map(|a| a.0), Some(revision(&[3u8; 64])));
    assert_eq!(s.stats.files_streamed, 1);
    assert!(
        !w.db
            .load()
            .unwrap()
            .iter()
            .any(|(k, p, _)| *k == Kind::Seen && p == b"media/y.bin"),
        "a deleted file's memo is dropped"
    );
}

/// A store-internal barrier (such as attachment removal closing a deferred
/// window) that fails to close makes the failure sticky: later closes, opens,
/// reads and commits continue to fail instead of returning a false no-op `Ok`.
#[test]
fn failed_internal_deferral_barrier_is_sticky_on_subsequent_closes() {
    struct FailCloseDb {
        rows: MemDiskDb,
        fail_close: Rc<Cell<bool>>,
        closes: Rc<Cell<u32>>,
    }
    impl DiskDb for FailCloseDb {
        fn load(&self) -> Result<Vec<crate::diskdb::Row>, crate::diskdb::DbError> {
            self.rows.load()
        }
        fn apply(
            &mut self,
            changes: Vec<crate::diskdb::Change>,
        ) -> Result<(), crate::diskdb::DbError> {
            self.rows.apply(changes)
        }
        fn defer_sync(&mut self, on: bool) -> Result<bool, crate::diskdb::DbError> {
            if !on {
                self.closes.set(self.closes.get() + 1);
                if self.fail_close.get() {
                    return Err(crate::diskdb::DbError::Other(
                        "injected barrier close failure".into(),
                    ));
                }
            }
            Ok(true)
        }
    }

    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let fail_close = Rc::new(Cell::new(true));
    let closes = Rc::new(Cell::new(0));
    let mut s = FileStore::open(
        w.p.clone(),
        MemStore::shared(w.data.clone()),
        FailCloseDb {
            rows: w.db.clone(),
            fail_close: fail_close.clone(),
            closes: closes.clone(),
        },
        Box::new(w.clock.clone()),
        Config::default(),
    )
    .unwrap();
    w.p.fs.write_replace("media/a.bin", b"payload").unwrap();

    s.defer_durability(true).unwrap();
    assert!(s.durability_deferred());

    // Internal barrier via `attachment_remove` fails to close the window.
    let err = s
        .attachment_remove(id(1), "media/a.bin", revision(b"payload"))
        .unwrap_err();
    assert!(err.to_string().contains("injected barrier close failure"));
    assert!(!s.durability_deferred());
    assert!(
        w.p.fs.get("media/a.bin").is_some(),
        "failed barrier must not unlink the attachment file"
    );

    // Even if the underlying db would succeed later, the failed barrier stays
    // sticky for subsequent `defer_durability(false)`, `defer_durability(true)`,
    // `head`, `meta`, and `commit`.
    fail_close.set(false);
    assert!(s.defer_durability(false).is_err());
    assert!(s.defer_durability(true).is_err());
    assert!(s.head().is_err());
    assert!(s.meta("k").is_err());
    assert!(s.commit(Tx::default()).is_err());
    assert_eq!(
        closes.get(),
        1,
        "sticky fault does not retry the failed close"
    );
}

/// `SqlDiskDb` follows a window only when its index backend supports one: over
/// a backend that keeps every transaction durable (wasm, DO, any default
/// `IndexStorage`), no window opens and the inner store stays durable too.
#[test]
fn sql_disk_db_follows_only_a_backend_that_defers() {
    use crate::diskdb::SqlDiskDb;
    use crate::index::{Batch, IndexError, IndexInfo, IndexStorage, StmtResult};
    struct Stub(bool);
    impl IndexStorage for Stub {
        fn info(&self) -> IndexInfo {
            IndexInfo {
                durability: crate::index::IndexDurability::Durable,
                opened: crate::index::OpenState::Fresh,
                sqlite_version: 3_045_000,
            }
        }
        fn run(&mut self, batch: &Batch) -> Result<Vec<StmtResult>, IndexError> {
            Ok(vec![StmtResult::default(); batch.stmts.len()])
        }
        fn reset(&mut self) -> Result<(), IndexError> {
            Ok(())
        }
        fn defer_sync(&mut self, _on: bool) -> Result<bool, IndexError> {
            Ok(self.0)
        }
    }
    for supports in [false, true] {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let db = SqlDiskDb::open(Rc::new(RefCell::new(Stub(supports)))).unwrap();
        let mut s = FileStore::open(
            w.p.clone(),
            MemStore::shared(w.data.clone()),
            db,
            Box::new(w.clock.clone()),
            Config::default(),
        )
        .unwrap();
        s.defer_durability(true).unwrap();
        assert_eq!(w.data.borrow().deferred, supports, "supports={supports}");
        s.defer_durability(false).unwrap();
        assert!(!w.data.borrow().deferred);
    }
}

#[test]
fn invalid_utf8_notice_survives_rescan_and_clears_on_repair_or_removal() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    w.p.fs.write_replace("bad.md", b"caf\xe9").unwrap();
    let mut s = w.open_with(Config {
        quiescence_ms: 0,
        move_window_ms: 0,
        ..Config::default()
    });
    let observations = s.observe(None).unwrap();
    s.commit(Tx {
        ack_observations: observations.iter().map(|o| o.token).collect(),
        ..Tx::default()
    })
    .unwrap();
    s.request_rescan();
    s.observe(None).unwrap();
    assert!(s.stats.unsupported_paths["bad.md"].contains("UTF-8"));
    w.p.fs.write_replace("bad.md", b"fixed").unwrap();
    s.observe(Some(&["bad.md".into()])).unwrap();
    assert!(!s.stats.unsupported_paths.contains_key("bad.md"));
    w.p.fs.write_replace("bad.md", b"caf\xe9").unwrap();
    s.observe(Some(&["bad.md".into()])).unwrap();
    assert!(s.stats.unsupported_paths.contains_key("bad.md"));
    w.p.fs.unlink("bad.md");
    s.observe(Some(&["bad.md".into()])).unwrap();
    assert!(!s.stats.unsupported_paths.contains_key("bad.md"));
}

#[test]
fn matching_base_revisions_can_describe_either_a_live_or_displaced_file() {
    let observe = |displaced: bool| {
        let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
        let mut s = w.open();
        assert!(publish(&mut s, write("a.md", RExpect::Absent, "A")).is_empty());
        let first = w.p.fs.ino("a.md").unwrap();
        assert!(publish(&mut s, write("a.md", rev("A"), "B")).is_empty());
        assert!(publish(&mut s, write("a.md", rev("B"), "A")).is_empty());
        let current = w.p.fs.ino("a.md").unwrap();
        assert_ne!(current, first);
        w.p.fs
            .write_inode(if displaced { first } else { current }, b"C");
        s.on_events(&[event("a.md")]);
        w.clock.advance(2_100);
        let observations = s.observe(None).unwrap();
        assert_eq!(observations.len(), 1, "{observations:?}");
        let obs = observations.into_iter().next().unwrap();
        assert_eq!(obs.base, s.disk_revision("a.md"));
        assert_eq!(obs.from_replaced_file, displaced);
        let mdbn_replica::store::FileBase::Text(visible) = s.editor_file_base("a.md").unwrap()
        else {
            panic!("expected live text")
        };
        (
            (obs.path, obs.base, obs.now, obs.moved_from, obs.provenance),
            visible,
        )
    };
    let (late, live_path_after_late) = observe(true);
    let (live, live_path_after_live) = observe(false);
    assert_eq!(late, live);
    assert_eq!(late.2, Some(Observed::Text("C".into())));
    assert_eq!(late.4, Provenance::Normal);
    assert_eq!(
        (live_path_after_late.as_str(), live_path_after_live.as_str()),
        ("A", "C")
    );
}

#[test]
fn an_editor_read_during_truncation_has_no_verified_text_to_offer() {
    let world = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut store = world.open();
    assert!(publish(&mut store, write("a.md", RExpect::Absent, "A")).is_empty());
    world.p.fs.write_in_place("a.md", b"").unwrap();
    assert_eq!(
        store.editor_file_base("a.md").unwrap(),
        mdbn_replica::store::FileBase::Text(String::new())
    );
    assert_eq!(store.disk_revision("a.md"), Some(revision(b"A")));
    assert!(store.observe_editor_file("a.md").unwrap().is_empty());
    world.p.fs.write_in_place("a.md", b"A typing").unwrap();
    world.clock.advance(200);
    let observed = store.observe(None).unwrap();
    assert_eq!(observed.len(), 1);
    assert_eq!(text(&observed[0]), Some("A typing"));
    assert_eq!(observed[0].base, Some(revision(b"A")));
}

#[test]
fn a_folder_exclusion_also_suppresses_explicit_editor_observations_of_records() {
    use mdbn_wire::intent::FileInclusion;
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut store = w.open();
    let path = "notes/a.md";
    assert!(publish(&mut store, write(path, RExpect::Absent, "A")).is_empty());
    store
        .commit(Tx {
            settings: Some(FileInclusion {
                include: vec![],
                exclude: Some(vec!["notes".into()]),
                max_size: None,
            }),
            ..Tx::default()
        })
        .unwrap();
    assert!(
        !store
            .mirrors_path(path, &store.settings().unwrap())
            .unwrap()
    );
    // Record publication still honors its normal revision precondition.
    assert!(publish(&mut store, write(path, rev("A"), "B")).is_empty());
    assert_eq!(store.disk_revision(path), Some(revision(b"B")));
    w.p.fs.write_in_place(path, b"A typing").unwrap();
    store.on_events(&[event(path)]);
    for _ in 0..2 {
        w.clock.advance(10_000);
        assert!(store.observe_editor_file(path).unwrap().is_empty());
        assert!(store.observe(None).unwrap().is_empty());
    }
    assert_eq!(store.disk_revision(path), Some(revision(b"B")));
    assert_eq!(
        store.editor_file_base(path).unwrap(),
        mdbn_replica::store::FileBase::Text("A typing".into())
    );
}

#[test]
fn a_truncated_record_can_settle_as_undecodable_bytes() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    assert!(publish(&mut s, write("a.md", RExpect::Absent, "A")).is_empty());
    w.p.fs.write_in_place("a.md", b"").unwrap();
    assert!(s.observe_editor_file("a.md").unwrap().is_empty());
    w.p.fs.write_in_place("a.md", &[0xff]).unwrap();
    w.clock.advance(200);
    let observed = s.observe(None).unwrap();
    assert_eq!(observed.len(), 1);
    assert!(matches!(
        observed[0].now,
        Some(Observed::Attachment {
            size: 1,
            class: mdbn_replica::store::AttachmentClass::Ordinary,
            ..
        })
    ));
    assert_eq!(
        s.editor_file_base("a.md").unwrap(),
        mdbn_replica::store::FileBase::Unverified
    );
    assert_eq!(s.disk_revision("a.md"), Some(revision(b"A")));
}

#[test]
fn review_r3_atomic_replacement_inside_explicit_editor_observation() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    assert!(publish(&mut s, write("a.md", RExpect::Absent, "indexed")).is_empty());
    w.p.fs.write_in_place("a.md", b"target").unwrap();
    let changed = Rc::new(Cell::new(false));
    for n in w.p.fs.ops()..w.p.fs.ops() + 12 {
        let changed = changed.clone();
        w.p.fs.before_op(n, move |fs| {
            if fs.log().last().is_some_and(|l| l.ends_with(" read a.md")) && !changed.replace(true)
            {
                fs.write_replace("a.md", b"typed while being read").unwrap();
            }
        });
    }
    let observed = s.observe_editor_file("a.md").unwrap();
    assert!(changed.get());
    assert!(observed.iter().all(|o| text(o) != Some("target")));
    w.clock.advance(1000);
    let new = s.observe_editor_file("a.md").unwrap();
    assert!(
        new.iter()
            .any(|o| !o.from_replaced_file && text(o) == Some("typed while being read"))
    );
    assert_eq!(s.disk_revision("a.md"), Some(revision(b"indexed")));
}

#[test]
fn review_r3_an_editor_reread_does_not_reaffirm_a_move_after_the_source_returns() {
    let w = World::new(ReplaceStrategy::Exchange, CaseSensitivity::Sensitive);
    let mut s = w.open();
    publish(&mut s, write("a.md", RExpect::Absent, "A"));
    w.p.fs.rename_over("a.md", "b.md");
    s.on_events(&[event("a.md"), event("b.md")]);
    w.clock.advance(150);
    let mut moved = s.observe(None).unwrap();
    w.clock.advance(300);
    moved.extend(s.observe(None).unwrap());
    assert_eq!(moved.len(), 1);
    assert_eq!(moved[0].moved_from.as_deref(), Some("a.md"));
    w.p.fs.write_replace("a.md", b"new source typing").unwrap();
    let reread = s.observe_editor_file("b.md").unwrap();
    assert_eq!(reread.len(), 1);
    let dest = &reread[0];
    assert_eq!(dest.path, "b.md");
    assert_eq!(dest.now, Some(Observed::Text("A".into())));
    assert_eq!(dest.moved_from, None);
    assert_ne!(dest.token, moved[0].token);
    s.commit(Tx {
        ack_observations: vec![dest.token],
        ..Tx::default()
    })
    .unwrap();
    assert_eq!(s.disk_revision("a.md"), Some(revision(b"A")));
}
