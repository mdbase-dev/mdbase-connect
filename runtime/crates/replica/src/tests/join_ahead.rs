//! Join-ahead (`replica/join_ahead.rs`): a device keyed after content was written
//! reads control items ahead while waiting for a key, with the production sealer
//! (real Ed25519 control items and entries, HPKE wraps, key commitments).
//!
//! Join-ahead sequence: A writes a sealed entry, B is
//! enrolled after it and its `key_grant` is appended later still. Without
//! read-ahead B applied up to the entry's predecessor and waited forever.

use super::engine::{COL, Node, node_with, settle};
use crate::KeyWaitReason;
use crate::crypto::hpke::KemKeyPair;
use crate::crypto::keys::Recipient;
use crate::crypto::sign::DeviceSigner;
use crate::fake::FakeLogService;
use crate::mem::MemStore;
use crate::seal::KeyringSealer;
use crate::testkit::{TEST_OWNER, TestControlPlane};
use mdbn_wire::client::IncidentKind;
use mdbn_wire::common::{B16, B32, Value};
use mdbn_wire::envelope::ItemKind;
use mdbn_wire::log_service::ReadKinds;
use mdbn_wire::policy::{CState, DeviceEnrol, DeviceKind, PolicyOp};
use mdbn_wire::schema::Wire;

const A: B16 = B16([101; 16]);
const B: B16 = B16([102; 16]);
const ESCROW: B16 = B16([103; 16]);
const C: B16 = B16([104; 16]);
const A_KEYS: ([u8; 32], [u8; 32]) = ([0x31; 32], [0x32; 32]);
const B_KEYS: ([u8; 32], [u8; 32]) = ([0x41; 32], [0x42; 32]);
const ESCROW_KEYS: ([u8; 32], [u8; 32]) = ([0x51; 32], [0x52; 32]);
const C_KEYS: ([u8; 32], [u8; 32]) = ([0x61; 32], [0x62; 32]);

fn enrol(device: B16, account: B16, kind: DeviceKind, keys: ([u8; 32], [u8; 32])) -> PolicyOp {
    PolicyOp::DeviceEnrol(DeviceEnrol {
        device,
        account,
        kind,
        sign_pk: B32(DeviceSigner::from_seed(&keys.0).public()),
        kem_pk: B32(KemKeyPair::from_secret(&keys.1).pk),
        noise_pk: B32([device.0[0]; 32]),
        sas_commit: None,
        local_root: None,
    })
}

/// Node `n` (device `n + 100`) with the production sealer. It trusts A's keys
/// (the device its user compared codes with).
fn open(svc: &FakeLogService, n: u8, keys: ([u8; 32], [u8; 32])) -> Node {
    let dev = B16([n + 100; 16]);
    node_with(
        svc,
        n,
        MemStore::new(),
        vec![A],
        Some(Box::new(KeyringSealer::new(COL, dev, &keys.0, &keys.1))),
    )
}

/// Append a control item signed (Ed25519) by `signer`, bypassing its replica.
fn append_signed(
    svc: &FakeLogService,
    signer: B16,
    keys: ([u8; 32], [u8; 32]),
    kind: ItemKind,
    body: Vec<u8>,
) -> u64 {
    use crate::log::{LogClient, LogRequest, LogResponse};
    use crate::seal::Sealer;
    let (head, prev) = svc.head(&COL);
    let mut item = mdbn_wire::envelope::Item {
        kind,
        collection: COL,
        seq: Some(head + 1),
        prev: Some(prev),
        epoch: None,
        signer: Some(signer),
        salt: None,
        idem: None,
        refs: None,
        stream: None,
        body: mdbn_wire::common::Bytes(body),
        sig: None,
    };
    KeyringSealer::new(COL, signer, &keys.0, &keys.1)
        .sign(&mut item)
        .unwrap();
    let reply = svc
        .client(signer)
        .call(LogRequest::Append(mdbn_wire::log_service::AppendParams {
            collection: COL,
            expect_seq: head + 1,
            expect_prev: prev,
            items: vec![mdbn_wire::common::Bytes(item.to_bytes().unwrap())],
        }));
    assert!(matches!(reply, Ok(LogResponse::Append(_))), "{reply:?}");
    head + 1
}

/// A collection where A did the initial rekey and wrote one sealed entry (doc 1).
/// Cloud copy also enrols an escrow (keyed by A's initial rekey).
fn world(state: CState) -> (FakeLogService, TestControlPlane, Node) {
    let svc = FakeLogService::new();
    let mut cp = TestControlPlane::signed(COL);
    cp.genesis_with_keys(&svc, state, A, &A_KEYS.0, &A_KEYS.1);
    if state == CState::CloudCopy {
        cp.append(
            &svc,
            vec![enrol(
                ESCROW,
                crate::policy::SERVICE_ACCOUNT,
                DeviceKind::Escrow,
                ESCROW_KEYS,
            )],
        );
    }
    let mut a = open(&svc, 1, A_KEYS);
    settle(&mut [&mut a]);
    assert_eq!(a.r.policy.epoch, 1, "A did the initial rekey");
    a.create(1, "secret.md", "written before B joined");
    settle(&mut [&mut a]);
    assert_eq!(a.r.sync_status().pending, 0);
    (svc, cp, a)
}

fn enrol_b(svc: &FakeLogService, cp: &mut TestControlPlane) -> u64 {
    cp.append(svc, vec![enrol(B, TEST_OWNER, DeviceKind::Desktop, B_KEYS)])
}

/// A keyed member device's `key_grant` to `to` (private mode: the device on which
/// the user compared codes appends it; validity is the policy's, as in apply).
fn member_grant(a: &mut Node, to: B16, kem: [u8; 32]) -> u64 {
    settle(&mut [&mut *a]);
    let before = a.r.head().seq;
    let payload =
        a.r.sealer
            .build_key_grant(
                a.r.policy.epoch,
                &Recipient {
                    device: to,
                    kem_pk: KemKeyPair::from_secret(&kem).pk,
                },
                &mut crate::crypto::TestEntropy::new(17),
            )
            .unwrap();
    assert!(
        a.r.append_control(ItemKind::KeyGrant, payload.to_bytes().unwrap()),
        "sent"
    );
    settle(&mut [&mut *a]);
    assert_eq!(a.r.head().seq, before + 1, "the grant was logged");
    a.r.head().seq
}

fn waiting_at(n: &Node) -> Option<u64> {
    match n.r.stalled {
        Some((IncidentKind::WaitingForKey, p)) => Some(p),
        _ => None,
    }
}

/// Past the key-wait probe's backoff deadline.
fn probe(n: &mut Node) {
    n.clock.set(n.clock.get() + 60_000);
    settle(&mut [n]);
}

fn incident_reason(n: &Node) -> Option<String> {
    let i = n.r.incidents.get(&IncidentKind::WaitingForKey.value())?;
    let Some(Value::Map(m)) = &i.details else {
        return None;
    };
    m.iter().find_map(|(k, v)| match (k.as_str(), v) {
        ("reason", Value::Text(t)) => Some(t.clone()),
        _ => None,
    })
}

#[test]
fn private_member_grant_after_join_decrypts_earlier_content() {
    let (svc, mut cp, mut a) = world(CState::E2e);
    let entry = a.r.head().seq;
    enrol_b(&svc, &mut cp);
    let grant = member_grant(&mut a, B, B_KEYS.1);
    assert!(grant > entry + 1, "the grant is after B's enrolment");
    // Join-ahead order: B joins with the grant already logged, past its stall position.
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert_eq!(b.doc(1).as_deref(), Some("written before B joined"));
    assert_eq!(b.r.head().seq, grant, "ordered apply reached the head");
    assert!(b.r.stalled.is_none());
    assert!(b.r.policy.devices[&B].keyed, "keyed by the grant in order");
    assert_eq!(b.r.policy.devices[&B].delivered_by, Some(A));
    assert_eq!(b.r.stats.voided, 0);
    // B writes, and A reads it: B seals with the key it was granted.
    b.create(2, "from-b.md", "B is keyed");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.doc(2).as_deref(), Some("B is keyed"));
}

#[test]
fn approved_private_store_with_pre_grant_keyring_repairs_once_on_reopen() {
    use crate::store::{Store, Tx, meta_keys};
    let (svc, mut cp, mut a) = world(CState::E2e);
    enrol_b(&svc, &mut cp);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert!(waiting_at(&b).is_some());
    let stale = b.r.store().meta(meta_keys::KEYRING).unwrap().unwrap();
    member_grant(&mut a, B, B_KEYS.1);
    probe(&mut b);
    assert!(b.r.policy.device_can_read(&B));
    let good = b.r.store().meta(meta_keys::KEYRING).unwrap().unwrap();
    assert_ne!(good, stale, "join-ahead persists the recovered key");
    // Older builds advanced through the grant but still referenced the
    // pre-grant generation. Preserve that real generation and the applied head.
    let mut store = b.r.into_store();
    store
        .commit(Tx {
            meta: vec![(meta_keys::KEYRING.into(), Some(stale))],
            ..Default::default()
        })
        .unwrap();
    let reopen = |store, trusted| {
        node_with(
            &svc,
            2,
            store,
            trusted,
            Some(Box::new(KeyringSealer::new(COL, B, &B_KEYS.0, &B_KEYS.1))),
        )
    };
    let untrusted = reopen(store, vec![]);
    assert!(!untrusted.r.keyring_rebuilding());
    let mut incomplete = reopen(untrusted.r.into_store(), vec![A]);
    let head = incomplete.r.head();
    let writes = incomplete.r.store().data().borrow().keyring_writes;
    assert!(incomplete.r.serves_apps().is_err());
    incomplete
        .r
        .on_device_key_rebuild(Ok(crate::log::LogResponse::Read(
            mdbn_wire::log_service::ReadResult {
                items: Vec::new(),
                head: head.seq,
                head_chain: head.chain,
                retained_from: 1,
                behind: false,
                snapshot: None,
                more: false,
            },
        )));
    assert!(incomplete.r.keyring_rebuild_failed());
    assert!(incomplete.r.serves_apps().is_err());
    assert_eq!(incomplete.r.store().data().borrow().keyring_writes, writes);
    let mut b = reopen(incomplete.r.into_store(), vec![A]);
    assert!(b.r.keyring_rebuilding());
    settle(&mut [&mut b]);
    assert_eq!(b.r.store().meta(meta_keys::KEYRING).unwrap(), Some(good));
    let mut b = reopen(b.r.into_store(), vec![A]);
    assert!(!b.r.keyring_rebuilding());
    a.create(2, "after.md", "after repair");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.doc(2).as_deref(), Some("after repair"));
}

#[test]
fn private_grant_appended_while_waiting_is_found_on_the_head_push() {
    let (svc, mut cp, mut a) = world(CState::E2e);
    let entry = a.r.head().seq;
    enrol_b(&svc, &mut cp);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert_eq!(waiting_at(&b), Some(entry));
    assert_eq!(
        b.r.key_wait_reason(),
        Some(KeyWaitReason::NoGrant { through: entry + 1 })
    );
    assert_eq!(incident_reason(&b).as_deref(), Some("no_grant"));
    assert_eq!(b.doc(1), None);
    member_grant(&mut a, B, B_KEYS.1);
    // An advancing head push brings the read forward to HINT_MS after the
    // last probe instead of waiting out the backoff deadline.
    settle(&mut [&mut b]);
    assert_eq!(waiting_at(&b), Some(entry));
    let now = i64::try_from(b.clock.get()).unwrap();
    let hinted = b.r.next_wakeup().expect("the push schedules a read");
    assert!(
        hinted < now + 1_000,
        "sooner than the backoff: {hinted} at {now}"
    );
    b.clock.set(u64::try_from(hinted).unwrap());
    settle(&mut [&mut b]);
    assert_eq!(b.doc(1).as_deref(), Some("written before B joined"));
    assert!(b.r.stalled.is_none());
    assert!(
        !b.r.incidents
            .contains_key(&IncidentKind::WaitingForKey.value())
    );
}

#[test]
fn cloud_copy_escrow_grant_after_join_decrypts_earlier_content() {
    let (svc, mut cp, mut a) = world(CState::CloudCopy);
    let entry = a.r.head().seq;
    enrol_b(&svc, &mut cp);
    // The escrow (no hosted enrolled) keys the approved account device.
    let mut escrow = open(&svc, 3, ESCROW_KEYS);
    settle(&mut [&mut escrow]);
    let grant = escrow.r.head().seq;
    assert!(grant > entry + 1);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert_eq!(b.doc(1).as_deref(), Some("written before B joined"));
    assert_eq!(b.r.policy.devices[&B].delivered_by, Some(ESCROW));
    assert_eq!(b.r.stats.voided, 0);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.r.head(), a.r.head());
}

/// The normal join-ahead order: genesis, initial rekey, B's
/// enrolment, then A's sealed entry, then the escrow's asynchronous grant to B.
#[test]
fn cloud_copy_enrolment_then_entry_then_escrow_grant() {
    let svc = FakeLogService::new();
    let mut cp = TestControlPlane::signed(COL);
    cp.genesis_with_keys(&svc, CState::CloudCopy, A, &A_KEYS.0, &A_KEYS.1);
    cp.append(
        &svc,
        vec![enrol(
            ESCROW,
            crate::policy::SERVICE_ACCOUNT,
            DeviceKind::Escrow,
            ESCROW_KEYS,
        )],
    );
    let mut a = open(&svc, 1, A_KEYS);
    settle(&mut [&mut a]);
    assert_eq!(a.r.policy.epoch, 1);
    let enrolled = enrol_b(&svc, &mut cp);
    settle(&mut [&mut a]);
    a.create(1, "secret.md", "written after B's enrolment");
    settle(&mut [&mut a]);
    let entry = a.r.head().seq;
    assert_eq!(entry, enrolled + 1, "the entry lands before any grant");
    let mut escrow = open(&svc, 3, ESCROW_KEYS);
    settle(&mut [&mut escrow]);
    let grant = escrow.r.head().seq;
    assert_eq!(grant, entry + 1, "the escrow's grant follows the entry");
    // B, applied through its enrolment, must read ahead past the entry.
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert_eq!(b.doc(1).as_deref(), Some("written after B's enrolment"));
    assert_eq!(b.r.head().seq, grant);
    assert_eq!(b.r.policy.devices[&B].delivered_by, Some(ESCROW));
    assert!(b.r.stalled.is_none());
    assert_eq!(b.r.stats.voided, 0);
}

#[test]
fn a_grant_void_at_its_position_leaves_a_typed_wait_and_no_key() {
    let (svc, mut cp, mut a) = world(CState::E2e);
    let entry = a.r.head().seq;
    enrol_b(&svc, &mut cp);
    cp.revoke(&svc, B);
    settle(&mut [&mut a]);
    // A grant to B after its revocation: void in order (recipient not active).
    let grant = member_grant(&mut a, B, B_KEYS.1);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    probe(&mut b);
    assert_eq!(waiting_at(&b), Some(entry));
    assert_eq!(
        b.r.key_wait_reason(),
        Some(KeyWaitReason::GrantVoid { seq: grant })
    );
    assert_eq!(incident_reason(&b).as_deref(), Some("grant_void"));
    assert!(b.r.testing_epoch_keys().is_empty(), "nothing installed");
    assert_eq!(b.doc(1), None);
    assert_eq!(b.r.head().seq, entry - 1, "nothing applied out of order");
}

#[test]
fn a_grant_signed_by_a_revoked_device_is_void_ahead() {
    let (svc, mut cp, a) = world(CState::E2e);
    let entry = a.r.head().seq;
    enrol_b(&svc, &mut cp);
    // A's grant is appended, but A was revoked just before it.
    let payload =
        a.r.sealer
            .build_key_grant(
                1,
                &Recipient {
                    device: B,
                    kem_pk: KemKeyPair::from_secret(&B_KEYS.1).pk,
                },
                &mut crate::crypto::TestEntropy::new(3),
            )
            .unwrap();
    cp.revoke(&svc, A);
    let grant = append_signed(
        &svc,
        A,
        A_KEYS,
        ItemKind::KeyGrant,
        payload.to_bytes().unwrap(),
    );
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert_eq!(waiting_at(&b), Some(entry));
    assert!(matches!(
        b.r.key_wait_reason(),
        Some(KeyWaitReason::GrantVoid { seq }) if seq == grant
    ));
    assert!(b.r.testing_epoch_keys().is_empty());
}

#[test]
fn an_ungranted_device_waits_with_bounded_reads() {
    let (svc, mut cp, _a) = world(CState::E2e);
    let entry = svc.head(&COL).0;
    enrol_b(&svc, &mut cp);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert_eq!(waiting_at(&b), Some(entry));
    assert!(matches!(
        b.r.key_wait_reason(),
        Some(KeyWaitReason::NoGrant { .. })
    ));
    // No reads at all until the probe's deadline, however often it is driven.
    for _ in 0..100 {
        b.r.pump();
        b.r.tick();
    }
    assert!(b.r.calls.is_empty(), "no unbounded reads while waiting");
    let deadline = b.r.next_wakeup().expect("a bounded probe is scheduled");
    b.clock.set(u64::try_from(deadline).unwrap());
    b.r.tick();
    let calls = std::mem::take(&mut b.r.calls);
    assert_eq!(calls.len(), 1, "one ordinary probe read");
    let crate::log::LogRequest::Read(read) = &calls[0].request else {
        panic!("a read");
    };
    assert_eq!(read.kinds, None);
    // Nothing new in the log: the probe re-stalls but reads no control items again.
    let reply = crate::log::LogClient::call(&mut b.log, calls[0].request.clone());
    crate::log::LogPort::on_log_reply(&mut b.r, calls[0].id, reply);
    assert!(
        !b.r.calls.iter().any(|c| matches!(
            &c.request,
            crate::log::LogRequest::Read(r) if r.kinds == Some(ReadKinds::Control)
        )),
        "the read-ahead extends only when the head grew"
    );
    assert_eq!(waiting_at(&b), Some(entry));
}

#[test]
fn a_grant_of_a_later_epoch_opens_older_keys_through_the_rekey_history() {
    let (svc, mut cp, mut a) = world(CState::E2e);
    let entry = a.r.head().seq;
    // Another device is enrolled and revoked: A rekeys to epoch 2.
    cp.append(
        &svc,
        vec![enrol(C, TEST_OWNER, DeviceKind::Desktop, C_KEYS)],
    );
    cp.revoke(&svc, C);
    settle(&mut [&mut a]);
    assert_eq!(a.r.policy.epoch, 2);
    a.create(2, "later.md", "epoch two content");
    settle(&mut [&mut a]);
    enrol_b(&svc, &mut cp);
    member_grant(&mut a, B, B_KEYS.1);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert_eq!(
        b.doc(1).as_deref(),
        Some("written before B joined"),
        "epoch 1 from the history box, checked against the applied commitment"
    );
    assert_eq!(b.doc(2).as_deref(), Some("epoch two content"));
    assert!(b.r.stalled.is_none());
    assert_eq!(b.r.head(), a.r.head());
    assert_eq!(b.r.stats.voided, 0);
    assert!(entry < b.r.head().seq);
}

#[test]
fn the_sealer_installs_only_keys_with_an_applied_commitment() {
    use crate::seal::{KeyEvent, Sealer};
    use mdbn_wire::envelope::RekeyReason;
    let mut e = crate::crypto::TestEntropy::new(29);
    let recipient = |dev: B16, kem: [u8; 32]| Recipient {
        device: dev,
        kem_pk: KemKeyPair::from_secret(&kem).pk,
    };
    let mut a = KeyringSealer::new(COL, A, &A_KEYS.0, &A_KEYS.1);
    let rk1 = a
        .build_rekey(0, &[recipient(A, A_KEYS.1)], RekeyReason::Initial, &mut e)
        .unwrap();
    assert!(matches!(a.accept_rekey(&rk1), KeyEvent::Keyed { epoch: 1 }));
    let rk2 = a
        .build_rekey(
            1,
            &[recipient(A, A_KEYS.1)],
            RekeyReason::DeviceRevoked,
            &mut e,
        )
        .unwrap();
    assert!(matches!(a.accept_rekey(&rk2), KeyEvent::Keyed { epoch: 2 }));
    let rk3 = a
        .build_rekey(
            2,
            &[recipient(A, A_KEYS.1)],
            RekeyReason::DeviceRevoked,
            &mut e,
        )
        .unwrap();
    assert!(matches!(a.accept_rekey(&rk3), KeyEvent::Keyed { epoch: 3 }));
    let grant = a
        .build_key_grant(3, &recipient(B, B_KEYS.1), &mut e)
        .unwrap();
    // B applied rk1 in order (its commitment only: not a recipient).
    let new_b = || KeyringSealer::new(COL, B, &B_KEYS.0, &B_KEYS.1);
    let join = || {
        let mut b = new_b();
        assert_eq!(b.accept_rekey(&rk1), KeyEvent::None);
        assert_eq!(
            b.accept_key_grant_ahead(&grant, &rk3, 1),
            KeyEvent::Keyed { epoch: 1 }
        );
        b
    };
    let held = |b: &KeyringSealer| {
        b.testing_epoch_keys()
            .into_iter()
            .map(|(e, _)| e)
            .collect::<Vec<_>>()
    };
    let mut b = join();
    assert_eq!(held(&b), [1]);
    b.set_epoch(2);
    assert_eq!(b.current_epoch(), None);
    assert!(
        b.build_key_grant(2, &recipient(C, C_KEYS.1), &mut e)
            .is_err()
    );
    // A snapshot control read or an account-key scan cannot promote a candidate.
    b.accept_rekey_ahead(&rk2);
    assert_eq!(held(&b), [1]);
    assert_eq!(
        b.accept_rekey(&rk2),
        KeyEvent::None,
        "no wrap delivered by this rekey"
    );
    assert_eq!(held(&b), [1, 2]);
    b.accept_rekey(&rk3);
    assert_eq!(b.testing_epoch_keys(), a.testing_epoch_keys());

    // The normal export/import used on reopen and checkpoint rollback drops
    // both future candidates, including when restoring into the same sealer.
    let mut restored = join();
    restored.import(&restored.export().unwrap()).unwrap();
    restored.accept_rekey(&rk2);
    restored.accept_rekey(&rk3);
    assert_eq!(held(&restored), [1]);

    // Neither the intermediate history key nor the grant's own key can be
    // installed if the real rekey differs from the one read ahead.
    let mut mismatch = join();
    for rk in [&rk2, &rk3] {
        let mut other = rk.clone();
        other.commit = B32([7; 32]);
        mismatch.accept_rekey(&other);
        assert_eq!(held(&mismatch), [1]);
        mismatch.accept_rekey(rk);
        assert_eq!(held(&mismatch), [1], "discarded the mismatched candidate");
    }
    // A missing wanted commitment, inconsistent applied history, or failed
    // grant unwrap rejects the entire batch, including future candidates.
    let mut fresh = new_b();
    assert_eq!(
        fresh.accept_key_grant_ahead(&grant, &rk3, 1),
        KeyEvent::None
    );
    let mut forged = new_b();
    let mut other = rk1.clone();
    other.commit = B32([7; 32]);
    forged.accept_rekey(&other);
    assert_eq!(
        forged.accept_key_grant_ahead(&grant, &rk3, 1),
        KeyEvent::Inconsistent
    );
    let mut bad = rk3.clone();
    bad.commit = B32([9; 32]);
    let mut c = new_b();
    c.accept_rekey(&rk1);
    assert_eq!(
        c.accept_key_grant_ahead(&grant, &bad, 1),
        KeyEvent::Inconsistent
    );
    for mut rejected in [fresh, forged, c] {
        rejected.accept_rekey(&rk2);
        rejected.accept_rekey(&rk3);
        assert!(held(&rejected).is_empty());
    }
}

fn adopted_world() -> (FakeLogService, Node, TestControlPlane) {
    use crate::replica::adopt::{AdoptRecords, AdoptSource, AdoptStatus};
    struct Folder;
    impl AdoptSource for Folder {
        fn records(&mut self) -> Result<AdoptRecords, String> {
            Ok(AdoptRecords {
                records: vec![(B16([1; 16]), "notes/1.md".into())],
                resources: vec![],
                settings: None,
            })
        }
        fn read(&mut self, path: &str) -> Result<Option<String>, String> {
            Ok((path == "notes/1.md").then(|| "adopted before B joined\n".into()))
        }
    }
    let svc = FakeLogService::new();
    let mut cp = TestControlPlane::signed(COL);
    cp.genesis_with_keys(&svc, CState::E2e, A, &A_KEYS.0, &A_KEYS.1);
    let mut a = open(&svc, 1, A_KEYS);
    a.r.begin_adopt(Box::new(Folder));
    settle(&mut [&mut a]);
    assert_eq!(a.r.adopt_status(), Some(AdoptStatus::Done));
    (svc, a, cp)
}

fn snapshot_with_rekeyed_tail() -> (FakeLogService, Node, u64) {
    let (svc, mut a, mut cp) = adopted_world();
    let base = a.r.head().seq;
    for epoch in 2..=9u8 {
        let device = B16([epoch; 16]);
        cp.append(
            &svc,
            vec![enrol(device, TEST_OWNER, DeviceKind::Desktop, C_KEYS)],
        );
        cp.revoke(&svc, device);
        settle(&mut [&mut a]);
        assert_eq!(a.r.policy.epoch, u64::from(epoch));
        a.create(epoch, &format!("epoch-{epoch}.md"), "after snapshot");
        settle(&mut [&mut a]);
    }
    enrol_b(&svc, &mut cp);
    member_grant(&mut a, B, B_KEYS.1);
    (svc, a, base)
}

#[test]
fn snapshot_tail_with_many_epochs_uses_one_key_wait_and_one_control_read() {
    use crate::log::{LogClient, LogPort, LogRequest};
    let (svc, a, base) = snapshot_with_rekeyed_tail();
    let tip = a.r.head().seq;
    let mut b = open(&svc, 2, B_KEYS);
    let mut waits = std::collections::BTreeSet::new();
    let mut control_reads = 0;
    while b.r.head().seq < tip {
        b.r.tick();
        let calls = b.r.take_log_calls();
        assert!(!calls.is_empty(), "replay stopped at {:?}", b.r.head());
        for call in calls {
            if matches!(&call.request, LogRequest::Read(read) if read.kinds == Some(ReadKinds::Control))
            {
                control_reads += 1;
            }
            let reply = b.log.call(call.request);
            b.r.on_log_reply(call.id, reply);
            if let Some(position) = waiting_at(&b) {
                waits.insert(position);
            }
        }
    }
    assert_eq!(waits.into_iter().collect::<Vec<_>>(), [base]);
    assert_eq!(control_reads, 1);
    assert_eq!(b.r.stats.voided, 0);
    assert_eq!(b.r.head(), a.r.head());
    assert_eq!(b.r.stats.snapshots_installed, 1);
    assert_eq!(b.doc(1).as_deref(), Some("adopted before B joined\n"));
    for epoch in 2..=9 {
        assert_eq!(b.doc(epoch).as_deref(), Some("after snapshot"));
    }
}

#[test]
fn restarting_after_the_base_install_recovers_the_later_epochs_and_records() {
    use crate::log::{LogClient, LogPort};

    let (svc, writer, base) = snapshot_with_rekeyed_tail();
    let mut reader = open(&svc, 2, B_KEYS);
    while reader.r.stats.snapshots_installed == 0 {
        reader.r.tick();
        let calls = reader.r.take_log_calls();
        assert!(!calls.is_empty(), "base installation stopped");
        for call in calls {
            let reply = reader.log.call(call.request);
            reader.r.on_log_reply(call.id, reply);
            if reader.r.stats.snapshots_installed == 1 {
                break;
            }
        }
    }
    let head = reader.r.head();
    assert_eq!(head.seq, base);
    assert!(reader.doc(9).is_none());
    // Drop the session, read-ahead keys and pending log calls together.
    let data = reader.r.store().data();
    drop(reader);
    let mut reader = node_with(
        &svc,
        2,
        MemStore::shared(data),
        vec![A],
        Some(Box::new(KeyringSealer::new(COL, B, &B_KEYS.0, &B_KEYS.1))),
    );
    assert_eq!(reader.r.head(), head);
    settle(&mut [&mut reader]);
    assert_eq!(reader.r.head(), writer.r.head());
    assert_eq!(reader.r.stats.voided, 0);
    assert_eq!(reader.r.stats.snapshots_installed, 0);
    for id in 1..=9 {
        assert_eq!(reader.doc(id), writer.doc(id));
    }
}

/// A migrated collection: A adopts its folder as generation 0, so the log holds a
/// `base` (a control item) before B is enrolled and granted. B, unkeyed, waits
/// at the base; the read-ahead must pass the base (it changes no device, epoch
/// or key) to reach B's grant, appended only after B began waiting.
#[test]
fn a_grant_after_a_base_is_found_while_waiting_at_the_base() {
    let (svc, mut a, mut cp) = adopted_world();
    let base = a.r.head().seq;
    enrol_b(&svc, &mut cp);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert_eq!(waiting_at(&b), Some(base), "B cannot open the base");
    assert_eq!(
        b.r.key_wait_reason(),
        Some(KeyWaitReason::NoGrant { through: base + 1 }),
        "the base does not end the read-ahead"
    );
    member_grant(&mut a, B, B_KEYS.1);
    probe(&mut b);
    assert!(b.r.stalled.is_none());
    assert_eq!(b.r.stats.snapshots_installed, 1, "the base installed");
    assert_eq!(b.doc(1).as_deref(), Some("adopted before B joined\n"));
    assert_eq!(b.r.head(), a.r.head());
    assert_eq!(b.r.stats.voided, 0);
}

/// A device keyed only by a `key_grant` of a later epoch, with no older content
/// to wait for (as after signing in again over a store that already applied it,
/// where the keyring rebuild replays control items only). The grant's key opens
/// the history box of the rekey that created its epoch (`sealed-envelope.md`
/// §5.3), so the device holds `K_1` and its entries carry the idempotency token
/// the log service requires. Without it every append was refused as invalid and
/// the write stayed pending.
#[test]
fn a_device_granted_after_a_revocation_rekey_holds_epoch_one_and_can_write() {
    let svc = FakeLogService::new();
    let mut cp = TestControlPlane::signed(COL);
    cp.genesis_with_keys(&svc, CState::E2e, A, &A_KEYS.0, &A_KEYS.1);
    let mut a = open(&svc, 1, A_KEYS);
    settle(&mut [&mut a]);
    cp.append(
        &svc,
        vec![enrol(C, TEST_OWNER, DeviceKind::Desktop, C_KEYS)],
    );
    cp.revoke(&svc, C);
    settle(&mut [&mut a]);
    assert_eq!(a.r.policy.epoch, 2);
    enrol_b(&svc, &mut cp);
    member_grant(&mut a, B, B_KEYS.1);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert!(
        b.r.stalled.is_none(),
        "nothing sealed under epoch 1 to wait for"
    );
    b.create(1, "from-b.md", "written after the grant");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.r.sync_status().pending, 0, "B's write was accepted");
    assert_eq!(a.doc(1).as_deref(), Some("written after the grant"));
    let held: Vec<u64> = b.r.testing_epoch_keys().iter().map(|(e, _)| *e).collect();
    assert_eq!(held, vec![1, 2], "epoch 1 from the grant's rekey history");
    let m = B16([0x77; 16]);
    assert_eq!(b.r.sealer.idem_token(&m), a.r.sealer.idem_token(&m));
}

#[test]
fn reload_then_write_rebuilds_epoch_one_without_replaying_content() {
    use crate::api::ClientApi;
    use crate::log::LogPort;
    let (svc, mut cp, mut a) = world(CState::E2e);
    cp.append(
        &svc,
        vec![enrol(C, TEST_OWNER, DeviceKind::Desktop, C_KEYS)],
    );
    cp.revoke(&svc, C);
    settle(&mut [&mut a]);
    assert_eq!(a.r.policy.epoch, 2);
    enrol_b(&svc, &mut cp);
    member_grant(&mut a, B, B_KEYS.1);
    let sealer = || -> Option<Box<dyn crate::seal::Sealer>> {
        Some(Box::new(KeyringSealer::new(COL, B, &B_KEYS.0, &B_KEYS.1)))
    };
    let store = MemStore::new().with_keyring_rebuild();
    let data = store.data();
    let mut b = node_with(&svc, 2, store, vec![A], sealer());
    settle(&mut [&mut b]);
    assert_eq!(b.doc(1).as_deref(), Some("written before B joined"));
    let first = b.create(10, "before-reload.md", "fresh session");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        b.r.receipt(b.s, first.mutation).unwrap().state,
        mdbn_wire::client::ReceiptState::Confirmed
    );
    let head = b.r.head();
    drop(b);
    let mut b = node_with(&svc, 2, MemStore::shared(data.clone()), vec![A], sealer());
    assert_eq!(b.r.head(), head);
    assert!(b.r.keyring_rebuilding());
    settle(&mut [&mut b]);
    assert!(!b.r.keyring_rebuilding() && !b.r.keyring_rebuild_failed());
    assert_eq!(b.r.head(), head);
    b.r.host.entropy = Box::new(crate::crypto::TestEntropy::new(99));
    let second = b.create(11, "after-reload.md", "restored session");
    let calls = b.r.take_log_calls();
    let append = calls
        .iter()
        .find_map(|call| match &call.request {
            crate::log::LogRequest::Append(params) => Some(params),
            _ => None,
        })
        .expect("write appends immediately after key rebuild");
    assert_eq!(append.expect_seq, head.seq + 1);
    let item = mdbn_wire::envelope::Item::from_bytes(&append.items[0].0).unwrap();
    item.check_shape().unwrap();
    assert_eq!(item.idem, b.r.sealer.idem_token(&second.mutation));
    for call in calls {
        use crate::log::LogClient;
        let reply = b.log.call(call.request);
        b.r.on_log_reply(call.id, reply);
    }
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        b.r.receipt(b.s, second.mutation).unwrap().state,
        mdbn_wire::client::ReceiptState::Confirmed
    );
    assert_eq!(a.doc(11).as_deref(), Some("restored session"));
    assert_eq!(data.borrow().keyring_writes, 0);
}

/// A device whose enrolment and grant come after the newest snapshot, joining
/// behind retention: it installs the snapshot and applies the tail without
/// voiding its own enrolment.
#[test]
fn a_snapshot_install_applies_the_devices_own_later_enrolment() {
    let (svc, mut cp, mut a) = world(CState::E2e);
    for i in 2..12u8 {
        a.create(i, &format!("note-{i}.md"), "before the snapshot");
    }
    settle(&mut [&mut a]);
    a.r.build_snapshot_now().unwrap();
    settle(&mut [&mut a]);
    a.create(12, "tail.md", "after the snapshot");
    settle(&mut [&mut a]);
    let snapshot = a.r.head().seq - 1;
    enrol_b(&svc, &mut cp);
    member_grant(&mut a, B, B_KEYS.1);
    svc.compact(&COL, snapshot);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    probe(&mut b);
    assert_eq!(b.r.stats.snapshots_installed, 1);
    assert_eq!(b.r.head(), a.r.head());
    assert_eq!(b.doc(12).as_deref(), Some("after the snapshot"));
    assert_eq!(b.r.stats.voided, 0);
    assert_eq!(b.r.sync_status().incidents, vec![]);
}

/// A new device joins before its grant, as an approved browser does: it waits
/// for its key at the first sealed entry without trying the snapshot it cannot
/// open, then installs the newest snapshot instead of replaying the log
/// (`snapshot.md` §8). The log is not compacted.
#[test]
fn a_device_granted_after_it_joined_installs_the_snapshot_once_keyed() {
    let (svc, mut cp, mut a) = world(CState::E2e);
    let entry = a.r.head().seq;
    for i in 2..12u8 {
        a.create(i, &format!("note-{i}.md"), "before the snapshot");
    }
    settle(&mut [&mut a]);
    a.r.build_snapshot_now().unwrap();
    settle(&mut [&mut a]);
    assert_eq!(a.r.stats.snapshots_built, 1);
    a.create(12, "tail.md", "after the snapshot");
    settle(&mut [&mut a]);
    enrol_b(&svc, &mut cp);
    let mut b = open(&svc, 2, B_KEYS);
    settle(&mut [&mut b]);
    assert_eq!(waiting_at(&b), Some(entry));
    assert_eq!(b.r.stats.snapshots_installed, 0);
    assert!(
        b.r.install_refused.is_none(),
        "nothing was tried without a key"
    );
    member_grant(&mut a, B, B_KEYS.1);
    probe(&mut b);
    assert_eq!(b.r.stats.snapshots_installed, 1);
    assert_eq!(b.r.head(), a.r.head());
    assert_eq!(b.doc(1).as_deref(), Some("written before B joined"));
    assert_eq!(b.doc(11).as_deref(), Some("before the snapshot"));
    assert_eq!(b.doc(12).as_deref(), Some("after the snapshot"));
    assert!(b.r.stalled.is_none());
    assert_eq!(b.r.stats.voided, 0);
    assert_eq!(b.r.sync_status().incidents, vec![]);
}
