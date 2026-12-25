//! Presence (`replica-client-api.md` §11): who has a record open, relayed
//! between replicas over the record's ephemeral stream (`log-service-api.md` §8).
//!
//! Nothing here is stored. The only clock use is the 100 ms send pacing and the
//! retry of a refused join: no heartbeat is sent and no peer expires on a timer.
//! A remote peer is present from the message that announces it until its
//! replica's roster drops it, its device leaves the stream, or this replica's
//! own stream link ends.
//!
//! The stream itself (link state, join, rejoin after a rekey, seal and open)
//! is `stream.rs`, shared with rooms; the roster and the peer lists are here.

use std::collections::{BTreeMap, BTreeSet};

use mdbn_wire::client::{Peer, PresenceEntry, PresenceMsg};
use mdbn_wire::common::{B16, Uuid, Value};
use mdbn_wire::log_service::StreamEventKind;
use mdbn_wire::schema::Wire;

use super::Replica;
use super::stream::{Channel, JoinAnswer, Membership, SendFailure};
use crate::api::{ApiResult, ErrorCode, Push, SessionAuth, SessionId};
use crate::crypto::keys::StreamPurpose;
use crate::log::{LogReply, LogResponse};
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

#[derive(Debug, Default)]
pub(crate) struct Presence {
    records: BTreeMap<Uuid, Record>,
}

#[derive(Debug, Default)]
struct Record {
    local: BTreeMap<SessionId, Local>,
    watchers: BTreeSet<SessionId>,
    /// By sending device and session pseudonym.
    remote: BTreeMap<(Uuid, B16), Remote>,
    channel: Channel,
    /// Local sessions whose state the stream has not been sent.
    unsent: BTreeSet<SessionId>,
    /// A local session left: the next roster says so.
    roster_unsent: bool,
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

impl Record {
    /// Joined, with something to tell somebody.
    fn has_unsent(&self) -> bool {
        self.channel.reaches_someone() && (!self.unsent.is_empty() || self.roster_unsent)
    }

    /// The stream is gone: nothing is joined and nobody remote is known.
    /// Returns whether a watcher's list changed.
    fn reset_stream(&mut self) -> bool {
        self.channel.reset();
        self.unsent = self.local.keys().copied().collect();
        self.roster_unsent = false;
        let had_peers = !self.remote.is_empty();
        self.remote.clear();
        had_peers
    }
}

fn rate_limited(what: &str) -> crate::api::ApiError {
    ErrorCode::RateLimited.err_with_reason(what, "too much presence on this replica")
}

impl<S: Store> Replica<S> {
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
    pub(super) fn presence_unlink(&mut self) {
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
            if let Some(stale) = r.channel.stale(wanted, epoch) {
                self.stream_leave(stale);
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
            if !self.streams_reachable() {
                continue;
            }
            let Some(r) = self.presence.records.get(&record) else {
                continue;
            };
            if r.channel.wants_join(now) {
                let joining = self.stream_join(StreamPurpose::Presence, record);
                if let (Some(joining), Some(r)) = (joining, self.presence.records.get_mut(&record))
                {
                    r.channel.joining(joining);
                }
            } else if let Some(stream) = r.channel.joined()
                && now >= r.channel.not_before
                && r.has_unsent()
            {
                self.presence_send(record, stream, now);
            }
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
        if self
            .stream_send(StreamPurpose::Presence, record, stream, &plain, false)
            .is_none()
        {
            return;
        }
        if let Some(r) = self.presence.records.get_mut(&record) {
            for session in sent {
                r.unsent.remove(&session);
            }
            r.roster_unsent = false;
            r.channel.not_before = now.saturating_add(SEND_INTERVAL_MS);
        }
    }

    /// The stream `record`'s presence is joined on.
    #[cfg(test)]
    pub(crate) fn presence_stream_for_test(&self, record: Uuid) -> Option<B16> {
        self.presence.records.get(&record)?.channel.joined()
    }

    /// When presence next needs [`Replica::tick`]: a paced send or a join retry.
    pub(crate) fn presence_next_wakeup(&self) -> Option<i64> {
        if !self.streams_reachable() {
            return None;
        }
        self.presence
            .records
            .values()
            .filter_map(|r| r.channel.wakeup(r.has_unsent()))
            .min()
    }

    pub(super) fn on_presence_joined(&mut self, record: Uuid, stream: B16, reply: LogReply) {
        let now = self.now();
        let Some(r) = self.presence.records.get_mut(&record) else {
            return;
        };
        let changed = match r
            .channel
            .on_joined(stream, &reply, &self.cfg.device_id, now)
        {
            JoinAnswer::Stale => return,
            JoinAnswer::Joined { gone } => {
                r.unsent = r.local.keys().copied().collect();
                r.roster_unsent = false;
                let before = r.remote.len();
                r.remote.retain(|(from, _), _| !gone.contains(from));
                // A device heard from is there, whatever the events said.
                for (device, _) in r.remote.keys() {
                    r.channel.count_in(*device);
                }
                r.remote.len() != before
            }
            JoinAnswer::Failed => {
                self.streams.forget(stream);
                let had_peers = !r.remote.is_empty();
                r.remote.clear();
                had_peers
            }
        };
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
        match r.channel.send_failure(stream, &reply) {
            SendFailure::Stale => return,
            SendFailure::Rejoin => {
                // The join says everything.
                self.streams.forget(stream);
                if r.reset_stream() {
                    self.presence_notify(record);
                }
            }
            SendFailure::Retry(wait) => {
                // The message did not go out: every entry is unsent again.
                r.unsent = r.local.keys().copied().collect();
                r.roster_unsent = true;
                r.channel.not_before = now.saturating_add(wait.max(SEND_INTERVAL_MS));
            }
            // About that message: the next change sends a new one.
            SendFailure::Refused => {}
        }
        self.presence_step();
    }

    pub(super) fn on_presence_event(
        &mut self,
        record: Uuid,
        stream: B16,
        device: Uuid,
        event: StreamEventKind,
    ) {
        let Some(r) = self.presence.records.get_mut(&record) else {
            return;
        };
        match r
            .channel
            .on_event(stream, device, &self.cfg.device_id, event)
        {
            Membership::Unchanged => {}
            Membership::Came => {
                // The newcomer knows nobody: tell it everyone here.
                r.unsent = r.local.keys().copied().collect();
                self.presence_step();
            }
            Membership::Went(device) => {
                let before = r.remote.len();
                r.remote.retain(|(from, _), _| *from != device);
                if r.remote.len() != before {
                    self.presence_notify(record);
                }
            }
        }
    }

    pub(super) fn on_presence_msg(
        &mut self,
        record: Uuid,
        stream: B16,
        from: Uuid,
        message: &[u8],
    ) {
        // A message can reach the replica before the answer to its own join.
        let asked = self
            .presence
            .records
            .get(&record)
            .is_some_and(|r| r.channel.hears(stream));
        if !asked {
            return;
        }
        let Some(plain) = self.stream_open(stream, from, message, false) else {
            return;
        };
        let Ok(msg) = PresenceMsg::from_bytes(&plain) else {
            return; // another format version, or not presence
        };
        if msg.roster.len() > MAX_SESSIONS || msg.entries.len() > MAX_SESSIONS {
            return;
        }
        // The receiver names the account, from its own confirmed policy: only
        // an active device is shown, as its own account, or as a grant of
        // that account. A hosted device serves the grants of every member.
        let Some(sender) = self.policy.devices.get(&from).filter(|d| d.active) else {
            return;
        };
        let hosted = sender.kind == mdbn_wire::policy::DeviceKind::Hosted;
        let sender_account = sender.account;
        let now = self.now();
        let device_account = self.presence_device_account(&from);
        let entries: Vec<(B16, Remote)> = msg
            .entries
            .into_iter()
            .filter(|e| msg.roster.contains(&e.session))
            .filter(|e| e.state.to_bytes().is_ok_and(|b| b.len() <= MAX_STATE_BYTES))
            .map(|e| {
                let grant = e
                    .grant
                    .and_then(|g| self.policy.grants.get(&g))
                    .filter(|g| g.active && (hosted || g.account == sender_account));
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
        let uncounted = r.channel.count_in(from);
        if uncounted {
            r.unsent = r.local.keys().copied().collect();
        }
        self.presence_notify(record);
        if uncounted {
            self.presence_step();
        }
    }
}
