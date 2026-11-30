//! Presence (`replica-client-api.md` §11): who has a record open, relayed
//! between replicas over the record's ephemeral stream (`log-service-api.md` §8).
//!
//! Nothing here is stored. The only clock use is the 100 ms send pacing and the
//! retry of a refused join: no heartbeat is sent and no peer expires on a timer.
//! A remote peer is present from the message that announces it until its
//! replica's roster drops it, its device leaves the stream, or this replica's
//! own stream link ends.
//!
//! The stream plumbing (link state, join, rejoin after a rekey, seal and open)
//! is what a live room will reuse; the roster and the peer lists are presence.

use std::collections::{BTreeMap, BTreeSet};

use mdbn_wire::client::{Peer, PresenceEntry, PresenceMsg};
use mdbn_wire::common::{B16, Bytes, Uuid, Value};
use mdbn_wire::envelope::{Item, ItemKind};
use mdbn_wire::log_service::StreamEventKind;
use mdbn_wire::schema::Wire;

use super::Replica;
use super::append::Inflight;
use crate::api::{ApiResult, ErrorCode, Push, SessionAuth, SessionId};
use crate::crypto::keys::StreamPurpose;
use crate::log::{LogError, LogErrorCode, LogReply, LogRequest, LogResponse};
use crate::store::Store;

/// The hello marker of this implementation.
pub(super) const FEATURE: &str = "presence-v1";
/// One session's state, encoded.
const MAX_STATE_BYTES: usize = 4096;
/// Records with presence on one replica. Half the log service's streams per
/// connection, which rooms and head witnesses share.
const MAX_RECORDS: usize = 16;
/// Joined sessions per record on one replica.
const MAX_SESSIONS: usize = 16;
/// An app label is display text, never an authority.
const MAX_APP_BYTES: usize = 64;
/// At most one message per record in this long.
const SEND_INTERVAL_MS: i64 = 100;
/// Plaintext of one message: sealed and padded it stays under the log
/// service's 16 KiB.
const MAX_MESSAGE_BYTES: usize = 12 * 1024;
/// First wait before trying a stream call again after a failure that names
/// no wait; joins double it each time, up to [`MAX_RETRY_MS`].
const RETRY_MS: i64 = 5_000;
const MAX_RETRY_MS: i64 = 5 * 60_000;

#[derive(Debug, Default)]
pub(crate) struct Presence {
    /// The host's stream transport is connected ([`Replica::set_stream_link`]).
    link: bool,
    records: BTreeMap<Uuid, Record>,
    /// Streams joined or being joined, to their record.
    streams: BTreeMap<B16, Uuid>,
}

#[derive(Debug, Default)]
struct Record {
    local: BTreeMap<SessionId, Local>,
    watchers: BTreeSet<SessionId>,
    /// By sending device and session pseudonym.
    remote: BTreeMap<(Uuid, B16), Remote>,
    stream: Stream,
    /// The other devices' connections in the stream, by device. Nothing is
    /// sent while it is empty: a replica alone on a record costs the service
    /// nothing after its join.
    members: BTreeMap<Uuid, u32>,
    /// Membership events that arrived while the join was unanswered, as a net
    /// change in connections per device. A host may hand the replica a call's
    /// answer after the pushes that followed it on the wire, so these are
    /// later than the answer's list and are applied on top of it.
    early: BTreeMap<Uuid, i64>,
    /// Local sessions whose state the stream has not been sent.
    unsent: BTreeSet<SessionId>,
    /// A local session left: the next roster says so.
    roster_unsent: bool,
    /// Earliest next send or join attempt (host clock).
    not_before: i64,
    /// Joins in a row that got no usable answer: they back off.
    join_failures: u32,
}

#[derive(Debug)]
struct Local {
    pseudonym: B16,
    state: Value,
    at: i64,
}

#[derive(Debug)]
struct Remote {
    account: Option<Uuid>,
    app: Option<String>,
    state: Value,
    last_seen: i64,
}

/// The record's stream under the epoch it was joined in.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum Stream {
    #[default]
    Idle,
    Joining(B16, u64),
    Joined(B16, u64),
    /// The service refused the join for what this device is, not for load:
    /// asking again on the same connection would get the same answer. A new
    /// stream link tries once more.
    Refused,
}

impl Record {
    /// Joined, with something to tell somebody.
    fn has_unsent(&self) -> bool {
        matches!(self.stream, Stream::Joined(..))
            && !self.members.is_empty()
            && (!self.unsent.is_empty() || self.roster_unsent)
    }

    /// The stream is gone: nothing is joined and nobody remote is known.
    /// Returns whether a watcher's list changed.
    fn reset_stream(&mut self) -> bool {
        self.stream = Stream::Idle;
        self.not_before = 0;
        self.join_failures = 0;
        self.unsent = self.local.keys().copied().collect();
        self.roster_unsent = false;
        self.members.clear();
        self.early.clear();
        let had_peers = !self.remote.is_empty();
        self.remote.clear();
        had_peers
    }
}

fn rate_limited(what: &str) -> crate::api::ApiError {
    ErrorCode::RateLimited.err_with_reason(what, "too much presence on this replica")
}

impl<S: Store> Replica<S> {
    /// HOST ONLY: whether ephemeral stream calls can reach the log service now.
    /// A host with one socket for everything calls this beside its log session
    /// bind and retire; a host whose requests go over HTTPS calls it as its push
    /// socket comes and goes. Going down empties every remote peer list.
    pub fn set_stream_link(&mut self, up: bool) {
        if self.presence.link == up {
            return;
        }
        self.presence.link = up;
        if !up {
            self.presence_unlink();
        }
        self.presence_step();
    }

    pub(super) fn presence_join_now(
        &mut self,
        session: SessionId,
        record: Uuid,
        state: Value,
    ) -> ApiResult<()> {
        self.require(session, crate::policy::capability::READ)?;
        if !state.to_bytes().is_ok_and(|b| b.len() <= MAX_STATE_BYTES) {
            return Err(ErrorCode::TooLarge.err("presence state over 4 KiB"));
        }
        let now = self.now();
        let joined = self
            .presence
            .records
            .get(&record)
            .is_some_and(|r| r.local.contains_key(&session));
        if !joined {
            let existing = self.presence.records.get(&record);
            if existing.is_none() && self.presence.records.len() >= MAX_RECORDS {
                return Err(rate_limited("presence_records"));
            }
            if existing.is_some_and(|r| r.local.len() >= MAX_SESSIONS) {
                return Err(rate_limited("presence_sessions"));
            }
        }
        let mut pseudonym = [0u8; 16];
        if !joined {
            self.host.entropy.fill(&mut pseudonym);
        }
        let r = self.presence.records.entry(record).or_default();
        match r.local.get_mut(&session) {
            Some(local) => {
                local.state = state;
                local.at = now;
            }
            None => {
                r.local.insert(
                    session,
                    Local {
                        pseudonym: B16(pseudonym),
                        state,
                        at: now,
                    },
                );
            }
        }
        r.unsent.insert(session);
        self.presence_notify(record);
        self.presence_step();
        Ok(())
    }

    pub(super) fn presence_update_now(
        &mut self,
        session: SessionId,
        record: Uuid,
        state: Value,
    ) -> ApiResult<()> {
        self.require(session, crate::policy::capability::READ)?;
        if !self
            .presence
            .records
            .get(&record)
            .is_some_and(|r| r.local.contains_key(&session))
        {
            return Err(ErrorCode::InvalidRequest.err("join the record's presence first"));
        }
        self.presence_join_now(session, record, state)
    }

    pub(super) fn presence_leave_now(&mut self, session: SessionId, record: Uuid) -> ApiResult<()> {
        self.session(session)?;
        self.presence_remove(record, session, true, false);
        self.presence_step();
        Ok(())
    }

    pub(super) fn presence_subscribe_now(
        &mut self,
        session: SessionId,
        record: Uuid,
    ) -> ApiResult<()> {
        self.require(session, crate::policy::capability::READ)?;
        let existing = self.presence.records.get(&record);
        if existing.is_none() && self.presence.records.len() >= MAX_RECORDS {
            return Err(rate_limited("presence_records"));
        }
        let r = self.presence.records.entry(record).or_default();
        r.watchers.insert(session);
        let peers = self.presence_peers(record, session);
        self.pushes
            .push((session, Push::Presence { record, peers }));
        self.presence_step();
        Ok(())
    }

    pub(super) fn presence_unsubscribe_now(
        &mut self,
        session: SessionId,
        record: Uuid,
    ) -> ApiResult<()> {
        self.session(session)?;
        self.presence_remove(record, session, false, true);
        self.presence_step();
        Ok(())
    }

    /// A session ended: it leaves and stops watching everywhere.
    pub(super) fn presence_drop_session(&mut self, session: SessionId) {
        let records: Vec<Uuid> = self
            .presence
            .records
            .iter()
            .filter(|(_, r)| r.local.contains_key(&session) || r.watchers.contains(&session))
            .map(|(id, _)| *id)
            .collect();
        if records.is_empty() {
            return;
        }
        for record in records {
            self.presence_remove(record, session, true, true);
        }
        self.presence_step();
    }

    fn presence_remove(&mut self, record: Uuid, session: SessionId, join: bool, watch: bool) {
        let Some(r) = self.presence.records.get_mut(&record) else {
            return;
        };
        if watch {
            r.watchers.remove(&session);
        }
        if join && r.local.remove(&session).is_some() {
            r.unsent.remove(&session);
            r.roster_unsent = true;
            self.presence_notify(record);
        }
    }

    /// The account and app a local session is shown under.
    fn presence_identity(
        &self,
        session: SessionId,
    ) -> (Option<Uuid>, Option<String>, Option<Uuid>) {
        let Some(s) = self.sessions.get(&session) else {
            return (None, None, None);
        };
        let label = |app: &str| {
            let mut end = app.len().min(MAX_APP_BYTES);
            while !app.is_char_boundary(end) {
                end -= 1;
            }
            (end > 0).then(|| app[..end].to_string())
        };
        match &s.auth {
            SessionAuth::Grant { grant, .. } => (
                self.grant_now(grant).ok().map(|g| g.account),
                label(self.policy.grants.get(grant).map_or(&s.app, |g| &g.app_id)),
                Some(*grant),
            ),
            SessionAuth::Host => (self.presence_host_account(), label(&s.app), None),
            SessionAuth::LocalWeb(_) => (None, label(&s.app), None),
        }
    }

    fn presence_host_account(&self) -> Option<Uuid> {
        if self.local_only() {
            return self.grant_source.as_ref()?.active_account();
        }
        self.presence_device_account(&self.cfg.device_id)
    }

    fn presence_device_account(&self, device: &Uuid) -> Option<Uuid> {
        self.policy
            .devices
            .get(device)
            .map(|d| d.account)
            .filter(|account| *account != crate::policy::SERVICE_ACCOUNT)
    }

    /// The peers `watcher` is shown on `record`: everyone but itself.
    fn presence_peers(&self, record: Uuid, watcher: SessionId) -> Vec<Peer> {
        let Some(r) = self.presence.records.get(&record) else {
            return Vec::new();
        };
        let local = r
            .local
            .iter()
            .filter(|(session, _)| **session != watcher)
            .map(|(session, l)| {
                let (account, app, _) = self.presence_identity(*session);
                Peer {
                    session: l.pseudonym,
                    account,
                    app,
                    state: l.state.clone(),
                    last_seen: l.at,
                }
            });
        let remote = r.remote.iter().map(|((_, session), p)| Peer {
            session: *session,
            account: p.account,
            app: p.app.clone(),
            state: p.state.clone(),
            last_seen: p.last_seen,
        });
        local.chain(remote).collect()
    }

    fn presence_notify(&mut self, record: Uuid) {
        let watchers: Vec<SessionId> = self
            .presence
            .records
            .get(&record)
            .map(|r| r.watchers.iter().copied().collect())
            .unwrap_or_default();
        for watcher in watchers {
            let peers = self.presence_peers(record, watcher);
            self.pushes
                .push((watcher, Push::Presence { record, peers }));
        }
    }

    /// The stream link ended: nothing is joined and nobody remote is known.
    fn presence_unlink(&mut self) {
        self.presence.streams.clear();
        let records: Vec<Uuid> = self.presence.records.keys().copied().collect();
        for record in records {
            let Some(r) = self.presence.records.get_mut(&record) else {
                continue;
            };
            if r.reset_stream() {
                self.presence_notify(record);
            }
        }
    }

    fn presence_leave_stream(&mut self, stream: B16) {
        self.presence.streams.remove(&stream);
        if self.presence.link {
            let call = self.queue(LogRequest::StreamLeave {
                collection: self.cfg.collection,
                stream,
            });
            self.inflight.insert(call, Inflight::Other);
        }
    }

    /// Bring every record's stream to what its sessions need, and send what is due.
    pub(super) fn presence_step(&mut self) {
        if self.apply_fault.is_some() {
            return;
        }
        let now = self.now();
        let epoch = self.sealer.current_epoch();
        let records: Vec<Uuid> = self.presence.records.keys().copied().collect();
        for record in records {
            let Some(r) = self.presence.records.get(&record) else {
                continue;
            };
            let wanted = !r.local.is_empty() || !r.watchers.is_empty();
            let stream = r.stream;
            // Not wanted, or joined under an epoch that is no longer current.
            let stale = match stream {
                Stream::Idle | Stream::Refused => false,
                Stream::Joining(_, e) | Stream::Joined(_, e) => !wanted || Some(e) != epoch,
            };
            if stale {
                if let Stream::Joining(id, _) | Stream::Joined(id, _) = stream {
                    self.presence_leave_stream(id);
                }
                if self
                    .presence
                    .records
                    .get_mut(&record)
                    .is_some_and(Record::reset_stream)
                {
                    self.presence_notify(record);
                }
            }
            if !wanted {
                self.presence.records.remove(&record);
                continue;
            }
            if !self.presence.link || self.local_only() {
                continue;
            }
            let Some(r) = self.presence.records.get(&record) else {
                continue;
            };
            match r.stream {
                Stream::Idle if now >= r.not_before => self.presence_join_stream(record),
                Stream::Joined(id, _) if now >= r.not_before && r.has_unsent() => {
                    self.presence_send(record, id, now)
                }
                _ => {}
            }
        }
    }

    fn presence_join_stream(&mut self, record: Uuid) {
        let (Some(epoch), Some(stream)) = (
            self.sealer.current_epoch(),
            self.sealer.stream_id(StreamPurpose::Presence, &record),
        ) else {
            return; // not keyed yet: the step after the key arrives joins
        };
        let call = self.queue(LogRequest::StreamJoin {
            collection: self.cfg.collection,
            stream,
        });
        self.inflight
            .insert(call, Inflight::PresenceJoin(record, stream));
        self.presence.streams.insert(stream, record);
        if let Some(r) = self.presence.records.get_mut(&record) {
            r.stream = Stream::Joining(stream, epoch);
        }
    }

    fn presence_send(&mut self, record: Uuid, stream: B16, now: i64) {
        let Some(r) = self.presence.records.get(&record) else {
            return;
        };
        let roster: Vec<B16> = r.local.values().map(|l| l.pseudonym).collect();
        let mut entries = Vec::new();
        let mut sent = Vec::new();
        let mut bytes = 64 + 17 * roster.len();
        for session in &r.unsent {
            let Some(l) = r.local.get(session) else {
                continue;
            };
            let (_, app, grant) = self.presence_identity(*session);
            let entry = PresenceEntry {
                session: l.pseudonym,
                grant,
                app,
                state: l.state.clone(),
            };
            let size = entry.to_bytes().map_or(usize::MAX, |b| b.len());
            if !entries.is_empty() && bytes.saturating_add(size) > MAX_MESSAGE_BYTES {
                break;
            }
            bytes = bytes.saturating_add(size);
            entries.push(entry);
            sent.push(*session);
        }
        let Ok(plain) = (PresenceMsg { roster, entries }).to_bytes() else {
            return;
        };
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
        let sealed = self
            .sealer
            .seal_ephemeral(&mut item, &plain, &mut *self.host.entropy)
            .ok()
            .and_then(|()| item.to_bytes().ok());
        let Some(message) = sealed else {
            return; // the key went away: the next step rejoins under the new one
        };
        let call = self.queue(LogRequest::StreamSend {
            collection: self.cfg.collection,
            stream,
            message,
        });
        self.inflight
            .insert(call, Inflight::PresenceSend(record, stream));
        if let Some(r) = self.presence.records.get_mut(&record) {
            for session in sent {
                r.unsent.remove(&session);
            }
            r.roster_unsent = false;
            r.not_before = now.saturating_add(SEND_INTERVAL_MS);
        }
    }

    /// The stream `record`'s presence is joined on.
    #[cfg(test)]
    pub(crate) fn presence_stream_for_test(&self, record: Uuid) -> Option<B16> {
        match self.presence.records.get(&record)?.stream {
            Stream::Joined(stream, _) => Some(stream),
            Stream::Idle | Stream::Joining(..) | Stream::Refused => None,
        }
    }

    /// When presence next needs [`Replica::tick`]: a paced send or a join retry.
    pub(crate) fn presence_next_wakeup(&self) -> Option<i64> {
        if !self.presence.link || self.local_only() || self.apply_fault.is_some() {
            return None;
        }
        self.presence
            .records
            .values()
            .filter(|r| match r.stream {
                Stream::Idle => r.not_before > 0,
                Stream::Joining(..) | Stream::Refused => false,
                Stream::Joined(..) => r.has_unsent(),
            })
            .map(|r| r.not_before)
            .min()
    }

    pub(super) fn on_presence_joined(&mut self, record: Uuid, stream: B16, reply: LogReply) {
        let now = self.now();
        let current = self
            .presence
            .records
            .get(&record)
            .map(|r| r.stream)
            .unwrap_or_default();
        let Stream::Joining(id, epoch) = current else {
            return; // the link ended or the record was dropped meanwhile
        };
        if id != stream {
            return; // an answer for the stream of an earlier epoch
        }
        let Some(r) = self.presence.records.get_mut(&record) else {
            return;
        };
        let mut changed = false;
        match reply {
            Ok(LogResponse::StreamJoined(devices)) => {
                r.stream = Stream::Joined(stream, epoch);
                r.not_before = 0;
                r.join_failures = 0;
                r.unsent = r.local.keys().copied().collect();
                r.roster_unsent = false;
                r.members.clear();
                for device in devices {
                    if device != self.cfg.device_id {
                        *r.members.entry(device).or_default() += 1;
                    }
                }
                // What happened after the service answered, heard before the
                // answer was.
                for (device, change) in std::mem::take(&mut r.early) {
                    let connections = i64::from(r.members.remove(&device).unwrap_or(0)) + change;
                    match u32::try_from(connections) {
                        Ok(connections) if connections > 0 => {
                            r.members.insert(device, connections);
                        }
                        _ => {
                            // Gone again: forget what it said in between.
                            let before = r.remote.len();
                            r.remote.retain(|(from, _), _| *from != device);
                            changed |= r.remote.len() != before;
                        }
                    }
                }
                // A device heard from is there, whatever the events said.
                for (device, _) in r.remote.keys() {
                    r.members.entry(*device).or_insert(1);
                }
            }
            other => {
                self.presence.streams.remove(&stream);
                r.early.clear();
                changed = !r.remote.is_empty();
                r.remote.clear();
                match retry_ms(&other) {
                    Some(wait) => {
                        let backoff = RETRY_MS
                            .saturating_mul(1 << r.join_failures.min(8))
                            .min(MAX_RETRY_MS);
                        r.join_failures = r.join_failures.saturating_add(1);
                        r.stream = Stream::Idle;
                        r.not_before = now.saturating_add(wait.max(backoff));
                    }
                    None => r.stream = Stream::Refused,
                }
            }
        }
        if changed {
            self.presence_notify(record);
        }
        self.presence_step();
    }

    pub(super) fn on_presence_sent(&mut self, record: Uuid, stream: B16, reply: LogReply) {
        if matches!(reply, Ok(LogResponse::StreamSent(_))) {
            return;
        }
        let now = self.now();
        let Some(r) = self.presence.records.get_mut(&record) else {
            return;
        };
        if !matches!(r.stream, Stream::Joined(id, _) if id == stream) {
            return;
        }
        if matches!(
            reply,
            Err(LogError::Service {
                code: LogErrorCode::Forbidden,
                ..
            })
        ) {
            // The service no longer has us in the stream: join again, and the
            // join says everything.
            self.presence.streams.remove(&stream);
            if r.reset_stream() {
                self.presence_notify(record);
            }
        } else if let Some(wait) = retry_ms(&reply) {
            // The message did not go out: every entry is unsent again.
            r.unsent = r.local.keys().copied().collect();
            r.roster_unsent = true;
            r.not_before = now.saturating_add(wait.max(SEND_INTERVAL_MS));
        }
        // Anything else is about that message: the next change sends a new one.
        self.presence_step();
    }

    pub(super) fn on_stream_event(&mut self, stream: B16, device: Uuid, event: StreamEventKind) {
        let Some(record) = self.presence.streams.get(&stream).copied() else {
            return;
        };
        let Some(r) = self.presence.records.get_mut(&record) else {
            return;
        };
        if device == self.cfg.device_id {
            return;
        }
        match r.stream {
            Stream::Joined(id, _) if id == stream => {}
            Stream::Joining(id, _) if id == stream => {
                // The join is not answered yet: keep it for the answer.
                *r.early.entry(device).or_default() += match event {
                    StreamEventKind::Joined => 1,
                    StreamEventKind::Left => -1,
                };
                return;
            }
            _ => return,
        }
        match event {
            StreamEventKind::Joined => {
                *r.members.entry(device).or_default() += 1;
                // The newcomer knows nobody: tell it everyone here.
                r.unsent = r.local.keys().copied().collect();
                self.presence_step();
            }
            StreamEventKind::Left => {
                // One event per connection: the device is gone with its last.
                let Some(connections) = r.members.get_mut(&device) else {
                    return;
                };
                *connections -= 1;
                if *connections > 0 {
                    return;
                }
                r.members.remove(&device);
                let before = r.remote.len();
                r.remote.retain(|(from, _), _| *from != device);
                if r.remote.len() != before {
                    self.presence_notify(record);
                }
            }
        }
    }

    pub(super) fn on_stream_msg(&mut self, stream: B16, from: Uuid, message: &[u8]) {
        let Some(record) = self.presence.streams.get(&stream).copied() else {
            return;
        };
        // A message can reach the replica before the answer to its own join.
        let asked = self.presence.records.get(&record).is_some_and(
            |r| matches!(r.stream, Stream::Joining(id, _) | Stream::Joined(id, _) if id == stream),
        );
        if !asked || from == self.cfg.device_id || message.len() > 16 * 1024 {
            return;
        }
        let Ok(item) = Item::from_bytes(message) else {
            return;
        };
        if item.kind != ItemKind::Ephemeral
            || item.collection != self.cfg.collection
            || item.stream != Some(stream)
            || item.signer != Some(from)
            || item.epoch != self.sealer.current_epoch()
        {
            return;
        }
        let Ok(plain) = self.sealer.open(&item, message) else {
            return;
        };
        let Ok(msg) = PresenceMsg::from_bytes(&plain) else {
            return; // another format version, or not presence
        };
        if msg.roster.len() > MAX_SESSIONS || msg.entries.len() > MAX_SESSIONS {
            return;
        }
        let now = self.now();
        let device_account = self.presence_device_account(&from);
        let entries: Vec<(B16, Remote)> = msg
            .entries
            .into_iter()
            .filter(|e| msg.roster.contains(&e.session))
            .filter(|e| e.state.to_bytes().is_ok_and(|b| b.len() <= MAX_STATE_BYTES))
            .map(|e| {
                // The receiver names the account, from its own confirmed policy.
                let grant = e
                    .grant
                    .and_then(|g| self.policy.grants.get(&g))
                    .filter(|g| g.active);
                let remote = Remote {
                    account: grant.map(|g| g.account).or(device_account),
                    app: grant
                        .map(|g| g.app_id.clone())
                        .or(e.app)
                        .filter(|app| app.len() <= MAX_APP_BYTES),
                    state: e.state,
                    last_seen: now,
                };
                (e.session, remote)
            })
            .collect();
        let Some(r) = self.presence.records.get_mut(&record) else {
            return;
        };
        r.remote
            .retain(|(device, session), _| *device != from || msg.roster.contains(session));
        for (session, remote) in entries {
            r.remote.insert((from, session), remote);
        }
        // A sender this replica did not count as joined is joined: tell it who
        // is here, as for any newcomer.
        let uncounted = matches!(r.stream, Stream::Joined(..)) && !r.members.contains_key(&from);
        if uncounted {
            r.members.insert(from, 1);
            r.unsent = r.local.keys().copied().collect();
        }
        self.presence_notify(record);
        if uncounted {
            self.presence_step();
        }
    }
}

/// How long to wait before repeating a stream call that failed, or `None`
/// when repeating it cannot help: the answer was about the caller or the
/// request, not about load or the connection.
fn retry_ms(reply: &LogReply) -> Option<i64> {
    match reply {
        Err(LogError::Service {
            code: LogErrorCode::RateLimited | LogErrorCode::Unavailable,
            retry_after_ms,
            ..
        }) => Some(retry_after_ms.map_or(RETRY_MS, |ms| i64::try_from(ms).unwrap_or(MAX_RETRY_MS))),
        Err(LogError::Service { .. }) => None,
        // No answer, or an answer of the wrong shape.
        _ => Some(RETRY_MS),
    }
}
