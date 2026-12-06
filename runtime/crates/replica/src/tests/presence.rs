//! Presence (`replica-client-api.md` §11) between two engines over the fake
//! log service's ephemeral streams.

use mdbn_wire::client::{HelloParams, Peer};
use mdbn_wire::common::{B16, Value, Version};

use super::engine::{COL, Node, node, settle};
use crate::api::{ClientApi, ErrorCode, Push, SessionAuth, SessionId};
use crate::fake::FakeLogService;
use crate::mem::MemStore;
use crate::testkit::TEST_OWNER;

const NOTE: B16 = B16([0x51; 16]);

fn state(text: &str) -> Value {
    Value::Text(text.into())
}

/// Two synced nodes with their stream links up.
fn pair() -> (FakeLogService, Node, Node) {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1, MemStore::new());
    let mut b = node(&svc, 2, MemStore::new());
    settle(&mut [&mut a, &mut b]);
    a.r.set_stream_link(true);
    b.r.set_stream_link(true);
    (svc, a, b)
}

/// Run both to quiescence, past one send interval: a peer that joins a stream
/// just after a message went out is answered once the pacing allows.
fn step(a: &mut Node, b: &mut Node) {
    settle(&mut [a, b]);
    a.clock.set(a.clock.get() + 100);
    b.clock.set(b.clock.get() + 100);
    settle(&mut [a, b]);
}

/// The last peer list pushed to the node's own session for [`NOTE`],
/// draining the queue.
fn last_peers(n: &mut Node) -> Option<Vec<Peer>> {
    let session = n.s;
    n.r.take_pushes()
        .into_iter()
        .filter_map(|(to, push)| match push {
            Push::Presence { record, peers } if to == session && record == NOTE => Some(peers),
            _ => None,
        })
        .next_back()
}

fn states(peers: &[Peer]) -> Vec<Value> {
    peers.iter().map(|p| p.state.clone()).collect()
}

fn second_session(n: &mut Node, app: &str) -> SessionId {
    n.r.hello(
        SessionAuth::Host,
        HelloParams {
            versions: vec![Version { major: 1, minor: 0 }],
            client_name: app.into(),
            client_version: "0".into(),
            features: Some(vec!["presence-v1".into(), "presence".into()]),
            timezone: None,
        },
    )
    .map(|(session, hello)| {
        assert_eq!(
            hello.features,
            vec!["presence-v1".to_string()],
            "the stub-era marker is no longer admitted"
        );
        session
    })
    .expect("hello")
}

#[test]
fn a_peer_on_another_device_appears_updates_and_leaves() {
    let (_svc, mut a, mut b) = pair();
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    assert_eq!(last_peers(&mut b), Some(vec![]), "pushed at once");

    a.r.presence_join(a.s, NOTE, state("viewing")).unwrap();
    step(&mut a, &mut b);
    let peers = last_peers(&mut b).expect("pushed");
    assert_eq!(states(&peers), vec![state("viewing")]);
    assert_eq!(
        peers[0].account,
        Some(TEST_OWNER),
        "the receiver names the account from the sending device's enrolment"
    );
    assert_eq!(peers[0].app.as_deref(), Some("test"));
    let pseudonym = peers[0].session;

    a.r.presence_update(a.s, NOTE, state("editing")).unwrap();
    step(&mut a, &mut b);
    let peers = last_peers(&mut b).expect("pushed");
    assert_eq!(states(&peers), vec![state("editing")]);
    assert_eq!(peers[0].session, pseudonym, "one pseudonym for the join");

    a.r.presence_leave(a.s, NOTE).unwrap();
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut b), Some(vec![]));
}

#[test]
fn a_late_joiner_learns_who_is_already_there() {
    let (_svc, mut a, mut b) = pair();
    a.r.presence_join(a.s, NOTE, state("editing")).unwrap();
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut b), None, "B is not watching yet");

    b.r.subscribe_presence(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    let peers = last_peers(&mut b).expect("pushed");
    assert_eq!(states(&peers), vec![state("editing")]);
}

#[test]
fn nothing_is_sent_while_nothing_changes() {
    let (svc, mut a, mut b) = pair();
    a.r.presence_join(a.s, NOTE, state("viewing")).unwrap();
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    let sent = svc.stream_sends(&COL);
    assert!(sent >= 1);
    assert_eq!(
        last_peers(&mut b).map(|p| states(&p)),
        Some(vec![state("viewing")])
    );
    // An hour with both apps open and nobody doing anything.
    for _ in 0..60 {
        a.clock.set(a.clock.get() + 60_000);
        b.clock.set(b.clock.get() + 60_000);
        settle(&mut [&mut a, &mut b]);
    }
    assert_eq!(svc.stream_sends(&COL), sent, "no heartbeat");
    assert_eq!(
        last_peers(&mut b),
        None,
        "A is still there: no peer expires on a clock"
    );
}

#[test]
fn a_replica_alone_on_a_record_sends_nothing() {
    let (svc, mut a, mut b) = pair();
    a.r.presence_join(a.s, NOTE, state("0")).unwrap();
    for i in 1..=50 {
        a.r.presence_update(a.s, NOTE, state(&i.to_string()))
            .unwrap();
        step(&mut a, &mut b);
    }
    assert_eq!(svc.stream_count(&COL), 1, "joined, so a newcomer finds it");
    assert_eq!(svc.stream_sends(&COL), 0, "but nobody is there to tell");
    assert_eq!(a.r.presence_next_wakeup(), None);

    b.r.subscribe_presence(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    assert_eq!(svc.stream_sends(&COL), 1);
    assert_eq!(
        last_peers(&mut b).map(|p| states(&p)),
        Some(vec![state("50")])
    );

    // B goes: A is alone again.
    b.r.unsubscribe_presence(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    a.r.presence_update(a.s, NOTE, state("51")).unwrap();
    step(&mut a, &mut b);
    assert_eq!(svc.stream_sends(&COL), 1);
}

#[test]
fn updates_faster_than_the_pacing_coalesce_to_the_latest() {
    let (svc, mut a, mut b) = pair();
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    a.r.presence_join(a.s, NOTE, state("0")).unwrap();
    step(&mut a, &mut b);
    a.clock.set(a.clock.get() + 1_000);
    settle(&mut [&mut a, &mut b]);
    let sent = svc.stream_sends(&COL);

    for i in 1..=20 {
        a.r.presence_update(a.s, NOTE, state(&i.to_string()))
            .unwrap();
    }
    settle(&mut [&mut a, &mut b]);
    assert_eq!(svc.stream_sends(&COL), sent + 1, "the first goes at once");
    assert_eq!(
        last_peers(&mut b).map(|p| states(&p)),
        Some(vec![state("1")])
    );
    assert!(a.r.next_wakeup().is_some(), "the rest are scheduled");
    a.clock.set(a.clock.get() + 100);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        svc.stream_sends(&COL),
        sent + 2,
        "one message for nineteen updates"
    );
    assert_eq!(
        last_peers(&mut b).map(|p| states(&p)),
        Some(vec![state("20")])
    );
}

#[test]
fn a_device_whose_connection_closes_disappears() {
    let (svc, mut a, mut b) = pair();
    a.r.presence_join(a.s, NOTE, state("viewing")).unwrap();
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut b).map(|p| p.len()), Some(1));

    // A's socket dies without a leave: the service reports it.
    svc.close_streams(&B16([101; 16]));
    b.pump();
    assert_eq!(last_peers(&mut b), Some(vec![]));
}

#[test]
fn losing_the_stream_link_empties_the_list_until_it_is_back() {
    let (svc, mut a, mut b) = pair();
    a.r.presence_join(a.s, NOTE, state("viewing")).unwrap();
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut b).map(|p| p.len()), Some(1));

    b.r.set_stream_link(false);
    svc.close_streams(&B16([102; 16]));
    assert_eq!(
        last_peers(&mut b),
        Some(vec![]),
        "B cannot know who is there while it is not connected"
    );
    settle(&mut [&mut a, &mut b]);

    b.r.set_stream_link(true);
    step(&mut a, &mut b);
    let peers = last_peers(&mut b).expect("pushed");
    assert_eq!(
        states(&peers),
        vec![state("viewing")],
        "A answered the rejoin"
    );
}

#[test]
fn a_refused_join_is_not_asked_again_on_the_same_link() {
    use crate::log::LogErrorCode;
    let (svc, mut a, mut b) = pair();
    svc.refuse_stream_joins(Some((LogErrorCode::Forbidden, None)));
    a.r.presence_join(a.s, NOTE, state("viewing")).unwrap();
    step(&mut a, &mut b);
    assert_eq!(svc.stream_joins(), 1);
    for _ in 0..60 {
        a.clock.set(a.clock.get() + 60_000);
        settle(&mut [&mut a]);
    }
    assert_eq!(svc.stream_joins(), 1, "an hour later: still one");
    assert_eq!(a.r.presence_next_wakeup(), None);

    // A new connection may be a new answer (a server that now serves streams).
    svc.refuse_stream_joins(None);
    a.r.set_stream_link(false);
    a.r.set_stream_link(true);
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    assert_eq!(
        last_peers(&mut b).map(|p| states(&p)),
        Some(vec![state("viewing")])
    );
}

#[test]
fn a_busy_service_is_asked_again_ever_more_slowly() {
    use crate::log::LogErrorCode;
    let (svc, mut a, mut b) = pair();
    svc.refuse_stream_joins(Some((LogErrorCode::RateLimited, Some(1_000))));
    a.r.presence_join(a.s, NOTE, state("viewing")).unwrap();
    settle(&mut [&mut a]);
    assert_eq!(svc.stream_joins(), 1);
    // 5 s, 10 s, 20 s ... capped at 5 min: an hour is a dozen-odd calls.
    for _ in 0..3_600 {
        a.clock.set(a.clock.get() + 1_000);
        settle(&mut [&mut a]);
    }
    let joins = svc.stream_joins();
    assert!((10..=20).contains(&joins), "{joins} joins in an hour");

    svc.refuse_stream_joins(None);
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    for _ in 0..301 {
        a.clock.set(a.clock.get() + 1_000);
        settle(&mut [&mut a, &mut b]);
    }
    assert_eq!(
        last_peers(&mut b).map(|p| states(&p)),
        Some(vec![state("viewing")]),
        "it gets in once the service has room"
    );
}

#[test]
fn sessions_on_one_replica_see_each_other_but_not_themselves() {
    let (svc, mut a, _b) = pair();
    let editor = a.s;
    let plugin = second_session(&mut a, "plugin");
    a.r.subscribe_presence(editor, NOTE).unwrap();
    a.r.subscribe_presence(plugin, NOTE).unwrap();
    a.r.presence_join(editor, NOTE, state("editing")).unwrap();
    a.r.presence_join(plugin, NOTE, state("viewing")).unwrap();

    let pushes = a.r.take_pushes();
    let seen = |session: SessionId| {
        pushes
            .iter()
            .filter_map(|(to, push)| match push {
                Push::Presence { peers, .. } if *to == session => Some(peers.clone()),
                _ => None,
            })
            .next_back()
            .expect("pushed")
    };
    assert_eq!(states(&seen(editor)), vec![state("viewing")]);
    assert_eq!(seen(editor)[0].app.as_deref(), Some("plugin"));
    assert_eq!(states(&seen(plugin)), vec![state("editing")]);
    assert_eq!(svc.stream_sends(&COL), 0, "no log call was needed for that");
}

#[test]
fn closing_a_session_leaves_and_releases_the_stream() {
    let (svc, mut a, mut b) = pair();
    let plugin = second_session(&mut a, "plugin");
    a.r.presence_join(plugin, NOTE, state("viewing")).unwrap();
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut b).map(|p| p.len()), Some(1));
    assert_eq!(svc.stream_count(&COL), 1);

    a.r.close(plugin);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(last_peers(&mut b), Some(vec![]));

    b.r.unsubscribe_presence(b.s, NOTE).unwrap();
    settle(&mut [&mut a, &mut b]);
    assert_eq!(svc.stream_count(&COL), 0, "nobody holds the stream open");
}

#[test]
fn a_rekey_moves_presence_to_the_new_stream() {
    let (svc, mut a, mut b) = pair();
    a.r.presence_join(a.s, NOTE, state("viewing")).unwrap();
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut b).map(|p| p.len()), Some(1));

    // A revocation forces a rekey before the next content.
    crate::testkit::TestControlPlane::new(COL).revoke(&svc, B16([109; 16]));
    a.create(1, "after.md", "x");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.r.policy.epoch, 2);
    step(&mut a, &mut b);

    assert_eq!(svc.stream_count(&COL), 1, "the old epoch's stream is left");
    let peers = last_peers(&mut b).expect("pushed");
    assert_eq!(states(&peers), vec![state("viewing")]);

    a.r.presence_update(a.s, NOTE, state("editing")).unwrap();
    step(&mut a, &mut b);
    let peers = last_peers(&mut b).expect("pushed");
    assert_eq!(states(&peers), vec![state("editing")]);
}

#[test]
fn a_local_only_collection_has_presence_without_a_stream() {
    let (svc, mut a, _b) = pair();
    a.r.cfg.mode = mdbn_wire::client::SyncMode::LocalOnly;
    let plugin = second_session(&mut a, "plugin");
    a.r.subscribe_presence(a.s, NOTE).unwrap();
    a.r.presence_join(plugin, NOTE, state("viewing")).unwrap();
    settle(&mut [&mut a]);
    assert_eq!(
        last_peers(&mut a).map(|p| states(&p)),
        Some(vec![state("viewing")])
    );
    assert_eq!(svc.stream_count(&COL), 0);
}

#[test]
fn limits_and_misuse_are_refused() {
    let (_svc, mut a, _b) = pair();
    let code = |r: crate::api::ApiResult<()>| r.unwrap_err().code();

    assert_eq!(
        code(a.r.presence_update(a.s, NOTE, state("x"))),
        Some(ErrorCode::InvalidRequest),
        "update before join"
    );
    assert_eq!(
        code(a.r.presence_join(a.s, NOTE, Value::Text("x".repeat(4097)))),
        Some(ErrorCode::TooLarge)
    );
    for i in 0..16u8 {
        a.r.presence_join(a.s, B16([i; 16]), state("x")).unwrap();
    }
    assert_eq!(
        code(a.r.presence_join(a.s, B16([200; 16]), state("x"))),
        Some(ErrorCode::RateLimited),
        "a 17th record"
    );
    assert_eq!(
        code(a.r.subscribe_presence(a.s, B16([201; 16]))),
        Some(ErrorCode::RateLimited)
    );
    // Leaving one makes room.
    a.r.presence_leave(a.s, B16([0; 16])).unwrap();
    a.r.subscribe_presence(a.s, B16([201; 16])).unwrap();

    assert_eq!(
        code(a.r.presence_join(SessionId(9_999), NOTE, state("x"))),
        Some(ErrorCode::Unauthenticated)
    );
}

#[test]
fn a_message_that_is_not_presence_for_this_stream_changes_nothing() {
    let (svc, mut a, mut b) = pair();
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    a.r.presence_join(a.s, NOTE, state("viewing")).unwrap();
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut b).map(|p| p.len()), Some(1));

    // Another member of the stream sends a well-formed envelope whose body is
    // not a presence message. The service cannot tell; the replica can.
    let other = B16([103; 16]);
    let mut c = svc.client(other);
    let stream = b.r.presence_stream_for_test(NOTE).expect("joined");
    use crate::log::{LogClient, LogRequest};
    use mdbn_wire::envelope::{Item, ItemKind};
    use mdbn_wire::schema::Wire;
    c.call(LogRequest::StreamJoin {
        collection: COL,
        stream,
    })
    .unwrap();
    let forged = Item {
        kind: ItemKind::Ephemeral,
        collection: COL,
        seq: None,
        prev: None,
        epoch: Some(1),
        signer: Some(other),
        salt: Some(B16([9; 16])),
        idem: None,
        refs: None,
        stream: Some(stream),
        body: mdbn_wire::common::Bytes(vec![0xff; 40]),
        sig: None,
    };
    c.call(LogRequest::StreamSend {
        collection: COL,
        stream,
        message: forged.to_bytes().unwrap(),
    })
    .unwrap();
    b.pump();
    assert_eq!(last_peers(&mut b), None, "nothing changed for B");
    // C's join made A announce again; B still sees only A.
    step(&mut a, &mut b);
    let peers = last_peers(&mut b).expect("A's re-announcement");
    assert_eq!(states(&peers), vec![state("viewing")]);
}

/// The production sealer: the stream ID is a keyed pseudonym, and the message
/// is an envelope the service accepts and cannot read.
#[test]
fn the_real_sealer_sends_an_opaque_well_formed_envelope() {
    use crate::crypto::keys::StreamPurpose;
    use crate::log::{LogClient, LogPush, LogRequest};
    use crate::seal::KeyringSealer;
    use mdbn_wire::client::PresenceMsg;
    use mdbn_wire::envelope::{Item, ItemKind};
    use mdbn_wire::schema::Wire;

    let svc = FakeLogService::new();
    let dev = B16([101; 16]);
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
    settle(&mut [&mut a]);
    assert_eq!(a.r.policy.epoch, 1, "keyed");
    a.r.set_stream_link(true);

    let stream =
        a.r.sealer
            .stream_id(StreamPurpose::Presence, &NOTE)
            .unwrap();
    assert_ne!(stream, NOTE);
    assert_ne!(
        a.r.sealer.stream_id(StreamPurpose::Room, &NOTE),
        Some(stream),
        "a room on the same record is another stream"
    );
    assert_ne!(
        a.r.sealer
            .stream_id(StreamPurpose::Presence, &B16([0x52; 16])),
        Some(stream)
    );

    a.r.presence_join(a.s, NOTE, state("a very secret cursor"))
        .unwrap();
    settle(&mut [&mut a]);
    let mut c = svc.client(B16([103; 16]));
    c.call(LogRequest::StreamJoin {
        collection: COL,
        stream,
    })
    .unwrap();
    settle(&mut [&mut a]);
    a.clock.set(a.clock.get() + 100);
    settle(&mut [&mut a]);

    let message = c
        .poll_pushes()
        .into_iter()
        .find_map(|p| match p {
            LogPush::StreamMsg { message, from, .. } if from == dev => Some(message),
            _ => None,
        })
        .expect("A announced itself to the newcomer");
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
    assert!(item.sig.is_none(), "presence is unsigned");
    let plain = a.r.sealer.open(&item, &message).unwrap();
    let msg = PresenceMsg::from_bytes(&plain).unwrap();
    assert_eq!(msg.roster.len(), 1);
    assert_eq!(msg.entries[0].state, state("a very secret cursor"));
    assert_eq!(msg.entries[0].app.as_deref(), Some("test"));
}

/// A's join is answered, but the host hands the replica that answer only after
/// what the service pushed next. Returns once B's pushes and then the answer
/// have reached A.
fn join_answered_after_its_pushes(a: &mut Node, b: &mut Node, b_joins: bool) {
    use crate::log::LogClient;
    a.r.subscribe_presence(a.s, NOTE).unwrap();
    a.r.presence_join(a.s, NOTE, state("a")).unwrap();
    let session = a.session().expect("bound");
    let held: Vec<_> =
        a.r.take_authenticated_log_calls(&session)
            .unwrap()
            .into_iter()
            .map(|(call, scope)| (scope, a.log.call(call.request)))
            .collect();
    assert!(!held.is_empty(), "A asked to join");

    b.r.subscribe_presence(b.s, NOTE).unwrap();
    if b_joins {
        b.r.presence_join(b.s, NOTE, state("b")).unwrap();
    }
    settle(&mut [b]);
    b.clock.set(b.clock.get() + 100);
    settle(&mut [b]);

    for push in a.log.poll_pushes() {
        let _ = a.r.on_authenticated_log_push(&session, |_| Ok(push));
    }
    for (scope, reply) in held {
        let _ = a.r.on_authenticated_log_reply(scope, move |_, _| reply);
    }
}

#[test]
fn a_join_answered_after_the_pushes_that_followed_it_still_meets_its_peer() {
    let (_svc, mut a, mut b) = pair();
    join_answered_after_its_pushes(&mut a, &mut b, true);
    step(&mut a, &mut b);
    assert_eq!(
        states(&last_peers(&mut a).expect("pushed")),
        vec![state("b")],
        "B's message came before A's join was answered"
    );
    assert_eq!(
        states(&last_peers(&mut b).expect("pushed")),
        vec![state("a")],
        "B's arrival came before A's join was answered"
    );
}

#[test]
fn a_watcher_that_arrives_before_the_join_is_answered_is_still_told() {
    // B only watches, so it sends nothing A could learn of it from.
    let (_svc, mut a, mut b) = pair();
    join_answered_after_its_pushes(&mut a, &mut b, false);
    step(&mut a, &mut b);
    assert_eq!(
        states(&last_peers(&mut b).expect("pushed")),
        vec![state("a")]
    );
}

#[test]
fn a_peer_that_left_before_the_join_was_answered_is_not_shown() {
    let (_svc, mut a, mut b) = pair();
    b.r.presence_join(b.s, NOTE, state("b")).unwrap();
    settle(&mut [&mut b]);
    // A joins and is told B is there; B leaves before A hears the answer.
    use crate::log::LogClient;
    a.r.subscribe_presence(a.s, NOTE).unwrap();
    a.r.presence_join(a.s, NOTE, state("a")).unwrap();
    let session = a.session().expect("bound");
    let held: Vec<_> =
        a.r.take_authenticated_log_calls(&session)
            .unwrap()
            .into_iter()
            .map(|(call, scope)| (scope, a.log.call(call.request)))
            .collect();
    b.r.presence_leave(b.s, NOTE).unwrap();
    settle(&mut [&mut b]);
    for push in a.log.poll_pushes() {
        let _ = a.r.on_authenticated_log_push(&session, |_| Ok(push));
    }
    for (scope, reply) in held {
        let _ = a.r.on_authenticated_log_reply(scope, move |_, _| reply);
    }
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut a), Some(vec![]));
}

#[test]
fn a_peer_that_spoke_and_left_before_the_join_was_answered_is_not_shown() {
    use crate::log::LogClient;
    let (svc, mut a, mut b) = pair();
    a.r.subscribe_presence(a.s, NOTE).unwrap();
    a.r.presence_join(a.s, NOTE, state("a")).unwrap();
    let session = a.session().expect("bound");
    let held: Vec<_> =
        a.r.take_authenticated_log_calls(&session)
            .unwrap()
            .into_iter()
            .map(|(call, scope)| (scope, a.log.call(call.request)))
            .collect();
    // B arrives, says who it is and goes, all before A hears its own answer.
    b.r.presence_join(b.s, NOTE, state("b")).unwrap();
    settle(&mut [&mut b]);
    b.r.presence_leave(b.s, NOTE).unwrap();
    settle(&mut [&mut b]);
    for push in a.log.poll_pushes() {
        let _ = a.r.on_authenticated_log_push(&session, |_| Ok(push));
    }
    for (scope, reply) in held {
        let _ = a.r.on_authenticated_log_reply(scope, move |_, _| reply);
    }
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut a), Some(vec![]), "no ghost of B");
    let before = svc.stream_joins();
    a.r.presence_update(a.s, NOTE, state("a2")).unwrap();
    step(&mut a, &mut b);
    assert_eq!(svc.stream_joins(), before, "and A stays joined");
}

/// A presence message is attributed by the receiver's confirmed policy: to an
/// active sending device's own account, or to a grant of that account. Only a
/// hosted device speaks for the grants of other members.
#[test]
fn presence_is_attributed_only_to_what_the_sending_device_may_speak_for() {
    use crate::log::{LogClient, LogRequest};
    use crate::policy::{GrantState, SERVICE_ACCOUNT};
    use mdbn_wire::client::{PresenceEntry, PresenceMsg};
    use mdbn_wire::envelope::{Item, ItemKind};
    use mdbn_wire::policy::DeviceKind;
    use mdbn_wire::schema::Wire;

    let (svc, mut a, mut b) = pair();
    b.r.subscribe_presence(b.s, NOTE).unwrap();
    a.r.presence_join(a.s, NOTE, state("viewing")).unwrap();
    step(&mut a, &mut b);
    assert_eq!(last_peers(&mut b).map(|p| p.len()), Some(1));
    let stream = b.r.presence_stream_for_test(NOTE).expect("joined");

    let other = B16([0xb0; 16]);
    let grant = B16([0x61; 16]);
    let (member, hosted, revoked, unknown) = (
        B16([103; 16]),
        B16([104; 16]),
        B16([105; 16]),
        B16([0xc0; 16]),
    );
    let template = b.r.policy.devices.values().next().unwrap().clone();
    for (device, account, kind, active) in [
        (member, other, DeviceKind::Desktop, true),
        (hosted, SERVICE_ACCOUNT, DeviceKind::Hosted, true),
        (revoked, other, DeviceKind::Desktop, false),
    ] {
        let mut d = template.clone();
        d.account = account;
        d.kind = kind;
        d.active = active;
        b.r.policy.devices.insert(device, d);
    }
    b.r.policy.grants.insert(
        grant,
        GrantState {
            installation: B16([0x62; 16]),
            app_id: "owner-app".into(),
            account: crate::testkit::TEST_OWNER,
            capabilities: Default::default(),
            client_pk: mdbn_wire::common::B32([0; 32]),
            file_folders: None,
            folder_scoped: false,
            active: true,
            approved: None,
            approved_folders: None,
            approved_seq: None,
            approved_by: None,
        },
    );

    let epoch = b.r.policy.epoch;
    let say = |device: B16, session: u8, text: &str| {
        let mut c = svc.client(device);
        c.call(LogRequest::StreamJoin {
            collection: COL,
            stream,
        })
        .unwrap();
        let msg = PresenceMsg {
            roster: vec![B16([session; 16])],
            entries: vec![PresenceEntry {
                session: B16([session; 16]),
                grant: Some(grant),
                app: Some("claimed".into()),
                state: state(text),
            }],
        };
        let item = Item {
            kind: ItemKind::Ephemeral,
            collection: COL,
            seq: None,
            prev: None,
            epoch: Some(epoch),
            signer: Some(device),
            salt: Some(B16([9; 16])),
            idem: None,
            refs: None,
            stream: Some(stream),
            body: mdbn_wire::common::Bytes(msg.to_bytes().unwrap()),
            sig: None,
        };
        c.call(LogRequest::StreamSend {
            collection: COL,
            stream,
            message: item.to_bytes().unwrap(),
        })
        .unwrap();
    };
    say(member, 1, "member");
    say(hosted, 2, "hosted");
    say(revoked, 3, "revoked");
    say(unknown, 4, "unknown");
    b.pump();
    let peers = last_peers(&mut b).expect("pushed");
    let shown = |text: &str| peers.iter().find(|p| p.state == state(text));
    let member = shown("member").expect("an active member is shown");
    assert_eq!(
        (member.account, member.app.as_deref()),
        (Some(other), Some("claimed")),
        "as itself, not as the other member's grant it named"
    );
    let hosted = shown("hosted").expect("the hosted device is shown");
    assert_eq!(
        (hosted.account, hosted.app.as_deref()),
        (Some(crate::testkit::TEST_OWNER), Some("owner-app")),
        "a hosted device speaks for the grants it serves"
    );
    assert!(
        shown("revoked").is_none(),
        "an inactive device is not shown"
    );
    assert!(
        shown("unknown").is_none(),
        "an unenrolled device is not shown"
    );
}
