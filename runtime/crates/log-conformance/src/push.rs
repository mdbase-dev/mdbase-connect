//! Browser push transport: the single-use `n` nonce, any
//! `Origin` without authority, platform ping/pong, and the server closing a socket whose
//! access ended. Adversarial: revoked sockets are closed by the server, writes
//! from a revoked device are refused, and a stale reconnect fails closed.
//!
//! All gateways exercise browser sessions, streams, credential revocation and
//! expiry. The Durable Object suite also checks hibernation and the server's
//! 4403 socket close on collection revocation (native sends a closed push).

use std::time::Duration;

use mdbn_log_service::Code;
use mdbn_log_service::hub::frame_bytes;
use mdbn_log_service::limits::MEMBERSHIP_QUEUE_BYTES;
use mdbn_wire::cbor::Cbor;
use mdbn_wire::common::{B16, Bytes, Uuid};
use mdbn_wire::log_service::{
    AppendParams, ClosedPush, HeadParams, HeadResult, LsPush, StreamEvent, StreamEventKind,
    StreamMsg, StreamRef, StreamSendParams, SubscribeParams,
};
use mdbn_wire::policy::{DeviceRevoke, PolicyOp};
use mdbn_wire::schema::Wire;

use crate::client::{Client, ConnectOpts, Cred, http_call, map, now_ms};
use crate::fixture::{Fx, Target, e2s};
use crate::suite::CaseResult;

/// Server close codes (`deploy/cloudflare-do`).
pub const CLOSE_EXPIRED: u16 = 4401;
/// Access ended: never reconnect.
pub const CLOSE_FORBIDDEN: u16 = 4403;
/// Too many membership events at once: reconnect and join again.
pub const CLOSE_OVERFLOW: u16 = 1013;

macro_rules! ensure {
    ($c:expr, $($m:tt)+) => {
        if !$c {
            return Err(format!($($m)+));
        }
    };
}

fn browser(t: &Target, origin: &str) -> ConnectOpts {
    ConnectOpts {
        http_nonce: Some(t.http.clone()),
        origin: Some(origin.to_string()),
        ..ConnectOpts::default()
    }
}

async fn subscribe(c: &Client, collection: Uuid) -> Result<(), String> {
    c.call(
        "subscribe",
        SubscribeParams {
            collection,
            after: 0,
            inline_bytes: Some(65536),
        }
        .to_cbor(),
    )
    .await
    .map(|_| ())
    .map_err(e2s)
}

async fn next_kind(c: &Client, kinds: &[&str], wait: Duration) -> Option<LsPush> {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        match c.push(left).await {
            Some(p) if kinds.contains(&p.kind.as_str()) => return Some(p),
            Some(_) => continue,
            None => return None,
        }
    }
}

/// `n` nonce: hello right after open, live pushes, ping answered, and the same
/// nonce refused a second time; a foreign `Origin` opens but gets nothing pre-hello.
pub(crate) async fn push_browser_session(t: &Target, origin: &str) -> Result<(), String> {
    let fx = Fx::new(t).await?;
    let opts = browser(t, origin);
    let b = Client::connect_with(&t.ws, &fx.c, Cred::Device(&fx.b), &fx.cp, &opts)
        .await
        .map_err(e2s)?;
    subscribe(&b, fx.c).await?;
    // A browser session carries push only; requests go over signed HTTPS.
    let r = b
        .call("head", HeadParams { collection: fx.c }.to_cbor())
        .await;
    ensure!(
        matches!(&r, Err(e) if e.code == Code::Forbidden && e.reason.as_deref() == Some("push_only")),
        "request on a browser push socket: {r:?}"
    );
    ensure!(
        b.ping(Duration::from_secs(5)).await,
        "no pong for a text ping"
    );
    let a = fx.connect(&fx.a).await?;
    let started = std::time::Instant::now();
    let first = fx
        .append_at_head(&a, &fx.a, 1, "push/1", 1)
        .await
        .map_err(e2s)?;
    let p = next_kind(&b, &["items", "head"], Duration::from_secs(10))
        .await
        .ok_or("no push for another device's append")?;
    eprintln!(
        "    push latency {} ms ({} at {first})",
        started.elapsed().as_millis(),
        p.kind
    );
    for (why, nonce) in [
        ("consumed", mdbn_wire::render::hex(&b.hello_nonce)),
        ("unissued", "11".repeat(32)),
        ("malformed", "zz".repeat(32)),
        ("empty", String::new()),
    ] {
        let opts = ConnectOpts {
            nonce: Some(nonce),
            origin: Some(origin.to_string()),
            ..ConnectOpts::default()
        };
        ensure!(
            matches!(Client::open(&t.ws, &fx.c, &opts).await, Err(e) if e.code == Code::Unauthenticated),
            "expected HTTP 401 at upgrade for a {why} nonce"
        );
    }
    // `Origin` is not authority: any origin may open a socket with a fresh
    // nonce, and nothing is served before a signed `hello`.
    let evil = browser(t, "https://evil.test");
    let anon = Client::open(&t.ws, &fx.c, &evil)
        .await
        .map_err(|e| format!("a foreign origin could not open a socket: {e:?}"))?;
    let r = anon
        .call(
            "subscribe",
            SubscribeParams {
                collection: fx.c,
                after: 0,
                inline_bytes: None,
            }
            .to_cbor(),
        )
        .await;
    ensure!(
        matches!(&r, Err(e) if e.code == Code::Unauthenticated),
        "subscribe before hello: {r:?}"
    );
    Ok(())
}

/// Ephemeral streams on browser sockets (`log-service-api.md` §8): membership
/// belongs to a connection, so the stream methods are the one kind of request a
/// push socket takes. A socket that closes leaves its streams, and the others
/// are told, without anyone polling.
pub(crate) async fn push_browser_streams(t: &Target, origin: &str) -> Result<(), String> {
    let fx = Fx::new(t).await?;
    let opts = browser(t, origin);
    let a = Client::connect_with(&t.ws, &fx.c, Cred::Device(&fx.a), &fx.cp, &opts)
        .await
        .map_err(e2s)?;
    let b = Client::connect_with(&t.ws, &fx.c, Cred::Device(&fx.b), &fx.cp, &opts)
        .await
        .map_err(e2s)?;
    let stream = B16([0x5e; 16]);
    let at = StreamRef {
        collection: fx.c,
        stream,
    }
    .to_cbor();
    // No subscription is needed to join a stream.
    a.call("stream_join", at.clone()).await.map_err(e2s)?;
    let r = b.call("stream_join", at.clone()).await.map_err(e2s)?;
    ensure!(
        crate::client::field(&r, 0) == Some(&Cbor::Array(vec![fx.a.id.to_cbor()])),
        "second joiner sees A: {r:?}"
    );
    let event = |p: &LsPush| StreamEvent::from_cbor(&p.payload).ok();
    let p = next_kind(&a, &["stream_event"], Duration::from_secs(10))
        .await
        .ok_or("no joined event on a browser socket")?;
    ensure!(
        event(&p).is_some_and(|e| e.device == fx.b.id && e.event == StreamEventKind::Joined),
        "joined event"
    );
    let message = fx.b.ephemeral(fx.c, stream, 1, b"presence".to_vec());
    b.call(
        "stream_send",
        StreamSendParams {
            collection: fx.c,
            stream,
            message: Bytes(message.clone()),
        }
        .to_cbor(),
    )
    .await
    .map_err(e2s)?;
    let p = next_kind(&a, &["stream_msg"], Duration::from_secs(10))
        .await
        .ok_or("no stream message on a browser socket")?;
    let m = StreamMsg::from_cbor(&p.payload).map_err(|e| e.to_string())?;
    ensure!(
        m.from == fx.b.id && m.message.0 == message,
        "message differs"
    );
    // The socket goes without a leave: the service says so.
    b.close();
    let p = next_kind(&a, &["stream_event"], Duration::from_secs(10))
        .await
        .ok_or("no left event when a member's socket closed")?;
    ensure!(
        event(&p).is_some_and(|e| e.device == fx.b.id && e.event == StreamEventKind::Left),
        "left event"
    );
    // Still push only for everything else.
    let r = a
        .call("head", HeadParams { collection: fx.c }.to_cbor())
        .await;
    ensure!(
        matches!(&r, Err(e) if e.code == Code::Forbidden && e.reason.as_deref() == Some("push_only")),
        "request on a browser push socket: {r:?}"
    );
    Ok(())
}

/// A device revoked by policy: its subscribed socket gets `closed(forbidden)`
/// and is then closed by the server, its writes are refused, and reconnecting
/// cannot subscribe again.
async fn push_policy_revocation(t: &Target, origin: &str) -> Result<(), String> {
    let fx = Fx::new(t).await?;
    let opts = browser(t, origin);
    let b = Client::connect_with(&t.ws, &fx.c, Cred::Device(&fx.b), &fx.cp, &opts)
        .await
        .map_err(e2s)?;
    subscribe(&b, fx.c).await?;
    let started = std::time::Instant::now();
    fx.policy(vec![PolicyOp::DeviceRevoke(DeviceRevoke {
        device: fx.b.id,
    })])
    .await
    .map_err(e2s)?;
    let p = next_kind(&b, &["closed"], Duration::from_secs(10))
        .await
        .ok_or("no closed push for the revoked device")?;
    let c = ClosedPush::from_cbor(&p.payload).map_err(|e| e.to_string())?;
    ensure!(c.reason == "forbidden", "closed reason {}", c.reason);
    let code = b.close_code(Duration::from_secs(10)).await;
    ensure!(
        code == Some(Some(CLOSE_FORBIDDEN)),
        "revoked socket close: {code:?}"
    );
    eprintln!(
        "    policy revocation to server close {} ms",
        started.elapsed().as_millis()
    );
    // A write from the revoked device (the SDK writes over HTTPS) is refused.
    let http = reqwest::Client::new();
    let h: HeadResult = HeadResult::from_cbor(
        &http_call(
            &http,
            &t.http,
            &fx.a,
            &fx.cp,
            "head",
            HeadParams { collection: fx.c }.to_cbor(),
        )
        .await
        .map_err(e2s)?,
    )
    .map_err(|e| e.to_string())?;
    let item = fx.entry(&fx.b, h.head + 1, h.head_chain, 1, "revoked/write");
    let w = http_call(
        &http,
        &t.http,
        &fx.b,
        &fx.cp,
        "append",
        AppendParams {
            collection: fx.c,
            expect_seq: h.head + 1,
            expect_prev: h.head_chain,
            items: vec![mdbn_wire::common::Bytes(item)],
        }
        .to_cbor(),
    )
    .await;
    ensure!(
        matches!(&w, Err(e) if e.code == Code::Forbidden),
        "revoked HTTPS write: {w:?}"
    );
    // A stale tab reconnecting: the socket opens, the subscription is refused.
    let again = Client::connect_with(&t.ws, &fx.c, Cred::Device(&fx.b), &fx.cp, &opts)
        .await
        .map_err(e2s)?;
    let s = subscribe(&again, fx.c).await;
    ensure!(
        s.as_ref().is_err_and(|e| e.contains("forbidden")),
        "revoked device resubscribed: {s:?}"
    );
    Ok(())
}

/// Device credentials revoked (sign-out of a lost device): a stale socket's next
/// request is refused, and a reconnect fails closed at `hello`.
pub(crate) async fn push_credential_revocation(t: &Target, origin: &str) -> Result<(), String> {
    let fx = Fx::new(t).await?;
    let opts = browser(t, origin);
    let b = Client::connect_with(&t.ws, &fx.c, Cred::Device(&fx.b), &fx.cp, &opts)
        .await
        .map_err(e2s)?;
    subscribe(&b, fx.c).await?;
    fx.cpc
        .call(
            "revoke_device_credentials",
            map(vec![(0, fx.b.id.to_cbor())]),
        )
        .await
        .map_err(e2s)?;
    let again = Client::connect_with(&t.ws, &fx.c, Cred::Device(&fx.b), &fx.cp, &opts).await;
    ensure!(
        matches!(&again, Err(e) if e.code == Code::Forbidden
            && e.reason.as_deref() == Some("credentials_revoked")),
        "reconnect after credential revocation: {:?}",
        again.err()
    );
    Ok(())
}

/// A session whose token expired gets no more pushes: the server closes it with
/// the expired code on the next push, and the client reconnects with a new token.
pub(crate) async fn push_expired_session(t: &Target, origin: &str) -> Result<(), String> {
    let fx = Fx::new(t).await?;
    let opts = ConnectOpts {
        exp: Some(now_ms() + 3_000),
        ..browser(t, origin)
    };
    let b = Client::connect_with(&t.ws, &fx.c, Cred::Device(&fx.b), &fx.cp, &opts)
        .await
        .map_err(e2s)?;
    subscribe(&b, fx.c).await?;
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    let a = fx.connect(&fx.a).await?;
    fx.append_at_head(&a, &fx.a, 1, "after-expiry", 1)
        .await
        .map_err(e2s)?;
    let code = b.close_code(Duration::from_secs(10)).await;
    ensure!(
        code == Some(Some(CLOSE_EXPIRED)),
        "expired session close: {code:?}"
    );
    ensure!(
        b.drain()
            .await
            .iter()
            .all(|p| p.kind != "items" && p.kind != "head"),
        "an expired session received data"
    );
    Ok(())
}

/// Longer than an idle Durable Object stays in memory, so the actor has
/// hibernated and holds nothing but its sockets' attachments.
const HIBERNATED: Duration = Duration::from_secs(15);

/// A browser socket (A) and a device session (B) of a new collection, both
/// joined to `stream`, with A having heard B join.
async fn joined_pair(
    t: &Target,
    origin: &str,
    stream: B16,
) -> Result<(Fx, Client, Client), String> {
    let fx = Fx::new(t).await?;
    let a = Client::connect_with(
        &t.ws,
        &fx.c,
        Cred::Device(&fx.a),
        &fx.cp,
        &browser(t, origin),
    )
    .await
    .map_err(e2s)?;
    let b = Client::connect(&t.ws, &fx.c, Cred::Device(&fx.b), &fx.cp)
        .await
        .map_err(e2s)?;
    let at = StreamRef {
        collection: fx.c,
        stream,
    }
    .to_cbor();
    a.call("stream_join", at.clone()).await.map_err(e2s)?;
    b.call("stream_join", at).await.map_err(e2s)?;
    let p = next_kind(&a, &["stream_event"], Duration::from_secs(10))
        .await
        .ok_or("no joined event")?;
    ensure!(
        StreamEvent::from_cbor(&p.payload)
            .is_ok_and(|e| e.device == fx.b.id && e.event == StreamEventKind::Joined),
        "joined event"
    );
    Ok((fx, a, b))
}

/// Stream membership belongs to the connection, not to the actor's memory.
/// After the actor hibernates, a member that only listened is still joined
/// whether the first thing to wake it is a message or a member's socket
/// closing, and waking announces nobody again.
async fn push_streams_outlive_hibernation(t: &Target, origin: &str) -> Result<(), String> {
    let stream = B16([0x1d; 16]);
    // Two collections are two actors, so one wait covers both ways of waking.
    let (fx, a, b) = joined_pair(t, origin, stream).await?;
    let (gx, c, d) = joined_pair(t, origin, stream).await?;
    let quiet = ["stream_event", "stream_msg"];
    let (first, second) = tokio::join!(
        next_kind(&a, &quiet, HIBERNATED),
        next_kind(&c, &quiet, HIBERNATED)
    );
    ensure!(
        first.is_none() && second.is_none(),
        "a push while nothing happened"
    );

    // Woken by a message.
    let message = fx.b.ephemeral(fx.c, stream, 1, b"after sleep".to_vec());
    let sent = b
        .call(
            "stream_send",
            StreamSendParams {
                collection: fx.c,
                stream,
                message: Bytes(message.clone()),
            }
            .to_cbor(),
        )
        .await
        .map_err(|e| format!("send after hibernation: {}", e2s(e)))?;
    ensure!(
        crate::client::field(&sent, 0) == Some(&Cbor::Uint(1)),
        "delivered to the one other member: {sent:?}"
    );
    let p = next_kind(&a, &quiet, Duration::from_secs(10))
        .await
        .ok_or("no message after hibernation")?;
    ensure!(p.kind == "stream_msg", "a {} before the message", p.kind);
    let m = StreamMsg::from_cbor(&p.payload).map_err(|e| e.to_string())?;
    ensure!(
        m.from == fx.b.id && m.message.0 == message,
        "message differs"
    );

    // Woken by a member's socket closing.
    d.close();
    let p = next_kind(&c, &quiet, Duration::from_secs(10))
        .await
        .ok_or("no left event for a socket that closed during hibernation")?;
    ensure!(
        p.kind == "stream_event"
            && StreamEvent::from_cbor(&p.payload)
                .is_ok_and(|e| e.device == gx.b.id && e.event == StreamEventKind::Left),
        "left event"
    );
    // The listener itself is still joined: a newcomer finds it there.
    let again = Client::connect(&t.ws, &gx.c, Cred::Device(&gx.b), &gx.cp)
        .await
        .map_err(e2s)?;
    let r = again
        .call(
            "stream_join",
            StreamRef {
                collection: gx.c,
                stream,
            }
            .to_cbor(),
        )
        .await
        .map_err(e2s)?;
    ensure!(
        crate::client::field(&r, 0) == Some(&Cbor::Array(vec![gx.a.id.to_cbor()])),
        "the listener is still joined: {r:?}"
    );
    Ok(())
}

/// Membership events are sent up to their budget per window. The event that does
/// not fit closes the socket instead of being dropped, the streams' other
/// members are told it left, and its client can join again.
async fn push_membership_overflow(t: &Target, origin: &str) -> Result<(), String> {
    let stream = B16([0x3f; 16]);
    let (fx, a, b) = joined_pair(t, origin, stream).await?;
    let event = StreamEvent {
        collection: fx.c,
        stream,
        device: fx.a.id,
        event: StreamEventKind::Joined,
    };
    let size = frame_bytes(&LsPush {
        kind: "stream_event".into(),
        payload: event.to_cbor(),
    })
    .len();
    let fits = MEMBERSHIP_QUEUE_BYTES / size;
    let events = |n: usize| {
        let url = format!(
            "{}/debug/stream_events/{}/{}/{n}",
            t.http,
            fx.c.to_hex(),
            fx.a.id.to_hex()
        );
        async move {
            let r = reqwest::Client::new().post(url).send().await;
            let r = r.map_err(|e| e.to_string())?;
            ensure!(r.status().is_success(), "stream_events: {}", r.status());
            Ok(())
        }
    };
    let window = Duration::from_millis(1_100);
    // B's own `joined` counted against A's first window.
    tokio::time::sleep(window).await;
    events(fits).await?;
    for i in 0..fits {
        ensure!(
            next_kind(&a, &["stream_event"], Duration::from_secs(10))
                .await
                .is_some(),
            "event {i} of {fits} within the budget"
        );
    }
    ensure!(
        a.ping(Duration::from_secs(5)).await,
        "the socket closed within the budget"
    );
    tokio::time::sleep(window).await;
    events(fits + 1).await?;
    let code = a.close_code(Duration::from_secs(10)).await;
    ensure!(
        code == Some(Some(CLOSE_OVERFLOW)),
        "close over the budget: {code:?}"
    );
    // Ends the connection, so the service hears of the close it started.
    drop(a);
    let p = next_kind(&b, &["stream_event"], Duration::from_secs(10))
        .await
        .ok_or("no left event for the closed socket")?;
    ensure!(
        StreamEvent::from_cbor(&p.payload)
            .is_ok_and(|e| e.device == fx.a.id && e.event == StreamEventKind::Left),
        "left event"
    );
    let p = next_kind(&b, &["stream_event"], window).await;
    ensure!(p.is_none(), "told twice that the socket left: {p:?}");
    // Membership goes on as before, for the one that stayed and the one back.
    let again = Client::connect_with(
        &t.ws,
        &fx.c,
        Cred::Device(&fx.a),
        &fx.cp,
        &browser(t, origin),
    )
    .await
    .map_err(e2s)?;
    let at = StreamRef {
        collection: fx.c,
        stream,
    }
    .to_cbor();
    let r = again.call("stream_join", at).await.map_err(e2s)?;
    ensure!(
        crate::client::field(&r, 0) == Some(&Cbor::Array(vec![fx.b.id.to_cbor()])),
        "B is still joined: {r:?}"
    );
    let p = next_kind(&b, &["stream_event"], Duration::from_secs(10))
        .await
        .ok_or("no joined event after reconnecting")?;
    ensure!(
        StreamEvent::from_cbor(&p.payload)
            .is_ok_and(|e| e.device == fx.a.id && e.event == StreamEventKind::Joined),
        "joined event after reconnecting"
    );
    Ok(())
}

type PushFn = for<'a> fn(
    &'a Target,
    &'a str,
) -> std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>,
>;

macro_rules! case {
    ($f:ident) => {
        (stringify!($f), (|t, o| Box::pin($f(t, o))) as PushFn)
    };
}

/// Run the push cases; `origin` is the browser `Origin` sent at the upgrade.
pub async fn run(t: &Target, origin: &str) -> Vec<CaseResult> {
    let cases = [
        case!(push_browser_session),
        case!(push_browser_streams),
        case!(push_streams_outlive_hibernation),
        case!(push_membership_overflow),
        case!(push_policy_revocation),
        case!(push_credential_revocation),
        case!(push_expired_session),
    ];
    let mut out = Vec::new();
    for (name, f) in cases {
        let start = std::time::Instant::now();
        let outcome = match tokio::time::timeout(Duration::from_secs(120), f(t, origin)).await {
            Ok(r) => r,
            Err(_) => Err("timed out".into()),
        };
        out.push(CaseResult {
            name,
            outcome,
            skipped: false,
            ms: start.elapsed().as_millis(),
        });
    }
    out
}
