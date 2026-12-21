//! Ephemeral per-record streams (`log-service-api.md` §8), as presence and
//! rooms both use them: the host's link to the service, one [`Channel`] per
//! record and purpose (join, refusal, backoff, membership, rejoin after a
//! rekey), and sealing and opening what travels on them.
//!
//! Nothing here is stored and nothing is sent on a timer.

use std::collections::BTreeMap;

use mdbn_wire::common::{B16, Bytes, Uuid};
use mdbn_wire::envelope::{Item, ItemKind};
use mdbn_wire::log_service::StreamEventKind;
use mdbn_wire::schema::Wire;

use super::Replica;
use super::append::Inflight;
use crate::crypto::keys::StreamPurpose;
use crate::log::{LogError, LogErrorCode, LogReply, LogRequest, LogResponse};
use crate::store::Store;

/// First wait before trying a stream call again after a failure that names
/// no wait; joins double it each time, up to [`MAX_RETRY_MS`].
const RETRY_MS: i64 = 5_000;
const MAX_RETRY_MS: i64 = 5 * 60_000;
/// The log service's limit on one stream message.
const MAX_MESSAGE_BYTES: usize = 16 * 1024;
/// The log service's limit on the sessions in one stream: a service that
/// names more devices than that is not believed past it.
const MAX_MEMBERS: usize = 64;

#[derive(Debug, Default)]
pub(crate) struct Streams {
    /// The host's stream transport is connected ([`Replica::set_stream_link`]).
    pub(super) link: bool,
    /// Streams joined or being joined, to their purpose and record.
    by_id: BTreeMap<B16, (StreamPurpose, Uuid)>,
}

impl Streams {
    /// The service no longer has this replica in `stream`, or never did.
    pub(super) fn forget(&mut self, stream: B16) {
        self.by_id.remove(&stream);
    }
}

/// One record's stream for one purpose.
#[derive(Debug, Default)]
pub(super) struct Channel {
    state: State,
    /// The other devices' connections in the stream, by device. Nothing is
    /// sent while it is empty: a replica alone on a record costs the service
    /// nothing after its join.
    members: BTreeMap<Uuid, u32>,
    /// Membership events that arrived while the join was unanswered, as a net
    /// change in connections per device. A host may hand the replica a call's
    /// answer after the pushes that followed it on the wire, so these are
    /// later than the answer's list and are applied on top of it.
    early: BTreeMap<Uuid, i64>,
    /// Earliest next send or join attempt (host clock).
    pub(super) not_before: i64,
    /// Joins in a row that got no usable answer: they back off.
    join_failures: u32,
}

/// The stream under the epoch it was joined in.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum State {
    #[default]
    Idle,
    Joining(B16, u64),
    Joined(B16, u64),
    /// The service refused the join for what this device is, not for load:
    /// asking again on the same connection would get the same answer. A new
    /// stream link tries once more.
    Refused,
}

/// A join that was asked for: the stream and the epoch it belongs to.
pub(super) struct Joining(B16, u64);

/// What a join's answer did to a [`Channel`].
pub(super) enum JoinAnswer {
    /// Not the answer to the join in progress: nothing changed.
    Stale,
    /// Joined. `gone` are devices that came and left again before the answer
    /// was heard: forget what they said in between.
    Joined { gone: Vec<Uuid> },
    /// Not joined: nobody remote is known.
    Failed,
}

/// What a membership event did to a [`Channel`].
pub(super) enum Membership {
    Unchanged,
    /// A connection of this device joined (possibly not its first).
    Came,
    /// The device's last connection left.
    Went(Uuid),
}

/// Why a message did not go out.
pub(super) enum SendFailure {
    /// The channel has moved on from that stream.
    Stale,
    /// The service no longer has us in the stream: join again.
    Rejoin,
    /// Load or the connection: wait this long.
    Retry(i64),
    /// The service refused that message for what it was.
    Refused,
}

impl Channel {
    /// The stream this channel is joined on.
    pub(super) fn joined(&self) -> Option<B16> {
        match self.state {
            State::Joined(stream, _) => Some(stream),
            State::Idle | State::Joining(..) | State::Refused => None,
        }
    }

    /// Joined, with another device to talk to.
    pub(super) fn reaches_someone(&self) -> bool {
        self.joined().is_some() && !self.members.is_empty()
    }

    /// The other devices in the stream.
    pub(super) fn devices(&self) -> impl Iterator<Item = &Uuid> {
        self.members.keys()
    }

    /// Whether `stream` is the one joined or being joined. A message or an
    /// event can reach the replica before the answer to its own join.
    pub(super) fn hears(&self, stream: B16) -> bool {
        matches!(self.state, State::Joining(id, _) | State::Joined(id, _) if id == stream)
    }

    /// Nothing is joined and nobody remote is known.
    pub(super) fn reset(&mut self) {
        *self = Channel::default();
    }

    /// The stream to leave: joined or joining, and either no longer wanted
    /// or under an epoch that is no longer current.
    pub(super) fn stale(&self, wanted: bool, epoch: Option<u64>) -> Option<B16> {
        match self.state {
            State::Idle | State::Refused => None,
            State::Joining(id, e) | State::Joined(id, e) => {
                (!wanted || Some(e) != epoch).then_some(id)
            }
        }
    }

    /// The join [`Replica::stream_join`] asked for is on its way.
    pub(super) fn joining(&mut self, Joining(stream, epoch): Joining) {
        self.state = State::Joining(stream, epoch);
    }

    /// Idle, and due to try a join.
    pub(super) fn wants_join(&self, now: i64) -> bool {
        self.state == State::Idle && now >= self.not_before
    }

    /// When the channel next needs a step: a join retry, or `not_before` for
    /// a joined channel with something `pending`.
    pub(super) fn wakeup(&self, pending: bool) -> Option<i64> {
        match self.state {
            State::Idle => (self.not_before > 0).then_some(self.not_before),
            State::Joining(..) | State::Refused => None,
            State::Joined(..) => pending.then_some(self.not_before),
        }
    }

    pub(super) fn on_joined(
        &mut self,
        stream: B16,
        reply: &LogReply,
        own: &Uuid,
        now: i64,
    ) -> JoinAnswer {
        let State::Joining(id, epoch) = self.state else {
            return JoinAnswer::Stale; // the link ended or the record was dropped meanwhile
        };
        if id != stream {
            return JoinAnswer::Stale; // an answer for the stream of an earlier epoch
        }
        match reply {
            Ok(LogResponse::StreamJoined(devices)) => {
                self.state = State::Joined(stream, epoch);
                self.not_before = 0;
                self.join_failures = 0;
                self.members.clear();
                for device in devices {
                    if device != own && has_room(&self.members, device) {
                        *self.members.entry(*device).or_default() += 1;
                    }
                }
                // What happened after the service answered, heard before the
                // answer was.
                let mut gone = Vec::new();
                for (device, change) in std::mem::take(&mut self.early) {
                    let connections = i64::from(self.members.remove(&device).unwrap_or(0)) + change;
                    match u32::try_from(connections) {
                        Ok(connections) if connections > 0 && has_room(&self.members, &device) => {
                            self.members.insert(device, connections);
                        }
                        _ => gone.push(device),
                    }
                }
                JoinAnswer::Joined { gone }
            }
            other => {
                self.early.clear();
                match retry_ms(other) {
                    Some(wait) => {
                        let backoff = RETRY_MS
                            .saturating_mul(1 << self.join_failures.min(8))
                            .min(MAX_RETRY_MS);
                        self.join_failures = self.join_failures.saturating_add(1);
                        self.state = State::Idle;
                        self.not_before = now.saturating_add(wait.max(backoff));
                    }
                    None => self.state = State::Refused,
                }
                JoinAnswer::Failed
            }
        }
    }

    pub(super) fn on_event(
        &mut self,
        stream: B16,
        device: Uuid,
        own: &Uuid,
        event: StreamEventKind,
    ) -> Membership {
        if device == *own {
            return Membership::Unchanged;
        }
        match self.state {
            State::Joined(id, _) if id == stream => {}
            State::Joining(id, _) if id == stream => {
                if !has_room(&self.early, &device) {
                    return Membership::Unchanged;
                }
                // The join is not answered yet: keep it for the answer.
                *self.early.entry(device).or_default() += match event {
                    StreamEventKind::Joined => 1,
                    StreamEventKind::Left => -1,
                };
                return Membership::Unchanged;
            }
            _ => return Membership::Unchanged,
        }
        match event {
            StreamEventKind::Joined => {
                if !has_room(&self.members, &device) {
                    return Membership::Unchanged;
                }
                *self.members.entry(device).or_default() += 1;
                Membership::Came
            }
            StreamEventKind::Left => {
                // One event per connection: the device is gone with its last.
                let Some(connections) = self.members.get_mut(&device) else {
                    return Membership::Unchanged;
                };
                *connections -= 1;
                if *connections > 0 {
                    return Membership::Unchanged;
                }
                self.members.remove(&device);
                Membership::Went(device)
            }
        }
    }

    /// A device heard from is in the stream, whatever the events said.
    /// Returns whether this joined channel had not counted it.
    pub(super) fn count_in(&mut self, device: Uuid) -> bool {
        if self.joined().is_none()
            || self.members.contains_key(&device)
            || !has_room(&self.members, &device)
        {
            return false;
        }
        self.members.insert(device, 1);
        true
    }

    pub(super) fn send_failure(&self, stream: B16, reply: &LogReply) -> SendFailure {
        if self.joined() != Some(stream) {
            return SendFailure::Stale;
        }
        if matches!(
            reply,
            Err(LogError::Service {
                code: LogErrorCode::Forbidden,
                ..
            })
        ) {
            return SendFailure::Rejoin;
        }
        match retry_ms(reply) {
            Some(wait) => SendFailure::Retry(wait),
            None => SendFailure::Refused,
        }
    }
}

/// Whether `counted` may count `device`: it does already, or it is under the
/// service's limit for one stream.
fn has_room<V>(counted: &BTreeMap<Uuid, V>, device: &Uuid) -> bool {
    counted.contains_key(device) || counted.len() < MAX_MEMBERS
}

/// How long to wait before repeating a stream call that failed, or `None`
/// when repeating it cannot help: the answer was about the caller or the
/// request, not about load or the connection. The service's own figure is
/// taken up to [`MAX_RETRY_MS`].
fn retry_ms(reply: &LogReply) -> Option<i64> {
    match reply {
        Err(LogError::Service {
            code: LogErrorCode::RateLimited | LogErrorCode::Unavailable,
            retry_after_ms,
            ..
        }) => Some(retry_after_ms.map_or(RETRY_MS, |ms| {
            i64::try_from(ms).map_or(MAX_RETRY_MS, |ms| ms.min(MAX_RETRY_MS))
        })),
        Err(LogError::Service { .. }) => None,
        // No answer, or an answer of the wrong shape.
        _ => Some(RETRY_MS),
    }
}

impl<S: Store> Replica<S> {
    /// HOST ONLY: whether ephemeral stream calls can reach the log service now.
    /// A host with one socket for everything calls this beside its log session
    /// bind and retire; a host whose requests go over HTTPS calls it as its push
    /// socket comes and goes. Going down empties every remote peer list and
    /// takes every room's link away.
    pub fn set_stream_link(&mut self, up: bool) {
        if self.streams.link == up {
            return;
        }
        self.streams.link = up;
        if !up {
            self.streams.by_id.clear();
            self.presence_unlink();
            self.room_unlink();
        }
        self.presence_step();
        self.room_step();
    }

    /// Whether stream calls can be made at all now: there is a link, the
    /// replica is applying the log, and it holds the key streams are named
    /// and sealed under. Until then nothing is due, so nothing asks the host
    /// to wake the replica for a stream.
    pub(super) fn streams_reachable(&self) -> bool {
        self.streams.link
            && !self.local_only()
            && self.apply_fault.is_none()
            && !self.is_apply_recovering()
            && self.sealer.current_epoch().is_some()
    }

    /// Ask to join `record`'s stream for `purpose` under the current epoch,
    /// and mark `channel` as joining. Nothing happens while this device
    /// holds no current key: the step after the key arrives joins.
    pub(super) fn stream_join(&mut self, purpose: StreamPurpose, record: Uuid) -> Option<Joining> {
        let epoch = self.sealer.current_epoch()?;
        let stream = self.sealer.stream_id(purpose, &record)?;
        let call = self.queue(LogRequest::StreamJoin {
            collection: self.cfg.collection,
            stream,
        });
        self.inflight
            .insert(call, Inflight::StreamJoin(purpose, record, stream));
        self.streams.by_id.insert(stream, (purpose, record));
        Some(Joining(stream, epoch))
    }

    pub(super) fn stream_leave(&mut self, stream: B16) {
        self.streams.by_id.remove(&stream);
        if self.streams.link {
            let call = self.queue(LogRequest::StreamLeave {
                collection: self.cfg.collection,
                stream,
            });
            self.inflight.insert(call, Inflight::Other);
        }
    }

    /// Seal `plain` under the current epoch and send it on `stream`, signed
    /// by this device when `sign` (`sealed-envelope.md` §9). Returns the
    /// sealed size, or `None` when the key went away: the next step rejoins
    /// under the new one.
    pub(super) fn stream_send(
        &mut self,
        purpose: StreamPurpose,
        record: Uuid,
        stream: B16,
        plain: &[u8],
        sign: bool,
    ) -> Option<usize> {
        let mut item = Item {
            kind: ItemKind::Ephemeral,
            collection: self.cfg.collection,
            seq: None,
            prev: None,
            epoch: None,
            signer: Some(self.cfg.device_id),
            salt: None,
            idem: None,
            refs: None,
            stream: Some(stream),
            body: Bytes(Vec::new()),
            sig: None,
        };
        self.sealer
            .seal_ephemeral(&mut item, plain, &mut *self.host.entropy)
            .ok()?;
        if sign {
            self.sealer.sign(&mut item).ok()?;
        }
        let message = item.to_bytes().ok()?;
        let size = message.len();
        let call = self.queue(LogRequest::StreamSend {
            collection: self.cfg.collection,
            stream,
            message,
        });
        self.inflight
            .insert(call, Inflight::StreamSend(purpose, record, stream));
        Some(size)
    }

    /// Open a message `from` another device on `stream`. With `signed`, the
    /// envelope must carry a valid signature by a device that is active in
    /// the confirmed policy, checked before the body is opened.
    pub(super) fn stream_open(
        &self,
        stream: B16,
        from: Uuid,
        message: &[u8],
        signed: bool,
    ) -> Option<Vec<u8>> {
        if from == self.cfg.device_id || message.len() > MAX_MESSAGE_BYTES {
            return None;
        }
        let item = Item::from_bytes(message).ok()?;
        if item.kind != ItemKind::Ephemeral
            || item.collection != self.cfg.collection
            || item.stream != Some(stream)
            || item.signer != Some(from)
            || item.epoch != self.sealer.current_epoch()
        {
            return None;
        }
        if signed {
            let env = crate::policy::Env {
                verifier: self.sealer.verifier(),
                trusted_roots: &self.cfg.trusted_roots,
                policy_pins: self.cfg.policy_pins.as_ref(),
            };
            self.policy.check_device_signature(&item, &env).ok()?;
        }
        // A message is sealed uncompressed: its plaintext is no larger than
        // the message itself.
        self.sealer
            .open_ephemeral(&item, message, MAX_MESSAGE_BYTES)
            .ok()
    }

    pub(super) fn on_stream_joined(
        &mut self,
        purpose: StreamPurpose,
        record: Uuid,
        stream: B16,
        reply: LogReply,
    ) {
        match purpose {
            StreamPurpose::Presence => self.on_presence_joined(record, stream, reply),
            StreamPurpose::Room => self.on_room_joined(record, stream, reply),
            StreamPurpose::HeadWitness => {}
        }
    }

    pub(super) fn on_stream_sent(
        &mut self,
        purpose: StreamPurpose,
        record: Uuid,
        stream: B16,
        reply: LogReply,
    ) {
        match purpose {
            StreamPurpose::Presence => self.on_presence_sent(record, stream, reply),
            StreamPurpose::Room => self.on_room_sent(record, stream, reply),
            StreamPurpose::HeadWitness => {}
        }
    }

    pub(super) fn on_stream_event(&mut self, stream: B16, device: Uuid, event: StreamEventKind) {
        match self.streams.by_id.get(&stream).copied() {
            Some((StreamPurpose::Presence, record)) => {
                self.on_presence_event(record, stream, device, event)
            }
            Some((StreamPurpose::Room, record)) => {
                self.on_room_event(record, stream, device, event)
            }
            Some((StreamPurpose::HeadWitness, _)) | None => {}
        }
    }

    pub(super) fn on_stream_msg(&mut self, stream: B16, from: Uuid, message: &[u8]) {
        match self.streams.by_id.get(&stream).copied() {
            Some((StreamPurpose::Presence, record)) => {
                self.on_presence_msg(record, stream, from, message)
            }
            Some((StreamPurpose::Room, record)) => self.on_room_msg(record, stream, from, message),
            Some((StreamPurpose::HeadWitness, _)) | None => {}
        }
    }
}
