//! The file's body at the point where its room stops owning it.
use super::*;
use crate::store::{ObservationId, RoomFileHistory};
use mdbn_wire::{
    client::{Hold, HoldReason, IncidentKind},
    common::Value,
    snapshot::TextOrBlob,
};

impl<S: Store> Replica<S> {
    pub(in crate::replica) fn room_file_row(&self, path: &str) -> Option<&EditorWrite> {
        if self.editor_publications.room_paths.is_empty() {
            return None;
        }
        self.editor_row(path).filter(|row| row.room_file.is_some())
    }

    pub(in crate::replica) fn room_row_for_record(&self, id: B16) -> Option<&EditorWrite> {
        let key = self.editor_publications.room_paths.get(&id)?;
        self.editor_publications.paths.get(key)
    }

    /// Keep the ordinary editor claim and its pending deliveries.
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
        let observations = match self.store.observe_room_file(&row.path)? {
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
            // A file the confirmed text only typed on from holds no draft.
            let behind = matches!((theirs, row.disk.as_deref()),
                (Some(theirs), Some(agreed)) if typed_on(agreed, &file, theirs));
            if let Some(staged) = Self::staged_room_row(tx, row, id) {
                staged.disk = Some(file.clone());
            }
            if !behind {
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
                hold.mine = TextOrBlob::Text(file);
                tx.holds_put.retain(|h| h.id != id);
                tx.holds_put.push(hold);
            }
            self.store.credit_room_draft(o.token, id)?;
            tx.ack_observations.push(o.token);
        }
        self.release_room_file(tx, row, releases);
        Ok(())
    }

    pub(super) fn release_held_room_files(
        &mut self,
        tx: &mut Tx,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        if self.editor_publications.room_paths.is_empty() {
            return Ok(());
        }
        let rows: Vec<_> = tx
            .holds_put
            .iter()
            .filter_map(|hold| {
                let row = self.room_row_for_record(hold.id)?;
                Some((row.clone(), hold.theirs.clone()))
            })
            .collect();
        for (row, theirs) in rows {
            if Self::staged_room_row(tx, &row, row.room_file.as_ref().unwrap().record).is_some() {
                let confirmed = match &theirs {
                    Some(TextOrBlob::Text(text)) => Some(text.as_str()),
                    _ => None,
                };
                self.handoff_room_file(tx, &row, confirmed, releases)?;
            }
        }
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

    pub(in crate::replica) fn can_move_room_file(
        &self,
        row: &EditorWrite,
        destination: &str,
        id: B16,
    ) -> Result<bool, StoreError> {
        let to = path_key(destination);
        let same_owner =
            self.owner(destination)
                .is_none_or(|session| match self.owner(&row.path) {
                    Some(owner) => owner == session,
                    None => self.sessions[&session].former_room_paths.get(&row.path) == Some(&id),
                });
        Ok(row.disk.is_some()
            && same_owner
            && self
                .store
                .disk_record_at(&row.path)
                .is_none_or(|owner| owner == id)
            && self
                .editor_row(destination)
                .is_none_or(|other| other.path == row.path)
            && self
                .read_holder_at(destination)?
                .is_none_or(|owner| owner == id)
            && self.store.record_at(&to)?.is_none_or(|owner| owner == id)
            && self.store.file_at(&to)?.is_none()
            && self
                .store
                .mirrors_path(destination, &self.store.settings()?)?
            && self
                .store
                .holds()?
                .iter()
                .all(|h| h.id != id && path_key(&h.path) != to))
    }

    /// A path-only publication can move the editor's bytes without asking
    /// the editor to change its document. Keep the binding at the source
    /// until the conditional file operation actually succeeds.
    fn stage_peer_room_move(
        &mut self,
        tx: &mut Tx,
        row: &EditorWrite,
        record: &crate::store::RecordRow,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        let destination = &record.path;
        let key = path_key(destination);
        if self.can_move_room_file(row, destination, record.id)?
            && !tx
                .records_put
                .iter()
                .any(|r| r.id != record.id && r.path_key == path_key(&row.path))
            && !tx
                .holds_put
                .iter()
                .any(|h| h.id == record.id || path_key(&h.path) == key)
            && matches!(
                self.store.editor_file_base(destination),
                Ok(FileBase::Absent)
            )
            && let Some(old) = self.store.record(&record.id)?
            && row.pieces(&old.doc).0 == row.pieces(&record.doc).0
            && self.verify_move_source(tx, row, record.id)?
        {
            // The ordinary fence staged a removal. Existing header deliveries
            // still belong to the same file. The rename itself is a file move.
            tx.editor_writes_put.retain(|r| r.path != row.path);
            if row.pieces(&old.doc).1 != row.pieces(&record.doc).1 {
                let mut row = row.clone();
                let body = sha256(row.pieces(&record.doc).1.as_bytes());
                row.room_file.as_mut().unwrap().confirmed(body);
                tx.editor_writes_put.push(row);
            }
            return Ok(());
        }
        self.handoff_room_file(tx, row, Some(&record.doc), releases)
    }

    fn verify_move_source(
        &mut self,
        tx: &mut Tx,
        row: &EditorWrite,
        id: B16,
    ) -> Result<bool, StoreError> {
        let indexed = self.store.disk_revision(&row.path)?;
        if self
            .store
            .editor_file_base(&row.path)
            .is_ok_and(|read| matches!(read.verified(indexed), FileBase::Text(_)))
        {
            return Ok(true);
        }
        // Bound autosaves can be set aside without advancing the disk index.
        // Verify one against its indexed predecessor before moving those bytes.
        let Ok(observations) = self.store.observe_room_file(&row.path)? else {
            return Ok(false);
        };
        let mut verified = false;
        for o in observations {
            if o.path == row.path
                && o.moved_from.is_none()
                && !o.from_replaced_file
                && o.provenance == crate::store::Provenance::Normal
                && o.base == indexed
                && matches!(o.now, Some(Observed::Text(_)))
            {
                self.store.credit_room_draft(o.token, id)?;
                tx.ack_observations.push(o.token);
                verified = true;
            } else {
                self.store.defer_disk_observations(&[o.token])?;
            }
        }
        Ok(verified)
    }

    pub(in crate::replica) fn moved_room_row(&self, row: &EditorWrite, path: &str) -> Tx {
        let from = path_key(&row.path);
        let to = path_key(path);
        let mut moved = row.clone();
        moved.path = path.into();
        let mut tx = Tx {
            editor_writes_del: vec![(from.clone(), false)],
            editor_writes_put: vec![moved],
            ..Tx::default()
        };
        if from == to {
            tx.editor_writes_del.clear();
            return tx;
        }
        for step in &row.steps {
            if let Some(EditorOutcome::Pending { deadline, paths }) =
                self.editor_publications.outcomes.get(&step.mutation)
            {
                let mut paths = paths.clone();
                for key in &mut paths {
                    if *key == from {
                        key.clone_from(&to);
                    }
                }
                paths.sort();
                paths.dedup();
                tx.editor_outcomes_put.push((
                    step.mutation,
                    EditorOutcome::Pending {
                        deadline: *deadline,
                        paths,
                    },
                ));
            }
        }
        tx
    }

    /// Mirror a committed change of row key in the session and callback state.
    pub(super) fn remember_room_move(&mut self, from: &str, path: &str) {
        let to = path_key(path);
        let owner = self.owner(from);
        let destination_owner = self.owner(path);
        if let Some(session) = owner
            && let Some(state) = self.sessions.get_mut(&session)
            && let Some(editors) = state.editors.as_mut()
            && let Some(mut claim) = editors.remove(from)
            && !editors.contains_key(&to)
        {
            let id = self.editor_publications.paths[from]
                .room_file
                .as_ref()
                .unwrap()
                .record;
            state.former_room_paths.insert(claim.path.clone(), id);
            claim.path = path.into();
            editors.insert(to.clone(), claim);
        } else if let Some(session) = destination_owner {
            let former = &self.editor_publications.paths[from].path;
            self.sessions
                .get_mut(&session)
                .unwrap()
                .former_room_paths
                .remove(former);
        }
        if let Some(deadline) = self.editor_publications.exits.remove(from) {
            self.editor_publications.exits.insert(to.clone(), deadline);
        }
        if let Some(delivery) = self.editor_publications.deliveries.remove(from) {
            if matches!(delivery, Delivery::Grace(_))
                && self.bound_room(
                    path,
                    self.editor_publications.paths[from]
                        .room_file
                        .as_ref()
                        .unwrap()
                        .record,
                )
            {
                return;
            }
            if let Delivery::Asked { id, .. } = delivery {
                for (_, push) in &mut self.pushes {
                    if let Push::FenceApply { id: queued, apply } = push
                        && *queued == id
                    {
                        apply.path = path.into();
                    }
                }
            }
            self.editor_publications.deliveries.insert(to, delivery);
        }
    }

    pub(in crate::replica) fn stage_room_history(
        &mut self,
        tx: &mut Tx,
        releases: &mut Vec<(SessionId, B16)>,
    ) -> Result<(), StoreError> {
        if self.editor_publications.room_paths.is_empty() {
            return Ok(());
        }
        for i in 0..tx.records_del.len() {
            let row = self.room_row_for_record(tx.records_del[i]).cloned();
            if let Some(row) = row {
                self.handoff_room_file(tx, &row, None, releases)?;
            }
        }
        for i in 0..tx.records_put.len() {
            let record = &tx.records_put[i];
            let id = record.id;
            let Some(previous) = self.room_row_for_record(id) else {
                continue;
            };
            if previous.path != record.path {
                let row = previous.clone();
                let record = record.clone();
                self.stage_peer_room_move(tx, &row, &record, releases)?;
                continue;
            }
            if let Some(old) = self.store.record(&id)? {
                let old_body = previous.pieces(&old.doc).1;
                let new_body = previous.pieces(&record.doc).1;
                if old_body == new_body {
                    continue;
                }
                let body = sha256(new_body.as_bytes());
                let Some(row) = Self::staged_room_row(tx, previous, id) else {
                    continue;
                };
                if let Some(history) = &mut row.room_file {
                    history.confirmed(body);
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
                let record = record.clone();
                if path_key(path) != key && index.contains_path_key(&key) {
                    self.handoff_room_file(tx, &previous, Some(&record.doc), releases)?;
                } else {
                    self.stage_peer_room_move(tx, &previous, &record, releases)?;
                }
                continue;
            }
            let body = sha256(previous.pieces(&record.doc).1.as_bytes());
            if unchanged {
                continue;
            }
            if let Some(row) = Self::staged_room_row(tx, &previous, id) {
                row.room_file.as_mut().expect("room row").confirmed(body);
            }
        }
        Ok(())
    }

    pub(super) fn clean_room_file(&self, path: &str, live: Hash) -> bool {
        self.editor_claim(path)
            .is_some_and(|(_, claim)| claim.clean_buffer == Some(live))
    }

    /// Settle a known body immediately. An outside edit gets one decision
    /// after the holder has had time to send its last checkpoint.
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
        let path = row.path.clone();
        let history = row.room_file.as_ref().expect("room save");
        let agreed = row.disk.as_deref();
        let ancestor = agreed.map(|doc| row.pieces(doc).1);
        let file_body = row.pieces(file).1;
        let record_body = row.pieces(&record.doc).1;
        let known = file_body == record_body
            || Some(file_body) == ancestor
            || history.bodies.contains(&sha256(file_body.as_bytes()))
            || ancestor.is_some_and(|agreed| typed_on(agreed, file_body, record_body));
        let deadline = self.start_room_exit(&path_key(&path));
        if !known && self.now() < deadline {
            if let Some(t) = token {
                self.store.release_disk_observation(t)?;
            }
            return Ok(true);
        }
        // Ordinary external ingest owns the three-way merge against the file
        // agreement, including its conflict sides and any refused-file fence.
        let (base, chosen) = if known && let Some(target) = row.with_body(file, record_body) {
            (
                agreed.and_then(|doc| row.with_body(doc, record_body)),
                target,
            )
        } else {
            (agreed.map(str::to_owned), file.to_owned())
        };
        let mut tx = Tx::default();
        row.room_file = None;
        row.acknowledged = None;
        row.disk = Some(file.to_owned());
        for step in row.steps.drain(..row.published_prefix(Some(file))) {
            self.complete_key(&mut tx, step.mutation, &path, true);
        }
        let to_editor = chosen == record.doc && chosen != file && self.owner(&path).is_some();
        if row.steps.is_empty() && !to_editor {
            Self::end_editor_file(&mut tx, path_key(&path), false);
        } else {
            tx.editor_writes_put.push(row);
        }
        if chosen == record.doc {
            tx.ack_observations.extend(token);
            if to_editor {
                self.commit_editor(tx)?;
                self.deliver(&path)?;
                return Ok(true);
            }
            if chosen != file {
                tx.publish.push(crate::store::Publish::Write {
                    id: Some(id),
                    path,
                    expect: crate::store::Expect::Revision(sha256(file.as_bytes())),
                    content: crate::store::Content::Text(chosen),
                });
            }
            self.commit_editor(tx)?;
        } else {
            // An ordinary external Document keeps its base through log catch-up
            // and refusal. No room state survives the submission.
            let version = |doc| DocVersion {
                path: path.clone(),
                doc: Text::Inline(doc),
            };
            let op = Op::Document(Document {
                id,
                base: base.map(version),
                new: Some(version(chosen)),
                if_revision: None,
            });
            let m = self.capture(vec![op], mdbn_wire::intent::Source::External);
            self.commit_editor(tx)?;
            self.before.insert(
                DiskKey::Record(id),
                Some(Shown {
                    path,
                    rev: sha256(file.as_bytes()),
                }),
            );
            self.queue_mutation_inner(m, token.into_iter().collect(), None, false, Tx::default())?;
        }
        Ok(true)
    }

    pub(in crate::replica) fn room_claim_conflict(
        &self,
        path: &str,
        id: B16,
    ) -> Result<Option<&'static str>, StoreError> {
        if self.store.hold(&id)?.is_some() {
            return Ok(Some("answer the open choice before joining the room"));
        }
        if self
            .room_file_row(path)
            .is_some_and(|r| r.room_file.as_ref().unwrap().record != id)
        {
            return Ok(Some(
                "the file still holds an unresolved draft of another note",
            ));
        }
        if self
            .room_row_for_record(id)
            .is_some_and(|row| row.path != path)
        {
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
        if let Some(row) = self.room_row_for_record(id)
            && claims.contains_key(&path_key(&row.path))
        {
            self.resume_room_file(&row.path.clone())?;
        }
        Ok(())
    }

    pub(in crate::replica) fn prepare_room_binding(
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
                history.confirmed(sha256(body.as_bytes()));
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
        self.commit_editor(tx)?;
        self.activate_room_file(path, id)
    }

    pub(in crate::replica) fn activate_room_file(
        &mut self,
        path: &str,
        id: B16,
    ) -> Result<(), StoreError> {
        self.abandon_delivery(&path_key(path));
        self.editor_publications.exits.remove(&path_key(path));
        self.room_entry_delivered(id, None, false)?;
        self.observe_claimed_file(path)
    }

    pub(in crate::replica) fn observe_claimed_file(
        &mut self,
        path: &str,
    ) -> Result<(), StoreError> {
        let read = self.store.observe_editor_file(path)?;
        self.try_ingest(read)
    }

    pub(in crate::replica) fn resume_room_file(&mut self, path: &str) -> Result<(), StoreError> {
        let key = path_key(path);
        let deadline = self.start_room_exit(&key);
        match self.store.observe_room_file(path)? {
            Ok(observations) => self.try_ingest(observations)?,
            Err(error) => self.incident(IncidentKind::Integrity, Some(Value::Text(error))),
        }
        if self.now() >= deadline
            && let Some(mut row) = self.room_file_row(path).cloned()
        {
            // No usable file at the only deadline. Ordinary ingest retains the
            // agreement as its editor base for the next file observation.
            row.room_file = None;
            self.commit_editor(Tx {
                editor_writes_put: vec![row],
                ..Tx::default()
            })?;
        }
        Ok(())
    }

    fn start_room_exit(&mut self, key: &str) -> i64 {
        if let Some(deadline) = self.editor_publications.exits.get(key) {
            return *deadline;
        }
        let deadline = match self.editor_publications.deliveries.get(key) {
            Some(Delivery::Grace(t)) => *t,
            _ => self.now().saturating_add(ROOM_FILE_RECLAIM_MS as i64),
        };
        self.abandon_delivery(key);
        self.editor_publications.exits.insert(key.into(), deadline);
        deadline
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
        if self.room_row_for_record(id).is_none() {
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
        let shown = self.editor_shown(&record.path);
        self.before.entry(DiskKey::Record(id)).or_insert(shown);
        Ok(())
    }
}
