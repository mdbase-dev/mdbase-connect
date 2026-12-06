//! File obligations are keyed by path. Receipt lifetimes and editor sessions
//! are independent of how long the file takes to reach the local view.
mod room_file;

use super::disk::{DiskKey, PUBLISH_WAIT_MS, Shown};
use super::{Replica, submit::store_err};
use crate::api::{ApiResult, CallbackId, ErrorCode, FenceApply, FenceResult, Push, SessionId};
use crate::store::{
    EditorOutcome, EditorTarget, EditorWrite, FileBase, Observed, Store, StoreError, Tx,
};
use mdbn_core::{
    merge::{Merged, Version, merge_records},
    paths::path_key,
};
use mdbn_wire::{
    client::PublishState,
    common::{B16, Hash, Text},
    entry::Effect,
    hash::sha256,
    intent::{DocVersion, Document, Op},
};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

const RECLAIM_MS: u64 = 5_000;
/// A room peer saves after five seconds. Allow time for that checkpoint's round trip.
pub const ROOM_FILE_RECLAIM_MS: u64 = 15_000;
#[derive(Default)]
pub(crate) struct EditorPublications {
    paths: BTreeMap<String, EditorWrite>,
    pub(super) room_paths: BTreeSet<(B16, String)>,
    outcomes: BTreeMap<B16, EditorOutcome>,
    deliveries: BTreeMap<String, Delivery>,
    exits: BTreeMap<String, RoomExit>,
    // A peer moved an original whose physical source is inside the watcher's move window.
    missing_room_sources: BTreeMap<String, i64>,
    // Physical predecessors of this replica's unsettled conditional body captures.
    captured_files: BTreeMap<B16, String>,
    next: u64,
}
#[derive(Debug, Clone)]
pub(crate) struct EditorClaim {
    pub(super) path: String,
    // Only the latest clean report can confirm a delivery. A dirty report
    // withdraws it and applying another delivery supersedes it.
    pub(super) clean_buffer: Option<Hash>,
}
#[derive(Default)]
struct RoomExit {
    pending: Option<B16>,
    deadline: Option<i64>,
    revision: Option<Hash>,
}
enum Delivery {
    Asked {
        session: SessionId,
        id: CallbackId,
        deadline: i64,
        mutation: Option<B16>,
        base: String,
        logical: String,
        target: String,
    },
    Failed,
    Overlap,
    Grace(i64),
    Released(String),
}

/// Mirror only changes which the store has committed.
pub(super) struct EditorChanges {
    paths: Vec<EditorWrite>,
    removed: Vec<(String, bool)>,
    outcomes: Vec<(B16, EditorOutcome)>,
    pruned: Vec<B16>,
    settled_captures: Vec<B16>,
    released_members: Vec<(SessionId, B16)>,
    ordinary: super::disk::Before,
}
impl<S: Store> Replica<S> {
    fn editor_claim(&self, path: &str) -> Option<(SessionId, &EditorClaim)> {
        let key = path_key(path);
        self.sessions
            .iter()
            .find_map(|(id, state)| Some((*id, state.editors.as_ref()?.get(&key)?)))
    }

    pub(super) fn owner(&self, path: &str) -> Option<SessionId> {
        self.editor_claim(path).map(|(id, _)| id)
    }
    /// Index emptiness checks and editor-path probes on this thread.
    #[cfg(feature = "test-fixtures")]
    pub fn testing_editor_path_lookups(&self) -> (usize, usize) {
        (ROOM_INDEX_CHECKS.get(), EDITOR_PATH_READS.get())
    }

    pub(super) fn editor_row(&self, path: &str) -> Option<&EditorWrite> {
        #[cfg(feature = "test-fixtures")]
        EDITOR_PATH_READS.set(EDITOR_PATH_READS.get() + 1);
        self.editor_publications.paths.get(&path_key(path))
    }
    fn wanted(&self, path: &str) -> Result<Option<(B16, String)>, StoreError> {
        let Some(id) = self.read_holder_at(path)? else {
            return Ok(None);
        };
        Ok(self
            .read_view_doc(&DiskKey::Record(id))?
            .map(|(_, text)| (id, text)))
    }
    fn known_disk(&self, path: &str) -> Result<FileBase, StoreError> {
        let indexed = self.store.disk_revision(path)?;
        if let Some((_, doc)) = self.wanted(path)?
            && Some(sha256(doc.as_bytes())) == indexed
        {
            return Ok(
                if self.record_write_admission().check_source(&doc).is_ok() {
                    FileBase::Text(doc)
                } else {
                    FileBase::Unverified
                },
            );
        }
        Ok(self.store.editor_file_base(path)?.verified(indexed))
    }
    pub(super) fn editor_observation_base(
        &self,
        o: &crate::store::Observation,
    ) -> Result<Option<&String>, StoreError> {
        let path = o.moved_from.as_deref().unwrap_or(&o.path);
        let Some(row) = self.editor_row(path) else {
            return Ok(None);
        };
        // After a split save the known pieces can have a different hash from
        // the indexed bytes. The observation must still continue the indexed file.
        let indexed = if row.room_file.is_some() {
            self.store.disk_revision(path)?
        } else {
            None
        };
        Ok(row.observation_base(o, indexed))
    }
    pub(super) fn relevant(&self, path: &str) -> bool {
        self.owner(path).is_some() || self.editor_row(path).is_some()
    }

    pub(super) fn remember_editor_writes(&mut self, changes: EditorChanges) {
        self.before.extend(changes.ordinary);
        for mutation in changes.settled_captures {
            self.editor_publications.captured_files.remove(&mutation);
        }
        for (key, end_claim) in changes.removed {
            if let Some(row) = self.editor_publications.paths.remove(&key)
                && let Some(room) = row.room_file
            {
                self.editor_publications
                    .room_paths
                    .remove(&(room.record, key.clone()));
                self.editor_publications.missing_room_sources.remove(&key);
            }
            self.editor_publications.exits.remove(&key);
            if end_claim {
                self.end_editor_claim(&key);
            } else {
                self.abandon_delivery(&key);
            }
        }
        for row in changes.paths {
            let key = path_key(&row.path);
            if row.steps.last().is_some_and(|s| s.target.is_none())
                || matches!(self.editor_publications.deliveries.get(&key), Some(Delivery::Asked {mutation:Some(m),..}) if !row.steps.iter().any(|s| &s.mutation == m))
            {
                self.abandon_delivery(&key);
            }
            let publications = &mut self.editor_publications;
            let room = row.room_file.as_ref().map(|h| h.record);
            let previous = publications
                .paths
                .get(&key)
                .and_then(|r| r.room_file.as_ref());
            if previous.map(|h| h.record) != room {
                if let Some(h) = previous {
                    publications.room_paths.remove(&(h.record, key.clone()));
                    publications.missing_room_sources.remove(&key);
                }
                if let Some(id) = room {
                    publications.room_paths.insert((id, key.clone()));
                }
            }
            if room.is_none() {
                publications.exits.remove(&key);
            }
            publications.paths.insert(key, row);
        }
        self.end_released_room_members(changes.released_members);
        for m in changes.pruned {
            self.editor_publications.outcomes.remove(&m);
        }
        for (m, o) in changes.outcomes {
            let terminal = !matches!(o, EditorOutcome::Pending { .. });
            if self.editor_publications.outcomes.insert(m, o).is_some() && terminal {
                self.publish_waits.done.push(m);
            }
        }
    }
    /// Retire the source-piece proofs when a receipt ends, including when a
    /// different key of the same mutation fails. Its files still need delivery.
    pub(super) fn editor_changes(&self, tx: &mut Tx) -> Result<EditorChanges, StoreError> {
        let mut ordinary = super::disk::Before::new();
        // A refused checkpoint can already have no optimistic effects. Its
        // removal must still wake the file decision waiting on this capture.
        if !tx.pending_del.is_empty() {
            for (key, exit) in &self.editor_publications.exits {
                if let Some(m) = &exit.pending
                    && tx.pending_del.contains(m)
                    && let Some(row) = self.editor_publications.paths.get(key)
                    && let Some(id) = self.read_holder_at(&row.path)?
                {
                    ordinary.insert(DiskKey::Record(id), self.editor_shown(&row.path));
                }
            }
        }
        let inclusion = match tx.stage {
            crate::store::Stage::Swap => Some(self.install_rows.inclusion()),
            _ if tx.settings.is_some() || tx.clear_confirmed => Some(&tx.settings),
            _ => None,
        };
        if let Some(settings) = inclusion.cloned() {
            let paths: BTreeSet<_> = self
                .sessions
                .values()
                .filter_map(|s| s.editors.as_ref())
                .flat_map(|paths| paths.values().map(|editor| &editor.path))
                .chain(self.editor_publications.paths.values().map(|r| &r.path))
                .collect();
            for path in paths {
                if !self.store.mirrors_path(path, &settings)? {
                    if self.editor_row(path).is_some()
                        && let Some(id) = self.read_holder_at(path)?
                    {
                        ordinary.insert(
                            DiskKey::Record(id),
                            self.store.disk_revision(path)?.map(|rev| Shown {
                                path: path.clone(),
                                rev,
                            }),
                        );
                    }
                    Self::end_editor_file(tx, path_key(path), true);
                }
            }
        }
        const MAX_STEPS: usize = 16;
        let overflow: Vec<_> = tx
            .editor_writes_put
            .iter()
            .flat_map(|r| {
                r.steps
                    .iter()
                    .take(r.steps.len().saturating_sub(MAX_STEPS))
                    .map(|s| (s.mutation, r.path.clone()))
            })
            .collect();
        for (mutation, path) in overflow {
            self.complete_key(tx, mutation, &path, false);
        }
        if !self.editor_publications.room_paths.is_empty() {
            for receipt in &tx.local_receipts_put {
                if receipt.state == mdbn_wire::client::ReceiptState::Rejected
                    && let Some(EditorOutcome::Pending { paths, .. }) =
                        self.editor_publications.outcomes.get(&receipt.mutation)
                    && paths.iter().any(|key| {
                        self.editor_publications.paths.get(key).is_some_and(|row| {
                            row.room_file.is_some()
                                && row.steps.iter().any(|s| s.mutation == receipt.mutation)
                        })
                    })
                {
                    tx.editor_outcomes_put
                        .push((receipt.mutation, EditorOutcome::NotPublished));
                }
            }
        }
        let finished: BTreeSet<_> =
            tx.editor_outcomes_del
                .iter()
                .copied()
                .chain(tx.editor_outcomes_put.iter().filter_map(|(m, o)| {
                    (!matches!(o, EditorOutcome::Pending { .. })).then_some(*m)
                }))
                .collect();
        if !finished.is_empty() {
            for (key, row) in &self.editor_publications.paths {
                if row.steps.iter().any(|s| finished.contains(&s.mutation))
                    && !tx.editor_writes_del.iter().any(|(k, _)| k == key)
                    && !tx
                        .editor_writes_put
                        .iter()
                        .any(|r| path_key(&r.path) == *key)
                {
                    tx.editor_writes_put.push(row.clone());
                }
            }
            for row in &mut tx.editor_writes_put {
                row.retire(&finished);
            }
        }
        // A skipped move or deletion can finish its source delivery without
        // carrying the row. Keep the ordinary fence at a still-claimed source.
        let mut released_members = Vec::new();
        let mut ended = Vec::new();
        for row in &mut tx.editor_writes_put {
            let Some(room) = &row.room_file else { continue };
            if !row.steps.is_empty() || self.awaiting_room_move(&row.path) {
                continue;
            }
            let key = path_key(&row.path);
            if !self
                .editor_publications
                .paths
                .get(&key)
                .is_some_and(|previous| {
                    previous
                        .room_file
                        .as_ref()
                        .is_some_and(|h| h.record == room.record)
                        && previous.steps.iter().any(|step| step.target.is_none())
                })
                || self.read_holder_at(&row.path)? == Some(room.record)
                || self.store.waiting_for_file_move(&row.path)
            {
                continue;
            }
            if let Some(session) = self.owner(&row.path) {
                released_members.push((session, room.record));
                row.room_file = None;
            } else {
                ended.push(key);
            }
        }
        for key in ended {
            Self::end_editor_file(tx, key, false);
        }
        Ok(EditorChanges {
            released_members,
            paths: tx.editor_writes_put.clone(),
            removed: tx.editor_writes_del.clone(),
            outcomes: tx.editor_outcomes_put.clone(),
            pruned: tx.editor_outcomes_del.clone(),
            settled_captures: tx
                .pending_del
                .iter()
                .filter(|m| self.editor_publications.captured_files.contains_key(*m))
                .copied()
                .collect(),
            ordinary,
        })
    }
    pub(super) fn commit_editor(&mut self, mut tx: Tx) -> Result<(), StoreError> {
        let changes = self.editor_changes(&mut tx)?;
        self.store.commit(tx)?;
        self.remember_editor_writes(changes);
        self.push_published();
        Ok(())
    }
    pub(super) fn editor_receipt_state(&self, m: &B16) -> Option<PublishState> {
        self.editor_publications.outcomes.get(m).map(|o| match o {
            EditorOutcome::Pending { .. } => PublishState::Publishing,
            EditorOutcome::Published => PublishState::Published,
            EditorOutcome::NotPublished => PublishState::NotPublished,
        })
    }
    fn complete_key(&self, tx: &mut Tx, m: B16, path: &str, shown: bool) {
        let old = tx
            .editor_outcomes_put
            .iter()
            .rev()
            .find(|(k, _)| *k == m)
            .map(|(_, o)| o)
            .or_else(|| self.editor_publications.outcomes.get(&m));
        let Some(EditorOutcome::Pending { deadline, paths }) = old else {
            return;
        };
        let path = path_key(path);
        if !paths.contains(&path) {
            return;
        }
        let o = if !shown || self.now() >= *deadline {
            EditorOutcome::NotPublished
        } else if paths.len() == 1 {
            EditorOutcome::Published
        } else {
            EditorOutcome::Pending {
                deadline: *deadline,
                paths: paths.iter().filter(|p| **p != path).cloned().collect(),
            }
        };
        tx.editor_outcomes_put.retain(|(id, _)| *id != m);
        tx.editor_outcomes_put.push((m, o));
    }
    pub(super) fn has_editor_receipt_waits(&self) -> bool {
        self.editor_publications
            .outcomes
            .values()
            .any(|o| matches!(o, EditorOutcome::Pending { .. }))
    }
    fn waiting_on_path(&self, path: &str) -> Vec<B16> {
        let key = path_key(path);
        self.editor_publications
            .outcomes
            .iter()
            .filter_map(|(id, o)| {
                matches!(o,EditorOutcome::Pending{paths,..} if paths.contains(&key)).then_some(*id)
            })
            .collect()
    }
    pub(super) fn prune_editor_receipts(&mut self) -> Result<(), StoreError> {
        let mut tx = Tx::default();
        for m in self.editor_publications.outcomes.keys() {
            if !self.receipt_exists(m)? {
                tx.editor_outcomes_del.push(*m)
            }
        }
        if !tx.editor_outcomes_del.is_empty() {
            self.commit_editor(tx)?;
        }
        Ok(())
    }
    fn fences_target(&self, path: &str, target: Option<&str>) -> bool {
        self.relevant(path)
            && target.is_none_or(|text| self.record_write_admission().check_source(text).is_ok())
    }
    fn stage_target(
        &self,
        tx: &mut Tx,
        path: &str,
        target: Option<&str>,
        mutation: Option<B16>,
    ) -> Result<bool, StoreError> {
        if !self.fences_target(path, target) {
            return Ok(false);
        }
        let prior = self.editor_row(path);
        let mut row = match prior {
            Some(r) => r.clone(),
            None => {
                let wanted = target.map(|s| sha256(s.as_bytes()));
                let Some(row) = self.known_disk(path)?.obligation(path, wanted) else {
                    return Ok(false);
                };
                row
            }
        };
        if let Some(m) = mutation
            && !row.steps.iter().any(|s| s.mutation == m)
        {
            // Include the unshown pieces of a path whose last receipt already ended.
            let view = self.wanted(path)?;
            let mut changed = row.changed(view.as_ref().map(|(_, text)| text.as_str()), target);
            if prior.is_some() && row.steps.is_empty() && row.room_file.is_none() {
                let owed = row.changed(row.disk.as_deref(), target);
                changed = [changed[0] || owed[0], changed[1] || owed[1]];
            }
            let step = EditorTarget {
                mutation: m,
                changed,
                target: target.map(str::to_owned),
                expected: target.map(str::to_owned),
            };
            row.steps.push(step);
        }
        tx.editor_writes_put.push(row);
        Ok(true)
    }
    pub(super) fn stage_editor_writes(
        &self,
        tx: &mut Tx,
        effects: &[Effect],
        m: B16,
    ) -> Result<(), StoreError> {
        if self.editor_publications.paths.is_empty()
            && !self
                .sessions
                .values()
                .any(|s| s.editors.as_ref().is_some_and(|e| !e.is_empty()))
        {
            return Ok(());
        }
        if self.editor_publications.outcomes.contains_key(&m) {
            return Ok(());
        }
        let mut targets = BTreeMap::new();
        let mut paths = BTreeSet::new();
        for effect in effects {
            match effect {
                Effect::PutRecord(r) => {
                    if let Some((old, _)) = self.read_view_doc(&DiskKey::Record(r.id))?
                        && old != r.path
                    {
                        paths.insert(path_key(&old));
                        targets.insert(old, None);
                    }
                    paths.insert(path_key(&r.path));
                    if let Text::Inline(text) = &r.doc {
                        targets.insert(r.path.clone(), Some(text.as_str()));
                    }
                }
                Effect::RemoveRecord(r) => {
                    paths.insert(path_key(&r.path));
                    targets.insert(r.path.clone(), None);
                }
                Effect::PutResource(r) => {
                    paths.insert(path_key(&r.path));
                }
                Effect::RemoveResource(r) => {
                    paths.insert(path_key(&r.path));
                }
                _ => {}
            }
        }
        let mut tracked = false;
        let mut removed = Vec::new();
        // Earlier work in this transaction may already settle the room file.
        let mut staged_room_paths = BTreeSet::new();
        if !self.editor_publications.room_paths.is_empty() {
            #[cfg(test)]
            STAGED_EDITOR_ROW_VISITS.with(|n| n.set(n.get() + tx.editor_writes_put.len()));
            for row in &tx.editor_writes_put {
                if row.room_file.is_some() {
                    staged_room_paths.insert(path_key(&row.path));
                }
            }
            for (key, _) in &tx.editor_writes_del {
                if self
                    .editor_publications
                    .paths
                    .get(key)
                    .is_some_and(|r| r.room_file.is_some())
                {
                    staged_room_paths.insert(key.clone());
                }
            }
        }
        for (path, target) in targets {
            if target.is_some()
                && (!tx.ack_observations.is_empty()
                    || !staged_room_paths.is_empty()
                        && staged_room_paths.contains(&path_key(&path)))
            {
                continue;
            }
            tracked |= self.stage_target(tx, &path, target, Some(m))?;
            if target.is_none() && !tx.ack_observations.is_empty() && self.relevant(&path) {
                removed.push(path);
            }
        }
        if tracked {
            tx.editor_outcomes_put.push((
                m,
                EditorOutcome::Pending {
                    deadline: self.now().saturating_add(PUBLISH_WAIT_MS),
                    paths: paths.into_iter().collect(),
                },
            ));
        }
        for path in removed {
            let key = path_key(&path);
            for id in self.waiting_on_path(&path).into_iter().chain([m]) {
                self.complete_key(tx, id, &path, true);
            }
            Self::end_editor_file(tx, key, true);
        }
        Ok(())
    }

    pub(super) fn stage_snapshot_editor_writes<'a>(
        &self,
        tx: &mut Tx,
        files: impl Iterator<Item = (&'a str, mdbn_wire::common::Hash)>,
    ) -> Result<(), StoreError> {
        let mut claimed: BTreeMap<_, _> = self
            .sessions
            .values()
            .filter_map(|s| s.editors.as_ref())
            .flat_map(|p| p.iter())
            .filter(|(k, _)| !self.editor_publications.paths.contains_key(*k))
            .map(|(k, editor)| (k.clone(), (&editor.path, None)))
            .collect();
        if claimed.is_empty() {
            return Ok(());
        }
        for (path, revision) in files {
            if let Some((_, wanted)) = claimed.get_mut(&path_key(path)) {
                *wanted = Some(revision);
            }
        }
        for (_, (path, wanted)) in claimed {
            tx.editor_writes_put
                .extend(self.known_disk(path)?.obligation(path, wanted));
        }
        Ok(())
    }

    pub(super) fn stage_rebuilt_editor_writes(
        &self,
        tx: &mut Tx,
        layer: &crate::layer::Layer,
    ) -> Result<(), StoreError> {
        use crate::layer::LayerView;
        use crate::plan::StoreView;
        use mdbn_core::state::{PathHolder, StateView};
        let store = StoreView::new(&self.store, self.catalog.clone());
        let view = LayerView {
            base: &store,
            layer,
        };
        for (key, editor) in self
            .sessions
            .values()
            .filter_map(|s| s.editors.as_ref())
            .flatten()
        {
            if self.editor_publications.paths.contains_key(key) {
                continue;
            }
            let target = match view.at_path_key(key) {
                Some(PathHolder::Record(id)) => view.record(&id).map(|r| r.source),
                _ => None,
            };
            if let Some(error) = store.error() {
                return Err(error);
            }
            self.stage_target(tx, &editor.path, target.as_deref(), None)?;
        }
        Ok(())
    }

    pub(super) fn restore_editor_writes(&mut self) -> Result<(), StoreError> {
        if !self.store.has_files() || self.local_only() {
            return Ok(());
        }
        self.editor_publications.outcomes = self.store.editor_outcomes()?.into_iter().collect();
        let now = self.now();
        let rows = self.store.editor_writes()?;
        let paths: Vec<_> = rows.iter().map(|r| r.path.clone()).collect();
        self.editor_publications.room_paths.clear();
        self.editor_publications.paths = rows
            .into_iter()
            .map(|r| {
                let key = path_key(&r.path);
                if let Some(h) = &r.room_file {
                    self.editor_publications
                        .room_paths
                        .insert((h.record, key.clone()));
                }
                (key, r)
            })
            .collect();
        let mut awaiting = Vec::new();
        for path in paths {
            let key = path_key(&path);
            let wanted = self.wanted(&path)?;
            if let Some((id, _)) = wanted {
                awaiting.push(path.clone());
                self.reserve_editor_file(&key, now);
                self.before
                    .insert(DiskKey::Record(id), self.editor_shown(&path));
            } else if let Some(id) = self
                .room_file_row(&path)
                .map(|r| r.room_file.as_ref().unwrap().record)
                && let Some(record) = self.store.record(&id)?
                && self.wait_for_room_move(id, &record.path)?
            {
                // Reopen lost the native watcher's timers. Inspect the two known
                // names so its ordinary pairing window starts before the next tick.
                self.observe(Some(&[path, record.path]))?;
            } else if !self.unverified_editor_file(&path)
                && (self.store.disk_revision(&path)?.is_none()
                    || matches!(self.store.editor_file_base(&path)?, FileBase::Absent))
            {
                self.finish_editor_file(&path, None, true, true)?;
            }
        }
        for path in awaiting {
            if self.reclaiming_room_file(&path) {
                continue;
            }
            let observations = self.store.observe_editor_file(&path)?;
            if observations.is_empty() {
                self.editor_file_lost_text(&path)?;
                self.verify_editor_base(&path)?;
            } else {
                self.ingest(observations);
            }
        }
        self.prune_editor_receipts()
    }
    pub(super) fn editor_shown(&self, path: &str) -> Option<Shown> {
        Some(Shown {
            path: path.into(),
            rev: sha256(self.editor_row(path)?.disk.as_ref()?.as_bytes()),
        })
    }
    fn end_editor_claim(&mut self, path: &str) {
        let key = path_key(path);
        for state in self.sessions.values_mut() {
            if let Some(open) = &mut state.editors {
                open.remove(&key);
            }
        }
        self.abandon_delivery(&key);
    }

    pub(super) fn editor_hold_resolved(&mut self, path: &str, id: B16) -> Result<(), StoreError> {
        let key = path_key(path);
        if matches!(
            self.editor_publications.deliveries.get(&key),
            Some(Delivery::Overlap)
        ) {
            self.abandon_delivery(&key);
        }
        if self.room_file_row(path).is_some()
            && !self.bound_room(path, id)
            && !self.reclaiming_room_file(path)
        {
            self.resume_room_file(path)?;
        }
        Ok(())
    }

    fn abandon_delivery(&mut self, key: &str) {
        if let Some(Delivery::Asked { id, .. }) = self.editor_publications.deliveries.remove(key) {
            self.pushes
                .retain(|(_, p)| !matches!(p,Push::FenceApply{id:queued,..} if queued==&id));
        }
    }

    pub(super) fn editor_claim_ended(&mut self, key: &str) {
        self.abandon_delivery(key);
        self.editor_publications.exits.remove(key);
        if self.editor_publications.paths.contains_key(key) {
            self.reserve_editor_file(key, self.now());
        }
    }

    fn reserve_editor_file(&mut self, key: &str, now: i64) {
        if let Some(row) = self.editor_publications.paths.get(key) {
            let delay = if row.room_file.is_some() {
                ROOM_FILE_RECLAIM_MS
            } else {
                RECLAIM_MS
            };
            let until = now.saturating_add(delay as i64);
            self.editor_publications
                .deliveries
                .insert(key.to_owned(), Delivery::Grace(until));
        }
    }

    pub(super) fn editor_session_ended(&mut self, session: SessionId) {
        if let Some(paths) = self.sessions.remove(&session).and_then(|s| s.editors) {
            for key in paths.keys() {
                self.editor_claim_ended(key);
            }
        }
    }

    // A report can arrive on either side of the live read it describes. A
    // report processed on its own must still verify the file at the path.
    pub(super) fn confirm_clean_file(
        &self,
        row: &mut Cow<'_, EditorWrite>,
        editor: &EditorClaim,
        observed: Option<Hash>,
    ) -> Result<bool, StoreError> {
        let Some(buffer) = editor.clean_buffer else {
            return Ok(false);
        };
        if row.acknowledged.is_none() {
            return Ok(false);
        }
        let matches = match observed {
            Some(hash) => hash == buffer,
            None => {
                row.disk
                    .as_ref()
                    .is_some_and(|s| sha256(s.as_bytes()) == buffer)
                    && matches!(self.store.editor_file_base(&editor.path)?, FileBase::Text(live) if Some(&live) == row.disk.as_ref())
            }
        };
        if matches {
            row.to_mut().acknowledged = None;
        }
        Ok(matches)
    }
    fn observe_editor_text(
        &self,
        mut row: EditorWrite,
        text: &str,
        observed: Hash,
    ) -> Result<EditorWrite, StoreError> {
        if row.disk.as_deref() != Some(text) {
            row.disk = Some(text.to_owned());
        }
        let mut row: Cow<'_, EditorWrite> = Cow::Owned(row);
        if let Some((_, editor)) = self.editor_claim(&row.path) {
            self.confirm_clean_file(&mut row, editor, Some(observed))?;
        }
        Ok(row.into_owned())
    }

    pub(super) fn editor_claim_reported(&mut self, path: &str, record: Option<B16>) {
        let key = path_key(path);
        if self.reclaiming_room_file(path)
            || matches!(
                self.editor_publications.deliveries.get(&key),
                Some(Delivery::Asked { .. } | Delivery::Overlap)
            )
        {
            return;
        }
        self.abandon_delivery(&key);
        if let Some(id) = record
            && self.editor_row(path).is_some()
        {
            self.before
                .insert(DiskKey::Record(id), self.editor_shown(path));
        }
    }

    pub(super) fn next_editor_wakeup(&self) -> Option<i64> {
        self.editor_publications
            .outcomes
            .values()
            .filter_map(|o| match o {
                EditorOutcome::Pending { deadline, .. } => Some(*deadline),
                _ => None,
            })
            .chain(
                self.editor_publications
                    .deliveries
                    .values()
                    .filter_map(|d| match d {
                        Delivery::Asked { deadline, .. } | Delivery::Grace(deadline) => {
                            Some(*deadline)
                        }
                        _ => None,
                    }),
            )
            .chain(
                self.editor_publications
                    .exits
                    .values()
                    .filter_map(|e| e.deadline),
            )
            .chain(
                self.editor_publications
                    .missing_room_sources
                    .values()
                    .copied(),
            )
            .min()
    }
    fn editor_merge(&self, path: &str, base: &str, target: &str, buffer: &str) -> Merged {
        let v = |source| Version { path, source };
        merge_records(
            v(base),
            v(target),
            v(buffer),
            &*self.layer.catalog().unwrap_or_else(|| self.catalog.clone()),
        )
    }
    fn ask(
        &mut self,
        path: &str,
        session: SessionId,
        mutation: Option<B16>,
        base: String,
        logical: String,
        target: String,
    ) -> Result<Option<mdbn_core::plan::admission::RecordWriteTooLarge>, StoreError> {
        let key = path_key(path);
        if let Some(row) = self.editor_publications.paths.get(&key)
            && row.room_file.is_some()
            && row.pieces(&base).1 != row.pieces(&target).1
        {
            self.editor_publications
                .deliveries
                .insert(key, Delivery::Overlap);
            return Ok(None);
        }
        let admission = self.record_write_admission();
        if let Err(error) = admission
            .check_source(&logical)
            .and_then(|()| admission.check_source(&target))
        {
            self.editor_publications
                .deliveries
                .insert(key, Delivery::Failed);
            return Ok(Some(error));
        }
        if let Some(m) = mutation
            && let Some(mut row) = self.editor_row(path).cloned()
            && let Some(step) = row.steps.iter_mut().find(|s| s.mutation == m)
            && (step.expected.as_ref() != Some(&target) || step.target.as_ref() != Some(&logical))
        {
            step.expected = Some(target.clone());
            step.target = Some(logical.clone());
            self.commit_editor(Tx {
                editor_writes_put: vec![row],
                ..Tx::default()
            })?;
        }
        let id = CallbackId(self.editor_publications.next);
        self.editor_publications.next += 1;
        let deadline = mutation
            .and_then(|m| match self.editor_publications.outcomes.get(&m) {
                Some(EditorOutcome::Pending { deadline, .. }) => Some(*deadline),
                _ => None,
            })
            .unwrap_or_else(|| self.now().saturating_add(PUBLISH_WAIT_MS));
        self.pushes.push((
            session,
            Push::FenceApply {
                id,
                apply: FenceApply {
                    path: path.into(),
                    base: sha256(base.as_bytes()),
                    expected: sha256(target.as_bytes()),
                    edits: vec![(0, base.chars().count() as u64, target.clone())],
                },
            },
        ));
        self.editor_publications.deliveries.insert(
            key,
            Delivery::Asked {
                session,
                id,
                deadline,
                mutation,
                base,
                logical,
                target,
            },
        );
        Ok(None)
    }
    fn deliver(&mut self, path: &str) -> Result<(), StoreError> {
        let Some(session) = self.owner(path) else {
            return Ok(());
        };
        let Some((id, wanted)) = self.wanted(path)? else {
            return Ok(());
        };
        if self.store.hold(&id)?.is_some() {
            return Ok(());
        }
        let key = path_key(path);
        let Some(row) = self.editor_row(path) else {
            return Ok(());
        };
        let Some(disk) = &row.disk else { return Ok(()) };
        let mutation = row.steps.last().map(|s| s.mutation);
        let delivery = self.editor_publications.deliveries.get(&key);

        if row.acknowledged.is_some() || delivery.is_some() {
            return Ok(());
        }
        let wanted = if row.room_file.is_some() {
            let Some(target) = row.with_body(&wanted, row.pieces(disk).1) else {
                return Ok(());
            };
            if target == *disk {
                return Ok(());
            }
            target
        } else {
            wanted
        };
        if let Some(e) = self.ask(
            path,
            session,
            mutation,
            disk.clone(),
            wanted.clone(),
            wanted,
        )? {
            self.record_admission_incident(e);
        }
        Ok(())
    }
    pub(super) fn editor_file_lost_text(&mut self, path: &str) -> Result<(), StoreError> {
        if !self.relevant(path) || self.unverified_editor_file(path) {
            return Ok(());
        }
        let mut row = self
            .editor_row(path)
            .cloned()
            .unwrap_or_else(|| EditorWrite {
                path: path.into(),
                room_file: None,
                disk: None,
                acknowledged: None,
                steps: Vec::new(),
            });
        row.disk = None;
        self.commit_editor(Tx {
            editor_writes_put: vec![row],
            ..Tx::default()
        })?;
        if self.owner(path).is_some() {
            self.abandon_delivery(&path_key(path));
        }
        Ok(())
    }
    pub(super) fn unverified_editor_file(&self, path: &str) -> bool {
        self.editor_row(path).is_some_and(|r| r.disk.is_none())
    }
    /// The only transition out of an unverified base. The file index also
    /// advances on acknowledgement of ordinary ingest, including a hold.
    pub(super) fn verify_editor_base(&mut self, path: &str) -> Result<bool, StoreError> {
        if self.reclaiming_room_file(path) {
            return Ok(false);
        }
        if !self.unverified_editor_file(path) {
            return Ok(true);
        }
        let file = self.store.editor_file_base(path)?;
        self.accept_editor_file_base(path, file)
    }

    fn accept_editor_file_base(&mut self, path: &str, file: FileBase) -> Result<bool, StoreError> {
        let file = file.verified(self.store.disk_revision(path)?);
        let id = self.read_holder_at(path)?;
        match file {
            FileBase::Unverified => return Ok(false),
            FileBase::Text(text) => {
                if let Some(id) = id
                    && self.store.hold(&id)?.is_none()
                {
                    self.ingest_editor_save(id, path, &text, None)?;
                } else {
                    let row = self.editor_row(path).unwrap().clone();
                    let row = self.observe_editor_text(row, &text, sha256(text.as_bytes()))?;
                    self.commit_editor(Tx {
                        editor_writes_put: vec![row],
                        ..Tx::default()
                    })?;
                }
            }
            FileBase::Absent if id.is_none() => self.finish_editor_file(path, None, true, true)?,
            FileBase::Absent => {
                // The source claim ends. The wanted record now needs an
                // ordinary conditional create; its receipt waits for that file.
                let mut tx = Tx::default();
                Self::end_editor_file(&mut tx, path_key(path), true);
                self.commit_editor(tx)?;
            }
        }
        if let Some(id) = id {
            let shown = self.store.disk_revision(path)?.map(|rev| Shown {
                path: path.into(),
                rev,
            });
            self.before.insert(DiskKey::Record(id), shown);
        }
        Ok(true)
    }
    pub(super) fn wait_for_editor_base(&mut self, path: &str) -> Result<bool, StoreError> {
        if self.verify_editor_base(path)? {
            return Ok(false);
        }
        let obs = self.store.observe_editor_file(path)?;
        if !obs.is_empty() {
            self.ingest(obs);
        }
        Ok(true)
    }
    fn wait_for_file(&mut self, path: &str) -> Result<(), StoreError> {
        self.editor_publications
            .deliveries
            .insert(path_key(path), Delivery::Overlap);
        let observed = self.store.observe_editor_file(path)?;
        if !observed.is_empty() {
            self.ingest(observed);
        }
        Ok(())
    }
    /// Called at file publication even for view changes without a mutation, such
    /// as rolling back a rejected pending batch.
    pub(super) fn guard_editor_text(
        &mut self,
        path: &str,
        wanted: &str,
    ) -> Result<bool, StoreError> {
        let row = self.editor_row(path);
        if row.is_some_and(|row| row.room_file.is_some()) {
            if !self.editor_file_in_grace(path)
                && let Some(id) = self.read_holder_at(path)?
            {
                if self.bound_room(path, id) {
                    self.deliver(path)?;
                } else if !self.editor_publications.exits.contains_key(&path_key(path)) {
                    self.resume_room_file(path)?;
                }
            }
            return Ok(true);
        }
        if (row.is_none() && self.owner(path).is_none())
            || self.record_write_admission().check_source(wanted).is_err()
        {
            return Ok(false);
        }
        let key = path_key(path);
        if row.is_none() {
            let base = self.known_disk(path)?;
            let absent = base == FileBase::Absent;
            let Some(row) = base.obligation(path, Some(sha256(wanted.as_bytes()))) else {
                return Ok(!absent);
            };
            self.commit_editor(Tx {
                editor_writes_put: vec![row],
                ..Tx::default()
            })?;
        }
        if self.wait_for_editor_base(path)? {
            return Ok(true);
        }
        if let Some(Delivery::Released(target)) = self.editor_publications.deliveries.get(&key) {
            if target == wanted || self.owner(path).is_none() {
                return Ok(false);
            }
            self.editor_publications.deliveries.remove(&key);
        }
        if self.editor_row(path).is_some_and(|r| {
            r.disk.as_deref() == Some(wanted) && r.steps.is_empty() && r.acknowledged.is_none()
        }) {
            let mut tx = Tx::default();
            Self::end_editor_file(&mut tx, key, false);
            self.commit_editor(tx)?;
            return Ok(true);
        }
        self.deliver(path)?;
        Ok(true)
    }
    pub(super) fn answer_editor(
        &mut self,
        session: SessionId,
        id: CallbackId,
        result: FenceResult,
    ) -> ApiResult<()> {
        self.host_only(session)?;
        let key = self
            .editor_publications
            .deliveries
            .iter()
            .find_map(|(p, d)| {
                matches!(d,Delivery::Asked{session:s,id:i,..} if *s==session && *i==id)
                    .then(|| p.clone())
            })
            .ok_or_else(|| ErrorCode::InvalidRequest.err("unknown editor callback"))?;
        if matches!(self.editor_publications.deliveries.get(&key),Some(Delivery::Asked{deadline,..}) if *deadline<=self.now())
        {
            self.expire_editor_writes(self.now()).map_err(store_err)?;
            return Err(ErrorCode::InvalidRequest.err("expired editor callback"));
        }
        let Some(Delivery::Asked {
            mutation,
            base,
            logical,
            target,
            ..
        }) = self.editor_publications.deliveries.remove(&key)
        else {
            unreachable!()
        };
        let Some(row) = self.editor_publications.paths.get(&key) else {
            return Err(ErrorCode::InvalidRequest.err("settled editor callback"));
        };
        let path = row.path.clone();
        match result {
            FenceResult::Failed => {
                self.editor_publications
                    .deliveries
                    .insert(key, Delivery::Failed);
            }
            FenceResult::Applied => {
                let mut row = row.clone();
                let already_on_disk = row.disk.as_ref() == Some(&target);
                row.acknowledged = Some(crate::store::AcknowledgedBuffer {
                    logical,
                    buffer: sha256(target.as_bytes()),
                });
                self.commit_editor(Tx {
                    editor_writes_put: vec![row],
                    ..Tx::default()
                })
                .map_err(store_err)?;
                // The buffer has changed, so a clean report from before it says
                // nothing about this acknowledgement.
                if let Some(claim) = self
                    .sessions
                    .get_mut(&session)
                    .and_then(|s| s.editors.as_mut()?.get_mut(&key))
                {
                    claim.clean_buffer = None;
                }
                if already_on_disk {
                    // A retry can acknowledge text the editor already saved. A
                    // no-op buffer transaction need not schedule another save.
                    let observed = self.store.observe_editor_file(&path).map_err(store_err)?;
                    self.ingest(observed);
                }
            }
            FenceResult::NotOpen => {
                let Some((record, wanted)) = self.wanted(&path).map_err(store_err)? else {
                    return Err(ErrorCode::InvalidRequest.err("removed editor path"));
                };
                if row.room_file.is_some() {
                    let Some(disk) = row.disk.clone() else {
                        return Ok(());
                    };
                    if row.with_body(&wanted, row.pieces(&disk).1).as_ref() != Some(&logical) {
                        return self.deliver(&path).map_err(store_err);
                    }
                    // The permission releases this header once, against the known
                    // bytes. A failed condition leaves the ordinary save proof due.
                    self.editor_publications
                        .deliveries
                        .insert(key, Delivery::Failed);
                    self.conditional_header(record, &path, &disk, logical)
                        .map_err(store_err)?;
                } else if logical == wanted {
                    self.release_to_file(&path).map_err(store_err)?;
                } else {
                    self.deliver(&path).map_err(store_err)?;
                }
            }
            FenceResult::BufferChanged(buffer) => {
                self.editor_publications
                    .deliveries
                    .insert(key.clone(), Delivery::Failed);
                self.record_write_admission()
                    .check_source(&buffer)
                    .map_err(super::record_admission::record_too_large)?;
                let merge = self.editor_merge(&path, &base, &target, &buffer);
                if merge.conflicts.is_empty() {
                    if let Some(e) = self
                        .ask(&path, session, mutation, buffer, logical, merge.document)
                        .map_err(store_err)?
                    {
                        return Err(super::record_admission::record_too_large(e));
                    }
                } else {
                    self.wait_for_file(&path).map_err(store_err)?;
                }
            }
        }
        Ok(())
    }
    /// Compare the entire verified predecessor before writing a header target.
    /// Only a different live read can advance a failed conditional delivery.
    fn conditional_header(
        &mut self,
        id: B16,
        path: &str,
        base: &str,
        target: String,
    ) -> Result<(), StoreError> {
        self.store.commit(Tx {
            publish: vec![crate::store::Publish::Write {
                id: Some(id),
                path: path.into(),
                expect: crate::store::Expect::Revision(sha256(base.as_bytes())),
                content: crate::store::Content::Text(target),
            }],
            ..Tx::default()
        })?;
        let read = self.store.observe_editor_file(path)?;
        if read
            .iter()
            .any(|o| !matches!(&o.now,Some(Observed::Text(s)) if s==base))
        {
            self.try_ingest(read)?;
        } else {
            for o in read {
                self.store.release_disk_observation(o.token)?;
            }
        }
        Ok(())
    }
    fn release_to_file(&mut self, path: &str) -> Result<(), StoreError> {
        let Some((id, wanted)) = self.wanted(path)? else {
            return Ok(());
        };
        if let Some(row) = self.editor_row(path)
            && row.acknowledged.is_some()
        {
            let mut row = row.clone();
            row.acknowledged = None;
            self.commit_editor(Tx {
                editor_writes_put: vec![row],
                ..Tx::default()
            })?;
        }
        self.editor_publications
            .deliveries
            .insert(path_key(path), Delivery::Released(wanted));
        let obs = self.store.observe_editor_file(path)?;
        self.before
            .insert(DiskKey::Record(id), self.editor_shown(path));
        if !obs.is_empty() {
            self.ingest(obs);
        } else {
            self.materialize()?;
        }
        Ok(())
    }
    pub(super) fn expire_editor_writes(&mut self, now: i64) -> Result<(), StoreError> {
        self.expire_room_moves(now)?;
        let expired: BTreeSet<_> = self
            .editor_publications
            .outcomes
            .iter()
            .filter_map(|(m, o)| {
                matches!(o,EditorOutcome::Pending{deadline,..} if *deadline<=now).then_some(*m)
            })
            .collect();
        let mut tx = Tx::default();
        for m in &expired {
            tx.editor_outcomes_put
                .push((*m, EditorOutcome::NotPublished));
        }
        let wake: Vec<_> = self
            .editor_publications
            .deliveries
            .iter()
            .filter_map(|(k, d)| match d {
                Delivery::Grace(t) if *t <= now => Some((k.clone(), true)),
                Delivery::Asked { deadline, .. } if *deadline <= now => Some((k.clone(), false)),
                _ => None,
            })
            .collect();
        if !expired.is_empty() {
            self.commit_editor(tx)?;
        }
        for (key, release) in wake {
            let expired_room = release && self.room_file_row(&key).is_some();
            self.abandon_delivery(&key);
            if expired_room {
                self.editor_publications
                    .exits
                    .insert(key.clone(), RoomExit::default());
            }
            if let Some(row) = self.editor_publications.paths.get(&key) {
                let path = row.path.clone();
                if expired_room {
                    self.resume_room_file(&path)?;
                } else if release {
                    self.release_to_file(&path)?;
                } else if row.steps.is_empty() {
                    self.editor_publications
                        .deliveries
                        .insert(key, Delivery::Failed);
                } else {
                    self.deliver(&path)?;
                }
            }
        }
        let due: Vec<_> = self
            .editor_publications
            .exits
            .iter_mut()
            .filter_map(|(key, exit)| {
                if exit.deadline.is_some_and(|d| d <= now) {
                    exit.deadline = None;
                    Some(key.clone())
                } else {
                    None
                }
            })
            .collect();
        for key in due {
            if let Some(row) = self.editor_row(&key) {
                self.resume_room_file(&row.path.clone())?;
            }
        }
        Ok(())
    }
    /// Only paths which currently own an obligation or a tracked sibling wait
    /// need additional verification. Ordinary batches retain no document copy.
    pub(super) fn editor_file_targets(
        &self,
        op: &crate::store::Publish,
    ) -> Vec<(String, Option<mdbn_wire::common::Hash>)> {
        use crate::store::{Content, Expect, Publish};
        let mut targets = Vec::new();
        let mut add = |p: &str, h: Option<mdbn_wire::common::Hash>| {
            if self.relevant(p) || !self.waiting_on_path(p).is_empty() {
                targets.push((p.to_owned(), h));
            }
        };
        let rev = |content: &Content| match content {
            Content::Text(t) => sha256(t.as_bytes()),
            Content::Blob(h) => *h,
        };
        match op {
            Publish::Delete { path, .. } => add(path, None),
            Publish::Write { path, content, .. } => add(path, Some(rev(content))),
            Publish::Move {
                from,
                to,
                expect,
                content,
                ..
            } => {
                add(from, None);
                let revision = content.as_ref().map(rev).or(match expect {
                    Expect::Revision(h) => Some(*h),
                    Expect::Absent => None,
                });
                add(to, revision);
            }
        }
        targets
    }

    pub(super) fn finish_editor_publication(
        &mut self,
        key: &DiskKey,
        targets: &[(String, Option<mdbn_wire::common::Hash>)],
        state: PublishState,
    ) -> Result<(), StoreError> {
        use crate::store::Provenance;
        for (path, expected) in targets {
            let known = self.store.disk_revision(path)?;
            let indexed = state == PublishState::Published && known == *expected;
            let mut observations = if indexed {
                Vec::new()
            } else {
                self.store.observe_editor_file(path)?
            };
            let proof = observations.iter().find(|o| {
                o.path == *path
                    && !o.from_replaced_file
                    && o.provenance == Provenance::Normal
                    && o.moved_from.is_none()
                    && if let Some(row) = self.editor_row(path) {
                        row.observation_base(o, known).is_some()
                    } else {
                        o.base == known
                    }
            });
            let text = proof.and_then(|o| match &o.now {
                Some(Observed::Text(s)) => Some(s.as_str()),
                _ => None,
            });
            let shown = indexed
                || proof.is_some_and(|o| match &o.now {
                    Some(Observed::Text(s)) => Some(sha256(s.as_bytes())) == *expected,
                    None => expected.is_none(),
                    _ => false,
                });
            // A rejected unlink can expose the saved room body after a header
            // answer. Offer it against deletion while its original ID is known.
            let held = if expected.is_none()
                && let (DiskKey::Record(id), Some(o), Some(file)) = (key, proof, text)
                && self.room_file_row(path).is_some()
                && self.store.record(id)?.is_none()
            {
                self.hold_unknown(
                    Some(*id),
                    o,
                    file,
                    mdbn_wire::client::HoldReason::DeletedElsewhere,
                )?;
                Some(o.token)
            } else {
                None
            };
            self.finish_editor_file(path, text, shown, expected.is_none())?;
            if let Some(token) = held {
                observations.retain(|o| o.token != token);
            }
            if shown
                && expected.is_some()
                && let DiskKey::Record(id) = key
            {
                self.bind_current_room_file(path, *id)?;
            }
            if !observations.is_empty() {
                self.ingest(observations);
            }
        }
        Ok(())
    }
    pub(super) fn end_observed_absence(&mut self, path: &str) -> Result<(), StoreError> {
        if !self.relevant(path) || self.store.disk_revision(path)?.is_some() {
            return Ok(());
        }
        // An outside unlink has already changed the file. When its document
        // operation conflicts, the pending result will establish the hold.
        // After a peer rename the room row still identifies the unlinked
        // file. Its new name must wait for that same operation's result.
        let mut tx = Tx::default();
        let room = self
            .room_file_row(path)
            .map(|r| r.room_file.as_ref().unwrap().record);
        if let Some(id) = self.read_holder_at(path)?.or(room) {
            self.before.remove(&DiskKey::Record(id));
            if room == Some(id) {
                // The same unlink also settles an unverified room destination that is still absent.
                for row in self
                    .room_rows_for_record(id)
                    .filter(|r| r.path != path && r.disk.is_none())
                {
                    if self.store.editor_file_base(&row.path)? == FileBase::Absent {
                        self.retire_room_source(&mut tx, &row.path);
                    }
                }
            }
        }
        Self::end_editor_file(&mut tx, path_key(path), true);
        self.commit_editor(tx)
    }
    pub(super) fn end_editor_file(tx: &mut Tx, key: String, end_claim: bool) {
        tx.editor_writes_put.retain(|r| path_key(&r.path) != key);
        tx.editor_writes_del.push((key, end_claim));
    }
    /// Commit the verified outcome of an ordinary publication at this path,
    /// including ordinary siblings of mutations which used the fence.
    pub(super) fn finish_editor_file(
        &mut self,
        path: &str,
        file: Option<&str>,
        shown: bool,
        absent: bool,
    ) -> Result<(), StoreError> {
        let waits = self.waiting_on_path(path);
        let row = self.editor_row(path).cloned();
        if waits.is_empty() && row.is_none() && !(shown && absent && self.owner(path).is_some()) {
            return Ok(());
        }
        let mut tx = Tx::default();
        let mut proved = BTreeSet::new();
        if let Some(mut row) = row {
            let count = if shown {
                row.steps.len()
            } else {
                file.map_or(0, |text| row.published_prefix(Some(text)))
            };
            for step in row.steps.drain(..count) {
                proved.insert(step.mutation);
                self.complete_key(&mut tx, step.mutation, path, true);
            }
            if !shown {
                // Failed publication keeps its disk base for ordinary ingest of the actual edit.
                row.steps.clear();
                tx.editor_writes_put.push(row);
            }
        }
        for m in waits {
            if !proved.contains(&m) {
                self.complete_key(&mut tx, m, path, shown);
            }
        }
        if shown || (absent && self.room_file_row(path).is_some()) {
            Self::end_editor_file(&mut tx, path_key(path), absent);
        }
        self.commit_editor(tx)
    }
    /// Attribute a live edit independently of which receipt prefix the read proves.
    fn editor_save_base<'a>(
        &self,
        path: &str,
        row: &'a EditorWrite,
        saved: &'a str,
        hash: Hash,
        prefix: usize,
    ) -> &'a str {
        let disk = row.file_part(row.disk.as_deref().unwrap_or(saved));
        let saved = row.file_part(saved);
        if let Some(ack) = &row.acknowledged
            && ack.buffer == hash
        {
            return row.file_part(&ack.logical);
        }
        if saved == disk {
            return disk;
        }
        let Some(ack) = &row.acknowledged else {
            return row.steps[..prefix]
                .last()
                .and_then(|s| s.target.as_deref())
                .map(|s| row.file_part(s))
                .unwrap_or(disk);
        };
        let delivered = row.file_part(&ack.logical);
        let merge = self.editor_merge(path, disk, delivered, saved);
        if merge.conflicts.is_empty() && merge.document == saved {
            return delivered;
        }

        let (old_head, old_body) = row.pieces(disk);
        let (head, body) = row.pieces(saved);
        let (new_head, new_body) = row.pieces(delivered);
        let pieces = [(old_head, head, new_head), (old_body, body, new_body)];
        if !pieces
            .iter()
            .any(|(old, current, new)| old != new && current == new)
        {
            return disk;
        }
        if pieces
            .iter()
            .any(|(old, current, new)| old != new && current == old)
        {
            // A mixed save still owes the old piece. It adds no external edit.
            return saved;
        }
        delivered
    }
    /// A normal live read of the known file. A new base has already gone
    /// through ordinary ingest; its bytes establish the base without another edit.
    pub(super) fn ingest_editor_save(
        &mut self,
        id: B16,
        path: &str,
        text: &str,
        token: Option<crate::store::ObservationId>,
    ) -> Result<bool, StoreError> {
        let Some(row) = self.editor_row(path) else {
            return Ok(false);
        };
        let Some((owner, target)) = self.wanted(path)? else {
            return Ok(false);
        };
        if owner != id || row.room_file.as_ref().is_some_and(|room| room.record != id) {
            return Ok(false);
        }
        let mut row = row.clone();
        let bound = row.room_file.is_some() && self.bound_room(path, id);
        if !bound && row.room_file.is_some() {
            return self.reconcile_room_save(id, row, text, token);
        }
        let observed = sha256(text.as_bytes());
        let mut token = token;
        let mut edit_body = None;
        let file = text;
        // An optimistic local update can still be rejected. Only an actual save
        // of the confirmed body advances that piece of the durable file base.
        let known = if bound {
            let Some(confirmed) = self.store.record(&id)? else {
                return Ok(false);
            };
            let body = row.pieces(&confirmed.doc).1;
            edit_body = Some(body.to_owned());
            let known_changed = row.disk.as_deref() != Some(file);
            if row.observe_room_body(
                file,
                body,
                known_changed,
                self.clean_room_file(path, observed),
            ) {
                Cow::Borrowed(file)
            } else {
                let known_body = row.disk.as_deref().map(|d| row.pieces(d).1).unwrap_or(body);
                let Some(projected) = row.with_body(file, known_body) else {
                    if let Some(t) = token {
                        self.store.release_disk_observation(t)?;
                    }
                    return Ok(true);
                };
                Cow::Owned(projected)
            }
        } else {
            Cow::Borrowed(file)
        };
        let disk = row.file_part(row.disk.as_deref().unwrap_or(file));
        let key = path_key(path);
        let prefix = row.published_prefix(Some(file));
        let delivered = row.acknowledged.as_ref();
        let base = self.editor_save_base(path, &row, file, observed, prefix);
        let text = row.file_part(file);
        let target = row.file_part(&target);
        // Core accounts for a concurrent edit which takes the file past the
        // target. Capture only that edit, based on the target it actually shows.
        let (shown, edit, clean) = if base == text {
            (text == target, None, true)
        } else {
            let merge = self.editor_merge(path, base, target, text);
            let clean = merge.conflicts.is_empty();
            if clean && merge.document == text {
                (true, (text != target).then(|| target.to_owned()), true)
            } else {
                (
                    false,
                    (!clean || merge.document != target).then(|| base.to_owned()),
                    clean,
                )
            }
        };
        let edit = if let Some(base) = edit {
            if bound && self.host_is_viewer() {
                return Ok(false);
            }
            if let Some(body) = edit_body {
                let (Some(base), Some(new)) =
                    (row.with_body(&base, &body), row.with_body(text, &body))
                else {
                    if let Some(t) = token {
                        self.store.release_disk_observation(t)?;
                    }
                    return Ok(true);
                };
                Some((base, new))
            } else {
                Some((base, text.to_owned()))
            }
        } else {
            None
        };
        if matches!(known, Cow::Owned(_))
            && row.disk.is_some()
            && let Some(t) = token.take()
        {
            self.store.release_disk_observation(t)?;
        }
        let new_observation = disk != text || prefix > 0;
        if delivered.is_some_and(|ack| {
            ack.buffer == observed || (text != disk && base == row.file_part(&ack.logical))
        }) {
            row.acknowledged = None;
        }
        let mut tx = Tx::default();
        let through = if shown && !bound {
            row.steps.len()
        } else if shown {
            row.steps
                .iter()
                .position(|step| step.changed[1])
                .unwrap_or(row.steps.len())
        } else {
            prefix
        };
        for step in row.steps.drain(..through) {
            self.complete_key(&mut tx, step.mutation, path, true);
        }
        let row = self.observe_editor_text(row, &known, observed)?;
        let end = !bound
            && shown
            && (row.acknowledged.is_none()
                || matches!(
                    self.editor_publications.deliveries.get(&key),
                    Some(Delivery::Released(_))
                ));
        if end {
            Self::end_editor_file(&mut tx, key.clone(), false);
        } else if !bound || self.editor_row(path) != Some(&row) {
            tx.editor_writes_put.push(row);
        }
        self.before.insert(
            DiskKey::Record(id),
            Some(Shown {
                path: path.to_owned(),
                rev: match known {
                    Cow::Borrowed(_) => observed,
                    Cow::Owned(_) => sha256(known.as_bytes()),
                },
            }),
        );
        if let Some((base, new)) = edit {
            let version = |doc: String| DocVersion {
                path: path.to_owned(),
                doc: Text::Inline(doc),
            };
            let op = Op::Document(Document {
                id,
                base: Some(version(base)),
                new: Some(version(new)),
                if_revision: None,
            });
            let m = self.capture(vec![op], mdbn_wire::intent::Source::External);
            self.queue_mutation_inner(m, token.into_iter().collect(), None, false, tx)?;
        } else if token.is_some()
            || !tx.editor_writes_put.is_empty()
            || !tx.editor_writes_del.is_empty()
            || !tx.editor_outcomes_put.is_empty()
        {
            tx.ack_observations.extend(token);
            self.commit_editor(tx)?;
        }
        if !end && clean {
            if matches!(
                self.editor_publications.deliveries.get(&key),
                Some(Delivery::Failed)
            ) && (!bound || new_observation)
                || (new_observation
                    && matches!(
                        self.editor_publications.deliveries.get(&key),
                        Some(Delivery::Overlap)
                    ))
            {
                self.abandon_delivery(&key);
            }
            self.deliver(path)?;
        }
        self.push_published();
        Ok(true)
    }
}

#[cfg(test)]
thread_local! { static STAGED_EDITOR_ROW_VISITS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

#[cfg(test)]
impl<S: Store> Replica<S> {
    pub(crate) fn count_staged_editor_row_visits(&self, effects: &[Effect]) -> usize {
        let mut tx = Tx::default();
        STAGED_EDITOR_ROW_VISITS.with(|n| n.set(0));
        self.stage_editor_writes(&mut tx, effects, B16([220; 16]))
            .unwrap();
        assert_eq!(tx.editor_writes_put.len(), effects.len());
        STAGED_EDITOR_ROW_VISITS.with(|n| n.get())
    }

    pub(crate) fn deliver_entry_for_unbound_record(&mut self, id: B16, path: &str) {
        assert!(self.room_rows_for_record(id).next().is_none());
        assert!(!self.wait_for_room_move(id, path).unwrap());
        self.room_entry_delivered(id, None, true).unwrap();
    }
}

#[cfg(feature = "test-fixtures")]
std::thread_local! {
    static ROOM_INDEX_CHECKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static EDITOR_PATH_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
