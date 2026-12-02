//! Editor-owned paths and durable publications awaiting a real read of the file.

use super::disk::{DiskKey, PUBLISH_WAIT_MS, Shown};
use super::{Replica, submit::store_err};
use crate::api::{ApiResult, CallbackId, ErrorCode, FenceApply, FenceResult, Push, SessionId};
use crate::store::{EditorTarget, EditorWrite, Observation, Observed, Store, StoreError, Tx};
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
        mutation: B16,
        base: String,
    },
    Applied(B16),
    Overlap,
    Failed,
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
        for row in self.store.editor_writes()? {
            for step in &row.steps {
                self.publish_waits.wait_for_key(
                    DiskKey::Record(row.id),
                    step.mutation,
                    step.deadline,
                );
            }
            if !row.steps.is_empty() {
                self.editor_publications
                    .deliveries
                    .insert(row.id, Delivery::Grace(until));
            }
            self.editor_publications.writes.insert(row.id, row);
        }
        Ok(())
    }

    /// The callback belongs to the holder that received it. Dropping a claim
    /// starts one grace period; repeated reports for other paths cannot extend it.
    pub(super) fn editor_claims_changed(&mut self) -> Result<(), StoreError> {
        let rows: Vec<_> = self
            .editor_publications
            .writes
            .values()
            .filter(|r| !r.steps.is_empty())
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
                Delivery::Grace(due) => Some(*due),
                _ => None,
            });
        let deadlines = self
            .editor_publications
            .writes
            .values()
            .flat_map(|r| r.steps.iter().map(|s| s.deadline));
        grace.chain(deadlines).min()
    }

    pub(super) fn editor_unpublished(&self, mutation: &B16) -> bool {
        self.editor_publications
            .writes
            .values()
            .any(|r| r.expired.iter().any(|(m, _)| m == mutation))
    }

    /// Stage the obligation in the capture/apply transaction, before the new view can survive a crash.
    pub(super) fn stage_editor_writes(&self, tx: &mut Tx, effects: &[Effect], mutation: B16) {
        if !self
            .sessions
            .values()
            .any(|s| s.editors.as_ref().is_some_and(|p| !p.is_empty()))
            && self.editor_publications.writes.is_empty()
        {
            return;
        }
        for effect in effects.iter().rev() {
            let Effect::PutRecord(r) = effect else {
                continue;
            };
            let Text::Inline(target) = &r.doc else {
                continue;
            };
            let active = self
                .editor_publications
                .writes
                .get(&r.id)
                .filter(|w| w.path == r.path);
            if self.editor_for(&r.path).is_none() && !active.is_some_and(|w| !w.steps.is_empty()) {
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
                expired: Vec::new(),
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
    }

    pub(super) fn remember_editor_writes(&mut self, rows: Vec<EditorWrite>) {
        for row in rows {
            if let Some(step) = row.steps.last() {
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
        if row.steps.is_empty() && row.expired.is_empty() {
            tx.editor_writes_del.push(row.id);
            self.store.commit(tx)?;
            self.editor_publications.writes.remove(&row.id);
        } else {
            tx.editor_writes_put.push(row.clone());
            self.store.commit(tx)?;
            self.editor_publications.writes.insert(row.id, row);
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
        if row.steps.is_empty() || path != Some(&row.path) {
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
        if base != step.before {
            let merge = self.editor_merge(&row.path, &step.before, &step.target, &base);
            if !merge.conflicts.is_empty() {
                self.wait_for_editor_save(id, &row.path)?;
                return Ok(true);
            }
            row.steps[next].expected = merge.document;
            self.persist_editor_row(row.clone(), Tx::default())?;
        }
        self.ask_editor(id, &row.path, &row.steps[next], base);
        Ok(true)
    }

    fn wait_for_editor_save(&mut self, id: B16, path: &str) -> Result<(), StoreError> {
        self.editor_publications
            .deliveries
            .insert(id, Delivery::Overlap);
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
                } if *s == session && *c == callback => Some((*id, *mutation, base.clone())),
                _ => None,
            })
            .ok_or_else(|| ErrorCode::InvalidRequest.err("unknown editor callback"))?;
        let mut row = self.editor_publications.writes[&id].clone();
        let step = row
            .steps
            .iter_mut()
            .find(|s| s.mutation == mutation)
            .ok_or_else(|| ErrorCode::InvalidRequest.err("settled editor callback"))?;
        if self.editor_for(&row.path).map(|p| p.0) != Some(session) || self.now() >= step.deadline {
            return Err(ErrorCode::InvalidRequest.err("expired editor callback"));
        }
        match result {
            FenceResult::Failed => {
                self.editor_publications
                    .deliveries
                    .insert(id, Delivery::Failed);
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
                self.record_write_admission()
                    .check_source(&buffer)
                    .map_err(super::record_admission::record_too_large)?;
                let merged = self.editor_merge(&row.path, &base, &step.expected, &buffer);
                if merged.conflicts.is_empty() {
                    step.expected = merged.document;
                    let step = step.clone();
                    let path = row.path.clone();
                    self.persist_editor_row(row, Tx::default())
                        .map_err(store_err)?;
                    self.ask_editor(id, &path, &step, buffer);
                } else {
                    self.wait_for_editor_save(id, &row.path)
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
        self.ingest(observed);
        Ok(())
    }

    pub(super) fn expire_editor_writes(&mut self, now: i64) -> Result<(), StoreError> {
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
        let ids: Vec<_> = self
            .editor_publications
            .writes
            .values()
            .filter(|row| row.steps.iter().any(|s| s.deadline <= now))
            .map(|row| row.id)
            .collect();
        for id in ids {
            let mut row = self.editor_publications.writes[&id].clone();
            if row.steps.iter().all(|s| s.deadline <= now) && self.store.hold(&id)?.is_none() {
                // The final obligation owns the pre-write file base. Hand a
                // divergent real file to ordinary ingest before discarding it.
                self.editor_publications
                    .deliveries
                    .insert(id, Delivery::Overlap);
                let observations = self.store.observe_editor_file(&row.path)?;
                self.ingest(observations);
            }
            row.steps.retain(|s| {
                if s.deadline > now {
                    return true;
                }
                row.expired.push((s.mutation, s.deadline));
                false
            });
            let current = match self.editor_publications.deliveries.get(&id) {
                Some(Delivery::Asked { mutation, .. } | Delivery::Applied(mutation)) => {
                    Some(*mutation)
                }
                _ => None,
            };
            if current.is_none_or(|m| !row.steps.iter().any(|s| s.mutation == m)) {
                self.editor_publications.deliveries.remove(&id);
            }
            if row.steps.is_empty() {
                row.base.clear();
            }
            let path = row.path.clone();
            self.persist_editor_row(row, Tx::default())?;
            self.editor_materializing(id, Some(&path))?;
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
        if let Some(Delivery::Applied(mutation)) = self.editor_publications.deliveries.get(&id)
            && let Some(index) = row.steps.iter().position(|step| step.mutation == *mutation)
            && through <= index
        {
            // A Properties save may change the same piece again. Use the actual
            // observation and original disk base to find the view ordinary ingest
            // would produce. An exact match can acknowledge the combined document.
            let merged = self.editor_merge(&row.path, &row.base, &row.steps[index].expected, text);
            if merged.conflicts.is_empty() && merged.document == *text {
                through = index + 1;
            }
        }
        let overlap = matches!(
            self.editor_publications.deliveries.get(&id),
            Some(Delivery::Overlap)
        );
        let ordinary = matches!(
            self.editor_publications.deliveries.get(&id),
            Some(Delivery::Ordinary)
        );
        if through == 0 && !ordinary && (!overlap || *text == row.base) {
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
        let key = DiskKey::Record(id);
        let mut tx = Tx::default();
        if text != base {
            let version = |s: &str| DocVersion {
                path: row.path.clone(),
                doc: Text::Inline(s.to_owned()),
            };
            self.before.insert(
                key.clone(),
                Some(Shown {
                    path: row.path.clone(),
                    rev: sha256(text.as_bytes()),
                }),
            );
            self.capture_external(
                vec![Op::Document(Document {
                    id,
                    base: Some(version(base)),
                    new: Some(version(text)),
                    if_revision: None,
                })],
                vec![o.token],
            )?;
        } else {
            tx.ack_observations.push(o.token);
        }
        if ordinary {
            let target = &row.steps.last().expect("outstanding editor write").target;
            let merged = self.editor_merge(&row.path, &row.base, target, text);
            if merged.conflicts.is_empty() && through < row.steps.len() {
                // The ordinary materializer owns these remaining waits and its
                // conditional write starts from the bytes we actually read.
                self.before.insert(
                    key,
                    Some(Shown {
                        path: row.path.clone(),
                        rev: sha256(text.as_bytes()),
                    }),
                );
                self.editor_publications.deliveries.remove(&id);
                row.steps.clear();
                row.base.clear();
                self.persist_editor_row(row, tx)?;
                return Ok(true);
            }
            if !merged.conflicts.is_empty() {
                self.editor_publications
                    .deliveries
                    .insert(id, Delivery::Overlap);
            }
        }
        let settled: Vec<_> = row.steps.drain(..through).map(|s| s.mutation).collect();
        if !settled.is_empty() {
            row.base.clone_from(text);
            let delivery_settled = match self.editor_publications.deliveries.get(&id) {
                Some(Delivery::Applied(m) | Delivery::Asked { mutation: m, .. }) => {
                    settled.contains(m)
                }
                _ => true,
            };
            if delivery_settled {
                self.editor_publications.deliveries.remove(&id);
            }
        }
        let path = row.path.clone();
        self.persist_editor_row(row, tx)?;
        for m in settled {
            self.publish_waits
                .resolve_editor(&key, m, PublishState::Published);
        }
        self.push_published();
        self.editor_materializing(id, Some(&path))?;
        Ok(true)
    }
}
