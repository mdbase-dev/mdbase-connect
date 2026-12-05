//! The file's body at the point where its room stops owning it.
use super::*;
use crate::store::{ObservationId, RoomFileHistory};
use mdbn_core::merge::merge_room_body;
use mdbn_wire::{
    client::{Hold, HoldReason, IncidentKind},
    common::Value,
    snapshot::TextOrBlob,
};

// A verified move changes the path and a repeated save changes the counter.
fn choice_fingerprint(hold: &Hold) -> Hash {
    use mdbn_wire::{
        cbor::{self, Cbor},
        schema::Wire,
    };
    let sides = Cbor::Array(vec![
        hold.since.to_cbor(),
        hold.reason.to_cbor(),
        hold.base.as_ref().map_or(Cbor::Null, Wire::to_cbor),
        hold.mine.to_cbor(),
        hold.theirs.as_ref().map_or(Cbor::Null, Wire::to_cbor),
    ]);
    sha256(&cbor::encode(&sides).expect("stored choice encodes"))
}

impl EditorWrite {
    pub(in crate::replica) fn mark_header_choice(&mut self, hold: &Hold) {
        self.room_file.as_mut().expect("room choice").header_choice =
            Some(choice_fingerprint(hold));
    }

    pub(in crate::replica) fn matches_header_choice(&self, hold: &Hold) -> bool {
        self.room_file
            .as_ref()
            .and_then(|r| r.header_choice)
            .is_some_and(|marked| marked == choice_fingerprint(hold))
    }
}

impl RoomFileHistory {
    /// Merge the file against the confirmed body. None preserves both sides in a hold.
    fn exit_body<'a>(
        &self,
        known: Option<&str>,
        file: &'a str,
        record: &'a str,
    ) -> Option<Cow<'a, str>> {
        if file == record || Some(file) == known || self.bodies.contains(&sha256(file.as_bytes())) {
            return Some(Cow::Borrowed(record));
        }
        let known = known?;
        if !self.removed && self.bodies.is_empty() {
            return Some(Cow::Borrowed(file));
        }
        merge_room_body(known, file, record, self.removed).map(Cow::Owned)
    }
}

impl<S: Store> Replica<S> {
    pub(in crate::replica) fn room_file_row(&self, path: &str) -> Option<&EditorWrite> {
        // An exit retains its durable room history until the decision settles.
        if self.editor_publications.room_paths.is_empty() {
            return None;
        }
        self.editor_row(path).filter(|row| row.room_file.is_some())
    }

    pub(in crate::replica) fn room_rows_for_record(
        &self,
        id: B16,
    ) -> impl Iterator<Item = &EditorWrite> {
        self.editor_publications
            .room_paths
            .range((id, String::new())..)
            .take_while(move |(record, _)| *record == id)
            .map(|(_, key)| &self.editor_publications.paths[key])
    }

    pub(in crate::replica) fn awaiting_room_move(&self, path: &str) -> bool {
        !self.editor_publications.missing_room_sources.is_empty()
            && self
                .editor_publications
                .missing_room_sources
                .contains_key(&path_key(path))
    }

    pub(in crate::replica) fn wait_for_room_move(
        &mut self,
        id: B16,
        current_path: &str,
    ) -> Result<bool, StoreError> {
        let Some(row) = self.room_rows_for_record(id).next() else {
            return Ok(false);
        };
        if row.path == current_path {
            return Ok(false);
        }
        if self.awaiting_room_move(&row.path) {
            return Ok(true);
        }
        let window = self.store.file_move_window_ms();
        if window == 0
            || self.store.disk_revision(&row.path)?.is_none()
            || !matches!(self.store.editor_file_base(&row.path)?, FileBase::Absent)
        {
            return Ok(false);
        }
        let key = path_key(&row.path);
        // The peer move already ended this binding. Waiting for the file's
        // new name does not start another room interval when it arrives.
        self.start_room_exit(&key);
        let until = self
            .now()
            .saturating_add(i64::try_from(window).unwrap_or(i64::MAX));
        self.editor_publications
            .missing_room_sources
            .insert(key, until);
        Ok(true)
    }

    pub(super) fn expire_room_moves(&mut self, now: i64) -> Result<(), StoreError> {
        let due: Vec<_> = self
            .editor_publications
            .missing_room_sources
            .iter()
            .filter(|(_, until)| **until <= now)
            .map(|(p, _)| p.clone())
            .collect();
        if due.is_empty() {
            return Ok(());
        }
        // Drain the watcher's scheduled observations before retiring the row.
        // This consumes the opening walk if still pending. A completed walk
        // leaves only due paths and move timers to check here.
        self.observe(None)?;
        for path in due {
            if self
                .editor_publications
                .missing_room_sources
                .remove(&path)
                .is_none()
            {
                continue;
            }
            if let Some((path, id)) = self
                .room_file_row(&path)
                .map(|r| (r.path.clone(), r.room_file.as_ref().unwrap().record))
            {
                self.finish_editor_file(&path, None, false, true)?;
                self.before.insert(DiskKey::Record(id), None);
            }
        }
        self.materialize()
    }

    fn remember_room_file(&mut self, id: B16, path: &str, rev: Hash) {
        self.before.insert(
            DiskKey::Record(id),
            Some(Shown {
                path: path.into(),
                rev,
            }),
        );
    }

    pub(in crate::replica) fn retire_room_source(&self, tx: &mut Tx, path: &str) {
        self.end_room_source(tx, path, true)
    }

    fn end_room_source(&self, tx: &mut Tx, path: &str, end_claim: bool) {
        for mutation in self.waiting_on_path(path) {
            self.complete_key(tx, mutation, path, false);
        }
        Self::end_editor_file(tx, path_key(path), end_claim);
    }

    fn detach_room_file(&self, tx: &mut Tx, row: &mut EditorWrite, end_claim: bool) {
        self.end_room_source(tx, &row.path, end_claim);
        row.steps.clear();
        row.acknowledged = None;
    }

    fn room_file_conflict(
        &self,
        row: &EditorWrite,
        id: B16,
        file: String,
        confirmed: impl Into<String>,
        existing: Option<&Hold>,
    ) -> Hold {
        Hold {
            id,
            path: row.path.clone(),
            reason: HoldReason::Conflict,
            since: existing.map_or_else(|| self.now(), |h| h.since),
            base: row.disk.clone().map(TextOrBlob::Text),
            mine: TextOrBlob::Text(file),
            theirs: Some(TextOrBlob::Text(confirmed.into())),
            saves: existing.map_or(1, |h| h.saves),
        }
    }

    /// An agreeing source follows ordinary publication when its settled exit can retire.
    /// An acknowledged absence ends the source row and leaves its displayed choice on the note.
    /// Unverified bytes keep a reservation. An unpaired or unobserved file waits for the watcher.
    /// A verified draft leaves an ordinary choice and any claim or outstanding delivery.
    /// A verified agreement with no choice releases the settled exit row.
    fn handoff_room_source(
        &mut self,
        tx: &mut Tx,
        row: &EditorWrite,
        confirmed: Option<&str>,
        replaced: bool,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        let id = row.room_file.as_ref().expect("room source").record;
        let key = path_key(&row.path);
        // Puts follow deletes in the store transaction. An earlier effect may
        // have reinserted this source as an unverified reservation.
        let staged;
        let row = if tx.editor_writes_del.iter().any(|(k, _)| k == &key) {
            let Some(source) = Self::staged_room_row(tx, row, id) else {
                return Ok(());
            };
            staged = source.clone();
            &staged
        } else {
            row
        };
        let existing = tx.holds_put.iter().rev().find(|h| h.id == id).cloned().or(
            if tx.holds_del.contains(&id) {
                None
            } else {
                self.store.hold(&id)?
            },
        );
        let (file, needs_choice) = match self.store.editor_file_base(&row.path)? {
            FileBase::Text(file) => {
                let draft = existing.is_some()
                    || (row.disk.as_deref() != Some(&file) && Some(file.as_str()) != confirmed);
                if !draft && replaced {
                    self.end_room_draft(tx, row, None, false, releases);
                    return Ok(());
                }
                if !draft {
                    // An unclaimed file still at its agreement can follow ordinary
                    // publication once its last local exit write has settled.
                    if self.owner(&row.path).is_some() || row.disk.as_deref() != Some(&file) {
                        return Ok(());
                    }
                    let Some(m) = self
                        .editor_publications
                        .exits
                        .get(&path_key(&row.path))
                        .and_then(|e| e.pending)
                    else {
                        return Ok(());
                    };
                    if self.store.pending_get(&m)?.is_some() && !tx.pending_del.contains(&m) {
                        return Ok(());
                    }
                }
                (file, draft)
            }
            FileBase::Absent if replaced => {
                // A move pair may still name this indexed draft as its source.
                let draft = existing.as_ref().and_then(|h| match &h.mine {
                    TextOrBlob::Text(text) if path_key(&h.path) == path_key(&row.path) => {
                        Some(text.as_str())
                    }
                    _ => None,
                });
                let indexed = self.store.disk_revision(&row.path)?;
                self.end_room_draft(
                    tx,
                    row,
                    draft.filter(|d| Some(sha256(d.as_bytes())) == indexed),
                    false,
                    releases,
                );
                return Ok(());
            }
            FileBase::Absent
                if existing.is_some() && self.store.disk_revision(&row.path)?.is_none() =>
            {
                // The watcher already acknowledged that the displayed source no longer exists.
                self.retire_room_source(tx, &row.path);
                if let Some(s) = self.owner(&row.path).filter(|s| self.room_member(id, *s)) {
                    releases.push((s, id));
                }
                return Ok(());
            }
            FileBase::Unverified => {
                self.reserve_unverified_room_source(tx, row);
                return Ok(());
            }
            _ => return Ok(()),
        };
        // The ordinary held file has already ingested mine. Commit that
        // observation with the offer so a rescan cannot offer it to a successor.
        let observations = self.store.observe_room_draft(&row.path)?;
        let mut verified = false;
        let observed = !observations.is_empty();
        for o in observations {
            if o.moved_from.is_none()
                && o.provenance == crate::store::Provenance::Normal
                && !o.from_replaced_file
                && matches!(o.now, Some(crate::store::Observed::Text(ref text)) if text == &file)
            {
                if needs_choice {
                    self.store.credit_room_draft(o.token, id)?;
                }
                tx.ack_observations.push(o.token);
                verified = true;
            } else {
                self.store.defer_disk_observations(&[o.token])?;
            }
        }
        if !verified {
            if observed || replaced {
                self.reserve_unverified_room_source(tx, row);
            }
            return Ok(());
        }
        if needs_choice {
            self.handoff_verified_source(tx, row, file, confirmed, existing, replaced, releases);
        } else {
            self.retire_room_source(tx, &row.path);
        }
        Ok(())
    }

    pub(in crate::replica) fn reserved_room_save(&self, path: &str) -> Result<bool, StoreError> {
        let Some(row) = self.room_file_row(path).filter(|row| row.disk.is_none()) else {
            return Ok(false);
        };
        let key = path_key(path);
        let until = self
            .editor_publications
            .exits
            .get(&key)
            .and_then(|exit| exit.deadline)
            .or_else(|| match self.editor_publications.deliveries.get(&key) {
                Some(Delivery::Grace(until)) => Some(*until),
                _ => None,
            });
        Ok(until.is_some_and(|until| self.now() < until)
            && self.store.record_at(&key)?
                != Some(row.room_file.as_ref().expect("reserved source").record))
    }

    fn reserve_unverified_room_source(&mut self, tx: &mut Tx, row: &EditorWrite) {
        let id = row.room_file.as_ref().expect("room source").record;
        let key = path_key(&row.path);
        let source = Self::staged_room_row(tx, row, id).expect("reserved room source");
        // Removing X at this path cannot be delivered against an unknown
        // file. A simultaneous target for the successor is still owed.
        let removed: Vec<_> = source
            .steps
            .iter()
            .filter(|s| s.target.is_none())
            .map(|s| s.mutation)
            .collect();
        source.steps.retain(|s| s.target.is_some());
        source.disk = None;
        source
            .room_file
            .as_mut()
            .expect("room source")
            .header_choice = None;
        for mutation in removed {
            self.complete_key(tx, mutation, &row.path, false);
        }
        self.start_room_exit(&key);
    }

    pub(in crate::replica) fn handoff_verified_source(
        &self,
        tx: &mut Tx,
        row: &EditorWrite,
        file: String,
        confirmed: Option<&str>,
        existing: Option<Hold>,
        replaced: bool,
        releases: &mut Vec<(SessionId, B16)>,
    ) {
        let id = row.room_file.as_ref().expect("room source").record;
        let saved_since_offer = existing.as_ref().is_some_and(|hold| {
            matches!(&hold.mine, TextOrBlob::Text(old) if row.disk.as_ref() == Some(old) && *old != file)
        });
        // A reservation kept only the successor's deliveries.
        let keep_steps = saved_since_offer || (replaced && row.disk.is_none());
        self.end_room_draft(tx, row, Some(&file), keep_steps, releases);
        if existing.is_none() && confirmed == Some(&file) {
            // The credited bytes are already confirmed on the original note.
            return;
        }
        tx.holds_del.push(id);
        tx.holds_put.retain(|h| h.id != id);
        let hold = if let Some(mut hold) = existing {
            let mine = TextOrBlob::Text(file);
            if hold.mine != mine {
                hold.saves += 1;
                hold.mine = mine;
            }
            hold
        } else if let Some(doc) = confirmed {
            self.room_file_conflict(row, id, file, doc, None)
        } else {
            Hold {
                id,
                path: row.path.clone(),
                reason: if replaced {
                    HoldReason::UnknownProvenance
                } else {
                    HoldReason::DeletedElsewhere
                },
                since: self.now(),
                base: None,
                mine: TextOrBlob::Text(file),
                theirs: None,
                saves: 1,
            }
        };
        tx.holds_put.push(hold);
    }

    /// Leave the indexed ancestor and any outstanding publication of that draft to ordinary ingest.
    fn end_room_draft(
        &self,
        tx: &mut Tx,
        row: &EditorWrite,
        draft: Option<&str>,
        keep_steps: bool,
        releases: &mut Vec<(SessionId, B16)>,
    ) {
        let id = row.room_file.as_ref().expect("room source").record;
        let claimant = self.owner(&row.path);
        if let Some(session) = claimant.filter(|s| self.room_member(id, *s)) {
            releases.push((session, id));
        }
        if draft.is_none() && row.disk.is_some() {
            self.retire_room_source(tx, &row.path);
            return;
        }
        // An editor save collected into the existing choice leaves its header
        // delivery owed, just as an ordinary held-file save does.
        if ((row.disk.as_deref() == draft || keep_steps) && !row.steps.is_empty())
            || (claimant.is_some() && tx.records_del.contains(&id))
        {
            // Include delivery to a successor which was staged in this transaction.
            let mut ordinary = Self::staged_room_row(tx, row, id)
                .expect("retiring room row")
                .clone();
            Self::end_editor_file(tx, path_key(&row.path), false);
            ordinary.room_file = None;
            ordinary.disk = draft.map(str::to_owned);
            ordinary.acknowledged = None;
            tx.editor_writes_put.push(ordinary);
        } else {
            self.end_room_source(tx, &row.path, claimant.is_none());
            if claimant.is_some() {
                tx.editor_writes_put.push(EditorWrite {
                    path: row.path.clone(),
                    disk: draft.map(str::to_owned),
                    room_file: None,
                    acknowledged: None,
                    steps: Vec::new(),
                });
            }
        }
    }

    /// A watcher's verified move can carry the row ahead of the log. When the
    /// move settles elsewhere its physical draft still belongs to that row.
    pub(in crate::replica) fn carried_room_row(
        &self,
        pending: &crate::store::PendingRow,
    ) -> Option<EditorWrite> {
        use mdbn_wire::attachment_runtime_v1::Op::Legacy;
        let [Legacy(Op::Document(d))] = pending.mutation.ops.as_slice() else {
            return None;
        };
        let (from, to) = (d.base.as_ref()?, d.new.as_ref()?);
        if pending.mutation.source != mdbn_wire::intent::Source::External || from.path == to.path {
            return None;
        }
        let mut rows = self.room_rows_for_record(d.id).peekable();
        rows.peek()?;
        // The physical file follows the planner's assigned name, which can
        // differ from the name in the document operation.
        let target = pending
            .effects
            .iter()
            .find_map(|e| match e {
                Effect::PutRecord(r) if r.id == d.id => Some(&r.path),
                _ => None,
            })
            .unwrap_or(&to.path);
        let key = path_key(target);
        rows.find(|row| path_key(&row.path) == key).cloned()
    }

    pub(in crate::replica) fn finish_room_move(
        &mut self,
        tx: &mut Tx,
        row: &EditorWrite,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        let id = row.room_file.as_ref().expect("carried room row").record;
        let key = path_key(&row.path);
        let owner = if let Some(r) = tx.records_put.iter().find(|r| r.id == id) {
            path_key(&r.path) == key
        } else {
            !tx.records_del.contains(&id) && self.store.record_at(&key)? == Some(id)
        };
        if !owner {
            #[cfg(feature = "test-fixtures")]
            if let Some(save) = BEFORE_CARRIED_HANDOFF.take() {
                save(&row.path);
            }
            self.handoff_room_source(tx, row, None, true, releases)?;
        }
        Ok(())
    }

    // Handoff can retire the old path and stage a row for the same ID in one
    // transaction. Advance that row, or the surviving source still waiting for a move.
    pub(in crate::replica) fn staged_room_row<'a>(
        tx: &'a mut Tx,
        previous: &EditorWrite,
        id: B16,
    ) -> Option<&'a mut EditorWrite> {
        let key = path_key(&previous.path);
        if let Some(i) = tx
            .editor_writes_put
            .iter()
            .rposition(|r| path_key(&r.path) == key)
        {
            return tx
                .editor_writes_put
                .get_mut(i)
                .filter(|r| r.room_file.as_ref().is_some_and(|h| h.record == id));
        }
        if tx.editor_writes_del.iter().any(|(k, _)| k == &key) {
            return None;
        }
        tx.editor_writes_put.push(previous.clone());
        tx.editor_writes_put.last_mut()
    }

    /// Replanning a queued save can open its first choice after the note has moved.
    pub(in crate::replica) fn handoff_replanned_drafts(
        &mut self,
        tx: &mut Tx,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        let sources: Vec<_> = tx
            .holds_put
            .iter()
            .filter_map(|h| {
                self.room_file_row(&h.path)
                    .filter(|r| r.room_file.as_ref().unwrap().record == h.id)
                    .map(|r| (h.id, r.clone()))
            })
            .collect();
        for (id, row) in sources {
            if let Some(record) = self.store.record(&id)?
                && path_key(&record.path) != path_key(&row.path)
            {
                self.handoff_room_source(tx, &row, Some(&record.doc), false, releases)?;
            }
        }
        Ok(())
    }

    pub(in crate::replica) fn stage_room_history(
        &mut self,
        tx: &mut Tx,
        mutation: &mdbn_wire::attachment_runtime_v1::Mutation,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        if self.editor_publications.room_paths.is_empty() {
            return Ok(());
        }
        if let Some(row) = tx
            .own_retained_put
            .last()
            .and_then(|(_, p)| self.carried_room_row(p))
        {
            self.finish_room_move(tx, &row, releases)?;
        }
        for i in 0..tx.records_del.len() {
            let id = tx.records_del[i];
            if self.room_rows_for_record(id).next().is_none() {
                continue;
            }
            if let Some(hold) = self.store.hold(&id)? {
                let row = self
                    .room_file_row(&hold.path)
                    .filter(|r| r.room_file.as_ref().unwrap().record == id)
                    .cloned();
                if let Some(row) = row {
                    self.handoff_room_source(tx, &row, None, false, releases)?;
                }
            }
        }
        for i in 0..tx.records_put.len() {
            let record = &tx.records_put[i];
            let id = record.id;
            if self.room_rows_for_record(id).next().is_none() {
                continue;
            }
            let Some(old) = self.store.record(&id)? else {
                continue;
            };
            let destination = path_key(&record.path);
            if destination != path_key(&old.path) || self.store.hold(&id)?.is_some() {
                let sources: Vec<_> = self
                    .room_rows_for_record(id)
                    .filter(|row| {
                        let key = path_key(&row.path);
                        key != destination && !tx.editor_writes_del.iter().any(|(k, _)| k == &key)
                    })
                    .cloned()
                    .collect();
                for source in sources {
                    let doc = tx.records_put[i].doc.clone();
                    self.handoff_room_source(tx, &source, Some(&doc), false, releases)?;
                }
            }
            for previous in self.room_rows_for_record(id) {
                let record = &tx.records_put[i];
                let old_body = previous.pieces(&old.doc).1;
                let new_body = previous.pieces(&record.doc).1;
                if old_body == new_body {
                    continue;
                }
                let body = sha256(new_body.as_bytes());
                let confirmed_capture = tx.pending_del.contains(&mutation.id);
                let Some(row) = Self::staged_room_row(tx, previous, id) else {
                    continue;
                };
                // The file that produced a successful conditional capture is the
                // common ancestor of further file saves and the confirmed merge.
                // Replaying the same diff from the old agreement duplicates lines.
                if confirmed_capture && self.settle_room_capture(row, mutation, id)? {
                    continue;
                }
                if let Some(history) = &mut row.room_file {
                    let mut insertions = false;
                    let mut unknown_or_removed = false;
                    for op in &mutation.ops {
                        use mdbn_wire::attachment_runtime_v1::Op::Legacy;
                        match op {
                            Legacy(Op::Update(u) | Op::UpdateLive(u)) if u.id == id => {
                                if let Some(edits) = &u.body_edits {
                                    insertions |= !edits.is_empty();
                                    unknown_or_removed |= edits.iter().any(|e| e.start < e.end);
                                }
                                unknown_or_removed |= u.body.is_some();
                            }
                            Legacy(Op::Document(d)) if d.id == id => unknown_or_removed = true,
                            Legacy(Op::Rename(r)) if r.update_refs => unknown_or_removed = true,
                            _ => {}
                        }
                    }
                    history.confirmed(body, unknown_or_removed || !insertions);
                }
            }
        }
        for i in 0..tx.records_put.len() {
            let record = &tx.records_put[i];
            let id = record.id;
            if let Some(row) = self.room_file_row(&record.path)
                && row.room_file.as_ref().unwrap().record != id
            {
                self.handoff_room_source(tx, &row.clone(), None, true, releases)?;
            }
        }
        Ok(())
    }

    /// Both a log entry and a snapshot receipt can confirm a local capture.
    /// Advance its file ancestor in the transaction that removes the pending row.
    pub(in crate::replica) fn settle_room_capture(
        &self,
        row: &mut EditorWrite,
        mutation: &mdbn_wire::attachment_runtime_v1::Mutation,
        id: B16,
    ) -> Result<bool, StoreError> {
        let [mdbn_wire::attachment_runtime_v1::Op::Legacy(Op::Document(d))] =
            mutation.ops.as_slice()
        else {
            return Ok(false);
        };
        if row.room_file.is_none()
            || mutation.source != mdbn_wire::intent::Source::External
            || d.id != id
            || d.if_revision.is_none()
        {
            return Ok(false);
        }
        let (Some(base), Some(new)) = (&d.base, &d.new) else {
            return Ok(false);
        };
        let (Text::Inline(before), Text::Inline(after)) = (&base.doc, &new.doc) else {
            return Ok(false);
        };
        let new_body = row.pieces(after).1;
        if row.pieces(before).1 == new_body {
            return Ok(false);
        }
        if new.path != row.path
            && self
                .room_rows_for_record(id)
                .any(|other| other.path != row.path)
        {
            // A second binding for this ID has its own file agreement.
            row.room_file
                .as_mut()
                .expect("room row")
                .confirmed(sha256(new_body.as_bytes()), true);
            return Ok(true);
        }
        let file = match self.editor_publications.captured_files.get(&mutation.id) {
            Some(file) => Some(file.clone()),
            None => {
                // Queueing the capture acknowledged its observation in
                // the index. Later saves stay unacknowledged while pending.
                let indexed = self.store.disk_revision(&row.path)?;
                match self.store.editor_file_base(&row.path)? {
                    FileBase::Text(file) if Some(sha256(file.as_bytes())) == indexed => Some(file),
                    _ => None,
                }
            }
        };
        if let Some(file) = file {
            let file_body = row.pieces(&file).1;
            let mut confirmed = new_body.chars();
            let removed = !file_body.chars().all(|c| confirmed.any(|n| n == c));
            let mut history = crate::store::RoomFileHistory::new(id);
            history.confirmed(sha256(new_body.as_bytes()), removed);
            row.room_file = Some(history);
            row.disk = Some(file);
        } else {
            // The file no longer proves the captured bytes. Ordinary ingest
            // preserves a newer file in a provenance hold.
            row.room_file = None;
            row.disk = None;
        }
        Ok(true)
    }

    fn prepare_room_reads(
        &mut self,
        tx: Tx,
        read_paths: impl IntoIterator<Item = String>,
    ) -> Result<BTreeMap<String, Vec<crate::store::Observation>>, StoreError> {
        let mut reads = BTreeMap::new();
        let prepare = (|| {
            for path in read_paths {
                let observations = self.store.observe_editor_file(&path)?;
                reads.insert(path, observations);
            }
            if !tx.editor_writes_put.is_empty() {
                self.commit_editor(tx)?;
            }
            Ok(())
        })();
        if let Err(error) = prepare {
            for o in reads.into_values().flatten() {
                self.store.release_disk_observation(o.token)?;
            }
            return Err(error);
        }
        Ok(reads)
    }

    /// Prepare every changed row and live read before accepting the claim map.
    /// After this commit ingestion and publication have their own outcomes.
    pub(in crate::replica) fn replace_room_editors(
        &mut self,
        session: SessionId,
        paths: BTreeMap<String, EditorClaim>,
        reported: BTreeMap<String, (String, Option<B16>)>,
        ended: Vec<String>,
    ) -> Result<(), StoreError> {
        let mut tx = Tx::default();
        let mut bind = BTreeMap::new();
        let mut read_paths = BTreeSet::new();
        let old = self.sessions[&session]
            .editors
            .as_ref()
            .expect("negotiated editor session");
        let ended: Vec<_> = ended
            .into_iter()
            .map(|key| {
                let path = old[&key].path.clone();
                if self.room_file_row(&path).is_some() {
                    read_paths.insert(path.clone());
                }
                (key, path)
            })
            .collect();
        for (key, editor) in &paths {
            let id = reported[key].1;
            let bound = match id.filter(|id| self.room_member(*id, session)) {
                Some(id) if self.room_claim_conflict(&editor.path, id)?.is_none() => Some(id),
                _ => None,
            };
            let new = match bound {
                Some(id) => self.prepare_room_binding(&editor.path, id)?,
                None => None,
            };
            if let (Some(id), Some(_)) = (bound, &new) {
                bind.insert(key.clone(), id);
                read_paths.insert(editor.path.clone());
            } else if editor.clean_buffer.is_some()
                && (self.editor_publications.exits.contains_key(key)
                    || (bound.is_some() && self.room_file_row(&editor.path).is_some()))
            {
                read_paths.insert(editor.path.clone());
            }
            if let Some(mut row) = new
                .map(Cow::Owned)
                .or_else(|| self.editor_row(&editor.path).map(Cow::Borrowed))
            {
                self.confirm_clean_file(&mut row, editor, None)?;
                if let Cow::Owned(row) = row {
                    tx.editor_writes_put.push(row);
                }
            }
        }
        let mut reads = self.prepare_room_reads(tx, read_paths)?;
        // The session was validated before preparing its report.
        if let Some(state) = self.sessions.get_mut(&session) {
            state.editors = Some(paths);
        }
        let mut result = Ok(());
        for (key, path) in ended {
            if let Some(read) = reads.remove(&path) {
                result = result.and(self.ingest_room_exit(&path, |_| Ok(read)));
            } else {
                self.editor_claim_ended(&key);
            }
        }
        for (key, (path, record)) in reported {
            if !self
                .sessions
                .get(&session)
                .and_then(|s| s.editors.as_ref())
                .is_some_and(|claims| claims.contains_key(&key))
            {
                continue;
            }
            self.editor_claim_reported(&path, record);
            if let Some(id) = bind.get(&key) {
                result = result.and(self.activate_room_file(
                    &path,
                    *id,
                    reads.remove(&path).expect("prepared room file"),
                ));
            } else if let Some(read) = reads.remove(&path) {
                result = result.and(self.try_ingest(read));
            }
        }
        result
    }

    pub(in crate::replica) fn try_ingest(
        &mut self,
        observations: Vec<crate::store::Observation>,
    ) -> Result<(), StoreError> {
        if !self.ingest_ready() {
            let tokens = observations.iter().map(|o| o.token).collect::<Vec<_>>();
            return self.store.defer_disk_observations(&tokens);
        }
        let ready = super::super::disk::finish_native(self.prepare_ingest(observations))
            .flatten()
            .ok_or_else(|| StoreError::Io("could not prepare the room file read".into()))?;
        let mut ready = ready.into_iter();
        while let Some(o) = ready.next() {
            let token = o.token;
            if let Err(e) = self.ingest_one(o, None) {
                let tokens = std::iter::once(token)
                    .chain(ready.map(|o| o.token))
                    .collect::<Vec<_>>();
                self.store.defer_disk_observations(&tokens)?;
                return Err(e);
            }
        }
        self.finish_ingest();
        Ok(())
    }

    pub(in crate::replica) fn stage_snapshot_room_files(
        &mut self,
        tx: &mut Tx,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        for (id, key) in self.editor_publications.room_paths.clone() {
            let previous = &self.editor_publications.paths[&key];
            let index = &self.install_rows.index;
            let record = index.record_path(&id);
            let replaced =
                !record.is_some_and(|(p, _)| path_key(p) == key) && index.has_record_at(&key);
            let Some((path, revision)) = record else {
                if replaced {
                    self.handoff_room_source(tx, &previous.clone(), None, true, releases)?;
                }
                continue;
            };
            let old = self.store.record(&id)?;
            let staged;
            let record = if self.store.stages() {
                staged = self.store.staged_record(&id)?;
                staged.as_ref()
            } else {
                tx.records_put.iter().find(|r| r.id == id)
            }
            .ok_or_else(|| StoreError::Corrupt("missing staged room record".into()))?;
            let unchanged = old
                .as_ref()
                .is_some_and(|r| r.modified_seq == record.modified_seq && r.revision == *revision);
            let previous = previous.clone();
            let body = sha256(previous.pieces(&record.doc).1.as_bytes());
            if replaced
                || (key != path_key(path)
                    && old
                        .as_ref()
                        .is_some_and(|r| path_key(&r.path) != path_key(path)))
            {
                let doc = record.doc.clone();
                self.handoff_room_source(tx, &previous, Some(&doc), replaced, releases)?;
                if replaced {
                    continue;
                }
            }
            if unchanged {
                continue;
            }
            if let Some(row) = Self::staged_room_row(tx, &previous, id) {
                row.room_file
                    .as_mut()
                    .expect("room row")
                    .confirmed(body, true);
            }
        }
        Ok(())
    }

    pub(super) fn clean_room_file(&self, path: &str, live: Hash) -> bool {
        self.editor_claim(path)
            .is_some_and(|(_, claim)| claim.clean_buffer == Some(live))
    }

    fn unsettled_room_write(
        &self,
        id: B16,
        row: &EditorWrite,
        confirmed: &str,
        needs_revision: bool,
    ) -> Result<Option<B16>, StoreError> {
        let body = row.pieces(confirmed).1;
        for order in self.touch.affected([&crate::plan::id_key(&id)]) {
            let Some(p) = self
                .store
                .pending(order.checked_sub(1), 1)?
                .into_iter()
                .next()
                .filter(|p| p.order == order)
            else {
                continue;
            };
            // Replanning can leave an unsettled write without optimistic effects.
            let requested = p.mutation.ops.iter().any(|op| match op {
                mdbn_wire::attachment_runtime_v1::Op::Legacy(Op::Update(u) | Op::UpdateLive(u)) => {
                    u.id == id && (u.body.is_some() || u.body_edits.is_some())
                }
                mdbn_wire::attachment_runtime_v1::Op::Legacy(Op::Document(d)) if d.id == id => {
                    // A saved header has already advanced the observed file. Wait
                    // for its receipt before treating that file as an agreement.
                    d.base != d.new
                }
                _ => false,
            });
            let changed = p.effects.iter().any(|e| match e {
                Effect::PutRecord(r) if r.id == id => match &r.doc {
                    Text::Inline(doc) if needs_revision => doc != confirmed,
                    Text::Inline(doc) => row.pieces(doc).1 != body,
                    _ => true,
                },
                _ => false,
            });
            if requested || changed {
                return Ok(Some(p.mutation.id));
            }
        }
        Ok(None)
    }

    pub(in crate::replica) fn observe_held_room_body(
        &self,
        tx: &mut Tx,
        hold: &Hold,
        o: &crate::store::Observation,
    ) -> Result<(), StoreError> {
        let Some(Observed::Text(file)) = &o.now else {
            return Ok(());
        };
        if o.from_replaced_file
            || o.moved_from.is_some()
            || o.provenance != crate::store::Provenance::Normal
        {
            return Ok(());
        }
        if let Some(previous) = self.room_file_row(&o.path)
            && previous.room_file.as_ref().unwrap().record == hold.id
            && self.record_write_admission().check_source(file).is_ok()
            && let Some(record) = self.store.record(&hold.id)?
        {
            let mut row = previous.clone();
            let changed = !matches!(&hold.mine, TextOrBlob::Text(old) if old == file);
            if changed && row.matches_header_choice(hold) {
                let mut updated = hold.clone();
                updated.mine = TextOrBlob::Text(file.into());
                row.mark_header_choice(&updated);
            }
            row.observe_room_body(
                file,
                row.pieces(&record.doc).1,
                changed,
                self.clean_room_file(&o.path, sha256(file.as_bytes())),
            );
            if &row != previous {
                tx.editor_writes_put.push(row);
            }
        }
        Ok(())
    }

    /// End ownership and decide the file's header and body independently. The
    /// durable file agreement survives until a conditional capture settles.
    pub(in crate::replica) fn reconcile_room_save(
        &mut self,
        id: B16,
        mut row: EditorWrite,
        file: &str,
        token: Option<ObservationId>,
    ) -> Result<bool, StoreError> {
        let Some(record) = self.store.record(&id)? else {
            return Ok(false);
        };
        // A report can reach the destination before a watcher pairs its
        // rename. Without a verified ancestor only equality or a remembered
        // body establishes which version to publish.
        let disk = row.disk.as_deref().map(|source| row.pieces(source));
        let Some(history) = &row.room_file else {
            return Ok(false);
        };
        let key = path_key(&row.path);
        let hash = sha256(file.as_bytes());
        let (file_head, file_body) = row.pieces(file);
        let (record_head, record_body) = row.pieces(&record.doc);
        let exit = self.start_room_exit(&key);
        exit.revision = Some(record.revision);
        let deadline = exit.deadline;
        let merged = history.exit_body(disk.map(|(_, body)| body), file_body, record_body);
        let prefix = row.published_prefix(Some(file));
        let head_base = self.editor_save_base(&row.path, &row, file, hash, prefix);
        // Attribute the header using the same fence merge as any other save.
        let head = self.editor_merge(&row.path, head_base, record_head, file_head);
        let body = merged.as_deref().filter(|b| {
            head.document.len().saturating_add(b.len())
                <= mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES
        });
        // A body prompt offers a whole file. Settle and verify its header
        // first, so either choice preserves the already accepted header.
        let room_wait = deadline.is_some_and(|t| self.now() < t);
        let header_first = disk.is_some()
            && file_head != record_head
            && (body.is_none() || (room_wait && head.document != record_head));
        let chosen = (if header_first {
            Some(record_body)
        } else {
            body
        })
        .filter(|_| head.conflicts.is_empty() && (disk.is_some() || file_head == record_head))
        .and_then(|b| row.with_body(&head.document, b))
        .filter(|source| self.record_write_admission().check_source(source).is_ok());
        // A conditional capture names the confirmed revision of the whole
        // document. A queued header edit can change that revision too.
        let needs_revision = chosen.as_ref().is_some_and(|doc| doc != &record.doc);
        let pending = self.unsettled_room_write(id, &row, &record.doc, needs_revision)?;
        self.start_room_exit(&key).pending = pending;
        if pending.is_some()
            || self
                .editor_claim(&row.path)
                .is_some_and(|(_, claim)| claim.clean_buffer != Some(hash))
        {
            if let Some(t) = token {
                self.store.release_disk_observation(t)?;
            }
            return Ok(true);
        }
        // A body confirmed after the holder left has no room handoff. The
        // deciding read proves ordinary file targets again, including that body.
        let proved_body = if body == Some(file_body) && !history.bodies.is_empty() {
            // A continuation of the confirmed edits shows those edits on disk.
            record_body
        } else {
            file_body
        };
        let prefix = row.published_pieces(Some((file_head, proved_body)), false);
        let mut tx = Tx::default();
        for step in row.steps.drain(..prefix) {
            self.complete_key(&mut tx, step.mutation, &row.path, true);
        }
        let verify_header =
            header_first && head.conflicts.is_empty() && head.document == record_head;
        let wait_for_room = !header_first && body != Some(record_body) && room_wait;
        if verify_header || wait_for_room {
            let verified = disk.and_then(|(header, body)| {
                (file_head == record_head && header != file_head)
                    .then(|| row.with_body(file, body))
                    .flatten()
            });
            let verified_header = verified.is_some();
            if let Some(verified) = verified {
                row.disk = Some(verified);
                row.acknowledged = None;
            }
            if prefix != 0 || verified_header {
                tx.editor_writes_put.push(row.clone());
                self.commit_editor(tx)?;
            }
            if let Some(t) = token {
                self.store.release_disk_observation(t)?;
            }
            if verify_header {
                if self.owner(&row.path).is_some() {
                    self.deliver(&row.path)?;
                } else if let Some(target) = row.with_body(&record.doc, file_body) {
                    self.conditional_header(id, &row.path, file, target)?;
                }
            }
            return Ok(true);
        }
        row.acknowledged = None;
        let path = row.path.clone();
        let Some(chosen) = chosen else {
            tx.holds_put
                .push(self.room_file_conflict(&row, id, file.into(), record.doc, None));
            for m in self.waiting_on_path(&path) {
                self.complete_key(&mut tx, m, &path, false);
            }
            if head.conflicts.is_empty() {
                Self::end_editor_file(&mut tx, key, false);
            } else {
                row.mark_header_choice(tx.holds_put.last().expect("new header choice"));
                tx.editor_writes_put.push(row);
            }
            tx.ack_observations.extend(token);
            self.commit_editor(tx)?;
            self.status_dirty = true;
            self.push_holds();
            return Ok(true);
        };
        self.remember_room_file(id, &path, hash);
        if chosen != record.doc {
            let captures_body = row.pieces(&chosen).1 != record_body;
            let v = |path: String, doc: String| DocVersion {
                path,
                doc: Text::Inline(doc),
            };
            let op = Op::Document(Document {
                id,
                base: Some(v(path.clone(), record.doc)),
                new: Some(v(path.clone(), chosen)),
                if_revision: Some(record.revision),
            });
            let m = self.capture(vec![op], mdbn_wire::intent::Source::External);
            tx.editor_writes_put.push(row);
            let receipt =
                self.queue_mutation_inner(m, token.into_iter().collect(), None, false, tx)?;
            if receipt.state == mdbn_wire::client::ReceiptState::Rejected {
                return Err(StoreError::Io(format!(
                    "room file capture rejected: {:?}",
                    receipt.problem
                )));
            }
            if receipt.state == mdbn_wire::client::ReceiptState::Pending {
                if captures_body {
                    self.editor_publications
                        .captured_files
                        .insert(receipt.mutation, file.into());
                }
                self.start_room_exit(&key).pending = Some(receipt.mutation);
            }
            return Ok(true);
        }
        self.editor_publications.exits.remove(&key);
        row.room_file = None;
        row.disk = Some(file.into());
        let header_owed = room_wait
            && file_body == record_body
            && !row.steps.is_empty()
            && row.steps.iter().all(|step| step.changed == [true, false]);
        let finished = file == chosen && row.steps.is_empty();
        if finished {
            Self::end_editor_file(&mut tx, key.clone(), false);
        } else {
            tx.editor_writes_put.push(row);
        }
        tx.ack_observations.extend(token);
        self.commit_editor(tx)?;
        // Committing an older deletion target can clear the previous delivery.
        if !finished && self.owner(&path).is_none() {
            if header_owed {
                // The body is settled. The undelivered title still has ordinary editor grace.
                self.editor_claim_ended(&key);
            } else {
                self.editor_publications
                    .deliveries
                    .insert(key, Delivery::Released(record.doc));
            }
        }
        Ok(true)
    }

    pub(in crate::replica) fn bind_current_room_file(
        &mut self,
        path: &str,
        id: B16,
    ) -> Result<(), StoreError> {
        if self.bound_room(path, id)
            && self.room_file_row(path).is_none()
            && self.store.record_at(&path_key(path))? == Some(id)
        {
            self.bind_room_file(path, id)?;
        }
        Ok(())
    }

    fn room_claim_conflict(&self, path: &str, id: B16) -> Result<Option<&'static str>, StoreError> {
        if self
            .room_file_row(path)
            .is_some_and(|r| r.room_file.as_ref().unwrap().record != id)
        {
            return Ok(Some(
                "the file still holds an unresolved draft of another note",
            ));
        }
        let key = path_key(path);
        Ok(match self.store.record_at(&key)? {
            Some(owner) if owner != id => {
                Some("the file belongs to another note until the local rename confirms")
            }
            _ if self
                .store
                .holds()?
                .iter()
                .any(|hold| hold.id != id && path_key(&hold.path) == key) =>
            {
                Some("the file still holds an unresolved draft of another note")
            }
            _ => None,
        })
    }

    pub(in crate::replica) fn join_room_file(
        &mut self,
        id: B16,
        session: SessionId,
        confirmed_path: String,
    ) -> ApiResult<()> {
        let path = match self.layer.record_change(&crate::convert::uuid(&id)) {
            Some(Some(row)) => &row.path,
            Some(None) => return Ok(()),
            None => &confirmed_path,
        };
        let Some(claim) = self
            .sessions
            .get(&session)
            .and_then(|s| s.editors.as_ref()?.get(&path_key(path)))
        else {
            return Ok(());
        };
        if claim.path != *path {
            return Err(super::super::submit::store_err(StoreError::Io(
                "editor path spelling differs from the room record".into(),
            )));
        }
        if let Some(message) = self.room_claim_conflict(path, id).map_err(store_err)? {
            return Err(ErrorCode::Conflict.err(message));
        }
        self.bind_room_file(&claim.path.clone(), id)
            .map_err(super::super::submit::store_err)
    }

    pub(in crate::replica) fn leave_room_file(
        &mut self,
        id: B16,
        session: SessionId,
    ) -> Result<(), StoreError> {
        let Some(claims) = self.sessions.get(&session).and_then(|s| s.editors.as_ref()) else {
            return Ok(());
        };
        let paths: Vec<_> = self
            .room_rows_for_record(id)
            .filter(|row| claims.contains_key(&path_key(&row.path)))
            .map(|row| row.path.clone())
            .collect();
        paths.into_iter().fold(Ok(()), |result, path| {
            result.and(self.resume_room_file(&path))
        })
    }

    pub(super) fn prepare_room_binding(
        &self,
        path: &str,
        id: B16,
    ) -> Result<Option<EditorWrite>, StoreError> {
        let previous = match self.editor_row(path) {
            Some(row) => Some(row.clone()),
            None => match self.known_disk(path)? {
                FileBase::Absent => FileBase::Unverified,
                file => file,
            }
            .obligation(path, None),
        };
        let Some(mut row) = previous else {
            return Ok(None);
        };
        if row.room_file.is_none() {
            let Some(record) = self.store.record(&id)? else {
                return Ok(None);
            };
            let body = row.pieces(&record.doc).1;
            let mut history = RoomFileHistory::new(id);
            if row.disk.as_ref().map(|disk| row.pieces(disk).1) != Some(body) {
                // As with a snapshot gap, the intervening entries are unknown.
                history.confirmed(sha256(body.as_bytes()), true);
            }
            row.room_file = Some(history);
        } else if !self.editor_publications.exits.contains_key(&path_key(path))
            && !self.reclaiming_room_file(path)
        {
            return Ok(None);
        }
        // Keep proof of a header already handed to the editor. An acknowledgement
        // which only delivered a body no longer blocks the next header.
        if let (Some(disk), Some(ack)) = (&row.disk, &row.acknowledged)
            && row.pieces(disk).0 == row.pieces(&ack.logical).0
        {
            row.acknowledged = None;
        }
        Ok(Some(row))
    }

    fn bind_room_file(&mut self, path: &str, id: B16) -> Result<(), StoreError> {
        let Some(row) = self.prepare_room_binding(path, id)? else {
            return Ok(());
        };
        let tx = Tx {
            editor_writes_put: vec![row],
            ..Tx::default()
        };
        let mut reads = self.prepare_room_reads(tx, [path.to_owned()])?;
        let read = reads.remove(path).expect("prepared room file");
        if let Err(e) = self.activate_room_file(path, id, read) {
            self.incident(
                IncidentKind::Integrity,
                Some(Value::Text(format!("room file ingest: {e}"))),
            );
        }
        Ok(())
    }

    pub(super) fn activate_room_file(
        &mut self,
        path: &str,
        id: B16,
        read: Vec<crate::store::Observation>,
    ) -> Result<(), StoreError> {
        self.abandon_delivery(&path_key(path));
        self.editor_publications.exits.remove(&path_key(path));
        let handoff = self.room_entry_delivered(id, None, false);
        handoff.and(self.try_ingest(read))
    }

    pub(in crate::replica) fn reserve_vacated_room_sources(
        &mut self,
        id: B16,
        current: Option<&str>,
    ) {
        let paths: Vec<_> = self
            .room_rows_for_record(id)
            .filter(|r| Some(r.path.as_str()) != current)
            .map(|r| path_key(&r.path))
            .filter(|key| !self.editor_publications.exits.contains_key(key))
            .collect();
        for key in paths {
            self.start_room_exit(&key);
        }
    }

    pub(super) fn resume_room_file(&mut self, path: &str) -> Result<(), StoreError> {
        self.ingest_room_exit(path, |store| store.observe_editor_file(path))
    }

    fn ingest_room_exit(
        &mut self,
        path: &str,
        read: impl FnOnce(&mut S) -> Result<Vec<crate::store::Observation>, StoreError>,
    ) -> Result<(), StoreError> {
        let exit = self.start_room_exit(&path_key(path));
        let expired = exit.deadline.is_none();
        let verify = expired && exit.pending.is_none();
        let observed = if verify
            && let Some(row) = self.room_file_row(path)
            && row.disk.is_none()
            && self
                .store
                .tombstone(&row.room_file.as_ref().expect("room source").record)?
                .is_some_and(|tomb| tomb.path_key == path_key(path))
        {
            // Process a due pair before treating the unverified source as a plain save.
            self.observe(Some(&[path.to_owned()])).map(|()| None)
        } else {
            read(&mut self.store).map(Some)
        };
        let file = match observed {
            Ok(observations) => {
                if let Some(observations) = observations {
                    self.try_ingest(observations)?;
                }
                if !verify || !self.unverified_editor_file(path) {
                    return Ok(());
                }
                self.store.editor_file_base(path)
            }
            Err(error) => Err(error),
        };
        let base = match file {
            Ok(base) => Some(base),
            Err(error) if expired => {
                self.incident(
                    IncidentKind::Integrity,
                    Some(Value::Text(error.to_string())),
                );
                None
            }
            Err(error) => return Err(error),
        };
        let failed_read = base.is_none();
        if verify && self.unverified_editor_file(path) {
            if let Some(row) = self.room_file_row(path).cloned()
                && self.store.record_at(&path_key(path))?
                    != Some(row.room_file.as_ref().expect("room source").record)
            {
                // The one deadline ends the vacated binding, including on a
                // file error. Keep the ordinary claimant and its owed deliveries.
                let mut tx = Tx::default();
                let mut releases = Vec::new();
                self.end_room_draft(&mut tx, &row, None, false, &mut releases);
                self.commit_editor(tx)?;
                self.end_released_room_members(releases);
                if self.unverified_editor_file(path)
                    && let Some(base) = base
                {
                    self.accept_editor_file_base(path, base)?;
                }
            } else if base == Some(FileBase::Absent) {
                self.accept_editor_file_base(path, FileBase::Absent)?;
            }
        }
        if failed_read && self.room_file_row(path).is_some() {
            let deadline = self.now().saturating_add(ROOM_FILE_RECLAIM_MS as i64);
            self.start_room_exit(&path_key(path)).deadline = Some(deadline);
        }
        Ok(())
    }

    fn start_room_exit(&mut self, key: &str) -> &mut RoomExit {
        let deadline = match self.editor_publications.deliveries.get(key) {
            Some(Delivery::Grace(t)) => *t,
            _ => self.now().saturating_add(ROOM_FILE_RECLAIM_MS as i64),
        };
        if !self.editor_publications.exits.contains_key(key) {
            self.abandon_delivery(key);
        }
        self.editor_publications
            .exits
            .entry(key.into())
            .or_insert(RoomExit {
                deadline: Some(deadline),
                ..RoomExit::default()
            })
    }

    pub(in crate::replica) fn resume_settled_room_exit(
        &mut self,
        path: &str,
        id: Option<B16>,
    ) -> Result<bool, StoreError> {
        if self.editor_publications.exits.is_empty() {
            return Ok(false);
        }
        let key = path_key(path);
        let Some(exit) = self.editor_publications.exits.get(&key) else {
            return Ok(false);
        };
        let latest = id
            .map(|id| self.store.record(&id))
            .transpose()?
            .flatten()
            .map(|r| r.revision);
        // A delete is published conditionally against the editor's known
        // file. There is no current document for a room exit to merge with.
        if latest.is_none() {
            return Ok(false);
        }
        let ready = match exit.pending {
            Some(m) => self.store.pending_get(&m)?.is_none(),
            None => exit.revision.is_some() && exit.revision != latest,
        };
        if ready {
            let exit = self.start_room_exit(&key);
            exit.pending = None;
            exit.revision = latest;
            self.resume_room_file(path)?;
        }
        Ok(ready)
    }

    /// A matched local move can be assigned a free sibling because its
    /// requested name already belongs to a different record. Carry the verified
    /// file to that sibling with its identity before the other hold sees a save.
    pub(in crate::replica) fn stage_assigned_room_move(
        &self,
        tx: &mut Tx,
        effects: &[Effect],
        before: &mut super::super::disk::Before,
    ) -> Result<(), StoreError> {
        let [row] = tx.editor_writes_put.as_mut_slice() else {
            return Ok(());
        };
        let Some(history) = &row.room_file else {
            return Ok(());
        };
        let id = history.record;
        let Some(Effect::PutRecord(target)) = effects
            .iter()
            .find(|e| matches!(e,Effect::PutRecord(r) if r.id==id))
        else {
            return Ok(());
        };
        let key = DiskKey::Record(id);
        let Some(Some(shown)) = self.before.get(&key) else {
            return Ok(());
        };
        if target.path == row.path || shown.path != row.path {
            return Ok(());
        }
        let FileBase::Text(file) = self.store.editor_file_base(&row.path)? else {
            return Ok(());
        };
        let Text::Inline(doc) = &target.doc else {
            return Ok(());
        };
        if sha256(file.as_bytes()) != shown.rev {
            return Ok(());
        }
        tx.publish.push(crate::store::Publish::Move {
            id,
            from: row.path.clone(),
            to: target.path.clone(),
            expect: crate::store::Expect::Revision(shown.rev),
            content: None,
        });
        row.path = target.path.clone();
        if file != *doc && row.disk.as_ref() != Some(&file) {
            tx.holds_put
                .push(self.room_file_conflict(row, id, file, doc, None));
        }
        before.insert(
            key,
            Some(Shown {
                path: target.path.clone(),
                rev: shown.rev,
            }),
        );
        Ok(())
    }

    /// The editor can bind the destination after a peer rename but before the
    /// watcher delivers the same move. Its source and tombstone identify the
    /// deleted note even though neither path has a current record.
    pub(in crate::replica) fn ingest_deleted_room_move(
        &mut self,
        id: B16,
        from: &str,
        source: Option<B16>,
        o: &crate::store::Observation,
        file: &str,
    ) -> Result<bool, StoreError> {
        if o.from_replaced_file
            || o.provenance != crate::store::Provenance::Normal
            || source.is_some_and(|other| other != id)
            || o.base.is_none()
            || self.store.disk_revision(from)? != o.base
            || self.store.alias(&path_key(from))? != Some(id)
        {
            return Ok(false);
        }
        let Some(tomb) = self.store.tombstone(&id)? else {
            return Ok(false);
        };
        let crate::store::TombstoneLast::Doc(old) = tomb.last else {
            return Ok(false);
        };
        if tomb.path != o.path {
            return Ok(false);
        } else if file == old {
            self.ack(o.token)?;
            self.remember_room_file(id, &o.path, sha256(file.as_bytes()));
        } else {
            self.hold_unknown(Some(id), o, file, HoldReason::DeletedElsewhere)?;
        }
        Ok(true)
    }

    /// Move the note with its verified file. A choice travels in the same
    /// transaction. A room file also carries its agreement and exit deadline.
    pub(in crate::replica) fn move_room_file(
        &mut self,
        id: B16,
        mut row: EditorWrite,
        o: &crate::store::Observation,
        file: &str,
    ) -> Result<(), StoreError> {
        let from = row.path.clone();
        let old = path_key(&from);
        let mut tx = Tx::default();
        if let Some(mut hold) = self.store.hold(&id)? {
            hold.path = o.path.clone();
            hold.mine = TextOrBlob::Text(file.into());
            tx.holds_put.push(hold);
        }
        self.detach_room_file(&mut tx, &mut row, true);
        row.path = o.path.clone();
        let Some(record) = self.store.record(&id)? else {
            if tx.holds_put.is_empty()
                && self.awaiting_room_move(&from)
                && self.room_file_row(&o.path).is_none()
                && self.store.tombstone(&id)?.is_some_and(|t| t.path == o.path)
                && self.read_holder_at(&o.path)?.is_none()
            {
                // The confirmed deletion now has a verified file at its final name.
                // Publish it against the source agreement, preserving any later save.
                self.retire_room_source(&mut tx, &o.path);
                tx.editor_writes_put.push(row);
                tx.ack_observations.push(o.token);
                self.commit_editor(tx)?;
                let shown = self.editor_shown(&o.path);
                self.before.insert(DiskKey::Record(id), shown);
                return self.materialize();
            }
            return self.store.release_disk_observation(o.token);
        };
        if self.awaiting_room_move(&from) {
            tx.ack_observations.push(o.token);
            if record.path == from && self.store.editor_file_base(&o.path)? == FileBase::Absent {
                // The record is back at the source. Let the watcher's following
                // unlink of the paired destination reach the same note.
                tx.editor_writes_put.push(row);
                self.commit_editor(tx)?;
                self.start_room_exit(&path_key(&o.path));
                return Ok(());
            }
            // The watcher's pair proves whose draft arrived. The record may
            // already have moved onward while publication was waiting.
            if o.path != record.path {
                tx.publish.push(crate::store::Publish::Move {
                    id,
                    from: o.path.clone(),
                    to: record.path.clone(),
                    expect: crate::store::Expect::Revision(sha256(file.as_bytes())),
                    content: None,
                });
            }
            row.path.clone_from(&record.path);
            for hold in &mut tx.holds_put {
                hold.path.clone_from(&record.path);
            }
            tx.editor_writes_put.push(row.clone());
            let deadline = self.start_room_exit(&old).deadline;
            self.commit_editor(tx)?;
            self.start_room_exit(&path_key(&record.path)).deadline = deadline;
            if self.store.hold(&id)?.is_none() {
                if o.path == record.path {
                    // The paired event can precede a second save at this name.
                    self.resume_room_file(&record.path)?;
                } else {
                    self.reconcile_room_save(id, row, file, None)?;
                }
            }
            return Ok(());
        }
        tx.editor_writes_put.push(row);
        let version = |path| DocVersion {
            path,
            doc: Text::Inline(record.doc.clone()),
        };
        let op = Op::Document(Document {
            id,
            base: Some(version(from)),
            new: Some(version(o.path.clone())),
            if_revision: None,
        });
        let m = self.capture(vec![op], mdbn_wire::intent::Source::External);
        let mutation = m.id;
        let deadline = self.start_room_exit(&old).deadline;
        self.remember_room_file(id, &o.path, sha256(file.as_bytes()));
        self.queue_mutation_inner(m, vec![o.token], None, false, tx)?;
        let remaining = self.room_rows_for_record(id).next();
        if let Some(row) = remaining
            && !self.bound_room(&row.path, id)
        {
            self.editor_publications.exits.insert(
                path_key(&row.path),
                RoomExit {
                    pending: Some(mutation),
                    deadline,
                    revision: None,
                },
            );
        }
        Ok(())
    }

    pub(in crate::replica) fn reclaiming_room_file(&self, path: &str) -> bool {
        self.room_file_row(path).is_some()
            && matches!(
                self.editor_publications.deliveries.get(&path_key(path)),
                Some(Delivery::Grace(_))
            )
    }

    pub(in crate::replica) fn room_entry_delivered(
        &mut self,
        id: B16,
        mutation: Option<B16>,
        changed_buffer: bool,
    ) -> Result<(), StoreError> {
        if self.room_rows_for_record(id).next().is_none() {
            return Ok(());
        }
        let Some(record) = self.store.record(&id)? else {
            return Ok(());
        };
        let Some(session) = self
            .owner(&record.path)
            .filter(|s| self.room_member(id, *s))
        else {
            return Ok(());
        };
        let Some(mut row) = self.room_file_row(&record.path).cloned() else {
            return Ok(());
        };
        if changed_buffer
            && let Some(claim) = self
                .sessions
                .get_mut(&session)
                .and_then(|s| s.editors.as_mut()?.get_mut(&path_key(&record.path)))
        {
            claim.clean_buffer = None;
        }
        let mut tx = Tx::default();
        let mut waiting = Vec::new();
        for mut step in std::mem::take(&mut row.steps) {
            let handed = match mutation {
                Some(m) => m == step.mutation,
                None => self.store.receipt(&step.mutation)?.is_some(),
            };
            if handed && step.target.is_some() {
                step.changed[1] = false;
                if !step.changed[0] {
                    self.complete_key(&mut tx, step.mutation, &record.path, true);
                    continue;
                }
            }
            waiting.push(step);
        }
        row.steps = waiting;
        if self.editor_row(&record.path) != Some(&row) {
            tx.editor_writes_put.push(row.clone());
            self.commit_editor(tx)?;
        }
        let mut tx = Tx::default();
        // A checkpoint may follow its save. Re-read only at a room entry and
        // advance only the piece actually present. The watcher owns header edits.
        if row.disk.is_some()
            && let Ok(observations) = self.store.observe_editor_file(&record.path)
        {
            for observation in observations {
                if observation.from_replaced_file || observation.moved_from.is_some() {
                    self.store.release_disk_observation(observation.token)?;
                    continue;
                }
                if observation.provenance == crate::store::Provenance::Normal
                    && let Some(Observed::Text(file)) = &observation.now
                    && self.record_write_admission().check_source(file).is_ok()
                {
                    let body = row.pieces(file).1;
                    let changed = row.disk.as_ref().is_some_and(|d| row.pieces(d).1 != body);
                    let agrees =
                        row.observe_room_body(file, row.pieces(&record.doc).1, changed, false);
                    let prefix = row.published_prefix(Some(file));
                    for step in row.steps.drain(..prefix) {
                        self.complete_key(&mut tx, step.mutation, &record.path, true);
                    }
                    if agrees && row.disk.as_ref() == Some(file) {
                        tx.ack_observations.push(observation.token);
                        continue;
                    }
                }
                self.store.release_disk_observation(observation.token)?;
            }
        }
        if self.editor_row(&record.path) != Some(&row) {
            tx.editor_writes_put.push(row);
        }
        if !tx.editor_writes_put.is_empty()
            || !tx.ack_observations.is_empty()
            || !tx.editor_outcomes_put.is_empty()
        {
            self.commit_editor(tx)?;
        }
        // A newly bound destination still needs the move's original
        // source. Handoff can start publication when no change staged it.
        let shown = self.editor_shown(&record.path);
        self.before.entry(DiskKey::Record(id)).or_insert(shown);
        Ok(())
    }
}

#[cfg(feature = "test-fixtures")]
impl<S: Store> Replica<S> {
    /// Whether this session's accepted editor report still includes the file.
    pub fn testing_file_claim(&self, session: SessionId, path: &str) -> bool {
        self.owner(path) == Some(session)
    }

    /// Runtime-only reservations still retaining this canonical source name.
    pub fn testing_room_reservation(&self, path: &str) -> bool {
        let key = path_key(path);
        self.editor_publications.exits.contains_key(&key)
            || self
                .editor_publications
                .missing_room_sources
                .contains_key(&key)
    }

    /// Claims paired with an active membership on the confirmed record at that path.
    pub fn testing_claimed_rooms(&self) -> Vec<(String, B16)> {
        let mut claimed = Vec::new();
        for (session, state) in &self.sessions {
            for (key, claim) in state.editors.iter().flatten() {
                if let Some(id) = self.store.record_at(key).expect("test store")
                    && self.room_member(id, *session)
                {
                    claimed.push((claim.path.clone(), id));
                }
            }
        }
        claimed
    }

    /// The replica is waiting out the existing pair window at this source.
    pub fn testing_awaiting_room_move(&self, path: &str) -> bool {
        self.awaiting_room_move(path)
    }

    /// Absolute deadline for the current reservation, including grace after reopen.
    pub fn testing_room_expiry(&self, path: &str) -> Option<i64> {
        let key = path_key(path);
        self.editor_publications
            .exits
            .get(&key)
            .and_then(|e| e.deadline)
            .or_else(|| match self.editor_publications.deliveries.get(&key) {
                Some(Delivery::Grace(until)) => Some(*until),
                _ => None,
            })
    }

    /// Whether this room source has a scheduled exit or file-move expiry.
    pub fn testing_room_deadline(&self, path: &str) -> bool {
        self.reclaiming_room_file(path)
            || self.awaiting_room_move(path)
            || self
                .editor_publications
                .exits
                .get(&path_key(path))
                .is_some_and(|e| e.deadline.is_some())
    }
}

#[cfg(feature = "test-fixtures")]
std::thread_local! { static BEFORE_CARRIED_HANDOFF: std::cell::RefCell<Option<Box<dyn FnOnce(&str)>>> = const {std::cell::RefCell::new(None)}; }
#[cfg(feature = "test-fixtures")]
impl<S: Store> Replica<S> {
    /// Race a save with settlement of the next carried room file.
    pub fn testing_before_carried_handoff(&self, save: Box<dyn FnOnce(&str)>) {
        BEFORE_CARRIED_HANDOFF.replace(Some(save));
    }
}
