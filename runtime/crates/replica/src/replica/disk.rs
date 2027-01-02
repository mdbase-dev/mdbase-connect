//! The disk, for file-backed stores: publishing the local view, ingesting what users
//! and tools write, and holds (`log-entry.md` §4.4, `replica-client-api.md` §8.1).
//!
//! **Publishing.** Every change to the local view records what the view showed
//! before (`before`), then [`Replica::materialize`] turns before/after pairs into
//! conditional [`Publish`]es: each expects exactly the bytes the previous local view
//! put there. If the disk holds something else, the store reports a drift and observes
//! the path, and ingest takes it from there. Held records are never published.
//!
//! **Ingest.** An [`Observation`] becomes an `external` `document` mutation whose
//! `base` is what this replica last showed at that path and whose `new` is what is on
//! disk now. Unknown provenance (the store's bytes don't match anything this replica
//! showed) and suspect writes are held instead of ingested. Observations are
//! acknowledged in the same commit as the pending row they produce.
//!
//! **Holds.** An applied entry of our own external mutation that recorded a conflict
//! holds that record: the file keeps the user's bytes, later saves are collected into
//! the hold, and nothing propagates until a client resolves it.

mod resources;
pub use resources::{
    RESOURCE_INGEST_BYTES_LIMIT, RESOURCE_INGEST_DEFERRED, RESOURCE_INGEST_DOCUMENT_LIMIT,
    RESOURCE_INGEST_INVENTORY_LIMIT, RESOURCE_INGEST_OPS_LIMIT,
};

use std::collections::{BTreeMap, BTreeSet};

use mdbn_core::plan::{PlanOptions, Stage};
use mdbn_core::state::{PathHolder, StateView};
use mdbn_core::types::Catalog;
use mdbn_wire::client::{Hold, HoldReason, PublishState, Receipt, ReceiptState};
use mdbn_wire::common::{B16, B32, Hash, Text};
use mdbn_wire::intent::{DocVersion, Document, Level, Mutation, Op, OpClock, ResourcePut, Source};
use mdbn_wire::snapshot::TextOrBlob;

use super::{Replica, i64_meta};
use crate::api::{ApiResult, ErrorCode, HoldResolution, SessionId};
use crate::convert;
use crate::layer::LayerView;
use crate::plan::{StoreView, effect_keys, mutation_keys};
use crate::store::{
    Content, Drift, Expect, FileBase, Observation, ObservationId, Observed, Page, PendingRow,
    Provenance, Publish, Store, StoreError, Tx, meta_keys,
};

/// Native disk convenience only. Async hosts retain/poll the original future.
pub(super) fn finish_native<F: std::future::Future>(future: F) -> Option<F::Output> {
    let mut future = std::pin::pin!(future);
    match std::future::Future::poll(
        future.as_mut(),
        &mut std::task::Context::from_waker(std::task::Waker::noop()),
    ) {
        std::task::Poll::Ready(result) => Some(result),
        std::task::Poll::Pending => None,
    }
}

/// What the local view showed for one key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Shown {
    pub(crate) path: String,
    pub(crate) rev: Hash,
}

/// The key, ordinary waits, and any tracked path revisions issued in this batch.
type IssuedFile = (DiskKey, Vec<B16>, Vec<(String, Option<Hash>)>);

/// A publishable key.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum DiskKey {
    Record(B16),
    Resource(String),
}

fn rev(s: &str) -> Hash {
    mdbn_wire::hash::sha256(s.as_bytes())
}

impl<S: Store> Replica<S> {
    pub(super) fn read_view_doc(
        &self,
        key: &DiskKey,
    ) -> Result<Option<(String, String)>, StoreError> {
        let view = StoreView::new(&self.store, self.catalog.clone());
        let lv = LayerView {
            base: &view,
            layer: &self.layer,
        };
        let result = match key {
            DiskKey::Record(id) => lv
                .record(&convert::uuid(id))
                .map(|r| (r.path, r.source.to_string())),
            DiskKey::Resource(p) => lv.resource(p).map(|d| (p.clone(), d.to_string())),
        };
        view.error().map_or(Ok(result), Err)
    }

    /// Capture previously unseen keys before the transaction that changes their view.
    pub(crate) fn capture_before(
        &self,
        keys: impl IntoIterator<Item = DiskKey>,
    ) -> Result<Before, StoreError> {
        let mut before = Before::new();
        if self.store.has_files() {
            for key in keys {
                if !self.before.contains_key(&key) && !before.contains_key(&key) {
                    let shown = self.read_view_doc(&key)?.map(|(path, doc)| Shown {
                        path,
                        rev: rev(&doc),
                    });
                    before.insert(key, shown);
                }
            }
        }
        Ok(before)
    }
    pub(super) fn capture_effects(
        &self,
        effects: &[mdbn_wire::entry::Effect],
    ) -> Result<Before, StoreError> {
        self.capture_before(effect_disk_keys(effects))
    }

    /// Publish the local view for every key captured since the last call.
    pub(crate) fn materialize(&mut self) -> Result<(), StoreError> {
        self.check_apply_store_health()?;
        if !self.store.has_files() {
            self.before.clear();
            return Ok(());
        }
        if self.before.is_empty() {
            return Ok(());
        }
        if self.store.files_read_only() {
            let waiting = self.has_editor_receipt_waits();
            for (key, was) in std::mem::take(&mut self.before) {
                if waiting {
                    let mut paths = BTreeSet::new();
                    paths.extend(was.map(|s| s.path));
                    paths.extend(self.read_view_doc(&key)?.map(|(path, _)| path));
                    for path in paths {
                        self.finish_editor_file(&path, None, false, false)?;
                    }
                }
                self.published_key(&key, PublishState::NotPublished);
            }
            return Ok(());
        }
        let holds = self.store.holds()?;
        let held_ids: std::collections::BTreeSet<_> = holds.iter().map(|h| h.id).collect();
        let held_paths: std::collections::BTreeSet<_> = holds
            .iter()
            .map(|h| mdbn_core::paths::path_key(&h.path))
            .collect();
        let before = std::mem::take(&mut self.before);
        let mut deletes = Vec::new();
        let mut moves = Vec::new();
        let mut writes = Vec::new();
        // Keys whose file already shows the view (or that are held): resolved now.
        let mut settled = Vec::new();
        for (key, mut was) in before {
            let id = match &key {
                DiskKey::Record(id) => Some(*id),
                DiskKey::Resource(_) => None,
            };
            let now = self.read_view_doc(&key)?;
            let path = now
                .as_ref()
                .map(|(p, _)| p.as_str())
                .or_else(|| was.as_ref().map(|w| w.path.as_str()));
            if path.is_some_and(|p| self.editor_row(p).is_some())
                && id.is_some_and(|i| held_ids.contains(&i))
            {
                continue;
            }
            if id.is_none()
                && path.is_some_and(|p| held_paths.contains(&mdbn_core::paths::path_key(p)))
            {
                settled.push((key, path.map(str::to_owned), PublishState::NotPublished));
                continue;
            }
            if let Some(i) = id
                && (held_ids.contains(&i)
                    || path.is_some_and(|p| held_paths.contains(&mdbn_core::paths::path_key(p)))
                    || self.pending_file_materialization_fenced(i, path)?)
            {
                settled.push((key, path.map(str::to_owned), PublishState::NotPublished));
                continue;
            }
            // A refused change: the file keeps the user's bytes (`refused.rs`).
            if self
                .refused
                .fenced(id, &[path, was.as_ref().map(|w| w.path.as_str())])
            {
                settled.push((key, path.map(str::to_owned), PublishState::NotPublished));
                continue;
            }
            let settled_path = path.map(str::to_owned);
            if id.is_some() {
                if let Some(old) = was.as_ref().map(|s| s.path.clone())
                    && now.as_ref().is_none_or(|(p, _)| p != &old)
                {
                    // A snapshot can replace the record identity at an occupied path
                    // without requiring any unlink of that file.
                    if now.is_none() && self.relevant(&old) && self.read_holder_at(&old)?.is_some()
                    {
                        continue;
                    }
                    if self.room_file_row(&old).is_some_and(|r| r.disk.is_none()) && now.is_some() {
                        // The source cannot yet supply an admissible side. Leave its
                        // guarded file in place and conditionally create the new path.
                        was = None;
                    } else {
                        if self.room_file_row(&old).is_none() && self.wait_for_editor_base(&old)? {
                            continue;
                        }
                        if self.editor_row(&old).is_some() {
                            was = if self.room_file_row(&old).is_some() && now.is_some() {
                                self.store.disk_revision(&old)?.map(|rev| Shown {
                                    path: old.clone(),
                                    rev,
                                })
                            } else {
                                self.editor_shown(&old)
                            };
                        }
                    }
                }
                if let Some((path, doc)) = &now
                    && was.as_ref().is_none_or(|w| w.path == *path)
                {
                    if self.guard_editor_text(path, doc)? {
                        if self.editor_row(path).is_none() {
                            settled.push((key, Some(path.clone()), PublishState::Published));
                        }
                        continue;
                    }
                    if self.editor_row(path).is_some() {
                        was = self.editor_shown(path);
                    }
                }
            }
            let publish = match (was, now) {
                (None, None) => None,
                (None, Some((path, doc))) => Some(Publish::Write {
                    id,
                    path,
                    expect: Expect::Absent,
                    content: Content::Text(doc),
                }),
                (Some(w), None) => {
                    // A native Record→file conversion leaves the old bytes until
                    // the authenticated private stage can replace them atomically.
                    if let Some(id)=id && self.store.file(&id)?.is_some_and(|f|f.kind==mdbn_wire::unindexed_markdown::FileKindV1::UnindexedOversizedMarkdown) {
                        None
                    } else {Some(Publish::Delete {id,path:w.path,expect:Expect::Revision(w.rev)})}
                }
                (Some(w), Some((path, doc))) => {
                    let r = rev(&doc);
                    if w.path == path {
                        (w.rev != r).then_some(Publish::Write {
                            id,
                            path,
                            expect: Expect::Revision(w.rev),
                            content: Content::Text(doc),
                        })
                    } else if let Some(i) = id {
                        let keep_bytes = self
                            .room_row_for_record(i)
                            .is_some_and(|row| row.path == w.path);
                        Some(Publish::Move {
                            id: i,
                            from: w.path,
                            to: path,
                            expect: Expect::Revision(w.rev),
                            content: (!keep_bytes && w.rev != r).then_some(Content::Text(doc)),
                        })
                    } else {
                        None
                    }
                }
            };
            match publish {
                None => settled.push((key, settled_path, PublishState::Published)),
                Some(p @ Publish::Delete { .. }) => deletes.push(p),
                Some(p @ Publish::Move { .. }) => moves.push(p),
                Some(p) => writes.push(p),
            }
        }
        for (k, path, st) in settled {
            if let Some(path) = path
                && self.editor_row(&path).is_none()
            {
                self.finish_editor_file(&path, None, st == PublishState::Published, false)?;
            }
            self.published_key(&k, st);
        }
        let mut publish = deletes;
        publish.extend(moves);
        publish.extend(writes);
        // Defence in depth: nothing outside the portable namespace is ever
        // published, whatever reached the local view. Containment under the folder
        // root is also enforced by the platform (`RelPath`).
        let before_len = publish.len();
        publish.retain(|p| {
            let paths: Vec<&str> = match p {
                Publish::Write { path, .. } | Publish::Delete { path, .. } => vec![path],
                Publish::Move { from, to, .. } => vec![from, to],
            };
            paths
                .iter()
                .all(|p| mdbn_core::paths::check_path(p).is_ok())
        });
        if publish.len() != before_len {
            self.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(
                    "refused to publish a non-portable path".into(),
                )),
            );
        }
        if publish.is_empty() {
            return Ok(());
        }
        // The mutations waiting on these keys are satisfied by this batch (a later
        // mutation on the same key waits for a later one).
        self.issue_file_publications(publish)
    }

    fn issue_file_publications(&mut self, publish: Vec<Publish>) -> Result<(), StoreError> {
        let issued: Vec<_> = publish
            .iter()
            .map(|p| {
                let k = publish_key(p);
                let waits = self.publish_waits.issue(&k);
                (k, waits, self.editor_file_targets(p))
            })
            .collect();
        let report = self.store.commit(Tx {
            publish,
            ..Tx::default()
        })?;
        match report.deferred {
            Some(b) => {
                self.publish_waits.batches.insert(b, issued);
            }
            None => self.on_batch_done(issued, report.drifts),
        }
        Ok(())
    }

    /// Outcomes of deferred publishes (asynchronous stores): the host calls this
    /// after completing file operations. Pushes `receipt` with `published` for the
    /// mutations that are now in the files.
    pub fn on_store_progress(&mut self) {
        if self.check_apply_store_health().is_err() {
            return;
        }
        for r in self.store.take_publish_results() {
            if let Some(issued) = self.publish_waits.batches.remove(&r.batch) {
                self.on_batch_done(issued, r.drifts);
            }
            // Expired or previous-generation batches cannot revive a publish.
        }
        self.pump();
        self.flush_status();
    }

    fn on_batch_done(&mut self, issued: Vec<IssuedFile>, drifts: Vec<Drift>) {
        let mut outcome: BTreeMap<DiskKey, Option<PublishState>> = issued
            .iter()
            .map(|(k, _, _)| (k.clone(), Some(PublishState::Published)))
            .collect();
        for d in drifts {
            let k = publish_key(&d.publish);
            // A transient drift is retried: its mutations wait for the retry.
            let st = if retried(&d) {
                None
            } else {
                Some(PublishState::NotPublished)
            };
            outcome.insert(k, st);
            self.on_drift(d);
        }
        for (k, ms, publication) in issued {
            let state = outcome.get(&k).copied().flatten();
            if let Some(st) = state
                && let Err(e) = self.finish_editor_publication(&k, &publication, st)
            {
                self.terminal_store_fault(&format!("file publication verification: {e}"));
                return;
            }
            match state {
                Some(st) => {
                    for m in ms {
                        self.publish_waits.resolve(m, st);
                    }
                }
                None => self.publish_waits.requeue(&k, ms),
            }
        }
        self.push_published();
    }

    /// A key resolved without a publish of its own.
    pub(super) fn published_key(&mut self, key: &DiskKey, st: PublishState) {
        for m in self.publish_waits.issue(key) {
            self.publish_waits.resolve(m, st);
        }
        self.push_published();
    }

    /// Track a captured mutation until its effects are in the files.
    pub(crate) fn wait_published(&mut self, mutation: B16, effects: &[mdbn_wire::entry::Effect]) {
        if !self.store.has_files() || self.editor_receipt_state(&mutation).is_some() {
            return;
        }
        let keys = effect_disk_keys(effects);
        let now = self.now();
        self.publish_waits.wait(mutation, keys, now);
    }

    /// Mutations still waiting to be published, and deferred batches outstanding
    /// (for bounds checks).
    pub fn publish_waits_open(&self) -> usize {
        self.publish_waits.open.len() + self.publish_waits.batches.len()
    }

    /// End waits past [`PUBLISH_WAIT_MS`] (from `tick`).
    pub(crate) fn expire_publish_waits(&mut self) {
        let now = self.now();
        if let Err(error) = self.expire_editor_writes(now) {
            self.terminal_store_fault(&format!("editor publication expiry: {error:?}"));
            return;
        }
        self.publish_waits.expire(now);
        self.push_published();
    }

    /// Receipts whose `published` state became final, to current owner sessions.
    pub(super) fn push_published(&mut self) {
        for m in std::mem::take(&mut self.publish_waits.done) {
            if let Ok(Some(r)) = self.known_receipt(&m) {
                self.push_durable_receipt(r);
            }
        }
    }

    /// Fill in `published` (file-backed replicas, pending or confirmed receipts).
    pub(crate) fn stamp_published(&self, r: &mut Receipt) {
        if !self.store.has_files()
            || !matches!(r.state, ReceiptState::Pending | ReceiptState::Confirmed)
        {
            r.published = None;
            return;
        }
        r.published = Some(
            self.editor_receipt_state(&r.mutation)
                .unwrap_or_else(|| self.publish_waits.state(&r.mutation)),
        );
    }

    pub(super) fn mark_local_web_unpublished(&mut self, mutation: B16) {
        self.publish_waits.record_unpublished(mutation);
    }

    fn on_drift(&mut self, d: Drift) {
        // `changed`/`missing`/`editor_busy`: ingest or the fence reconciles.
        // `read_only`: volume capabilities are fixed for the open; never retry.
        // `locked`/others: retry on the next tick from the same state.
        if let Publish::Move { from, to, .. } = &d.publish
            && self.room_file_row(from).is_some()
            && mdbn_core::paths::path_key(from) != mdbn_core::paths::path_key(to)
            && matches!(d.reason.as_str(), "changed" | "missing")
        {
            // Keep a changed source as an ordinary leftover. The confirmed
            // destination can still be created, conditional on absence.
            self.retry_publish.insert(publish_key(&d.publish), None);
            return;
        }
        if !retried(&d) {
            return;
        }
        let key = publish_key(&d.publish);
        let was = match &d.publish {
            Publish::Write { path, expect, .. } | Publish::Delete { path, expect, .. } => {
                match expect {
                    Expect::Absent => None,
                    Expect::Revision(r) => Some(Shown {
                        path: path.clone(),
                        rev: *r,
                    }),
                }
            }
            Publish::Move { from, expect, .. } => match expect {
                Expect::Absent => None,
                Expect::Revision(r) => Some(Shown {
                    path: from.clone(),
                    rev: *r,
                }),
            },
        };
        self.retry_publish.insert(key, was);
    }

    /// Re-attempt publishes that drifted for transient reasons.
    pub(crate) fn retry_publishes(&mut self) {
        if self.check_apply_store_health().is_err() {
            return;
        }
        if self.retry_publish.is_empty() {
            return;
        }
        let retry = std::mem::take(&mut self.retry_publish);
        for (k, v) in retry {
            self.before.entry(k).or_insert(v);
        }
        if let Err(e) = self.materialize() {
            self.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(format!("store: {e}"))),
            );
        }
    }

    /// Make the folder match the local view after a restart: a crash can land
    /// between the commit of a change and its publish, or in the middle of a move.
    /// Every record and resource whose bytes differ from what the store knows is on
    /// disk is published from what is there; known files no longer in the local view
    /// (and not held) are deleted, conditionally on their known bytes.
    pub(crate) fn reconcile_disk(&mut self) -> Result<(), StoreError> {
        self.check_apply_store_health()?;
        // Attachment files: unlink, move or fetch what a crash left behind.
        self.reconcile_attachments()?;
        if !self.store.has_files() || self.store.files_read_only() {
            return Ok(());
        }
        // Path -> the key the local view has there and, for a record, the
        // revision of the document it shows.
        let mut wanted: BTreeMap<String, (DiskKey, Option<Hash>)> = BTreeMap::new();
        {
            // The local view's records by ID, each read once: the confirmed
            // rows the layer leaves alone, then the layer's own.
            let mut records = BTreeMap::new();
            let mut after = None;
            loop {
                let page = self.store.records(Page { after, limit: 1024 })?;
                let Some(last) = page.last() else {
                    break;
                };
                after = Some(last.id);
                for row in page {
                    let id = convert::uuid(&row.id);
                    if self.layer.record_change(&id).is_none() {
                        records.insert(id, (row.path, rev(&row.doc)));
                    }
                }
            }
            for r in self.layer.record_changes().filter_map(|(_, r)| r.as_ref()) {
                records.insert(r.id, (r.path.clone(), rev(&r.source)));
            }
            for (id, (path, shows)) in records {
                wanted.insert(path, (DiskKey::Record(convert::wuuid(&id)), Some(shows)));
            }
            let view = StoreView::new(&self.store, self.catalog.clone());
            let lv = LayerView {
                base: &view,
                layer: &self.layer,
            };
            for p in lv.resource_paths() {
                wanted.insert(p.clone(), (DiskKey::Resource(p), None));
            }
            if let Some(e) = view.error() {
                return Err(e);
            }
        }
        let known: BTreeMap<String, Hash> = self.store.disk_paths()?.into_iter().collect();
        // A snapshot or restart may span a confirmed move. An indexed destination
        // credited to this note is the completed create half of the move; normal
        // stray cleanup retires the source. Otherwise move the indexed source.
        let mut moving = BTreeSet::new();
        for (id, source) in self.editor_publications.room_paths.clone() {
            let Some((to, _)) = self.read_view_doc(&DiskKey::Record(id))? else {
                continue;
            };
            let row = self.room_file_row(&source).unwrap().clone();
            if to == row.path {
                continue;
            }
            if self.store.disk_record_at(&to) == Some(id)
                && matches!(
                    self.store
                        .editor_file_base(&to)?
                        .verified(known.get(&to).copied()),
                    FileBase::Text(_)
                )
            {
                self.commit_editor(self.moved_room_row(&row, &to))?;
            } else if self.store.disk_record_at(&row.path) == Some(id)
                && !wanted.contains_key(&row.path)
                && !known.contains_key(&to)
                && let Some(rev) = known.get(&row.path)
            {
                moving.insert(row.path.clone());
                self.before.insert(
                    DiskKey::Record(id),
                    Some(Shown {
                        path: row.path,
                        rev: *rev,
                    }),
                );
            }
        }
        let held: std::collections::BTreeSet<String> =
            self.store.holds()?.into_iter().map(|h| h.path).collect();
        for (path, (key, shows)) in &wanted {
            let on_disk = known.get(path);
            // A record whose file already holds what the view shows needs no
            // publish, unless something was captured for it before this call.
            if shows.is_some()
                && on_disk == shows.as_ref()
                && !self.before.contains_key(key)
                && self.editor_row(path).is_none()
            {
                self.finish_editor_file(path, None, true, false)?;
                continue;
            }
            let shown = on_disk.map(|r| Shown {
                path: path.clone(),
                rev: *r,
            });
            self.before.entry(key.clone()).or_insert(shown);
        }
        // Known files that nothing in the local view occupies: leftovers of an
        // interrupted move or delete.
        let mut stray = Vec::new();
        for (path, rev) in &known {
            if moving.contains(path)
                || wanted.contains_key(path)
                || held.contains(path)
                || self.refused.fenced(None, &[Some(path)])
            {
                continue;
            }
            // Stored file identity owns this path, including native Markdown and
            // explicitly ordinary record-extension files. Text classification is
            // not authority to remove a live file during restart reconciliation.
            if self
                .store
                .file_at(&mdbn_core::paths::path_key(path))?
                .is_some()
            {
                continue;
            }
            if self.catalog.is_record_path(path) || self.catalog.is_resource_path(path) {
                if self.wait_for_editor_base(path)? {
                    continue;
                }
                stray.push(Publish::Delete {
                    id: None,
                    path: path.clone(),
                    expect: Expect::Revision(*rev),
                });
            }
        }
        // Fix stray copies first (a move's source), then publish the view; the
        // per-key comparison skips everything already right.
        if !stray.is_empty() {
            self.issue_file_publications(stray)?;
        }
        // `before` holds what is on disk; materialize compares with the view. A
        // record whose path changed but whose old path is still known needs the
        // delete above; one that was never published gets a create.
        let keys: Vec<DiskKey> = self.before.keys().cloned().collect();
        for k in keys {
            if let Some(Some(s)) = self.before.get(&k).cloned()
                && let Some((path, doc)) = self.read_view_doc(&k)?
                && path == s.path
                && rev(&doc) == s.rev
                && self.editor_row(&path).is_none()
            {
                self.finish_editor_file(&path, None, true, false)?;
                self.before.remove(&k);
            }
        }
        self.materialize()
    }

    // ------------------------------------------------------------ ingest

    /// Whether captured disk observations can be ingested now. A caller that
    /// owns a queue must retain it while apply recovery or adoption blocks capture.
    pub fn ingest_ready(&self) -> bool {
        self.check_apply_store_health().is_ok() && !self.adopt_gates()
    }

    /// Ingest observed file changes as `external` mutations.
    /// While apply is recovering/faulted, nothing is captured or acknowledged:
    /// evidence must remain in the store and be rescanned/reoffered after recovery.
    pub fn ingest(&mut self, observations: Vec<Observation>) {
        if finish_native(self.ingest_async(observations)).is_none() {
            self.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(
                    "Store suspended: retain Replica::ingest_async for disk ingestion.".into(),
                )),
            );
        }
    }

    /// Stage and ingest any resource observations from a complete observation
    /// round atomically, returning the remaining ordinary observations (or
    /// `None` if resource ingestion deferred). Hosts that slice ordinary
    /// observations into smaller responsiveness batches must run each complete
    /// `observe_changes()` round through this first so a multi-file resource
    /// set is never split across chunks.
    pub fn ingest_resources(&mut self, observations: Vec<Observation>) -> Option<Vec<Observation>> {
        if !self.ingest_ready() {
            let tokens: Vec<_> = observations.iter().map(|o| o.token).collect();
            if let Err(e) = self.store.defer_disk_observations(&tokens) {
                self.incident(
                    mdbn_wire::client::IncidentKind::Integrity,
                    Some(mdbn_wire::common::Value::Text(format!("store: {e}"))),
                );
            }
            return None;
        }
        let original_len = observations.len();
        match finish_native(self.prepare_ingest(observations)) {
            Some(Some(rest)) => {
                if rest.len() < original_len {
                    self.finish_ingest();
                }
                Some(rest)
            }
            Some(None) => None,
            None => {
                self.incident(
                    mdbn_wire::client::IncidentKind::Integrity,
                    Some(mdbn_wire::common::Value::Text(
                        "Store suspended: retain Replica::ingest_async for disk ingestion.".into(),
                    )),
                );
                None
            }
        }
    }

    /// Whether the replica currently holds a resource-ingestion deferral incident.
    pub fn has_resource_ingest_deferred(&self) -> bool {
        self.incidents
            .get(&mdbn_wire::client::IncidentKind::Integrity.value())
            .is_some_and(|incident| {
                matches!(
                    &incident.details,
                    Some(mdbn_wire::common::Value::Text(message))
                        if resources::is_resource_ingest_deferred(message)
                )
            })
    }

    /// Clear a resource-ingestion deferral incident once no deferred resource
    /// observations remain live on disk (e.g. an uncommitted over-limit file
    /// was removed).
    pub fn clear_resource_ingest_deferred(&mut self) {
        if self.has_resource_ingest_deferred() {
            self.clear_incident(mdbn_wire::client::IncidentKind::Integrity);
            self.resource_ingest_paths.clear();
            self.flush_status();
        }
    }

    /// Retain this future while disk resource-source/currentness IO suspends.
    /// No partial catalog/capture is exposed; native ingest uses this SAME path.
    /// Publication uses its existing independent outcome/progress machinery.
    pub async fn ingest_async(&mut self, observations: Vec<Observation>) {
        // Captured observations can outlive the scan's healthy apply state.
        // Return ownership to the store whenever capture is temporarily blocked.
        if !self.ingest_ready() {
            let tokens: Vec<_> = observations.iter().map(|o| o.token).collect();
            if let Err(e) = self.store.defer_disk_observations(&tokens) {
                self.incident(
                    mdbn_wire::client::IncidentKind::Integrity,
                    Some(mdbn_wire::common::Value::Text(format!("store: {e}"))),
                );
            }
            return;
        }
        let unlinked: BTreeSet<_> = observations
            .iter()
            .filter(|o| {
                !o.from_replaced_file
                    && o.provenance == Provenance::Normal
                    && o.now.is_none()
                    && self.relevant(&o.path)
            })
            .map(|o| o.path.clone())
            .collect();
        let unverified: BTreeSet<_> = observations
            .iter()
            .filter(|o| !o.from_replaced_file)
            .flat_map(|o| std::iter::once(&o.path).chain(o.moved_from.as_ref()))
            .filter(|p| self.unverified_editor_file(p))
            .cloned()
            .collect();
        let Some(observations) = self.prepare_ingest(observations).await else {
            return;
        };
        if self.local_only() {
            self.ingest_local(observations);
            return;
        }
        let (config, mut rest) = split_config(observations);
        let mut config = config.into_iter();
        let mut ordered = Vec::new();
        loop {
            let o = match config.next() {
                Some(o) => o,
                None if !rest.is_empty() => {
                    // The configuration is in: order by the catalog it set up.
                    ordered = self.resources_first(std::mem::take(&mut rest));
                    continue;
                }
                None => match ordered.pop() {
                    Some(o) => o,
                    None => break,
                },
            };
            if let Err(e) = self.ingest_one(o, None) {
                self.incident(
                    mdbn_wire::client::IncidentKind::Integrity,
                    Some(mdbn_wire::common::Value::Text(format!("ingest: {e}"))),
                );
                break;
            }
        }
        for path in unverified {
            let verified = self.verify_editor_base(&path).and_then(|ready| {
                if ready
                    && self.editor_row(&path).is_some()
                    && self.read_holder_at(&path)?.is_none()
                {
                    self.reconcile_disk()?;
                }
                Ok(())
            });
            if let Err(e) = verified {
                self.terminal_store_fault(&format!("editor file verification: {e}"));
                return;
            }
        }
        for path in unlinked {
            if let Err(e) = self.end_observed_absence(&path) {
                self.terminal_store_fault(&format!("editor file absence: {e}"));
                return;
            }
        }
        self.finish_ingest();
    }

    pub(super) fn finish_ingest(&mut self) {
        if let Err(e) = self.materialize() {
            self.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(format!("store: {e}"))),
            );
        }
        self.pump();
        self.attachment_upload_step();
        self.flush_status();
    }

    pub(super) async fn prepare_ingest(
        &mut self,
        observations: Vec<Observation>,
    ) -> Option<Vec<Observation>> {
        // Refused definitions must never enter the candidate catalog. Existing
        // view-only holds also collect later saves after a role upgrade.
        let tokens: Vec<_> = observations.iter().map(|o| o.token).collect();
        let holds = match self.store.holds() {
            Ok(holds) => holds,
            Err(e) => {
                self.defer_ingest(&tokens, e);
                return None;
            }
        };
        let held_paths: std::collections::BTreeSet<_> = holds
            .iter()
            .filter(|h| h.reason == HoldReason::ReadOnly)
            .map(|h| mdbn_core::paths::path_key(&h.path))
            .collect();
        let viewer = self.host_is_viewer();
        let (protected, observations): (Vec<_>, Vec<_>) = observations.into_iter().partition(|o| {
            viewer && !matches!(&o.now, Some(Observed::Attachment { .. }))
                || held_paths.contains(&mdbn_core::paths::path_key(&o.path))
                || o.moved_from
                    .as_ref()
                    .is_some_and(|p| held_paths.contains(&mdbn_core::paths::path_key(p)))
        });
        // Persist refusals before returning the ordinary queue: a role upgrade
        // between scan and drain must never turn these edits into submissions.
        if let Err(e) = self.ingest_read_only(protected, holds) {
            self.defer_ingest(&tokens, e);
            return None;
        }
        match self.ingest_resource_set(observations).await {
            Ok(resources::IngestResources::Ready(ready)) => Some(ready),
            Ok(resources::IngestResources::Deferred(reason)) => {
                let replace = self
                    .incidents
                    .get(&mdbn_wire::client::IncidentKind::Integrity.value())
                    .is_none_or(|incident| {
                        matches!(
                            &incident.details,
                            Some(mdbn_wire::common::Value::Text(message))
                                if resources::is_resource_ingest_deferred(message)
                                    && message != reason
                        )
                    });
                if replace {
                    self.incident(
                        mdbn_wire::client::IncidentKind::Integrity,
                        Some(mdbn_wire::common::Value::Text(reason.into())),
                    );
                }
                self.flush_status();
                None
            }
            Err(e) => {
                self.incident(
                    mdbn_wire::client::IncidentKind::Integrity,
                    Some(mdbn_wire::common::Value::Text(format!(
                        "resource ingest: {e}"
                    ))),
                );
                None
            }
        }
    }

    fn defer_ingest(&mut self, tokens: &[ObservationId], error: StoreError) {
        self.incident(
            mdbn_wire::client::IncidentKind::Integrity,
            Some(mdbn_wire::common::Value::Text(format!("ingest: {error}"))),
        );
        if let Err(e) = self.store.defer_disk_observations(tokens) {
            self.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(format!("store: {e}"))),
            );
        }
    }

    /// Batch distinct new external documents only. Flush before duplicates,
    /// moves, resources, holds or existing-record edits so their provenance and
    /// catalog checks still observe the preceding committed local prefix.
    fn ingest_local(&mut self, observations: Vec<Observation>) {
        const OPERATIONS: usize = 64;
        const TEXT_BYTES: usize = 256 * 1024;
        let mut text_bytes = 0usize;
        let mut ops = Vec::new();
        let mut tokens = Vec::new();
        let mut paths = std::collections::BTreeSet::new();
        let (config, rest) = split_config(observations);
        let mut window = IngestWindow::default();
        let result = (|| {
            // The configuration first, then the resources it places (types,
            // contracts), then records: records are typed once, against the
            // catalog they will keep, instead of being re-typed when a type
            // file sorts after them (`_types/` follows capitalised folders).
            let mut config = config.into_iter();
            let mut rest = Some(rest);
            let mut ordered = Vec::new();
            loop {
                let o = match config.next() {
                    Some(o) => o,
                    None => {
                        if let Some(rest) = rest.take() {
                            // Configuration ingested (its commit is pumped), so
                            // the catalog now knows the types folder.
                            self.flush_local_deferred(&mut ops, &mut tokens, &mut window)?;
                            paths.clear();
                            text_bytes = 0;
                            ordered = self.resources_first(rest);
                        }
                        match ordered.pop() {
                            Some(o) => o,
                            None => break,
                        }
                    }
                };
                self.check_apply_store_health()?;
                let key = mdbn_core::paths::path_key(&o.path);
                let batchable = o.base.is_none()
                    && o.moved_from.is_none()
                    && o.provenance == Provenance::Normal
                    && matches!(&o.now, Some(Observed::Text(_)))
                    && mdbn_core::paths::check_path(&o.path).is_ok()
                    && self.catalog.is_record_path(&o.path)
                    && self.read_holder_at(&o.path)?.is_none();
                let bytes = match &o.now {
                    Some(Observed::Text(text)) => text.len(),
                    _ => 0,
                };
                if ops.len() == OPERATIONS
                    || text_bytes.saturating_add(bytes) > TEXT_BYTES
                    || paths.contains(&key)
                    || !batchable
                {
                    self.flush_local_deferred(&mut ops, &mut tokens, &mut window)?;
                    paths.clear();
                    text_bytes = 0;
                }
                if !batchable {
                    // Everything else (resources, holds, moves, attachments,
                    // edits of known records) commits durably as before.
                    self.close_ingest_window(&mut window)?;
                }
                self.ingest_one(o, batchable.then_some((&mut ops, &mut tokens)))?;
                if batchable {
                    text_bytes += bytes;
                    paths.insert(key);
                } else {
                    self.pump();
                    self.check_apply_store_health()?;
                }
            }
            self.flush_local_deferred(&mut ops, &mut tokens, &mut window)?;
            self.close_ingest_window(&mut window)?;
            self.materialize()?;
            self.pump();
            self.check_apply_store_health()
        })();
        if window.open {
            // Failed inside a window: still try the barrier. If it fails the
            // store fences itself and the evidence is re-observed on reopen.
            let _ = self.close_ingest_window(&mut window);
        }
        if let Err(e) = result {
            if self.apply_fault.is_none() && !self.is_apply_recovering() {
                let checkpoint = super::apply_checkpoint::Checkpoint::capture(self);
                self.failed_apply(checkpoint, self.head.seq.saturating_add(1), false, &e);
            }
            self.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(format!("ingest: {e}"))),
            );
        }
        self.flush_status();
    }

    /// Flush batched new external documents inside a deferred-durability
    /// window ([`Store::defer_durability`]). The window holds only these
    /// commits: their pending rows, applies and acknowledgements can all be
    /// redone from the files, which stay on disk, so a crash that loses a
    /// suffix of them re-observes those files on the next scan. It is opened
    /// only when no other pending row could be applied inside it, and closed
    /// (a barrier) every [`INGEST_WINDOW_FLUSHES`] flushes, before any other
    /// kind of observation, and at the end of the round.
    fn flush_local_deferred(
        &mut self,
        ops: &mut Vec<Op>,
        tokens: &mut Vec<ObservationId>,
        window: &mut IngestWindow,
    ) -> Result<(), StoreError> {
        if ops.is_empty() {
            return Ok(());
        }
        if !window.open && self.store.pending_count()? == 0 {
            self.store.defer_durability(true)?;
            *window = IngestWindow {
                open: true,
                flushes: 0,
            };
        }
        self.flush_local_external(ops, tokens)?;
        if window.open {
            window.flushes += 1;
            if window.flushes >= INGEST_WINDOW_FLUSHES {
                self.close_ingest_window(window)?;
            }
        }
        Ok(())
    }

    fn close_ingest_window(&mut self, window: &mut IngestWindow) -> Result<(), StoreError> {
        if std::mem::take(&mut window.open) {
            self.store.defer_durability(false)?;
        }
        Ok(())
    }

    /// `observations` with resource paths (under the current catalog) ahead of
    /// everything else, otherwise in their original order, reversed so the
    /// caller can `pop` from the end.
    fn resources_first(&self, observations: Vec<Observation>) -> Vec<Observation> {
        let is_resource = |o: &Observation| {
            self.catalog.is_resource_path(&o.path)
                || o.moved_from
                    .as_deref()
                    .is_some_and(|p| self.catalog.is_resource_path(p))
        };
        let (resources, others): (Vec<_>, Vec<_>) =
            observations.into_iter().partition(|o| is_resource(o));
        let mut ordered: Vec<Observation> = resources.into_iter().chain(others).collect();
        ordered.reverse();
        ordered
    }

    fn flush_local_external(
        &mut self,
        ops: &mut Vec<Op>,
        tokens: &mut Vec<ObservationId>,
    ) -> Result<(), StoreError> {
        if ops.is_empty() {
            return Ok(());
        }
        self.check_apply_store_health()?;
        let checkpoint = super::apply_checkpoint::Checkpoint::capture(self);
        if let Err(e) = self.capture_external(std::mem::take(ops), std::mem::take(tokens)) {
            // Even a typed capture abort has no durable pending row to retry.
            // Reopen/rescan the unacknowledged evidence instead of wedging behind
            // an apply-prefix barrier that no pending row can ever advance.
            self.failed_apply(checkpoint, self.head.seq.saturating_add(1), false, &e);
            return Err(e);
        }
        self.pump();
        self.check_apply_store_health()
    }

    pub(super) fn ack(&mut self, token: ObservationId) -> Result<(), StoreError> {
        self.check_apply_store_health()?;
        self.store.commit(Tx {
            ack_observations: vec![token],
            ..Tx::default()
        })?;
        Ok(())
    }

    pub(super) fn read_holder_at(&self, path: &str) -> Result<Option<B16>, StoreError> {
        let view = StoreView::new(&self.store, self.catalog.clone());
        let lv = LayerView {
            base: &view,
            layer: &self.layer,
        };
        let holder = match lv.at_path_key(&mdbn_core::paths::path_key(path)) {
            Some(PathHolder::Record(id)) => Some(convert::wuuid(&id)),
            _ => None,
        };
        view.error().map_or(Ok(holder), Err)
    }

    /// The record whose held file is at `path`, which its confirmed path need
    /// not be: a held file can have been moved.
    fn held_at(&self, path: &str) -> Result<Option<B16>, StoreError> {
        let key = mdbn_core::paths::path_key(path);
        Ok(self
            .store
            .holds()?
            .into_iter()
            .find(|h| {
                matches!(h.mine, TextOrBlob::Text(_)) && mdbn_core::paths::path_key(&h.path) == key
            })
            .map(|h| h.id))
    }

    /// The record that was at `path` before it was renamed.
    fn former_holder_of(&self, path: &str) -> Result<Option<B16>, StoreError> {
        let view = StoreView::new(&self.store, self.catalog.clone());
        let lv = LayerView {
            base: &view,
            layer: &self.layer,
        };
        let former = lv.alias(&mdbn_core::paths::path_key(path));
        let former = former.map(|id| convert::wuuid(&id));
        view.error().map_or(Ok(former), Err)
    }

    /// The live record whose file was at `path`, now deleted or moved away,
    /// when this device shows no other file for it. A peer can have renamed it
    /// since.
    fn record_left_without_file(
        &self,
        id: Option<B16>,
        path: &str,
    ) -> Result<Option<B16>, StoreError> {
        let id = match id {
            Some(id) => id,
            None => match self.former_holder_of(path)? {
                Some(id) => id,
                None => return Ok(None),
            },
        };
        let Some((at, _)) = self.read_view_doc(&DiskKey::Record(id))? else {
            return Ok(None);
        };
        let renamed = mdbn_core::paths::path_key(&at) != mdbn_core::paths::path_key(path);
        let accounted = renamed
            && (!self.store.mirrors_path(&at, &self.store.settings()?)?
                || self.store.disk_revision(&at)?.is_some()
                || self.store.hold(&id)?.is_some());
        Ok((!accounted).then_some(id))
    }

    /// The hinted ID for a new record at `path`, consumed.
    pub(crate) fn hinted_id(
        &mut self,
        path: &str,
    ) -> Result<Option<mdbn_wire::common::Uuid>, StoreError> {
        let Some(id) = self.id_hints.remove(&mdbn_core::paths::path_key(path)) else {
            return Ok(None);
        };
        let taken = self.read_view_doc(&DiskKey::Record(id))?.is_some()
            || self.store.record(&id)?.is_some()
            || self.store.tombstone(&id)?.is_some();
        Ok((!taken).then_some(id))
    }

    fn read_only_hold_at(
        &mut self,
        path: &str,
        holds: &std::collections::BTreeMap<String, Hold>,
        held_ids: &mut std::collections::BTreeSet<B16>,
        catalog: &Catalog,
    ) -> Result<Hold, StoreError> {
        if let Some(hold) = holds.get(&mdbn_core::paths::path_key(path))
            && matches!(&hold.mine, TextOrBlob::Text(_))
        {
            return Ok(hold.clone());
        }
        let resource = catalog.is_resource_path(path);
        let record = if resource {
            None
        } else {
            self.read_holder_at(path)?
        };
        // An identity held at a different path must retain its original evidence.
        let id = record
            .filter(|id| !held_ids.contains(id))
            .unwrap_or_else(|| self.mint_v7());
        held_ids.insert(id);
        let key = if resource {
            DiskKey::Resource(path.to_string())
        } else {
            DiskKey::Record(id)
        };
        let base = self
            .read_view_doc(&key)?
            .map(|(_, text)| TextOrBlob::Text(text));
        Ok(Hold {
            id,
            path: path.to_string(),
            reason: HoldReason::ReadOnly,
            since: self.now(),
            base: base.clone(),
            mine: TextOrBlob::Text(String::new()),
            theirs: base,
            saves: 0,
        })
    }

    fn ingest_read_only(
        &mut self,
        observations: Vec<Observation>,
        holds: Vec<Hold>,
    ) -> Result<(), StoreError> {
        if observations.is_empty() {
            return Ok(());
        }
        self.check_apply_store_health()?;
        let mut held_ids = holds.iter().map(|h| h.id).collect();
        let catalog = self.layer.catalog().unwrap_or_else(|| self.catalog.clone());
        let mut holds: std::collections::BTreeMap<_, _> = holds
            .into_iter()
            .map(|h| (mdbn_core::paths::path_key(&h.path), h))
            .collect();
        let mut tx = Tx::default();
        for o in &observations {
            // Bound each commit just like ordinary disk ingestion. Both halves
            // of a move stay in the same transaction.
            let text_bytes: usize = tx
                .holds_put
                .iter()
                .flat_map(|h| [h.base.as_ref(), Some(&h.mine), h.theirs.as_ref()])
                .flatten()
                .map(|text| match text {
                    TextOrBlob::Text(text) => text.len(),
                    _ => 0,
                })
                .sum();
            if tx.ack_observations.len() >= 64 || text_bytes >= 256 * 1024 {
                if tx.editor_writes_put.is_empty() {
                    self.store.commit(std::mem::take(&mut tx))?;
                } else {
                    self.commit_editor(std::mem::take(&mut tx))?;
                }
            }
            let destination_valid = mdbn_core::paths::check_path(&o.path).is_ok();
            let protected_move = o.moved_from.as_deref().filter(|from| {
                mdbn_core::paths::path_key(from) != mdbn_core::paths::path_key(&o.path)
            });
            // One hold has one path: store both halves of a move atomically so
            // discard can restore its source and neither half escapes after upgrade.
            if !matches!(&o.now, Some(Observed::Attachment { .. }))
                && let Some(from) = protected_move
            {
                let mut protected = Vec::new();
                if mdbn_core::paths::check_path(from).is_ok()
                    && (catalog.is_resource_path(from) || catalog.is_record_path(from))
                {
                    let mut source =
                        self.read_only_hold_at(from, &holds, &mut held_ids, &catalog)?;
                    source.mine = TextOrBlob::Text(String::new());
                    source.saves += 1;
                    protected.push(source);
                }
                if destination_valid
                    && (catalog.is_resource_path(&o.path) || catalog.is_record_path(&o.path))
                {
                    let mut target =
                        self.read_only_hold_at(&o.path, &holds, &mut held_ids, &catalog)?;
                    target.mine = TextOrBlob::Text(match &o.now {
                        Some(Observed::Text(text)) => text.clone(),
                        _ => String::new(),
                    });
                    target.saves += 1;
                    protected.push(target);
                }
                for hold in protected {
                    holds.insert(mdbn_core::paths::path_key(&hold.path), hold.clone());
                    tx.holds_put.push(hold);
                }
                tx.ack_observations.push(o.token);
                continue;
            }
            // Namespace safety: such paths are never part of the collection.
            if mdbn_core::paths::check_path(&o.path).is_err()
                || o.moved_from
                    .as_deref()
                    .is_some_and(|p| mdbn_core::paths::check_path(p).is_err())
            {
                tx.ack_observations.push(o.token);
                continue;
            }
            let existing_hold = holds
                .get(&mdbn_core::paths::path_key(&o.path))
                .filter(|h| matches!(&h.mine, TextOrBlob::Text(_)))
                .cloned();
            let room_row = self.room_file_row(&o.path);
            if let Some(mut hold) = existing_hold {
                if let Some(Observed::Text(text)) = &o.now {
                    hold.mine = TextOrBlob::Text(text.clone());
                } else if o.now.is_none() {
                    hold.mine = TextOrBlob::Text(String::new());
                } else {
                    // Keep the prior hold and its evidence until attachment holds
                    // can collect this replacement without inventing a descriptor.
                    continue;
                }
                hold.path = o.path.clone();
                hold.saves += 1;
                holds.insert(mdbn_core::paths::path_key(&hold.path), hold.clone());
                tx.holds_put.push(hold);
                tx.ack_observations.push(o.token);
                continue;
            }
            if !o.from_replaced_file
                && o.moved_from.is_none()
                && matches!(o.now, Some(Observed::Text(_)))
                && room_row.is_some()
                && self.editor_file_in_grace(&o.path)
            {
                self.store.release_disk_observation(o.token)?;
                continue;
            }
            if o.moved_from.is_none()
                && !o.from_replaced_file
                && o.provenance == Provenance::Normal
                && room_row.is_some()
                && self.editor_observation_base(o)?.is_some()
                && let Some(Observed::Text(file)) = &o.now
                && self.record_write_admission().check_source(file).is_ok()
                && let Some(id) = self.read_holder_at(&o.path)?
                && self.ingest_editor_save(id, &o.path, file, Some(o.token))?
            {
                continue;
            }
            if !matches!(&o.now, Some(Observed::Attachment { .. })) {
                if !catalog.is_resource_path(&o.path) && !catalog.is_record_path(&o.path) {
                    tx.ack_observations.push(o.token);
                    continue;
                }
                let mut hold = self.read_only_hold_at(&o.path, &holds, &mut held_ids, &catalog)?;
                let text = match &o.now {
                    Some(Observed::Text(text)) => Some(text.as_str()),
                    _ => None,
                };
                if o.moved_from.is_none()
                    && hold.base.as_ref().and_then(|base| match base {
                        TextOrBlob::Text(text) => Some(text.as_str()),
                        _ => None,
                    }) == text
                {
                    tx.ack_observations.push(o.token);
                    continue;
                }
                hold.mine = TextOrBlob::Text(text.unwrap_or_default().to_string());
                hold.saves += 1;
                holds.insert(mdbn_core::paths::path_key(&hold.path), hold.clone());
                tx.holds_put.push(hold);
                tx.ack_observations.push(o.token);
                continue;
            }
        }
        if !tx.ack_observations.is_empty() {
            self.commit_file_choices(tx)?;
        }
        self.status_dirty = true;
        self.push_holds();
        Ok(())
    }

    /// The source of a file the store observed as an attachment at a path the
    /// catalog reads as a record. A file store reads only its own extensions
    /// whole, so a record extension from `settings.record_extensions` (such as
    /// `base`) arrives hashed, not read. `None` leaves the observation as it
    /// is: not such a path, over the record cap, not UTF-8, changed since it
    /// was hashed, or a store that cannot read files.
    fn record_source_of_attachment(
        &mut self,
        catalog: &Catalog,
        o: &Observation,
        destination_valid: bool,
    ) -> Result<Option<String>, StoreError> {
        let Some(Observed::Attachment {
            digest,
            size,
            class: crate::store::AttachmentClass::Ordinary,
        }) = &o.now
        else {
            return Ok(None);
        };
        if !destination_valid
            || *size > mdbn_core::intent::RECORD_SOURCE_CAP_BYTES
            || catalog.is_resource_path(&o.path)
            || !catalog.is_record_path(&o.path)
        {
            return Ok(None);
        }
        let Some(mut source) = self.store.attachment_source(&o.path, *size)? else {
            return Ok(None);
        };
        let mut bytes = vec![0; *size as usize];
        if source.read_at(0, &mut bytes).is_err() || mdbn_wire::hash::sha256(&bytes) != *digest {
            // Changed since it was hashed: the store observes it again.
            return Ok(None);
        }
        Ok(String::from_utf8(bytes).ok())
    }

    pub(super) fn ingest_one(
        &mut self,
        o: Observation,
        batch: Option<(&mut Vec<Op>, &mut Vec<ObservationId>)>,
    ) -> Result<(), StoreError> {
        self.check_apply_store_health()?;
        let destination_valid = mdbn_core::paths::check_path(&o.path).is_ok();
        // Admit record source before cloning/parsing or touching shown state.
        // Resource documents are a different namespace with their own rules.
        let catalog = self.layer.catalog().unwrap_or_else(|| self.catalog.clone());
        let o = match self.record_source_of_attachment(&catalog, &o, destination_valid)? {
            Some(source) => Observation {
                now: Some(Observed::Text(source)),
                ..o
            },
            None => o,
        };
        if destination_valid
            && !catalog.is_resource_path(&o.path)
            && catalog.is_record_path(&o.path)
            && let Some(Observed::Text(source)) = &o.now
            && let Err(e) = self.record_write_admission().check_source(source)
        {
            self.record_admission_incident(e);
            return Ok(());
        }
        if !destination_valid
            || o.moved_from
                .as_deref()
                .is_some_and(|p| mdbn_core::paths::check_path(p).is_err())
        {
            return self.ack(o.token);
        }
        // Attachment files (and deletes of files) go to attachment ingest (T6).
        if self.ingest_attachment(&o)? {
            if !o.from_replaced_file && matches!(o.now, Some(Observed::Attachment { .. })) {
                self.editor_file_lost_text(&o.path)?;
            }
            return Ok(());
        }
        let text = match &o.now {
            Some(Observed::Text(s)) => Some(s.clone()),
            // Handled above; never read whole.
            Some(Observed::Attachment { .. }) => return Ok(()),
            None => None,
        };
        let in_place_save = text.is_some()
            && !o.from_replaced_file
            && o.moved_from.is_none()
            && o.provenance == Provenance::Normal;
        let at_path = if o.moved_from.is_none() {
            self.room_file_row(&o.path)
        } else {
            None
        };
        if in_place_save && at_path.is_some() && self.editor_file_in_grace(&o.path) {
            // An unpaired save can be a different file occupying the missing source.
            return self.store.release_disk_observation(o.token);
        }
        // Resources edited on disk are written blind (spec 04: ingested and reported).
        if catalog.is_resource_path(&o.path) {
            return self.ingest_resource(o, text);
        }
        if text.is_some() && !catalog.is_record_path(&o.path) {
            return Ok(());
        }
        // Which record is this?
        let from = o.moved_from.clone().unwrap_or_else(|| o.path.clone());
        if o.moved_from.is_some()
            && let Some(row) = self.room_file_row(&from)
            && let Some(file) = text.as_deref()
        {
            let id = row.room_file.as_ref().expect("bound source").record;
            if !o.from_replaced_file
                && o.provenance == Provenance::Normal
                && self.store.disk_revision(&from)? == o.base
                && row
                    .disk
                    .as_deref()
                    .is_some_and(|known| row.pieces(known).0 == row.pieces(file).0)
                && self.can_move_room_file(row, &o.path, id)?
                && let Some((source, document)) = self.read_view_doc(&DiskKey::Record(id))?
                && source == from
            {
                let tx = self.moved_room_row(row, &o.path);
                // External record moves use a Document. Equal predecessor and
                // successor text encode only the move, including at log replan.
                let rename = Op::Document(Document {
                    id,
                    base: Some(DocVersion {
                        path: from,
                        doc: Text::Inline(document.clone()),
                    }),
                    new: Some(DocVersion {
                        path: o.path.clone(),
                        doc: Text::Inline(document),
                    }),
                    if_revision: None,
                });
                self.store.credit_room_draft(o.token, id)?;
                self.before.insert(
                    DiskKey::Record(id),
                    Some(Shown {
                        path: o.path.clone(),
                        rev: rev(file),
                    }),
                );
                let m = self.capture(vec![rename], Source::External);
                self.queue_mutation_inner(m, vec![o.token], None, false, tx)?;
                return Ok(());
            }
        }
        if (o.moved_from.is_some() || text.is_none())
            && let Some(row) = self.room_file_row(&from)
        {
            let mut tx = Tx::default();
            let mut releases = Vec::new();
            self.release_room_file(&mut tx, row, &mut releases);
            self.commit_editor(tx)?;
            self.end_released_room_members(releases);
        }
        // A refused disk edit here (`refused.rs`): the disk kept its bytes, and
        // a refused move or create names the record it was for.
        let paths = [Some(o.path.as_str()), o.moved_from.as_deref()];
        let refused = |id| {
            self.refused
                .get(id, &paths)
                .filter(|f| f.mine.is_some())
                .cloned()
        };
        let fence = refused(None);
        let mut holder = self.read_holder_at(&from)?;
        if holder.is_none() && from != o.path {
            holder = self.read_holder_at(&o.path)?;
        }
        if holder.is_none() && o.base.is_some() {
            // Only a file already known here can be a held one.
            holder = self.held_at(&from)?;
            if holder.is_none() && o.moved_from.is_some() {
                // A peer renamed the record too: this move is the later one.
                holder = self.record_left_without_file(None, &from)?;
            }
        }
        let id = holder.or_else(|| fence.as_ref().and_then(|f| f.id));
        let fence = refused(id).or(fence);
        let room_row = self.room_file_row(&o.path);
        // A held record collects saves.
        if let Some(i) = id
            && let Some(mut h) = self.store.hold(&i)?
        {
            let mut tx = Tx::default();
            h.mine = TextOrBlob::Text(text.clone().unwrap_or_default());
            if text.is_some() && !o.from_replaced_file {
                // The answer acts on the file where the person moved it.
                h.path.clone_from(&o.path);
            }
            h.saves += 1;
            tx.holds_put.push(h);
            tx.ack_observations.push(o.token);
            self.commit_file_choices(tx)?;
            self.push_holds();
            return Ok(());
        }
        if room_row.is_some_and(|row| row.disk.is_none())
            && let (Some(file), None, Some(i)) = (text.as_deref(), &o.moved_from, id)
            && o.provenance == Provenance::Normal
            && !o.from_replaced_file
            && self.store.disk_revision(&from)? == o.base
            && self.store.record_at(&mdbn_core::paths::path_key(&from))? == Some(i)
            && self.ingest_editor_save(i, &from, file, Some(o.token))?
        {
            return Ok(());
        }
        // What did this replica show at the path before the edit?
        let shown = id
            .map(|i| self.read_view_doc(&DiskKey::Record(i)))
            .transpose()?
            .flatten();
        if let (Some(f), Some(i)) = (&fence, id)
            && self.hold_moved_refused(i, f, &o.path, text.as_deref(), o.token)?
        {
            return Ok(());
        }
        if self.editor_row(&o.path).is_none_or(|r| r.disk.is_none())
            && o.moved_from.is_none()
            && let (Some((p, d)), Some(t)) = (&shown, &text)
            && *p == o.path
            && d == t
        {
            return self.ack_releasing(o.token, id, &o.path);
        }
        let editor_base = if id.is_some() {
            self.editor_observation_base(&o)?
        } else {
            None
        };
        // Is the record at the new path the one this file moved with?
        let moved_with_record = match &shown {
            Some((p, _)) if o.moved_from.is_some() => {
                *p == from || (id.is_some() && self.former_holder_of(&from)? == id)
            }
            _ => false,
        };
        let mut moved_only = None;
        let base = match (&shown, o.base) {
            // The new edit continues the refused one: plan it from what that
            // was based on, so anything confirmed since conflicts.
            _ if fence.is_some() => fence.as_ref().and_then(|f| f.base.clone()),
            _ if editor_base.is_some() => editor_base.map(|d| DocVersion {
                path: from.clone(),
                doc: Text::Inline(d.clone()),
            }),
            (Some((p, d)), Some(b)) if rev(d) == b => Some(DocVersion {
                path: p.clone(),
                doc: Text::Inline(d.clone()),
            }),
            (None, None) => None,
            (Some((p, d)), None) if o.moved_from.is_some() => Some(DocVersion {
                path: p.clone(),
                doc: Text::Inline(d.clone()),
            }),
            // An unedited file moved before a peer's change reached it: only the
            // move is this device's, and the change follows it.
            (Some((p, d)), Some(b))
                if moved_with_record
                    && o.provenance == Provenance::Normal
                    && text.as_deref().is_some_and(|t| rev(t) == b) =>
            {
                moved_only = Some(d.clone());
                Some(DocVersion {
                    path: p.clone(),
                    doc: Text::Inline(d.clone()),
                })
            }
            _ => {
                // The store's last-known bytes are not what this replica showed.
                if let Some(t) = &text {
                    return self.hold_unknown(id, &o, t, HoldReason::UnknownProvenance);
                }
                // The note changed while the deletion waited out the store's
                // move window. The change could not be published over a missing
                // file, so the person chooses, as when the two meet in the log.
                // A path with an editor claim is recreated by its publication.
                if o.base.is_some()
                    && self.editor_row(&o.path).is_none()
                    && let Some(id) = self.record_left_without_file(id, &o.path)?
                {
                    return self.hold_unknown(Some(id), &o, "", HoldReason::Conflict);
                }
                return self.ack(o.token);
            }
        };
        if o.provenance == Provenance::Suspect
            && let Some(t) = &text
        {
            return self.hold_unknown(id, &o, t, HoldReason::SuspectWrite);
        }
        if editor_base.is_some()
            && o.moved_from.is_none()
            && let (Some(id), Some(text)) = (id, text.as_deref())
            && self.ingest_editor_save(id, &o.path, text, Some(o.token))?
        {
            return Ok(());
        }
        // Nothing changed relative to the local view: just acknowledge.
        if let (Some((p, d)), Some(t)) = (&shown, &text)
            && *p == o.path
            && d == t
        {
            return self.ack_releasing(o.token, id, &o.path);
        }
        // Gone, and nothing here to delete (a refused create, removed).
        if shown.is_none() && text.is_none() {
            return self.ack_releasing(o.token, id, &o.path);
        }
        let id = match id {
            Some(i) => i,
            None => match self.hinted_id(&o.path)? {
                Some(i) => i,
                None => self.mint_v7(),
            },
        };
        let new = moved_only.as_ref().or(text.as_ref()).map(|t| DocVersion {
            path: o.path.clone(),
            doc: Text::Inline(t.clone()),
        });
        // Evidence from a replaced file carries a user's edit, but the
        // precondition for changing a held path still comes from the live file.
        let disk = if o.from_replaced_file && self.relevant(&o.path) {
            self.store.disk_revision(&o.path)?
        } else {
            text.as_ref().map(|t| rev(t))
        };
        self.before.insert(
            DiskKey::Record(id),
            disk.map(|rev| Shown {
                path: o.path.clone(),
                rev,
            }),
        );
        if let Some(from) = &o.moved_from
            && let Some((p, _)) = &shown
            && p == from
        {
            // The old path is gone on disk too.
        }
        let op = Op::Document(Document {
            id,
            base,
            new,
            if_revision: None,
        });
        if let Some((ops, tokens)) = batch {
            ops.push(op);
            tokens.push(o.token);
            Ok(())
        } else {
            self.capture_external(vec![op], vec![o.token])
        }
    }

    fn ingest_resource(&mut self, o: Observation, text: Option<String>) -> Result<(), StoreError> {
        let Some(doc) = text else {
            // A deleted resource file: ingested as a resource delete.
            let shown = self.read_view_doc(&DiskKey::Resource(o.path.clone()))?;
            if shown.is_none() {
                return self.ack_releasing(o.token, None, &o.path);
            }
            self.before.insert(DiskKey::Resource(o.path.clone()), None);
            return self.capture_resource(
                Op::ResourceDelete(mdbn_wire::intent::ResourceDelete {
                    path: o.path.clone(),
                    base_revision: None,
                }),
                o.token,
            );
        };
        if self
            .read_view_doc(&DiskKey::Resource(o.path.clone()))?
            .is_some_and(|(_, d)| d == doc)
        {
            return self.ack_releasing(o.token, None, &o.path);
        }
        self.before.insert(
            DiskKey::Resource(o.path.clone()),
            Some(Shown {
                path: o.path.clone(),
                rev: rev(&doc),
            }),
        );
        self.capture_resource(
            Op::ResourcePut(ResourcePut {
                path: o.path.clone(),
                doc: Text::Inline(doc),
                base_revision: None,
                must_not_exist: None,
            }),
            o.token,
        )
    }

    fn capture_resource(&mut self, op: Op, token: ObservationId) -> Result<(), StoreError> {
        // Resource writes are `api` operations (intent.md §3.6); an invalid one is
        // rejected and reported, and the file keeps the user's bytes.
        let m = self.capture(vec![op], Source::Api);
        self.capture_and_queue(m, vec![token])
    }

    pub(super) fn hold_unknown(
        &mut self,
        id: Option<B16>,
        o: &Observation,
        text: &str,
        reason: HoldReason,
    ) -> Result<(), StoreError> {
        let id = match id {
            Some(i) => i,
            None => self.mint_v7(),
        };
        let theirs = self
            .read_view_doc(&DiskKey::Record(id))?
            .map(|(_, d)| TextOrBlob::Text(d));
        let h = Hold {
            id,
            path: o.path.clone(),
            reason,
            since: self.now(),
            base: None,
            mine: TextOrBlob::Text(text.to_string()),
            theirs,
            saves: 1,
        };
        self.commit_file_choices(Tx {
            holds_put: vec![h],
            ack_observations: vec![o.token],
            ..Tx::default()
        })?;
        self.status_dirty = true;
        self.push_holds();
        Ok(())
    }

    /// A captured mutation (no session): ingest and hold resolution.
    pub(crate) fn capture(&mut self, ops: Vec<Op>, source: Source) -> Mutation {
        let instant = self.now().max(self.clock_floor + 1).max(self.log_time + 1);
        self.clock_floor = instant;
        let tz = self.host.zones.default_zone();
        let local_date = self
            .host
            .zones
            .local_date(instant, &tz)
            .unwrap_or_else(|| super::utc_date(instant));
        let id = self.mint_v7();
        let mut seed = [0u8; 32];
        self.host.entropy.fill(&mut seed);
        Mutation {
            id,
            origin: self.cfg.replica_id,
            base_seq: self.head.seq,
            clock: OpClock {
                instant,
                tz,
                local_date,
            },
            seed: B32(seed),
            source,
            ops,
            on_behalf: None,
            conflict_mode: None,
            validated_at: Some(Level::Off),
            room: None,
        }
    }

    pub(super) fn capture_external(
        &mut self,
        ops: Vec<Op>,
        tokens: Vec<ObservationId>,
    ) -> Result<(), StoreError> {
        let m = self.capture(ops, Source::External);
        self.capture_and_queue(m, tokens)
    }

    /// Plan a captured mutation at the local view and queue it, acknowledging
    /// `tokens` in the same commit. Returns the receipt.
    pub(crate) fn capture_and_queue(
        &mut self,
        m: Mutation,
        tokens: Vec<ObservationId>,
    ) -> Result<(), StoreError> {
        self.queue_mutation(m, tokens, None).map(|_| ())
    }

    pub(crate) fn queue_mutation(
        &mut self,
        m: Mutation,
        tokens: Vec<ObservationId>,
        session: Option<SessionId>,
    ) -> Result<Receipt, StoreError> {
        self.queue_mutation_inner(m, tokens, session, false, Tx::default())
    }

    /// Queue a hold's resolution and delete the hold in the SAME commit as its
    /// pending row, so neither a crash nor a refusal can leave the user's bytes
    /// unprotected: a refused resolution commits nothing and the hold stays.
    pub(crate) fn queue_hold_resolution(
        &mut self,
        m: Mutation,
        session: SessionId,
        hold: B16,
    ) -> Result<Receipt, StoreError> {
        self.queue_mutation_inner(
            m,
            Vec::new(),
            Some(session),
            false,
            Tx {
                holds_del: vec![hold],
                ..Tx::default()
            },
        )
    }

    /// Queue an attachment-runtime hold resolution and delete the hold in the
    /// SAME commit as its pending row(s) and object refs. `FileAttach` must be
    /// the sole op of its mutation (`check_row_refs`), so any conflict
    /// dismissals are queued as a sibling pending row in the same transaction.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn queue_runtime_hold_resolution(
        &mut self,
        m: mdbn_wire::attachment_runtime_v1::Mutation,
        dismiss: Vec<Op>,
        session: SessionId,
        hold: B16,
        refs: Vec<mdbn_wire::common::Hash>,
        extra_touches: Vec<String>,
        extra_meta: Vec<crate::store::MetaPut>,
    ) -> ApiResult<Receipt> {
        use super::submit::store_err;
        let id = m.id;
        let planned = {
            let cm = convert::runtime_mutation(&m, &convert::inline_only)
                .map_err(|e| ErrorCode::InvalidRequest.err(e.to_string()))?;
            let view = StoreView::new(&self.store, self.catalog.clone());
            let lv = LayerView {
                base: &view,
                layer: &self.layer,
            };
            let r = self.planner.plan(
                &cm,
                &lv,
                &PlanOptions {
                    stage: Stage::Submit {
                        level: mdbn_core::intent::Level::Off,
                    },
                },
            );
            if let Some(e) = view.error() {
                return Err(store_err(e));
            }
            match super::check_paths(r) {
                Ok(p) => p,
                Err(rej) => {
                    return Ok(rejected_receipt(id, super::submit::rejection_problem(&rej)));
                }
            }
        };
        super::attachment_upload::entry_plain(m.clone(), &planned, None)?;
        let mut touches = crate::plan::runtime_mutation_keys(&m);
        for e in &planned.effects {
            if let mdbn_core::plan::Effect::PutAttachmentFile { id, path, .. } = e {
                touches.push(crate::plan::id_key(&convert::wuuid(id)));
                touches.push(format!("p:{}", mdbn_core::paths::path_key(path)));
            }
        }
        touches.extend(extra_touches);
        touches.sort();
        touches.dedup();
        let order = self.next_order;
        let mut next_order = order + 1;
        let row = PendingRow {
            order,
            mutation: m,
            effects: Vec::new(),
            touches: touches.clone(),
            grant: None,
            uploads: Vec::new(),
            refs,
            submitted: false,
        };
        super::attachment_upload::check_row_refs(&row)?;
        let mutation = row.mutation.clone();
        let submitted = row.submitted;
        let mut pending_put = vec![row];
        let mut dismiss_meta: Option<(u64, Vec<String>, mdbn_core::plan::Planned)> = None;
        if !dismiss.is_empty() {
            let dm = self.capture(dismiss, Source::Api);
            let dcm = convert::mutation(&dm, &convert::inline_only)
                .map_err(|e| ErrorCode::InvalidRequest.err(e.to_string()))?;
            let dplanned = {
                let view = StoreView::new(&self.store, self.catalog.clone());
                let lv = LayerView {
                    base: &view,
                    layer: &self.layer,
                };
                let r = self.planner.plan(
                    &dcm,
                    &lv,
                    &PlanOptions {
                        stage: Stage::Submit {
                            level: mdbn_core::intent::Level::Off,
                        },
                    },
                );
                if let Some(e) = view.error() {
                    return Err(store_err(e));
                }
                match super::check_paths(r) {
                    Ok(p) => p,
                    Err(rej) => {
                        return Ok(rejected_receipt(id, super::submit::rejection_problem(&rej)));
                    }
                }
            };
            let deffects: Vec<mdbn_wire::entry::Effect> = dplanned
                .effects
                .iter()
                .map(convert::weffect)
                .collect::<Result<_, _>>()
                .map_err(|e| ErrorCode::Internal.err(format!("convert effect: {e:?}")))?;
            let mut dtouches = mutation_keys(&dm);
            dtouches.extend(effect_keys(&deffects));
            dtouches.extend(super::path_keys(&deffects));
            dtouches.sort();
            dtouches.dedup();
            let dorder = next_order;
            next_order += 1;
            pending_put.push(PendingRow {
                order: dorder,
                mutation: dm.into(),
                effects: deffects,
                touches: dtouches.clone(),
                grant: None,
                uploads: Vec::new(),
                refs: Vec::new(),
                submitted: false,
            });
            dismiss_meta = Some((dorder, dtouches, dplanned));
        }
        let mut meta = vec![(meta_keys::COUNTERS.into(), i64_meta(self.clock_floor))];
        meta.extend(extra_meta);
        let mut tx = Tx {
            pending_put,
            holds_del: vec![hold],
            meta,
            ..Tx::default()
        };
        let refused = self
            .release_refused(&mutation, submitted, &mut tx)
            .map_err(store_err)?;
        if let Err(error) = self.store.commit(tx) {
            if !matches!(error, StoreError::CommitAborted(_)) {
                self.committed_read_fault();
            }
            return Err(store_err(error));
        }
        self.next_order = next_order;
        self.refused_released(refused);
        self.touch.add(order, &touches);
        self.pending_keys.insert(order, touches);
        if let Some((dorder, dtouches, dplanned)) = dismiss_meta {
            let view = StoreView::new(&self.store, self.catalog.clone());
            self.layer.apply_effects(&view, &dplanned.effects);
            self.touch.add(dorder, &dtouches);
            self.pending_keys.insert(dorder, dtouches);
        }
        self.submitted_by.insert(id, session);
        self.status_dirty = true;
        Ok(self.pending_receipt(&id))
    }

    fn queue_resource_observations(
        &mut self,
        m: Mutation,
        tokens: Vec<ObservationId>,
    ) -> Result<Receipt, StoreError> {
        self.queue_mutation_inner(m, tokens, None, true, Tx::default())
    }

    pub(super) fn queue_mutation_inner(
        &mut self,
        m: Mutation,
        tokens: Vec<ObservationId>,
        session: Option<SessionId>,
        retain_on_refusal: bool,
        mut tx: Tx,
    ) -> Result<Receipt, StoreError> {
        if let Err(e) = self.check_new_record_sources(&m.ops) {
            self.record_admission_incident(e);
            if !retain_on_refusal {
                self.before.clear();
            }
            return Ok(rejected_receipt(
                m.id,
                super::record_admission::record_too_large(e)
                    .problem()
                    .clone(),
            ));
        }
        let Ok(cm) = convert::mutation(&m, &convert::inline_only) else {
            if !retain_on_refusal {
                self.ack_all(tokens)?;
            }
            return Ok(rejected_receipt(
                m.id,
                ErrorCode::InvalidRequest.problem("unconvertible"),
            ));
        };
        let planned = {
            let view = StoreView::new(&self.store, self.catalog.clone());
            let lv = LayerView {
                base: &view,
                layer: &self.layer,
            };
            let r = self.planner.plan(
                &cm,
                &lv,
                &PlanOptions {
                    stage: Stage::Submit {
                        level: mdbn_core::intent::Level::Off,
                    },
                },
            );
            if let Some(e) = view.error() {
                return Err(e);
            }
            r
        };
        let planned = super::check_paths(planned);
        let planned = match planned {
            Ok(p) => p,
            Err(rej) => {
                // An external edit is never rejected by contract; a planner refusal
                // here is a bug or a resource write that is invalid. Keep the user's
                // bytes (nothing is published) and report.
                let problem = super::submit::rejection_problem(&rej);
                if !retain_on_refusal
                    && super::refused::fences(m.source, &problem, self.store.has_files())
                {
                    // A disk edit: a durable rejection, and its files fenced with a
                    // per-file notice (`refused.rs`).
                    self.before.clear();
                    let fence = self.refused_targets(&m.clone().into(), false, &[], &problem)?;
                    self.resolve_rejected_fencing(
                        vec![(m.id, None, problem.clone())],
                        fence,
                        Tx::default(),
                    )?;
                    self.ack_all(tokens)?;
                    return Ok(rejected_receipt(m.id, problem));
                }
                if !retain_on_refusal {
                    self.ack_all(tokens)?;
                }
                self.incident(
                    mdbn_wire::client::IncidentKind::Integrity,
                    Some(mdbn_wire::common::Value::Text(format!(
                        "ingest refused: {}",
                        problem.message
                    ))),
                );
                if !retain_on_refusal {
                    self.before.clear();
                }
                return Ok(rejected_receipt(m.id, problem));
            }
        };
        if let Err(e) = self.record_write_admission().check_planned(&planned) {
            self.record_admission_incident(e);
            if !retain_on_refusal {
                self.before.clear();
            }
            return Ok(rejected_receipt(
                m.id,
                super::record_admission::record_too_large(e)
                    .problem()
                    .clone(),
            ));
        }
        // A result carrying attachment-v1 content (an ingested move or delete
        // of an attachment file) is appended in the runtime family, as submit
        // does; it layers no legacy effects until it is confirmed.
        let encoded = if super::carries_attachment(&planned) {
            Ok(Vec::new())
        } else {
            planned
                .effects
                .iter()
                .map(convert::weffect)
                .collect::<Result<Vec<_>, _>>()
        };
        let effects: Vec<mdbn_wire::entry::Effect> = match encoded {
            Ok(e) => e,
            Err(e) => {
                // The legacy log cannot carry this result (an attachment effect).
                // Like a planner refusal above: keep the user's bytes and report.
                if !retain_on_refusal {
                    self.ack_all(tokens)?;
                }
                let problem = super::unencodable_result(&e);
                self.incident(
                    mdbn_wire::client::IncidentKind::Integrity,
                    Some(mdbn_wire::common::Value::Text(format!(
                        "ingest refused: {}",
                        problem.message
                    ))),
                );
                if !retain_on_refusal {
                    self.before.clear();
                }
                return Ok(rejected_receipt(m.id, problem));
            }
        };
        let before = self.capture_effects(&effects)?;
        let mut touches = mutation_keys(&m);
        touches.extend(effect_keys(&effects));
        touches.extend(super::path_keys(&effects));
        touches.sort();
        touches.dedup();
        let order = self.next_order;
        self.next_order += 1;
        let id = m.id;
        let mutation = m.into();
        tx.ack_observations = tokens;
        tx.meta
            .push((meta_keys::COUNTERS.into(), i64_meta(self.clock_floor)));
        let refused = self.release_refused(&mutation, false, &mut tx)?;
        tx.pending_put.push(PendingRow {
            order,
            mutation,
            effects: effects.clone(),
            touches: touches.clone(),
            grant: None,
            uploads: Vec::new(),
            refs: Vec::new(),
            submitted: false,
        });
        self.stage_editor_writes(&mut tx, &effects, id)?;
        let editor_writes = self.editor_changes(&mut tx)?;
        self.store.commit(tx)?;
        self.before.extend(before);
        self.remember_editor_writes(editor_writes);
        self.refused_released(refused);
        {
            let view = StoreView::new(&self.store, self.catalog.clone());
            self.layer.apply_effects(&view, &planned.effects);
            for a in &planned.aliases {
                self.layer.apply_alias(&a.path, a.id);
            }
        }
        self.touch.add(order, &touches);
        self.pending_keys.insert(order, touches);
        if let Some(s) = session {
            self.submitted_by.insert(id, s);
        }
        self.status_dirty = true;
        let ids = super::effect_ids(&effects).into_iter().collect();
        self.notify(&ids);
        Ok(Receipt {
            relocated_from: None,
            mutation: id,
            state: ReceiptState::Pending,
            seq: None,
            status: None,
            conflicts: None,
            records: None,
            problem: None,
            published: None,
        })
    }

    fn ack_all(&mut self, tokens: Vec<ObservationId>) -> Result<(), StoreError> {
        if tokens.is_empty() {
            return Ok(());
        }
        self.store.commit(Tx {
            ack_observations: tokens,
            ..Tx::default()
        })?;
        Ok(())
    }

    // ------------------------------------------------------------ holds

    /// Prepare holds in the SAME transaction as head, effects and receipt.
    /// Only a matched origin mutation reaches this helper. Never downcast an
    /// attachment descriptor, and never hold successful siblings of a conflict.
    pub(crate) fn prepare_conflict_holds(
        &self,
        mutation: &mdbn_wire::attachment_runtime_v1::Mutation,
        conflicts: &[mdbn_wire::attachment_runtime_v1::Conflict],
        tx: &mut Tx,
        text: &impl Fn(&Text) -> crate::convert::CResult<String>,
    ) -> Result<(), StoreError> {
        use mdbn_wire::attachment_runtime_v1 as rt;
        if mutation.source != Source::External
            || mutation.origin != self.cfg.replica_id
            || (!self.store.has_files() && !self.store.materializes_attachments())
        {
            return Ok(());
        }
        let resolve =
            |t: &Text| text(t).map_err(|e| StoreError::Corrupt(format!("hold text: {e:?}")));
        for op in &mutation.ops {
            let (id, path, mine, document_base) = match op {
                rt::Op::Legacy(Op::Document(d)) => {
                    let (path, mine) = match &d.new {
                        Some(n) => (n.path.clone(), resolve(&n.doc)?),
                        None => (
                            d.base.as_ref().map(|b| b.path.clone()).unwrap_or_default(),
                            String::new(),
                        ),
                    };
                    let base = d
                        .base
                        .as_ref()
                        .map(|b| resolve(&b.doc).map(TextOrBlob::Text))
                        .transpose()?;
                    (d.id, path, TextOrBlob::Text(mine), base)
                }
                rt::Op::Legacy(Op::FilePut(f)) => {
                    (f.id, f.path.clone(), TextOrBlob::Blob(f.blob.clone()), None)
                }
                rt::Op::FileAttach(f) => (
                    f.id,
                    f.path.clone(),
                    TextOrBlob::Attachment(f.content.clone()),
                    None,
                ),
                rt::Op::OrdinaryAttachmentContinuation(f) => (
                    f.id,
                    f.path.clone(),
                    TextOrBlob::Attachment(f.content.clone()),
                    Some(hold_file_content(&f.prior)?),
                ),
                _ => continue,
            };
            let Some(conflict) = conflicts.iter().find(|c| c.id == id) else {
                continue;
            };
            if self.store.hold(&id)?.is_some() || tx.holds_put.iter().any(|h| h.id == id) {
                continue;
            }
            // Full document, not a field-level conflict side; full file content,
            // not a hash-only CAS token. Observe the exact prepared post-state.
            let theirs = if let Some(r) = tx.records_put.iter().rev().find(|r| r.id == id) {
                Some(TextOrBlob::Text(r.doc.clone()))
            } else if let Some(f) = tx.files_put.iter().rev().find(|f| f.id == id) {
                Some(hold_file_content(&f.content)?)
            } else if tx.records_del.contains(&id) || tx.files_del.contains(&id) {
                None
            } else if let Some(r) = self.store.record(&id)? {
                Some(TextOrBlob::Text(r.doc))
            } else {
                self.store
                    .file(&id)?
                    .map(|f| hold_file_content(&f.content))
                    .transpose()?
            };
            let conflict_base = match conflict.base.as_ref() {
                Some(rt::ConflictValue::Attachment(c)) => Some(TextOrBlob::Attachment(c.clone())),
                Some(rt::ConflictValue::UnindexedMarkdown(f)) => {
                    Some(hold_file_content(&f.content)?)
                }
                Some(rt::ConflictValue::Legacy(mdbn_wire::entry::ConflictValue::Blob(b))) => {
                    Some(TextOrBlob::Blob(b.clone()))
                }
                _ => None,
            };
            let base = document_base.or(conflict_base);
            let (path, mine) = match mine {
                TextOrBlob::Text(mine) => {
                    let (path, mine) = self.held_file(id, path, mine, theirs.as_ref())?;
                    (path, TextOrBlob::Text(mine))
                }
                file => (path, file),
            };
            tx.holds_put.push(Hold {
                id,
                path,
                reason: HoldReason::Conflict,
                since: self.now(),
                base,
                mine,
                theirs,
                saves: 1,
            });
        }
        Ok(())
    }

    /// Path and text (empty: deleted) of the file a hold protects, given what
    /// the losing edit captured. The file can have moved on since: later saves
    /// are queued behind that edit, and a peer's change can have been merged
    /// into it. An answer replaces only the text it was given for, so a hold
    /// that offers anything else leaves the file behind unsynced. A file that
    /// already shows `theirs` holds none of the edit, so the captured text
    /// stays the person's side.
    pub(super) fn held_file(
        &self,
        id: B16,
        path: String,
        text: String,
        theirs: Option<&TextOrBlob>,
    ) -> Result<(String, String), StoreError> {
        let (mut path, text) = self.last_captured_document(id)?.unwrap_or((path, text));
        if self.store.disk_record_at(&path) != Some(id)
            && let Some((at, _)) = self
                .store
                .disk_paths()?
                .into_iter()
                .find(|(at, _)| self.store.disk_record_at(at) == Some(id))
        {
            path = at;
        }
        // Without a readable file (or on a host that cannot read one here) the
        // captured text is what is left of the edit.
        Ok(match self.store.editor_file_base(&path) {
            Ok(FileBase::Text(live)) if !matches!(theirs, Some(TextOrBlob::Text(theirs)) if *theirs == live) => {
                (path, live)
            }
            _ => (path, text),
        })
    }

    /// Path and text (empty: deleted) of the newest disk edit of `id` still
    /// waiting for the log.
    fn last_captured_document(&self, id: B16) -> Result<Option<(String, String)>, StoreError> {
        use mdbn_wire::attachment_runtime_v1 as rt;
        for order in self
            .touch
            .affected(&[crate::plan::id_key(&id)])
            .into_iter()
            .rev()
        {
            let Some(row) = self.pending_at(order)? else {
                continue;
            };
            if row.submitted
                || row.mutation.origin != self.cfg.replica_id
                || row.mutation.source != Source::External
            {
                continue;
            }
            for op in row.mutation.ops.iter().rev() {
                if let rt::Op::Legacy(Op::Document(d)) = op
                    && d.id == id
                    && let Some(at) = d.new.as_ref().or(d.base.as_ref())
                {
                    let text = match d.new.as_ref().map(|new| &new.doc) {
                        Some(Text::Inline(text)) => text.clone(),
                        Some(Text::Index(_)) => {
                            return Err(StoreError::Corrupt("non-inline pending document".into()));
                        }
                        None => String::new(),
                    };
                    return Ok(Some((at.path.clone(), text)));
                }
            }
        }
        Ok(None)
    }

    /// The pending row at `order`. Apply deletes confirmed rows before the
    /// batch rebuilds the index, so an indexed order can already be gone.
    fn pending_at(&self, order: u64) -> Result<Option<PendingRow>, StoreError> {
        Ok(self
            .store
            .pending(order.checked_sub(1), 1)?
            .into_iter()
            .next()
            .filter(|row| row.order == order))
    }

    /// A confirmed rival must not overwrite an origin's external edit while
    /// its own result is still pending, nor after that result becomes a hold.
    /// Errors fail closed. The pending→hold handover is one apply transaction.
    pub(crate) fn file_materialization_fenced(
        &self,
        id: B16,
        path: Option<&str>,
    ) -> Result<bool, StoreError> {
        if self.store.hold(&id)?.is_some() || self.refused.fenced(Some(id), &[path]) {
            return Ok(true);
        }
        if let Some(path) = path
            && self
                .store
                .holds()?
                .iter()
                .any(|h| mdbn_core::paths::path_key(&h.path) == mdbn_core::paths::path_key(path))
        {
            return Ok(true);
        }
        self.pending_file_materialization_fenced(id, path)
    }

    /// Keep mine and a hand-edited answer are captured locally as API
    /// documents. Client submissions have their own receipt and draft owner.
    pub(super) fn resolution_document<'a>(
        &self,
        row: &'a PendingRow,
    ) -> Option<(&'a Document, &'a DocVersion)> {
        use mdbn_wire::attachment_runtime_v1 as rt;
        if row.submitted
            || row.mutation.origin != self.cfg.replica_id
            || row.mutation.source != Source::Api
        {
            return None;
        }
        match row.mutation.ops.first()? {
            rt::Op::Legacy(Op::Document(doc)) => Some((doc, doc.new.as_ref()?)),
            _ => None,
        }
    }

    fn pending_file_materialization_fenced(
        &self,
        id: B16,
        path: Option<&str>,
    ) -> Result<bool, StoreError> {
        use mdbn_wire::attachment_runtime_v1 as rt;
        let same_path = |p: &str| {
            path.is_some_and(|q| mdbn_core::paths::path_key(p) == mdbn_core::paths::path_key(q))
        };
        let mut keys = vec![crate::plan::id_key(&id)];
        if let Some(path) = path {
            keys.push(format!("p:{}", mdbn_core::paths::path_key(path)));
        }
        let on_disk = self.store.has_files() || self.store.materializes_attachments();
        for order in self.touch.affected(&keys) {
            let Some(row) = self.pending_at(order)? else {
                continue;
            };
            // Replanning against a peer edit can drop the optimistic effects
            // before append rejects the answer, or records the clash of an edit
            // submitted as a file edit. Keep the file until that and its hold
            // commit together.
            let edits = |op: &rt::Op| matches!(op, rt::Op::Legacy(Op::Document(d)) if d.id == id);
            let submitted_edit = self.store.has_files()
                && row.submitted
                && row.mutation.source == Source::External
                && row.mutation.ops.iter().any(edits);
            if row.effects.is_empty()
                && (self
                    .resolution_document(&row)
                    .is_some_and(|(doc, _)| doc.id == id)
                    || submitted_edit)
            {
                return Ok(true);
            }
            // An app's own write (no files on disk) shows its result; only disk
            // edits and answered holds keep the file as it is until confirmed.
            if row.submitted
                || row.mutation.origin != self.cfg.replica_id
                || (row.mutation.source != Source::External && !on_disk)
            {
                continue;
            }
            let is_file_op = |op: &rt::Op| {
                matches!(
                    op,
                    rt::Op::Legacy(Op::FilePut(_) | Op::FileDelete(_))
                        | rt::Op::FileAttach(_)
                        | rt::Op::OrdinaryAttachmentContinuation(_)
                )
            };
            if row.mutation.ops.iter().any(|op| match op {
                rt::Op::Legacy(Op::FilePut(f)) => f.id == id || same_path(&f.path),
                rt::Op::Legacy(Op::FileDelete(d)) => d.id == id,
                rt::Op::FileAttach(f) => f.id == id || same_path(&f.path),
                rt::Op::OrdinaryAttachmentContinuation(f) => f.id == id || same_path(&f.path),
                _ => false,
            }) || (row.mutation.ops.iter().any(is_file_op)
                && row.touches.iter().any(|t| keys.contains(t)))
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(super) fn holds_view(&self) -> Result<Vec<Hold>, StoreError> {
        let mut holds = self.store.holds()?;
        for hold in &mut holds {
            self.refresh_hold(hold)?;
        }
        Ok(holds)
    }

    // A choice can stay open while the peer edits the same record again.
    // Listing, pushing and comparing must all see the same current version.
    pub(super) fn follows_record(hold: &Hold) -> bool {
        hold.reason == HoldReason::ReadOnly || matches!(hold.mine, TextOrBlob::Text(_))
    }

    fn refresh_hold(&self, hold: &mut Hold) -> Result<(), StoreError> {
        if Self::follows_record(hold) {
            let key = if self.catalog.is_resource_path(&hold.path) {
                DiskKey::Resource(hold.path.clone())
            } else {
                DiskKey::Record(hold.id)
            };
            hold.theirs = self
                .read_view_doc(&key)?
                .map(|(_, text)| TextOrBlob::Text(text));
        }
        Ok(())
    }

    pub(crate) fn push_holds(&mut self) {
        let subs: Vec<SessionId> = self
            .sessions
            .iter()
            .filter(|(_, s)| s.holds_sub)
            .map(|(id, _)| *id)
            .collect();
        if subs.is_empty() {
            return;
        }
        let holds = self.holds_view().unwrap_or_default();
        for s in subs {
            self.pushes
                .push((s, crate::api::Push::Holds(holds.clone())));
        }
    }

    /// Resolve a hold by submitting an ordinary mutation (`replica-client-api.md` §8.1).
    pub(crate) fn resolve_hold_with(
        &mut self,
        session: SessionId,
        id: B16,
        how: HoldResolution,
        expected: Option<Hash>,
    ) -> ApiResult<Receipt> {
        use super::submit::store_err;
        let mut hold = self
            .store
            .hold(&id)
            .map_err(store_err)?
            .ok_or_else(|| ErrorCode::NotFound.err("no such hold"))?;
        // Theirs as it was when the hold fenced the file.
        let fenced_theirs = match &hold.theirs {
            Some(TextOrBlob::Text(theirs)) => Some(rev(theirs)),
            _ => None,
        };
        if let Some(revision) = expected {
            self.refresh_hold(&mut hold).map_err(store_err)?;
            let current = hold
                .choice_revision()
                .map_err(|_| ErrorCode::Internal.err("cannot encode hold"))?;
            if current != revision {
                return Err(ErrorCode::Conflict.err_with_reason(
                    crate::api::conflict_reason::HOLD_CHANGED,
                    "The versions changed. Review the file again before choosing.",
                ));
            }
        }
        if hold.reason == HoldReason::ReadOnly {
            return self.resolve_read_only_hold(session, hold, how);
        }
        let mine = match &hold.mine {
            TextOrBlob::Text(s) => s.clone(),
            TextOrBlob::Blob(_) | TextOrBlob::Attachment(_) => {
                return self.resolve_binary_hold(session, hold, how);
            }
        };
        // Publish conditionally from the local side of the hold.
        let current = self
            .read_view_doc(&DiskKey::Record(id))
            .map_err(store_err)?;
        // A late save to a displaced file can supply mine even when the live
        // path is absent. Recreate it conditionally. For an occupied path only
        // the bytes the user reviewed are safe to replace: mine, or theirs when
        // the file had already taken it.
        let disk_shown = self
            .store
            .disk_revision(&hold.path)
            .map_err(store_err)?
            .map(|known| Shown {
                path: hold.path.clone(),
                rev: if Some(known) == fenced_theirs {
                    known
                } else {
                    rev(&mine)
                },
            });
        let doc_op = |new: Option<(String, String)>| {
            Op::Document(Document {
                id,
                base: current.as_ref().map(|(p, d)| DocVersion {
                    path: p.clone(),
                    doc: Text::Inline(d.clone()),
                }),
                new: new.map(|(p, d)| DocVersion {
                    path: p,
                    doc: Text::Inline(d),
                }),
                if_revision: None,
            })
        };
        // The decision settles the conflicts recorded for this record (the one
        // that made the hold, and any other): dismiss them in the same logged
        // mutation, so no replica lists them again (§8.2). Dismissing needs
        // `records.edit`; a delete-only session leaves them listed.
        let dismiss: Vec<Op> = if self
            .require(session, crate::policy::capability::EDIT)
            .is_ok()
        {
            self.store
                .conflicts(Some(&id))
                .map_err(store_err)?
                .into_iter()
                .map(|c| {
                    Op::ConflictDismiss(mdbn_wire::intent::ConflictDismiss {
                        mutation: c.mutation,
                        record: c.conflict.id,
                    })
                })
                .collect()
        } else {
            Vec::new()
        };
        let how = match how {
            HoldResolution::KeepMine if mine.is_empty() && disk_shown.is_none() => {
                self.require(session, crate::policy::capability::DELETE)?;
                HoldResolution::Delete
            }
            other => other,
        };
        let mut ops = match how {
            HoldResolution::TakeTheirs if dismiss.is_empty() => {
                // Nothing to submit: releasing the hold is the whole decision.
                self.store
                    .commit(Tx {
                        holds_del: vec![id],
                        ..Tx::default()
                    })
                    .map_err(store_err)?;
                self.status_dirty = true;
                self.push_holds();
                self.before.insert(DiskKey::Record(id), disk_shown);
                self.materialize().map_err(store_err)?;
                return Ok(Receipt {
                    relocated_from: None,
                    mutation: id,
                    state: ReceiptState::Confirmed,
                    seq: None,
                    status: None,
                    conflicts: None,
                    records: None,
                    problem: None,
                    published: None,
                });
            }
            // Theirs stays; only the dismissals are submitted.
            HoldResolution::TakeTheirs => Vec::new(),
            HoldResolution::KeepMine => vec![doc_op(Some((hold.path.clone(), mine.clone())))],
            HoldResolution::Use(doc) => vec![doc_op(Some((hold.path.clone(), doc)))],
            // Only the version the person saw: a peer's later edit survives.
            HoldResolution::Delete => vec![Op::Delete(mdbn_wire::intent::Delete {
                id,
                base_revision: current.as_ref().map(|(_, doc)| rev(doc)),
                if_revision: None,
            })],
            HoldResolution::KeepBoth => {
                let new_id = self.mint_v7();
                let label = self
                    .conflict_label
                    .clone()
                    .unwrap_or_else(|| self.cfg.device_id.to_hex()[..8].to_string());
                let path = conflict_path(&hold.path, &label, &super::utc_date(self.now()));
                vec![Op::Create(mdbn_wire::intent::Create {
                    id: new_id,
                    path: Some(path),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline(mine.clone())),
                })]
            }
            HoldResolution::UseUpload(_) => {
                return Err(ErrorCode::InvalidRequest.err("uploads resolve file holds"));
            }
        };
        ops.extend(dismiss);
        // The hold is released only by the commit that queues the accepted
        // resolution. A crash before it, or a refusal, leaves the hold (and so
        // the user's bytes on disk) exactly as it was.
        self.before.insert(DiskKey::Record(id), disk_shown);
        let m = self.capture(ops, Source::Api);
        let r = self
            .queue_hold_resolution(m, session, id)
            .map_err(store_err)?;
        if r.state == ReceiptState::Rejected {
            self.before.remove(&DiskKey::Record(id));
        } else {
            self.status_dirty = true;
            self.push_holds();
        }
        self.materialize().map_err(store_err)?;
        self.pump();
        Ok(r)
    }

    fn resolve_binary_hold(
        &mut self,
        session: SessionId,
        hold: Hold,
        how: HoldResolution,
    ) -> ApiResult<Receipt> {
        use super::submit::store_err;
        let id = hold.id;
        let dismiss: Vec<Op> = if self
            .require(session, crate::policy::capability::EDIT)
            .is_ok()
        {
            self.store
                .conflicts(Some(&id))
                .map_err(store_err)?
                .into_iter()
                .map(|c| {
                    Op::ConflictDismiss(mdbn_wire::intent::ConflictDismiss {
                        mutation: c.mutation,
                        record: c.conflict.id,
                    })
                })
                .collect()
        } else {
            Vec::new()
        };
        // The version the person chose against. A peer's edit that arrived since
        // (or arrives before this is confirmed) survives: the log records a
        // conflict, and a kept file is held again (contract §8.1).
        let base = match &hold.theirs {
            Some(TextOrBlob::Attachment(c)) => Some(c.whole_plain_hash),
            Some(TextOrBlob::Blob(b)) => Some(b.plain_hash),
            Some(TextOrBlob::Text(_)) | None => None,
        };
        let shown_meta = match &hold.mine {
            TextOrBlob::Attachment(c) => {
                let on_disk = self
                    .store
                    .disk_revision(&hold.path)
                    .map_err(store_err)?
                    .is_some();
                vec![super::attachment_fetch::shown_meta(
                    &id,
                    on_disk.then_some((hold.path.as_str(), c.whole_plain_hash)),
                )]
            }
            TextOrBlob::Blob(_) => Vec::new(),
            TextOrBlob::Text(_) => {
                return Err(ErrorCode::Internal.err("text hold routed to binary resolver"));
            }
        };
        match how {
            HoldResolution::TakeTheirs if dismiss.is_empty() => {
                self.store
                    .commit(Tx {
                        holds_del: vec![id],
                        meta: shown_meta,
                        ..Tx::default()
                    })
                    .map_err(store_err)?;
                self.status_dirty = true;
                self.push_holds();
                self.reconcile_attachments().map_err(store_err)?;
                Ok(Receipt {
                    relocated_from: None,
                    mutation: id,
                    state: ReceiptState::Confirmed,
                    seq: None,
                    status: None,
                    conflicts: None,
                    records: None,
                    problem: None,
                    published: None,
                })
            }
            HoldResolution::TakeTheirs => {
                let m = self.capture(dismiss, Source::Api);
                let r = self
                    .queue_mutation_inner(
                        m,
                        Vec::new(),
                        Some(session),
                        false,
                        Tx {
                            holds_del: vec![id],
                            meta: shown_meta,
                            ..Tx::default()
                        },
                    )
                    .map_err(store_err)?;
                if r.state != ReceiptState::Rejected {
                    self.status_dirty = true;
                    self.push_holds();
                    self.reconcile_attachments().map_err(store_err)?;
                }
                self.pump();
                Ok(r)
            }
            HoldResolution::Delete => {
                self.require(session, crate::policy::capability::DELETE)?;
                let mut ops = vec![Op::FileDelete(mdbn_wire::intent::FileDelete {
                    id,
                    if_revision: None,
                    base,
                })];
                ops.extend(dismiss);
                let m = self.capture(ops, Source::Api);
                let r = self
                    .queue_mutation_inner(
                        m,
                        Vec::new(),
                        Some(session),
                        false,
                        Tx {
                            holds_del: vec![id],
                            meta: shown_meta,
                            ..Tx::default()
                        },
                    )
                    .map_err(store_err)?;
                if r.state != ReceiptState::Rejected {
                    self.status_dirty = true;
                    self.push_holds();
                }
                self.pump();
                Ok(r)
            }
            HoldResolution::KeepMine | HoldResolution::KeepBoth => {
                let keep_both = matches!(how, HoldResolution::KeepBoth);
                let live_path = self
                    .store
                    .file(&id)
                    .map_err(store_err)?
                    .map(|f| f.path)
                    .unwrap_or_else(|| hold.path.clone());
                match hold.mine {
                    TextOrBlob::Attachment(mine) => {
                        let refs = self
                            .attachment_inventory(&mine.reference.manifest_cipher_hash)
                            .map_err(store_err)?
                            .ok_or_else(|| {
                                ErrorCode::Unavailable
                                    .err("attachment inventory unavailable for hold resolution")
                            })?;
                        let (target_id, target_path, extra_touches) = if keep_both {
                            let label = self
                                .conflict_label
                                .clone()
                                .unwrap_or_else(|| self.cfg.device_id.to_hex()[..8].to_string());
                            (
                                self.mint_v7(),
                                conflict_path(&hold.path, &label, &super::utc_date(self.now())),
                                vec![
                                    crate::plan::id_key(&id),
                                    format!("p:{}", mdbn_core::paths::path_key(&hold.path)),
                                ],
                            )
                        } else {
                            (id, live_path, Vec::new())
                        };
                        let instant = self.capture_instant();
                        let tz = self.host.zones.default_zone();
                        let local_date = self
                            .host
                            .zones
                            .local_date(instant, &tz)
                            .ok_or_else(|| ErrorCode::Internal.err("no local date"))?;
                        let mut seed = [0u8; 32];
                        self.host.entropy.fill(&mut seed);
                        let rt_ops = vec![mdbn_wire::attachment_runtime_v1::Op::FileAttach(
                            mdbn_wire::attachment::FileAttach {
                                id: target_id,
                                path: target_path,
                                content: mine.clone(),
                                if_revision: None,
                                base: if keep_both { None } else { base },
                                mtime: Some(instant),
                            },
                        )];
                        let m = mdbn_wire::attachment_runtime_v1::Mutation {
                            id: self.mint_v7(),
                            origin: self.cfg.replica_id,
                            base_seq: self.head.seq,
                            clock: mdbn_wire::intent::OpClock {
                                instant,
                                tz,
                                local_date,
                            },
                            seed: mdbn_wire::common::B32(seed),
                            // Keeping mine publishes the file as it is on
                            // disk, so losing again must hold it again.
                            source: if keep_both {
                                Source::Api
                            } else {
                                Source::External
                            },
                            ops: rt_ops,
                            on_behalf: None,
                            conflict_mode: None,
                            validated_at: None,
                            room: None,
                        };
                        let r = self.queue_runtime_hold_resolution(
                            m,
                            dismiss,
                            session,
                            id,
                            refs,
                            extra_touches,
                            shown_meta,
                        )?;
                        if r.state != ReceiptState::Rejected {
                            self.status_dirty = true;
                            self.push_holds();
                        }
                        self.pump();
                        Ok(r)
                    }
                    TextOrBlob::Blob(blob) => {
                        let (target_id, target_path) = if keep_both {
                            let label = self
                                .conflict_label
                                .clone()
                                .unwrap_or_else(|| self.cfg.device_id.to_hex()[..8].to_string());
                            (
                                self.mint_v7(),
                                conflict_path(&hold.path, &label, &super::utc_date(self.now())),
                            )
                        } else {
                            (id, live_path)
                        };
                        let mut ops = vec![Op::FilePut(mdbn_wire::intent::FilePut {
                            id: target_id,
                            path: target_path,
                            blob,
                            if_revision: None,
                            base: if keep_both { None } else { base },
                        })];
                        ops.extend(dismiss);
                        let source = if keep_both {
                            Source::Api
                        } else {
                            Source::External
                        };
                        let m = self.capture(ops, source);
                        let r = self
                            .queue_mutation_inner(
                                m,
                                Vec::new(),
                                Some(session),
                                false,
                                Tx {
                                    holds_del: vec![id],
                                    meta: shown_meta,
                                    ..Tx::default()
                                },
                            )
                            .map_err(store_err)?;
                        if r.state != ReceiptState::Rejected {
                            self.status_dirty = true;
                            self.push_holds();
                        }
                        self.pump();
                        Ok(r)
                    }
                    TextOrBlob::Text(_) => {
                        Err(ErrorCode::Internal.err("text hold routed to binary resolver"))
                    }
                }
            }
            HoldResolution::Use(_) => {
                Err(ErrorCode::InvalidRequest.err("inline content resolves text holds"))
            }
            HoldResolution::UseUpload(_) => {
                Err(ErrorCode::InvalidRequest.err("uploads resolve file holds"))
            }
        }
    }

    fn resolve_read_only_hold(
        &mut self,
        session: SessionId,
        hold: Hold,
        how: HoldResolution,
    ) -> ApiResult<Receipt> {
        use super::submit::store_err;
        self.host_only(session)?;
        let key = if self.catalog.is_resource_path(&hold.path) {
            DiskKey::Resource(hold.path.clone())
        } else {
            DiskKey::Record(hold.id)
        };
        let shown = self
            .store
            .disk_revision(&hold.path)
            .map_err(store_err)?
            .map(|rev| Shown {
                path: hold.path.clone(),
                rev,
            });
        let keep_both = matches!(&how, HoldResolution::KeepBoth);
        let submitted = !matches!(&how, HoldResolution::TakeTheirs);
        let receipt = match how {
            HoldResolution::TakeTheirs => Receipt {
                relocated_from: None,
                mutation: hold.id,
                state: ReceiptState::Confirmed,
                seq: None,
                status: None,
                conflicts: None,
                records: None,
                problem: None,
                published: None,
            },
            HoldResolution::KeepMine | HoldResolution::KeepBoth => {
                let TextOrBlob::Text(mine) = &hold.mine else {
                    return Err(
                        ErrorCode::InvalidRequest.err("binary holds are resolved by upload")
                    );
                };
                let baseline = match &hold.base {
                    Some(TextOrBlob::Text(text)) => Some(text.as_str()),
                    None => None,
                    _ => {
                        return Err(
                            ErrorCode::InvalidRequest.err("binary holds are resolved by upload")
                        );
                    }
                };
                let current = self.read_view_doc(&key).map_err(store_err)?;
                if !keep_both
                    && (current.as_ref().map(|(_, text)| text.as_str()) != baseline
                        || current.as_ref().is_some_and(|(path, _)| {
                            mdbn_core::paths::path_key(path)
                                != mdbn_core::paths::path_key(&hold.path)
                        }))
                {
                    return Err(ErrorCode::Conflict.err_with_reason("concurrent_modification", "The synced file changed while your edit was held. Compare the versions before submitting it."));
                }
                let op = if keep_both {
                    if !matches!(&key, DiskKey::Record(_)) || shown.is_none() {
                        return Err(ErrorCode::InvalidRequest.err("keep both needs a local note"));
                    }
                    let label = self
                        .conflict_label
                        .clone()
                        .unwrap_or_else(|| self.cfg.device_id.to_hex()[..8].to_string());
                    Op::Create(mdbn_wire::intent::Create {
                        id: self.mint_v7(),
                        path: Some(conflict_path(
                            &hold.path,
                            &label,
                            &super::utc_date(self.now()),
                        )),
                        type_name: None,
                        frontmatter: None,
                        body: None,
                        document: Some(Text::Inline(mine.clone())),
                    })
                } else {
                    match &key {
                        DiskKey::Resource(path) => {
                            self.require(session, crate::policy::capability::DEFINITIONS)?;
                            if shown.is_some() {
                                Op::ResourcePut(ResourcePut {
                                    path: path.clone(),
                                    doc: Text::Inline(mine.clone()),
                                    base_revision: None,
                                    must_not_exist: None,
                                })
                            } else {
                                Op::ResourceDelete(mdbn_wire::intent::ResourceDelete {
                                    path: path.clone(),
                                    base_revision: None,
                                })
                            }
                        }
                        DiskKey::Record(id) => Op::Document(Document {
                            id: *id,
                            base: current.map(|(path, doc)| DocVersion {
                                path,
                                doc: Text::Inline(doc),
                            }),
                            new: shown.as_ref().map(|_| DocVersion {
                                path: hold.path.clone(),
                                doc: Text::Inline(mine.clone()),
                            }),
                            if_revision: None,
                        }),
                    }
                };
                // Validate with the canonical planner before capture. A real submit
                // would materialize while the hold still protects the file.
                let preview = self
                    .submit_ops(
                        session,
                        mdbn_wire::client::SubmitParams {
                            ops: vec![op.clone()],
                            mutation_id: None,
                            conflict_mode: None,
                            timezone: None,
                            allow_partial: None,
                            mutation_ids: None,
                            dry_run: Some(true),
                            include: None,
                            wait: None,
                            validation: None,
                            source: None,
                            room: None,
                        },
                    )?
                    .pop()
                    .ok_or_else(|| {
                        ErrorCode::Internal.err("hold submission returned no receipt")
                    })?;
                if preview.state == ReceiptState::Rejected {
                    return Ok(preview);
                }
                // The hold is released in the same commit as the queued submission.
                let mutation = self.capture(vec![op], Source::Api);
                let receipt = self
                    .queue_hold_resolution(mutation, session, hold.id)
                    .map_err(store_err)?;
                if receipt.state == ReceiptState::Rejected {
                    return Ok(receipt);
                }
                receipt
            }
            _ => {
                return Err(ErrorCode::InvalidRequest
                    .err("choose keep mine, keep both for a note, or take theirs to discard it"));
            }
        };
        if !submitted {
            // Discarding submits nothing: releasing the hold is the decision.
            let mut meta = Vec::new();
            if let TextOrBlob::Attachment(c) = &hold.mine {
                let on_disk = self
                    .store
                    .disk_revision(&hold.path)
                    .map_err(store_err)?
                    .is_some();
                meta.push(super::attachment_fetch::shown_meta(
                    &hold.id,
                    on_disk.then_some((hold.path.as_str(), c.whole_plain_hash)),
                ));
            }
            self.store
                .commit(Tx {
                    holds_del: vec![hold.id],
                    meta,
                    ..Tx::default()
                })
                .map_err(store_err)?;
        }
        self.before.insert(key, shown);
        self.materialize().map_err(store_err)?;
        if !submitted && matches!(&hold.mine, TextOrBlob::Attachment(_)) {
            self.reconcile_attachments().map_err(store_err)?;
        }
        self.status_dirty = true;
        self.push_holds();
        self.pump();
        Ok(receipt)
    }

    /// The map of keys awaiting publish (for tests).
    pub fn publishes_pending(&self) -> usize {
        self.before.len() + self.retry_publish.len()
    }
}

fn hold_file_content(
    content: &mdbn_wire::attachment::FileContent,
) -> Result<TextOrBlob, StoreError> {
    match content {
        mdbn_wire::attachment::FileContent::Blob(b) => Ok(TextOrBlob::Blob(b.clone())),
        mdbn_wire::attachment::FileContent::AttachmentV1(c) => {
            Ok(TextOrBlob::Attachment(c.clone()))
        }
        _ => Err(StoreError::Corrupt("unknown file content in hold".into())),
    }
}

fn rejected_receipt(id: B16, problem: mdbn_wire::client::Problem) -> Receipt {
    Receipt {
        relocated_from: None,
        mutation: id,
        state: ReceiptState::Rejected,
        seq: None,
        status: None,
        conflicts: None,
        records: None,
        problem: Some(problem),
        published: None,
    }
}

/// A host-supplied computer name made safe for a file name, at most 40
/// characters; `None` when nothing is left.
pub(crate) fn conflict_label(label: &str) -> Option<String> {
    let safe: String = label
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '\'') {
                c
            } else {
                '-'
            }
        })
        .take(40)
        .collect();
    let safe = safe.trim_matches([' ', '-']);
    (!safe.is_empty()).then(|| safe.to_string())
}

/// `name (conflict <device> <date>).ext` (`replica-client-api.md` §8.1).
pub(crate) fn conflict_path(path: &str, dev: &str, date: &str) -> String {
    match path.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.contains('/') => {
            format!("{stem} (conflict {dev} {date}).{ext}")
        }
        _ => format!("{path} (conflict {dev} {date})"),
    }
}

/// Unused-type guard for the map alias.
pub(crate) type Before = BTreeMap<DiskKey, Option<Shown>>;

/// Whether a drift is retried from the same state (the file is busy) rather than
/// left to ingest (the file holds other bytes) or settled as permanent (`read_only`).
fn retried(d: &Drift) -> bool {
    !matches!(
        d.reason.as_str(),
        "changed" | "missing" | "editor_busy" | "read_only"
    )
}

/// The disk key a publish is for.
fn publish_key(p: &Publish) -> DiskKey {
    match p {
        Publish::Write { id, path, .. } | Publish::Delete { id, path, .. } => match id {
            Some(i) => DiskKey::Record(*i),
            None => DiskKey::Resource(path.clone()),
        },
        Publish::Move { id, .. } => DiskKey::Record(*id),
    }
}

/// The disk keys a set of effects changes.
fn effect_disk_keys(effects: &[mdbn_wire::entry::Effect]) -> Vec<DiskKey> {
    use mdbn_wire::entry::Effect as E;
    effects
        .iter()
        .filter_map(|e| match e {
            E::PutRecord(p) => Some(DiskKey::Record(p.id)),
            E::RemoveRecord(p) => Some(DiskKey::Record(p.id)),
            E::PutResource(p) => Some(DiskKey::Resource(p.path.clone())),
            E::RemoveResource(p) => Some(DiskKey::Resource(p.path.clone())),
            _ => None,
        })
        .collect()
}

/// Most `not_published` outcomes kept for `receipt` (the receipt push carries it
/// when it happens).
const KEEP_NOT_PUBLISHED: usize = 4096;

/// How long a mutation may stay `publishing` (the cap every submit wait has). A
/// publish not resolved by then (a deferred batch the store never reports) ends as
/// `not_published`, so the table stays bounded.
pub const PUBLISH_WAIT_MS: i64 = 5 * 60 * 1000;

/// Mutations whose effects are not yet in the files (`receipt.published`).
#[derive(Debug, Default)]
pub(crate) struct PublishWaits {
    /// Per key, the mutations waiting for its next publish.
    waiting: BTreeMap<DiskKey, Vec<B16>>,
    /// Per mutation, keys not yet resolved, whether any was not published, and
    /// when it gives up.
    open: BTreeMap<B16, (usize, bool, i64)>,
    /// Deferred batches and the mutations each satisfies.
    batches: BTreeMap<crate::store::PublishBatch, Vec<IssuedFile>>,
    /// Recent mutations whose effects were not written.
    not_published: std::collections::VecDeque<B16>,
    /// Mutations whose state became final since the last push.
    pub(super) done: Vec<B16>,
}

impl PublishWaits {
    fn wait(&mut self, m: B16, mut keys: Vec<DiskKey>, now: i64) {
        keys.sort();
        keys.dedup();
        if keys.is_empty() {
            return;
        }
        let deadline = now.saturating_add(PUBLISH_WAIT_MS);
        for key in keys {
            self.wait_for_key(key, m, deadline);
        }
    }

    /// The mutations a publish of `key` issued now satisfies.
    fn issue(&mut self, key: &DiskKey) -> Vec<B16> {
        self.waiting.remove(key).unwrap_or_default()
    }

    fn requeue(&mut self, key: &DiskKey, ms: Vec<B16>) {
        self.waiting.entry(key.clone()).or_default().extend(ms);
    }

    pub(super) fn wait_for_key(&mut self, key: DiskKey, mutation: B16, deadline: i64) {
        let waiting = self.waiting.entry(key).or_default();
        if !waiting.contains(&mutation) {
            waiting.push(mutation);
            self.open.entry(mutation).or_insert((0, false, deadline)).0 += 1;
        }
    }

    fn resolve(&mut self, m: B16, st: PublishState) {
        let Some(e) = self.open.get_mut(&m) else {
            return;
        };
        e.0 = e.0.saturating_sub(1);
        e.1 |= st == PublishState::NotPublished;
        if e.0 > 0 {
            return;
        }
        let failed = e.1;
        self.open.remove(&m);
        if failed {
            self.record_unpublished(m);
        }
        self.done.push(m);
    }

    fn record_unpublished(&mut self, mutation: B16) {
        self.not_published.push_back(mutation);
        if self.not_published.len() > KEEP_NOT_PUBLISHED {
            self.not_published.pop_front();
        }
    }

    /// Give up on mutations past their deadline: they end as `not_published`, and
    /// nothing waits for them any more.
    fn expire(&mut self, now: i64) {
        let late: Vec<B16> = self
            .open
            .iter()
            .filter(|(_, e)| e.2 <= now)
            .map(|(m, _)| *m)
            .collect();
        if late.is_empty() {
            return;
        }
        let gone: std::collections::BTreeSet<B16> = late.iter().copied().collect();
        self.waiting.retain(|_, ms| {
            ms.retain(|m| !gone.contains(m));
            !ms.is_empty()
        });
        for issued in self.batches.values_mut() {
            for (_, ms, _) in issued.iter_mut() {
                ms.retain(|m| !gone.contains(m));
            }
        }
        self.batches.retain(|_, issued| {
            issued
                .iter()
                .any(|(_, ms, targets)| !ms.is_empty() || !targets.is_empty())
        });
        for m in late {
            if let Some(e) = self.open.get_mut(&m) {
                e.0 = 1;
            }
            self.resolve(m, PublishState::NotPublished);
        }
    }

    fn state(&self, m: &B16) -> PublishState {
        if self.open.contains_key(m) {
            PublishState::Publishing
        } else if self.not_published.contains(m) {
            PublishState::NotPublished
        } else {
            PublishState::Published
        }
    }
}

/// Flushes (of at most 64 documents each) per deferred-durability window
/// during ingest: bounds what a power loss can take back to about 4k files'
/// ingest, which the next scan redoes.
const INGEST_WINDOW_FLUSHES: u32 = 64;

/// An open deferred-durability window during one ingest round.
#[derive(Default)]
struct IngestWindow {
    open: bool,
    flushes: u32,
}

/// Split off observations of the collection configuration files
/// (`mdbase.yaml` and its lock files): they decide which other paths are
/// resources, so they are ingested first. Order is kept within each part.
fn split_config(observations: Vec<Observation>) -> (Vec<Observation>, Vec<Observation>) {
    let is_config = |p: &str| {
        p == mdbn_core::types::CONFIG_PATH
            || p == mdbn_core::types::LOCK_PATH
            || p == mdbn_core::types::PROVISION_LOCK_PATH
    };
    observations
        .into_iter()
        .partition(|o| is_config(&o.path) || o.moved_from.as_deref().is_some_and(is_config))
}

#[cfg(test)]
mod conflict_label_tests {
    use super::{conflict_label, conflict_path};

    #[test]
    fn labels_are_file_name_safe() {
        assert_eq!(conflict_label("Work PC").as_deref(), Some("Work PC"));
        assert_eq!(conflict_label(" a:b\\c ").as_deref(), Some("a-b-c"));
        assert_eq!(conflict_label(".."), None);
        assert_eq!(conflict_label("   "), None);
        assert_eq!(conflict_label(&"x".repeat(80)).map(|l| l.len()), Some(40));
        assert_eq!(
            conflict_path("n/a.md", "Work PC", "2026-10-24"),
            "n/a (conflict Work PC 2026-10-24).md"
        );
    }
}
