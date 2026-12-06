//! Stream membership is the connection's, not a timer's (`log-service-api.md`
//! §8.2): it does not expire while the connection lives, a host can rebuild it
//! without the other members noticing, and its events are never dropped.
use mdbn_log_service::hub::{Hub, Push, PushClass};
use mdbn_log_service::outbox::Outbox;
use mdbn_log_service::testkit::{Device, id16};
use mdbn_wire::common::{B16, Uuid};
use mdbn_wire::log_service::{StreamEvent, StreamEventKind};
use mdbn_wire::schema::Wire;

const STREAM: B16 = B16([7; 16]);

fn fixture() -> (Uuid, Device, Device) {
    let account = id16("account/a");
    (
        id16("collection/c"),
        Device::new("a", account),
        Device::new("b", account),
    )
}

fn events(pushes: &[Push]) -> Vec<(u64, Uuid, StreamEventKind)> {
    pushes
        .iter()
        .map(|p| {
            assert_eq!(p.push.kind, "stream_event");
            assert_eq!(p.class, PushClass::Membership);
            let e = StreamEvent::from_cbor(&p.push.payload).unwrap();
            (p.to, e.device, e.event)
        })
        .collect()
}

#[test]
fn an_idle_member_is_still_a_member_a_day_later() {
    let (c, a, b) = fixture();
    let mut hub = Hub::new(c);
    hub.join(1, a.id, STREAM, 0).unwrap();
    hub.join(2, b.id, STREAM, 0).unwrap();

    let day = 24 * 60 * 60 * 1000;
    let (others, joined) = hub.join(3, b.id, B16([8; 16]), day).unwrap();
    assert!(others.is_empty() && joined.is_empty(), "another stream");
    let (delivered, pushes) = hub
        .send(2, STREAM, b.ephemeral(c, STREAM, 1, vec![1, 2, 3]), day)
        .unwrap();
    assert_eq!(delivered, 1, "A never sent anything and is still joined");
    assert_eq!(pushes[0].to, 1);
    assert_eq!(hub.streams_of(1), vec![STREAM]);
}

#[test]
fn a_rebuilt_hub_restores_members_silently_and_still_reports_them_leaving() {
    let (c, a, b) = fixture();
    // What a host that lost its memory (a hibernated Durable Object) rebuilds
    // from what each socket carries.
    let mut hub = Hub::new(c);
    hub.restore_member(1, a.id, STREAM, 0);
    hub.restore_member(2, b.id, STREAM, 0);
    hub.restore_member(2, b.id, STREAM, 0);
    assert_eq!(hub.streams_of(1), vec![STREAM]);
    assert_eq!(hub.streams_of(2), vec![STREAM]);

    // Joining again is not a second membership and tells nobody.
    let (others, joined) = hub.join(2, b.id, STREAM, 1).unwrap();
    assert_eq!(others, vec![a.id]);
    assert!(joined.is_empty());

    let left = hub.disconnect(2);
    assert_eq!(events(&left), vec![(1, b.id, StreamEventKind::Left)]);
    assert!(hub.streams_of(2).is_empty());
    assert!(hub.disconnect(1).is_empty(), "nobody is left to tell");
    assert!(hub.streams_of(1).is_empty());
}

#[test]
fn membership_events_are_queued_whatever_else_is_dropped() {
    let (c, a, b) = fixture();
    let mut hub = Hub::new(c);
    hub.join(1, a.id, STREAM, 0).unwrap();
    let mut out = Outbox::default();
    let mut queued = 0;
    // Far more than the 256 KiB ephemeral buffer, interleaved with events.
    for i in 0..400i64 {
        let (_, joined) = hub.join(2, b.id, STREAM, i * 1000).unwrap();
        let (_, message) = hub
            .send(
                2,
                STREAM,
                b.ephemeral(c, STREAM, 1, vec![0; 8 * 1024]),
                i * 1000,
            )
            .unwrap();
        let left = hub.leave(2, &STREAM);
        for p in joined.iter().chain(&message).chain(&left) {
            assert_eq!(p.to, 1);
            out.push(p);
        }
        queued += joined.len() + left.len();
    }
    assert_eq!(queued, 800);
    assert!(out.dropped > 0, "the ephemeral buffer overflowed");
    let mut seen = Vec::new();
    while let Some(frame) = out.pop() {
        if let Ok(mdbn_wire::log_service::LsFrame::Push(p)) =
            mdbn_wire::log_service::LsFrame::from_bytes(&frame)
            && p.kind == "stream_event"
        {
            seen.push(StreamEvent::from_cbor(&p.payload).unwrap().event);
        }
    }
    assert_eq!(seen.len(), 800, "every joined and left arrived");
    assert!(
        seen.chunks(2)
            .all(|pair| pair == [StreamEventKind::Joined, StreamEventKind::Left]),
        "in order"
    );
}

fn rate_limited(e: mdbn_log_service::error::ServiceError) -> (String, u64) {
    assert_eq!(e.code, mdbn_log_service::error::Code::RateLimited);
    (e.reason.unwrap(), e.retry_after_ms.unwrap())
}

#[test]
fn leaving_and_joining_again_does_not_refill_the_send_budget() {
    let (c, a, b) = fixture();
    let mut hub = Hub::new(c);
    hub.join(1, a.id, STREAM, 0).unwrap();
    hub.join(2, b.id, STREAM, 0).unwrap();
    let send =
        |hub: &mut Hub, now: i64| hub.send(2, STREAM, b.ephemeral(c, STREAM, 1, vec![1]), now);
    for _ in 0..30 {
        send(&mut hub, 0).unwrap();
    }
    let (reason, _) = rate_limited(send(&mut hub, 0).unwrap_err());
    assert_eq!(reason, "stream_rate");
    hub.leave(2, &STREAM);
    hub.join(2, b.id, STREAM, 0).unwrap();
    let (reason, _) = rate_limited(send(&mut hub, 0).unwrap_err());
    assert_eq!(
        reason, "stream_rate",
        "the connection's budget, not the membership's"
    );
    // It refills with time as before.
    send(&mut hub, 100).unwrap();
    // A new connection has its own.
    hub.join(3, b.id, STREAM, 100).unwrap();
    hub.send(3, STREAM, b.ephemeral(c, STREAM, 1, vec![1]), 100)
        .unwrap();
}

#[test]
fn joins_are_rate_limited_per_connection_after_a_burst_of_every_stream() {
    let (c, a, b) = fixture();
    let mut hub = Hub::new(c);
    hub.join(1, a.id, STREAM, 0).unwrap();
    // A rekey moves every stream at once.
    for i in 0..mdbn_log_service::limits::EPH_MAX_STREAMS_PER_CONN {
        let (_, joined) = hub.join(2, b.id, STREAM, 0).unwrap();
        assert_eq!(
            events(&joined),
            vec![(1, b.id, StreamEventKind::Joined)],
            "join {i}"
        );
        hub.leave(2, &STREAM);
    }
    let (reason, retry) = rate_limited(hub.join(2, b.id, STREAM, 0).unwrap_err());
    assert_eq!((reason.as_str(), retry), ("stream_joins", 250));
    assert!(hub.streams_of(2).is_empty());
    // Joining a stream already joined is no join.
    hub.join(2, b.id, STREAM, 250).unwrap();
    hub.join(2, b.id, STREAM, 250).unwrap();
    assert_eq!(hub.streams_of(2), vec![STREAM]);
    hub.leave(2, &STREAM);
    assert!(hub.join(2, b.id, STREAM, 250).is_err());
    // Another connection is not held back.
    hub.join(3, b.id, STREAM, 250).unwrap();
}

#[test]
fn a_connection_too_far_behind_on_membership_events_is_closed() {
    let (c, a, b) = fixture();
    let mut hub = Hub::new(c);
    hub.join(1, a.id, STREAM, 0).unwrap();
    let mut out = Outbox::default();
    let mut session = 2;
    let mut now = 0;
    while !out.overflowed() {
        // Many connections joining and leaving, faster than A reads.
        session += 1;
        now += 1;
        let (_, joined) = hub.join(session, b.id, STREAM, now).unwrap();
        for p in joined.iter().chain(&hub.disconnect(session)) {
            out.push(p);
        }
        assert!(session < 10_000, "never closed");
    }
    let queued = out.len();
    assert!(queued > 1000, "{queued} events before the limit");
    out.push(&hub.join(session + 1, b.id, STREAM, now).unwrap().1[0]);
    assert_eq!(out.len(), queued, "nothing more is queued");
}
