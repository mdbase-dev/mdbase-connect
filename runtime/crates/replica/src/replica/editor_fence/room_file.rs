//! The file's body at the point where its room stops owning it.
use super::*;
use crate::store::{ObservationId, RoomFileHistory};
use mdbn_core::merge::merge_room_body;
use mdbn_wire::{
    client::{Hold, HoldReason},
    snapshot::TextOrBlob,
};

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
        self.editor_row(path).filter(|row| row.room_file.is_some())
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
        &self,
        tx: &mut Tx,
        index: &super::super::snapshot::DigestIndex,
    ) -> Result<(), StoreError> {
        for previous in self
            .editor_publications
            .paths
            .values()
            .filter(|r| r.room_file.is_some())
        {
            let Some(id) = self.store.record_at(&path_key(&previous.path))? else {
                continue;
            };
            let Some((path, revision)) = index.record_path(&id) else {
                if let Some(next) = index.replacement_at(&previous.path) {
                    self.retire_replaced_room_file(tx, &previous.path, next)?;
                }
                continue;
            };
            if *path != previous.path {
                continue;
            }
            let old = self.store.record(&id)?;
            let staged;
            let record = if self.store.stages() {
                staged = self.store.staged_record(&id)?;
                staged.as_ref()
            } else {
                tx.records_put.iter().find(|r| r.id == id)
            }
            .ok_or_else(|| StoreError::Corrupt("missing staged room record".into()))?;
            if old.is_some_and(|r| r.modified_seq == record.modified_seq && r.revision == *revision)
            {
                continue;
            }
            let mut row = previous.clone();
            let body = sha256(row.pieces(&record.doc).1.as_bytes());
            row.room_file
                .as_mut()
                .expect("room row")
                .confirmed(body, true);
            tx.editor_writes_put.push(row);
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
                    if !p.submitted && p.mutation.source == mdbn_wire::intent::Source::Api {
                        return true;
                    }
                    match (&d.base, &d.new) {
                        // The agreement already follows an observed rename. Until the
                        // rename settles its destination is still only a requested path.
                        (Some(before), Some(after)) if before.path != after.path => true,
                        (Some(before), Some(after)) => match (&before.doc, &after.doc) {
                            (Text::Inline(a), Text::Inline(b)) => {
                                row.pieces(a).1 != row.pieces(b).1
                            }
                            _ => before.doc != after.doc,
                        },
                        _ => true,
                    }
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
            || self
                .editor_row(&o.path)
                .is_none_or(|r| r.room_file.is_none())
            || self.record_write_admission().check_source(file).is_err()
        {
            return Ok(());
        }
        if let Some(previous) = self.editor_row(&o.path)
            && let Some(record) = self.store.record(&hold.id)?
        {
            let mut row = previous.clone();
            let changed = !matches!(&hold.mine, TextOrBlob::Text(old) if old == file);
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
            tx.holds_put.push(Hold {
                id,
                path: path.clone(),
                reason: HoldReason::Conflict,
                since: self.now(),
                base: row.disk.clone().map(TextOrBlob::Text),
                mine: TextOrBlob::Text(file.into()),
                theirs: Some(TextOrBlob::Text(record.doc)),
                saves: 1,
            });
            for m in self.waiting_on_path(&path) {
                self.complete_key(&mut tx, m, &path, false);
            }
            if head.conflicts.is_empty() {
                Self::end_editor_file(&mut tx, key, false);
            } else {
                tx.mark_header_hold(id);
                tx.editor_writes_put.push(row);
            }
            tx.ack_observations.extend(token);
            self.commit_editor(tx)?;
            self.status_dirty = true;
            self.push_holds();
            return Ok(true);
        };
        self.before.insert(
            DiskKey::Record(id),
            Some(Shown {
                path: path.clone(),
                rev: hash,
            }),
        );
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
        if file == chosen && row.steps.is_empty() {
            Self::end_editor_file(&mut tx, key, false);
        } else {
            if self.owner(&path).is_none() {
                self.editor_publications
                    .deliveries
                    .insert(key, Delivery::Released(record.doc.clone()));
            }
            tx.editor_writes_put.push(row);
        }
        tx.ack_observations.extend(token);
        self.commit_editor(tx)?;
        Ok(true)
    }

    pub(in crate::replica) fn bound_room(&self, path: &str, record: B16) -> bool {
        self.room_binding(self.owner(path), Some(record)).is_some()
    }

    pub(super) fn room_binding(
        &self,
        owner: Option<SessionId>,
        occupant: Option<B16>,
    ) -> Option<B16> {
        let session = owner?;
        occupant.filter(|id| self.room_member(*id, session))
    }

    pub(in crate::replica) fn bind_current_room_file(
        &mut self,
        path: &str,
    ) -> Result<(), StoreError> {
        if let Some(owner) = self.owner(path)
            && self.session_in_room(owner)
            && self.editor_row(path).is_none_or(|r| r.room_file.is_none())
            && let Some(id) = self.store.record_at(&path_key(path))?
            && self.room_member(id, owner)
        {
            self.bind_room_file(path, id)?;
        }
        Ok(())
    }

    pub(in crate::replica) fn editor_room_changed(
        &mut self,
        id: B16,
        session: SessionId,
    ) -> Result<(), StoreError> {
        let Some(paths) = self
            .sessions
            .get(&session)
            .and_then(|state| state.editors.as_ref())
            .filter(|paths| !paths.is_empty())
        else {
            return Ok(());
        };
        let Some((path, _)) = self.read_view_doc(&DiskKey::Record(id))? else {
            return Ok(());
        };
        if let Some(claim) = paths.get(&path_key(&path))
            && claim.path != path
        {
            return Err(StoreError::Io(
                "editor path spelling differs from the room record".into(),
            ));
        }
        if !paths.contains_key(&path_key(&path)) {
            return Ok(());
        }
        if self.room_member(id, session) {
            self.bind_room_file(&path, id)
        } else if self
            .editor_row(&path)
            .is_some_and(|r| r.room_file.is_some())
        {
            self.resume_room_file(&path)
        } else {
            Ok(())
        }
    }

    pub(super) fn prepare_room_binding(
        &self,
        path: &str,
        id: B16,
    ) -> Result<Option<EditorWrite>, StoreError> {
        let mut row = match self.editor_row(path) {
            Some(row) => row.clone(),
            None => {
                let Some(row) = self.known_disk(path)?.obligation(path, None) else {
                    return Ok(None);
                };
                row
            }
        };
        let key = path_key(path);
        if row.room_file.is_none() {
            let Some(record) = self.store.record(&id)? else {
                return Ok(None);
            };
            let body = row.pieces(&record.doc).1;
            let mut history = RoomFileHistory::default();
            if row.disk.as_ref().map(|disk| row.pieces(disk).1) != Some(body) {
                // As with a snapshot gap, the intervening entries are unknown.
                history.confirmed(sha256(body.as_bytes()), true);
            }
            row.room_file = Some(history);
        } else if !self.editor_publications.exits.contains_key(&key)
            && !matches!(
                self.editor_publications.deliveries.get(&key),
                Some(Delivery::Grace(_))
            )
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
        let read = self.store.observe_editor_file(path)?;
        if let Err(e) = self.commit_editor(Tx {
            editor_writes_put: vec![row],
            ..Tx::default()
        }) {
            for o in read {
                self.store.release_disk_observation(o.token)?;
            }
            return Err(e);
        }
        if let Err(e) = self.activate_room_file(path, id, read) {
            self.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(format!(
                    "room file ingest: {e}"
                ))),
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
        let observations = self.store.observe_editor_file(path)?;
        self.ingest_room_exit(path, observations)
    }

    pub(in crate::replica) fn ingest_room_exit(
        &mut self,
        path: &str,
        observations: Vec<crate::store::Observation>,
    ) -> Result<(), StoreError> {
        let key = path_key(path);
        self.start_room_exit(&key);
        self.try_ingest(observations)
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
        let new = path_key(&o.path);
        let mut tx = Tx::default();
        if let Some(mut hold) = self.store.hold(&id)? {
            hold.path = o.path.clone();
            hold.mine = TextOrBlob::Text(file.into());
            tx.holds_put.push(hold);
        }
        for m in self.waiting_on_path(&from) {
            self.complete_key(&mut tx, m, &from, false);
        }
        Self::end_editor_file(&mut tx, old.clone(), true);
        row.path = o.path.clone();
        row.steps.clear();
        row.acknowledged = None;
        tx.editor_writes_put.push(row);
        let Some(record) = self.store.record(&id)? else {
            return self.store.release_disk_observation(o.token);
        };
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
        self.before.insert(
            DiskKey::Record(id),
            Some(Shown {
                path: o.path.clone(),
                rev: sha256(file.as_bytes()),
            }),
        );
        self.queue_mutation_inner(m, vec![o.token], None, false, tx)?;
        if !self.bound_room(&o.path, id) {
            self.editor_publications.exits.insert(
                new,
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
        self.editor_row(path).is_some_and(|r| r.room_file.is_some())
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
        if !self
            .editor_publications
            .paths
            .values()
            .any(|r| r.room_file.is_some())
        {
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
        if changed_buffer
            && let Some(claim) = self
                .sessions
                .get_mut(&session)
                .and_then(|s| s.editors.as_mut()?.get_mut(&path_key(&record.path)))
        {
            claim.clean_buffer = None;
        }
        let Some(mut row) = self.room_file_row(&record.path).cloned() else {
            return Ok(());
        };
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
