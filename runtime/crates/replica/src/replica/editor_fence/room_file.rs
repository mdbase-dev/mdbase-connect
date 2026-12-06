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

    fn remember_room_file(&mut self, id: B16, path: &str, rev: Hash) {
        self.before.insert(
            DiskKey::Record(id),
            Some(Shown {
                path: path.into(),
                rev,
            }),
        );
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

    /// A missing indexed source can still be paired by the watcher. A saved
    /// draft follows the named observation. Anything left at the name after
    /// this handoff belongs to ordinary ingestion.
    pub(in crate::replica) fn release_room_file(
        &self,
        tx: &mut Tx,
        row: &EditorWrite,
        releases: &mut Vec<(SessionId, B16)>,
    ) {
        let id = row.room_file.as_ref().expect("room source").record;
        if let Some(staged) = Self::staged_room_row(tx, row, id) {
            staged.room_file = None;
        }
        if let Some(session) = self.owner(&row.path) {
            releases.push((session, id));
        }
    }

    /// On a peer rename or deletion the old name still identifies whose draft
    /// was observed. Offer that file before ordinary ingestion sees the new owner.
    fn handoff_room_file(
        &mut self,
        tx: &mut Tx,
        row: &EditorWrite,
        theirs: Option<&str>,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        let id = row.room_file.as_ref().expect("room source").record;
        let observations = match self.store.observe_room_files(Some(&row.path))? {
            Ok(observations) => observations,
            Err(error) => {
                self.incident(IncidentKind::Integrity, Some(Value::Text(error)));
                Vec::new()
            }
        };
        for o in observations {
            if o.path != row.path
                || o.moved_from.is_some()
                || o.from_replaced_file
                || o.provenance != crate::store::Provenance::Normal
            {
                self.store.defer_disk_observations(&[o.token])?;
                continue;
            }
            let Some(Observed::Text(file)) = o.now else {
                self.store.release_disk_observation(o.token)?;
                continue;
            };
            if Some(file.as_str()) == row.disk.as_deref() || Some(file.as_str()) == theirs {
                self.store.release_disk_observation(o.token)?;
                continue;
            }
            let mut hold = tx
                .holds_put
                .iter()
                .rev()
                .find(|h| h.id == id)
                .cloned()
                .or(self.store.hold(&id)?)
                .unwrap_or_else(|| Hold {
                    id,
                    path: row.path.clone(),
                    reason: if theirs.is_some() {
                        HoldReason::Conflict
                    } else {
                        HoldReason::DeletedElsewhere
                    },
                    since: self.now(),
                    base: row.disk.clone().map(TextOrBlob::Text),
                    mine: TextOrBlob::Text(String::new()),
                    theirs: theirs.map(|s| TextOrBlob::Text(s.to_owned())),
                    saves: 1,
                });
            if let Some(staged) = Self::staged_room_row(tx, row, id) {
                staged.disk = Some(file.clone());
            }
            hold.mine = TextOrBlob::Text(file);
            tx.holds_put.retain(|h| h.id != id);
            tx.holds_put.push(hold);
            self.store.credit_room_draft(o.token, id)?;
            tx.ack_observations.push(o.token);
        }
        self.release_room_file(tx, row, releases);
        Ok(())
    }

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

    pub(in crate::replica) fn stage_room_history(
        &mut self,
        tx: &mut Tx,
        mutation: &mdbn_wire::attachment_runtime_v1::Mutation,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        if self.editor_publications.room_paths.is_empty() {
            return Ok(());
        }
        for i in 0..tx.records_del.len() {
            let row = self.room_rows_for_record(tx.records_del[i]).next().cloned();
            if let Some(row) = row {
                self.handoff_room_file(tx, &row, None, releases)?;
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
            if old.path != record.path {
                let row = self.room_rows_for_record(id).next().cloned();
                if let Some(row) = row {
                    let theirs = record.doc.clone();
                    self.handoff_room_file(tx, &row, Some(&theirs), releases)?;
                }
                continue;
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
                self.release_room_file(tx, row, releases);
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
            let Some((path, revision)) = record else {
                self.handoff_room_file(tx, &previous.clone(), None, releases)?;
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
            if previous.path != *path {
                let theirs = record.doc.clone();
                self.handoff_room_file(tx, &previous, Some(&theirs), releases)?;
                continue;
            }
            let body = sha256(previous.pieces(&record.doc).1.as_bytes());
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
        previous: &EditorWrite,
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
        if previous.room_file.as_ref().unwrap().record == hold.id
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

    fn room_claim_conflict(&self, path: &str, id: B16) -> Result<Option<&'static str>, StoreError> {
        if self
            .room_file_row(path)
            .is_some_and(|r| r.room_file.as_ref().unwrap().record != id)
        {
            return Ok(Some(
                "the file still holds an unresolved draft of another note",
            ));
        }
        if self.room_rows_for_record(id).any(|row| row.path != path) {
            return Ok(Some("the note is bound at another path"));
        }
        if matches!(self.store.editor_file_base(path)?, FileBase::Absent) {
            return Ok(Some("the file is missing"));
        }
        let key = path_key(path);
        Ok(match self.store.record_at(&key)? {
            owner if owner != Some(id) => {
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
        let mut result = Ok(());
        for path in paths {
            result = result.and(self.resume_room_file(&path));
        }
        result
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
        let file = match read(&mut self.store) {
            Ok(observations) => {
                self.try_ingest(observations)?;
                if !verify || !self.unverified_editor_file(path) {
                    return Ok(());
                }
                self.store.editor_file_base(path)
            }
            Err(error) => Err(error),
        };
        match file {
            Ok(FileBase::Absent) if verify && self.unverified_editor_file(path) => {
                self.accept_editor_file_base(path, FileBase::Absent)?;
            }
            Err(error) if expired => {
                self.incident(
                    IncidentKind::Integrity,
                    Some(Value::Text(error.to_string())),
                );
                if let Some(room) = self
                    .room_file_row(path)
                    .and_then(|row| row.room_file.as_ref())
                    && self.store.record_at(&path_key(path))? == Some(room.record)
                {
                    let deadline = self.now().saturating_add(ROOM_FILE_RECLAIM_MS as i64);
                    self.start_room_exit(&path_key(path)).deadline = Some(deadline);
                }
            }
            Err(error) => return Err(error),
            _ => {}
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

    pub(in crate::replica) fn reclaiming_room_file(&self, path: &str) -> bool {
        self.room_file_row(path).is_some() && self.editor_file_in_grace(path)
    }

    pub(in crate::replica) fn editor_file_in_grace(&self, path: &str) -> bool {
        matches!(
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

    /// Whether this room source has a scheduled exit or file-move expiry.
    pub fn testing_room_deadline(&self, path: &str) -> bool {
        self.reclaiming_room_file(path)
            || self
                .editor_publications
                .exits
                .get(&path_key(path))
                .is_some_and(|e| e.deadline.is_some())
    }
}
