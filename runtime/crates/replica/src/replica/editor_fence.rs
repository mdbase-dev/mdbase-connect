//! Editor-owned paths and durable publications awaiting a real read of the file.

use super::disk::{DiskKey, PUBLISH_WAIT_MS, Shown};
use super::{Replica, submit::store_err};
use crate::api::{ApiResult, CallbackId, ErrorCode, FenceApply, FenceResult, Push, SessionId};
use crate::store::{
    EditorDelete, EditorTarget, EditorWrite, Observation, Observed, Store, StoreError, Tx,
};
use mdbn_core::merge::{Merged, Version, merge_records};
use mdbn_wire::client::PublishState;
use mdbn_wire::common::{B16, Text};
use mdbn_wire::entry::Effect;
use mdbn_wire::hash::sha256;
use mdbn_wire::intent::{DocVersion, Document, Op};
use std::collections::BTreeMap;

const RECLAIM_MS: i64 = 5_000;

#[derive(Default)]
pub(crate) struct EditorPublications {
    pub(super) writes: BTreeMap<B16, EditorWrite>,
    deliveries: BTreeMap<B16, Delivery>,
    next: u64,
}

enum Delivery {
    Asked {
        session: SessionId,
        callback: CallbackId,
        deadline: i64,
        mutation: B16,
        base: String,
    },
    Applied(B16),
    WaitingForFile(B16),
    Grace(i64),
    Ordinary,
}

impl<S: Store> Replica<S> {
    fn editor_for(&self, path: &str) -> Option<(SessionId, String)> {
        let key = mdbn_core::paths::path_key(path);
        self.sessions
            .iter()
            .find_map(|(id, s)| Some((*id, s.editors.as_ref()?.get(&key)?.clone())))
    }

    pub(super) fn restore_editor_writes(&mut self) -> Result<(), StoreError> {
        if !self.store.has_files() || self.local_only() {
            return Ok(());
        }
        let until = self.now().saturating_add(RECLAIM_MS);
        let mut removed = Vec::new();
        for row in self.store.editor_writes()? {
            for step in &row.steps {
                self.publish_waits.wait_for_key(
                    DiskKey::Record(row.id),
                    step.mutation,
                    step.deadline,
                );
            }
            if let Some(delete) = row.deletion {
                self.publish_waits.wait_for_key(
                    DiskKey::Record(row.id),
                    delete.mutation,
                    delete.deadline,
                );
                if self.store.editor_file_absent(&row.path)?
                    || (delete.expected.is_some() && self.store.disk_revision(&row.path)?.is_none())
                {
                    removed.push(row.id);
                } else {
                    self.before.insert(
                        DiskKey::Record(row.id),
                        delete.expected.map(|rev| Shown {
                            path: row.path.clone(),
                            rev,
                        }),
                    );
                }
            } else if !row.steps.is_empty() {
                self.editor_publications
                    .deliveries
                    .insert(row.id, Delivery::Grace(until));
            }
            self.editor_publications.writes.insert(row.id, row);
        }
        for id in removed {
            self.verify_editor_deletion(id, PublishState::Published)?;
        }
        self.prune_editor_receipts()
    }

    /// The callback belongs to the holder that received it. Dropping a claim
    /// starts one grace period; repeated reports for other paths cannot extend it.
    pub(super) fn editor_claims_changed(&mut self) -> Result<(), StoreError> {
        self.editor_publications.deliveries.retain(
            |_, d| !matches!(d,Delivery::Asked{session,..} if !self.sessions.contains_key(session)),
        );
        let rows: Vec<_> = self
            .editor_publications
            .writes
            .values()
            .filter(|r| r.deletion.is_none() && !r.steps.is_empty())
            .map(|r| (r.id, r.path.clone()))
            .collect();
        let until = self.now().saturating_add(RECLAIM_MS);
        for (id, path) in rows {
            if self.editor_for(&path).is_some() {
                if matches!(
                    self.editor_publications.deliveries.get(&id),
                    Some(Delivery::Grace(_) | Delivery::Ordinary)
                ) {
                    self.editor_publications.deliveries.remove(&id);
                    self.editor_materializing(id, Some(&path))?;
                }
            } else if !matches!(
                self.editor_publications.deliveries.get(&id),
                Some(Delivery::Grace(_) | Delivery::Ordinary)
            ) {
                self.editor_publications
                    .deliveries
                    .insert(id, Delivery::Grace(until));
            }
        }
        Ok(())
    }

    pub(super) fn next_editor_wakeup(&self) -> Option<i64> {
        let grace = self
            .editor_publications
            .deliveries
            .values()
            .filter_map(|d| match d {
                Delivery::Grace(due) | Delivery::Asked { deadline: due, .. } => Some(*due),
                _ => None,
            });
        let deadlines = self.editor_publications.writes.values().flat_map(|r| {
            r.steps
                .iter()
                .map(|s| s.deadline)
                .chain(r.deletion.map(|d| d.deadline))
        });
        grace.chain(deadlines).min()
    }

    pub(super) fn editor_unpublished(&self, mutation: &B16) -> bool {
        self.editor_publications
            .writes
            .values()
            .any(|r| r.expired.iter().any(|(m, _)| m == mutation))
    }

    pub(super) fn stage_snapshot_editor_writes(&mut self, tx: &mut Tx) -> Result<(), StoreError> {
        let paths: std::collections::BTreeSet<_> = self
            .sessions
            .values()
            .filter_map(|s| s.editors.as_ref())
            .flat_map(|p| p.keys().cloned())
            .chain(
                self.editor_publications
                    .writes
                    .values()
                    .filter(|r| r.deletion.is_none() && !r.steps.is_empty())
                    .map(|r| mdbn_core::paths::path_key(&r.path)),
            )
            .collect();
        let mut effects = Vec::new();
        for path in paths {
            let row = if self.store.stages() {
                self.store.staged_record_at(&path)?
            } else {
                tx.records_put.iter().find(|r| r.path_key == path).cloned()
            };
            if let Some(row) = row {
                effects.push(Effect::PutRecord(mdbn_wire::entry::PutRecord {
                    id: row.id,
                    path: row.path,
                    doc: Text::Inline(row.doc),
                }));
            } else if let Some(id) = self.store.record_at(&path)?
                && let Some((old_path, _)) = self.local_view_doc(&DiskKey::Record(id))
            {
                effects.push(Effect::RemoveRecord(mdbn_wire::entry::RemoveRecord {
                    id,
                    path: old_path,
                }));
            }
        }
        if !effects.is_empty() {
            // One local publication for the atomic snapshot swap. No client
            // submitted a mutation for the swap or owns a receipt for its ID.
            let publication = self.mint_v7();
            self.stage_editor_writes(tx, &effects, publication)?;
        }
        Ok(())
    }

    /// Stage the obligation in the capture/apply transaction, before the new view can survive a crash.
    pub(super) fn stage_editor_writes(
        &self,
        tx: &mut Tx,
        effects: &[Effect],
        mutation: B16,
    ) -> Result<(), StoreError> {
        if !self
            .sessions
            .values()
            .any(|s| s.editors.as_ref().is_some_and(|p| !p.is_empty()))
            && self.editor_publications.writes.is_empty()
        {
            return Ok(());
        }
        let observed = !tx.ack_observations.is_empty();
        for effect in effects.iter().rev() {
            if let Effect::RemoveRecord(r) = effect {
                let prior = self.editor_publications.writes.get(&r.id);
                if !tx.editor_writes_put.iter().any(|w| w.id == r.id)
                    && (self.editor_for(&r.path).is_some()
                        || prior.is_some_and(|w| w.path == r.path && !w.steps.is_empty()))
                    && prior.is_none_or(|w| w.deletion.is_none())
                {
                    let mut row = prior.cloned().unwrap_or_else(|| EditorWrite {
                        id: r.id,
                        path: r.path.clone(),
                        base: String::new(),
                        steps: Vec::new(),
                        deletion: None,
                        expired: Vec::new(),
                    });
                    row.path.clone_from(&r.path);
                    row.deletion = Some(EditorDelete {
                        mutation,
                        deadline: self.now().saturating_add(PUBLISH_WAIT_MS),
                        expected: self.store.disk_revision(&r.path)?,
                    });
                    tx.editor_writes_put.push(row);
                }
                continue;
            }
            if observed {
                continue;
            }
            let Effect::PutRecord(r) = effect else {
                continue;
            };
            let Text::Inline(target) = &r.doc else {
                continue;
            };
            let prior = self.editor_publications.writes.get(&r.id);
            let active = prior.filter(|w| w.path == r.path);
            if self.editor_for(&r.path).is_none() && active.is_none_or(|w| w.steps.is_empty()) {
                continue;
            }
            if tx.editor_writes_put.iter().any(|w| w.id == r.id)
                || active.is_some_and(|w| w.steps.iter().any(|s| s.mutation == mutation))
            {
                continue;
            }
            let before = match self.local_view_doc(&DiskKey::Record(r.id)) {
                Some((p, d)) if p == r.path && d != *target => d,
                None => String::new(),
                _ => continue,
            };
            let mut row = active.cloned().unwrap_or_else(|| EditorWrite {
                id: r.id,
                path: r.path.clone(),
                base: before.clone(),
                steps: Vec::new(),
                deletion: None,
                expired: prior.map(|w| w.expired.clone()).unwrap_or_default(),
            });
            if row.steps.is_empty() {
                row.base.clone_from(&before);
            }
            row.steps.push(EditorTarget {
                mutation,
                before,
                target: target.clone(),
                expected: target.clone(),
                deadline: self.now().saturating_add(PUBLISH_WAIT_MS),
            });
            tx.editor_writes_put.push(row);
        }
        Ok(())
    }

    pub(super) fn remember_editor_writes(&mut self, rows: Vec<EditorWrite>) {
        for row in rows {
            if let Some(delete) = row.deletion {
                let key = mdbn_core::paths::path_key(&row.path);
                for session in self.sessions.values_mut() {
                    if let Some(open) = &mut session.editors {
                        open.remove(&key);
                    }
                }
                self.editor_publications.deliveries.remove(&row.id);
                self.publish_waits.wait_for_key(
                    DiskKey::Record(row.id),
                    delete.mutation,
                    delete.deadline,
                );
            } else if let Some(step) = row.steps.last() {
                self.publish_waits.wait_for_key(
                    DiskKey::Record(row.id),
                    step.mutation,
                    step.deadline,
                );
            }
            self.editor_publications.writes.insert(row.id, row);
        }
    }

    fn persist_editor_row(&mut self, row: EditorWrite, mut tx: Tx) -> Result<(), StoreError> {
        Self::stage_editor_row(&row, &mut tx);
        self.store.commit(tx)?;
        self.remember_editor_row(row);
        Ok(())
    }

    fn stage_editor_row(row: &EditorWrite, tx: &mut Tx) {
        if row.steps.is_empty() && row.deletion.is_none() && row.expired.is_empty() {
            tx.editor_writes_del.push(row.id);
        } else {
            tx.editor_writes_put.push(row.clone());
        }
    }

    fn remember_editor_row(&mut self, row: EditorWrite) {
        if row.steps.is_empty() && row.deletion.is_none() && row.expired.is_empty() {
            self.editor_publications.writes.remove(&row.id);
        } else {
            self.editor_publications.writes.insert(row.id, row);
        }
    }

    pub(super) fn prune_editor_receipts(&mut self) -> Result<(), StoreError> {
        let rows: Vec<_> = self
            .editor_publications
            .writes
            .values()
            .filter(|r| !r.expired.is_empty())
            .cloned()
            .collect();
        for mut row in rows {
            let old = std::mem::take(&mut row.expired);
            for &(m, d) in &old {
                if self.receipt_exists(&m)? {
                    row.expired.push((m, d));
                }
            }
            if row.expired.len() != old.len() {
                self.persist_editor_row(row, Tx::default())?;
            }
        }
        Ok(())
    }

    fn editor_merge(&self, path: &str, base: &str, target: &str, buffer: &str) -> Merged {
        let version = |source| Version { path, source };
        merge_records(
            version(base),
            version(target),
            version(buffer),
            &*self.layer.catalog().unwrap_or_else(|| self.catalog.clone()),
        )
    }

    fn ask_editor(&mut self, id: B16, path: &str, step: &EditorTarget, base: String) {
        let Some((session, path)) = self.editor_for(path) else {
            return;
        };
        let callback = CallbackId(self.editor_publications.next);
        self.editor_publications.next += 1;
        self.pushes.push((
            session,
            Push::FenceApply {
                id: callback,
                apply: FenceApply {
                    path,
                    base: sha256(base.as_bytes()),
                    expected: sha256(step.expected.as_bytes()),
                    edits: vec![(0, base.chars().count() as u64, step.expected.clone())],
                },
            },
        ));
        self.editor_publications.deliveries.insert(
            id,
            Delivery::Asked {
                session,
                callback,
                deadline: step.deadline,
                mutation: step.mutation,
                base,
            },
        );
    }

    pub(super) fn editor_materializing(
        &mut self,
        id: B16,
        path: Option<&str>,
    ) -> Result<bool, StoreError> {
        let Some(row) = self.editor_publications.writes.get(&id) else {
            return Ok(false);
        };
        if row.steps.is_empty() || row.deletion.is_some() || path != Some(&row.path) {
            return Ok(false);
        }
        let next = match self.editor_publications.deliveries.get(&id) {
            None => 0,
            Some(Delivery::Applied(m)) => row
                .steps
                .iter()
                .position(|s| s.mutation == *m)
                .map_or(0, |i| i + 1),
            _ => return Ok(true),
        };
        let Some(step) = row.steps.get(next) else {
            return Ok(true);
        };
        let base = if next == 0 {
            step.before.clone()
        } else {
            row.steps[next - 1].expected.clone()
        };
        let mut row = row.clone();
        // Confirmed effects and snapshot rows precede the pending overlay's
        // replan. Deliver the latest local view, as ordinary publication does.
        if next + 1 == row.steps.len()
            && let Some((p, local)) = self.local_view_doc(&DiskKey::Record(id))
            && p == row.path
            && local != step.target
        {
            let merged = self.editor_merge(&row.path, &step.target, &local, &step.expected);
            row.steps[next].target = local;
            row.steps[next].expected = merged.document;
            self.persist_editor_row(row.clone(), Tx::default())?;
            if !merged.conflicts.is_empty() {
                self.wait_for_editor_save(id, &row.path, row.steps[next].mutation)?;
                return Ok(true);
            }
        }
        let step = &row.steps[next];
        if base != step.before {
            let merge = self.editor_merge(&row.path, &step.before, &step.expected, &base);
            if !merge.conflicts.is_empty() {
                self.wait_for_editor_save(id, &row.path, step.mutation)?;
                return Ok(true);
            }
            row.steps[next].expected = merge.document;
            self.persist_editor_row(row.clone(), Tx::default())?;
        }
        self.ask_editor(id, &row.path, &row.steps[next], base);
        Ok(true)
    }

    fn wait_for_editor_save(
        &mut self,
        id: B16,
        path: &str,
        mutation: B16,
    ) -> Result<(), StoreError> {
        self.editor_publications
            .deliveries
            .insert(id, Delivery::WaitingForFile(mutation));
        let observations = self.store.observe_editor_file(path)?;
        self.ingest(observations);
        Ok(())
    }

    pub(super) fn answer_editor(
        &mut self,
        session: SessionId,
        callback: CallbackId,
        result: FenceResult,
    ) -> ApiResult<()> {
        self.host_only(session)?;
        let (id, mutation, base) = self
            .editor_publications
            .deliveries
            .iter()
            .find_map(|(id, d)| match d {
                Delivery::Asked {
                    session: s,
                    callback: c,
                    mutation,
                    base,
                    ..
                } if *s == session && *c == callback => Some((*id, *mutation, base.clone())),
                _ => None,
            })
            .ok_or_else(|| ErrorCode::InvalidRequest.err("unknown editor callback"))?;
        let Some(mut row) = self.editor_publications.writes.get(&id).cloned() else {
            self.editor_publications.deliveries.remove(&id);
            return Err(ErrorCode::InvalidRequest.err("settled editor callback"));
        };
        let Some(step) = row.steps.iter_mut().find(|s| s.mutation == mutation) else {
            self.editor_publications.deliveries.remove(&id);
            self.editor_materializing(id, Some(&row.path))
                .map_err(store_err)?;
            return Err(ErrorCode::InvalidRequest.err("settled editor callback"));
        };
        if self.editor_for(&row.path).map(|p| p.0) != Some(session) || self.now() >= step.deadline {
            return Err(ErrorCode::InvalidRequest.err("expired editor callback"));
        }
        match result {
            FenceResult::Failed => {
                self.editor_publications
                    .deliveries
                    .insert(id, Delivery::WaitingForFile(mutation));
            }
            FenceResult::Applied => {
                self.editor_publications
                    .deliveries
                    .insert(id, Delivery::Applied(mutation));
                self.editor_materializing(id, Some(&row.path))
                    .map_err(store_err)?;
            }
            FenceResult::NotOpen => {
                self.sessions
                    .get_mut(&session)
                    .expect("live editor")
                    .editors
                    .as_mut()
                    .expect("negotiated editor")
                    .remove(&mdbn_core::paths::path_key(&row.path));
                self.settle_editor_to_file(id, &row.path)
                    .map_err(store_err)?;
            }
            FenceResult::BufferChanged(buffer) => {
                if let Err(e) = self.record_write_admission().check_source(&buffer) {
                    self.editor_publications
                        .deliveries
                        .insert(id, Delivery::WaitingForFile(mutation));
                    return Err(super::record_admission::record_too_large(e));
                }
                let merged = self.editor_merge(&row.path, &base, &step.expected, &buffer);
                if merged.conflicts.is_empty() {
                    step.expected = merged.document;
                    let step = step.clone();
                    let path = row.path.clone();
                    self.persist_editor_row(row, Tx::default())
                        .map_err(store_err)?;
                    self.ask_editor(id, &path, &step, buffer);
                } else {
                    self.wait_for_editor_save(id, &row.path, mutation)
                        .map_err(store_err)?;
                }
            }
        }
        Ok(())
    }

    fn settle_editor_to_file(&mut self, id: B16, path: &str) -> Result<(), StoreError> {
        self.editor_publications
            .deliveries
            .insert(id, Delivery::Ordinary);
        let observed = self.store.observe_editor_file(path)?;
        if observed.is_empty()
            && self.ingest_ready()
            && self.store.disk_revision(path)?.is_none()
            && self
                .local_view_doc(&DiskKey::Record(id))
                .is_some_and(|(p, _)| p == path)
        {
            // A create has no previous file to observe. The ordinary publisher
            // creates conditionally; a file appearing in the meantime is drift.
            let mut row = self.editor_publications.writes[&id].clone();
            row.steps.clear();
            row.path.clear();
            row.base.clear();
            self.persist_editor_row(row, Tx::default())?;
            self.editor_publications.deliveries.remove(&id);
            self.before.insert(DiskKey::Record(id), None);
            return self.materialize();
        }
        self.ingest(observed);
        Ok(())
    }

    /// A save which beat a conditional delete still proves its own prefix.
    /// Leave the observation and its original disk base to ordinary ingest.
    pub(super) fn prove_text_before_editor_delete(
        &mut self,
        o: &Observation,
    ) -> Result<(), StoreError> {
        let Some(Observed::Text(text)) = &o.now else {
            return Ok(());
        };
        let Some(mut row) = self
            .editor_publications
            .writes
            .values()
            .find(|r| r.deletion.is_some() && r.path == o.path && !r.steps.is_empty())
            .cloned()
        else {
            return Ok(());
        };
        let count = row.published_prefix(text);
        if count == 0 {
            return Ok(());
        }
        let key = DiskKey::Record(row.id);
        let now = self.now();
        let steps: Vec<_> = row.steps.drain(..count).collect();
        for step in &steps {
            if step.deadline <= now && self.receipt_exists(&step.mutation)? {
                row.expired.push((step.mutation, step.deadline));
            }
        }
        self.persist_editor_row(row, Tx::default())?;
        for step in steps {
            self.publish_waits.resolve_editor(
                &key,
                step.mutation,
                if now < step.deadline {
                    PublishState::Published
                } else {
                    PublishState::NotPublished
                },
            );
        }
        self.push_published();
        Ok(())
    }

    /// A conditional removal has finished. Account for the editor's earlier
    /// targets before ordinary ingest sees an edit racing the deletion.
    pub(super) fn verify_editor_deletion(
        &mut self,
        id: B16,
        outcome: PublishState,
    ) -> Result<(), StoreError> {
        let mut row = self.editor_publications.writes[&id].clone();
        let delete = row.deletion.expect("verifying an editor removal");
        let key = DiskKey::Record(id);
        let absent = self.store.editor_file_absent(&row.path)?;
        // A completed conditional removal also cleared the store's disk revision.
        // A file which subsequently appeared belongs to ordinary ingest.
        let removed = absent
            || (outcome == PublishState::Published
                && delete.expected.is_some()
                && self.store.disk_revision(&row.path)?.is_none());
        if !removed && outcome == PublishState::Published {
            self.retry_publish.insert(
                key,
                delete.expected.map(|rev| Shown {
                    path: row.path,
                    rev,
                }),
            );
            return Ok(());
        }
        let observed = if absent {
            Vec::new()
        } else {
            self.store.observe_editor_file(&row.path)?
        };
        let through = if removed {
            row.steps.len()
        } else {
            observed
                .iter()
                .filter(|o| o.path == row.path)
                .filter_map(|o| match &o.now {
                    Some(Observed::Text(s)) => Some(row.published_prefix(s)),
                    _ => None,
                })
                .max()
                .unwrap_or(0)
        };
        let mut answers = Vec::new();
        for (i, step) in std::mem::take(&mut row.steps).into_iter().enumerate() {
            answers.push((step.mutation, step.deadline, i < through));
        }
        answers.push((delete.mutation, delete.deadline, removed));
        row.deletion = None;
        row.path.clear();
        row.base.clear();
        let now = self.now();
        for &(m, deadline, shown) in &answers {
            if (!shown || now >= deadline) && self.receipt_exists(&m)? {
                row.expired.push((m, deadline));
            }
        }
        // A refused or timed-out removal of the unchanged file has no outside edit.
        let (unchanged, observed): (Vec<_>, Vec<_>) = observed.into_iter().partition(|o| {
            if removed || o.moved_from.is_some() {
                return false;
            }
            match &o.now {
                Some(Observed::Text(text)) => Some(sha256(text.as_bytes())) == delete.expected,
                _ => false,
            }
        });
        let tx = Tx {
            ack_observations: unchanged.into_iter().map(|o| o.token).collect(),
            ..Tx::default()
        };
        self.persist_editor_row(row, tx)?;
        self.retry_publish.remove(&key);
        for (m, deadline, shown) in answers {
            self.publish_waits.resolve_editor(
                &key,
                m,
                if shown && now < deadline {
                    PublishState::Published
                } else {
                    PublishState::NotPublished
                },
            );
        }
        self.published_key(
            &key,
            if removed {
                PublishState::Published
            } else {
                outcome
            },
        );
        if !observed.is_empty() {
            self.ingest(observed);
        }
        Ok(())
    }

    pub(super) fn expire_editor_writes(&mut self, now: i64) -> Result<(), StoreError> {
        let ids: Vec<_> = self
            .editor_publications
            .writes
            .values()
            .filter(|row| {
                row.steps.iter().any(|s| s.deadline <= now)
                    || row.deletion.is_some_and(|d| d.deadline <= now)
            })
            .map(|row| row.id)
            .collect();
        for id in ids {
            let mut row = self.editor_publications.writes[&id].clone();
            if row.deletion.is_some_and(|d| d.deadline <= now) {
                self.verify_editor_deletion(id, PublishState::NotPublished)?;
                continue;
            }
            if row.deletion.is_none()
                && row.steps.iter().all(|s| s.deadline <= now)
                && self.store.hold(&id)?.is_none()
            {
                // The final obligation owns the pre-write file base. Hand a
                // divergent real file to ordinary ingest before discarding it.
                self.editor_publications
                    .deliveries
                    .insert(id, Delivery::WaitingForFile(row.steps[0].mutation));
                let observations = self.store.observe_editor_file(&row.path)?;
                self.ingest(observations);
            }
            for step in std::mem::take(&mut row.steps) {
                if step.deadline > now {
                    row.steps.push(step);
                } else if self.receipt_exists(&step.mutation)? {
                    row.expired.push((step.mutation, step.deadline));
                }
            }
            let current = match self.editor_publications.deliveries.get(&id) {
                Some(
                    Delivery::Asked { mutation, .. }
                    | Delivery::Applied(mutation)
                    | Delivery::WaitingForFile(mutation),
                ) => Some(*mutation),
                _ => None,
            };
            if row.steps.is_empty()
                || current.is_some_and(|m| !row.steps.iter().any(|s| s.mutation == m))
            {
                self.editor_publications.deliveries.remove(&id);
            }
            let path = row.path.clone();
            if row.steps.is_empty() && row.deletion.is_none() {
                row.base.clear();
                row.path.clear();
            }
            self.persist_editor_row(row, Tx::default())?;
            self.editor_materializing(id, Some(&path))?;
        }
        let unanswered: Vec<_> = self
            .editor_publications
            .deliveries
            .iter()
            .filter_map(|(id, d)| {
                matches!(d,Delivery::Asked {deadline,..} if *deadline <= now).then_some(*id)
            })
            .collect();
        for id in unanswered {
            self.editor_publications.deliveries.remove(&id);
            if let Some(path) = self
                .editor_publications
                .writes
                .get(&id)
                .map(|r| r.path.clone())
            {
                self.editor_materializing(id, Some(&path))?;
            }
        }
        let gone: Vec<_> = self
            .editor_publications
            .deliveries
            .iter()
            .filter_map(|(id, d)| {
                matches!(d,Delivery::Grace(until) if *until <= now).then_some(*id)
            })
            .collect();
        for id in gone {
            let path = self.editor_publications.writes[&id].path.clone();
            self.settle_editor_to_file(id, &path)?;
        }
        Ok(())
    }

    pub(super) fn ingest_editor_save(
        &mut self,
        id: B16,
        o: &Observation,
    ) -> Result<bool, StoreError> {
        let Some(mut row) = self.editor_publications.writes.get(&id).cloned() else {
            return Ok(false);
        };
        let Some(Observed::Text(text)) = &o.now else {
            return Ok(false);
        };
        if row.steps.is_empty() || row.path != o.path || o.moved_from.is_some() {
            return Ok(false);
        }
        let mut through = if row.steps[0].deadline <= self.now() {
            0
        } else {
            row.published_prefix(text)
        };
        let key = DiskKey::Record(id);
        let Some((current_path, target)) = self.local_view_doc(&key) else {
            return Ok(false);
        };
        if current_path != row.path {
            return Ok(false);
        }
        // A file showing an intermediate write is a save of that target.
        // Only changes beyond it are outside edits relative to the remaining writes.
        let observed_base = through
            .checked_sub(1)
            .map_or(&row.base, |i| &row.steps[i].target);
        let merged = self.editor_merge(&row.path, observed_base, &target, text);
        if row.steps[0].deadline > self.now()
            && merged.conflicts.is_empty()
            && merged.document == *text
        {
            // The external save may be past the write. Capture only the edit
            // from the target to the document the real file now shows.
            through = row.steps.len();
        }
        let ordinary = matches!(
            self.editor_publications.deliveries.get(&id),
            Some(Delivery::Ordinary)
        );
        if through == 0
            && !ordinary
            && (*text == row.base || (merged.conflicts.is_empty() && merged.document == target))
        {
            self.store.commit(Tx {
                ack_observations: vec![o.token],
                ..Tx::default()
            })?;
            return Ok(true);
        }
        let base = if through == 0 {
            &row.base
        } else {
            &row.steps[through - 1].target
        };
        let captured = through == 0 && merged.conflicts.is_empty() && merged.document == target;
        let change = (text != base && !captured).then(|| {
            let version = |s: &str| DocVersion {
                path: row.path.clone(),
                doc: Text::Inline(s.to_owned()),
            };
            Op::Document(Document {
                id,
                base: Some(version(base)),
                new: Some(version(text)),
                if_revision: None,
            })
        });
        self.before.insert(
            key.clone(),
            Some(Shown {
                path: row.path.clone(),
                rev: sha256(text.as_bytes()),
            }),
        );
        let path = row.path.clone();
        let settled: Vec<_> = row.steps.iter().take(through).map(|s| s.mutation).collect();
        if ordinary {
            if merged.conflicts.is_empty() && through < row.steps.len() {
                // The ordinary conditional materializer now owns the remaining waits.
                self.editor_publications.deliveries.remove(&id);
                row.steps.clear();
            } else if !merged.conflicts.is_empty() {
                self.editor_publications
                    .deliveries
                    .insert(id, Delivery::WaitingForFile(row.steps[0].mutation));
            }
        }
        if !row.steps.is_empty() {
            row.steps.drain(..through);
        }
        if !settled.is_empty() {
            row.base.clone_from(text);
            let delivery_settled = match self.editor_publications.deliveries.get(&id) {
                Some(Delivery::Asked { .. }) => false,
                Some(Delivery::Applied(m) | Delivery::WaitingForFile(m)) => settled.contains(m),
                Some(Delivery::Grace(_)) => row.steps.is_empty(),
                _ => true,
            };
            if delivery_settled {
                self.editor_publications.deliveries.remove(&id);
            }
        }
        if row.steps.is_empty() {
            row.base.clear();
            row.path.clear();
        }
        let mut tx = Tx::default();
        if let Some(op) = change {
            Self::stage_editor_row(&row, &mut tx);
            let mutation = self.capture(vec![op], mdbn_wire::intent::Source::External);
            let receipt = self.queue_mutation_inner(mutation, vec![o.token], None, false, tx)?;
            if receipt.state == mdbn_wire::client::ReceiptState::Rejected {
                return Ok(true);
            }
            self.remember_editor_row(row);
        } else {
            tx.ack_observations.push(o.token);
            self.persist_editor_row(row, tx)?;
        }
        for m in settled {
            self.publish_waits
                .resolve_editor(&key, m, PublishState::Published);
        }
        self.push_published();
        self.editor_materializing(id, Some(&path))?;
        Ok(true)
    }
}
