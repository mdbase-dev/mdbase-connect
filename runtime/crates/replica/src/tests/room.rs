//! Rooms (`replica-client-api.md` §15) between two engines over the fake log
//! service's ephemeral streams, and between two sessions of one engine.

use mdbn_wire::client::{
    HelloParams, Receipt, ReceiptState, RoomHead, RoomMember, RoomMsg, SubmitParams,
};
use mdbn_wire::common::{B16, B64, Bytes, DataMap, Text, Value, Version};
use mdbn_wire::hash::sha256;
use mdbn_wire::intent::{BodyEdit, Delete, Op, Rename, Update};
use mdbn_wire::schema::Wire;

use super::engine::{COL, Node, node, settle};
use crate::api::{ApiResult, ClientApi, ErrorCode, Push, SessionAuth, SessionId};
use crate::fake::FakeLogService;
use crate::log::LogPort;
use crate::mem::MemStore;
use crate::store::RecordRow;

const NOTE: B16 = B16([1; 16]);
const DOC: &str = "---\ntitle: Plan\n---\nHello\n";
const A: [u8; 16] = [101; 16];
const B: [u8; 16] = [102; 16];

fn planner(n: &mut Node) {
    n.r.planner = Box::new(crate::plan::CorePlanner);
}

/// Two synced nodes that both hold [`NOTE`], with their stream links up.
fn pair() -> (FakeLogService, Node, Node) {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1, MemStore::new());
    let mut b = node(&svc, 2, MemStore::new());
    planner(&mut a);
    planner(&mut b);
    settle(&mut [&mut a, &mut b]);
    a.create(1, "note.md", DOC);
    settle(&mut [&mut a, &mut b]);
    a.r.set_stream_link(true);
    b.r.set_stream_link(true);
    a.r.take_pushes();
    b.r.take_pushes();
    (svc, a, b)
}

/// Run both to quiescence, past one frame interval.
fn step(a: &mut Node, b: &mut Node) {
    settle(&mut [a, b]);
    a.clock.set(a.clock.get() + 100);
    b.clock.set(b.clock.get() + 100);
    settle(&mut [a, b]);
}

/// Both in [`NOTE`]'s room and told of each other, with nothing left to read.
fn both_joined() -> (FakeLogService, Node, Node) {
    let (svc, mut a, mut b) = pair();
    a.r.room_join(a.s, NOTE).unwrap();
    b.r.room_join(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    a.r.take_pushes();
    b.r.take_pushes();
    (svc, a, b)
}

fn is_room(push: &Push) -> bool {
    matches!(
        push,
        Push::RoomFrame { .. }
            | Push::RoomMembers { .. }
            | Push::RoomEntry { .. }
            | Push::RoomEnd { .. }
    )
}

/// Every room push since the last look, with the session it went to.
fn rooms(n: &mut Node) -> Vec<(SessionId, Push)> {
    n.r.take_pushes()
        .into_iter()
        .filter(|(_, push)| is_room(push))
        .collect()
}

/// The room pushes to the node's own session.
fn mine(n: &mut Node) -> Vec<Push> {
    let session = n.s;
    rooms(n)
        .into_iter()
        .filter(|(to, _)| *to == session)
        .map(|(_, push)| push)
        .collect()
}

fn entries(pushes: &[Push]) -> Vec<Push> {
    pushes
        .iter()
        .filter(|p| matches!(p, Push::RoomEntry { .. }))
        .cloned()
        .collect()
}

fn frames(pushes: &[Push]) -> Vec<Push> {
    pushes
        .iter()
        .filter(|p| matches!(p, Push::RoomFrame { .. }))
        .cloned()
        .collect()
}

fn row(n: &Node, id: B16) -> RecordRow {
    crate::Store::record(n.r.store(), &id)
        .unwrap()
        .expect("record")
}

fn member(device: [u8; 16], writer: bool) -> RoomMember {
    RoomMember {
        id: Bytes(device.to_vec()),
        writer,
    }
}

fn second_session(n: &mut Node) -> SessionId {
    n.r.hello(
        SessionAuth::Host,
        HelloParams {
            versions: vec![Version { major: 1, minor: 0 }],
            client_name: "plugin".into(),
            client_version: "0".into(),
            features: Some(vec!["room-v1".into()]),
            timezone: None,
        },
    )
    .map(|(session, hello)| {
        assert_eq!(hello.features, vec!["room-v1".to_string()]);
        session
    })
    .expect("hello")
}

fn update() -> Update {
    Update {
        id: NOTE,
        patch: None,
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
    }
}

fn params(ops: Vec<Op>, room: Option<Vec<u8>>) -> SubmitParams {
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
        room: room.map(Bytes),
    }
}

fn submit(n: &mut Node, ops: Vec<Op>) -> Receipt {
    let session = n.s;
    n.r.submit(session, params(ops, None))
        .expect("submit")
        .remove(0)
}

/// A room checkpoint that inserts `text` at the start of the body the node
/// has confirmed.
fn checkpoint_ops(n: &Node, text: &str) -> Vec<Op> {
    let stored = row(n, NOTE);
    let body = mdbn_core::doc::Document::parse_at(&stored.path, &stored.doc)
        .body()
        .to_string();
    vec![Op::Update(Update {
        body_edits: Some(vec![BodyEdit {
            start: 0,
            end: 0,
            insert: text.into(),
        }]),
        body_base: Some(sha256(body.as_bytes())),
        if_revision: Some(stored.revision),
        ..update()
    })]
}

fn checkpoint(n: &mut Node, text: &str, data: &[u8]) -> ApiResult<Vec<Receipt>> {
    let ops = checkpoint_ops(n, text);
    let session = n.s;
    n.r.submit(session, params(ops, Some(data.to_vec())))
}

fn entry(n: &Node, body: Option<&str>, data: Option<&[u8]>) -> Push {
    let stored = row(n, NOTE);
    Push::RoomEntry {
        record: NOTE,
        seq: stored.modified_seq,
        revision: stored.revision,
        body: body.map(str::to_string),
        data: data.map(<[u8]>::to_vec),
        reset: false,
    }
}

fn reason(e: &crate::api::ApiError) -> Option<&str> {
    e.problem().reason.as_deref()
}

#[test]
fn joining_answers_with_the_confirmed_record_and_who_is_there() {
    let (svc, mut a, mut b) = pair();
    let stored = row(&a, NOTE);
    assert!(stored.modified_seq > 0);

    let joined = a.r.room_join(a.s, NOTE).unwrap();
    assert_eq!(joined.member.0.len(), 32, "device, then a pseudonym");
    assert_eq!(joined.member.0[..16], A);
    assert!(joined.writer);
    assert_eq!(
        joined.head,
        RoomHead {
            seq: stored.modified_seq,
            revision: stored.revision,
            body: "Hello\n".into(),
        }
    );
    assert_eq!(joined.members, vec![]);
    assert!(!joined.link, "the stream is asked for, not joined yet");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        mine(&mut a),
        vec![Push::RoomMembers {
            record: NOTE,
            members: vec![],
            link: true,
            writer: true,
        }]
    );

    let other = b.r.room_join(b.s, NOTE).unwrap();
    assert_eq!(other.head, joined.head, "both build from the same record");
    assert_ne!(other.member, joined.member);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        mine(&mut b),
        vec![Push::RoomMembers {
            record: NOTE,
            members: vec![member(A, true)],
            link: true,
            writer: true,
        }],
        "a device on the stream is one member, named by its device ID"
    );
    assert_eq!(
        mine(&mut a),
        vec![Push::RoomMembers {
            record: NOTE,
            members: vec![member(B, true)],
            link: true,
            writer: true,
        }]
    );
    assert_eq!(svc.stream_count(&COL), 1);

    // Joining again answers again and changes nothing.
    let again = a.r.room_join(a.s, NOTE).unwrap();
    assert_eq!(again.member, joined.member);
    assert_eq!(again.members, vec![member(B, true)]);
    assert!(again.link);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(rooms(&mut a), vec![]);
    assert_eq!(rooms(&mut b), vec![]);
}

#[test]
fn a_frame_reaches_every_other_session_and_never_its_sender() {
    let (svc, mut a, mut b) = pair();
    let plugin = second_session(&mut a);
    let editor = a.r.room_join(a.s, NOTE).unwrap();
    let joined = a.r.room_join(plugin, NOTE).unwrap();
    assert_eq!(
        joined.members,
        vec![RoomMember {
            id: editor.member.clone(),
            writer: true,
        }],
        "a session on the same replica is a member by its own ID"
    );
    b.r.room_join(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    rooms(&mut a);
    rooms(&mut b);

    a.r.room_send(a.s, NOTE, b"typing".to_vec()).unwrap();
    assert_eq!(
        rooms(&mut a),
        vec![(
            plugin,
            Push::RoomFrame {
                record: NOTE,
                from: editor.member.0.clone(),
                writer: true,
                frame: b"typing".to_vec(),
            }
        )],
        "at once, without the log service"
    );
    step(&mut a, &mut b);
    assert_eq!(
        mine(&mut b),
        vec![Push::RoomFrame {
            record: NOTE,
            from: A.to_vec(),
            writer: true,
            frame: b"typing".to_vec(),
        }],
        "another device's sessions are not told apart"
    );
    assert_eq!(rooms(&mut a), vec![], "nothing comes back");
    assert_eq!(svc.stream_sends(&COL), 1);

    // And the other way, to both of A's sessions.
    b.r.room_send(b.s, NOTE, vec![7; 3]).unwrap();
    step(&mut a, &mut b);
    let got = rooms(&mut a);
    assert_eq!(got.len(), 2);
    for session in [a.s, plugin] {
        assert!(got.contains(&(
            session,
            Push::RoomFrame {
                record: NOTE,
                from: B.to_vec(),
                writer: true,
                frame: vec![7; 3],
            }
        )));
    }
}

#[test]
fn a_frame_is_not_sent_to_a_stream_nobody_else_is_on() {
    let (svc, mut a, mut b) = pair();
    a.r.room_join(a.s, NOTE).unwrap();
    settle(&mut [&mut a]);
    for _ in 0..100 {
        a.r.room_send(a.s, NOTE, vec![1; 1000]).unwrap();
    }
    step(&mut a, &mut b);
    assert_eq!(svc.stream_sends(&COL), 0);
    assert_eq!(a.r.room_next_wakeup(), None, "and nothing waits");
}

#[test]
fn only_a_frame_signed_by_its_sending_device_is_delivered() {
    use crate::log::{LogClient, LogRequest};
    use mdbn_wire::envelope::{Item, ItemKind};

    let (svc, _a, mut b) = pair();
    b.r.room_join(b.s, NOTE).unwrap();
    settle(&mut [&mut b]);
    let stream = b.r.room_stream_for_test(NOTE).expect("joined");
    let other = B16([103; 16]);
    let mut c = svc.client(other);
    c.call(LogRequest::StreamJoin {
        collection: COL,
        stream,
    })
    .unwrap();
    b.pump();
    rooms(&mut b);

    let message = |frame: &[u8], signer: B16, sig: Option<B64>| {
        Item {
            kind: ItemKind::Ephemeral,
            collection: COL,
            seq: None,
            prev: None,
            epoch: Some(1),
            signer: Some(signer),
            salt: Some(B16([9; 16])),
            idem: None,
            refs: None,
            stream: Some(stream),
            body: Bytes(
                RoomMsg {
                    writer: true,
                    frame: Bytes(frame.to_vec()),
                }
                .to_bytes()
                .unwrap(),
            ),
            sig,
        }
        .to_bytes()
        .unwrap()
    };
    // The test verifier accepts exactly the all-zero signature.
    let good = Some(B64([0; 64]));
    for (what, message, delivered) in [
        ("unsigned", message(b"1", other, None), false),
        (
            "badly signed",
            message(b"2", other, Some(B64([1; 64]))),
            false,
        ),
        ("signed", message(b"4", other, good), true),
    ] {
        c.call(LogRequest::StreamSend {
            collection: COL,
            stream,
            message,
        })
        .unwrap();
        b.pump();
        assert_eq!(!frames(&mine(&mut b)).is_empty(), delivered, "{what}");
    }

    // A service that passed on a message its sender did not sign is not
    // believed: the envelope's signer is the device the service names.
    b.r.on_log_push(crate::log::LogPush::StreamMsg {
        collection: COL,
        stream,
        from: other,
        message: message(b"3", B16(A), good),
    });
    assert_eq!(rooms(&mut b), vec![]);

    // A body that is not a room message of this version is dropped too.
    let mut junk = Item::from_bytes(&message(b"5", other, good)).unwrap();
    junk.body = Bytes(vec![0xff; 40]);
    c.call(LogRequest::StreamSend {
        collection: COL,
        stream,
        message: junk.to_bytes().unwrap(),
    })
    .unwrap();
    b.pump();
    assert_eq!(rooms(&mut b), vec![]);
}

/// The production sealer: the room's messages are sealed under the epoch key
/// and signed by the device, so that a receiver can tell which device sent
/// one (`sealed-envelope.md` §9).
#[test]
fn the_real_sealer_sends_a_sealed_and_signed_envelope() {
    use crate::crypto::keys::StreamPurpose;
    use crate::log::{LogClient, LogPush, LogRequest};
    use crate::seal::KeyringSealer;
    use mdbn_wire::envelope::{Item, ItemKind};

    let svc = FakeLogService::new();
    let dev = B16(A);
    let (sign, kem) = ([0x31u8; 32], [0x32u8; 32]);
    crate::testkit::TestControlPlane::signed(COL).genesis_with_keys(
        &svc,
        mdbn_wire::policy::CState::E2e,
        dev,
        &sign,
        &kem,
    );
    let mut a = super::engine::node_with(
        &svc,
        1,
        MemStore::new(),
        vec![],
        Some(Box::new(KeyringSealer::new(COL, dev, &sign, &kem))),
    );
    planner(&mut a);
    settle(&mut [&mut a]);
    assert_eq!(a.r.policy.epoch, 1, "keyed");
    a.create(1, "note.md", DOC);
    settle(&mut [&mut a]);
    a.r.set_stream_link(true);

    let stream = a.r.sealer.stream_id(StreamPurpose::Room, &NOTE).unwrap();
    a.r.room_join(a.s, NOTE).unwrap();
    settle(&mut [&mut a]);
    assert_eq!(a.r.room_stream_for_test(NOTE), Some(stream));
    let mut c = svc.client(B16([103; 16]));
    c.call(LogRequest::StreamJoin {
        collection: COL,
        stream,
    })
    .unwrap();
    settle(&mut [&mut a]);
    a.r.room_send(a.s, NOTE, b"a very secret keystroke".to_vec())
        .unwrap();
    settle(&mut [&mut a]);

    let message = c
        .poll_pushes()
        .into_iter()
        .find_map(|p| match p {
            LogPush::StreamMsg { message, from, .. } if from == dev => Some(message),
            _ => None,
        })
        .expect("the frame reached the stream");
    assert!(
        !message.windows(11).any(|w| w == b"very secret"),
        "plaintext reached the log service"
    );
    let item = Item::from_bytes(&message).unwrap();
    item.check_shape().unwrap();
    assert_eq!(item.kind, ItemKind::Ephemeral);
    assert_eq!(
        (item.stream, item.signer, item.epoch),
        (Some(stream), Some(dev), Some(1))
    );
    assert!(item.sig.is_some(), "a room message is signed");

    let env = crate::policy::Env {
        verifier: a.r.sealer.verifier(),
        trusted_roots: &a.r.cfg.trusted_roots,
        policy_pins: a.r.cfg.policy_pins.as_ref(),
    };
    assert_eq!(
        a.r.policy.check_device_signature(&item, &env).ok(),
        Some(dev)
    );
    let mut altered = item.clone();
    altered.salt = Some(B16([0; 16]));
    assert!(
        a.r.policy.check_device_signature(&altered, &env).is_err(),
        "the signature covers the envelope"
    );

    let plain = a.r.sealer.open(&item, &message).unwrap();
    let msg = RoomMsg::from_bytes(&plain).unwrap();
    assert!(msg.writer);
    assert_eq!(msg.frame.0, b"a very secret keystroke");
}

#[test]
fn every_confirmed_entry_of_the_record_is_told_once_in_log_order() {
    let (_svc, mut a, mut b) = both_joined();
    let before = row(&a, NOTE);

    // B replaces the body, outside the room.
    let old = sha256(b"Hello\n");
    submit(
        &mut b,
        vec![Op::Update(Update {
            body: Some(Text::Inline("Hello there\n".into())),
            body_base: Some(old),
            ..update()
        })],
    );
    settle(&mut [&mut a, &mut b]);
    let first = entry(&a, Some("Hello there\n"), None);
    assert_eq!(entries(&mine(&mut a)), vec![first.clone()]);
    assert_eq!(
        entries(&mine(&mut b)),
        vec![first],
        "its writer is told too"
    );
    let after_body = row(&a, NOTE);
    assert!(after_body.modified_seq > before.modified_seq);
    assert_ne!(after_body.revision, before.revision);

    // Frontmatter only: the entry is told, without a body.
    submit(
        &mut a,
        vec![Op::Update(Update {
            patch: Some(DataMap(vec![("title".into(), Value::Text("Other".into()))])),
            ..update()
        })],
    );
    settle(&mut [&mut a, &mut b]);
    let second = entry(&a, None, None);
    assert_eq!(entries(&mine(&mut a)), vec![second.clone()]);
    assert_eq!(entries(&mine(&mut b)), vec![second]);
    let after_patch = row(&a, NOTE);
    assert!(after_patch.modified_seq > after_body.modified_seq);

    // A rename: the bytes and so the revision stay, the position moves.
    submit(
        &mut b,
        vec![Op::Rename(Rename {
            id: NOTE,
            from: "note.md".into(),
            to: "moved.md".into(),
            update_refs: false,
            if_revision: None,
        })],
    );
    settle(&mut [&mut a, &mut b]);
    let after_move = row(&a, NOTE);
    assert_eq!(after_move.path, "moved.md");
    assert_eq!(after_move.revision, after_patch.revision);
    assert!(after_move.modified_seq > after_patch.modified_seq);
    let third = entry(&a, None, None);
    assert_eq!(entries(&mine(&mut a)), vec![third.clone()]);
    assert_eq!(entries(&mine(&mut b)), vec![third]);

    // Another record's entry is not this room's.
    a.create(2, "other.md", "x\n");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(rooms(&mut a), vec![]);
    assert_eq!(rooms(&mut b), vec![]);

    // A joiner now starts from where the room was last told.
    let plugin = second_session(&mut a);
    let joined = a.r.room_join(plugin, NOTE).unwrap();
    assert_eq!(
        (joined.head.seq, joined.head.revision),
        (after_move.modified_seq, after_move.revision)
    );
    assert_eq!(joined.head.body, "Hello there\n");
}

#[test]
fn a_checkpoint_reaches_every_session_with_its_data() {
    let (_svc, mut a, mut b) = both_joined();
    let data = [0xa3, 0x00, 0x01, 0x01, 0x18, 0x29, 0x02, 0x42, 0x00, 0x00];

    let receipt = checkpoint(&mut a, "Oh. ", &data).unwrap().remove(0);
    assert_eq!(
        receipt.state,
        ReceiptState::Pending,
        "{:?}",
        receipt.problem
    );
    assert_eq!(rooms(&mut a), vec![], "nothing is told before the log says");
    settle(&mut [&mut a, &mut b]);

    let told = entry(&a, Some("Oh. Hello\n"), Some(&data));
    assert_eq!(entries(&mine(&mut a)), vec![told.clone()]);
    assert_eq!(
        entries(&mine(&mut b)),
        vec![told],
        "the data travels in the entry"
    );
    assert_eq!(
        crate::Store::receipt(a.r.store(), &receipt.mutation)
            .unwrap()
            .map(|r| r.seq),
        Some(row(&a, NOTE).modified_seq),
        "the checkpoint's receipt and its entry name one position"
    );

    // An ordinary update of the record carries no data.
    submit(
        &mut b,
        vec![Op::Update(Update {
            body: Some(Text::Inline("Rewritten\n".into())),
            ..update()
        })],
    );
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        entries(&mine(&mut a)),
        vec![entry(&a, Some("Rewritten\n"), None)]
    );
}

#[test]
fn of_two_checkpoints_from_one_revision_the_log_takes_the_first() {
    let (_svc, mut a, mut b) = both_joined();
    let first = checkpoint(&mut a, "A. ", b"from a").unwrap().remove(0);
    let second = checkpoint(&mut b, "B. ", b"from b").unwrap().remove(0);
    settle(&mut [&mut a, &mut b]);

    let told = entry(&a, Some("A. Hello\n"), Some(b"from a"));
    let at_a = a.r.take_pushes();
    let at_b = b.r.take_pushes();
    let room = |pushes: &[(SessionId, Push)]| -> Vec<Push> {
        pushes
            .iter()
            .filter(|(_, p)| matches!(p, Push::RoomEntry { .. }))
            .map(|(_, p)| p.clone())
            .collect()
    };
    assert_eq!(room(&at_a), vec![told.clone()]);
    assert_eq!(room(&at_b), vec![told], "the loser sees the winner's entry");
    assert_eq!(row(&b, NOTE).doc, row(&a, NOTE).doc);

    let last = |pushes: &[(SessionId, Push)], mutation: B16| {
        pushes
            .iter()
            .filter_map(|(_, p)| match p {
                Push::Receipt(r) if r.mutation == mutation => Some(r.clone()),
                _ => None,
            })
            .next_back()
            .expect("receipt")
    };
    assert_eq!(last(&at_a, first.mutation).state, ReceiptState::Confirmed);
    let lost = last(&at_b, second.mutation);
    assert_eq!(lost.state, ReceiptState::Rejected);
    let problem = lost.problem.expect("problem");
    assert_eq!(
        (problem.code.as_str(), problem.reason.as_deref()),
        ("conflict", Some("revision"))
    );
}

#[test]
fn a_checkpoint_is_one_body_edit_of_a_record_whose_room_the_session_is_in() {
    let (_svc, mut a, _b) = pair();
    let refused = |a: &mut Node, p: SubmitParams| {
        let session = a.s;
        let e = a.r.submit(session, p).unwrap_err();
        (e.code(), reason(&e).map(str::to_string))
    };
    let shape = (
        Some(ErrorCode::InvalidRequest),
        Some("room_checkpoint".to_string()),
    );
    let data = Some(vec![1, 2, 3]);

    let ops = checkpoint_ops(&a, "x");
    assert_eq!(
        refused(&mut a, params(ops.clone(), data.clone())),
        shape,
        "not in the room"
    );
    a.r.room_join(a.s, NOTE).unwrap();

    let Op::Update(edit) = ops[0].clone() else {
        unreachable!()
    };
    let replacement = Update {
        body_edits: None,
        body: Some(Text::Inline("all of it\n".into())),
        ..edit.clone()
    };
    let unconditional = Update {
        if_revision: None,
        ..edit.clone()
    };
    let other_record = Update {
        id: B16([2; 16]),
        ..edit.clone()
    };
    for (what, ops) in [
        ("a body replacement", vec![Op::Update(replacement)]),
        ("no if_revision", vec![Op::Update(unconditional)]),
        ("another record", vec![Op::Update(other_record)]),
        ("two operations", vec![ops[0].clone(), ops[0].clone()]),
        ("not an update", vec![Op::UpdateLive(edit.clone())]),
    ] {
        assert_eq!(refused(&mut a, params(ops, data.clone())), shape, "{what}");
    }
    let partial = SubmitParams {
        allow_partial: Some(true),
        ..params(ops.clone(), data.clone())
    };
    assert_eq!(refused(&mut a, partial), shape, "allow_partial");
    let external = SubmitParams {
        source: Some(mdbn_wire::intent::Source::External),
        ..params(ops.clone(), data.clone())
    };
    assert_eq!(refused(&mut a, external), shape, "an observed file change");

    assert_eq!(
        refused(&mut a, params(ops.clone(), Some(vec![0; (1 << 20) + 1]))).0,
        Some(ErrorCode::TooLarge)
    );
    assert_eq!(rooms(&mut a), vec![]);
    assert_eq!(row(&a, NOTE).doc, DOC, "none of them wrote anything");

    // The same request, well formed.
    let session = a.s;
    a.r.submit(session, params(ops, data)).unwrap();
}

#[test]
fn a_read_only_member_is_in_the_room_and_is_not_a_writer() {
    let (svc, mut a, mut b) = both_joined();
    // Every test device belongs to one account: both become read-only.
    super::snapshot_trust::set_role(&svc, mdbn_wire::policy::Role::Viewer);
    step(&mut a, &mut b);
    assert_eq!(
        mine(&mut a),
        vec![Push::RoomMembers {
            record: NOTE,
            members: vec![member(B, false)],
            link: true,
            writer: false,
        }],
        "told when policy changes what it and the others may do"
    );
    rooms(&mut b);

    a.r.room_send(a.s, NOTE, b"cursor".to_vec()).unwrap();
    step(&mut a, &mut b);
    assert_eq!(
        mine(&mut b),
        vec![Push::RoomFrame {
            record: NOTE,
            from: A.to_vec(),
            writer: false,
            frame: b"cursor".to_vec(),
        }]
    );
    let plugin = second_session(&mut a);
    let joined = a.r.room_join(plugin, NOTE).unwrap();
    assert!(!joined.writer);
    assert_eq!(joined.members.iter().filter(|m| m.writer).count(), 0);

    let e = checkpoint(&mut a, "x", b"data").unwrap_err();
    assert_eq!(e.code(), Some(ErrorCode::Forbidden));
}

#[test]
fn deleting_the_record_ends_its_room() {
    let (svc, mut a, mut b) = both_joined();
    submit(
        &mut b,
        vec![Op::Delete(Delete {
            id: NOTE,
            base_revision: None,
            if_revision: None,
        })],
    );
    step(&mut a, &mut b);
    let ended = Push::RoomEnd {
        record: NOTE,
        reason: "removed",
    };
    assert_eq!(mine(&mut a), vec![ended.clone()]);
    assert_eq!(mine(&mut b), vec![ended]);
    assert_eq!(svc.stream_count(&COL), 0, "and its stream is left");

    let e = a.r.room_send(a.s, NOTE, vec![1]).unwrap_err();
    assert_eq!(e.code(), Some(ErrorCode::InvalidRequest));
    let e = a.r.room_join(a.s, NOTE).unwrap_err();
    assert_eq!(e.code(), Some(ErrorCode::NotFound));
    a.r.room_leave(a.s, NOTE).unwrap();
}

#[test]
fn a_record_whose_create_is_not_confirmed_has_no_room() {
    let (_svc, mut a, _b) = pair();
    a.log.faults.offline = true;
    a.create(2, "draft.md", "not sent yet\n");
    settle(&mut [&mut a]);
    let e = a.r.room_join(a.s, B16([2; 16])).unwrap_err();
    assert_eq!(e.code(), Some(ErrorCode::NotFound));

    a.log.faults.offline = false;
    a.r.on_log_push(crate::log::LogPush::Reconnected);
    settle(&mut [&mut a]);
    let joined = a.r.room_join(a.s, B16([2; 16])).unwrap();
    assert_eq!(joined.head.body, "not sent yet\n");
}

#[test]
fn leaving_and_closing_tell_the_others_and_release_the_stream() {
    let (svc, mut a, mut b) = both_joined();
    let plugin = second_session(&mut a);
    a.r.room_join(plugin, NOTE).unwrap();
    step(&mut a, &mut b);
    rooms(&mut a);
    assert_eq!(rooms(&mut b), vec![], "A's device was already there");

    a.r.close(plugin);
    assert_eq!(
        mine(&mut a),
        vec![Push::RoomMembers {
            record: NOTE,
            members: vec![member(B, true)],
            link: true,
            writer: true,
        }],
        "a closed session has left"
    );
    step(&mut a, &mut b);
    assert_eq!(rooms(&mut b), vec![], "A's device is still there");

    a.r.room_leave(a.s, NOTE).unwrap();
    step(&mut a, &mut b);
    assert_eq!(
        mine(&mut b),
        vec![Push::RoomMembers {
            record: NOTE,
            members: vec![],
            link: true,
            writer: true,
        }]
    );
    assert_eq!(rooms(&mut a), vec![], "one who left is told nothing more");
    a.r.room_leave(a.s, NOTE).unwrap();

    b.r.room_leave(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    assert_eq!(svc.stream_count(&COL), 0, "nobody holds the stream open");
}

#[test]
fn losing_the_stream_link_empties_the_room_until_it_is_back() {
    let (_svc, mut a, mut b) = both_joined();
    a.r.set_stream_link(false);
    assert_eq!(
        mine(&mut a),
        vec![Push::RoomMembers {
            record: NOTE,
            members: vec![],
            link: false,
            writer: true,
        }]
    );
    // The log still reaches it: entries are told as before.
    submit(
        &mut b,
        vec![Op::Update(Update {
            body: Some(Text::Inline("While away\n".into())),
            ..update()
        })],
    );
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        entries(&mine(&mut a)),
        vec![entry(&a, Some("While away\n"), None)]
    );

    a.r.set_stream_link(true);
    step(&mut a, &mut b);
    assert_eq!(
        mine(&mut a).last(),
        Some(&Push::RoomMembers {
            record: NOTE,
            members: vec![member(B, true)],
            link: true,
            writer: true,
        })
    );
}

#[test]
fn a_rekey_moves_the_room_to_the_new_stream() {
    let (svc, mut a, mut b) = both_joined();
    let old = a.r.room_stream_for_test(NOTE).expect("joined");

    // A revocation forces a rekey before the next content.
    crate::testkit::TestControlPlane::new(COL).revoke(&svc, B16([109; 16]));
    a.create(2, "after.md", "x\n");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.r.policy.epoch, 2);
    step(&mut a, &mut b);

    let new = a.r.room_stream_for_test(NOTE).expect("joined again");
    assert_ne!(new, old);
    assert_eq!(b.r.room_stream_for_test(NOTE), Some(new));
    assert_eq!(svc.stream_count(&COL), 1, "the old epoch's stream is left");
    let last = mine(&mut a).pop().expect("told");
    assert_eq!(
        last,
        Push::RoomMembers {
            record: NOTE,
            members: vec![member(B, true)],
            link: true,
            writer: true,
        }
    );
    rooms(&mut b);

    a.r.room_send(a.s, NOTE, b"after".to_vec()).unwrap();
    step(&mut a, &mut b);
    assert_eq!(frames(&mine(&mut b)).len(), 1);
}

#[test]
fn frames_to_the_stream_are_paced_and_bounded() {
    let (svc, mut a, mut b) = both_joined();
    let too_large = a.r.room_send(a.s, NOTE, vec![0; 12 * 1024 + 1]);
    assert_eq!(too_large.unwrap_err().code(), Some(ErrorCode::TooLarge));

    // One goes out at once and 64 wait; the next is refused whole.
    for i in 0..65u8 {
        a.r.room_send(a.s, NOTE, vec![i]).unwrap();
    }
    let e = a.r.room_send(a.s, NOTE, vec![65]).unwrap_err();
    assert_eq!(e.code(), Some(ErrorCode::RateLimited));
    assert_eq!(reason(&e), Some("room_frames"));

    settle(&mut [&mut a, &mut b]);
    assert_eq!(svc.stream_sends(&COL), 1, "one frame per interval");
    for sent in 2..=5 {
        a.clock.set(a.clock.get() + 40);
        settle(&mut [&mut a, &mut b]);
        assert_eq!(svc.stream_sends(&COL), sent);
    }
    assert!(a.r.room_next_wakeup().is_some(), "the host is asked back");
    for _ in 0..70 {
        a.clock.set(a.clock.get() + 40);
        settle(&mut [&mut a, &mut b]);
    }
    assert_eq!(svc.stream_sends(&COL), 65);
    assert_eq!(a.r.room_next_wakeup(), None);
    let got: Vec<Vec<u8>> = mine(&mut b)
        .into_iter()
        .filter_map(|p| match p {
            Push::RoomFrame { frame, .. } => Some(frame),
            _ => None,
        })
        .collect();
    assert_eq!(got, (0..65u8).map(|i| vec![i]).collect::<Vec<_>>());

    // A large frame holds the stream for longer than a small one.
    a.r.room_send(a.s, NOTE, vec![0; 12 * 1024]).unwrap();
    a.r.room_send(a.s, NOTE, vec![1]).unwrap();
    settle(&mut [&mut a, &mut b]);
    a.clock.set(a.clock.get() + 40);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(svc.stream_sends(&COL), 66, "under the service's byte rate");
    a.clock.set(a.clock.get() + 10);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(svc.stream_sends(&COL), 67);
}

#[test]
fn rooms_and_their_sessions_are_bounded() {
    let (_svc, mut a, _b) = pair();
    for i in 2..=17u8 {
        a.create(i, &format!("n{i}.md"), "x\n");
    }
    settle(&mut [&mut a]);
    for i in 1..=16u8 {
        a.r.room_join(a.s, B16([i; 16])).unwrap();
    }
    let e = a.r.room_join(a.s, B16([17; 16])).unwrap_err();
    assert_eq!(e.code(), Some(ErrorCode::RateLimited));
    assert_eq!(reason(&e), Some("room_records"), "a 17th record");
    a.r.room_join(a.s, NOTE).unwrap();
    // Leaving one makes room.
    a.r.room_leave(a.s, B16([16; 16])).unwrap();
    a.r.room_join(a.s, B16([17; 16])).unwrap();

    for _ in 0..15 {
        let session = second_session(&mut a);
        a.r.room_join(session, NOTE).unwrap();
    }
    let session = second_session(&mut a);
    let e = a.r.room_join(session, NOTE).unwrap_err();
    assert_eq!(e.code(), Some(ErrorCode::RateLimited));
    assert_eq!(reason(&e), Some("room_sessions"), "a 17th session");

    let e = a.r.room_join(a.s, B16([200; 16])).unwrap_err();
    assert_eq!(e.code(), Some(ErrorCode::NotFound));
    let e = a.r.room_send(session, NOTE, vec![1]).unwrap_err();
    assert_eq!(
        e.code(),
        Some(ErrorCode::InvalidRequest),
        "send before join"
    );
}

#[test]
fn a_local_only_collection_has_rooms_without_a_stream() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1, MemStore::new());
    planner(&mut a);
    settle(&mut [&mut a]);
    a.r.cfg.mode = mdbn_wire::client::SyncMode::LocalOnly;
    a.r.set_stream_link(true);
    a.create(1, "note.md", DOC);
    settle(&mut [&mut a]);
    a.r.take_pushes();

    let plugin = second_session(&mut a);
    let editor = a.r.room_join(a.s, NOTE).unwrap();
    assert_eq!(editor.head.body, "Hello\n");
    a.r.room_join(plugin, NOTE).unwrap();
    settle(&mut [&mut a]);
    rooms(&mut a);

    a.r.room_send(plugin, NOTE, b"local".to_vec()).unwrap();
    assert_eq!(frames(&mine(&mut a)).len(), 1);

    let receipt = checkpoint(&mut a, "Oh. ", b"data").unwrap().remove(0);
    assert_ne!(
        receipt.state,
        ReceiptState::Rejected,
        "{:?}",
        receipt.problem
    );
    settle(&mut [&mut a]);
    let told = entry(&a, Some("Oh. Hello\n"), Some(b"data"));
    let got = rooms(&mut a);
    for session in [a.s, plugin] {
        assert!(got.contains(&(session, told.clone())), "{got:?}");
    }
    assert_eq!(svc.stream_count(&COL), 0);
    assert_eq!(svc.stream_joins(), 0);
}

/// A replica that installs a snapshot skips the entries between: a room whose
/// record moved is given the record again.
#[test]
fn a_snapshot_install_resets_a_room_whose_record_moved() {
    use crate::log::LogClient;
    let (svc, mut a, mut b) = both_joined();
    let plugin = second_session(&mut b);
    b.r.room_join(plugin, NOTE).unwrap();
    b.r.room_join(b.s, B16([1; 16])).unwrap();
    rooms(&mut b);

    // B is away while the record changes twice and the log is compacted.
    for body in ["One\n", "Two\n"] {
        submit(
            &mut a,
            vec![Op::Update(Update {
                body: Some(Text::Inline(body.into())),
                ..update()
            })],
        );
        settle(&mut [&mut a]);
    }
    a.r.build_snapshot_now().unwrap();
    settle(&mut [&mut a]);
    svc.compact(&COL, a.r.head().seq);
    let _ = b.log.poll_pushes();
    b.r.on_log_push(crate::log::LogPush::Reconnected);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.r.stats.snapshots_installed, 1);

    let stored = row(&b, NOTE);
    assert_eq!(stored.revision, row(&a, NOTE).revision);
    let reset = Push::RoomEntry {
        record: NOTE,
        seq: stored.modified_seq,
        revision: stored.revision,
        body: Some("Two\n".into()),
        data: None,
        reset: true,
    };
    let got = rooms(&mut b);
    let told: Vec<_> = got
        .iter()
        .filter(|(_, p)| matches!(p, Push::RoomEntry { .. }))
        .cloned()
        .collect();
    assert_eq!(told.len(), 2, "{told:?}");
    for session in [b.s, plugin] {
        assert!(told.contains(&(session, reset.clone())), "{told:?}");
    }

    // A second install that does not move the record tells the room nothing.
    a.create(2, "other.md", "x\n");
    settle(&mut [&mut a]);
    a.r.build_snapshot_now().unwrap();
    settle(&mut [&mut a]);
    svc.compact(&COL, a.r.head().seq);
    let _ = b.log.poll_pushes();
    b.r.on_log_push(crate::log::LogPush::Reconnected);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.r.stats.snapshots_installed, 2);
    assert_eq!(entries(&mine(&mut b)), vec![]);
}

/// The service lost entries this replica had applied: once it has gone back
/// and replayed what is left, a room whose record moved is given the record
/// again.
#[test]
fn a_lost_log_tail_resets_a_room_whose_record_went_back() {
    use crate::log::LogClient;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1, MemStore::new());
    let mut b = node(&svc, 2, MemStore::new());
    let mut c = node(&svc, 3, MemStore::new());
    for n in [&mut a, &mut b, &mut c] {
        planner(n);
    }
    settle(&mut [&mut a, &mut b, &mut c]);
    a.create(1, "note.md", DOC);
    settle(&mut [&mut a, &mut b, &mut c]);
    let common = svc.head(&COL).0;
    let original = row(&a, NOTE);
    a.r.room_join(a.s, NOTE).unwrap();
    rooms(&mut a);

    // B writes; A applies it and tells the room; C never sees it; the service
    // loses it.
    submit(
        &mut b,
        vec![Op::Update(Update {
            body: Some(Text::Inline("Lost\n".into())),
            ..update()
        })],
    );
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        entries(&mine(&mut a)),
        vec![entry(&a, Some("Lost\n"), None)]
    );
    let _ = c.log.poll_pushes();
    svc.lose_tail(&COL, svc.head(&COL).0 - common);
    c.r.on_log_push(crate::log::LogPush::Reconnected);
    c.create(3, "c3.md", "from c\n");
    settle(&mut [&mut c]);
    a.r.set_orphan_grace(60_000);
    a.r.on_log_push(crate::log::LogPush::Reconnected);
    settle(&mut [&mut a, &mut c]);
    assert_eq!(
        a.r.repair_stats().rolled_back,
        1,
        "{:?}",
        a.r.repair_status()
    );

    assert_eq!(row(&a, NOTE).revision, original.revision);
    assert_eq!(
        entries(&mine(&mut a)),
        vec![Push::RoomEntry {
            record: NOTE,
            seq: original.modified_seq,
            revision: original.revision,
            body: Some("Hello\n".into()),
            data: None,
            reset: true,
        }],
        "told once, when the replay is over"
    );
}

#[test]
fn a_frame_refused_by_a_busy_service_is_dropped_and_the_room_goes_on() {
    use crate::log::LogErrorCode;
    let (svc, mut a, mut b) = both_joined();
    a.log.faults.fail_next = Some(LogErrorCode::RateLimited);
    a.r.room_send(a.s, NOTE, b"lost".to_vec()).unwrap();
    step(&mut a, &mut b);
    assert_eq!(frames(&mine(&mut b)), vec![], "that frame is gone");
    assert_eq!(svc.stream_sends(&COL), 0);

    a.clock.set(a.clock.get() + 10_000);
    a.r.room_send(a.s, NOTE, b"next".to_vec()).unwrap();
    step(&mut a, &mut b);
    assert_eq!(frames(&mine(&mut b)).len(), 1);
    assert_eq!(rooms(&mut a), vec![], "the room never left its stream");
}

/// What live queries do for each update, rooms do for everything they
/// deliver: a session that can no longer read gets nothing more.
#[test]
fn a_session_that_may_no_longer_read_is_out_of_the_room() {
    let (svc, mut a, mut b) = pair();
    let (grant, pk) = (B16([0x55; 16]), [0x57; 32]);
    crate::testkit::TestControlPlane::new(COL).approved_grant(
        &svc,
        grant,
        pk,
        &["collection.read"],
        None,
        B16(A),
    );
    settle(&mut [&mut a, &mut b]);
    let (app, _) =
        a.r.hello(
            SessionAuth::Grant {
                grant,
                client_pk: pk,
            },
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "app".into(),
                client_version: "0".into(),
                features: Some(vec!["room-v1".into()]),
                timezone: None,
            },
        )
        .expect("hello");
    let joined = a.r.room_join(app, NOTE).unwrap();
    assert!(!joined.writer, "its grant only reads");
    let editor = a.r.room_join(a.s, NOTE).unwrap();
    assert_eq!(
        editor.members,
        vec![RoomMember {
            id: joined.member.clone(),
            writer: false,
        }]
    );
    b.r.room_join(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    rooms(&mut a);
    let e =
        a.r.submit(app, params(checkpoint_ops(&a, "x"), Some(vec![1])));
    assert_eq!(e.unwrap_err().code(), Some(ErrorCode::Forbidden));

    // The device's key stops being trusted: apps are not served.
    a.r.key_untrusted = true;
    b.r.room_send(b.s, NOTE, b"typing".to_vec()).unwrap();
    step(&mut a, &mut b);
    let got = rooms(&mut a);
    assert_eq!(
        got.iter()
            .filter(|(to, _)| *to == app)
            .map(|(_, p)| p.clone())
            .collect::<Vec<_>>(),
        vec![Push::RoomEnd {
            record: NOTE,
            reason: "forbidden",
        }],
        "and not the frame"
    );
    assert_eq!(
        got.iter()
            .filter(|(to, _)| *to == a.s)
            .map(|(_, p)| p.clone())
            .collect::<Vec<_>>(),
        vec![
            Push::RoomMembers {
                record: NOTE,
                members: vec![member(B, true)],
                link: true,
                writer: true,
            },
            Push::RoomFrame {
                record: NOTE,
                from: B.to_vec(),
                writer: true,
                frame: b"typing".to_vec(),
            },
        ],
        "those who stay see it go"
    );
    let e = a.r.room_send(app, NOTE, vec![1]).unwrap_err();
    assert_eq!(e.code(), Some(ErrorCode::Unavailable));
}

/// A replica whose apply is recovering answers no session and empties its
/// push queue undelivered. Its rooms are not ended for that; when it serves
/// again each session is given the room and the record once.
#[test]
fn a_replica_that_stops_serving_gives_its_rooms_again_afterwards() {
    let (_svc, mut a, mut b) = both_joined();
    let update = |n: &mut Node, body: &str| {
        submit(
            n,
            vec![Op::Update(Update {
                body: Some(Text::Inline(body.into())),
                ..update()
            })],
        );
    };

    // An entry is applied and queued for the room, and then apply blocks on
    // the next position before the host has drained the queue.
    update(&mut b, "One\n");
    settle(&mut [&mut a, &mut b]);
    a.r.apply_blocked = Some(a.r.head().seq + 2);
    assert!(a.r.room_join(a.s, NOTE).is_err(), "not serving");
    assert_eq!(a.r.take_pushes(), vec![], "the queue is dropped");

    // A frame, and an entry applied below the blocked position, put nobody
    // out of the room and tell it nothing.
    b.r.room_send(b.s, NOTE, b"typing".to_vec()).unwrap();
    update(&mut b, "Mid\n");
    step(&mut a, &mut b);
    assert_eq!(row(&a, NOTE).doc, row(&b, NOTE).doc, "applied");
    assert!(a.r.room_join(a.s, NOTE).is_err(), "still not serving");
    assert_eq!(a.r.take_pushes(), vec![]);
    assert_eq!(a.r.room_next_wakeup(), None, "and no stream work is due");
    rooms(&mut b);

    // The blocked position arrives and applies.
    update(&mut b, "Two\n");
    settle(&mut [&mut a, &mut b]);
    assert!(a.r.room_join(a.s, NOTE).is_ok(), "serving again");
    let stored = row(&a, NOTE);
    assert_eq!(
        mine(&mut a),
        vec![
            Push::RoomMembers {
                record: NOTE,
                members: vec![member(B, true)],
                link: true,
                writer: true,
            },
            Push::RoomEntry {
                record: NOTE,
                seq: stored.modified_seq,
                revision: stored.revision,
                body: Some("Two\n".into()),
                data: None,
                reset: true,
            },
        ],
        "one reset for the entries it was not told"
    );

    // And the room goes on, entry by entry.
    update(&mut b, "Three\n");
    a.r.room_send(a.s, NOTE, b"back".to_vec()).unwrap();
    step(&mut a, &mut b);
    assert_eq!(
        entries(&mine(&mut a)),
        vec![entry(&a, Some("Three\n"), None)]
    );
    assert_eq!(frames(&mine(&mut b)).len(), 1);
}

/// A device that wakes far behind applies many entries before its host
/// drains the push queue. A room is not handed a body per entry without
/// bound: past 8 MiB it is given the record once.
#[test]
fn a_room_that_falls_far_behind_is_given_the_record_once() {
    let (_svc, mut a, mut b) = both_joined();
    // An entry holds its document twice over and may be 1 MiB.
    let body = |i: usize| format!("{i}\n{}\n", "x".repeat(300 * 1024));
    for i in 0..40 {
        let receipt = submit(
            &mut b,
            vec![Op::Update(Update {
                body: Some(Text::Inline(body(i))),
                ..update()
            })],
        );
        assert_eq!(
            receipt.state,
            ReceiptState::Pending,
            "{:?}",
            receipt.problem
        );
        settle(&mut [&mut b]);
    }
    rooms(&mut b);
    assert_eq!(row(&b, NOTE).doc.len(), DOC.len() - 6 + body(39).len());
    settle(&mut [&mut a, &mut b]);
    let stored = row(&a, NOTE);
    assert_eq!(stored.revision, row(&b, NOTE).revision, "A caught up");
    assert_eq!(
        entries(&mine(&mut a)),
        vec![Push::RoomEntry {
            record: NOTE,
            seq: stored.modified_seq,
            revision: stored.revision,
            body: Some(body(39)),
            data: None,
            reset: true,
        }]
    );

    // A few entries between two drains are still told one by one.
    for i in 40..43 {
        submit(
            &mut b,
            vec![Op::Update(Update {
                body: Some(Text::Inline(body(i))),
                ..update()
            })],
        );
        settle(&mut [&mut a, &mut b]);
    }
    let told = entries(&mine(&mut a));
    assert_eq!(told.len(), 3);
    assert!(
        told.iter()
            .all(|p| matches!(p, Push::RoomEntry { reset: false, .. }))
    );
    assert_eq!(told[2], entry(&a, Some(&body(42)), None));
}

/// The service says who is on a stream. It is believed up to its own limit
/// of 64, and its retry delay up to five minutes.
#[test]
fn what_the_service_says_about_a_stream_is_bounded() {
    use crate::log::{LogErrorCode, LogPush};
    use mdbn_wire::log_service::StreamEventKind;
    let (svc, mut a, _b) = pair();
    a.r.room_join(a.s, NOTE).unwrap();
    settle(&mut [&mut a]);
    let stream = a.r.room_stream_for_test(NOTE).expect("joined");
    rooms(&mut a);
    let event = |a: &mut Node, i: u16, event: StreamEventKind| {
        let mut device = [0xee; 16];
        device[..2].copy_from_slice(&i.to_be_bytes());
        a.r.on_log_push(LogPush::StreamEvent {
            collection: COL,
            stream,
            device: B16(device),
            event,
        });
    };
    for i in 0..200 {
        event(&mut a, i, StreamEventKind::Joined);
    }
    let listed = |a: &mut Node| {
        mine(a).into_iter().rev().find_map(|p| match p {
            Push::RoomMembers { members, .. } => Some(members.len()),
            _ => None,
        })
    };
    assert_eq!(listed(&mut a), Some(64));
    for i in 64..200 {
        event(&mut a, i, StreamEventKind::Left);
    }
    assert_eq!(listed(&mut a), None, "the ones not counted do not leave");
    for i in 0..64 {
        event(&mut a, i, StreamEventKind::Left);
    }
    assert_eq!(listed(&mut a), Some(0));

    a.r.room_leave(a.s, NOTE).unwrap();
    settle(&mut [&mut a]);
    svc.refuse_stream_joins(Some((LogErrorCode::RateLimited, Some(24 * 3_600_000))));
    a.r.room_join(a.s, NOTE).unwrap();
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.room_next_wakeup(),
        Some(a.clock.get() as i64 + 5 * 60_000),
        "asked again within five minutes whatever the service says"
    );
}

/// A writer whose entries carry room data other than what its checkpoint
/// named.
fn forge_room_data(plain: &[u8]) -> Vec<u8> {
    use mdbn_wire::attachment_runtime_v1::EntryPayload;
    let Ok(mut payload) = EntryPayload::from_bytes(plain) else {
        return plain.to_vec();
    };
    let Some(room) = payload.mutation.room.as_mut() else {
        return plain.to_vec();
    };
    room.data = Some(Bytes(b"not what the state names".to_vec()));
    payload.to_bytes().unwrap()
}

/// Room data reaches the sessions only as its checkpoint named it.
#[test]
fn checkpoint_data_that_its_state_does_not_name_is_not_carried() {
    use std::cell::Cell;
    use std::rc::Rc;
    let svc = FakeLogService::new();
    let sealer = super::fault_sealer::FaultSealer {
        inner: Box::new(crate::seal::PlainSealer::for_device(B16(A))),
        no_export: Rc::new(Cell::new(false)),
        fail_import: Rc::new(Cell::new(false)),
        rewrite: Some(forge_room_data),
    };
    let mut a = super::engine::node_with(
        &svc,
        1,
        MemStore::new(),
        super::engine::test_devices(),
        Some(Box::new(sealer)),
    );
    let mut b = node(&svc, 2, MemStore::new());
    planner(&mut a);
    planner(&mut b);
    settle(&mut [&mut a, &mut b]);
    a.create(1, "note.md", DOC);
    settle(&mut [&mut a, &mut b]);
    a.r.set_stream_link(true);
    b.r.set_stream_link(true);
    a.r.room_join(a.s, NOTE).unwrap();
    b.r.room_join(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    rooms(&mut b);

    let receipt = checkpoint(&mut a, "Oh. ", &[0xa0]).unwrap().remove(0);
    assert_eq!(
        receipt.state,
        ReceiptState::Pending,
        "{:?}",
        receipt.problem
    );
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        entries(&mine(&mut b)),
        vec![entry(&b, Some("Oh. Hello\n"), None)],
        "the body is the log's; the data is not passed on"
    );
}

/// One entry is not copied to every session of a room past the backlog
/// limit, even when nothing else waits: the room is given the record once.
#[test]
fn one_entry_too_large_to_copy_to_every_session_resets_the_room() {
    let (_svc, mut a, mut b) = both_joined();
    let mut sessions = vec![b.s];
    for _ in 0..9 {
        let s = second_session(&mut b);
        b.r.room_join(s, NOTE).unwrap();
        sessions.push(s);
    }
    step(&mut a, &mut b);
    rooms(&mut b);

    // 900 KiB of data to ten sessions is more than the 8 MiB a room's
    // sessions may have waiting.
    let data = vec![0x5a; 900 * 1024];
    let receipt = checkpoint(&mut a, "Oh. ", &data).unwrap().remove(0);
    assert_eq!(
        receipt.state,
        ReceiptState::Pending,
        "{:?}",
        receipt.problem
    );
    settle(&mut [&mut a, &mut b]);
    let stored = row(&b, NOTE);
    let told = rooms(&mut b);
    for session in sessions {
        let mine: Vec<Push> = told
            .iter()
            .filter(|(to, p)| *to == session && matches!(p, Push::RoomEntry { .. }))
            .map(|(_, p)| p.clone())
            .collect();
        assert_eq!(
            mine,
            vec![Push::RoomEntry {
                record: NOTE,
                seq: stored.modified_seq,
                revision: stored.revision,
                body: Some("Oh. Hello\n".into()),
                data: None,
                reset: true,
            }]
        );
    }
}
