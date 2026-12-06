//! Rooms (`replica-client-api.md` §15): the sessions that have one record
//! open see each other's typing in its body.
//!
//! The replica's part is small. It moves the room's frames between its own
//! sessions and, over the record's ephemeral stream (`stream.rs`), other
//! devices; it tells each session exactly what the log does to the record;
//! and it accepts the room's checkpoints through `submit`. It never reads a
//! frame or a checkpoint's `data`: what those hold is `room-profile.md`.
//!
//! Nothing here is stored.

use std::collections::{BTreeMap, VecDeque};

use mdbn_wire::attachment_runtime_v1 as rt;
use mdbn_wire::client::{RoomHead, RoomJoinResult, RoomMember, RoomMsg, SubmitParams};
use mdbn_wire::common::{B16, Bytes, Hash, Uuid};
use mdbn_wire::intent::{Op, RoomCheckpoint, Source};
use mdbn_wire::log_service::StreamEventKind;
use mdbn_wire::schema::Wire;

use super::Replica;
use super::stream::{Channel, JoinAnswer, Membership, SendFailure};
use crate::api::{ApiError, ApiResult, ErrorCode, Push, SessionAuth, SessionId};
use crate::crypto::keys::StreamPurpose;
use crate::log::{LogReply, LogResponse};
use crate::store::{RecordRow, Store, StoreError, Tx};

/// The hello marker of this implementation.
pub(super) const FEATURE: &str = "room-v1";
pub(super) const FILE_FEATURE: &str = "room-file-v1";
/// Records with rooms on one replica. With presence, the log service's
/// streams per connection.
const MAX_RECORDS: usize = 16;
/// Joined sessions per record on one replica.
const MAX_SESSIONS: usize = 16;
/// One frame: sealed, it stays under the log service's 16 KiB.
const MAX_FRAME_BYTES: usize = 12 * 1024;
/// A room is not held for a longer body (`room-profile.md` §9).
const MAX_BODY_BYTES: usize = 1 << 20;
/// A checkpoint's `data` (`intent.md` §7).
const MAX_DATA_BYTES: usize = 1 << 20;
/// Frames waiting for one stream.
const MAX_QUEUE: usize = 64;
/// At most 25 frames a second on one stream.
const FRAME_INTERVAL_MS: i64 = 40;
/// The log service's byte rate for one sender on one stream.
const STREAM_BYTES_PER_SECOND: i64 = 256 * 1024;
/// Bytes of entries that may wait for one room's sessions between two drains
/// of the push queue. A replica that catches up on more than that gives the
/// room the record once instead (`reset`).
const MAX_BACKLOG_BYTES: usize = 8 << 20;

#[derive(Debug, Default)]
pub(crate) struct Rooms {
    records: BTreeMap<Uuid, Room>,
    /// Some room's sessions were not told everything: [`Replica::room_flush`]
    /// gives them the room again.
    stale: bool,
}

#[derive(Debug)]
struct Room {
    local: BTreeMap<SessionId, Local>,
    channel: Channel,
    /// The confirmed position and revision the sessions were last told.
    /// `None` when they were not told every entry: they are owed the record,
    /// with `reset`.
    told: Option<(u64, Hash)>,
    /// Bytes of entries pushed to the sessions since the push queue was last
    /// drained.
    backlog: usize,
    /// Frames waiting for the stream, each with its sender's `writer`.
    queue: VecDeque<(bool, Vec<u8>)>,
}

#[derive(Debug)]
struct Local {
    pseudonym: B16,
    /// What the session was last told about the room, if that reached it.
    shown: Option<View>,
}

/// What one session is told about a room besides the log.
#[derive(Debug, Clone, PartialEq)]
struct View {
    members: Vec<RoomMember>,
    link: bool,
    writer: bool,
}

/// What a confirmed entry did to a record that has a room.
#[derive(Debug)]
pub(super) enum RoomChange {
    Entry {
        revision: Hash,
        /// When the entry changed the body.
        body: Option<String>,
        /// When the entry is this record's room checkpoint.
        data: Option<Vec<u8>>,
    },
    /// The record is gone or can no longer hold a room.
    Removed,
}

fn rate_limited(what: &str) -> ApiError {
    ErrorCode::RateLimited.err_with_reason(what, "too many rooms on this replica")
}

fn not_joined() -> ApiError {
    ErrorCode::InvalidRequest.err("join the record's room first")
}

fn body_of(row: &RecordRow) -> String {
    mdbn_core::doc::Document::parse_at(&row.path, row.doc.as_str())
        .body()
        .to_string()
}

impl<S: Store> Replica<S> {
    /// Whether the session may write records: its grant and role allow
    /// `records.edit`.
    fn room_writer(&self, session: SessionId) -> bool {
        self.require(session, crate::policy::capability::EDIT)
            .is_ok()
    }

    /// A local session's member ID: this device, then the session's pseudonym.
    fn room_member_id(&self, pseudonym: &B16) -> Vec<u8> {
        [self.cfg.device_id.0, pseudonym.0].concat()
    }

    /// The room as `session` sees it: every member but itself.
    fn room_view(&self, room: &Room, session: SessionId) -> View {
        let local = room
            .local
            .iter()
            .filter(|(other, _)| **other != session)
            .map(|(other, l)| RoomMember {
                id: Bytes(self.room_member_id(&l.pseudonym)),
                writer: self.room_writer(*other),
            });
        // A device whose joined sessions are all read-only still counts as a
        // writer: only its own replica knows its sessions.
        let remote = room.channel.devices().map(|device| RoomMember {
            id: Bytes(device.0.to_vec()),
            writer: self.policy.device_can_write(device),
        });
        let mut members: Vec<RoomMember> = local.chain(remote).collect();
        members.sort_by(|a, b| a.id.0.cmp(&b.id.0));
        View {
            members,
            link: room.channel.joined().is_some(),
            writer: self.room_writer(session),
        }
    }

    /// Whether a room can be told anything now. A replica that is not serving
    /// (its apply is recovering, or failed) answers no session and empties
    /// its push queue undelivered, so every session is then owed its room
    /// again.
    fn room_open(&mut self) -> bool {
        if self.check_apply_health().is_ok() {
            return true;
        }
        self.room_hold();
        false
    }

    /// What the sessions were told may not have reached them.
    pub(super) fn room_hold(&mut self) {
        if self.rooms.records.is_empty() {
            return;
        }
        self.rooms.stale = true;
        for room in self.rooms.records.values_mut() {
            room.told = None;
            for local in room.local.values_mut() {
                local.shown = None;
            }
        }
    }

    /// The push queue is about to be drained by a replica that is serving:
    /// rooms that were held, or fell too far behind to be told entry by
    /// entry, are given the record and their members again.
    pub(super) fn room_flush(&mut self) {
        for room in self.rooms.records.values_mut() {
            room.backlog = 0;
        }
        // A lost-tail replay tells its rooms itself, when it is over.
        if !self.rooms.stale || self.rolling_back() {
            return;
        }
        self.rooms.stale = false;
        self.room_reconcile();
    }

    /// Tell each session of `record`'s room what changed for it, if anything.
    fn room_notify(&mut self, record: Uuid) {
        if self.room_eject(record) {
            self.room_show(record);
        }
    }

    fn room_show(&mut self, record: Uuid) {
        let Some(room) = self.rooms.records.get(&record) else {
            return;
        };
        let changed: Vec<(SessionId, View)> = room
            .local
            .iter()
            .map(|(session, local)| (*session, self.room_view(room, *session), &local.shown))
            .filter(|(_, view, shown)| shown.as_ref() != Some(view))
            .map(|(session, view, _)| (session, view))
            .collect();
        let Some(room) = self.rooms.records.get_mut(&record) else {
            return;
        };
        for (session, view) in changed {
            self.pushes.push((
                session,
                Push::RoomMembers {
                    record,
                    members: view.members.clone(),
                    link: view.link,
                    writer: view.writer,
                },
            ));
            if let Some(local) = room.local.get_mut(&session) {
                local.shown = Some(view);
            }
        }
    }

    /// Before anything is delivered to `record`'s room: a session that may
    /// no longer read is out of it, told so and nothing after, as live
    /// queries check each update they deliver. False when nothing may be
    /// delivered at all ([`Replica::room_open`]).
    fn room_eject(&mut self, record: Uuid) -> bool {
        if !self.room_open() {
            return false;
        }
        let Some(room) = self.rooms.records.get(&record) else {
            return true;
        };
        let forbidden: Vec<SessionId> = room
            .local
            .keys()
            .copied()
            .filter(|session| {
                self.require(*session, crate::policy::capability::READ)
                    .is_err()
            })
            .collect();
        if forbidden.is_empty() {
            return true;
        }
        let Some(room) = self.rooms.records.get_mut(&record) else {
            return true;
        };
        for session in forbidden {
            room.local.remove(&session);
            self.pushes.push((
                session,
                Push::RoomEnd {
                    record,
                    reason: "forbidden",
                },
            ));
        }
        // Those who stay see them go.
        self.room_show(record);
        self.room_step();
        true
    }

    /// Policy or a grant may have changed what a session or a device may do.
    pub(super) fn room_notify_all(&mut self) {
        let records: Vec<Uuid> = self.rooms.records.keys().copied().collect();
        for record in records {
            self.room_notify(record);
        }
    }

    /// The confirmed record a room is built from, or why it can hold none.
    fn room_head(&self, record: &Uuid) -> ApiResult<(RoomHead, String)> {
        let stored = self
            .store
            .record(record)
            .map_err(super::submit::store_err)?;
        let Some(row) = stored else {
            let unindexed = self
                .store
                .file(record)
                .map_err(super::submit::store_err)?
                .is_some();
            return Err(if unindexed {
                ErrorCode::TooLarge.err("the note is too large for a room")
            } else {
                // Also a record whose create is not confirmed yet: a room is
                // built from confirmed state only.
                ErrorCode::NotFound.err("no such confirmed record")
            });
        };
        let body = body_of(&row);
        if body.len() > MAX_BODY_BYTES {
            return Err(ErrorCode::TooLarge.err("the note is too large for a room"));
        }
        Ok((
            RoomHead {
                seq: row.modified_seq,
                revision: row.revision,
                body,
            },
            row.path,
        ))
    }

    pub(super) fn bound_room(&self, path: &str, id: B16) -> bool {
        let Some(room) = self.rooms.records.get(&id) else {
            return false;
        };
        let key = mdbn_core::paths::path_key(path);
        room.local.keys().any(|s| {
            self.sessions
                .get(s)
                .and_then(|state| state.editors.as_ref())
                .is_some_and(|claims| claims.contains_key(&key))
        })
    }

    pub(super) fn room_member(&self, record: B16, session: SessionId) -> bool {
        self.rooms
            .records
            .get(&record)
            .is_some_and(|room| room.local.contains_key(&session))
    }

    pub(super) fn room_join_now(
        &mut self,
        session: SessionId,
        record: Uuid,
    ) -> ApiResult<RoomJoinResult> {
        self.require(session, crate::policy::capability::READ)?;
        if matches!(self.session(session)?.auth, SessionAuth::LocalWeb(_)) {
            return Err(ErrorCode::Forbidden
                .err_with_reason("local_web_scope", "rooms are outside local web scope"));
        }
        if self.rolling_back() {
            return Err(ErrorCode::Unavailable.err_with_reason(
                "resyncing",
                "re-syncing after a lost log tail; join the room again afterwards",
            ));
        }
        let (head, path) = self.room_head(&record)?;
        let existing = self.rooms.records.get(&record);
        let joined = existing.is_some_and(|r| r.local.contains_key(&session));
        if !joined {
            if existing.is_none() && self.rooms.records.len() >= MAX_RECORDS {
                return Err(rate_limited("room_records"));
            }
            if existing.is_some_and(|r| r.local.len() >= MAX_SESSIONS) {
                return Err(rate_limited("room_sessions"));
            }
            let mut pseudonym = [0u8; 16];
            self.host.entropy.fill(&mut pseudonym);
            let room = self.rooms.records.entry(record).or_insert_with(|| Room {
                local: BTreeMap::new(),
                channel: Channel::default(),
                told: Some((head.seq, head.revision)),
                backlog: 0,
                queue: VecDeque::new(),
            });
            room.local.insert(
                session,
                Local {
                    pseudonym: B16(pseudonym),
                    shown: None,
                },
            );
            if let Err(error) = self.join_room_file(record, session, path) {
                self.room_remove(record, session);
                return Err(error);
            }
        }
        // The stream is asked for before the answer is built, so the answer's
        // `link` is the one later pushes change.
        self.room_step();
        let room = self
            .rooms
            .records
            .get(&record)
            .ok_or_else(|| ErrorCode::Unavailable.err("the room ended"))?;
        let view = self.room_view(room, session);
        let member = room
            .local
            .get(&session)
            .map(|l| self.room_member_id(&l.pseudonym))
            .ok_or_else(|| ErrorCode::Unavailable.err("the room ended"))?;
        if let Some(local) = self
            .rooms
            .records
            .get_mut(&record)
            .and_then(|r| r.local.get_mut(&session))
        {
            local.shown = Some(view.clone());
        }
        // The others see the newcomer.
        self.room_notify(record);
        Ok(RoomJoinResult {
            member: Bytes(member),
            writer: view.writer,
            head,
            members: view.members,
            link: view.link,
        })
    }

    pub(super) fn room_send_now(
        &mut self,
        session: SessionId,
        record: Uuid,
        frame: Vec<u8>,
    ) -> ApiResult<()> {
        self.require(session, crate::policy::capability::READ)?;
        if frame.len() > MAX_FRAME_BYTES {
            return Err(ErrorCode::TooLarge.err("room frame over 12 KiB"));
        }
        let writer = self.room_writer(session);
        self.room_eject(record);
        let Some(room) = self.rooms.records.get_mut(&record) else {
            return Err(not_joined());
        };
        let Some(sender) = room.local.get(&session) else {
            return Err(not_joined());
        };
        let from = [self.cfg.device_id.0, sender.pseudonym.0].concat();
        let to_stream = room.channel.reaches_someone();
        if to_stream && room.queue.len() >= MAX_QUEUE {
            return Err(ErrorCode::RateLimited
                .err_with_reason("room_frames", "the room's stream is behind"));
        }
        for other in room.local.keys().filter(|other| **other != session) {
            self.pushes.push((
                *other,
                Push::RoomFrame {
                    record,
                    from: from.clone(),
                    writer,
                    frame: frame.clone(),
                },
            ));
        }
        if to_stream {
            room.queue.push_back((writer, frame));
            self.room_step();
        }
        Ok(())
    }

    pub(super) fn room_leave_now(&mut self, session: SessionId, record: Uuid) -> ApiResult<()> {
        self.session(session)?;
        if self.room_remove(record, session) {
            self.leave_room_file(record, session)
                .map_err(super::submit::store_err)?;
        }
        self.room_step();
        Ok(())
    }

    /// A session ended: it leaves every room.
    pub(super) fn room_drop_session(&mut self, session: SessionId) {
        let records: Vec<Uuid> = self
            .rooms
            .records
            .iter()
            .filter(|(_, r)| r.local.contains_key(&session))
            .map(|(id, _)| *id)
            .collect();
        if records.is_empty() {
            return;
        }
        for record in records {
            self.room_remove(record, session);
        }
        self.room_step();
    }

    fn room_remove(&mut self, record: Uuid, session: SessionId) -> bool {
        let left = self
            .rooms
            .records
            .get_mut(&record)
            .is_some_and(|r| r.local.remove(&session).is_some());
        if left {
            self.room_notify(record);
        }
        left
    }

    pub(super) fn end_released_room_members(&mut self, releases: Vec<(SessionId, Uuid)>) {
        for (session, record) in releases {
            if self
                .room_row_for_record(record)
                .is_some_and(|row| self.owner(&row.path) == Some(session))
                || !self.room_remove(record, session)
            {
                continue;
            }
            self.pushes.push((
                session,
                Push::RoomEnd {
                    record,
                    reason: "file_released",
                },
            ));
        }
    }

    /// The record is gone or can no longer hold a room: every session is out.
    fn room_end(&mut self, record: Uuid) {
        let Some(room) = self.rooms.records.get_mut(&record) else {
            return;
        };
        for session in std::mem::take(&mut room.local).into_keys() {
            self.pushes.push((
                session,
                Push::RoomEnd {
                    record,
                    reason: "removed",
                },
            ));
        }
    }

    /// The stream link ended: no room reaches another device.
    pub(super) fn room_unlink(&mut self) {
        let records: Vec<Uuid> = self.rooms.records.keys().copied().collect();
        for record in records {
            if let Some(room) = self.rooms.records.get_mut(&record) {
                room.channel.reset();
                room.queue.clear();
            }
            self.room_notify(record);
        }
    }

    /// Bring every room's stream to what its sessions need, and send what is due.
    pub(super) fn room_step(&mut self) {
        if self.apply_fault.is_some() {
            return;
        }
        let now = self.now();
        let epoch = self.sealer.current_epoch();
        let records: Vec<Uuid> = self.rooms.records.keys().copied().collect();
        for record in records {
            let Some(room) = self.rooms.records.get_mut(&record) else {
                continue;
            };
            let wanted = !room.local.is_empty();
            if let Some(stale) = room.channel.stale(wanted, epoch) {
                // Not wanted, or joined under an epoch that is no longer
                // current: frames sealed for it would not open.
                room.channel.reset();
                room.queue.clear();
                self.stream_leave(stale);
                self.room_notify(record);
            }
            if !wanted {
                self.rooms.records.remove(&record);
                continue;
            }
            if !self.streams_reachable() {
                continue;
            }
            let Some(room) = self.rooms.records.get(&record) else {
                continue;
            };
            if room.channel.wants_join(now) {
                let joining = self.stream_join(StreamPurpose::Room, record);
                if let (Some(joining), Some(room)) = (joining, self.rooms.records.get_mut(&record))
                {
                    room.channel.joining(joining);
                }
            } else if let Some(stream) = room.channel.joined()
                && now >= room.channel.not_before
            {
                self.room_send_next(record, stream, now);
            }
        }
    }

    /// Send the next waiting frame, sealed and signed by this device
    /// (`sealed-envelope.md` §9).
    fn room_send_next(&mut self, record: Uuid, stream: B16, now: i64) {
        let Some(room) = self.rooms.records.get_mut(&record) else {
            return;
        };
        if !room.channel.reaches_someone() {
            // Nobody is left to hear them.
            room.queue.clear();
            return;
        }
        let Some((writer, frame)) = room.queue.pop_front() else {
            return;
        };
        let Ok(plain) = (RoomMsg {
            writer,
            frame: Bytes(frame),
        })
        .to_bytes() else {
            return;
        };
        let Some(sent) = self.stream_send(StreamPurpose::Room, record, stream, &plain, true) else {
            return;
        };
        // Under the service's rates for one sender on one stream, so that it
        // drops nothing this replica sends.
        let bytes = i64::try_from(sent).unwrap_or(i64::MAX);
        let wait = FRAME_INTERVAL_MS.max(bytes.saturating_mul(1000) / STREAM_BYTES_PER_SECOND + 1);
        if let Some(room) = self.rooms.records.get_mut(&record) {
            room.channel.not_before = now.saturating_add(wait);
        }
    }

    /// When a room next needs [`Replica::tick`]: a paced frame or a join retry.
    pub(crate) fn room_next_wakeup(&self) -> Option<i64> {
        if !self.streams_reachable() {
            return None;
        }
        self.rooms
            .records
            .values()
            .filter_map(|r| r.channel.wakeup(!r.queue.is_empty()))
            .min()
    }

    pub(super) fn on_room_joined(&mut self, record: Uuid, stream: B16, reply: LogReply) {
        let now = self.now();
        let Some(room) = self.rooms.records.get_mut(&record) else {
            return;
        };
        match room
            .channel
            .on_joined(stream, &reply, &self.cfg.device_id, now)
        {
            JoinAnswer::Stale => return,
            JoinAnswer::Joined { .. } => {}
            JoinAnswer::Failed => self.streams.forget(stream),
        }
        self.room_notify(record);
        self.room_step();
    }

    pub(super) fn on_room_sent(&mut self, record: Uuid, stream: B16, reply: LogReply) {
        if matches!(reply, Ok(LogResponse::StreamSent(_))) {
            return;
        }
        let now = self.now();
        let Some(room) = self.rooms.records.get_mut(&record) else {
            return;
        };
        match room.channel.send_failure(stream, &reply) {
            SendFailure::Stale => return,
            SendFailure::Rejoin => {
                self.streams.forget(stream);
                room.channel.reset();
                room.queue.clear();
                self.room_notify(record);
            }
            // That frame is lost, as any frame may be; the profile repairs it.
            SendFailure::Retry(wait) => {
                room.channel.not_before = now.saturating_add(wait.max(FRAME_INTERVAL_MS));
            }
            SendFailure::Refused => {}
        }
        self.room_step();
    }

    pub(super) fn on_room_event(
        &mut self,
        record: Uuid,
        stream: B16,
        device: Uuid,
        event: StreamEventKind,
    ) {
        let Some(room) = self.rooms.records.get_mut(&record) else {
            return;
        };
        match room
            .channel
            .on_event(stream, device, &self.cfg.device_id, event)
        {
            Membership::Unchanged => {}
            Membership::Came | Membership::Went(_) => self.room_notify(record),
        }
    }

    pub(super) fn on_room_msg(&mut self, record: Uuid, stream: B16, from: Uuid, message: &[u8]) {
        // A message can reach the replica before the answer to its own join.
        let asked = self
            .rooms
            .records
            .get(&record)
            .is_some_and(|r| r.channel.hears(stream));
        if !asked {
            return;
        }
        let Some(plain) = self.stream_open(stream, from, message, true) else {
            return; // unsigned, badly signed, or from a device that is not active
        };
        let Ok(msg) = RoomMsg::from_bytes(&plain) else {
            return; // another format version
        };
        if msg.frame.0.len() > MAX_FRAME_BYTES {
            return;
        }
        // The sending replica says what its session may do; this one says
        // what the device may.
        let writer = msg.writer && self.policy.device_can_write(&from);
        if !self.room_eject(record) {
            return; // lost, as any frame may be
        }
        let Some(room) = self.rooms.records.get_mut(&record) else {
            return;
        };
        let uncounted = room.channel.count_in(from);
        for session in room.local.keys() {
            self.pushes.push((
                *session,
                Push::RoomFrame {
                    record,
                    from: from.0.to_vec(),
                    writer,
                    frame: msg.frame.0.clone(),
                },
            ));
        }
        if uncounted {
            self.room_notify(record);
        }
    }

    /// `submit` key 11 (`replica-client-api.md` §15): the mutation's `room`,
    /// when the request is a well-formed checkpoint of a room the session is
    /// in.
    pub(super) fn room_checkpoint(
        &self,
        session: SessionId,
        p: &SubmitParams,
    ) -> ApiResult<Option<RoomCheckpoint>> {
        let Some(data) = &p.room else {
            return Ok(None);
        };
        let shape = || {
            ErrorCode::InvalidRequest.err_with_reason(
                "room_checkpoint",
                "a room checkpoint is one update of the room's record, with a body edit and if_revision",
            )
        };
        let [Op::Update(update)] = p.ops.as_slice() else {
            return Err(shape());
        };
        if update.body_edits.is_none()
            || update.if_revision.is_none()
            || p.allow_partial == Some(true)
            || p.source.unwrap_or(Source::Api) != Source::Api
            || !self
                .rooms
                .records
                .get(&update.id)
                .is_some_and(|r| r.local.contains_key(&session))
        {
            return Err(shape());
        }
        if data.0.len() > MAX_DATA_BYTES {
            return Err(ErrorCode::TooLarge.err("room checkpoint data over 1 MiB"));
        }
        // A replica with no epoch key (local-only) has no stream to name.
        let stream = self
            .sealer
            .stream_id(StreamPurpose::Room, &update.id)
            .unwrap_or(B16([0; 16]));
        Ok(Some(RoomCheckpoint {
            stream,
            state: mdbn_wire::hash::sha256(&data.0),
            data: Some(data.clone()),
        }))
    }

    /// What the entry about to be committed as `tx` does to each record that
    /// has a room. Read before the commit: whether the body changed is judged
    /// against the record as stored.
    pub(super) fn room_changes(
        &self,
        tx: &Tx,
        mutation: &rt::Mutation,
    ) -> Result<Vec<(Uuid, RoomChange)>, StoreError> {
        let mut out = Vec::new();
        // While a lost tail is replayed the log is not what the rooms follow:
        // they are told once, when it is over (`room_reconcile`).
        if self.rolling_back() {
            return Ok(out);
        }
        for (record, room) in &self.rooms.records {
            if tx.records_del.contains(record) {
                out.push((*record, RoomChange::Removed));
                continue;
            }
            if room.told.is_none() {
                continue; // owed the record, not this entry (`room_flush`)
            }
            let Some(row) = tx.records_put.iter().find(|r| r.id == *record) else {
                continue;
            };
            let body = body_of(row);
            if body.len() > MAX_BODY_BYTES {
                out.push((*record, RoomChange::Removed));
                continue;
            }
            let before = self.store.record(record)?;
            let body_changed = before.as_ref().is_none_or(|old| body_of(old) != body);
            let checkpoint = matches!(
                mutation.ops.as_slice(),
                [rt::Op::Legacy(Op::Update(u))] if u.id == *record
            );
            // Carried only as written: within the size a checkpoint may have,
            // and what its `state` names.
            let data = mutation
                .room
                .as_ref()
                .filter(|_| checkpoint)
                .and_then(|room| {
                    room.data.as_ref().filter(|data| {
                        data.0.len() <= MAX_DATA_BYTES
                            && mdbn_wire::hash::sha256(&data.0) == room.state
                    })
                })
                .map(|data| data.0.clone());
            out.push((
                *record,
                RoomChange::Entry {
                    revision: row.revision,
                    body: body_changed.then_some(body),
                    data,
                },
            ));
        }
        Ok(out)
    }

    /// The entry at `seq` is committed: tell the rooms what it did.
    pub(super) fn room_applied(
        &mut self,
        seq: u64,
        mutation: B16,
        changes: Vec<(Uuid, RoomChange)>,
    ) -> Result<(), StoreError> {
        if changes.is_empty() || !self.room_open() {
            return Ok(());
        }
        let mut result = Ok(());
        for (record, change) in changes {
            let RoomChange::Entry {
                revision,
                body,
                data,
            } = change
            else {
                self.room_end(record);
                self.room_step();
                continue;
            };
            self.room_eject(record);
            let Some(room) = self.rooms.records.get_mut(&record) else {
                continue;
            };
            if room.told.is_none() {
                continue;
            }
            let bytes = body.as_ref().map_or(0, String::len) + data.as_ref().map_or(0, Vec::len);
            let cost = bytes.saturating_mul(room.local.len());
            if room.backlog.saturating_add(cost) > MAX_BACKLOG_BYTES {
                // Catching up on more than a session should be handed entry
                // by entry, or one entry too large to copy to every session:
                // what is queued for it goes, and the record is given once
                // when the queue is next drained.
                room.told = None;
                self.rooms.stale = true;
                self.pushes.retain(
                    |(_, push)| !matches!(push, Push::RoomEntry { record: r, .. } if *r == record),
                );
                continue;
            }
            room.backlog = room.backlog.saturating_add(cost);
            room.told = Some((seq, revision));
            for session in room.local.keys() {
                self.pushes.push((
                    *session,
                    Push::RoomEntry {
                        record,
                        seq,
                        revision,
                        body: body.clone(),
                        data: data.clone(),
                        reset: false,
                    },
                ));
            }
            result = result.and(self.room_entry_delivered(record, Some(mutation), body.is_some()));
        }
        result
    }

    /// Confirmed state changed without the entries between (a snapshot or a
    /// base was installed, a lost tail was replayed), or the sessions were
    /// not told every entry. A room whose record is not where its sessions
    /// were last told gets the record's position, revision and body, marked
    /// `reset`. Its members are told again too: an installed policy can
    /// change who may write.
    pub(super) fn room_reconcile(&mut self) {
        if !self.room_open() {
            return;
        }
        if let Err(e) = self.room_reconcile_now() {
            self.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(format!("store: {e}"))),
            );
        }
    }

    fn room_reconcile_now(&mut self) -> Result<(), StoreError> {
        let records: Vec<Uuid> = self.rooms.records.keys().copied().collect();
        let mut result = Ok(());
        for record in records {
            let row = match self.store.record(&record) {
                Ok(row) => row,
                Err(e) => {
                    result = result.and(Err(e));
                    continue;
                }
            };
            let Some(row) = row else {
                self.room_end(record);
                continue;
            };
            let body = body_of(&row);
            if body.len() > MAX_BODY_BYTES {
                self.room_end(record);
                continue;
            }
            self.room_notify(record);
            let Some(room) = self.rooms.records.get_mut(&record) else {
                continue;
            };
            if room.told == Some((row.modified_seq, row.revision)) {
                continue;
            }
            room.told = Some((row.modified_seq, row.revision));
            for session in room.local.keys() {
                self.pushes.push((
                    *session,
                    Push::RoomEntry {
                        record,
                        seq: row.modified_seq,
                        revision: row.revision,
                        body: Some(body.clone()),
                        data: None,
                        reset: true,
                    },
                ));
            }
            result = result.and(self.room_entry_delivered(record, None, true));
        }
        self.room_step();
        result
    }

    /// The stream `record`'s room is joined on.
    #[cfg(test)]
    pub(crate) fn room_stream_for_test(&self, record: Uuid) -> Option<B16> {
        self.rooms.records.get(&record)?.channel.joined()
    }
}

#[cfg(feature = "test-fixtures")]
impl<S: Store> Replica<S> {
    /// Records this local session is currently joined to, including unclaimed rooms.
    pub fn testing_session_rooms(&self, session: SessionId) -> std::collections::BTreeSet<B16> {
        self.rooms
            .records
            .keys()
            .filter(|id| self.room_member(**id, session))
            .copied()
            .collect()
    }
}
