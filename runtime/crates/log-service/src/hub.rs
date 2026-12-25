//! Connection-level state of one collection: subscriptions (§9) and ephemeral
//! per-record streams (§8).
//!
//! Nothing here is durable (I11). The Durable Object keeps one hub in memory and
//! rebuilds subscriptions and stream membership from WebSocket attachments after
//! hibernation; the Postgres gateway keeps one hub per collection it serves, with
//! connections routed to it by collection.

use std::collections::BTreeMap;

use mdbn_wire::common::{B16, Bytes, Uuid};
use mdbn_wire::envelope::{Item, ItemKind};
use mdbn_wire::log_service::{
    ClosedPush, HeadPush, ItemsPush, LsPush, SeqItem, StreamEvent, StreamEventKind, StreamMsg,
};
use mdbn_wire::schema::Wire;

use crate::error::{Code, Result, ServiceError};
use crate::limits::*;
use crate::model::CommitNotice;

/// A session (one connection) ID, unique within a host.
pub type SessionId = u64;

/// How a push may be treated under backpressure (§9, §11).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushClass {
    /// `items`: may be replaced by a `head` push of the same collection.
    Items,
    /// `head`, `closed`: state; never dropped.
    State,
    /// Ephemeral stream messages: dropped first.
    Ephemeral,
    /// `stream_event`: who is joined. Never dropped: a session that missed a
    /// `left` would show that device until it reconnected.
    Membership,
}

/// A push addressed to a session.
#[derive(Debug, Clone, PartialEq)]
pub struct Push {
    /// Target.
    pub to: SessionId,
    /// Frame payload.
    pub push: LsPush,
    /// Class.
    pub class: PushClass,
    /// For `Items`: the equivalent `head` push used when coalescing.
    pub fallback: Option<LsPush>,
}

#[derive(Debug, Clone)]
struct Sub {
    device: Option<Uuid>,
    inline_bytes: u64,
}

#[derive(Debug, Clone)]
struct Member {
    device: Uuid,
}

/// A token bucket's limits: `msgs` a second up to `burst` at once, and as
/// many bytes a second as at once.
#[derive(Debug, Clone, Copy)]
struct Limit {
    msgs: u64,
    burst: u64,
    bytes: u64,
}

/// Sends on one stream: 30 messages and 256 KiB a second, one second of burst.
const SEND: Limit = Limit {
    msgs: EPH_RATE_MSGS,
    burst: EPH_RATE_MSGS,
    bytes: EPH_RATE_BYTES,
};
/// Stream joins.
const JOIN: Limit = Limit {
    msgs: EPH_JOIN_RATE,
    burst: EPH_MAX_STREAMS_PER_CONN as u64,
    bytes: 0,
};

/// Token buckets: messages (in thousandths) and bytes.
#[derive(Debug, Clone)]
struct Rate {
    msgs_milli: u64,
    bytes: u64,
    at: i64,
}

impl Rate {
    fn full(limit: Limit, now: i64) -> Self {
        Rate {
            msgs_milli: limit.burst * 1000,
            bytes: limit.bytes,
            at: now,
        }
    }

    /// Refill for the time since the last use. True when full again.
    fn refill(&mut self, limit: Limit, now: i64) -> bool {
        let dt = (now - self.at).clamp(0, 60_000) as u64;
        self.msgs_milli = (self.msgs_milli + dt * limit.msgs).min(limit.burst * 1000);
        self.bytes = (self.bytes + dt * limit.bytes / 1000).min(limit.bytes);
        self.at = now;
        self.msgs_milli == limit.burst * 1000 && self.bytes == limit.bytes
    }

    /// Take one message of `len` bytes, or say how many milliseconds until
    /// it fits.
    fn take(&mut self, limit: Limit, len: u64, now: i64) -> std::result::Result<(), u64> {
        self.refill(limit, now);
        if self.msgs_milli < 1000 || self.bytes < len {
            return Err(((1000 - self.msgs_milli.min(1000)) / limit.msgs)
                .max(len.saturating_sub(self.bytes) * 1000 / limit.bytes.max(1))
                .max(1));
        }
        self.msgs_milli -= 1000;
        self.bytes -= len;
        Ok(())
    }
}

/// What one session (connection) may still do on the streams. It lasts as
/// long as the connection: leaving a stream and joining it again does not
/// refill it.
#[derive(Debug)]
struct Conn {
    /// Streams joined.
    joined: usize,
    /// Joins.
    joins: Rate,
    /// Sends, per stream. Kept after a leave until refilled.
    sends: BTreeMap<B16, Rate>,
}

impl Conn {
    fn new(now: i64) -> Self {
        Conn {
            joined: 0,
            joins: Rate::full(JOIN, now),
            sends: BTreeMap::new(),
        }
    }
}

/// Subscriptions and streams of one collection.
#[derive(Debug)]
pub struct Hub {
    collection: Uuid,
    subs: BTreeMap<SessionId, Sub>,
    streams: BTreeMap<B16, BTreeMap<SessionId, Member>>,
    conns: BTreeMap<SessionId, Conn>,
}

fn push(kind: &str, payload: impl Wire) -> LsPush {
    LsPush {
        kind: kind.to_string(),
        payload: payload.to_cbor(),
    }
}

impl Hub {
    /// A hub for one collection.
    pub fn new(collection: Uuid) -> Self {
        Hub {
            collection,
            subs: BTreeMap::new(),
            streams: BTreeMap::new(),
            conns: BTreeMap::new(),
        }
    }

    /// Number of subscribers.
    pub fn subscriber_count(&self) -> usize {
        self.subs.len()
    }

    /// Subscribe (one per connection per collection; a second replaces the first).
    pub fn subscribe(&mut self, s: SessionId, device: Option<Uuid>, inline_bytes: Option<u64>) {
        self.subs.insert(
            s,
            Sub {
                device,
                inline_bytes: inline_bytes.unwrap_or(DEFAULT_INLINE_BYTES),
            },
        );
    }

    /// Unsubscribe.
    pub fn unsubscribe(&mut self, s: SessionId) {
        self.subs.remove(&s);
    }

    /// End all subscriptions when the collection has been permanently deleted.
    pub fn close_gone(&mut self) -> Vec<Push> {
        let mut out = Vec::new();
        for &s in self.subs.keys() {
            out.push(Push {
                to: s,
                push: push(
                    "closed",
                    ClosedPush {
                        collection: self.collection,
                        reason: "gone".into(),
                    },
                ),
                class: PushClass::State,
                fallback: None,
            });
        }
        self.subs.clear();
        let sessions: Vec<_> = self.conns.keys().copied().collect();
        for s in sessions {
            self.disconnect(s);
        }
        out
    }

    /// Pushes after a commit. `items` are the new items when the committer has them
    /// (DO); otherwise only `head` pushes are produced unless `items` is given.
    pub fn on_commit(&mut self, n: &CommitNotice, items: &[(u64, Vec<u8>)]) -> Vec<Push> {
        let mut out = Vec::new();
        if n.gone {
            return self.close_gone();
        }
        out.extend(self.close_devices(&n.revoked, "forbidden"));
        if n.first == 0 {
            return out;
        }
        let head = HeadPush {
            collection: n.collection,
            head: n.head,
            head_chain: n.head_chain,
        };
        let size: u64 = items.iter().map(|(_, b)| b.len() as u64).sum();
        let full = !items.is_empty() && items[0].0 == n.first && items.last().unwrap().0 == n.head;
        for (&s, sub) in &self.subs {
            if full && size <= sub.inline_bytes {
                out.push(Push {
                    to: s,
                    push: push(
                        "items",
                        ItemsPush {
                            collection: n.collection,
                            items: items
                                .iter()
                                .map(|(seq, b)| SeqItem {
                                    seq: *seq,
                                    item: Bytes(b.clone()),
                                })
                                .collect(),
                            head: n.head,
                            head_chain: n.head_chain,
                        },
                    ),
                    class: PushClass::Items,
                    fallback: Some(push("head", head.clone())),
                });
            } else {
                out.push(Push {
                    to: s,
                    push: push("head", head.clone()),
                    class: PushClass::State,
                    fallback: None,
                });
            }
        }
        out
    }

    /// Close the subscriptions and streams of revoked devices.
    pub fn close_devices(&mut self, devices: &[Uuid], reason: &str) -> Vec<Push> {
        if devices.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        let hit: Vec<SessionId> = self
            .subs
            .iter()
            .filter(|(_, s)| s.device.is_some_and(|d| devices.contains(&d)))
            .map(|(k, _)| *k)
            .collect();
        for s in &hit {
            self.subs.remove(s);
            out.push(Push {
                to: *s,
                push: push(
                    "closed",
                    ClosedPush {
                        collection: self.collection,
                        reason: reason.into(),
                    },
                ),
                class: PushClass::State,
                fallback: None,
            });
        }
        let members: Vec<SessionId> = self
            .streams
            .values()
            .flat_map(|m| {
                m.iter()
                    .filter(|(_, v)| devices.contains(&v.device))
                    .map(|(k, _)| *k)
            })
            .collect();
        for s in members {
            out.extend(self.disconnect(s));
        }
        out
    }

    fn event(
        &self,
        stream: &B16,
        device: Uuid,
        ev: StreamEventKind,
        except: SessionId,
    ) -> Vec<Push> {
        let Some(m) = self.streams.get(stream) else {
            return vec![];
        };
        m.keys()
            .filter(|s| **s != except)
            .map(|s| Push {
                to: *s,
                push: push(
                    "stream_event",
                    StreamEvent {
                        collection: self.collection,
                        stream: *stream,
                        device,
                        event: ev,
                    },
                ),
                class: PushClass::Membership,
                fallback: None,
            })
            .collect()
    }

    /// Join a stream. Returns the devices already joined and the `joined` events.
    pub fn join(
        &mut self,
        s: SessionId,
        device: Uuid,
        stream: B16,
        now: i64,
    ) -> Result<(Vec<Uuid>, Vec<Push>)> {
        let mut out = Vec::new();
        let rl = |what: &str| ServiceError::reason(Code::RateLimited, what).retry(1000);
        let exists = self
            .streams
            .get(&stream)
            .is_some_and(|m| m.contains_key(&s));
        if !exists {
            if !self.streams.contains_key(&stream) && self.streams.len() >= EPH_MAX_STREAMS {
                return Err(rl("streams_per_collection"));
            }
            if self
                .streams
                .get(&stream)
                .is_some_and(|m| m.len() >= EPH_MAX_SESSIONS)
            {
                return Err(rl("sessions_per_stream"));
            }
            let conn = self.conns.entry(s).or_insert_with(|| Conn::new(now));
            if conn.joined >= EPH_MAX_STREAMS_PER_CONN {
                return Err(rl("streams_per_connection"));
            }
            if let Err(wait) = conn.joins.take(JOIN, 0, now) {
                return Err(ServiceError::reason(Code::RateLimited, "stream_joins").retry(wait));
            }
            // Send budgets of streams left since, once refilled, are as good
            // as new ones.
            let joined: Vec<B16> = self.streams_of(s);
            let conn = self.conns.get_mut(&s).expect("inserted above");
            conn.sends
                .retain(|stream, rate| joined.contains(stream) || !rate.refill(SEND, now));
        }
        let others: Vec<Uuid> = self
            .streams
            .get(&stream)
            .map(|m| {
                m.iter()
                    .filter(|(k, _)| **k != s)
                    .map(|(_, v)| v.device)
                    .collect()
            })
            .unwrap_or_default();
        if !exists {
            self.insert_member(s, device, stream, now);
            out.extend(self.event(&stream, device, StreamEventKind::Joined, s));
        }
        Ok((others, out))
    }

    fn insert_member(&mut self, s: SessionId, device: Uuid, stream: B16, now: i64) {
        self.streams
            .entry(stream)
            .or_default()
            .insert(s, Member { device });
        self.conns.entry(s).or_insert_with(|| Conn::new(now)).joined += 1;
    }

    /// For hosts that rebuild state: put a session back into a stream it had
    /// joined, without events. The other members never saw it leave.
    pub fn restore_member(&mut self, s: SessionId, device: Uuid, stream: B16, now: i64) {
        if !self
            .streams
            .get(&stream)
            .is_some_and(|m| m.contains_key(&s))
        {
            self.insert_member(s, device, stream, now);
        }
    }

    /// The streams a session has joined (hosts persist them across hibernation).
    pub fn streams_of(&self, s: SessionId) -> Vec<B16> {
        self.streams
            .iter()
            .filter(|(_, m)| m.contains_key(&s))
            .map(|(k, _)| *k)
            .collect()
    }

    /// Leave a stream.
    pub fn leave(&mut self, s: SessionId, stream: &B16) -> Vec<Push> {
        let Some(m) = self.streams.get_mut(stream) else {
            return vec![];
        };
        let Some(v) = m.remove(&s) else { return vec![] };
        // The connection keeps its budgets until it closes.
        if let Some(conn) = self.conns.get_mut(&s) {
            conn.joined -= 1;
        }
        let out = self.event(stream, v.device, StreamEventKind::Left, s);
        if self.streams.get(stream).is_some_and(|m| m.is_empty()) {
            self.streams.remove(stream);
        }
        out
    }

    /// Send a message: validates the ephemeral envelope and the limits, and fans out
    /// to every other joined session. Returns how many sessions it was queued for.
    pub fn send(
        &mut self,
        s: SessionId,
        stream: B16,
        message: Vec<u8>,
        now: i64,
    ) -> Result<(u64, Vec<Push>)> {
        self.send_with_budget(s, stream, message, now, &crate::decode::Budget::default())
    }

    /// Send an ephemeral envelope with its enclosing frame's decode budget.
    pub fn send_with_budget(
        &mut self,
        s: SessionId,
        stream: B16,
        message: Vec<u8>,
        now: i64,
        budget: &crate::decode::Budget,
    ) -> Result<(u64, Vec<Push>)> {
        if message.len() > EPH_MAX_MESSAGE {
            return Err(ServiceError::reason(Code::TooLarge, "message"));
        }
        let mut out = Vec::new();
        let from = self
            .streams
            .get(&stream)
            .and_then(|m| m.get(&s))
            .ok_or_else(|| ServiceError::reason(Code::Forbidden, "not_joined"))?
            .device;
        let it = budget.wire::<Item>(&message)?;
        if it.check_shape().is_err()
            || it.kind != ItemKind::Ephemeral
            || it.collection != self.collection
            || it.stream != Some(stream)
            || it.signer != Some(from)
        {
            return Err(ServiceError::invalid("shape").msg("ephemeral envelope"));
        }
        let rate = self
            .conns
            .get_mut(&s)
            .expect("a member has a connection")
            .sends
            .entry(stream)
            .or_insert_with(|| Rate::full(SEND, now));
        if let Err(wait) = rate.take(SEND, message.len() as u64, now) {
            return Err(ServiceError::reason(Code::RateLimited, "stream_rate").retry(wait));
        }
        let msg = StreamMsg {
            collection: self.collection,
            stream,
            from,
            message: Bytes(message),
        };
        let targets: Vec<SessionId> = self.streams[&stream]
            .keys()
            .filter(|k| **k != s)
            .copied()
            .collect();
        for t in &targets {
            out.push(Push {
                to: *t,
                push: push("stream_msg", msg.clone()),
                class: PushClass::Ephemeral,
                fallback: None,
            });
        }
        Ok((targets.len() as u64, out))
    }

    /// A connection closed: leave everything.
    pub fn disconnect(&mut self, s: SessionId) -> Vec<Push> {
        self.subs.remove(&s);
        let mut out = Vec::new();
        for st in self.streams_of(s) {
            out.extend(self.leave(s, &st));
        }
        self.conns.remove(&s);
        out
    }

    /// For hosts that rebuild state: is the session subscribed?
    pub fn is_subscribed(&self, s: SessionId) -> bool {
        self.subs.contains_key(&s)
    }

    /// The session's subscription `inline_bytes`, if subscribed (hosts persist it
    /// across hibernation).
    pub fn subscription(&self, s: SessionId) -> Option<u64> {
        self.subs.get(&s).map(|x| x.inline_bytes)
    }

    /// The collection.
    pub fn collection(&self) -> Uuid {
        self.collection
    }
}

/// The size a push's frame will have on the wire (for queue accounting).
pub fn frame_bytes(p: &LsPush) -> Vec<u8> {
    mdbn_wire::log_service::LsFrame::Push(p.clone())
        .to_bytes()
        .expect("push encodes")
}
