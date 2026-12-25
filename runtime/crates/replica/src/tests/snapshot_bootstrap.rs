//! A new replica starts from the newest snapshot rather than replaying the whole
//! log, though the log is not compacted (`snapshot.md` §8), with the checks of a
//! behind-retention install.

use mdbn_wire::client::IncidentKind;
use mdbn_wire::common::B16;
use mdbn_wire::policy::Role;

use super::engine::{node, settle};
use super::snapshot_trust::{device, incident, pointers, set_role, thirty_notes};
use crate::Store;
use crate::fake::FakeLogService;
use crate::mem::MemStore;
use crate::store::{RecordMeta, RecordRow, Tx, bucket16};

#[test]
fn a_new_replica_installs_the_newest_snapshot_and_replays_only_the_tail() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1, MemStore::new());
    thirty_notes(&mut a);
    settle(&mut [&mut a]);
    set_role(&svc, Role::Editor);
    settle(&mut [&mut a]);
    a.r.build_snapshot_now().unwrap();
    settle(&mut [&mut a]);
    assert_eq!(pointers(&svc).len(), 1);
    for i in 30..35u8 {
        a.create(i, &format!("n{i}.md"), &format!("doc {i}"));
    }
    settle(&mut [&mut a]);
    let snapshot = pointers(&svc)[0].seq;
    assert!(a.r.head().seq > snapshot, "entries follow the snapshot");

    let mut c = node(&svc, 3, MemStore::new());
    settle(&mut [&mut a, &mut c]);
    assert_eq!(c.r.stats.snapshots_installed, 1);
    assert!(
        c.r.stats.applied < snapshot,
        "applied {} items; the snapshot covers {snapshot}",
        c.r.stats.applied
    );
    assert_eq!(c.r.head(), a.r.head());
    assert_eq!(
        c.r.confirmed_records().unwrap(),
        a.r.confirmed_records().unwrap()
    );
    assert_eq!(c.r.sync_status().incidents, vec![]);
}

#[test]
fn a_new_replica_without_a_snapshot_replays_the_log() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1, MemStore::new());
    thirty_notes(&mut a);
    settle(&mut [&mut a]);
    let mut c = node(&svc, 3, MemStore::new());
    settle(&mut [&mut a, &mut c]);
    assert_eq!(c.r.stats.snapshots_installed, 0);
    assert_eq!(
        c.r.confirmed_records().unwrap(),
        a.r.confirmed_records().unwrap()
    );
    assert_eq!(c.r.sync_status().incidents, vec![]);
}

/// A snapshot the install refuses (here, signed by a viewer's device) leaves the
/// new replica replaying the log it could still read, and reporting the refusal.
#[test]
fn a_new_replica_replays_the_log_when_the_snapshot_is_refused() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1, MemStore::new());
    let mut v = node(&svc, 2, MemStore::new());
    thirty_notes(&mut a);
    settle(&mut [&mut a, &mut v]);
    set_role(&svc, Role::Viewer);
    settle(&mut [&mut a, &mut v]);
    let id = B16([0xee; 16]);
    v.r.store_mut()
        .commit(Tx {
            records_put: vec![RecordRow {
                id,
                path: "forged.md".into(),
                path_key: "forged.md".into(),
                doc: "forged by a viewer".into(),
                revision: mdbn_wire::hash::sha256(b"forged by a viewer"),
                modified_seq: 1,
                mtime: None,
                bucket: bucket16(&id),
                meta: RecordMeta::default(),
            }],
            ..Tx::default()
        })
        .unwrap();
    v.r.policy
        .members
        .insert(crate::testkit::TEST_OWNER, Role::Editor);
    v.r.build_snapshot_now().unwrap();
    settle(&mut [&mut v]);
    assert_eq!(pointers(&svc)[0].author, device(2));

    let mut c = node(&svc, 3, MemStore::new());
    settle(&mut [&mut a, &mut c]);
    assert_eq!(c.r.stats.snapshots_installed, 0);
    assert_eq!(c.r.head(), a.r.head());
    assert_eq!(
        c.r.confirmed_records().unwrap(),
        a.r.confirmed_records().unwrap()
    );
    assert!(incident(&c, IncidentKind::Integrity));
}
