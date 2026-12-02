//! File obligations are keyed by path. Receipt lifetimes and editor sessions
//! are independent of how long the file takes to reach the local view.
use super::disk::{DiskKey, PUBLISH_WAIT_MS, Shown};
use super::{Replica, submit::store_err};
use crate::api::{ApiResult, CallbackId, ErrorCode, FenceApply, FenceResult, Push, SessionId};
use crate::store::{
    EditorOutcome, EditorTarget, EditorWrite, Observation, Observed, Store, StoreError, Tx,
};
use mdbn_core::{
    merge::{Merged, Version, merge_records},
    paths::path_key,
};
use mdbn_wire::{
    client::PublishState,
    common::{B16, Text},
    entry::Effect,
    hash::sha256,
    intent::{DocVersion, Document, Op},
};
use std::collections::{BTreeMap, BTreeSet};

const RECLAIM_MS: i64 = 5_000;
#[derive(Default)]
pub(crate) struct EditorPublications {
    paths: BTreeMap<String, EditorWrite>,
    outcomes: BTreeMap<B16, EditorOutcome>,
    deliveries: BTreeMap<String, Delivery>,
    next: u64,
}
enum Delivery {
    Asked {
        session: SessionId,
        id: CallbackId,
        deadline: i64,
        mutation: Option<B16>,
        base: String,
        target: String,
    },
    Applied {
        mutation: Option<B16>,
        buffer: String,
    },
    Wait,
    Grace(i64),
    Released(String),
}

/// Mirror only changes which the store has committed.
pub(super) struct EditorChanges {
    paths: Vec<EditorWrite>,
    removed: Vec<String>,
    outcomes: Vec<(B16, EditorOutcome)>,
    pruned: Vec<B16>,
}
impl EditorChanges {
    pub(super) fn from_tx(tx: &Tx) -> Self {
        Self {
            paths: tx.editor_writes_put.clone(),
            removed: tx.editor_writes_del.clone(),
            outcomes: tx.editor_outcomes_put.clone(),
            pruned: tx.editor_outcomes_del.clone(),
        }
    }
}

impl<S: Store> Replica<S> {
    fn owner(&self, path: &str) -> Option<SessionId> {
        let key = path_key(path);
        self.sessions
            .iter()
            .find_map(|(s, state)| state.editors.as_ref()?.contains_key(&key).then_some(*s))
    }
    pub(super) fn editor_row(&self, path: &str) -> Option<&EditorWrite> {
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
    fn known_disk(&self, path: &str) -> Result<Option<String>, StoreError> {
        if let Some(row) = self.editor_row(path) {
            return Ok(row.disk.clone());
        }
        let known = self.store.disk_revision(path)?;
        if let Some((_, doc)) = self.wanted(path)?
            && Some(sha256(doc.as_bytes())) == known
        {
            return Ok(Some(doc));
        }
        self.store.editor_file_text(path)
    }
    pub(super) fn relevant(&self, path: &str) -> bool {
        self.owner(path).is_some() || self.editor_row(path).is_some()
    }

    pub(super) fn remember_editor_writes(&mut self, changes: EditorChanges) {
        for key in changes.removed {
            self.editor_publications.paths.remove(&key);
        }
        for row in changes.paths {
            if row.steps.last().is_some_and(|s| s.target.is_none()) {
                self.end_editor_claim(&row.path);
            }
            self.editor_publications
                .paths
                .insert(path_key(&row.path), row);
        }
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
    pub(super) fn editor_changes(&self, tx: &mut Tx) -> EditorChanges {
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
                    && !tx.editor_writes_del.contains(key)
                    && !tx
                        .editor_writes_put
                        .iter()
                        .any(|r| path_key(&r.path) == *key)
                {
                    tx.editor_writes_put.push(row.clone());
                }
            }
            for row in &mut tx.editor_writes_put {
                row.steps.retain(|s| !finished.contains(&s.mutation));
            }
        }
        EditorChanges::from_tx(tx)
    }
    fn commit_editor(&mut self, mut tx: Tx) -> Result<(), StoreError> {
        let changes = self.editor_changes(&mut tx);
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
    fn stage_target(
        &self,
        tx: &mut Tx,
        path: &str,
        target: Option<&str>,
        mutation: Option<B16>,
    ) -> Result<bool, StoreError> {
        if !self.relevant(path) {
            return Ok(false);
        }
        let prior = self.editor_row(path);
        let disk = self.known_disk(path)?;
        if prior.is_none() && disk.as_deref() == target {
            return Ok(false);
        }
        // There is no editor text to replace when the file is being created.
        if disk.is_none() && prior.is_none() {
            return Ok(false);
        }
        let mut row = prior.cloned().unwrap_or_else(|| EditorWrite {
            path: path.into(),
            disk,
            steps: Vec::new(),
        });
        if let Some(m) = mutation
            && !row.steps.iter().any(|s| s.mutation == m)
        {
            let before = self.wanted(path)?.map(|(_, t)| t);
            let step = EditorTarget {
                mutation: m,
                changed: row.changed(before.as_deref(), target),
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
        for (path, target) in targets {
            if !tx.ack_observations.is_empty() && target.is_some() {
                continue;
            }
            if self.stage_target(tx, &path, target, Some(m))? {
                tracked = true;
                if target.is_none() && !tx.ack_observations.is_empty() {
                    removed.push(path);
                }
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
            tx.editor_writes_put.retain(|r| path_key(&r.path) != key);
            tx.editor_writes_del.push(key);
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
            .map(|(k, p)| (k.clone(), (p, None)))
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
            let disk = self.known_disk(path)?;
            if disk.is_some() && disk.as_ref().map(|d| sha256(d.as_bytes())) != wanted {
                tx.editor_writes_put.push(EditorWrite {
                    path: path.clone(),
                    disk,
                    steps: Vec::new(),
                });
            }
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
        for (key, path) in self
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
            self.stage_target(tx, path, target.as_deref(), None)?;
        }
        Ok(())
    }

    pub(super) fn restore_editor_writes(&mut self) -> Result<(), StoreError> {
        if !self.store.has_files() || self.local_only() {
            return Ok(());
        }
        self.editor_publications.outcomes = self.store.editor_outcomes()?.into_iter().collect();
        let until = self.now().saturating_add(RECLAIM_MS);
        for row in self.store.editor_writes()? {
            let key = path_key(&row.path);
            let wanted = self.wanted(&row.path)?;
            let path = row.path.clone();
            self.editor_publications.paths.insert(key.clone(), row);
            if let Some((id, _)) = wanted {
                self.editor_publications
                    .deliveries
                    .insert(key, Delivery::Grace(until));
                self.before
                    .insert(DiskKey::Record(id), self.editor_shown(&path));
            } else if self.store.disk_revision(&path)?.is_none()
                || self.store.editor_file_text(&path)?.is_none()
            {
                self.finish_editor_file(&path, None, true)?;
            }
        }
        self.prune_editor_receipts()
    }
    pub(super) fn editor_shown(&self, path: &str) -> Option<Shown> {
        self.editor_row(path)?.disk.as_ref().map(|d| Shown {
            path: path.into(),
            rev: sha256(d.as_bytes()),
        })
    }
    pub(super) fn end_editor_claim(&mut self, path: &str) {
        let key = path_key(path);
        for state in self.sessions.values_mut() {
            if let Some(open) = &mut state.editors {
                open.remove(&key);
            }
        }
        self.abandon_delivery(&key);
    }

    fn abandon_delivery(&mut self, key: &str) {
        if let Some(Delivery::Asked { id, .. }) = self.editor_publications.deliveries.remove(key) {
            self.pushes
                .retain(|(_, p)| !matches!(p,Push::FenceApply{id:queued,..} if queued==&id));
        }
    }

    pub(super) fn editor_claim_ended(&mut self, key: &str) {
        self.abandon_delivery(key);
        if self.editor_publications.paths.contains_key(key) {
            let until = self.now().saturating_add(RECLAIM_MS);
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

    pub(super) fn editor_claim_started(&mut self, path: &str) -> Result<(), StoreError> {
        self.abandon_delivery(&path_key(path));
        self.deliver(path)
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
        target: String,
    ) {
        let key = path_key(path);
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
                target,
            },
        );
    }
    fn deliver(&mut self, path: &str) -> Result<(), StoreError> {
        let Some(session) = self.owner(path) else {
            return Ok(());
        };
        let Some((_, wanted)) = self.wanted(path)? else {
            return Ok(());
        };
        let key = path_key(path);
        let Some(mut row) = self.editor_row(path).cloned() else {
            return Ok(());
        };
        let Some(disk) = row.disk.as_deref() else {
            return Ok(());
        };
        let (index, base) = match self.editor_publications.deliveries.get(&key) {
            None => (0, disk.to_owned()),
            Some(Delivery::Applied { mutation, buffer }) => {
                if row.steps.is_empty() && buffer == &wanted {
                    return Ok(());
                }
                let next = mutation
                    .and_then(|m| row.steps.iter().position(|s| s.mutation == m))
                    .map_or(0, |i| i + 1);
                if next == row.steps.len() && !row.steps.is_empty() {
                    return Ok(());
                }
                (next, buffer.clone())
            }
            _ => return Ok(()),
        };
        let last = index + 1 == row.steps.len();
        let before = if index > 0 {
            row.steps[index - 1].target.clone()
        } else {
            row.disk.clone()
        };
        let mut mutation = None;
        let mut expected = wanted.clone();
        if let Some(step) = row.steps.get_mut(index) {
            mutation = Some(step.mutation);
            let Some(target) = &step.target else {
                return Ok(());
            };
            expected = step.expected.clone().unwrap_or_else(|| target.clone());
            let target_changed = last && *target != wanted;
            if target_changed {
                expected = self.editor_merge(path, target, &wanted, &expected).document;
                step.target = Some(wanted);
            }
            if let Some(before) = before
                && base != before
            {
                let merged = self.editor_merge(path, &before, &expected, &base);
                if !merged.conflicts.is_empty() {
                    return self.wait_for_file(path);
                }
                expected = merged.document;
            }
            if step.expected.as_ref() != Some(&expected) || target_changed {
                step.expected = Some(expected.clone());
                self.commit_editor(Tx {
                    editor_writes_put: vec![row],
                    ..Tx::default()
                })?;
            }
        }
        self.ask(path, session, mutation, base, expected);
        Ok(())
    }
    fn wait_for_file(&mut self, path: &str) -> Result<(), StoreError> {
        self.editor_publications
            .deliveries
            .insert(path_key(path), Delivery::Wait);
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
        if !self.relevant(path) {
            return Ok(false);
        }
        let key = path_key(path);
        if let Some(Delivery::Released(target)) = self.editor_publications.deliveries.get(&key) {
            if target == wanted || self.owner(path).is_none() {
                return Ok(false);
            }
            self.editor_publications.deliveries.remove(&key);
        }
        if self.editor_row(path).is_none() {
            let disk = self.known_disk(path)?;
            if disk.is_none() {
                return Ok(false);
            }
            if disk.as_deref() == Some(wanted) {
                return Ok(true);
            }
            self.commit_editor(Tx {
                editor_writes_put: vec![EditorWrite {
                    path: path.to_owned(),
                    disk,
                    steps: Vec::new(),
                }],
                ..Tx::default()
            })?;
        }
        if self
            .editor_row(path)
            .is_some_and(|r| r.disk.as_deref() == Some(wanted) && r.steps.is_empty())
        {
            self.commit_editor(Tx {
                editor_writes_del: vec![key],
                ..Tx::default()
            })?;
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
            target,
            ..
        }) = self.editor_publications.deliveries.remove(&key)
        else {
            unreachable!()
        };
        let Some(mut row) = self.editor_publications.paths.get(&key).cloned() else {
            return Err(ErrorCode::InvalidRequest.err("settled editor callback"));
        };
        let path = row.path.clone();
        if self.owner(&path) != Some(session)
            || mutation.is_some_and(|m| !row.steps.iter().any(|s| s.mutation == m))
        {
            self.deliver(&path).map_err(store_err)?;
            return Err(ErrorCode::InvalidRequest.err("stale editor callback"));
        }
        match result {
            FenceResult::Failed => {
                self.editor_publications
                    .deliveries
                    .insert(key, Delivery::Wait);
            }
            FenceResult::Applied => {
                self.editor_publications.deliveries.insert(
                    key,
                    Delivery::Applied {
                        mutation,
                        buffer: target,
                    },
                );
                self.deliver(&path).map_err(store_err)?;
            }
            FenceResult::NotOpen => {
                let Some((_, wanted)) = self.wanted(&path).map_err(store_err)? else {
                    return Err(ErrorCode::InvalidRequest.err("removed editor path"));
                };
                let requested = mutation
                    .and_then(|m| row.steps.iter().find(|s| s.mutation == m))
                    .and_then(|s| s.target.as_ref())
                    .unwrap_or(&target);
                if requested == &wanted {
                    self.release_to_file(&path).map_err(store_err)?;
                } else if let Some(disk) = row.disk {
                    // A release for the previous target cannot authorize a different write.
                    let latest = row
                        .steps
                        .last()
                        .filter(|s| s.target.as_ref() == Some(&wanted))
                        .map(|s| s.mutation);
                    self.ask(&path, session, latest, disk, wanted);
                }
            }
            FenceResult::BufferChanged(buffer) => {
                self.editor_publications
                    .deliveries
                    .insert(key.clone(), Delivery::Wait);
                let admit = |s: &str| {
                    self.record_write_admission()
                        .check_source(s)
                        .map_err(super::record_admission::record_too_large)
                };
                admit(&buffer)?;
                let merge = self.editor_merge(&path, &base, &target, &buffer);
                if merge.conflicts.is_empty() {
                    admit(&merge.document)?;
                    if let Some(step) = row.steps.iter_mut().find(|s| Some(s.mutation) == mutation)
                    {
                        step.expected = Some(merge.document.clone());
                        self.commit_editor(Tx {
                            editor_writes_put: vec![row],
                            ..Tx::default()
                        })
                        .map_err(store_err)?;
                    }
                    self.ask(&path, session, mutation, buffer, merge.document);
                } else {
                    self.wait_for_file(&path).map_err(store_err)?;
                }
            }
        }
        Ok(())
    }
    fn release_to_file(&mut self, path: &str) -> Result<(), StoreError> {
        let Some((id, wanted)) = self.wanted(path)? else {
            return Ok(());
        };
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
        if !expired.is_empty() {
            self.commit_editor(tx)?;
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
        for (key, release) in wake {
            self.abandon_delivery(&key);
            if let Some(row) = self.editor_publications.paths.get(&key) {
                let path = row.path.clone();
                if release {
                    self.release_to_file(&path)?;
                } else if row.steps.is_empty() {
                    self.editor_publications
                        .deliveries
                        .insert(key, Delivery::Wait);
                } else {
                    self.deliver(&path)?;
                }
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
        if self.editor_publications.paths.is_empty() && self.editor_publications.outcomes.is_empty()
        {
            return Vec::new();
        }
        let mut targets = Vec::new();
        let mut add = |p: &str, h: Option<mdbn_wire::common::Hash>| {
            if self.editor_row(p).is_some() || !self.waiting_on_path(p).is_empty() {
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
        targets: &[(String, Option<mdbn_wire::common::Hash>)],
        state: PublishState,
    ) -> Result<(), StoreError> {
        use crate::store::Provenance;
        for (path, expected) in targets {
            let known = self.store.disk_revision(path)?;
            if state == PublishState::Published && known == *expected {
                self.finish_editor_file(path, None, true)?;
                continue;
            }
            let observations = self.store.observe_editor_file(path)?;
            let proof = observations.iter().find(|o| {
                o.path == *path
                    && o.provenance == Provenance::Normal
                    && o.moved_from.is_none()
                    && o.base == known
            });
            let text = proof.and_then(|o| match &o.now {
                Some(Observed::Text(s)) => Some(s.as_str()),
                _ => None,
            });
            let shown = proof.is_some_and(|o| match &o.now {
                Some(Observed::Text(s)) => Some(sha256(s.as_bytes())) == *expected,
                None => expected.is_none(),
                _ => false,
            });
            self.finish_editor_file(path, text, shown)?;
            if !observations.is_empty() {
                self.ingest(observations);
            }
        }
        Ok(())
    }
    /// Commit the verified outcome of an ordinary publication at this path,
    /// including ordinary siblings of mutations which used the fence.
    pub(super) fn finish_editor_file(
        &mut self,
        path: &str,
        file: Option<&str>,
        shown: bool,
    ) -> Result<(), StoreError> {
        let waits = self.waiting_on_path(path);
        let row = self.editor_row(path).cloned();
        if waits.is_empty() && row.is_none() {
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
            if shown {
                tx.editor_writes_del.push(path_key(path));
            } else {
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
        self.commit_editor(tx)?;
        if shown {
            self.editor_publications.deliveries.remove(&path_key(path));
        }
        Ok(())
    }
    pub(super) fn ingest_editor_save(
        &mut self,
        id: B16,
        o: &Observation,
    ) -> Result<bool, StoreError> {
        let Some(mut row) = self.editor_row(&o.path).cloned() else {
            return Ok(false);
        };
        let Some(Observed::Text(text)) = &o.now else {
            return Ok(false);
        };
        if o.moved_from.is_some() {
            return Ok(false);
        }
        let Some((owner, target)) = self.wanted(&o.path)? else {
            return Ok(false);
        };
        if owner != id {
            return Ok(false);
        }
        let Some(disk) = row.disk.clone() else {
            return Ok(false);
        };
        let key = path_key(&o.path);
        let mut through = row.published_prefix(Some(text));
        let base = through
            .checked_sub(1)
            .and_then(|i| row.steps[i].target.as_deref())
            .unwrap_or(&disk);
        let merged = self.editor_merge(&o.path, base, &target, text);
        let exact = merged.conflicts.is_empty() && merged.document == *text;
        if exact {
            through = row.steps.len();
        }
        let released = matches!(
            self.editor_publications.deliveries.get(&key),
            Some(Delivery::Released(_))
        );
        let mut tx = Tx::default();
        let base = through
            .checked_sub(1)
            .and_then(|i| row.steps[i].target.clone())
            .unwrap_or(disk);
        let captured = merged.conflicts.is_empty() && merged.document == target;
        let change = text != &base && !(through == 0 && captured);
        let settled: Vec<_> = row.steps.drain(..through).map(|s| s.mutation).collect();
        for &m in &settled {
            self.complete_key(&mut tx, m, &o.path, true);
        }
        row.disk = Some(text.clone());
        if exact {
            tx.editor_writes_del.push(key.clone());
        } else {
            tx.editor_writes_put.push(row);
        }
        self.before.insert(
            DiskKey::Record(id),
            Some(Shown {
                path: o.path.clone(),
                rev: sha256(text.as_bytes()),
            }),
        );
        if change {
            let version = |doc: String| DocVersion {
                path: o.path.clone(),
                doc: Text::Inline(doc),
            };
            let op = Op::Document(Document {
                id,
                base: Some(version(base)),
                new: Some(version(text.clone())),
                if_revision: None,
            });
            let m = self.capture(vec![op], mdbn_wire::intent::Source::External);
            self.queue_mutation_inner(m, vec![o.token], None, false, tx)?;
        } else {
            tx.ack_observations.push(o.token);
            self.commit_editor(tx)?;
        }
        let reset = match self.editor_publications.deliveries.get(&key) {
            Some(Delivery::Applied {
                mutation: Some(m), ..
            }) => settled.contains(m),
            Some(Delivery::Wait) => through > 0 || change,
            Some(Delivery::Grace(_) | Delivery::Released(_)) => exact,
            _ => false,
        };
        if reset {
            self.editor_publications.deliveries.remove(&key);
        }
        if !released && !exact && merged.conflicts.is_empty() {
            self.deliver(&o.path)?;
        }
        self.push_published();
        Ok(true)
    }
}
