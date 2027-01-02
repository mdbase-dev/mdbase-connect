//! Publishing the local view, ingesting external edits, and holds, against a toy
//! file-backed store (a `MemStore` plus an in-memory "disk").

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::ops::Range;
use std::rc::Rc;

use crate::api::{ClientApi, HoldResolution, SessionAuth, SessionId};
use crate::fake::{FakeLog, FakeLogService};
use crate::log::{EndpointId, pump};
use crate::mem::MemStore;
use crate::plan::Planner;
use crate::seal::PlainSealer;
use crate::store::*;
use crate::{DeviceSecrets, Host, Replica, ReplicaConfig, UtcOnly};
use mdbn_core::host::Clock;
use mdbn_core::intent::{Mutation as CMutation, Op as COp};
use mdbn_core::plan::{
    ConflictKind, ConflictValue, Effect, PlanOptions, Planned, RecordedConflict, RejectCode,
    Rejection, Status,
};
use mdbn_core::state::StateView;
use mdbn_wire::client::{HelloParams, Hold, SubmitParams};
use mdbn_wire::common::{B16, Hash, Text, Uuid, Version};
use mdbn_wire::intent::{Create, FileInclusion, Op};

// ---------------------------------------------------------------- a toy disk store

#[derive(Default)]
pub(super) struct Disk {
    /// Keep every transaction handed to the store in `committed`.
    pub(super) keep_committed: bool,
    pub(super) committed: Vec<Tx>,
    /// For each of `committed`, whether a deferred-durability window was open.
    pub(super) committed_in_window: Vec<bool>,
    /// Publishes handed to the store while a window was open (never allowed).
    pub(super) published_in_window: u64,
    /// The row reads so far, by store method (the reads `fail_row_read` counts).
    pub(super) row_reads: Vec<&'static str>,
    read_probe: Option<(Uuid, usize)>,
    fail_confirmed_read: Option<(Uuid, String)>,
    fail_file_base_read: bool,
    skip_confirmed_reads: usize,
    fail_editor_observation: bool,
    /// Fail the row read this many reads from now.
    pub(super) fail_row_read: Option<u64>,
    files: BTreeMap<String, String>,
    /// What the store last knew was at each path.
    known: BTreeMap<String, Hash>,
    queued: Vec<Observation>,
    outstanding: BTreeMap<ObservationId, Observation>,
    next: u64,
    /// Simulate a crash after the inner commit: drop this many publish batches.
    drop_publishes: u32,
    lock_next_publish: bool,
    editor_read_settling: bool,
    editor_file_binary: bool,
    /// Simulate a crash before a commit that queues a pending row: it fails and
    /// nothing in it lands.
    fail_pending_commits: bool,
    /// Publish later, like the WASM host queue: batches wait for `complete`.
    defer: bool,
    deferred: Vec<(PublishBatch, Vec<Publish>)>,
    results: Vec<PublishResult>,
    batches: u64,
    observe_calls: u64,
    acknowledged: u64,
    publish_attempts: u64,
    max_pending: u64,
    pending_rows_read: u64,
    holds_reads: u64,
    source_paused: bool,
    current_paused: bool,
    complete_paused: bool,
    source_started: Vec<ObservationId>,
    current_started: Vec<ObservationId>,
    complete_started: u64,
    read_only: bool,
}

fn h(s: &str) -> Hash {
    mdbn_wire::hash::sha256(s.as_bytes())
}

impl Disk {
    /// Perform the deferred publishes (the host completed its file operations).
    fn complete(&mut self) {
        for (batch, ps) in std::mem::take(&mut self.deferred) {
            let drifts = ps.into_iter().filter_map(|p| self.perform(p)).collect();
            self.results.push(PublishResult { batch, drifts });
        }
    }

    fn perform(&mut self, p: Publish) -> Option<Drift> {
        if std::mem::take(&mut self.lock_next_publish) {
            return Some(Drift {
                publish: p,
                reason: "locked".into(),
            });
        }
        if self.read_only {
            return Some(Drift {
                publish: p,
                reason: "read_only".into(),
            });
        }
        let d = self;
        let ok = |d: &Disk, path: &str, e: &Expect| match e {
            Expect::Absent => !d.files.contains_key(path),
            Expect::Revision(r) => d.files.get(path).map(|s| h(s)) == Some(*r),
        };
        let drift = |p: &Publish| {
            Some(Drift {
                publish: p.clone(),
                reason: "changed".into(),
            })
        };
        match &p {
            Publish::Write {
                path,
                expect,
                content,
                ..
            } => {
                if !ok(d, path, expect) {
                    return drift(&p);
                }
                let Content::Text(t) = content else {
                    return None;
                };
                d.known.insert(path.clone(), h(t));
                d.files.insert(path.clone(), t.clone());
            }
            Publish::Delete { path, expect, .. } => {
                if !ok(d, path, expect) {
                    return drift(&p);
                }
                d.files.remove(path);
                d.known.remove(path);
            }
            Publish::Move {
                from,
                to,
                expect,
                content,
                ..
            } => {
                if !ok(d, from, expect) || d.files.contains_key(to) {
                    return drift(&p);
                }
                let old = d.files.remove(from).unwrap_or_default();
                d.known.remove(from);
                let new = match content {
                    Some(Content::Text(t)) => t.clone(),
                    _ => old,
                };
                d.known.insert(to.clone(), h(&new));
                d.files.insert(to.clone(), new);
            }
        }
        None
    }

    /// A user edit: write and queue an observation.
    fn user_write(&mut self, path: &str, text: Option<&str>) {
        match text {
            Some(t) => self.files.insert(path.into(), t.into()),
            None => self.files.remove(path),
        };
        self.next += 1;
        self.queued.push(Observation {
            from_replaced_file: false,
            token: ObservationId(self.next),
            path: path.into(),
            base: self.known.get(path).copied(),
            now: text.map(|t| Observed::Text(t.into())),
            moved_from: None,
            provenance: Provenance::Normal,
        });
    }
}

pub(super) struct DiskStore {
    pub(super) inner: MemStore,
    pub(super) disk: Rc<RefCell<Disk>>,
    /// Closing a deferred-durability window fails (an uncertain barrier).
    pub(super) barrier_fails: bool,
}

impl DiskStore {
    /// Count one row read, failing the one `fail_row_read` selects.
    fn row_read(&self, method: &'static str) -> StoreResult<()> {
        let mut d = self.disk.borrow_mut();
        d.row_reads.push(method);
        match d.fail_row_read {
            Some(0) => {
                d.fail_row_read = None;
                Err(StoreError::Io("injected row read fault".into()))
            }
            Some(n) => {
                d.fail_row_read = Some(n - 1);
                Ok(())
            }
            None => Ok(()),
        }
    }
}

impl Store for DiskStore {
    // Retains no lost-tail or own history.
    fn own_retained_stats(&self) -> StoreResult<TailStats> {
        Ok(TailStats::default())
    }
    fn own_retained(&self, _after: Seq, _limit: u32) -> StoreResult<Vec<(Seq, PendingRow)>> {
        Ok(Vec::new())
    }
    fn head(&self) -> StoreResult<Head> {
        self.inner.head()
    }
    fn record(&self, id: &Uuid) -> StoreResult<Option<RecordRow>> {
        if let Some((wanted, count)) = &mut self.disk.borrow_mut().read_probe
            && wanted == id
        {
            *count += 1;
        }
        self.row_read("record")?;
        let row = self.inner.record(id)?;
        let mut disk = self.disk.borrow_mut();
        if disk
            .fail_confirmed_read
            .as_ref()
            .is_some_and(|(target, doc)| {
                target == id && row.as_ref().is_some_and(|r| r.doc == *doc)
            })
        {
            if disk.skip_confirmed_reads != 0 {
                disk.skip_confirmed_reads -= 1;
                return Ok(row);
            }
            disk.fail_confirmed_read = None;
            return Err(StoreError::Io("transient read after confirmation".into()));
        }
        Ok(row)
    }
    fn record_at(&self, k: &str) -> StoreResult<Option<Uuid>> {
        self.row_read("record_at")?;
        self.inner.record_at(k)
    }
    fn records(&self, p: Page) -> StoreResult<Vec<RecordRow>> {
        self.inner.records(p)
    }
    fn records_in_buckets(&self, r: Range<u32>, p: Page) -> StoreResult<Vec<RecordRow>> {
        self.inner.records_in_buckets(r, p)
    }
    fn record_count(&self) -> StoreResult<u64> {
        self.inner.record_count()
    }
    fn file(&self, id: &Uuid) -> StoreResult<Option<FileRow>> {
        self.row_read("file")?;
        self.inner.file(id)
    }
    fn file_at(&self, k: &str) -> StoreResult<Option<Uuid>> {
        self.row_read("file_at")?;
        self.inner.file_at(k)
    }
    fn files(&self, p: Page) -> StoreResult<Vec<FileRow>> {
        self.inner.files(p)
    }
    fn files_in_buckets(&self, r: Range<u32>, p: Page) -> StoreResult<Vec<FileRow>> {
        self.inner.files_in_buckets(r, p)
    }
    fn resource(&self, p: &str) -> StoreResult<Option<String>> {
        self.inner.resource(p)
    }
    fn resources(&self) -> StoreResult<Vec<(String, String)>> {
        self.row_read("resources")?;
        self.inner.resources()
    }
    fn resource_paths_page(&self, p: ResourcePathPage<'_>) -> StoreResult<Vec<String>> {
        self.inner.resource_paths_page(p)
    }
    fn resource_bounded(&self, p: &str, limit: usize) -> StoreResult<Option<BoundedResource>> {
        self.inner.resource_bounded(p, limit)
    }
    fn resource_observation_batch_complete(
        &self,
        _observations: &[Observation],
    ) -> StoreResult<bool> {
        // This toy backend returns the complete queued observation set, never a prefix.
        Ok(true)
    }
    fn resource_observation_batch_complete_async<'a>(
        &'a self,
        observations: &'a [Observation],
    ) -> StoreFuture<'a, bool> {
        Box::pin(async move {
            self.disk.borrow_mut().complete_started += 1;
            std::future::poll_fn(|_| {
                if self.disk.borrow().complete_paused {
                    std::task::Poll::Pending
                } else {
                    std::task::Poll::Ready(())
                }
            })
            .await;
            self.resource_observation_batch_complete(observations)
        })
    }
    fn resource_observation_current_async<'a>(
        &'a mut self,
        o: &'a Observation,
    ) -> StoreFuture<'a, bool> {
        Box::pin(async move {
            self.disk.borrow_mut().current_started.push(o.token);
            std::future::poll_fn(|_| {
                if self.disk.borrow().current_paused {
                    std::task::Poll::Pending
                } else {
                    std::task::Poll::Ready(())
                }
            })
            .await;
            self.resource_observation_current(o)
        })
    }
    fn resource_observation_text_async<'a>(
        &'a mut self,
        o: &'a Observation,
        limit: usize,
    ) -> StoreFuture<'a, Option<String>> {
        Box::pin(async move {
            self.disk.borrow_mut().source_started.push(o.token);
            std::future::poll_fn(|_| {
                if self.disk.borrow().source_paused {
                    std::task::Poll::Pending
                } else {
                    std::task::Poll::Ready(())
                }
            })
            .await;
            self.resource_observation_text(o, limit)
        })
    }
    fn resource_observation_current(&mut self, o: &Observation) -> StoreResult<bool> {
        let d = self.disk.borrow();
        Ok(match &o.now {
            Some(Observed::Text(text)) => d.files.get(&o.path) == Some(text),
            None => !d.files.contains_key(&o.path),
            _ => false,
        })
    }
    fn resource_observation_text(
        &mut self,
        o: &Observation,
        limit: usize,
    ) -> StoreResult<Option<String>> {
        let d = self.disk.borrow();
        let Some(current) = d.files.get(&o.path) else {
            return Ok(None);
        };
        let Some(Observed::Text(observed)) = &o.now else {
            return Ok(None);
        };
        if current.len() > limit || current != observed {
            return Ok(None);
        }
        Ok(Some(current.clone()))
    }
    fn settings(&self) -> StoreResult<Option<FileInclusion>> {
        self.inner.settings()
    }
    fn tombstone(&self, id: &Uuid) -> StoreResult<Option<TombstoneRow>> {
        self.row_read("tombstone")?;
        self.inner.tombstone(id)
    }
    fn tombstones_at(&self, k: &str) -> StoreResult<Vec<TombstoneRow>> {
        self.inner.tombstones_at(k)
    }
    fn tombstones(&self, p: Page) -> StoreResult<Vec<TombstoneRow>> {
        self.inner.tombstones(p)
    }
    fn alias(&self, k: &str) -> StoreResult<Option<Uuid>> {
        self.inner.alias(k)
    }
    fn aliases(&self) -> StoreResult<Vec<AliasRow>> {
        self.inner.aliases()
    }
    fn conflicts(&self, of: Option<&Uuid>) -> StoreResult<Vec<ConflictRow>> {
        self.inner.conflicts(of)
    }
    fn conflict_count(&self) -> StoreResult<u64> {
        self.inner.conflict_count()
    }
    fn receipt(&self, m: &Uuid) -> StoreResult<Option<ReceiptRow>> {
        self.inner.receipt(m)
    }
    fn receipts(&self, a: Option<Uuid>, l: u32) -> StoreResult<Vec<ReceiptRow>> {
        self.inner.receipts(a, l)
    }
    fn referrers(&self, k: &[String]) -> StoreResult<Vec<Uuid>> {
        self.inner.referrers(k)
    }
    fn unique_holders(&self, f: &str, v: &str) -> StoreResult<Vec<Uuid>> {
        self.inner.unique_holders(f, v)
    }
    fn candidates(&self, q: &Candidate, p: Page) -> StoreResult<Vec<RecordRow>> {
        self.inner.candidates(q, p)
    }
    fn pending(&self, a: Option<u64>, l: u32) -> StoreResult<Vec<PendingRow>> {
        let rows = self.inner.pending(a, l)?;
        self.disk.borrow_mut().pending_rows_read += rows.len() as u64;
        Ok(rows)
    }
    fn pending_get(&self, m: &Uuid) -> StoreResult<Option<PendingRow>> {
        self.row_read("pending_get")?;
        self.inner.pending_get(m)
    }
    fn pending_count(&self) -> StoreResult<u64> {
        self.inner.pending_count()
    }
    fn local_receipt(&self, m: &Uuid) -> StoreResult<Option<LocalReceipt>> {
        self.inner.local_receipt(m)
    }
    fn observe_editor_file(&mut self, path: &str) -> StoreResult<Vec<Observation>> {
        let mut d = self.disk.borrow_mut();
        if std::mem::take(&mut d.fail_editor_observation) {
            return Err(StoreError::Io("transient editor read".into()));
        }
        if d.editor_read_settling || d.editor_file_binary {
            return Ok(Vec::new());
        }
        if !d.queued.iter().any(|o| o.path == path)
            && let Some(text) = d.files.get(path).cloned()
        {
            d.next += 1;
            let observation = Observation {
                from_replaced_file: false,
                token: ObservationId(d.next),
                path: path.into(),
                moved_from: None,
                base: d.known.get(path).copied(),
                now: Some(Observed::Text(text)),
                provenance: Provenance::Normal,
            };
            d.queued.push(observation);
        }
        drop(d);
        self.observe(Some(&[path.into()]))
    }
    fn editor_file_base(&self, path: &str) -> StoreResult<FileBase> {
        if std::mem::take(&mut self.disk.borrow_mut().fail_file_base_read) {
            return Err(StoreError::Io("file base unavailable".into()));
        }
        let disk = self.disk.borrow();
        if path == "a.md" && disk.editor_file_binary {
            return Ok(FileBase::Unverified);
        }
        Ok(disk
            .files
            .get(path)
            .cloned()
            .map_or(FileBase::Absent, FileBase::Text))
    }
    fn editor_outcomes(
        &self,
    ) -> StoreResult<Vec<(mdbn_wire::common::Uuid, crate::store::EditorOutcome)>> {
        self.inner.editor_outcomes()
    }
    fn editor_writes(&self) -> StoreResult<Vec<EditorWrite>> {
        self.inner.editor_writes()
    }
    fn holds(&self) -> StoreResult<Vec<Hold>> {
        self.row_read("holds")?;
        self.disk.borrow_mut().holds_reads += 1;
        self.inner.holds()
    }
    fn hold(&self, id: &Uuid) -> StoreResult<Option<Hold>> {
        self.inner.hold(id)
    }
    fn meta(&self, k: &str) -> StoreResult<Option<Vec<u8>>> {
        self.inner.meta(k)
    }
    fn transfer(&self, id: &Uuid) -> StoreResult<Option<TransferRow>> {
        self.inner.transfer(id)
    }
    fn transfer_chunk(&self, id: &Uuid, i: u64) -> StoreResult<Option<Vec<u8>>> {
        self.inner.transfer_chunk(id, i)
    }
    fn blob_size(&self, d: &Hash) -> StoreResult<Option<u64>> {
        self.inner.blob_size(d)
    }
    fn blob_read(&self, d: &Hash, o: u64, l: u64) -> StoreResult<Vec<u8>> {
        self.inner.blob_read(d, o, l)
    }
    fn mirrors_path(&self, path: &str, settings: &Option<FileInclusion>) -> StoreResult<bool> {
        Ok(!settings
            .as_ref()
            .and_then(|s| s.exclude.as_ref())
            .is_some_and(|dirs| dirs.iter().any(|d| path.starts_with(&format!("{d}/")))))
    }
    fn has_files(&self) -> bool {
        true
    }
    /// Whether a file publication completes before the next client request.
    fn publishes_immediately(&self) -> bool {
        !self.disk.borrow().defer
    }

    fn files_read_only(&self) -> bool {
        self.disk.borrow().read_only
    }

    fn durability_deferred(&self) -> bool {
        self.inner.durability_deferred()
    }
    fn defer_durability(&mut self, on: bool) -> StoreResult<()> {
        if !on && self.barrier_fails {
            return Err(StoreError::Io("barrier: outcome unknown".into()));
        }
        self.inner.defer_durability(on)
    }
    fn commit(&mut self, mut tx: Tx) -> StoreResult<CommitReport> {
        if !tx.pending_put.is_empty() && self.disk.borrow().fail_pending_commits {
            return Err(StoreError::Io("injected: crashed before the commit".into()));
        }
        let in_window = self.inner.durability_deferred();
        if self.disk.borrow().keep_committed {
            let mut d = self.disk.borrow_mut();
            d.committed.push(tx.clone());
            d.committed_in_window.push(in_window);
        }
        if in_window {
            self.disk.borrow_mut().published_in_window += tx.publish.len() as u64;
        }
        let publish = std::mem::take(&mut tx.publish);
        let acks = tx.ack_observations.clone();
        self.inner.commit(tx)?;
        let mut d = self.disk.borrow_mut();
        d.max_pending = d.max_pending.max(self.inner.pending_count()?);
        d.acknowledged += acks.len() as u64;
        d.publish_attempts += publish.len() as u64;
        // Acknowledged observations must not be reoffered by an earlier deferral.
        d.queued.retain(|o| !acks.contains(&o.token));
        // Like FileStore, acknowledge only the observed revisions in this commit.
        for token in acks {
            let Some(observation) = d.outstanding.remove(&token) else {
                continue;
            };
            if let Some(from) = observation.moved_from {
                d.known.remove(&from);
            }
            match observation.now {
                Some(Observed::Text(text)) => d.known.insert(observation.path, h(&text)),
                Some(Observed::Attachment { digest, .. }) => {
                    d.known.insert(observation.path, digest)
                }
                None => d.known.remove(&observation.path),
            };
        }
        let mut report = CommitReport::default();
        if !publish.is_empty() && d.drop_publishes > 0 {
            d.drop_publishes -= 1;
            return Ok(report);
        }
        if d.defer && !publish.is_empty() {
            d.batches += 1;
            let b = PublishBatch(d.batches);
            d.deferred.push((b, publish));
            report.deferred = Some(b);
            return Ok(report);
        }
        for p in publish {
            if let Some(dr) = d.perform(p) {
                report.drifts.push(dr);
            }
        }
        Ok(report)
    }

    fn disk_revision(&self, path: &str) -> StoreResult<Option<Hash>> {
        Ok(self.disk.borrow().known.get(path).copied())
    }

    fn disk_paths(&self) -> StoreResult<Vec<(String, Hash)>> {
        Ok(self
            .disk
            .borrow()
            .known
            .iter()
            .map(|(p, h)| (p.clone(), *h))
            .collect())
    }

    fn take_publish_results(&mut self) -> Vec<PublishResult> {
        std::mem::take(&mut self.disk.borrow_mut().results)
    }

    fn observe(&mut self, _paths: Option<&[String]>) -> StoreResult<Vec<Observation>> {
        let mut d = self.disk.borrow_mut();
        d.observe_calls += 1;
        let observations = std::mem::take(&mut d.queued);
        for o in &observations {
            d.outstanding.insert(o.token, o.clone());
        }
        Ok(observations)
    }

    fn defer_disk_observations(&mut self, tokens: &[ObservationId]) -> StoreResult<()> {
        let mut d = self.disk.borrow_mut();
        let mut queued: std::collections::BTreeSet<_> = d.queued.iter().map(|o| o.token).collect();
        for token in tokens {
            if let Some(o) = d.outstanding.get(token).cloned()
                && queued.insert(*token)
            {
                d.queued.push(o);
            }
        }
        Ok(())
    }
}

#[test]
fn public_disk_watch_is_quarantined_until_known_retry_or_terminal_reopen() {
    use crate::replica::DiskKey;
    for terminal in [false, true] {
        let svc = FakeLogService::new();
        let mut a = node(&svc, 1);
        settle(&mut [&mut a]);
        let target = crate::testkit::TestControlPlane::new(COL).revoke(&svc, B16([109; 16]));
        if terminal {
            a.r.store().inner.fail_unknown_commits(1);
        } else {
            a.r.store().inner.fail_commits(1);
        }
        let item = mdbn_wire::log_service::SeqItem {
            seq: target,
            item: mdbn_wire::common::Bytes(svc.items(&COL)[target as usize - 1].clone()),
        };
        a.r.apply_items(vec![item.clone()]);
        assert_eq!(a.r.requires_reopen(), terminal);
        a.disk.borrow_mut().results.push(PublishResult {
            batch: PublishBatch(u64::MAX),
            drifts: Vec::new(),
        });
        a.r.on_store_progress();
        assert_eq!(
            a.disk.borrow().results.len(),
            1,
            "fault/recovery must not consume late publication callbacks"
        );
        a.disk.borrow_mut().results.clear();
        a.disk
            .borrow_mut()
            .user_write("while-paused.md", Some("unacknowledged user edit"));
        let observations = a.disk.borrow().queued.clone();
        let counts = {
            let d = a.disk.borrow();
            (d.observe_calls, d.acknowledged, d.publish_attempts)
        };
        let commits = a.r.store().inner.data().borrow().commits;
        assert!(a.r.observe(None).is_err());
        a.r.ingest(observations);
        // Even invalid namespace observations must not be auto-acknowledged.
        a.r.ingest(vec![Observation {
            from_replaced_file: false,
            token: ObservationId(999),
            path: "../invalid.md".into(),
            base: None,
            now: None,
            moved_from: None,
            provenance: Provenance::Normal,
        }]);
        let key = DiskKey::Record(B16([0xaa; 16]));
        a.r.before.insert(key.clone(), None);
        a.r.retry_publish.insert(key, None);
        let before = a.r.before.clone();
        let retry = a.r.retry_publish.clone();
        assert!(a.r.materialize().is_err());
        a.r.retry_publishes();
        assert_eq!(
            a.r.before, before,
            "paused materialization retains its evidence"
        );
        assert_eq!(a.r.retry_publish, retry);
        assert_eq!(a.r.store().inner.data().borrow().commits, commits);
        assert_eq!(
            a.r.store().pending_count().unwrap(),
            0,
            "no capture/planning"
        );
        {
            let d = a.disk.borrow();
            assert_eq!(
                (d.observe_calls, d.acknowledged, d.publish_attempts),
                counts
            );
            assert_eq!(d.queued.len(), 1, "watcher evidence was not consumed");
            assert_eq!(d.files["while-paused.md"], "unacknowledged user edit");
        }
        if terminal {
            let cfg = a.r.cfg.clone();
            let store = a.r.into_store();
            a.r = Replica::open(
                cfg,
                store,
                Box::new(TestPlanner),
                Box::new(PlainSealer::for_device(B16([101; 16]))),
                Host {
                    clock: Box::new(TestClock(Rc::new(Cell::new(1_700_000_000_000)))),
                    entropy: Box::new(crate::crypto::TestEntropy::new(1)),
                    zones: Box::new(UtcOnly),
                },
                DeviceSecrets {
                    sign_sk: [1; 32],
                    kem_sk: [1; 32],
                },
            )
            .unwrap();
        } else {
            a.r.apply_items(vec![item]);
            assert!(!a.r.is_apply_recovering());
        }
        assert!(!a.r.requires_reopen());
        // Fresh observation after recovery captures and acknowledges the retained
        // user bytes, rather than discarding them or using a stale queued plan.
        let ack_before = a.disk.borrow().acknowledged;
        a.r.observe(None).unwrap();
        assert!(a.disk.borrow().queued.is_empty());
        assert!(a.disk.borrow().acknowledged > ack_before);
        assert!(a.r.store().pending_count().unwrap() > 0);
        assert_eq!(
            a.disk.borrow().files["while-paused.md"],
            "unacknowledged user edit"
        );
    }
}

// ---------------------------------------------------------------- planner and host

/// Creates; documents merge by "base equals current → apply, else conflict, keep current".
struct TestPlanner;

impl Planner for TestPlanner {
    fn plan(
        &self,
        m: &CMutation,
        state: &dyn StateView,
        _o: &PlanOptions,
    ) -> Result<Planned, Rejection> {
        let mut out = Planned::noop();
        for op in &m.ops {
            match op {
                COp::Create(c) => {
                    let path = c.path.clone().unwrap_or_default();
                    if state
                        .at_path_key(&mdbn_core::paths::path_key(&path))
                        .is_some()
                    {
                        return Err(Rejection::new(
                            RejectCode::Conflict,
                            Some("path_taken"),
                            "taken",
                        ));
                    }
                    out.effects.push(Effect::PutRecord {
                        id: c.id,
                        path,
                        doc: c.document.clone().unwrap_or_default(),
                    });
                }
                COp::Document(d) => {
                    let cur = state.record(&d.id);
                    let base_ok = match (&d.base, &cur) {
                        (Some(b), Some(c)) => b.doc == *c.source && b.path == c.path,
                        (None, None) => true,
                        (None, Some(_)) => false,
                        (Some(_), None) => true,
                    };
                    if base_ok {
                        match &d.new {
                            Some(n) => out.effects.push(Effect::PutRecord {
                                id: d.id,
                                path: n.path.clone(),
                                doc: n.doc.clone(),
                            }),
                            None => {
                                if let Some(c) = cur {
                                    out.effects.push(Effect::RemoveRecord {
                                        id: d.id,
                                        path: c.path,
                                    });
                                }
                            }
                        }
                    } else {
                        out.status = Status::Conflicted;
                        out.conflicts.push(RecordedConflict {
                            kind: ConflictKind::Body,
                            id: d.id,
                            field: None,
                            base: None,
                            kept: ConflictValue::Text(
                                cur.map(|c| c.source.to_string()).unwrap_or_default(),
                            ),
                            lost: ConflictValue::Text(
                                d.new.as_ref().map(|n| n.doc.clone()).unwrap_or_default(),
                            ),
                        });
                    }
                }
                // Applying removes the dismissed row; nothing to plan.
                COp::ConflictDismiss(_) => {}
                _ => {
                    return Err(Rejection::new(
                        RejectCode::InvalidRequest,
                        None,
                        "unsupported",
                    ));
                }
            }
        }
        Ok(out)
    }
}

pub(super) struct TestClock(pub(super) Rc<Cell<u64>>);
impl Clock for TestClock {
    fn now_ms(&self) -> u64 {
        self.0.get()
    }
}

const COL: B16 = B16([7; 16]);

struct Node {
    r: Replica<DiskStore>,
    log: FakeLog,
    s: SessionId,
    disk: Rc<RefCell<Disk>>,
    clock: Rc<Cell<u64>>,
}

fn node(svc: &FakeLogService, n: u8) -> Node {
    node_mode(svc, n, mdbn_wire::client::SyncMode::Synced)
}

#[test]
fn planner_stalled_promotion_preserves_ordinary_file_on_disk() {
    use crate::log::{LogPort, LogRequest, LogResponse};
    use mdbn_wire::attachment_runtime_v1 as rt;
    use mdbn_wire::ordinary_file_promotion::{OrdinaryFileToRecord, ReindexOrdinaryFile};
    let mut node = node(&FakeLogService::new(), 1);
    let id = B16([52; 16]);
    let path = "a.base";
    let document = "views: []\n";
    let mut source = super::unindexed_async::node();
    let (content, objects) =
        super::unindexed_async::contents(&mut source, document.as_bytes(), false);
    node.r.sealer = source.r.sealer;
    let refs = objects.keys().copied().collect::<Vec<_>>();
    node.r
        .store
        .commit(Tx {
            files_put: vec![FileRow {
                id,
                path: path.into(),
                path_key: path.into(),
                content: content.clone(),
                kind: mdbn_wire::unindexed_markdown::FileKindV1::Ordinary,
                media: mdbn_wire::intent::MediaClass::Other,
                modified_seq: 0,
                mtime: None,
                bucket: 0,
                local: FileLocal::Remote,
            }],
            ..Tx::default()
        })
        .unwrap();
    node.disk
        .borrow_mut()
        .files
        .insert(path.into(), document.into());
    node.disk
        .borrow_mut()
        .known
        .insert(path.into(), h(document));
    let mut payload = super::unindexed_async::payload(content.clone());
    payload.mutation.source = mdbn_wire::intent::Source::Api;
    payload.mutation.ops = vec![rt::Op::OrdinaryFileToRecord(OrdinaryFileToRecord {
        id,
        path: path.into(),
        doc: Text::Inline(document.into()),
        prior: content,
    })];
    payload.effects = vec![rt::Effect::ReindexOrdinaryFile(ReindexOrdinaryFile {
        id,
        path: path.into(),
        doc: Text::Inline(document.into()),
    })];
    let sem = mdbn_core::semantics::SEM;
    payload.sem = Version {
        major: sem.major,
        minor: sem.minor,
    };
    let before_head = node.r.head;
    let before_policy = node.r.policy.clone();
    let before_disk = node.disk.borrow().files.clone();
    let before_bookkeeping = node.r.before.clone();
    let mut changed = std::collections::BTreeSet::new();
    let head = Head {
        seq: before_head.seq + 1,
        chain: mdbn_wire::hash::chain_hash(&[0x80]),
    };
    node.r.retaining = Some(TailRow {
        seq: head.seq,
        item: vec![0x80],
        applied_at: 0,
    });
    let writer = node.r.cfg.device_id;
    assert!(matches!(
        node.r
            .test_apply_authorized_unindexed_with_refs(
                head.seq,
                head,
                payload.clone(),
                &mut changed,
                writer,
                &refs,
            )
            .unwrap(),
        crate::replica::apply::Outcome::SourcePending
    ));
    for call in node.r.take_log_calls() {
        if let LogRequest::GetObject { address, .. } = call.request {
            let bytes = objects[&address].clone();
            node.r.on_unindexed_source_reply(
                head,
                call.id,
                Ok(LogResponse::GetObject {
                    size: bytes.len() as u64,
                    checksum: mdbn_wire::hash::sha256(&bytes),
                    bytes,
                }),
            );
        }
    }
    let outcome = node
        .r
        .test_apply_authorized_unindexed_with_refs(
            head.seq,
            head,
            payload,
            &mut changed,
            writer,
            &refs,
        )
        .unwrap();
    assert!(
        matches!(
            outcome,
            crate::replica::apply::Outcome::Stall(
                mdbn_wire::client::IncidentKind::UpgradeRequired,
                _
            )
        ),
        "{outcome:?}"
    );
    assert_eq!(node.r.head, before_head);
    assert_eq!(node.r.store.head().unwrap(), before_head);
    assert_eq!(node.r.policy, before_policy);
    assert_eq!(node.r.before, before_bookkeeping);
    assert!(changed.is_empty());
    assert!(node.r.store.file(&id).unwrap().is_some());
    assert!(node.r.store.record(&id).unwrap().is_none());
    node.r.materialize().unwrap();
    assert_eq!(node.disk.borrow().files, before_disk);
    assert_eq!(
        node.file(path).as_deref(),
        Some(document),
        "a stalled entry must not publish deletion of the unchanged ordinary holder"
    );
}

fn node_mode(svc: &FakeLogService, n: u8, mode: mdbn_wire::client::SyncMode) -> Node {
    let clock = Rc::new(Cell::new(1_700_000_000_000));
    let disk = Rc::new(RefCell::new(Disk::default()));
    let store = DiskStore {
        inner: MemStore::new(),
        disk: disk.clone(),
        barrier_fails: false,
    };
    let cfg = ReplicaConfig {
        collection: COL,
        replica_id: B16([n; 16]),
        device_id: B16([n + 100; 16]),
        mode,
        log_endpoint: EndpointId(1),
        verify: false,
        runtime_version: "test".into(),
        trusted_roots: vec![crate::testkit::TEST_ROOT],
        e2e: false,
        trusted_signers: (101..=109u8).map(|d| B16([d; 16])).collect(),
        user_enabled_cloud_copy: false,
        chosen_state: None,
        key_grants_only: false,
        expected_genesis: None,
        policy_pins: None,
    };
    if mode == mdbn_wire::client::SyncMode::Synced && svc.head(&COL).0 == 0 {
        let devs: Vec<B16> = (101..=109u8).map(|d| B16([d; 16])).collect();
        crate::testkit::TestControlPlane::new(COL).bootstrap(
            svc,
            mdbn_wire::policy::CState::E2e,
            &devs,
        );
    }
    let host = Host {
        clock: Box::new(TestClock(clock.clone())),
        entropy: Box::new(crate::crypto::TestEntropy::new(n)),
        zones: Box::new(UtcOnly),
    };
    let mut r = Replica::open(
        cfg,
        store,
        Box::new(TestPlanner),
        Box::new(PlainSealer::for_device(B16([n + 100; 16]))),
        host,
        DeviceSecrets {
            sign_sk: [n; 32],
            kem_sk: [n; 32],
        },
    )
    .unwrap();
    let (s, _) = r
        .hello(
            SessionAuth::Host,
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "t".into(),
                client_version: "0".into(),
                features: None,
                timezone: None,
            },
        )
        .unwrap();
    Node {
        r,
        log: svc.client(B16([n + 100; 16])),
        s,
        disk,
        clock,
    }
}

impl Node {
    fn step(&mut self) {
        self.r.observe(None).unwrap();
        pump(&mut self.r, &mut self.log, 100);
        self.r.tick();
    }
    fn file(&self, p: &str) -> Option<String> {
        self.disk.borrow().files.get(p).cloned()
    }
}

fn settle(ns: &mut [&mut Node]) {
    for _ in 0..10 {
        for n in ns.iter_mut() {
            n.step();
        }
    }
}

#[test]
fn a_private_disk_edit_over_the_sealed_entry_limit_keeps_its_bytes() {
    use crate::seal::KeyringSealer;
    use mdbn_wire::client::{ReceiptState, SyncMode};
    use mdbn_wire::policy::CState;

    static WARNINGS: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());

    let svc = FakeLogService::new();
    let device_id = B16([101; 16]);
    let (sign_sk, kem_sk) = ([0x31; 32], [0x32; 32]);
    crate::testkit::TestControlPlane::signed(COL).genesis_with_keys(
        &svc,
        CState::E2e,
        device_id,
        &sign_sk,
        &kem_sk,
    );
    let disk = Rc::new(RefCell::new(Disk::default()));
    let clock = Rc::new(Cell::new(1_700_000_000_000));
    let mut replica = Replica::open(
        ReplicaConfig {
            collection: COL,
            replica_id: B16([1; 16]),
            device_id,
            mode: SyncMode::Synced,
            log_endpoint: EndpointId(1),
            verify: true,
            runtime_version: "test".into(),
            trusted_roots: vec![crate::testkit::signed_root()],
            e2e: true,
            trusted_signers: vec![],
            user_enabled_cloud_copy: false,
            chosen_state: Some(CState::E2e),
            key_grants_only: false,
            expected_genesis: None,
            policy_pins: None,
        },
        DiskStore {
            inner: MemStore::new(),
            disk: disk.clone(),
            barrier_fails: false,
        },
        Box::new(crate::plan::CorePlanner),
        Box::new(KeyringSealer::new(COL, device_id, &sign_sk, &kem_sk)),
        Host {
            clock: Box::new(TestClock(clock)),
            entropy: Box::new(crate::crypto::TestEntropy::new(1)),
            zones: Box::new(UtcOnly),
        },
        DeviceSecrets { sign_sk, kem_sk },
    )
    .unwrap();
    replica.set_refused_file_warning(|path, code| {
        WARNINGS.lock().unwrap().push((path.into(), code.into()))
    });
    let mut log = svc.client(device_id);
    pump(&mut replica, &mut log, 100);
    assert_eq!(replica.sealer.current_epoch(), Some(1));

    let path = "journal.md";
    let original = format!("{}\n", "x".repeat(99)).repeat(3450);
    let edited = format!("{original}{}\n", "y".repeat(99));
    disk.borrow_mut().keep_committed = true;
    let mut save = |replica: &mut Replica<DiskStore>, text: &str| {
        disk.borrow_mut().user_write(path, Some(text));
        replica.observe(None).unwrap();
        pump(replica, &mut log, 100);
        let receipts: Vec<_> = disk
            .borrow_mut()
            .committed
            .drain(..)
            .flat_map(|tx| tx.local_receipts_put)
            .collect();
        let [receipt]: [LocalReceipt; 1] = receipts.try_into().unwrap();
        receipt
    };

    let receipt = save(&mut replica, &original);
    assert_eq!(receipt.state, ReceiptState::Confirmed);
    let receipt = save(&mut replica, &edited);
    assert_eq!(receipt.state, ReceiptState::Confirmed);
    assert!(disk.borrow().files[path] == edited);
    let confirmed_head = replica.head();

    // Even with the new document shared, old + new now exceed the sealed bound.
    let oversized = format!("{edited}{}", "z".repeat(400_000));
    let receipt = save(&mut replica, &oversized);
    assert_eq!(receipt.state, ReceiptState::Rejected);
    let problem = receipt.problem.unwrap();
    assert_eq!(problem.code, "too_large");
    assert_eq!(problem.message, "the entry exceeds 1 MiB");
    assert_eq!(replica.head(), confirmed_head);
    assert_eq!(replica.store().pending_count().unwrap(), 0);
    assert!(
        disk.borrow().files[path] == oversized,
        "the confirmed version overwrote the rejected edit ({} bytes on disk, expected {})",
        disk.borrow().files[path].len(),
        oversized.len(),
    );
    let notices: Vec<_> = replica
        .refused_files()
        .map(|(path, problem, deleted)| (path, problem.code.as_str(), deleted))
        .collect();
    assert_eq!(notices, [(path, "too_large", false)]);
    assert_eq!(
        WARNINGS.lock().unwrap().as_slice(),
        [(path.to_owned(), "too_large".to_owned())]
    );
}

fn create(n: &mut Node, id: u8, path: &str, doc: &str) -> mdbn_wire::client::Receipt {
    n.r.submit(
        n.s,
        SubmitParams {
            ops: vec![Op::Create(Create {
                id: B16([id; 16]),
                path: Some(path.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline(doc.into())),
            })],
            mutation_id: None,
            conflict_mode: None,
            timezone: None,
            allow_partial: None,
            mutation_ids: None,
            dry_run: None,
            include: None,
            wait: None,
            validation: None,
            source: None,
            room: None,
        },
    )
    .unwrap()
    .remove(0)
}

#[test]
fn local_and_remote_writes_are_published() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "one");
    assert_eq!(a.file("a.md").as_deref(), Some("one"), "optimistic publish");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("a.md").as_deref(), Some("one"), "remote publish");
}

#[test]
fn oversized_new_synced_observation_retains_user_bytes_without_ack_or_publish() {
    use mdbn_wire::client::IncidentKind;
    use mdbn_wire::common::Value;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    settle(&mut [&mut a]);
    let source = "é".repeat(mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES / 2 + 1);
    let (acks, publishes) = {
        let disk = a.disk.borrow();
        (disk.acknowledged, disk.publish_attempts)
    };
    let head = a.r.head();
    a.disk.borrow_mut().user_write("large.md", Some(&source));
    a.r.observe(None).unwrap();
    assert_eq!(a.file("large.md").as_deref(), Some(source.as_str()));
    assert_eq!(a.disk.borrow().acknowledged, acks);
    assert_eq!(a.disk.borrow().publish_attempts, publishes);
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert_eq!(a.r.store().record_count().unwrap(), 0);
    assert_eq!(a.r.head(), head);
    assert!(
        !a.r.requires_reopen(),
        "a known source refusal is not an uncertain store outcome"
    );
    assert!(a.r.status(a.s).unwrap().incidents.iter().any(|incident| {
        incident.kind == IncidentKind::QuotaExceeded
            && matches!(&incident.details, Some(Value::Map(details)) if details.iter().any(|(key, value)| key == "reason" && value == &Value::Text("record_too_large".into())))
    }));
}

/// Exchange calls as `settle` does, refusing every append over quota.
fn settle_refusing_appends(n: &mut Node) -> usize {
    use crate::log::{LogClient, LogPort};
    let mut refused = 0;
    for _ in 0..100 {
        n.r.observe(None).unwrap();
        for call in n.r.take_log_calls() {
            let reply = if matches!(call.request, crate::log::LogRequest::Append(_)) {
                refused += 1;
                Err(crate::log::LogError::code(
                    crate::log::LogErrorCode::QuotaExceeded,
                ))
            } else {
                n.log.call(call.request)
            };
            n.r.on_log_reply(call.id, reply);
        }
        n.r.tick();
    }
    refused
}

#[test]
fn quota_refused_entries_retry_without_a_restart_and_clear_the_incident() {
    use mdbn_wire::client::IncidentKind;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let quota = |n: &Node| {
        n.r.sync_status()
            .incidents
            .iter()
            .any(|incident| incident.kind == IncidentKind::QuotaExceeded)
    };
    create(&mut a, 1, "quota.md", "waiting for room");
    assert_eq!(settle_refusing_appends(&mut a), 1);
    assert!(quota(&a));
    assert_eq!(a.r.store().pending_count().unwrap(), 1, "the entry is kept");
    let retry = a.r.tuning.quota_retry_ms;
    assert_eq!(
        a.r.next_wakeup(),
        Some(a.r.now() + i64::try_from(retry).unwrap()),
        "the host wakes the replica for the retry"
    );

    a.clock.set(a.clock.get() + retry - 1);
    assert_eq!(
        settle_refusing_appends(&mut a),
        0,
        "no retry before the delay"
    );

    // Still full: the next attempt waits again rather than stopping.
    a.clock.set(a.clock.get() + 1);
    assert_eq!(settle_refusing_appends(&mut a), 1);
    assert!(quota(&a));
    assert_eq!(a.r.store().pending_count().unwrap(), 1);

    a.clock.set(a.clock.get() + retry);
    settle(&mut [&mut a]);
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert!(!quota(&a), "an accepted append clears the refusal");
}

#[test]
fn an_accepted_append_keeps_a_record_size_refusal() {
    use mdbn_wire::client::IncidentKind;
    use mdbn_wire::common::Value;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let reason = Value::Map(vec![(
        "reason".into(),
        Value::Text("record_too_large".into()),
    )]);
    a.r.incident(IncidentKind::QuotaExceeded, Some(reason));
    create(&mut a, 1, "fine.md", "fits");
    settle(&mut [&mut a]);
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert!(
        a.r.sync_status()
            .incidents
            .iter()
            .any(|incident| incident.kind == IncidentKind::QuotaExceeded)
    );
}

#[test]
fn oversized_synced_edit_does_not_overwrite_user_bytes_and_a_reduced_edit_can_sync() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    create(&mut a, 1, "edit.md", "original");
    settle(&mut [&mut a]);
    let source = "x".repeat(mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES + 1);
    let (acks, publishes) = {
        let disk = a.disk.borrow();
        (disk.acknowledged, disk.publish_attempts)
    };
    let head = a.r.head();
    a.disk.borrow_mut().user_write("edit.md", Some(&source));
    a.r.observe(None).unwrap();
    assert_eq!(a.file("edit.md").as_deref(), Some(source.as_str()));
    assert_eq!(a.disk.borrow().acknowledged, acks);
    assert_eq!(a.disk.borrow().publish_attempts, publishes);
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert_eq!(
        a.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        "original"
    );
    assert_eq!(a.r.head(), head);
    a.disk.borrow_mut().user_write("edit.md", Some("reduced"));
    settle(&mut [&mut a]);
    assert!(a.disk.borrow().acknowledged > acks);
    assert_eq!(a.file("edit.md").as_deref(), Some("reduced"));
    assert_eq!(
        a.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        "reduced"
    );
}

#[test]
fn external_edits_sync() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    for n in [&a, &b] {
        n.disk.borrow_mut().keep_committed = true;
    }
    create(&mut a, 1, "a.md", "one");
    settle(&mut [&mut a, &mut b]);
    b.disk.borrow_mut().user_write("a.md", Some("two"));
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.file("a.md").as_deref(), Some("two"));
    assert_eq!(a.r.head(), b.r.head());
    // A new file on disk becomes a record everywhere.
    a.disk.borrow_mut().user_write("new.md", Some("fresh"));
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("new.md").as_deref(), Some("fresh"));
    // A delete on disk deletes everywhere.
    b.disk.borrow_mut().user_write("new.md", None);
    settle(&mut [&mut a, &mut b]);
    assert!(a.file("new.md").is_none());
    // Synced ingest never defers durability: its entries leave the device.
    // (Applying them back from the log does, one window per applied page.)
    for n in [&a, &b] {
        let d = n.disk.borrow();
        let ingested = d
            .committed
            .iter()
            .zip(&d.committed_in_window)
            .filter(|(tx, _)| !tx.pending_put.is_empty())
            .map(|(_, in_window)| *in_window)
            .collect::<Vec<_>>();
        assert!(!ingested.is_empty());
        assert!(ingested.iter().all(|in_window| !in_window));
        let (opened, closed) = n.r.store().inner.data().borrow().windows;
        assert_eq!(opened, closed);
    }
}

fn move_file(n: &mut Node, from: &str, to: &str, text: &str) {
    let mut disk = n.disk.borrow_mut();
    let base = disk.known.get(from).copied();
    disk.files.remove(from);
    disk.user_write(to, Some(text));
    let observation = disk.queued.last_mut().unwrap();
    observation.moved_from = Some(from.into());
    observation.base = base;
}

fn set_member_role(svc: &FakeLogService, nodes: &mut [&mut Node], role: mdbn_wire::policy::Role) {
    use mdbn_wire::policy::{MemberSet, PolicyOp, Role};
    let mut cp = crate::testkit::TestControlPlane::new(COL);
    cp.append(
        svc,
        vec![
            PolicyOp::MemberSet(MemberSet {
                account: B16([0xab; 16]),
                role: Role::Owner,
            }),
            PolicyOp::MemberSet(MemberSet {
                account: crate::testkit::TEST_OWNER,
                role,
            }),
        ],
    );
    settle(nodes);
}

#[test]
fn viewer_bulk_scan_holds_in_batches_before_an_upgrade_can_release_edits() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    set_member_role(&svc, &mut [&mut a], Role::Viewer);
    a.r.subscribe_holds(a.s).unwrap();
    for i in 0..193 {
        a.disk
            .borrow_mut()
            .user_write(&format!("viewer-{i}.md"), Some("held"));
    }
    let commits = a.r.store().inner.data().borrow().commits;
    let reads = a.disk.borrow().holds_reads;
    assert!(a.r.observe_changes().unwrap().is_empty());
    assert_eq!(a.r.store().inner.data().borrow().commits - commits, 4);
    assert!(
        a.disk.borrow().holds_reads - reads <= 4,
        "hold reads and notifications are per scan, never per file"
    );
    assert_eq!(
        a.r.take_pushes()
            .iter()
            .filter(|(_, p)| matches!(p, crate::api::Push::Holds(_)))
            .count(),
        1
    );
    assert_eq!(a.r.list_holds(a.s).unwrap().len(), 193);
    set_member_role(&svc, &mut [&mut a], Role::Editor);
    assert_eq!(a.r.sync_status().pending, 0);
    assert_eq!(a.r.list_holds(a.s).unwrap().len(), 193);
}

#[test]
fn viewer_disk_changes_wait_for_explicit_choice_after_upgrade_and_restart() {
    use mdbn_wire::{client::HoldReason, policy::Role};
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "edit.md", "owner");
    create(&mut a, 2, "delete.md", "keep");
    create(&mut a, 3, "rename.md", "rename me");
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Viewer);
    b.disk.borrow_mut().user_write("edit.md", Some("viewer"));
    b.disk.borrow_mut().user_write("delete.md", None);
    b.disk
        .borrow_mut()
        .user_write("new.md", Some("new viewer file"));
    b.disk
        .borrow_mut()
        .user_write("_types/viewer.md", Some("invalid type source"));
    {
        let mut disk = b.disk.borrow_mut();
        let base = disk.known.get("rename.md").copied();
        disk.files.remove("rename.md");
        disk.user_write("renamed.md", Some("rename me"));
        let observation = disk.queued.last_mut().unwrap();
        observation.moved_from = Some("rename.md".into());
        observation.base = base;
    }
    assert!(
        b.r.observe_changes().unwrap().is_empty(),
        "Viewer refusals are durable before an upgrade can release the daemon queue"
    );
    settle(&mut [&mut a, &mut b]);
    let holds = b.r.store().holds().unwrap();
    assert_eq!(holds.len(), 6);
    assert!(holds.iter().all(|h| h.reason == HoldReason::ReadOnly));
    assert_eq!(b.r.sync_status().pending, 0);
    assert_eq!(a.file("edit.md").as_deref(), Some("owner"));
    assert_eq!(a.file("delete.md").as_deref(), Some("keep"));
    assert!(a.file("new.md").is_none());
    assert!(b.r.store().resource("_types/viewer.md").unwrap().is_none());
    assert!(
        !b.r.sync_status()
            .incidents
            .iter()
            .any(|i| i.kind == mdbn_wire::client::IncidentKind::Integrity),
        "a refused type must not invalidate readiness"
    );
    let edit = holds.iter().find(|h| h.path == "edit.md").unwrap().id;
    assert!(
        b.r.resolve_hold(b.s, edit, HoldResolution::KeepMine)
            .is_err()
    );
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Editor);
    let store = b.r.into_store();
    let mut b = reopen(&svc, 2, store, b.log, b.disk);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.r.store().holds().unwrap().len(), 6);
    assert_eq!(b.r.sync_status().pending, 0);
    assert_eq!(a.file("edit.md").as_deref(), Some("owner"));
    assert_eq!(a.file("delete.md").as_deref(), Some("keep"));
    assert!(a.file("new.md").is_none());
    assert_eq!(a.file("rename.md").as_deref(), Some("rename me"));
    assert!(a.file("renamed.md").is_none());
    for hold in holds {
        let choice = if hold.path.starts_with("_types/") {
            HoldResolution::TakeTheirs
        } else {
            HoldResolution::KeepMine
        };
        b.r.resolve_hold(b.s, hold.id, choice).unwrap();
        settle(&mut [&mut a, &mut b]);
    }
    assert_eq!(a.file("edit.md").as_deref(), Some("viewer"));
    assert!(a.file("delete.md").is_none());
    assert_eq!(a.file("new.md").as_deref(), Some("new viewer file"));
    assert!(a.file("rename.md").is_none());
    assert_eq!(a.file("renamed.md").as_deref(), Some("rename me"));
    assert!(b.file("_types/viewer.md").is_none());
    assert!(b.r.store().holds().unwrap().is_empty());
}

#[test]
fn viewer_can_discard_a_held_edit_and_new_file_without_write_access() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Viewer);
    b.disk.borrow_mut().user_write("a.md", None);
    b.disk.borrow_mut().user_write("new.md", Some("local"));
    settle(&mut [&mut a, &mut b]);
    for hold in b.r.store().holds().unwrap() {
        b.r.resolve_hold(b.s, hold.id, HoldResolution::TakeTheirs)
            .unwrap();
    }
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("a.md").as_deref(), Some("original"));
    assert!(b.file("new.md").is_none());
    assert_eq!(b.r.sync_status().pending, 0);
    assert!(b.r.store().holds().unwrap().is_empty());
}

#[test]
fn host_writes_recheck_current_role_and_leave_no_viewer_pending() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.r.subscribe_status(a.s).unwrap();
    set_member_role(&svc, &mut [&mut a], Role::Viewer);
    assert_eq!(a.r.status(a.s).unwrap().grant.unwrap().role, Role::Viewer);
    assert!(a.r.take_pushes().iter().any(|(session, push)| *session == a.s
        && matches!(push, crate::api::Push::Status(status) if status.grant.as_ref().is_some_and(|g| g.role == Role::Viewer))));
    let (viewer_session, hello) =
        a.r.hello(
            SessionAuth::Host,
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "viewer".into(),
                client_version: "0".into(),
                features: None,
                timezone: None,
            },
        )
        .unwrap();
    assert_eq!(hello.grant.role, Role::Viewer);
    assert_eq!(hello.grant.capabilities, vec!["collection.read"]);
    a.r.close(viewer_session);
    assert!(
        !a.r.status(a.s)
            .unwrap()
            .incidents
            .iter()
            .any(|i| i.kind == mdbn_wire::client::IncidentKind::ReadOnly),
        "Viewer is a role, not a sync error"
    );
    let mut request = SubmitParams {
        ops: vec![Op::Create(Create {
            id: B16([44; 16]),
            path: Some("refused.md".into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline("viewer".into())),
        })],
        mutation_id: None,
        conflict_mode: None,
        timezone: None,
        allow_partial: None,
        mutation_ids: None,
        dry_run: None,
        include: None,
        wait: None,
        validation: None,
        source: None,
        room: None,
    };
    let error = a.r.submit(a.s, request.clone()).unwrap_err();
    assert_eq!(error.problem().reason.as_deref(), Some("read_only"));
    assert_eq!(a.r.sync_status().pending, 0);
    set_member_role(&svc, &mut [&mut a], Role::Editor);
    assert_eq!(a.r.status(a.s).unwrap().grant.unwrap().role, Role::Editor);
    assert!(a.r.take_pushes().iter().any(|(session, push)| *session == a.s
        && matches!(push, crate::api::Push::Status(status) if status.grant.as_ref().is_some_and(|g| g.role == Role::Editor))));
    request.ops[0] = Op::Create(Create {
        id: B16([45; 16]),
        path: Some("allowed.md".into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline("editor".into())),
    });
    a.r.submit(a.s, request).unwrap();
    settle(&mut [&mut a]);
    assert_eq!(a.file("allowed.md").as_deref(), Some("editor"));
}

#[test]
fn read_only_hold_preserves_newer_synced_edits_until_discard() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Viewer);
    b.disk.borrow_mut().user_write("a.md", Some("viewer edit"));
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Editor);
    b.r.subscribe_holds(b.s).unwrap();
    b.r.take_pushes();
    a.disk
        .borrow_mut()
        .user_write("a.md", Some("newer synced edit"));
    settle(&mut [&mut a, &mut b]);
    let hold = b.r.list_holds(b.s).unwrap().remove(0);
    assert!(b.r.take_pushes().iter().any(
        |(_, push)| matches!(push, crate::api::Push::Holds(holds) if holds == &vec![hold.clone()])
    ));
    assert_eq!(
        hold.base,
        Some(mdbn_wire::snapshot::TextOrBlob::Text("original".into()))
    );
    assert_eq!(
        hold.theirs,
        Some(mdbn_wire::snapshot::TextOrBlob::Text(
            "newer synced edit".into()
        ))
    );
    let error =
        b.r.resolve_hold(b.s, hold.id, HoldResolution::KeepMine)
            .unwrap_err();
    assert_eq!(
        error.problem().reason.as_deref(),
        Some("concurrent_modification")
    );
    assert_eq!(b.file("a.md").as_deref(), Some("viewer edit"));
    assert_eq!(b.r.store().holds().unwrap().len(), 1);
    assert_eq!(b.r.sync_status().pending, 0);
    b.r.resolve_hold(b.s, hold.id, HoldResolution::TakeTheirs)
        .unwrap();
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.file("a.md").as_deref(), Some("newer synced edit"));
    assert_eq!(b.file("a.md").as_deref(), Some("newer synced edit"));
}

#[test]
fn read_only_conflict_can_keep_both_without_overwriting_the_synced_note() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    b.r.set_conflict_label("Work PC");
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Viewer);
    b.disk.borrow_mut().user_write("a.md", Some("viewer edit"));
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Editor);
    a.disk
        .borrow_mut()
        .user_write("a.md", Some("newer synced edit"));
    settle(&mut [&mut a, &mut b]);
    let id = b.r.list_holds(b.s).unwrap()[0].id;
    assert!(b.r.resolve_hold(b.s, id, HoldResolution::KeepMine).is_err());
    b.r.resolve_hold(b.s, id, HoldResolution::KeepBoth).unwrap();
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.file("a.md").as_deref(), Some("newer synced edit"));
    assert_eq!(b.file("a.md").as_deref(), Some("newer synced edit"));
    let copies: Vec<_> = a
        .disk
        .borrow()
        .files
        .iter()
        .filter(|(path, _)| path.contains(" (conflict "))
        .map(|(path, doc)| (path.clone(), doc.clone()))
        .collect();
    assert_eq!(copies.len(), 1);
    assert!(copies[0].0.starts_with("a (conflict Work PC "));
    assert_eq!(copies[0].1, "viewer edit");
    assert_eq!(b.file(&copies[0].0).as_deref(), Some("viewer edit"));
    assert!(b.r.list_holds(b.s).unwrap().is_empty());
}

#[test]
fn viewer_rename_and_recreate_preserve_two_independent_holds() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Viewer);
    {
        let mut disk = b.disk.borrow_mut();
        let base = disk.known.get("a.md").copied();
        disk.files.remove("a.md");
        disk.user_write("b.md", Some("viewer renamed"));
        let observation = disk.queued.last_mut().unwrap();
        observation.moved_from = Some("a.md".into());
        observation.base = base;
    }
    settle(&mut [&mut a, &mut b]);
    b.disk
        .borrow_mut()
        .user_write("a.md", Some("viewer recreated"));
    settle(&mut [&mut a, &mut b]);
    let holds = b.r.list_holds(b.s).unwrap();
    assert_eq!(holds.len(), 2);
    let renamed = holds.iter().find(|hold| hold.path == "b.md").unwrap();
    let recreated = holds.iter().find(|hold| hold.path == "a.md").unwrap();
    assert_ne!(renamed.id, recreated.id);
    assert_eq!(
        recreated.base,
        Some(mdbn_wire::snapshot::TextOrBlob::Text("original".into()))
    );
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Editor);
    b.disk
        .borrow_mut()
        .user_write("b.md", Some("viewer saved again"));
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.r.sync_status().pending, 0);
    assert_eq!(b.r.list_holds(b.s).unwrap().len(), 2);
    assert_eq!(a.file("a.md").as_deref(), Some("original"));
    assert!(a.file("b.md").is_none());
    b.r.resolve_hold(b.s, renamed.id, HoldResolution::KeepMine)
        .unwrap();
    settle(&mut [&mut a, &mut b]);
    b.r.resolve_hold(b.s, recreated.id, HoldResolution::KeepMine)
        .unwrap();
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.file("a.md").as_deref(), Some("viewer recreated"));
    assert_eq!(a.file("b.md").as_deref(), Some("viewer saved again"));
}

#[test]
fn read_only_hold_does_not_undo_a_synced_rename() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Viewer);
    b.disk.borrow_mut().user_write("a.md", Some("viewer edit"));
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Editor);
    {
        let mut disk = a.disk.borrow_mut();
        let base = disk.known.get("a.md").copied();
        disk.files.remove("a.md");
        disk.user_write("b.md", Some("original"));
        let observation = disk.queued.last_mut().unwrap();
        observation.moved_from = Some("a.md".into());
        observation.base = base;
    }
    settle(&mut [&mut a, &mut b]);
    let id = b.r.list_holds(b.s).unwrap()[0].id;
    let error =
        b.r.resolve_hold(b.s, id, HoldResolution::KeepMine)
            .unwrap_err();
    assert_eq!(
        error.problem().reason.as_deref(),
        Some("concurrent_modification")
    );
    b.r.resolve_hold(b.s, id, HoldResolution::KeepBoth).unwrap();
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.file("b.md").as_deref(), Some("original"));
    assert_eq!(b.file("b.md").as_deref(), Some("original"));
    assert!(a.file("a.md").is_none());
    assert!(b.file("a.md").is_none());
}

#[test]
fn discarding_view_only_definition_moves_restores_the_original_after_restart() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a]);
    let source = "---\nkind: mdbase.type\nname: task\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n";
    a.disk
        .borrow_mut()
        .user_write("_types/task.md", Some(source));
    settle(&mut [&mut a]);
    set_member_role(&svc, &mut [&mut a], Role::Viewer);
    for (from, to) in [
        ("_types/task.md", "_types/moved.md"),
        ("_types/moved.md", "_types/moved-again.md"),
    ] {
        let mut disk = a.disk.borrow_mut();
        let base = disk.known.get(from).copied();
        disk.files.remove(from);
        disk.user_write(to, Some(source));
        let observation = disk.queued.last_mut().unwrap();
        observation.moved_from = Some(from.into());
        observation.base = base;
        drop(disk);
        settle(&mut [&mut a]);
    }
    assert_eq!(a.r.list_holds(a.s).unwrap().len(), 3);
    assert_eq!(a.r.sync_status().pending, 0);
    let store = a.r.into_store();
    let mut a = reopen(&svc, 1, store, a.log, a.disk);
    for hold in a.r.list_holds(a.s).unwrap() {
        a.r.resolve_hold(a.s, hold.id, HoldResolution::TakeTheirs)
            .unwrap();
    }
    settle(&mut [&mut a]);
    assert_eq!(a.file("_types/task.md").as_deref(), Some(source));
    assert!(a.file("_types/moved.md").is_none());
    assert!(a.file("_types/moved-again.md").is_none());
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
}

#[test]
fn moving_onto_a_read_only_hold_also_holds_the_source_after_upgrade() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "source.md", "source");
    create(&mut a, 2, "target.md", "target");
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Viewer);
    b.disk.borrow_mut().user_write("target.md", Some("viewer"));
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Editor);
    move_file(&mut b, "source.md", "target.md", "source");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.r.list_holds(b.s).unwrap().len(), 2);
    assert_eq!(b.r.sync_status().pending, 0);
    for hold in b.r.list_holds(b.s).unwrap() {
        b.r.resolve_hold(b.s, hold.id, HoldResolution::TakeTheirs)
            .unwrap();
    }
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("source.md").as_deref(), Some("source"));
    assert_eq!(b.file("target.md").as_deref(), Some("target"));
}

#[test]
fn discarding_a_viewer_move_does_not_delete_its_unmanaged_destination() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a]);
    set_member_role(&svc, &mut [&mut a], Role::Viewer);
    move_file(&mut a, "a.md", ".private/a.md", "original");
    settle(&mut [&mut a]);
    let holds = a.r.list_holds(a.s).unwrap();
    assert_eq!(holds.len(), 1);
    assert_eq!(holds[0].path, "a.md");
    a.r.resolve_hold(a.s, holds[0].id, HoldResolution::TakeTheirs)
        .unwrap();
    settle(&mut [&mut a]);
    assert_eq!(a.file("a.md").as_deref(), Some("original"));
    assert_eq!(a.file(".private/a.md").as_deref(), Some("original"));
}

#[test]
fn viewer_case_only_rename_can_be_submitted_after_upgrade() {
    use mdbn_wire::policy::Role;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "A.md", "original");
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Viewer);
    move_file(&mut b, "A.md", "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    let hold = b.r.list_holds(b.s).unwrap().remove(0);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Editor);
    b.r.resolve_hold(b.s, hold.id, HoldResolution::KeepMine)
        .unwrap();
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.file("a.md").as_deref(), Some("original"));
    assert!(a.file("A.md").is_none());
    assert!(b.r.list_holds(b.s).unwrap().is_empty());
}

#[test]
fn a_disk_edit_warns_with_its_planner_refusal() {
    static WARNINGS: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let path = "task.md";
    create(&mut a, 1, path, "original");
    settle(&mut [&mut a]);
    struct Refuse;
    impl Planner for Refuse {
        fn plan(
            &self,
            _: &CMutation,
            _: &dyn StateView,
            _: &PlanOptions,
        ) -> Result<Planned, Rejection> {
            Err(Rejection::new(
                RejectCode::Conflict,
                Some("at_head"),
                "planner refused edit",
            ))
        }
    }
    a.r.planner = Box::new(Refuse);
    a.r.set_refused_file_warning(|path, code| {
        WARNINGS.lock().unwrap().push((path.into(), code.into()));
    });
    a.disk.borrow_mut().user_write(path, Some("edited"));
    settle(&mut [&mut a]);
    let [(held, problem, false)] = a.r.refused_files().collect::<Vec<_>>()[..] else {
        panic!("expected one refused edit");
    };
    assert_eq!(held, path);
    assert_eq!(problem.code, "conflict");
    assert_eq!(a.file(path).as_deref(), Some("edited"));
    assert_eq!(
        WARNINGS.lock().unwrap().as_slice(),
        [(path.into(), problem.code.clone())]
    );
}

#[test]
fn read_only_definition_submission_validates_before_releasing_the_hold() {
    use mdbn_wire::{
        client::{IncidentKind, ReceiptState},
        policy::Role,
    };
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    set_member_role(&svc, &mut [&mut a], Role::Viewer);
    a.disk
        .borrow_mut()
        .user_write("_types/task.md", Some("invalid type source"));
    settle(&mut [&mut a]);
    set_member_role(&svc, &mut [&mut a], Role::Editor);
    let id = a.r.list_holds(a.s).unwrap()[0].id;
    let receipt = a.r.resolve_hold(a.s, id, HoldResolution::KeepMine).unwrap();
    assert_eq!(receipt.state, ReceiptState::Rejected);
    assert_eq!(a.r.list_holds(a.s).unwrap().len(), 1);
    assert_eq!(a.r.sync_status().pending, 0);
    assert!(
        !a.r.sync_status()
            .incidents
            .iter()
            .any(|i| i.kind == IncidentKind::Integrity)
    );
    a.disk
        .borrow_mut()
        .user_write("_types/task.md", Some("---\nkind: mdbase.type\nname: task\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n"));
    settle(&mut [&mut a]);
    let receipt = a.r.resolve_hold(a.s, id, HoldResolution::KeepMine).unwrap();
    assert_ne!(receipt.state, ReceiptState::Rejected);
    settle(&mut [&mut a]);
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
    assert!(a.r.store().resource("_types/task.md").unwrap().is_some());
}

#[test]
fn viewer_saves_preserve_an_existing_conflict_hold() {
    use mdbn_wire::{client::HoldReason, policy::Role};
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "base");
    settle(&mut [&mut a, &mut b]);
    a.disk.borrow_mut().user_write("a.md", Some("mine A"));
    b.disk.borrow_mut().user_write("a.md", Some("mine B"));
    a.step();
    b.step();
    settle(&mut [&mut a, &mut b]);
    set_member_role(&svc, &mut [&mut a, &mut b], Role::Viewer);
    let loser = if a.r.store().holds().unwrap().is_empty() {
        &mut b
    } else {
        &mut a
    };
    let before = loser.r.list_holds(loser.s).unwrap().remove(0);
    assert_eq!(before.reason, HoldReason::Conflict);
    loser
        .disk
        .borrow_mut()
        .user_write("a.md", Some("viewer save"));
    loser.step();
    let after = loser.r.list_holds(loser.s).unwrap().remove(0);
    assert_eq!(after.id, before.id);
    assert_eq!(after.reason, before.reason);
    assert_eq!(after.base, before.base);
    assert_eq!(after.theirs, before.theirs);
    assert_eq!(after.saves, before.saves + 1);
    assert_eq!(loser.r.sync_status().pending, 0);
}

#[test]
fn concurrent_disk_edits_hold_the_loser() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "base");
    settle(&mut [&mut a, &mut b]);
    a.disk.borrow_mut().user_write("a.md", Some("mine A"));
    b.disk.borrow_mut().user_write("a.md", Some("mine B"));
    a.step();
    b.step();
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.r.head(), b.r.head());
    let held_a = a.r.list_holds(a.s).unwrap();
    let held_b = b.r.list_holds(b.s).unwrap();
    assert_eq!(held_a.len() + held_b.len(), 1, "exactly the loser is held");
    let (loser, mine) = if held_a.is_empty() {
        (&mut b, "mine B")
    } else {
        (&mut a, "mine A")
    };
    assert_eq!(
        loser.file("a.md").as_deref(),
        Some(mine),
        "the user's bytes are kept"
    );
    // Later saves are collected into the hold.
    loser
        .disk
        .borrow_mut()
        .user_write("a.md", Some("mine again"));
    loser.step();
    let h = loser.r.list_holds(loser.s).unwrap();
    assert_eq!(h[0].saves, 2);
    // Keep mine: it propagates.
    let id = h[0].id;
    loser
        .r
        .resolve_hold(loser.s, id, HoldResolution::KeepMine)
        .unwrap();
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.file("a.md").as_deref(), Some("mine again"));
    assert_eq!(b.file("a.md").as_deref(), Some("mine again"));
    assert!(a.r.list_holds(a.s).unwrap().is_empty() && b.r.list_holds(b.s).unwrap().is_empty());
}

#[test]
fn keeping_a_local_unlink_requires_delete_permission() {
    use mdbn_wire::snapshot::TextOrBlob;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let grant = B16([33; 16]);
    crate::testkit::TestControlPlane::new(COL).approved_grant(
        &svc,
        grant,
        [33; 32],
        &["records.read", "records.edit"],
        None,
        a.r.cfg.device_id,
    );
    settle(&mut [&mut a]);
    let (app, _) =
        a.r.hello(
            SessionAuth::Grant {
                grant,
                client_pk: [33; 32],
            },
            editor_hello(),
        )
        .unwrap();
    let id = B16([8; 16]);
    let hold = Hold {
        id,
        path: "missing.md".into(),
        reason: mdbn_wire::client::HoldReason::Conflict,
        since: 1,
        base: Some(TextOrBlob::Text("A".into())),
        mine: TextOrBlob::Text(String::new()),
        theirs: Some(TextOrBlob::Text("B".into())),
        saves: 1,
    };
    a.r.store_mut()
        .commit(Tx {
            holds_put: vec![hold.clone()],
            ..Tx::default()
        })
        .unwrap();
    let denied =
        a.r.resolve_hold(app, id, HoldResolution::KeepMine)
            .unwrap_err();
    assert_eq!(denied.code(), Some(crate::api::ErrorCode::Forbidden));
    assert_eq!(a.r.store().hold(&id).unwrap(), Some(hold));
}

/// A hold decision settles the conflict it came from on every replica (the
/// dismissal is logged with the decision), and a kept copy is named after the
/// host's computer label.
#[test]
fn resolving_a_hold_dismisses_its_conflicts_everywhere() {
    for how in [
        HoldResolution::KeepMine,
        HoldResolution::TakeTheirs,
        HoldResolution::KeepBoth,
    ] {
        let svc = FakeLogService::new();
        let mut a = node(&svc, 1);
        let mut b = node(&svc, 2);
        a.r.set_conflict_label("Callum's laptop/2");
        b.r.set_conflict_label("Callum's laptop/2");
        create(&mut a, 1, "a.md", "base");
        settle(&mut [&mut a, &mut b]);
        a.disk.borrow_mut().user_write("a.md", Some("mine A"));
        b.disk.borrow_mut().user_write("a.md", Some("mine B"));
        a.step();
        b.step();
        settle(&mut [&mut a, &mut b]);
        let loser = if a.r.list_holds(a.s).unwrap().is_empty() {
            &mut b
        } else {
            &mut a
        };
        let id = loser.r.list_holds(loser.s).unwrap()[0].id;
        assert!(
            !loser.r.list_conflicts(loser.s, None).unwrap().is_empty(),
            "the held edit recorded a conflict"
        );
        loser.r.resolve_hold(loser.s, id, how.clone()).unwrap();
        settle(&mut [&mut a, &mut b]);
        for n in [&mut a, &mut b] {
            assert!(n.r.list_holds(n.s).unwrap().is_empty(), "{how:?}");
            assert!(
                n.r.list_conflicts(n.s, None).unwrap().is_empty(),
                "{how:?}: no replica lists the decided conflict"
            );
        }
        if matches!(how, HoldResolution::KeepBoth) {
            let copies: Vec<String> = a
                .disk
                .borrow()
                .files
                .keys()
                .filter(|p| p.starts_with("a (conflict "))
                .cloned()
                .collect();
            assert_eq!(copies.len(), 1, "{copies:?}");
            assert!(
                copies[0].starts_with("a (conflict Callum's laptop-2 "),
                "{copies:?}"
            );
        }
    }
}

#[test]
fn an_open_choice_follows_the_peer_and_refuses_the_old_answer() {
    use mdbn_wire::snapshot::TextOrBlob;
    let svc = FakeLogService::new();
    let (mut holder, mut peer, _, mine) = held_conflict(&svc);
    holder.r.subscribe_holds(holder.s).unwrap();
    let seen = holder.r.list_holds(holder.s).unwrap().remove(0);
    peer.disk.borrow_mut().user_write("a.md", Some("latest"));
    settle(&mut [&mut holder, &mut peer]);
    let current = holder.r.list_holds(holder.s).unwrap().remove(0);
    assert_eq!(current.theirs, Some(TextOrBlob::Text("latest".into())));
    assert!(holder.r.take_pushes().iter().any(
        |(_, push)| matches!(push, crate::api::Push::Holds(holds) if holds == &vec![current.clone()])
    ));
    let err = holder
        .r
        .resolve_hold_if(
            holder.s,
            seen.id,
            HoldResolution::KeepMine,
            Some(seen.choice_revision().unwrap()),
        )
        .unwrap_err();
    assert_eq!(err.problem().reason.as_deref(), Some("hold_changed"));
    assert_eq!(holder.file("a.md").as_deref(), Some(mine));
    assert_eq!(holder.r.sync_status().pending, 0);
}

#[test]
fn a_delayed_answer_cannot_settle_a_second_choice_on_the_same_record() {
    let svc = FakeLogService::new();
    let (mut holder, mut peer, _, _) = held_conflict(&svc);
    let other = editor_session(&mut holder);
    let first = holder.r.list_holds(other).unwrap().remove(0);
    let seen = Some(first.choice_revision().unwrap());
    holder
        .r
        .resolve_hold_if(holder.s, first.id, HoldResolution::TakeTheirs, seen)
        .unwrap();
    settle(&mut [&mut holder, &mut peer]);
    holder.disk.borrow_mut().user_write("a.md", Some("plum"));
    peer.disk.borrow_mut().user_write("a.md", Some("orange"));
    peer.step();
    holder.step();
    settle(&mut [&mut peer, &mut holder]);
    let second = holder.r.list_holds(other).unwrap().remove(0);
    assert_eq!(first.id, second.id);
    assert_ne!(first.mine, second.mine);
    let head = holder.r.head();
    for action in [
        HoldResolution::TakeTheirs,
        HoldResolution::KeepMine,
        HoldResolution::KeepBoth,
        HoldResolution::Delete,
        HoldResolution::Use("old draft".into()),
    ] {
        let err = holder
            .r
            .resolve_hold_if(other, first.id, action, seen)
            .unwrap_err();
        assert_eq!(err.problem().code, "conflict");
        assert_eq!(err.problem().reason.as_deref(), Some("hold_changed"));
    }
    settle(&mut [&mut holder, &mut peer]);
    assert_eq!(holder.r.head(), head);
    assert_eq!(holder.r.list_holds(other).unwrap(), vec![second.clone()]);
    assert_eq!(holder.file("a.md").as_deref(), Some("plum"));
    holder
        .r
        .resolve_hold_if(
            other,
            second.id,
            HoldResolution::TakeTheirs,
            Some(second.choice_revision().unwrap()),
        )
        .unwrap();
    settle(&mut [&mut holder, &mut peer]);
    assert!(holder.r.list_holds(other).unwrap().is_empty());
    assert_eq!(holder.file("a.md").as_deref(), Some("orange"));
}

/// Two replicas edit `a.md` concurrently; returns (loser, winner, loser's
/// replica number, the loser's held bytes).
fn held_conflict(svc: &FakeLogService) -> (Node, Node, u8, &'static str) {
    let mut a = node(svc, 1);
    let mut b = node(svc, 2);
    create(&mut a, 1, "a.md", "base");
    settle(&mut [&mut a, &mut b]);
    a.disk.borrow_mut().user_write("a.md", Some("mine A"));
    b.disk.borrow_mut().user_write("a.md", Some("mine B"));
    a.step();
    b.step();
    settle(&mut [&mut a, &mut b]);
    let mut out = if a.r.list_holds(a.s).unwrap().is_empty() {
        (b, a, 2, "mine B")
    } else {
        (a, b, 1, "mine A")
    };
    assert_eq!(out.0.r.list_holds(out.0.s).unwrap().len(), 1);
    assert_eq!(out.0.file("a.md").as_deref(), Some(out.3));
    out
}

fn restart(svc: &FakeLogService, n: u8, node: Node) -> Node {
    let Node {
        mut r, log, disk, ..
    } = node;
    let planner = std::mem::replace(&mut r.planner, Box::new(TestPlanner));
    reopen_mode(
        svc,
        n,
        mdbn_wire::client::SyncMode::Synced,
        r.into_store(),
        log,
        disk,
        planner,
    )
}

/// The hold is released only by the commit that queues the decision: a crash
/// before that commit lands leaves the hold, and the user's bytes on disk.
#[test]
fn a_crash_before_the_resolution_commits_keeps_the_held_bytes() {
    let svc = FakeLogService::new();
    let (mut loser, mut winner, n, mine) = held_conflict(&svc);
    let id = loser.r.list_holds(loser.s).unwrap()[0].id;
    loser.disk.borrow_mut().fail_pending_commits = true;
    assert!(
        loser
            .r
            .resolve_hold(loser.s, id, HoldResolution::KeepMine)
            .is_err(),
        "the resolution's commit never landed"
    );
    loser.disk.borrow_mut().fail_pending_commits = false;
    let mut loser = restart(&svc, n, loser);
    settle(&mut [&mut loser, &mut winner]);
    assert_eq!(
        loser.file("a.md").as_deref(),
        Some(mine),
        "the user's bytes survive the restart"
    );
    let held = loser
        .r
        .list_holds(loser.s)
        .unwrap()
        .iter()
        .any(|h| h.id == id);
    assert!(
        held || loser.r.sync_status().pending > 0,
        "the decision is still open or queued"
    );
    // Deciding again after the restart publishes the user's version.
    loser
        .r
        .resolve_hold(loser.s, id, HoldResolution::KeepMine)
        .unwrap();
    settle(&mut [&mut loser, &mut winner]);
    assert_eq!(winner.file("a.md").as_deref(), Some(mine));
    assert!(loser.r.list_holds(loser.s).unwrap().is_empty());
}

/// Two copies kept of one note on one day, and a note that already has the name, are
/// three files: the copy takes the next number.
#[test]
fn keep_both_takes_a_free_name() {
    let svc = FakeLogService::new();
    let (mut loser, mut winner, _, mine) = held_conflict(&svc);
    loser.r.set_conflict_label("lab");
    let id = loser.r.list_holds(loser.s).unwrap().remove(0).id;
    let date = crate::replica::utc_date(loser.clock.get() as i64);
    let (first, second, third) = (
        format!("a (conflict lab {date}).md"),
        format!("a (conflict lab {date} 2).md"),
        format!("a (conflict lab {date} 3).md"),
    );
    create(&mut winner, 9, &first, "taken");
    settle(&mut [&mut loser, &mut winner]);
    loser
        .r
        .resolve_hold(loser.s, id, HoldResolution::KeepBoth)
        .unwrap();
    settle(&mut [&mut loser, &mut winner]);
    loser.disk.borrow_mut().user_write("a.md", Some("again"));
    winner.disk.borrow_mut().user_write("a.md", Some("theirs"));
    winner.step();
    loser.step();
    settle(&mut [&mut winner, &mut loser]);
    loser
        .r
        .resolve_hold(loser.s, id, HoldResolution::KeepBoth)
        .unwrap();
    settle(&mut [&mut loser, &mut winner]);
    for n in [&loser, &winner] {
        assert_eq!(n.file("a.md").as_deref(), Some("theirs"));
        assert_eq!(n.file(&first).as_deref(), Some("taken"));
        assert_eq!(n.file(&second).as_deref(), Some(mine));
        assert_eq!(n.file(&third).as_deref(), Some("again"));
    }
    assert!(loser.r.list_holds(loser.s).unwrap().is_empty());
}

/// A refused resolution (a text too large to sync) commits nothing: the hold
/// and the user's bytes stay, the caller gets the refusal, and a restart does
/// not overwrite the file.
#[test]
fn a_refused_resolution_keeps_the_hold_and_the_bytes() {
    use mdbn_wire::client::ReceiptState;
    let svc = FakeLogService::new();
    let (mut loser, mut winner, n, mine) = held_conflict(&svc);
    let held = loser.r.list_holds(loser.s).unwrap().remove(0);
    let receipt = loser
        .r
        .resolve_hold(
            loser.s,
            held.id,
            HoldResolution::Use(
                "x".repeat(mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES + 1),
            ),
        )
        .unwrap();
    assert_eq!(receipt.state, ReceiptState::Rejected);
    assert!(receipt.problem.is_some(), "the refusal reaches the caller");
    assert_eq!(loser.r.list_holds(loser.s).unwrap(), vec![held.clone()]);
    assert_eq!(loser.file("a.md").as_deref(), Some(mine));
    settle(&mut [&mut loser, &mut winner]);
    assert_eq!(loser.file("a.md").as_deref(), Some(mine));
    let mut loser = restart(&svc, n, loser);
    settle(&mut [&mut loser, &mut winner]);
    assert_eq!(
        loser.file("a.md").as_deref(),
        Some(mine),
        "a restart keeps the user's bytes"
    );
    assert_eq!(loser.r.list_holds(loser.s).unwrap(), vec![held]);
}

#[test]
fn restart_reconciles_unpublished_changes() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "one");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("a.md").as_deref(), Some("one"));
    // B "crashes" after committing A's next change but before publishing it.
    a.disk.borrow_mut().user_write("a.md", Some("two"));
    b.disk.borrow_mut().drop_publishes = 1;
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("a.md").as_deref(), Some("one"), "publish was lost");
    // Restart B over the same store and disk.
    let Node {
        r, log, s: _, disk, ..
    } = b;
    let store = r.into_store();
    let mut b2 = reopen(&svc, 2, store, log, disk);
    settle(&mut [&mut a, &mut b2]);
    assert_eq!(
        b2.file("a.md").as_deref(),
        Some("two"),
        "reconciled at open"
    );
}

#[test]
fn restart_completes_an_interrupted_move() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    create(&mut a, 1, "old.md", "x");
    settle(&mut [&mut a]);
    // The move's create half never happened; the source is still there.
    a.disk.borrow_mut().drop_publishes = 1;
    a.disk.borrow_mut().user_write("old.md", None);
    {
        let mut d = a.disk.borrow_mut();
        d.files.insert("old.md".into(), "x".into());
        d.queued.clear();
    }
    let Node {
        r, log, s: _, disk, ..
    } = a;
    // Simulate the confirmed move directly in the store: record 1 now lives at new.md.
    let mut store = r.into_store();
    let mut row = store.record(&B16([1; 16])).unwrap().unwrap();
    row.path = "new.md".into();
    row.path_key = "new.md".into();
    store
        .commit(Tx {
            records_put: vec![row],
            ..Tx::default()
        })
        .unwrap();
    disk.borrow_mut().drop_publishes = 0;
    let a2 = reopen(&svc, 1, store, log, disk);
    assert_eq!(a2.file("new.md").as_deref(), Some("x"), "target created");
    assert!(a2.file("old.md").is_none(), "stray source removed");
}

fn reopen(
    svc: &FakeLogService,
    n: u8,
    store: DiskStore,
    log: FakeLog,
    disk: Rc<RefCell<Disk>>,
) -> Node {
    reopen_mode(
        svc,
        n,
        mdbn_wire::client::SyncMode::Synced,
        store,
        log,
        disk,
        Box::new(TestPlanner),
    )
}

fn reopen_mode(
    svc: &FakeLogService,
    n: u8,
    mode: mdbn_wire::client::SyncMode,
    store: DiskStore,
    log: FakeLog,
    disk: Rc<RefCell<Disk>>,
    planner: Box<dyn Planner>,
) -> Node {
    let clock = Rc::new(Cell::new(1_700_000_100_000));
    let cfg = ReplicaConfig {
        collection: COL,
        replica_id: B16([n; 16]),
        device_id: B16([n + 100; 16]),
        mode,
        log_endpoint: EndpointId(if mode == mdbn_wire::client::SyncMode::LocalOnly {
            0
        } else {
            1
        }),
        verify: false,
        runtime_version: "test".into(),
        trusted_roots: vec![crate::testkit::TEST_ROOT],
        e2e: false,
        trusted_signers: (101..=109u8).map(|d| B16([d; 16])).collect(),
        user_enabled_cloud_copy: false,
        chosen_state: None,
        key_grants_only: false,
        expected_genesis: None,
        policy_pins: None,
    };
    if mode != mdbn_wire::client::SyncMode::LocalOnly && svc.head(&COL).0 == 0 {
        let devs: Vec<B16> = (101..=109u8).map(|d| B16([d; 16])).collect();
        crate::testkit::TestControlPlane::new(COL).bootstrap(
            svc,
            mdbn_wire::policy::CState::E2e,
            &devs,
        );
    }
    let host = Host {
        clock: Box::new(TestClock(clock.clone())),
        entropy: Box::new(crate::crypto::TestEntropy::new(n + 77)),
        zones: Box::new(UtcOnly),
    };
    let mut r = Replica::open(
        cfg,
        store,
        planner,
        Box::new(PlainSealer::for_device(B16([n + 100; 16]))),
        host,
        DeviceSecrets {
            sign_sk: [n; 32],
            kem_sk: [n; 32],
        },
    )
    .unwrap();
    let (s, _) = r
        .hello(
            SessionAuth::Host,
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "t".into(),
                client_version: "0".into(),
                features: None,
                timezone: None,
            },
        )
        .unwrap();
    Node {
        r,
        log,
        s,
        disk,
        clock,
    }
}

/// `receipt.published`: a store that publishes inside `commit` reports the write
/// published at once; a deferred store reports `publishing` until the host has
/// completed the file operations, then pushes the receipt with `published`.
#[test]
fn receipts_report_when_bytes_are_in_the_file() {
    use mdbn_wire::client::{PublishState, ReceiptState};
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let r = create(&mut a, 1, "a.md", "one");
    assert_eq!(r.published, Some(PublishState::Published));

    a.disk.borrow_mut().defer = true;
    let r = create(&mut a, 2, "b.md", "two");
    assert_eq!(r.state, ReceiptState::Pending);
    assert_eq!(r.published, Some(PublishState::Publishing));
    assert_eq!(a.file("b.md"), None);
    let mid = r.mutation;
    assert_eq!(
        a.r.receipt(a.s, mid).unwrap().published,
        Some(PublishState::Publishing)
    );
    a.r.take_pushes();
    a.disk.borrow_mut().complete();
    a.r.on_store_progress();
    assert_eq!(a.file("b.md").as_deref(), Some("two"));
    let pushes = a.r.take_pushes();
    assert!(
        pushes.iter().any(|(s, p)| *s == a.s
            && matches!(p, crate::api::Push::Receipt(r)
                if r.mutation == mid && r.published == Some(PublishState::Published))),
        "{pushes:?}"
    );
    assert_eq!(
        a.r.receipt(a.s, mid).unwrap().published,
        Some(PublishState::Published)
    );

    // The user edits the file before the deferred publish lands: not published.
    let r = create(&mut a, 3, "c.md", "three");
    a.disk
        .borrow_mut()
        .files
        .insert("c.md".into(), "mine".into());
    a.disk.borrow_mut().complete();
    a.r.on_store_progress();
    assert_eq!(
        a.r.receipt(a.s, r.mutation).unwrap().published,
        Some(PublishState::NotPublished)
    );
    assert_eq!(a.file("c.md").as_deref(), Some("mine"));
}

/// Publication completion follows current receipt ownership, not a disconnected
/// original submitter. The durable outcome stays independently pollable.
#[test]
fn receipt_fanout_publication_completion_after_reconnect() {
    use mdbn_wire::client::PublishState;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.disk.borrow_mut().defer = true;
    let receipt = create(&mut a, 1, "reconnected.md", "one");
    assert_eq!(receipt.published, Some(PublishState::Publishing));
    let old = a.s;
    a.r.close(old);
    let (fresh, _) =
        a.r.hello(
            SessionAuth::Host,
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "reconnected".into(),
                client_version: "0".into(),
                features: None,
                timezone: None,
            },
        )
        .unwrap();
    a.r.take_pushes();
    a.disk.borrow_mut().complete();
    a.r.on_store_progress();
    let pushes = a.r.take_pushes();
    assert!(pushes.iter().any(|(s, p)| *s == fresh
        && matches!(p, crate::api::Push::Receipt(r)
        if r.mutation == receipt.mutation && r.published == Some(PublishState::Published))));
    assert!(pushes.iter().all(|(s, _)| *s != old));
    assert_eq!(
        a.r.receipt(fresh, receipt.mutation).unwrap().published,
        Some(PublishState::Published)
    );
}

/// A deferred publish the store never reports ends as `not_published` after the
/// wait cap, and nothing is left waiting (the table stays bounded).
#[test]
fn unreported_publishes_expire() {
    use mdbn_wire::client::PublishState;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.disk.borrow_mut().defer = true;
    let r = create(&mut a, 1, "a.md", "one");
    assert_eq!(r.published, Some(PublishState::Publishing));
    a.r.close(a.s);
    let (s2, _) =
        a.r.hello(
            SessionAuth::Host,
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "t".into(),
                client_version: "0".into(),
                features: None,
                timezone: None,
            },
        )
        .unwrap();
    a.r.tick();
    assert_eq!(
        a.r.receipt(s2, r.mutation).unwrap().published,
        Some(PublishState::Publishing)
    );
    a.clock
        .set(a.clock.get() + crate::replica::PUBLISH_WAIT_MS as u64);
    a.r.tick();
    assert_eq!(
        a.r.receipt(s2, r.mutation).unwrap().published,
        Some(PublishState::NotPublished)
    );
    assert_eq!(a.r.publish_waits_open(), 0);
    // The batch reported late changes nothing, including transient drift retries.
    a.disk.borrow_mut().complete();
    a.disk.borrow_mut().results.push(PublishResult {
        batch: PublishBatch(u64::MAX),
        drifts: vec![Drift {
            publish: Publish::Write {
                id: Some(B16([1; 16])),
                path: "a.md".into(),
                expect: Expect::Absent,
                content: Content::Text("stale".into()),
            },
            reason: "locked".into(),
        }],
    });
    a.r.on_store_progress();
    assert_eq!(a.r.publish_waits_open(), 0);
    assert_eq!(
        a.r.receipt(s2, r.mutation).unwrap().published,
        Some(PublishState::NotPublished)
    );
    let attempts = a.disk.borrow().publish_attempts;
    a.r.tick();
    assert_eq!(
        a.disk.borrow().publish_attempts,
        attempts,
        "unknown batches must not schedule a stale publish retry"
    );
}

/// Local-only collections: no log; writes publish and confirm without log seq.
#[test]
fn local_only_commits_to_files() {
    use crate::api::Push;
    use mdbn_wire::client::{ReceiptState, SyncMode};
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, SyncMode::LocalOnly);
    create(&mut a, 1, "a.md", "one");
    assert_eq!(a.file("a.md").as_deref(), Some("one"));
    let pushes = a.r.take_pushes();
    assert!(pushes.iter().any(|(_, p)| matches!(p, Push::Receipt(r) if r.state == ReceiptState::Confirmed && r.seq.is_none())), "{pushes:?}");
    assert_eq!(svc.head(&COL).0, 0, "nothing reaches a log");
    assert!(crate::log::LogPort::take_log_calls(&mut a.r).is_empty());
    let st = a.r.sync_status();
    assert_eq!(
        (st.mode, st.confirmed_through, st.pending),
        (SyncMode::LocalOnly, 0, 0)
    );
    a.disk.borrow_mut().user_write("a.md", Some("two"));
    a.r.observe(None).unwrap();
    assert_eq!(
        crate::Store::record(a.r.store(), &B16([1; 16]))
            .unwrap()
            .unwrap()
            .doc,
        "two"
    );
    assert_eq!(a.r.sync_status().pending, 0);
    create(&mut a, 2, "b.md", "x");
    a.disk.borrow_mut().user_write("c.md", Some("outside"));
    a.r.observe(None).unwrap();
    assert!(a.file("c.md").is_some());
}

#[test]
fn synced_batched_ingest_reads_only_matching_pending_rows() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    const RECORDS: u64 = 4000;
    for i in 0..RECORDS {
        a.disk
            .borrow_mut()
            .user_write(&format!("bulk-{i}.md"), Some("bulk"));
    }
    let mut queued = std::collections::VecDeque::from(a.r.observe_changes().unwrap());
    let holds_before = a.disk.borrow().holds_reads;
    while !queued.is_empty() {
        let batch = queued.drain(..queued.len().min(32)).collect();
        a.r.ingest(batch);
    }
    assert_eq!(a.r.sync_status().pending, RECORDS);
    assert!(
        a.disk.borrow().pending_rows_read <= RECORDS * 8,
        "batched publication must not repeatedly scan the growing pending queue"
    );
    assert_eq!(a.disk.borrow().acknowledged, RECORDS);
    let holds_reads = a.disk.borrow().holds_reads - holds_before;
    assert!(
        holds_reads <= 2 * RECORDS.div_ceil(32) + 1,
        "Viewer partition and publication each read holds once per batch, plus final status: {holds_reads}"
    );
}

#[test]
fn captured_queue_stays_owned_until_apply_recovery_allows_ingest() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    for i in 0..4000 {
        a.disk
            .borrow_mut()
            .user_write(&format!("retained/{i}.md"), Some("user edit"));
    }
    let mut captured: std::collections::VecDeque<_> = a.r.observe_changes().unwrap().into();
    assert_eq!(captured.len(), 4000);
    a.r.apply_blocked = Some(a.r.head.seq + 1);
    assert!(!a.r.ingest_ready());
    assert_eq!(a.disk.borrow().acknowledged, 0);
    a.r.apply_blocked = None;
    assert!(a.r.ingest_ready());
    while !captured.is_empty() {
        a.r.ingest(captured.drain(..captured.len().min(64)).collect());
    }
    assert_eq!(a.disk.borrow().acknowledged, 4000);
    assert_eq!(a.r.sync_status().pending, 4000);
}

#[test]
fn captured_observations_are_reoffered_after_apply_recovery() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.disk
        .borrow_mut()
        .user_write("retained.md", Some("user edit"));
    let captured = a.r.observe_changes().unwrap();
    assert_eq!(captured.len(), 1);
    a.r.apply_blocked = Some(a.r.head.seq + 1);
    a.r.ingest(captured.clone());
    assert_eq!(a.disk.borrow().acknowledged, 0);
    a.r.apply_blocked = None;
    let reoffered = a.r.observe_changes().unwrap();
    assert_eq!(
        reoffered, captured,
        "recovery retains the original observation token"
    );
    a.r.ingest(reoffered);
    assert_eq!(a.disk.borrow().acknowledged, 1);
    assert_eq!(a.r.sync_status().pending, 1);
}

#[test]
fn captured_scan_can_be_ingested_between_status_observations() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    for i in 0..4000 {
        a.disk
            .borrow_mut()
            .user_write(&format!("bulk-{i}.md"), Some("bulk"));
    }
    let mut observations = a.r.observe_changes().unwrap();
    assert_eq!(observations.len(), 4000);
    let batch = observations.drain(..32).collect();
    a.r.ingest(batch);
    assert_eq!(a.r.sync_status().pending, 32);
    assert_eq!(observations.len(), 3968);
    assert_eq!(
        a.disk.borrow().acknowledged,
        32,
        "remaining observations retain original store ownership"
    );
}

/// A cold scan must not leave an invisible timer-driven confirmation backlog.
/// Counters bound work deterministically instead of asserting wall-clock speed.
#[test]
fn local_cold_scan_drains_in_bounded_prefixes_and_next_write_confirms() {
    use crate::api::Push;
    use mdbn_wire::client::{ReceiptState, SyncMode};
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, SyncMode::LocalOnly);
    const RECORDS: u64 = 193;
    for i in 0..RECORDS {
        a.disk
            .borrow_mut()
            .user_write(&format!("scan-{i}.md"), Some("cold"));
    }
    let initial_commits = a.r.store().inner.data().borrow().commits;
    a.r.observe(None).unwrap();
    assert!(
        a.r.store().inner.data().borrow().commits - initial_commits <= 2 * RECORDS.div_ceil(64),
        "batch capture and apply, not a durable transaction per file"
    );
    assert_eq!(
        a.r.store().pending_count().unwrap(),
        0,
        "cold scan must finish confirmation before returning"
    );
    assert_eq!(a.r.store().record_count().unwrap(), RECORDS);
    assert_eq!(a.disk.borrow().acknowledged, RECORDS);
    {
        let data = a.r.store().inner.data();
        let d = data.borrow();
        assert!(!d.deferred, "the ingest round ends with a barrier");
        assert!(
            d.windows.0 >= 1,
            "new external documents commit in a window"
        );
        assert_eq!(d.windows.0, d.windows.1, "every window is closed");
    }
    assert!(
        a.disk.borrow().max_pending <= 64,
        "ingest must bound the speculative layer"
    );
    assert!(
        a.disk.borrow().pending_rows_read <= RECORDS * 2,
        "do not repeatedly rebuild a shrinking whole backlog"
    );
    a.r.take_pushes();
    create(&mut a, 240, "after-scan.md", "new");
    assert_eq!(a.file("after-scan.md").as_deref(), Some("new"));
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert!(a.r.take_pushes().iter().any(|(_, p)| matches!(p, Push::Receipt(r) if r.state == ReceiptState::Confirmed && r.seq.is_none())));
    assert!(crate::log::LogPort::take_log_calls(&mut a.r).is_empty());
    let reads = a.disk.borrow().pending_rows_read;
    let commits = a.r.store().inner.data().borrow().commits;
    for _ in 0..3 {
        a.r.observe(None).unwrap();
        a.r.tick();
    }
    assert_eq!(
        a.disk.borrow().pending_rows_read,
        reads,
        "idle polling has no pending rows to rebuild"
    );
    assert_eq!(a.r.store().inner.data().borrow().commits, commits);
}

/// A first scan is one observation round and it carries the folder's
/// definitions. The resource budget bounds the definitions, not the notes that
/// arrive beside them: a folder of more than 65,536 files must still ingest.
#[test]
fn local_cold_scan_with_a_definition_ingests_more_than_65536_files() {
    use mdbn_wire::client::{IncidentKind, SyncMode};
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, SyncMode::LocalOnly);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    const RECORDS: u64 = 65_536;
    a.disk.borrow_mut().user_write(
        "_types/task.md",
        Some("---\nkind: mdbase.type\nname: task\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n"),
    );
    for i in 0..RECORDS {
        a.disk
            .borrow_mut()
            .user_write(&format!("scan-{i}.md"), Some("cold"));
    }
    a.r.observe(None).unwrap();
    assert_eq!(
        a.r.resource_ingest_paths(),
        Vec::<String>::new(),
        "the definition was not deferred"
    );
    assert!(
        !a.r.sync_status()
            .incidents
            .iter()
            .any(|i| i.kind == IncidentKind::Integrity)
    );
    assert!(a.r.store().resource("_types/task.md").unwrap().is_some());
    assert_eq!(a.r.store().record_count().unwrap(), RECORDS);
    assert_eq!(a.disk.borrow().acknowledged, RECORDS + 1);
}

#[test]
fn local_cold_scan_ingests_more_than_64_definition_files() {
    use mdbn_wire::client::{IncidentKind, SyncMode};
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, SyncMode::LocalOnly);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    a.disk
        .borrow_mut()
        .user_write("mdbase.yaml", Some("spec_version: 0.3.0\n"));
    for i in 0..40 {
        a.disk.borrow_mut().user_write(
            &format!("_contracts/example.c{i:02}.md"),
            Some(&format!(
                "---\nkind: mdbase.contract\nid: example.c{i:02}\nversion: 1.0.0\ncontract_type: record\nrecord_schema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
            )),
        );
    }
    for i in 0..31 {
        a.disk.borrow_mut().user_write(
            &format!("_types/t{i:02}.md"),
            Some(&format!(
                "---\nkind: mdbase.type\nname: t{i:02}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
            )),
        );
    }
    a.disk.borrow_mut().user_write("note.md", Some("hello\n"));
    a.r.observe(None).unwrap();
    assert!(
        a.r.resource_ingest_paths().is_empty(),
        "72 definition files must not be deferred"
    );
    assert!(
        !a.r.sync_status()
            .incidents
            .iter()
            .any(|i| i.kind == IncidentKind::Integrity),
        "unexpected integrity incident: {:?}",
        a.r.sync_status().incidents
    );
    assert_eq!(a.r.store().resources().unwrap().len(), 72);
    assert_eq!(a.r.store().record_count().unwrap(), 1);
    let described = a.r.describe(a.s).unwrap();
    assert_eq!(described.types.len(), 31);
    assert_eq!(described.contracts.len(), 40);
}

#[test]
fn resource_ingest_splits_valid_1024_set_across_batches_and_refuses_unsplittable_over_ops_limit() {
    use mdbn_wire::client::{IncidentKind, SyncMode};
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, SyncMode::LocalOnly);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    let max_inv = crate::store::RESOURCE_INGEST_MAX_INVENTORY;
    for i in 0..max_inv {
        a.disk.borrow_mut().user_write(
            &format!("_types/t{i:04}.md"),
            Some(&format!(
                "---\nkind: mdbase.type\nname: t{i:04}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
            )),
        );
    }
    a.r.observe(None).unwrap();
    assert!(
        !a.r.sync_status()
            .incidents
            .iter()
            .any(|i| i.kind == IncidentKind::Integrity),
        "1,024 valid definitions must bootstrap cleanly across <= MAX_OPS batches"
    );
    assert_eq!(a.r.store().resources().unwrap().len(), max_inv);
    assert_eq!(
        a.r.head().seq,
        2,
        "1,024 definitions must split cleanly into two <= 1,000-op mutations"
    );

    // 501 simultaneous coupled moves = 1,002 ops (> MAX_OPS = 1,000): must still
    // defer explicitly with RESOURCE_INGEST_OPS_LIMIT and zero partial commit.
    let moves = crate::store::RESOURCE_INGEST_MAX_OPS / 2 + 1;
    {
        let mut disk = a.disk.borrow_mut();
        for i in 0..moves {
            let from = format!("_types/t{i:04}.md");
            let to = format!("_types/m{i:04}.md");
            let body = disk.files.remove(&from).unwrap();
            let base = disk.known.get(&from).copied();
            disk.files.insert(to.clone(), body.clone());
            disk.next += 1;
            let token = ObservationId(disk.next);
            disk.queued.push(Observation {
                from_replaced_file: false,
                token,
                path: to,
                base,
                now: Some(Observed::Text(body)),
                moved_from: Some(from),
                provenance: Provenance::Normal,
            });
        }
    }
    a.r.observe(None).unwrap();
    let incident =
        a.r.sync_status()
            .incidents
            .into_iter()
            .find(|i| i.kind == IncidentKind::Integrity)
            .expect("unsplittable > 1,000-op coupled move set must record an integrity incident");
    assert_eq!(
        incident.details,
        Some(mdbn_wire::common::Value::Text(
            crate::RESOURCE_INGEST_OPS_LIMIT.into()
        ))
    );
    assert!(
        a.r.store().resource("_types/m0000.md").unwrap().is_none(),
        "unsplittable > 1,000-op move set must not partially commit"
    );
}

#[test]
fn local_scan_groups_are_bounded_by_text_bytes_as_well_as_count() {
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, mdbn_wire::client::SyncMode::LocalOnly);
    let text = "x".repeat(128 * 1024);
    for i in 0..3 {
        a.disk
            .borrow_mut()
            .user_write(&format!("large-{i}.md"), Some(&text));
    }
    a.r.observe(None).unwrap();
    assert_eq!(
        a.r.head().seq,
        2,
        "256KiB text budget splits the third document into a new group"
    );
    assert_eq!(a.r.store().record_count().unwrap(), 3);
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert_eq!(a.disk.borrow().acknowledged, 3);
    for i in 0..3 {
        assert_eq!(
            a.file(&format!("large-{i}.md")).as_deref(),
            Some(text.as_str())
        );
    }
}

/// A fence's `integrity` incident names what fenced it. Every later store call
/// fails with `apply_reopen_required`; those echoes do not replace or clear it.
#[test]
fn a_fence_keeps_its_cause_as_the_integrity_incident() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    settle(&mut [&mut a]);
    let integrity = |a: &Node| {
        a.r.sync_status()
            .incidents
            .into_iter()
            .find(|i| i.kind == mdbn_wire::client::IncidentKind::Integrity)
            .and_then(|i| match i.details {
                Some(mdbn_wire::common::Value::Text(text)) => Some(text),
                _ => None,
            })
    };
    assert_eq!(integrity(&a), None);
    let target = crate::testkit::TestControlPlane::new(COL).revoke(&svc, B16([109; 16]));
    a.r.store().inner.fail_unknown_commits(1);
    a.r.apply_items(vec![mdbn_wire::log_service::SeqItem {
        seq: target,
        item: mdbn_wire::common::Bytes(svc.items(&COL)[target as usize - 1].clone()),
    }]);
    assert!(a.r.requires_reopen());
    assert_eq!(a.r.fence(), Some(crate::Fence::Store));
    let cause = integrity(&a).expect("the fence records its cause");
    assert!(
        cause.starts_with("apply_durability_unknown: ") && !cause.contains("apply_reopen_required"),
        "{cause}"
    );
    // Echoes: observe, ingest, materialize and timers all fail closed now.
    a.disk
        .borrow_mut()
        .user_write("later.md", Some("an edit after the fence"));
    assert!(a.r.observe(None).is_err());
    let queued = a.disk.borrow().queued.clone();
    a.r.ingest(queued);
    assert!(a.r.materialize().is_err());
    a.r.tick();
    assert!(a.r.requires_reopen());
    assert_eq!(integrity(&a).as_deref(), Some(cause.as_str()));
}

#[test]
fn local_scan_capture_abort_requires_reopen_and_acks_no_evidence() {
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, mdbn_wire::client::SyncMode::LocalOnly);
    for i in 0..65 {
        a.disk
            .borrow_mut()
            .user_write(&format!("abort-{i}.md"), Some("cold"));
    }
    a.r.store().inner.fail_commits(1);
    a.r.observe(None).unwrap();
    assert!(
        a.r.requires_reopen(),
        "no durable pending row exists to retry a failed capture"
    );
    assert_eq!(a.disk.borrow().acknowledged, 0);
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert_eq!(a.r.store().record_count().unwrap(), 0);
    let commits = a.r.store().inner.data().borrow().commits;
    a.r.tick();
    assert!(a.r.observe(None).is_err());
    assert_eq!(a.r.store().inner.data().borrow().commits, commits);
}

#[test]
fn local_scan_fault_stops_before_acknowledging_the_next_prefix() {
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, mdbn_wire::client::SyncMode::LocalOnly);
    for i in 0..193 {
        a.disk
            .borrow_mut()
            .user_write(&format!("fault-{i}.md"), Some("cold"));
    }
    a.r.store().inner.fail_after_head_commit(1);
    a.r.observe(None).unwrap();
    assert!(a.r.requires_reopen());
    assert_eq!(
        a.disk.borrow().acknowledged,
        64,
        "a failed prefix cannot consume later observation evidence"
    );
    let commits = a.r.store().inner.data().borrow().commits;
    a.r.tick();
    assert!(a.r.observe(None).is_err());
    assert_eq!(a.r.store().inner.data().borrow().commits, commits);
    assert!(
        a.r.take_pushes()
            .iter()
            .all(|(_, p)| matches!(p, crate::api::Push::Closed(_)))
    );
}

/// Host grants are rechecked at submit/commit; revocation closes sessions.
/// The identity below is an explicit synthetic trusted-host fixture, not a
/// daemon pairing or persisted ownership acceptance proof.
#[test]
fn local_only_grants_come_from_the_host() {
    use crate::policy::{EffectiveGrant, GrantSource, LocalOwnerIdentity, capability};
    use mdbn_wire::client::ReceiptState;
    use std::collections::BTreeSet;
    #[derive(Clone, Default)]
    struct Access(Rc<RefCell<BTreeMap<Uuid, EffectiveGrant>>>);
    impl GrantSource for Access {
        fn grant(&self, g: &Uuid) -> crate::api::ApiResult<EffectiveGrant> {
            self.0
                .borrow()
                .get(g)
                .cloned()
                .ok_or_else(|| crate::api::ErrorCode::Unauthenticated.err("the grant was revoked"))
        }
        fn owner_identity(&self) -> Option<LocalOwnerIdentity> {
            Some(LocalOwnerIdentity {
                account: B16([0x62; 16]),
                collection: COL,
                device: B16([101; 16]),
            })
        }
        fn active_account(&self) -> Option<Uuid> {
            Some(B16([0x62; 16]))
        }
    }
    let gid = B16([0x55; 16]);
    let pk = [0x57; 32];
    let auth = SessionAuth::Grant {
        grant: gid,
        client_pk: pk,
    };
    let hello = |a: &mut Node| {
        a.r.hello(
            auth.clone(),
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "app".into(),
                client_version: "0".into(),
                features: None,
                timezone: None,
            },
        )
        .map(|(s, _)| s)
    };
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, mdbn_wire::client::SyncMode::LocalOnly);
    assert!(
        hello(&mut a).is_err(),
        "no grant source: no granted sessions"
    );
    let access = Access::default();
    access.0.borrow_mut().insert(
        gid,
        EffectiveGrant {
            account: B16([0x62; 16]),
            role: mdbn_wire::policy::Role::Editor,
            capabilities: [capability::READ, capability::CREATE]
                .iter()
                .map(|c| c.to_string())
                .collect::<BTreeSet<_>>(),
            file_folders: None,
            client_pk: mdbn_wire::common::B32(pk),
        },
    );
    a.r.set_grant_source(Box::new(access.clone()));
    let s = hello(&mut a).expect("granted session");
    let submit = |a: &mut Node, id: u8, path: &str| {
        a.r.submit(
            s,
            SubmitParams {
                ops: vec![Op::Create(Create {
                    id: B16([id; 16]),
                    path: Some(path.into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline("x".into())),
                })],
                mutation_id: None,
                conflict_mode: None,
                timezone: None,
                allow_partial: None,
                mutation_ids: None,
                dry_run: None,
                include: None,
                wait: None,
                validation: None,
                source: None,
                room: None,
            },
        )
    };
    let r = submit(&mut a, 1, "one.md").unwrap().remove(0);
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.receipt(s, r.mutation).unwrap().state,
        ReceiptState::Confirmed
    );
    assert_eq!(a.file("one.md").as_deref(), Some("x"));
    access
        .0
        .borrow_mut()
        .get_mut(&gid)
        .unwrap()
        .capabilities
        .remove(capability::CREATE);
    let mut m = a.r.capture(
        vec![Op::Create(Create {
            id: B16([2; 16]),
            path: Some("two.md".into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline("x".into())),
        })],
        mdbn_wire::intent::Source::Api,
    );
    m.on_behalf = Some(gid);
    let mid = m.id;
    a.r.store_mut()
        .commit(Tx {
            pending_put: vec![PendingRow {
                order: 1000,
                mutation: m.into(),
                effects: Vec::new(),
                touches: Vec::new(),
                grant: Some(gid),
                uploads: Vec::new(),
                refs: Vec::new(),
                submitted: false,
            }],
            ..Tx::default()
        })
        .unwrap();
    settle(&mut [&mut a]);
    assert_eq!(a.r.receipt(s, mid).unwrap().state, ReceiptState::Rejected);
    assert_eq!(a.file("two.md"), None);
    assert!(
        submit(&mut a, 3, "three.md").is_err(),
        "refused at submit now"
    );
    a.r.take_pushes();
    access.0.borrow_mut().clear();
    a.r.grants_changed();
    assert!(
        a.r.take_pushes()
            .iter()
            .any(|(x, p)| *x == s && matches!(p, crate::api::Push::Closed(_)))
    );
}

#[test]
fn queued_publication_model_resource_path_uses_the_complete_core_registry() {
    // A model of the shared Replica queued-publication contract, not the actual
    // Obsidian async FileStore driver, executed WASM or browser durability.
    use mdbn_wire::client::SyncMode;
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, SyncMode::LocalOnly);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    a.disk.borrow_mut().defer = true;
    let bundle: serde_json::Value = serde_json::from_str(include_str!(
        "../../../local-host/tests/fixtures/reader-semantic-digests/bundle.json"
    ))
    .unwrap();
    for r in bundle["resources"].as_array().unwrap() {
        a.disk
            .borrow_mut()
            .user_write(r["path"].as_str().unwrap(), r["document"].as_str());
    }
    a.r.observe(None).unwrap();
    a.disk.borrow_mut().complete();
    a.r.tick();
    let session = a.s;
    assert_eq!(a.r.describe(session).unwrap().contracts.len(), 3);
    for r in bundle["resources"].as_array().unwrap() {
        let path = r["path"].as_str().unwrap();
        let source = r["document"].as_str().unwrap();
        let actual = a.r.get_resource(session, path.into()).unwrap();
        assert!(actual.confirmed);
        assert_eq!(actual.text, source);
        assert_eq!(a.file(path).as_deref(), Some(source));
    }
}

#[test]
fn repaired_resource_ingestion_clears_its_refusal_but_not_other_integrity_failures() {
    for retained_failure in [None, Some("unrelated integrity failure")] {
        let service = FakeLogService::new();
        let mut node = node_mode(&service, 1, mdbn_wire::client::SyncMode::LocalOnly);
        node.r.planner = Box::new(crate::plan::CorePlanner);
        let config = "spec_version: 0.3.0\nsettings:\n  timezone: UTC\n";
        node.disk
            .borrow_mut()
            .user_write("mdbase.yaml", Some(config));
        node.r.observe(None).unwrap();
        assert!(
            node.r.sync_status().incidents.is_empty(),
            "initial resource capture: {:?}",
            node.r.sync_status().incidents
        );
        if let Some(message) = retained_failure {
            node.r.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(message.into())),
            );
        }
        node.disk
            .borrow_mut()
            .user_write("mdbase.yaml", Some(&config.replace("0.3.0", "99.0.0")));
        node.r.observe(None).unwrap();
        assert!(
            node.r
                .sync_status()
                .incidents
                .iter()
                .any(|incident| { incident.kind == mdbn_wire::client::IncidentKind::Integrity })
        );
        let deferred = node.disk.borrow_mut().queued.pop().unwrap();
        assert_eq!(deferred.path, "mdbase.yaml");
        assert!(node.disk.borrow().queued.is_empty());
        node.disk
            .borrow_mut()
            .user_write("mdbase.yaml", Some(config));
        node.r.observe(None).unwrap();
        let status = node.r.sync_status();
        let integrity = status
            .incidents
            .iter()
            .find(|incident| incident.kind == mdbn_wire::client::IncidentKind::Integrity);
        match retained_failure {
            Some(message) => assert_eq!(
                integrity.unwrap().details,
                Some(mdbn_wire::common::Value::Text(message.into()))
            ),
            None => assert!(
                integrity.is_none(),
                "repaired resource capture: {integrity:?}"
            ),
        }
        assert!(node.r.resource_ingest_paths().is_empty());
        assert!(node.disk.borrow().outstanding.contains_key(&deferred.token));
    }
}

#[test]
fn retained_resource_ingestion_model_waits_at_source_complete_set_and_currentness_without_recapture()
 {
    // Core/Replica + toy disk/publication model ONLY, not physical FileStore,
    // TS HostLoop, executed WASM, Obsidian or durability qualification.
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, mdbn_wire::client::SyncMode::LocalOnly);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    let bundle: serde_json::Value = serde_json::from_str(include_str!(
        "../../../local-host/tests/fixtures/reader-semantic-digests/bundle.json"
    ))
    .unwrap();
    for r in bundle["resources"].as_array().unwrap() {
        a.disk
            .borrow_mut()
            .user_write(r["path"].as_str().unwrap(), r["document"].as_str());
    }
    assert_eq!(a.disk.borrow().queued.len(), 8);
    let original_tokens = a
        .disk
        .borrow()
        .queued
        .iter()
        .map(|o| o.token)
        .collect::<std::collections::BTreeSet<_>>();
    {
        let mut d = a.disk.borrow_mut();
        d.defer = true;
        d.source_paused = true;
        d.complete_paused = true;
        d.current_paused = true;
    }
    let mut future = Box::pin(a.r.observe_async(None));
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    for _ in 0..4 {
        assert!(std::future::Future::poll(future.as_mut(), &mut cx).is_pending());
        let d = a.disk.borrow();
        assert_eq!(d.observe_calls, 1);
        assert_eq!(d.source_started.len(), 1);
        assert_eq!(d.acknowledged, 0);
        assert_eq!(d.publish_attempts, 0);
    }
    a.disk.borrow_mut().source_paused = false;
    for _ in 0..4 {
        assert!(std::future::Future::poll(future.as_mut(), &mut cx).is_pending());
        let d = a.disk.borrow();
        assert_eq!(d.complete_started, 1);
        // Native bootstrap checks configuration first, then its resource-path
        // inclusion again with the definitions. That is nine deliberate reads,
        // not a restarted pending future. Keep the EXACT native ordered trace.
        assert_eq!(
            d.source_started,
            vec![
                ObservationId(7),
                ObservationId(1),
                ObservationId(2),
                ObservationId(3),
                ObservationId(4),
                ObservationId(5),
                ObservationId(6),
                ObservationId(7),
                ObservationId(8)
            ]
        );
        assert_eq!(d.acknowledged, 0);
        assert_eq!(d.publish_attempts, 0);
    }
    a.disk.borrow_mut().complete_paused = false;
    for _ in 0..4 {
        assert!(std::future::Future::poll(future.as_mut(), &mut cx).is_pending());
        let d = a.disk.borrow();
        assert_eq!(d.current_started.len(), 1);
        assert_eq!(d.acknowledged, 0);
        assert_eq!(d.publish_attempts, 0);
    }
    a.disk.borrow_mut().current_paused = false;
    assert!(matches!(
        std::future::Future::poll(future.as_mut(), &mut cx),
        std::task::Poll::Ready(Ok(()))
    ));
    drop(future);
    let d = a.disk.borrow();
    assert_eq!(d.observe_calls, 1);
    assert_eq!(d.acknowledged, 8);
    assert_eq!(
        d.source_started
            .iter()
            .copied()
            .collect::<std::collections::BTreeSet<_>>(),
        original_tokens
    );
    assert_eq!(
        d.current_started
            .iter()
            .copied()
            .collect::<std::collections::BTreeSet<_>>(),
        original_tokens
    );
    assert_eq!(d.next, 8, "no observation token remint");
    assert!(
        d.deferred.len() <= 1,
        "one original resource capture/publication batch"
    );
    drop(d);
    a.disk.borrow_mut().complete();
    a.r.tick();
    assert_eq!(a.r.describe(a.s).unwrap().contracts.len(), 3);
    for r in bundle["resources"].as_array().unwrap() {
        let actual =
            a.r.get_resource(a.s, r["path"].as_str().unwrap().into())
                .unwrap();
        assert!(actual.confirmed);
        assert_eq!(actual.text, r["document"].as_str().unwrap());
    }
}

#[test]
fn retained_resource_ingestion_model_refuses_source_changed_while_currentness_is_pending() {
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, mdbn_wire::client::SyncMode::LocalOnly);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    a.disk
        .borrow_mut()
        .user_write("mdbase.yaml", Some("spec_version: \"0.3.0\"\n"));
    a.disk.borrow_mut().current_paused = true;
    {
        let mut future = std::pin::pin!(a.r.observe_async(None));
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        for _ in 0..3 {
            assert!(std::future::Future::poll(future.as_mut(), &mut cx).is_pending());
            assert_eq!(a.disk.borrow().current_started, vec![ObservationId(1)]);
            assert_eq!(a.disk.borrow().acknowledged, 0);
        }
        a.disk.borrow_mut().files.insert(
            "mdbase.yaml".into(),
            "changed outside original evidence".into(),
        );
        a.disk.borrow_mut().current_paused = false;
        assert!(matches!(
            std::future::Future::poll(future.as_mut(), &mut cx),
            std::task::Poll::Ready(Ok(()))
        ));
    }
    assert_eq!(a.disk.borrow().acknowledged, 0);
    assert_eq!(a.disk.borrow().next, 1);
    assert_eq!(a.disk.borrow().publish_attempts, 0);
    assert!(a.r.store().resources().unwrap().is_empty());
    assert!(a.r.store().pending(None, 64).unwrap().is_empty());
}

#[test]
fn local_cold_scan_ingests_configuration_and_types_before_records() {
    use mdbn_wire::client::SyncMode;
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, SyncMode::LocalOnly);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    // Capitalised folders sort before `_types/`, and `mdbase.yaml` last.
    for i in 0..5 {
        a.disk
            .borrow_mut()
            .user_write(&format!("Tasks/t{i}.md"), Some("---\nstatus: open\n---\n"));
    }
    a.disk.borrow_mut().user_write(
        "_types/task.md",
        Some("---\nkind: mdbase.type\nname: task\nmatch:\n  path_glob: \"Tasks/**/*.md\"\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n"),
    );
    a.disk
        .borrow_mut()
        .user_write("mdbase.yaml", Some("spec_version: \"0.3.0\"\n"));
    a.r.observe(None).unwrap();
    assert_eq!(a.r.store().record_count().unwrap(), 5);
    let id = a.r.store().record_at("tasks/t3.md").unwrap().unwrap();
    let rec = a.r.store().record(&id).unwrap().unwrap();
    assert_eq!(rec.meta.types, vec!["task".to_string()]);
    assert_eq!(
        a.r.stats.reindexed, 0,
        "records are typed once, not re-typed"
    );
}

#[test]
fn local_cold_scan_barrier_failure_fences_without_pushes() {
    use mdbn_wire::client::SyncMode;
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, SyncMode::LocalOnly);
    for i in 0..10 {
        a.disk
            .borrow_mut()
            .user_write(&format!("scan-{i}.md"), Some("cold"));
    }
    a.r.take_pushes();
    a.r.store_mut().barrier_fails = true;
    a.r.observe(None).unwrap();
    assert!(
        a.r.requires_reopen(),
        "an unknown barrier outcome needs a reopen, not a retry"
    );
    assert!(
        a.r.take_pushes()
            .iter()
            .all(|(_, p)| !matches!(p, crate::api::Push::Changes(_))),
        "nothing derived from the window is pushed"
    );
    // Nothing more is captured or acknowledged until the reopen.
    let acked = a.disk.borrow().acknowledged;
    a.disk.borrow_mut().user_write("later.md", Some("x"));
    assert!(a.r.observe(None).is_err(), "fenced until reopen");
    assert_eq!(a.disk.borrow().acknowledged, acked);
}

/// The kind of every item in the log, by position.
fn log_kinds(svc: &FakeLogService) -> BTreeMap<u64, mdbn_wire::envelope::ItemKind> {
    use mdbn_wire::schema::Wire;
    svc.items(&COL)
        .iter()
        .map(|bytes| {
            let item = mdbn_wire::envelope::Item::from_bytes(bytes).unwrap();
            (item.seq.unwrap(), item.kind)
        })
        .collect()
}

/// A log of entries with a control item in the middle, written by `a`.
fn entries_around_a_control_item(svc: &FakeLogService, a: &mut Node) -> u64 {
    for i in 0..6u8 {
        create(a, 10 + i, &format!("before-{i}.md"), "one");
    }
    settle(&mut [a]);
    let control = crate::testkit::TestControlPlane::new(COL).enrol(
        svc,
        crate::testkit::TestDevice {
            device: B16([150; 16]),
            account: crate::testkit::TEST_OWNER,
            kind: mdbn_wire::policy::DeviceKind::Desktop,
        },
    );
    settle(&mut [a]);
    for i in 0..6u8 {
        create(a, 20 + i, &format!("after-{i}.md"), "two");
    }
    settle(&mut [a]);
    control
}

/// Catching up applies the entries and control items of a page inside one
/// deferred-durability window. Nothing is published to the folder from inside
/// one, and no window outlives the call that applied the page: what the host
/// takes next (log calls, client pushes) follows the barrier.
#[test]
fn a_caught_up_page_is_one_window_closed_before_anything_acts_on_it() {
    use crate::log::{LogClient, LogPort, LogRequest};
    use mdbn_wire::envelope::ItemKind;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let control = entries_around_a_control_item(&svc, &mut a);
    let kinds = log_kinds(&svc);
    assert_eq!(kinds[&control], ItemKind::Policy);
    let entries = kinds.values().filter(|k| **k == ItemKind::Entry).count();
    assert!(entries >= 12);

    let mut b = node(&svc, 2);
    b.disk.borrow_mut().keep_committed = true;
    // Opening may rebuild derived data in a window of its own.
    let at_open = b.r.store().inner.data().borrow().windows;
    // The host's loop, by hand: after every reply the replica has returned
    // and its outputs are about to leave.
    let mut reads = 0;
    for _ in 0..20 {
        for call in b.r.take_log_calls() {
            reads += u64::from(matches!(call.request, LogRequest::Read(_)));
            let reply = b.log.call(call.request);
            b.r.on_log_reply(call.id, reply);
            assert!(
                !b.r.store().durability_deferred(),
                "a window outlived the reply that opened it"
            );
        }
        b.r.tick();
    }
    assert_eq!(b.r.head(), a.r.head());
    assert!(reads >= 1);
    let (opened, closed) = b.r.store().inner.data().borrow().windows;
    assert_eq!(opened, closed);
    assert_eq!(
        opened - at_open.0,
        1,
        "one page: entries and control items share one deferred-durability window"
    );
    let d = b.disk.borrow();
    let mut applied = 0;
    for (tx, in_window) in d.committed.iter().zip(&d.committed_in_window) {
        let Some(head) = tx.head else {
            assert!(!in_window, "only applied items commit inside a window");
            continue;
        };
        applied += 1;
        assert_eq!(
            *in_window,
            kinds[&head.seq] != ItemKind::Base,
            "position {} ({:?})",
            head.seq,
            kinds[&head.seq]
        );
    }
    assert_eq!(applied, kinds.len(), "every item is its own transaction");
    assert_eq!(d.published_in_window, 0);
    assert_eq!(d.files.len(), 12, "published after the barrier");
}

/// A window whose barrier fails has an unknown outcome: the instance is fenced
/// until a reopen, and nothing derived from the page leaves it.
#[test]
fn a_failed_apply_barrier_fences_and_releases_nothing() {
    use crate::log::LogPort;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    entries_around_a_control_item(&svc, &mut a);
    let mut b = node(&svc, 2);
    b.r.take_pushes();
    b.r.store_mut().barrier_fails = true;
    pump(&mut b.r, &mut b.log, 100);
    assert!(b.r.requires_reopen());
    assert!(
        b.r.take_pushes()
            .iter()
            .all(|(_, p)| matches!(p, crate::api::Push::Closed(_))),
        "no change or receipt push from the unsynced page"
    );
    assert!(b.r.take_log_calls().is_empty(), "nothing sent to the log");
    assert!(b.disk.borrow().files.is_empty(), "nothing published");
    let head = b.r.head();
    b.r.tick();
    pump(&mut b.r, &mut b.log, 100);
    assert_eq!(b.r.head(), head, "no further apply until the reopen");
    assert!(b.disk.borrow().files.is_empty());
}

#[test]
fn synced_open_and_snapshot_refuse_while_a_deferral_window_is_open() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "one");
    settle(&mut [&mut a, &mut b]);
    a.r.store_mut().inner.defer_durability(true).unwrap();
    assert!(
        a.r.build_snapshot_now().is_err(),
        "no snapshot before the barrier"
    );
    a.r.store_mut().inner.defer_durability(false).unwrap();
    assert!(
        a.r.build_snapshot_now().is_ok(),
        "allowed after the barrier"
    );

    // Opening a synced replica over a store with an open window is refused.
    let mut inner = MemStore::new();
    inner.defer_durability(true).unwrap();
    let store = DiskStore {
        inner,
        disk: Rc::new(RefCell::new(Disk::default())),
        barrier_fails: false,
    };
    let cfg = ReplicaConfig {
        collection: COL,
        replica_id: B16([3; 16]),
        device_id: B16([103; 16]),
        mode: mdbn_wire::client::SyncMode::Synced,
        log_endpoint: EndpointId(1),
        verify: false,
        runtime_version: "test".into(),
        trusted_roots: vec![crate::testkit::TEST_ROOT],
        e2e: false,
        trusted_signers: (101..=109u8).map(|d| B16([d; 16])).collect(),
        user_enabled_cloud_copy: false,
        chosen_state: None,
        key_grants_only: false,
        expected_genesis: None,
        policy_pins: None,
    };
    let opened = Replica::open(
        cfg,
        store,
        Box::new(TestPlanner),
        Box::new(PlainSealer::for_device(B16([103; 16]))),
        Host {
            clock: Box::new(TestClock(Rc::new(Cell::new(1_700_000_000_000)))),
            entropy: Box::new(crate::crypto::TestEntropy::new(3)),
            zones: Box::new(UtcOnly),
        },
        DeviceSecrets {
            sign_sk: [3; 32],
            kem_sk: [3; 32],
        },
    );
    assert!(opened.is_err(), "synced open over an open window");
}

/// A generation-0 `base` installs on a materializing replica without clobbering
/// held local bytes: a file held at a path the generation 0 also writes keeps the
/// user's exact bytes on disk and its hold, while the other imported records are
/// published.
#[test]
fn held_local_bytes_survive_a_generation_zero_base_install() {
    use crate::log::LogClient;
    use crate::replica::base::{Gen0Base, build_base};
    use crate::replica::gen0::{DigestCounts, Gen0Record, Gen0Writer, StateDigestStream};
    use mdbn_wire::client::HoldReason;
    use mdbn_wire::common::{B64, Bytes};
    use mdbn_wire::envelope::{Item, ItemKind};
    use mdbn_wire::log_service::AppendParams;
    use mdbn_wire::schema::Wire;
    use mdbn_wire::snapshot::{BaseSource, TextOrBlob};

    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    settle(&mut [&mut a]);
    let rec = |i: u8| Gen0Record {
        id: B16([0x30 + i; 16]),
        path: format!("notes/{i}.md"),
        doc: format!("imported {i}\n"),
    };
    let records = vec![rec(1), rec(2)];
    let settings = crate::convert::winclusion(&Default::default());
    let mut sorted = records.clone();
    sorted.sort_by(|x, y| x.id.cmp(&y.id));
    let mut d = StateDigestStream::new(
        DigestCounts {
            records: 2,
            ..DigestCounts::default()
        },
        &settings,
    );
    for r in &sorted {
        d.record(r.id, &r.path, mdbn_wire::hash::sha256(r.doc.as_bytes()))
            .unwrap();
    }
    let digest = d.finish().unwrap();
    let r = &mut a.r;
    let mut w = Gen0Writer::new(COL, 0, false, false);
    let mut objects = w
        .resources(r.sealer.as_mut(), r.host.entropy.as_mut(), vec![])
        .unwrap();
    objects.extend(
        w.bucket(
            r.sealer.as_mut(),
            r.host.entropy.as_mut(),
            0,
            records.clone(),
            vec![],
            &[],
        )
        .unwrap(),
    );
    let device = r.cfg.device_id;
    let (more, m) = w
        .finish(
            r.sealer.as_mut(),
            r.host.entropy.as_mut(),
            digest,
            settings,
            device,
        )
        .unwrap();
    objects.extend(more);
    objects.push(m.manifest.clone());
    let mut c = svc.client(B16([101; 16]));
    for o in &objects {
        c.call(crate::log::LogRequest::PutObject {
            collection: COL,
            address: o.address,
            kind: o.kind,
            bytes: o.bytes.clone(),
        })
        .unwrap();
    }
    let spec = Gen0Base::new(m.manifest.address, m.state_digest, BaseSource::Folder);
    let (payload, _) = build_base(B16([1; 16]), &spec, &|_| Some(vec![])).unwrap();
    let (seq, prev) = svc.head(&COL);
    let item = Item {
        kind: ItemKind::Base,
        collection: COL,
        seq: Some(seq + 1),
        prev: Some(prev),
        epoch: Some(1),
        signer: Some(B16([101; 16])),
        salt: Some(B16([0; 16])),
        idem: None,
        refs: Some(m.base_refs.clone()),
        stream: None,
        body: Bytes(payload.to_bytes().unwrap()),
        sig: Some(B64([0; 64])),
    };
    c.call(crate::log::LogRequest::Append(AppendParams {
        collection: COL,
        expect_seq: seq + 1,
        expect_prev: prev,
        items: vec![Bytes(item.to_bytes().unwrap())],
    }))
    .unwrap();
    let p = seq + 1;

    // A device whose user holds local bytes at a path the generation 0 writes.
    let mut b = node(&svc, 2);
    b.disk
        .borrow_mut()
        .files
        .insert("notes/1.md".into(), "held local bytes\r\n".into());
    let held = Hold {
        id: rec(1).id,
        path: "notes/1.md".into(),
        reason: HoldReason::SuspectWrite,
        since: 1,
        base: None,
        mine: TextOrBlob::Text("held local bytes\r\n".into()),
        theirs: None,
        saves: 1,
    };
    b.r.store
        .commit(Tx {
            holds_put: vec![held.clone()],
            ..Tx::default()
        })
        .unwrap();
    settle(&mut [&mut b]);
    assert_eq!(b.r.head().seq, p, "the base installed");
    assert_eq!(
        b.file("notes/1.md").as_deref(),
        Some("held local bytes\r\n"),
        "the held local bytes are not overwritten"
    );
    assert_eq!(
        b.r.store.hold(&held.id).unwrap(),
        Some(held),
        "the hold survives"
    );
    assert_eq!(
        b.file("notes/2.md").as_deref(),
        Some("imported 2\n"),
        "unheld imported records are published"
    );
}

struct AdoptFolder(Rc<RefCell<Disk>>, Vec<(Uuid, String)>);
impl crate::AdoptSource for AdoptFolder {
    fn records(&mut self) -> Result<crate::AdoptRecords, String> {
        Ok(crate::AdoptRecords {
            records: self.1.clone(),
            resources: vec![],
            settings: None,
        })
    }
    fn read(&mut self, path: &str) -> Result<Option<String>, String> {
        Ok(self.0.borrow().files.get(path).cloned())
    }
}

/// Adopt: a synced replica over a folder that already holds
/// files seals generation 0 from them with the given record IDs and appends a
/// `base {source: folder}` before any entry. The folder is not rewritten and
/// nothing is held; nothing is ingested before the base; a later edit syncs; a
/// second device installs the same records under the same IDs.
#[test]
fn adopt_seals_the_folder_as_generation_zero_with_its_record_ids() {
    use crate::AdoptStatus;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let one = B16([0x31; 16]);
    let two = B16([0x32; 16]);
    for (p, t) in [("notes/1.md", "one\n"), ("notes/2.md", "two\r\n")] {
        a.disk.borrow_mut().user_write(p, Some(t));
    }
    let source = AdoptFolder(
        a.disk.clone(),
        vec![(one, "notes/1.md".into()), (two, "notes/2.md".into())],
    );
    a.r.begin_adopt(Box::new(source));
    // Before keying/base, a scan captures nothing (no entry may precede the base).
    a.r.observe(None).unwrap();
    assert_eq!(a.r.sync_status().pending, 0);
    settle(&mut [&mut a]);
    assert_eq!(a.r.adopt_status(), Some(AdoptStatus::Done));
    let base_seq = a.r.head().seq;
    assert!(base_seq > 0);
    for (id, path, doc) in [(one, "notes/1.md", "one\n"), (two, "notes/2.md", "two\r\n")] {
        let r = crate::Store::record(a.r.store(), &id).unwrap().unwrap();
        assert_eq!((r.path.as_str(), r.doc.as_str()), (path, doc));
        assert_eq!(
            a.file(path).as_deref(),
            Some(doc),
            "the folder is untouched"
        );
    }
    assert!(
        crate::Store::holds(a.r.store()).unwrap().is_empty(),
        "nothing held"
    );
    assert_eq!(a.r.sync_status().pending, 0, "no entry for adopted files");
    // Ingest resumes after the base: an edit becomes an ordinary entry.
    a.disk
        .borrow_mut()
        .user_write("notes/1.md", Some("one edited\n"));
    settle(&mut [&mut a]);
    assert!(a.r.head().seq > base_seq);
    assert_eq!(a.r.sync_status().pending, 0);
    let mut b = node(&svc, 2);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("notes/1.md").as_deref(), Some("one edited\n"));
    assert_eq!(b.file("notes/2.md").as_deref(), Some("two\r\n"));
    let r = crate::Store::record(b.r.store(), &two).unwrap().unwrap();
    assert_eq!(r.path, "notes/2.md", "the second device has the adopted ID");
}

/// A retiring transport can lose the reply even after the log stored an
/// object. Only that unknown object should need a second put.
#[test]
fn adopt_resumes_after_a_log_session_renews_mid_upload() {
    use crate::log::{LogClient, LogError, LogRequest, LogResponse};

    fn uploads(renew_at: &[usize], reply_before_retirement: Option<LogError>) -> usize {
        let svc = FakeLogService::new();
        let mut a = node(&svc, 1);
        let path = "note.md";
        a.disk.borrow_mut().user_write(path, Some("note"));
        a.r.begin_adopt(Box::new(AdoptFolder(
            a.disk.clone(),
            vec![(B16([1; 16]), path.into())],
        )));
        let endpoint = EndpointId(1);
        let mut session = a.r.bind_authenticated_log(endpoint, COL).unwrap();
        let mut count = 0;
        let mut lost = std::collections::BTreeSet::new();
        let mut renewals = 0;
        for _ in 0..200 {
            for push in a.log.poll_pushes() {
                a.r.on_authenticated_log_push(&session, |_| Ok(push))
                    .unwrap();
            }
            let mut calls = a.r.take_authenticated_log_calls(&session).unwrap();
            if calls
                .iter()
                .all(|(c, _)| matches!(c.request, LogRequest::PutObject { .. }))
            {
                calls.reverse(); // Deliver independent writes out of order.
            }
            for (call, scope) in calls {
                let address = match &call.request {
                    LogRequest::PutObject { address, .. } => Some(*address),
                    _ => None,
                };
                let retiring = address.is_some() && renew_at.contains(&(count + 1));
                let reply = if retiring && reply_before_retirement == Some(LogError::Offline) {
                    Err(LogError::Offline) // The transport could not send this put.
                } else {
                    a.log.call(call.request)
                };
                if let Some(address) = address {
                    if let Ok(LogResponse::PutObject { existed }) = &reply {
                        assert_eq!(*existed, lost.remove(&address), "unexpected repeat put");
                        if retiring {
                            lost.insert(address);
                        }
                    } else {
                        assert_eq!(reply, Err(LogError::Offline));
                    }
                    count += 1;
                    if retiring {
                        if let Some(error) = &reply_before_retirement {
                            // The call scope is still live when the host reports the
                            // transport outcome, just before retiring the generation.
                            a.r.on_authenticated_log_reply(scope, |_, _| Err(error.clone()))
                                .unwrap();
                        }
                        assert!(a.r.retire_authenticated_log(&session));
                        session = a.r.bind_authenticated_log(endpoint, COL).unwrap();
                        renewals += 1;
                        break;
                    }
                }
                a.r.on_authenticated_log_reply(scope, |_, _| reply).unwrap();
            }
            a.r.tick();
            if a.r.adopt_status() == Some(crate::AdoptStatus::Done) {
                break;
            }
        }
        assert_eq!(renewals, renew_at.len());
        assert!(
            lost.is_empty(),
            "every lost reply was retried at the original address"
        );
        assert_eq!(a.r.adopt_status(), Some(crate::AdoptStatus::Done));
        assert_eq!(a.r.store().record_count().unwrap(), 1);
        count
    }

    let uninterrupted = uploads(&[], None);
    assert_eq!(uninterrupted, 10);
    assert_eq!(uploads(&[3], None), 11);
    assert_eq!(uploads(&[3], Some(LogError::NoResponse)), 11);
    assert_eq!(uploads(&[3], Some(LogError::Offline)), 11);
    assert_eq!(uploads(&[uninterrupted], None), uninterrupted + 1); // lost manifest reply
    let repeated = (3..=11).collect::<Vec<_>>();
    assert_eq!(uploads(&repeated, None), uninterrupted + repeated.len());
}

/// The takeover's record-ID map names a file's ID at its
/// first local ingest; an ID another record already holds is never reused.
#[test]
fn first_local_ingest_takes_record_ids_from_the_hints() {
    use mdbn_wire::client::SyncMode;
    let svc = FakeLogService::new();
    let mut a = node_mode(&svc, 1, SyncMode::LocalOnly);
    create(&mut a, 9, "taken.md", "x");
    let legacy = B16([0x41; 16]);
    a.r.set_id_hints(vec![(legacy, "a.md".into()), (B16([9; 16]), "b.md".into())]);
    a.disk.borrow_mut().user_write("a.md", Some("alpha"));
    a.disk.borrow_mut().user_write("b.md", Some("beta"));
    a.r.observe(None).unwrap();
    let r = crate::Store::record(a.r.store(), &legacy).unwrap().unwrap();
    assert_eq!(r.path, "a.md");
    let taken = crate::Store::record(a.r.store(), &B16([9; 16]))
        .unwrap()
        .unwrap();
    assert_eq!(taken.path, "taken.md", "a held ID is not reused");
    assert!(
        crate::Store::record_at(a.r.store(), &mdbn_core::paths::path_key("b.md"))
            .unwrap()
            .is_some()
    );
}

#[test]
fn read_only_volume_refuses_writes_emits_incident_and_ingests_without_retrying() {
    use mdbn_wire::client::{HoldReason, IncidentKind, SyncMode};
    let svc = FakeLogService::new();
    let base = node_mode(&svc, 1, SyncMode::LocalOnly);
    let disk = base.disk.clone();
    disk.borrow_mut().read_only = true;
    disk.borrow_mut().user_write("existing.md", Some("on disk"));
    let mut a = reopen_mode(
        &svc,
        1,
        SyncMode::LocalOnly,
        base.r.into_store(),
        base.log,
        disk,
        Box::new(TestPlanner),
    );

    assert!(
        a.r.status(a.s)
            .unwrap()
            .incidents
            .iter()
            .any(|i| i.kind == IncidentKind::ReadOnly),
        "opening on a read-only volume reports IncidentKind::ReadOnly"
    );

    // Reads and external ingest still work without scheduling doomed publish retries.
    a.r.observe(None).unwrap();
    a.r.tick();
    assert_eq!(
        a.r.get(
            a.s,
            crate::api::Target::Path("existing.md".into()),
            mdbn_wire::client::Include {
                effective: None,
                body: None,
                document: Some(true),
                diagnostics: None,
            }
        )
        .unwrap()
        .document
        .as_deref(),
        Some("on disk")
    );
    let attempts_after_ingest = a.disk.borrow().publish_attempts;
    a.r.tick();
    assert_eq!(a.disk.borrow().publish_attempts, attempts_after_ingest);
    assert!(a.r.retry_publish.is_empty());

    // Client writes fail closed with forbidden/read_only_volume and commit nothing.
    let err =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::Create(Create {
                    id: B16([77; 16]),
                    path: Some("blocked.md".into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline("never written".into())),
                })],
                mutation_id: None,
                conflict_mode: None,
                timezone: None,
                allow_partial: None,
                mutation_ids: None,
                dry_run: None,
                include: None,
                wait: None,
                validation: None,
                source: None,
                room: None,
            },
        )
        .unwrap_err();
    assert_eq!(err.problem().code, "forbidden");
    assert_eq!(err.problem().reason.as_deref(), Some("read_only_volume"));
    assert_eq!(a.r.sync_status().pending, 0);
    assert_eq!(a.r.store().record_count().unwrap(), 1);
    assert!(a.file("blocked.md").is_none());

    // Resolving a hold (even TakeTheirs on a ReadOnly hold) also fails closed.
    let hold_id = B16([88; 16]);
    a.r.store_mut()
        .commit(Tx {
            holds_put: vec![Hold {
                id: hold_id,
                path: "held.md".into(),
                reason: HoldReason::ReadOnly,
                since: 1,
                base: None,
                mine: mdbn_wire::snapshot::TextOrBlob::Text("local".into()),
                theirs: None,
                saves: 1,
            }],
            ..Tx::default()
        })
        .unwrap();
    let err =
        a.r.resolve_hold(a.s, hold_id, HoldResolution::TakeTheirs)
            .unwrap_err();
    assert_eq!(err.problem().code, "forbidden");
    assert_eq!(err.problem().reason.as_deref(), Some("read_only_volume"));

    // Paired local-web sessions also read normally and fail closed on writes.
    let web_owner = B16([91; 16]);
    a.r.enable_local_web(move |owner| owner == web_owner)
        .unwrap();
    let web =
        a.r.hello(
            SessionAuth::LocalWeb(web_owner),
            HelloParams {
                versions: vec![Version { major: 1, minor: 0 }],
                client_name: "web".into(),
                client_version: "1".into(),
                features: None,
                timezone: None,
            },
        )
        .unwrap()
        .0;
    assert_eq!(
        a.r.get(
            web,
            crate::api::Target::Path("existing.md".into()),
            mdbn_wire::client::Include {
                effective: None,
                body: None,
                document: Some(true),
                diagnostics: None,
            }
        )
        .unwrap()
        .document
        .as_deref(),
        Some("on disk")
    );
    let err =
        a.r.submit(
            web,
            SubmitParams {
                ops: vec![Op::Create(Create {
                    id: B16([92; 16]),
                    path: Some("web-blocked.md".into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline("never written".into())),
                })],
                mutation_id: None,
                conflict_mode: None,
                timezone: None,
                allow_partial: None,
                mutation_ids: None,
                dry_run: None,
                include: None,
                wait: None,
                validation: None,
                source: None,
                room: None,
            },
        )
        .unwrap_err();
    assert_eq!(err.problem().code, "forbidden");
    assert_eq!(err.problem().reason.as_deref(), Some("read_only_volume"));
    assert_eq!(a.r.sync_status().pending, 0);
}

#[test]
fn read_only_drift_settles_not_published_without_retrying() {
    use mdbn_wire::client::PublishState;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.disk.borrow_mut().defer = true;
    let r = create(&mut a, 1, "a.md", "one");
    assert_eq!(r.published, Some(PublishState::Publishing));
    a.disk.borrow_mut().read_only = true;
    a.disk.borrow_mut().complete();
    a.r.on_store_progress();
    assert_eq!(
        a.r.receipt(a.s, r.mutation).unwrap().published,
        Some(PublishState::NotPublished)
    );
    assert_eq!(a.r.publish_waits_open(), 0);
    assert!(a.r.retry_publish.is_empty());
    let attempts = a.disk.borrow().publish_attempts;
    a.r.tick();
    assert_eq!(a.disk.borrow().publish_attempts, attempts);
}

#[test]
fn synced_read_only_volume_applies_remote_entries_and_refuses_local_writes() {
    use mdbn_wire::client::IncidentKind;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let b0 = node(&svc, 2);
    let b_disk = b0.disk.clone();
    b_disk.borrow_mut().read_only = true;
    let mut b = reopen(&svc, 2, b0.r.into_store(), b0.log, b_disk);

    create(&mut a, 1, "remote.md", "from a");
    settle(&mut [&mut a, &mut b]);

    assert!(
        b.r.status(b.s)
            .unwrap()
            .incidents
            .iter()
            .any(|i| i.kind == IncidentKind::ReadOnly)
    );
    assert_eq!(
        b.r.get(
            b.s,
            crate::api::Target::Path("remote.md".into()),
            mdbn_wire::client::Include {
                effective: None,
                body: None,
                document: Some(true),
                diagnostics: None,
            }
        )
        .unwrap()
        .document
        .as_deref(),
        Some("from a")
    );
    assert!(b.file("remote.md").is_none());
    assert!(b.r.retry_publish.is_empty());
    let attempts = b.disk.borrow().publish_attempts;
    b.r.tick();
    assert_eq!(b.disk.borrow().publish_attempts, attempts);

    let err =
        b.r.submit(
            b.s,
            SubmitParams {
                ops: vec![Op::Create(Create {
                    id: B16([79; 16]),
                    path: Some("local-write.md".into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline("blocked".into())),
                })],
                mutation_id: None,
                conflict_mode: None,
                timezone: None,
                allow_partial: None,
                mutation_ids: None,
                dry_run: None,
                include: None,
                wait: None,
                validation: None,
                source: None,
                room: None,
            },
        )
        .unwrap_err();
    assert_eq!(err.problem().code, "forbidden");
    assert_eq!(err.problem().reason.as_deref(), Some("read_only_volume"));
    assert_eq!(b.r.sync_status().pending, 0);
}

// ------------------------------------------------- refused edits (`refused.rs`)

/// More than the fake log takes in one item (see [`item_limited`]).
fn big() -> String {
    "x".repeat(8192)
}

/// A node whose log refuses items over 4 KiB `too_large`/`item_bytes`, as the
/// service does, with record 1 confirmed at `a.md`.
fn item_limited(svc: &FakeLogService, n: u8) -> Node {
    let mut a = node(svc, n);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a]);
    a.log.faults.item_bytes_limit = Some(4096);
    a
}

/// Save `text` at `path` on disk and ingest it; the captured mutation's ID.
fn save(n: &mut Node, path: &str, text: Option<&str>) -> Uuid {
    n.disk.borrow_mut().user_write(path, text);
    n.r.observe(None).unwrap();
    let rows = n.r.store().pending(None, 64).unwrap();
    rows.last().unwrap().mutation.id
}

// A conditional exit capture can settle after ownership passed to an ordinary choice.
fn refused_document_targets(conditional: bool, offered: Option<(B16, &str)>) -> Vec<String> {
    let mut holder = node(&FakeLogService::new(), 1);
    create(&mut holder, 1, "a.md", "pear");
    settle(&mut [&mut holder]);
    let mutation = save(&mut holder, "a.md", Some("lemon"));
    let mut row = holder.r.store().pending_get(&mutation).unwrap().unwrap();
    let [mdbn_wire::attachment_runtime_v1::Op::Legacy(Op::Document(doc))] =
        row.mutation.ops.as_mut_slice()
    else {
        panic!("expected the disk capture")
    };
    if conditional {
        doc.if_revision = Some(h("pear"));
    }
    if let Some((id, mine)) = offered {
        holder
            .r
            .store_mut()
            .commit(Tx {
                holds_put: vec![Hold {
                    id,
                    path: "a.md".into(),
                    reason: mdbn_wire::client::HoldReason::Conflict,
                    since: 0,
                    base: Some(mdbn_wire::snapshot::TextOrBlob::Text("pear".into())),
                    mine: mdbn_wire::snapshot::TextOrBlob::Text(mine.into()),
                    theirs: Some(mdbn_wire::snapshot::TextOrBlob::Text("apple".into())),
                    saves: 1,
                }],
                ..Tx::default()
            })
            .unwrap();
    }
    let problem = crate::api::ErrorCode::Conflict.problem_with_reason("revision", "stale");
    holder
        .r
        .refused_targets(&row.mutation, row.submitted, &row.effects, &problem)
        .unwrap()
        .into_iter()
        .map(|file| file.path)
        .collect()
}

#[test]
fn an_ordinary_refused_write_keeps_its_fence_with_an_identical_offer() {
    assert_eq!(
        refused_document_targets(false, Some((B16([1; 16]), "lemon"))),
        ["a.md"]
    );
}

fn refused(n: &Node) -> Vec<(String, Option<String>)> {
    n.r.refused_files()
        .map(|(p, problem, _)| (p.to_string(), problem.reason.clone()))
        .collect()
}

fn integrity(n: &Node) -> bool {
    n.r.sync_status()
        .incidents
        .iter()
        .any(|i| i.kind == mdbn_wire::client::IncidentKind::Integrity)
}

fn rejected_with(n: &Node, m: &Uuid, reason: &str) {
    let r = n.r.store().local_receipt(m).unwrap().unwrap();
    assert_eq!(r.state, mdbn_wire::client::ReceiptState::Rejected);
    let p = r.problem.unwrap();
    assert_eq!(p.code, "too_large");
    assert_eq!(p.reason.as_deref(), Some(reason));
}

/// Exchange calls as `settle` does; the item count of every append sent.
fn settle_counting_appends(n: &mut Node) -> Vec<usize> {
    use crate::log::{LogClient, LogPort};
    let mut sizes = Vec::new();
    for _ in 0..100 {
        n.r.observe(None).unwrap();
        for call in n.r.take_log_calls() {
            if let crate::log::LogRequest::Append(p) = &call.request {
                sizes.push(p.items.len());
            }
            let reply = n.log.call(call.request);
            n.r.on_log_reply(call.id, reply);
        }
        n.r.tick();
    }
    sizes
}

/// (a) The log refuses one edit for its size: the edit is rejected, the file
/// keeps the user's bytes and says why, and the collection keeps syncing.
#[test]
fn a_refused_edit_is_rejected_and_keeps_the_user_bytes() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    let m = save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    rejected_with(&a, &m, "item_bytes");
    assert_eq!(a.file("a.md"), Some(big()), "the user's bytes are kept");
    assert_eq!(
        a.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        "original"
    );
    assert_eq!(
        refused(&a),
        vec![("a.md".into(), Some("item_bytes".into()))]
    );
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
    assert!(!integrity(&a));
    assert_ne!(a.r.append, crate::replica::append::AppendState::Stopped);
    // Other files keep syncing.
    a.disk.borrow_mut().user_write("b.md", Some("fine"));
    settle(&mut [&mut a]);
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert_eq!(a.r.store().record_count().unwrap(), 2);
    assert_eq!(a.file("a.md"), Some(big()));
}

/// (b) Editing the refused file again syncs the new bytes from the local view:
/// no hold, and the fence is gone.
#[test]
fn editing_a_refused_file_again_syncs_it() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    let m = save(&mut a, "a.md", Some("smaller"));
    settle(&mut [&mut a]);
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
    assert_eq!(
        a.r.store().local_receipt(&m).unwrap().unwrap().state,
        mdbn_wire::client::ReceiptState::Confirmed
    );
    assert_eq!(
        a.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        "smaller"
    );
    assert_eq!(a.file("a.md").as_deref(), Some("smaller"));
    assert!(refused(&a).is_empty());
}

/// (b) A refused move edited again at its new path moves the same record:
/// the old path is not recreated, now or after a restart.
#[test]
fn editing_a_refused_move_again_moves_the_record() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    move_file(&mut a, "a.md", "b.md", &big());
    settle(&mut [&mut a]);
    assert_eq!(
        refused(&a),
        vec![("b.md".into(), Some("item_bytes".into()))]
    );
    assert!(a.file("a.md").is_none(), "the move is not undone");
    assert_eq!(a.file("b.md"), Some(big()));
    save(&mut a, "b.md", Some("moved"));
    settle(&mut [&mut a]);
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
    assert!(refused(&a).is_empty());
    let row = a.r.store().record(&B16([1; 16])).unwrap().unwrap();
    assert_eq!((row.path.as_str(), row.doc.as_str()), ("b.md", "moved"));
    assert_eq!(a.r.store().record_count().unwrap(), 1);
    let Node { r, log, disk, .. } = a;
    let mut a = reopen(&svc, 1, r.into_store(), log, disk);
    settle(&mut [&mut a]);
    assert!(a.file("a.md").is_none());
    assert_eq!(a.file("b.md").as_deref(), Some("moved"));
}

/// (c) A refused delete is not undone: the file is not recreated, now or
/// after a restart.
#[test]
fn a_refused_delete_is_not_recreated() {
    use crate::log::{LogError, LogErrorCode};
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    a.log.faults.fail_appends = vec![LogError::Service {
        code: LogErrorCode::TooLarge,
        reason: Some("item_bytes".into()),
        retry_after_ms: None,
        missing: Vec::new(),
    }];
    let m = save(&mut a, "a.md", None);
    settle(&mut [&mut a]);
    rejected_with(&a, &m, "item_bytes");
    assert!(a.file("a.md").is_none());
    assert!(a.r.store().record(&B16([1; 16])).unwrap().is_some());
    assert_eq!(
        refused(&a),
        vec![("a.md".into(), Some("item_bytes".into()))]
    );
    let Node { r, log, disk, .. } = a;
    let mut a = reopen(&svc, 1, r.into_store(), log, disk);
    settle(&mut [&mut a]);
    assert!(a.file("a.md").is_none(), "not recreated at open");
    assert_eq!(refused(&a).len(), 1);
}

/// (d) The fence and its notice survive a restart; nothing is re-sent and the
/// file is untouched.
#[test]
fn a_refused_edit_stays_refused_after_a_restart() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    let m = save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    let head = svc.head(&COL);
    let Node { r, log, disk, .. } = a;
    let mut a = reopen(&svc, 1, r.into_store(), log, disk);
    let appends = settle_counting_appends(&mut a);
    assert!(appends.is_empty(), "{appends:?}");
    assert_eq!(svc.head(&COL), head);
    rejected_with(&a, &m, "item_bytes");
    assert_eq!(
        refused(&a),
        vec![("a.md".into(), Some("item_bytes".into()))]
    );
    assert_eq!(a.file("a.md"), Some(big()));
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
}

/// (e) An edit shrunk but still too large is refused again, its notice still
/// shown; the real fix then syncs. No circuit breaker stops the loop.
#[test]
fn a_still_too_large_edit_is_refused_again_then_a_fix_syncs() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    let first = save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    rejected_with(&a, &first, "item_bytes");
    let smaller = "x".repeat(6000);
    let second = save(&mut a, "a.md", Some(&smaller));
    settle(&mut [&mut a]);
    rejected_with(&a, &second, "item_bytes");
    assert_eq!(
        refused(&a),
        vec![("a.md".into(), Some("item_bytes".into()))]
    );
    assert_eq!(a.file("a.md"), Some(smaller));
    assert!(!integrity(&a));
    let fixed = save(&mut a, "a.md", Some("fixed"));
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.store().local_receipt(&fixed).unwrap().unwrap().state,
        mdbn_wire::client::ReceiptState::Confirmed
    );
    assert_eq!(
        a.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        "fixed"
    );
    assert!(refused(&a).is_empty());
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
}

/// (e) Two oversized autosaves of one file in one batch are both rejected; the
/// loop does not stop.
#[test]
fn two_oversized_autosaves_in_one_batch_are_both_rejected() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    let first = save(&mut a, "a.md", Some(&big()));
    let later = "y".repeat(8192);
    let second = save(&mut a, "a.md", Some(&later));
    assert_ne!(first, second);
    settle(&mut [&mut a]);
    for m in [first, second] {
        assert_eq!(
            a.r.store().local_receipt(&m).unwrap().unwrap().state,
            mdbn_wire::client::ReceiptState::Rejected
        );
    }
    assert_eq!(a.file("a.md"), Some(later));
    assert_eq!(refused(&a).len(), 1);
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert!(!integrity(&a));
    assert_ne!(a.r.append, crate::replica::append::AppendState::Stopped);
}

/// (e) Two different oversized files are both rejected; the loop does not stop.
#[test]
fn two_different_oversized_files_are_both_rejected() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    let one = save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    let two = save(&mut a, "b.md", Some(&big()));
    settle(&mut [&mut a]);
    rejected_with(&a, &one, "item_bytes");
    rejected_with(&a, &two, "item_bytes");
    assert_eq!(refused(&a).len(), 2);
    assert_eq!(a.file("b.md"), Some(big()));
    assert!(!integrity(&a));
    assert_ne!(a.r.append, crate::replica::append::AppendState::Stopped);
}

/// (f) A refused batch is probed one row at a time: only the guilty edit is
/// rejected; the others confirm.
#[test]
fn a_refused_batch_rejects_only_the_guilty_item() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    {
        let mut d = a.disk.borrow_mut();
        d.user_write("one.md", Some("1"));
        d.user_write("big.md", Some(&big()));
        d.user_write("two.md", Some("2"));
    }
    let appends = settle_counting_appends(&mut a);
    assert!(
        appends.windows(2).any(|w| w[0] > 1 && w[1] == 1),
        "a multi-item refusal sends the head alone: {appends:?}"
    );
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    assert_eq!(a.r.store().record_count().unwrap(), 3);
    assert_eq!(
        refused(&a),
        vec![("big.md".into(), Some("item_bytes".into()))]
    );
    assert_eq!(a.file("big.md"), Some(big()));
    assert!(!integrity(&a));
    assert_ne!(a.r.append, crate::replica::append::AppendState::Stopped);
    // The probe is one-shot: later batches carry several items again.
    {
        let mut d = a.disk.borrow_mut();
        d.user_write("three.md", Some("3"));
        d.user_write("four.md", Some("4"));
    }
    let appends = settle_counting_appends(&mut a);
    assert_eq!(appends, vec![2]);
}

/// (g) Refusals that are not about one change still stop the loop with an
/// integrity incident, and nothing is rejected or published.
#[test]
fn chain_signature_epoch_and_not_found_refusals_still_stop() {
    use crate::log::{LogError, LogErrorCode};
    for (code, reason) in [
        (LogErrorCode::Invalid, Some("kind")),
        (LogErrorCode::Invalid, Some("shape")),
        (LogErrorCode::Invalid, Some("chain")),
        (LogErrorCode::Invalid, Some("signature")),
        (LogErrorCode::Invalid, Some("epoch")),
        (LogErrorCode::NotFound, None),
    ] {
        let svc = FakeLogService::new();
        let mut a = item_limited(&svc, 1);
        a.log.faults.fail_appends = vec![LogError::Service {
            code,
            reason: reason.map(String::from),
            retry_after_ms: None,
            missing: Vec::new(),
        }];
        let m = save(&mut a, "a.md", Some("edited"));
        settle(&mut [&mut a]);
        assert!(integrity(&a), "{reason:?}");
        assert_eq!(a.r.append, crate::replica::append::AppendState::Stopped);
        assert!(a.r.store().pending_get(&m).unwrap().is_some());
        assert!(a.r.store().local_receipt(&m).unwrap().is_none());
        assert!(refused(&a).is_empty());
        assert_eq!(a.file("a.md").as_deref(), Some("edited"));
    }
}

/// (h) A disk edit rejected while planning its append (over 1 MiB sealed, with
/// the real planner) keeps the user's bytes, and the store knows those bytes,
/// so nothing overwrites them, now or after a restart.
#[test]
fn a_disk_edit_too_large_to_append_keeps_its_bytes() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    // Both documents are admissible alone. The base plus one copy of the
    // replacement still exceeds the sealed limit after literal sharing.
    let original = "x".repeat(64 * 1024);
    a.disk.borrow_mut().user_write("a.md", Some(&original));
    settle(&mut [&mut a]);
    assert_eq!(a.r.store().record_count().unwrap(), 1);
    let doc = "y".repeat(1_000_000);
    a.disk.borrow_mut().user_write("a.md", Some(&doc));
    settle(&mut [&mut a]);
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    let id = crate::Store::record_at(a.r.store(), &mdbn_core::paths::path_key("a.md"))
        .unwrap()
        .unwrap();
    assert!(
        a.r.store().record(&id).unwrap().unwrap().doc == original,
        "the refused edit must leave the confirmed document intact"
    );
    let problems: Vec<_> =
        a.r.refused_files()
            .map(|(p, problem, _)| (p.to_string(), problem.code.clone()))
            .collect();
    assert_eq!(problems, vec![("a.md".into(), "too_large".into())]);
    assert!(a.file("a.md").as_deref() == Some(doc.as_str()));
    assert_eq!(a.disk.borrow().known.get("a.md"), Some(&h(&doc)));
    assert!(!integrity(&a));
    let Node { r, log, disk, .. } = a;
    let mut a = reopen(&svc, 1, r.into_store(), log, disk);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a]);
    assert!(a.file("a.md").as_deref() == Some(doc.as_str()));
    assert_eq!(a.disk.borrow().known.get("a.md"), Some(&h(&doc)));
    assert_eq!(refused(&a).len(), 1);
}

/// (h) An app's write too large to append keeps the bytes its records left on
/// disk (a store with files).
#[test]
fn an_app_write_too_large_to_append_keeps_its_files() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    settle(&mut [&mut a]);
    let doc = "y".repeat(300_000);
    let paths = ["h1.md", "h2.md", "h3.md", "h4.md"];
    let r =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: paths
                    .iter()
                    .enumerate()
                    .map(|(i, p)| {
                        Op::Create(Create {
                            id: B16([40 + i as u8; 16]),
                            path: Some((*p).into()),
                            type_name: None,
                            frontmatter: None,
                            body: None,
                            document: Some(Text::Inline(doc.clone())),
                        })
                    })
                    .collect(),
                mutation_id: None,
                conflict_mode: None,
                timezone: None,
                allow_partial: None,
                mutation_ids: None,
                dry_run: None,
                include: None,
                wait: None,
                validation: None,
                source: None,
                room: None,
            },
        )
        .unwrap()
        .remove(0);
    settle(&mut [&mut a]);
    let receipt = a.r.store().local_receipt(&r.mutation).unwrap().unwrap();
    assert_eq!(receipt.state, mdbn_wire::client::ReceiptState::Rejected);
    assert_eq!(receipt.problem.unwrap().code, "too_large");
    for p in paths {
        assert_eq!(a.file(p).as_deref(), Some(doc.as_str()), "{p}");
    }
    assert_eq!(refused(&a).len(), paths.len());
    assert_eq!(a.r.store().record_count().unwrap(), 0);
    assert!(!integrity(&a));
}

/// (i) A confirmed change elsewhere to a refused file becomes a conflict hold
/// (mine: the bytes on disk; theirs: the new version), never published over.
#[test]
fn a_remote_change_to_a_refused_file_is_held_as_a_conflict() {
    use mdbn_wire::snapshot::TextOrBlob;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    a.log.faults.item_bytes_limit = Some(4096);
    save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    b.disk.borrow_mut().user_write("a.md", Some("theirs"));
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.file("a.md"), Some(big()), "the disk is untouched");
    let holds = a.r.list_holds(a.s).unwrap();
    assert_eq!(holds.len(), 1);
    assert_eq!(holds[0].reason, mdbn_wire::client::HoldReason::Conflict);
    assert_eq!(holds[0].path, "a.md");
    assert_eq!(holds[0].mine, TextOrBlob::Text(big()));
    assert_eq!(holds[0].theirs, Some(TextOrBlob::Text("theirs".into())));
    assert!(refused(&a).is_empty(), "the hold replaces the fence");
    assert!(!integrity(&a));
    assert_eq!(b.file("a.md").as_deref(), Some("theirs"));
}

/// An app's write the log refuses for its size, on a store with files: its
/// bytes stay on disk with a notice, and a later edit of the file syncs.
#[test]
fn an_app_write_refused_for_its_size_keeps_its_bytes_until_edited() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    let m = create(&mut a, 2, "app.md", &big()).mutation;
    settle(&mut [&mut a]);
    rejected_with(&a, &m, "item_bytes");
    assert_eq!(a.file("app.md"), Some(big()));
    assert_eq!(
        refused(&a),
        vec![("app.md".into(), Some("item_bytes".into()))]
    );
    assert!(!integrity(&a));
    let edit = save(&mut a, "app.md", Some("typed"));
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.store().local_receipt(&edit).unwrap().unwrap().state,
        mdbn_wire::client::ReceiptState::Confirmed
    );
    let row = a.r.store().record(&B16([2; 16])).unwrap().unwrap();
    assert_eq!((row.path.as_str(), row.doc.as_str()), ("app.md", "typed"));
    assert!(refused(&a).is_empty());
}

/// A change made here as a file edit (`submit` with `source: external`, as the
/// `mdbase` commands do), while another device changed the same note: apart they
/// merge, and where they clash both are kept. Neither is dropped.
#[test]
fn a_submitted_file_edit_survives_another_devices_change() {
    use mdbn_wire::snapshot::TextOrBlob;
    let edit = |a: &mut Node, base: &str, new: &str| {
        let at = |doc: &str| mdbn_wire::intent::DocVersion {
            path: "a.md".into(),
            doc: Text::Inline(doc.into()),
        };
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::Document(mdbn_wire::intent::Document {
                    id: B16([1; 16]),
                    base: Some(at(base)),
                    new: Some(at(new)),
                    if_revision: None,
                })],
                source: Some(mdbn_wire::intent::Source::External),
                mutation_id: None,
                conflict_mode: None,
                timezone: None,
                allow_partial: None,
                mutation_ids: None,
                dry_run: None,
                include: None,
                wait: None,
                validation: None,
                room: None,
            },
        )
        .unwrap()
    };
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    for n in [&mut a, &mut b] {
        n.r.planner = Box::new(crate::plan::CorePlanner);
    }
    create(&mut a, 1, "a.md", "one\n\ntwo\n");
    settle(&mut [&mut a, &mut b]);

    save(&mut b, "a.md", Some("ONE\n\ntwo\n"));
    settle(&mut [&mut b]);
    edit(&mut a, "one\n\ntwo\n", "one\n\nTWO\n");
    settle(&mut [&mut a, &mut b]);
    for n in [&a, &b] {
        assert_eq!(n.file("a.md").as_deref(), Some("ONE\n\nTWO\n"));
    }
    assert!(a.r.list_holds(a.s).unwrap().is_empty());

    save(&mut b, "a.md", Some("ONE\n\ntheirs\n"));
    settle(&mut [&mut b]);
    edit(&mut a, "ONE\n\nTWO\n", "ONE\n\nmine\n");
    settle(&mut [&mut a, &mut b]);
    let holds = a.r.list_holds(a.s).unwrap();
    assert_eq!(holds.len(), 1);
    assert_eq!(holds[0].reason, mdbn_wire::client::HoldReason::Conflict);
    assert_eq!(holds[0].mine, TextOrBlob::Text("ONE\n\nmine\n".into()));
    assert_eq!(
        holds[0].theirs,
        Some(TextOrBlob::Text("ONE\n\ntheirs\n".into()))
    );
    assert_eq!(a.file("a.md").as_deref(), Some("ONE\n\nmine\n"));
    assert_eq!(b.file("a.md").as_deref(), Some("ONE\n\ntheirs\n"));
    assert!(!integrity(&a));
}

/// An app's write rejected for anything but the change itself (here a
/// conflict) reverts as before: no fence, no notice.
#[test]
fn an_app_write_rejected_for_a_conflict_reverts() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    settle(&mut [&mut a, &mut b]);
    let m = create(&mut a, 2, "same.md", "app").mutation;
    a.r.observe(None).unwrap();
    create(&mut b, 3, "same.md", "theirs");
    settle(&mut [&mut b]);
    settle(&mut [&mut a, &mut b]);
    let r = a.r.store().local_receipt(&m).unwrap().unwrap();
    assert_eq!(r.state, mdbn_wire::client::ReceiptState::Rejected);
    assert_eq!(r.problem.unwrap().code, "conflict");
    assert!(refused(&a).is_empty());
    assert_eq!(a.file("same.md").as_deref(), Some("theirs"));
}

/// A refused move whose new path another device then takes with a different
/// record: the fence (matched by record) survives, the old path is not
/// recreated, and the new path keeps the user's bytes.
#[test]
fn a_refused_move_keeps_its_fence_when_another_record_takes_its_path() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    a.log.faults.item_bytes_limit = Some(4096);
    move_file(&mut a, "a.md", "b.md", &big());
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    create(&mut b, 2, "b.md", "another");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        a.r.store().record(&B16([2; 16])).unwrap().unwrap().path,
        "b.md"
    );
    assert_eq!(
        refused(&a),
        vec![("b.md".into(), Some("item_bytes".into()))]
    );
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
    assert!(a.file("a.md").is_none(), "not recreated");
    assert_eq!(a.file("b.md"), Some(big()));
}

/// A snapshot install does not publish over a fenced record, and the next
/// edit there, its base no longer the confirmed version, is a conflict hold
/// (mine: the disk's bytes) as apply would make: the disk keeps the user's
/// bytes in every state, through a restart too.
#[test]
fn a_snapshot_under_a_refused_file_then_an_edit_is_held() {
    use mdbn_wire::snapshot::TextOrBlob;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    b.log.faults.item_bytes_limit = Some(4096);
    save(&mut b, "a.md", Some(&big()));
    settle(&mut [&mut b]);
    assert_eq!(refused(&b).len(), 1);
    assert_eq!(b.file("a.md"), Some(big()));
    save(&mut a, "a.md", Some("theirs"));
    settle(&mut [&mut a]);
    let seq = a.r.head().seq;
    a.r.build_snapshot_now().unwrap();
    settle(&mut [&mut a]);
    svc.compact(&COL, seq);
    // B missed the entries: it finds them compacted and installs the snapshot.
    let _ = crate::log::LogClient::poll_pushes(&mut b.log);
    crate::log::LogPort::on_log_push(&mut b.r, crate::log::LogPush::Reconnected);
    settle(&mut [&mut b]);
    assert_eq!(b.r.stats.snapshots_installed, 1);
    assert_eq!(
        b.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        "theirs"
    );
    assert_eq!(b.file("a.md"), Some(big()), "the disk is untouched");
    b.disk.borrow_mut().user_write("a.md", Some("mine again"));
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("a.md").as_deref(), Some("mine again"));
    let holds = b.r.list_holds(b.s).unwrap();
    assert_eq!(holds.len(), 1, "{holds:?}");
    assert_eq!(holds[0].reason, mdbn_wire::client::HoldReason::Conflict);
    assert_eq!(holds[0].path, "a.md");
    assert_eq!(holds[0].mine, TextOrBlob::Text("mine again".into()));
    assert_eq!(holds[0].theirs, Some(TextOrBlob::Text("theirs".into())));
    assert!(b.r.store().conflicts(None).unwrap().is_empty());
    assert_eq!(b.r.store().pending_count().unwrap(), 0);
    assert!(refused(&b).is_empty(), "the hold replaces the fence");
    assert_eq!(
        a.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        "theirs",
        "not overwritten"
    );
    let Node { r, log, disk, .. } = b;
    let mut b = reopen(&svc, 2, r.into_store(), log, disk);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("a.md").as_deref(), Some("mine again"));
    assert_eq!(b.r.list_holds(b.s).unwrap().len(), 1);
}

/// A resource edited on disk (an `api` write) that the log refuses for its
/// size keeps its bytes with a notice; a later edit syncs.
#[test]
fn a_refused_resource_edit_keeps_its_bytes_until_edited() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    let config = "spec_version: 0.3.0\nsettings:\n  timezone: UTC\n";
    a.disk.borrow_mut().user_write("mdbase.yaml", Some(config));
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.store().resource("mdbase.yaml").unwrap().as_deref(),
        Some(config)
    );
    a.log.faults.item_bytes_limit = Some(4096);
    let large = format!("{config}# {}\n", "x".repeat(8192));
    a.disk.borrow_mut().user_write("mdbase.yaml", Some(&large));
    settle(&mut [&mut a]);
    assert_eq!(
        a.file("mdbase.yaml"),
        Some(large.clone()),
        "the user's bytes are kept"
    );
    assert_eq!(
        a.r.store().resource("mdbase.yaml").unwrap().as_deref(),
        Some(config)
    );
    assert_eq!(
        refused(&a),
        vec![("mdbase.yaml".into(), Some("item_bytes".into()))]
    );
    assert!(!integrity(&a));
    assert_eq!(a.r.store().pending_count().unwrap(), 0);
    let fixed = format!("{config}# fixed\n");
    a.disk.borrow_mut().user_write("mdbase.yaml", Some(&fixed));
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.store().resource("mdbase.yaml").unwrap().as_deref(),
        Some(fixed.as_str())
    );
    assert_eq!(a.file("mdbase.yaml"), Some(fixed));
    assert!(refused(&a).is_empty());
    assert!(!integrity(&a));
}

/// The app's whole-document write of record 1 at `a.md`, based on `base`.
fn app_document(n: &mut Node, base: &str, doc: &str) -> mdbn_wire::client::Receipt {
    app_document_at(n, base, doc, None)
}

/// [`app_document`] at the write's own validation `level`.
fn app_document_at(
    n: &mut Node,
    base: &str,
    doc: &str,
    level: Option<mdbn_wire::intent::Level>,
) -> mdbn_wire::client::Receipt {
    use mdbn_wire::intent::{DocVersion, Document};
    let version = |d: &str| DocVersion {
        path: "a.md".into(),
        doc: Text::Inline(d.into()),
    };
    n.r.submit(
        n.s,
        SubmitParams {
            ops: vec![Op::Document(Document {
                id: B16([1; 16]),
                base: Some(version(base)),
                new: Some(version(doc)),
                if_revision: None,
            })],
            mutation_id: None,
            conflict_mode: None,
            timezone: None,
            allow_partial: None,
            mutation_ids: None,
            dry_run: None,
            include: None,
            wait: None,
            validation: level,
            source: None,
            room: None,
        },
    )
    .unwrap()
    .remove(0)
}

/// An app's write refused for its size is fenced; the app's own corrected
/// write then ends the fence and reaches the disk, with no conflict hold.
#[test]
fn an_app_fix_after_an_app_refusal_reaches_disk() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    let refused_write = app_document(&mut a, "original", &big()).mutation;
    settle(&mut [&mut a]);
    rejected_with(&a, &refused_write, "item_bytes");
    assert_eq!(a.file("a.md"), Some(big()));
    assert_eq!(refused(&a).len(), 1);
    let fix = app_document(&mut a, "original", "small").mutation;
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.store().local_receipt(&fix).unwrap().unwrap().state,
        mdbn_wire::client::ReceiptState::Confirmed
    );
    assert_eq!(a.file("a.md").as_deref(), Some("small"));
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
    assert!(refused(&a).is_empty());
}

/// A hold resolved on a fenced record (the resolution is an `api` write)
/// ends the fence once confirmed, and the resolution reaches the disk.
#[test]
fn a_hold_resolution_on_a_refused_file_clears_its_fence() {
    use mdbn_wire::snapshot::TextOrBlob;
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    a.r.store
        .commit(Tx {
            holds_put: vec![Hold {
                id: B16([1; 16]),
                path: "a.md".into(),
                reason: mdbn_wire::client::HoldReason::SuspectWrite,
                since: 1,
                base: None,
                mine: TextOrBlob::Text(big()),
                theirs: Some(TextOrBlob::Text("original".into())),
                saves: 1,
            }],
            ..Tx::default()
        })
        .unwrap();
    a.r.resolve_hold(a.s, B16([1; 16]), HoldResolution::Use("resolved".into()))
        .unwrap();
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        "resolved"
    );
    assert_eq!(a.file("a.md").as_deref(), Some("resolved"));
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
    assert!(refused(&a).is_empty());
}

/// An app's create refused and fenced, then the app's create of a different
/// record at that path: the new record reaches the disk and the fence ends.
#[test]
fn an_app_create_at_a_refused_path_reaches_disk() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    let refused_create = create(&mut a, 2, "new.md", &big()).mutation;
    settle(&mut [&mut a]);
    rejected_with(&a, &refused_create, "item_bytes");
    assert_eq!(a.file("new.md"), Some(big()));
    let fix = create(&mut a, 3, "new.md", "small").mutation;
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.store().local_receipt(&fix).unwrap().unwrap().state,
        mdbn_wire::client::ReceiptState::Confirmed
    );
    assert_eq!(a.file("new.md").as_deref(), Some("small"));
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
    assert!(refused(&a).is_empty());
}

/// The user's disk edit refused for its size, then an app's update of that
/// record: a conflict hold keeps the user's bytes; the app's write does not
/// replace them.
#[test]
fn an_app_update_over_a_refused_disk_edit_is_held() {
    use mdbn_wire::snapshot::TextOrBlob;
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    app_document(&mut a, "original", "app");
    settle(&mut [&mut a]);
    assert_eq!(a.file("a.md"), Some(big()));
    let holds = a.r.list_holds(a.s).unwrap();
    assert_eq!(holds.len(), 1);
    assert_eq!(holds[0].reason, mdbn_wire::client::HoldReason::Conflict);
    assert_eq!(holds[0].mine, TextOrBlob::Text(big()));
}

/// The user's disk edit refused, then an app's write of that record refused
/// too: the fence stays the user's, so the app's next write is held against
/// the user's bytes rather than replacing them.
#[test]
fn an_app_refusal_over_a_refused_disk_edit_keeps_the_users_fence() {
    use mdbn_wire::snapshot::TextOrBlob;
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    app_document(&mut a, "original", &"y".repeat(8192));
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    assert_eq!(a.file("a.md"), Some(big()));
    app_document(&mut a, "original", "app");
    settle(&mut [&mut a]);
    assert_eq!(a.file("a.md"), Some(big()));
    let holds = a.r.list_holds(a.s).unwrap();
    assert!(
        holds.iter().any(|h| h.mine == TextOrBlob::Text(big())),
        "the user's bytes are held: {holds:?}"
    );
}

/// [`an_app_refusal_over_a_refused_disk_edit_keeps_the_users_fence`] with the
/// app writing at `warn`: the fence's provenance comes from how the change was
/// made, not the validation level it carries.
#[test]
fn a_warn_level_app_refusal_over_a_refused_disk_edit_keeps_the_users_fence() {
    use mdbn_wire::snapshot::TextOrBlob;
    let warn = Some(mdbn_wire::intent::Level::Warn);
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    save(&mut a, "a.md", Some(&big()));
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    app_document_at(&mut a, "original", &"y".repeat(8192), warn);
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    assert_eq!(a.file("a.md"), Some(big()));
    app_document_at(&mut a, "original", "app", warn);
    settle(&mut [&mut a]);
    assert_eq!(a.file("a.md"), Some(big()));
    let holds = a.r.list_holds(a.s).unwrap();
    assert!(
        holds.iter().any(|h| h.mine == TextOrBlob::Text(big())),
        "the user's bytes are held: {holds:?}"
    );
}

/// [`an_app_fix_after_an_app_refusal_reaches_disk`] with the app writing at
/// `warn`: its own fence ends and the fix reaches the disk, with no hold.
#[test]
fn a_warn_level_app_fix_after_its_refusal_reaches_disk() {
    let warn = Some(mdbn_wire::intent::Level::Warn);
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    let refused_write = app_document_at(&mut a, "original", &big(), warn).mutation;
    settle(&mut [&mut a]);
    rejected_with(&a, &refused_write, "item_bytes");
    assert_eq!(refused(&a).len(), 1);
    app_document_at(&mut a, "original", "small", warn);
    settle(&mut [&mut a]);
    let holds = a.r.list_holds(a.s).unwrap();
    assert!(holds.is_empty(), "no hold: {holds:?}");
    assert_eq!(a.file("a.md").as_deref(), Some("small"));
    assert!(refused(&a).is_empty());
}

/// The user's new file refused for its size, then an app's create of a
/// record at that path: the user's file stays fenced, not overwritten.
#[test]
fn an_app_create_at_a_refused_disk_create_keeps_the_users_file() {
    let svc = FakeLogService::new();
    let mut a = item_limited(&svc, 1);
    save(&mut a, "new.md", Some(&big()));
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    create(&mut a, 3, "new.md", "app");
    settle(&mut [&mut a]);
    assert_eq!(a.file("new.md"), Some(big()));
    assert_eq!(refused(&a).len(), 1);
}

/// The user's resource edit refused for its size, then an app's write of
/// that resource: the user's file stays fenced, not overwritten.
#[test]
fn an_app_resource_write_over_a_refused_resource_edit_keeps_the_users_file() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    let config = "spec_version: 0.3.0\nsettings:\n  timezone: UTC\n";
    a.disk.borrow_mut().user_write("mdbase.yaml", Some(config));
    settle(&mut [&mut a]);
    a.log.faults.item_bytes_limit = Some(4096);
    let large = format!("{config}# {}\n", "x".repeat(8192));
    a.disk.borrow_mut().user_write("mdbase.yaml", Some(&large));
    settle(&mut [&mut a]);
    assert_eq!(refused(&a).len(), 1);
    a.r.submit(
        a.s,
        SubmitParams {
            ops: vec![Op::ResourcePut(mdbn_wire::intent::ResourcePut {
                path: "mdbase.yaml".into(),
                doc: Text::Inline(format!("{config}# app\n")),
                base_revision: None,
                must_not_exist: None,
            })],
            mutation_id: None,
            conflict_mode: None,
            timezone: None,
            allow_partial: None,
            mutation_ids: None,
            dry_run: None,
            include: None,
            wait: None,
            validation: None,
            source: None,
            room: None,
        },
    )
    .unwrap();
    settle(&mut [&mut a]);
    assert_eq!(a.file("mdbase.yaml"), Some(large));
    assert_eq!(refused(&a).len(), 1);
}

#[test]
fn local_web_session_and_file_backed_external_submit_invariants() {
    use mdbn_wire::intent::{DocVersion, Document, Source};

    let svc = FakeLogService::new();
    // 1. LocalWeb cannot negotiate or submit `Source::External`.
    let mut local = node_mode(&svc, 1, mdbn_wire::client::SyncMode::LocalOnly);
    local.r.planner = Box::new(crate::plan::CorePlanner);
    let web_owner = B16([0x71; 16]);
    local
        .r
        .enable_local_web(move |owner| owner == web_owner)
        .unwrap();
    let (web_session, web_hello) = local
        .r
        .hello(
            SessionAuth::LocalWeb(web_owner),
            HelloParams {
                versions: vec![Version { major: 1, minor: 4 }],
                client_name: "web".into(),
                client_version: "1".into(),
                features: Some(vec!["submit-external-source-v1".into()]),
                timezone: None,
            },
        )
        .unwrap();
    assert!(
        !web_hello
            .features
            .iter()
            .any(|f| f == "submit-external-source-v1")
    );
    let err = local
        .r
        .submit(
            web_session,
            SubmitParams {
                ops: vec![Op::Document(Document {
                    id: B16([0x72; 16]),
                    base: None,
                    new: Some(DocVersion {
                        path: "tasks/from-web.md".into(),
                        doc: Text::Inline("blocked".into()),
                    }),
                    if_revision: None,
                })],
                mutation_id: None,
                conflict_mode: None,
                timezone: None,
                allow_partial: None,
                mutation_ids: None,
                dry_run: None,
                include: None,
                wait: None,
                validation: None,
                source: Some(Source::External),
                room: None,
            },
        )
        .unwrap_err();
    assert_eq!(err.code(), Some(crate::api::ErrorCode::Forbidden));
    assert_eq!(
        err.problem().reason.as_deref(),
        Some("external_source_forbidden")
    );

    // 2. On a file-backed replica, a Host-submitted external write that rejects
    // on `if_revision` conflict must not be misclassified as a disk fence.
    let mut a = node(&svc, 2);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a]);
    let record_id = B16([0x81; 16]);
    let initial = "---\ntitle: Disk note\n---\nV1\n";
    let created =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::Document(Document {
                    id: record_id,
                    base: None,
                    new: Some(DocVersion {
                        path: "note.md".into(),
                        doc: Text::Inline(initial.into()),
                    }),
                    if_revision: None,
                })],
                mutation_id: None,
                conflict_mode: None,
                timezone: None,
                allow_partial: None,
                mutation_ids: None,
                dry_run: None,
                include: None,
                wait: None,
                validation: None,
                source: Some(Source::External),
                room: None,
            },
        )
        .unwrap();
    assert_eq!(created[0].state, mdbn_wire::client::ReceiptState::Pending);
    settle(&mut [&mut a]);

    let rejected =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::Document(Document {
                    id: record_id,
                    base: Some(DocVersion {
                        path: "note.md".into(),
                        doc: Text::Inline(initial.into()),
                    }),
                    new: Some(DocVersion {
                        path: "note.md".into(),
                        doc: Text::Inline("---\ntitle: Disk note\n---\nV2\n".into()),
                    }),
                    if_revision: Some(mdbn_wire::hash::sha256(b"different")),
                })],
                mutation_id: None,
                conflict_mode: None,
                timezone: None,
                allow_partial: None,
                mutation_ids: None,
                dry_run: None,
                include: None,
                wait: None,
                validation: None,
                source: Some(Source::External),
                room: None,
            },
        )
        .unwrap();
    assert_eq!(rejected[0].state, mdbn_wire::client::ReceiptState::Rejected);
    assert_eq!(rejected[0].problem.as_ref().unwrap().code, "conflict");
    assert_eq!(refused(&a).len(), 0);
}

#[test]
fn editor_path_claims_are_atomic_and_session_scoped() {
    use crate::api::FenceEditor;

    let mut n = node(&FakeLogService::new(), 1);
    let first = editor_session(&mut n);
    let second = editor_session(&mut n);
    let report = |paths: &[&str]| {
        paths
            .iter()
            .map(|path| FenceEditor {
                path: (*path).into(),
                dirty: false,
                buffer: h(""),
            })
            .collect()
    };
    n.r.fence_report(first, report(&["Notes/A.md"])).unwrap();
    n.r.fence_report(second, report(&["keep.md"])).unwrap();
    let err =
        n.r.fence_report(second, report(&["free.md", "notes/a.md"]))
            .unwrap_err();
    assert_eq!(err.problem().reason.as_deref(), Some("editor_path_claimed"));
    assert!(n.r.fence_report(first, report(&["keep.md"])).is_err());
    n.r.fence_report(first, report(&["free.md", "Notes/A.md"]))
        .unwrap();
    n.r.close(first);
    n.r.fence_report(second, report(&["notes/a.md"])).unwrap();
}

#[test]
fn a_save_with_the_expected_body_and_old_field_is_still_unpublished() {
    let old = "---\nstatus: draft\n---\nFirst\n";
    let target = "---\nstatus: done\n---\nSecond\n";
    let write = EditorWrite {
        room_file: None,
        path: "a.md".into(),
        disk: Some(old.into()),
        acknowledged: None,
        steps: vec![EditorTarget {
            changed: [true, true],
            target: Some(target.into()),
            expected: Some(target.into()),
            mutation: B16([9; 16]),
        }],
    };
    let n = node(&FakeLogService::new(), 1);
    n.disk
        .borrow_mut()
        .user_write("a.md", Some("---\nstatus: draft\n---\nSecond\n"));
    assert_eq!(write.published_prefix(n.file("a.md").as_deref()), 0);
    n.disk
        .borrow_mut()
        .user_write("a.md", Some("---\nstatus: done\n---\nSecond\n"));
    assert_eq!(write.published_prefix(n.file("a.md").as_deref()), 1);
}

fn editor_hello() -> HelloParams {
    let mut hello = super::handover::hello_params();
    hello.features = Some(vec!["fence".into()]);
    hello
}

fn editor_session(n: &mut Node) -> SessionId {
    let (session, result) = n.r.hello(SessionAuth::Host, editor_hello()).unwrap();
    assert!(result.features.iter().any(|f| f == "fence"));
    session
}

#[test]
fn a_collection_without_sync_does_not_offer_the_editor_fence() {
    let mut n = node_mode(
        &FakeLogService::new(),
        1,
        mdbn_wire::client::SyncMode::LocalOnly,
    );
    let (session, hello) = n.r.hello(SessionAuth::Host, editor_hello()).unwrap();
    assert!(!hello.features.iter().any(|f| f == "fence"));
    assert!(n.r.fence_report(session, vec![]).is_err());
}

fn open_editor(n: &mut Node) -> SessionId {
    let s = editor_session(n);
    n.r.fence_report(
        s,
        vec![crate::api::FenceEditor {
            path: "a.md".into(),
            buffer: h(&n.file("a.md").unwrap()),
            dirty: false,
        }],
    )
    .unwrap();
    s
}

fn editor_apply(
    n: &mut Node,
    editor: SessionId,
) -> (crate::api::CallbackId, crate::api::FenceApply) {
    let mut calls = n.r.take_pushes().into_iter().filter_map(|(s, p)| match p {
        crate::api::Push::FenceApply { id, apply } if s == editor => Some((id, apply)),
        _ => None,
    });
    let call = calls.next().expect("editor received the write");
    assert!(calls.next().is_none(), "one callback at a time");
    call
}

fn editor_save(n: &mut Node, text: &str) {
    n.disk.borrow_mut().user_write("a.md", Some(text));
    n.r.observe(None).unwrap();
}

fn fenced_note(svc: &FakeLogService, base: &str) -> (Node, SessionId) {
    let mut n = node(svc, 1);
    n.r.planner = Box::new(crate::plan::CorePlanner);
    create(&mut n, 1, "a.md", base);
    settle(&mut [&mut n]);
    let editor = open_editor(&mut n);
    (n, editor)
}

#[test]
fn editor_fence_merged_save_and_stale_save_after_applied() {
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState::*;
    let base = "---\nstatus: draft\n---\nFirst\n";
    let target = "---\nstatus: done\n---\nSecond\n";
    for stale_first in [false, true] {
        let svc = FakeLogService::new();
        let (mut n, editor) = fenced_note(&svc, base);
        let receipt = app_document(&mut n, base, target);
        assert_eq!(receipt.published, Some(Publishing));
        let (id, apply) = editor_apply(&mut n, editor);
        assert_eq!((apply.base, apply.expected), (h(base), h(target)));
        n.r.fence_result(editor, id, FenceResult::Applied).unwrap();
        assert_eq!(n.file("a.md").as_deref(), Some(base));
        if stale_first {
            editor_save(&mut n, "---\nstatus: draft\n---\nSecond\n");
            assert_eq!(
                n.r.receipt(n.s, receipt.mutation).unwrap().published,
                Some(Publishing)
            );
        }
        editor_save(&mut n, target);
        assert_eq!(
            n.r.receipt(n.s, receipt.mutation).unwrap().published,
            Some(Published)
        );
        assert!(n.r.store().editor_writes().unwrap().is_empty());
    }
}

#[test]
fn editor_fence_without_a_claim_keeps_ordinary_save_orders() {
    for saved in ["app", "old"] {
        let svc = FakeLogService::new();
        let mut n = node(&svc, 1);
        create(&mut n, 1, "a.md", "old");
        settle(&mut [&mut n]);
        app_document(&mut n, "old", "app");
        assert_eq!(n.file("a.md").as_deref(), Some("app"));
        editor_save(&mut n, saved);
        settle(&mut [&mut n]);
        assert_eq!(
            n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
            saved
        );
    }
}

#[test]
fn editor_fence_merges_typing_and_publishes_a_field_under_continued_typing() {
    use crate::api::FenceResult;
    let base = "---\nstatus: draft\n---\nbody";
    let target = base.replace("draft", "done");
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, base);
    let receipt = app_document(&mut n, base, &target);
    let (id, _) = editor_apply(&mut n, editor);
    let buffer = format!("{base} typing");
    n.r.fence_result(editor, id, FenceResult::BufferChanged(buffer.clone()))
        .unwrap();
    let (retry, request) = editor_apply(&mut n, editor);
    assert_eq!(request.base, h(&buffer));
    assert_eq!(request.expected, h(&format!("{target} typing")));
    assert!(n.r.fence_result(editor, id, FenceResult::NotOpen).is_err());
    n.r.fence_result(editor, retry, FenceResult::Applied)
        .unwrap();
    let saved = format!("{target} typing more");
    editor_save(&mut n, &saved);
    settle(&mut [&mut n]);
    assert_eq!(
        n.r.receipt(n.s, receipt.mutation).unwrap().published,
        Some(mdbn_wire::client::PublishState::Published)
    );
    assert_eq!(
        n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        saved
    );
}

#[test]
fn editor_fence_overlap_waits_for_file_before_holding() {
    use crate::api::FenceResult;
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "base");
    let receipt = app_document(&mut n, "base", "theirs");
    let (id, _) = editor_apply(&mut n, editor);
    n.r.fence_result(editor, id, FenceResult::BufferChanged("mine".into()))
        .unwrap();
    assert_eq!(n.file("a.md").as_deref(), Some("base"));
    assert!(n.r.list_holds(n.s).unwrap().is_empty());
    editor_save(&mut n, "base");
    assert!(n.r.list_holds(n.s).unwrap().is_empty());
    editor_save(&mut n, "mine");
    settle(&mut [&mut n]);
    let holds = n.r.list_holds(n.s).unwrap();
    assert_eq!(holds.len(), 1);
    assert_eq!(
        holds[0].mine,
        mdbn_wire::snapshot::TextOrBlob::Text("mine".into())
    );
    assert_eq!(
        holds[0].theirs,
        Some(mdbn_wire::snapshot::TextOrBlob::Text("theirs".into()))
    );
    assert_eq!(
        n.r.receipt(n.s, receipt.mutation).unwrap().published,
        Some(mdbn_wire::client::PublishState::Publishing)
    );
}

#[test]
fn editor_fence_rewritten_body_times_out_and_failed_answers_never_write() {
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState::*;
    for result in [FenceResult::Applied, FenceResult::Failed] {
        let svc = FakeLogService::new();
        let (mut n, editor) = fenced_note(&svc, "base");
        let receipt = app_document(&mut n, "base", "target");
        let (id, _) = editor_apply(&mut n, editor);
        n.r.fence_result(editor, id, result).unwrap();
        assert!(n.r.fence_result(editor, id, FenceResult::NotOpen).is_err());
        assert_eq!(n.file("a.md").as_deref(), Some("base"));
        editor_save(&mut n, "rewritten");
        assert_eq!(
            n.r.receipt(n.s, receipt.mutation).unwrap().published,
            Some(Publishing)
        );
        n.clock.set(n.clock.get() + 300_000);
        n.r.tick();
        assert_eq!(
            n.r.receipt(n.s, receipt.mutation).unwrap().published,
            Some(NotPublished)
        );
        assert_eq!(n.file("a.md").as_deref(), Some("rewritten"));
    }
}

#[test]
fn editor_fence_mixed_report_leaves_type_definitions_on_disk() {
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "a");
    let path = "_types/task.md";
    let entry = |p: &str| crate::api::FenceEditor {
        path: p.into(),
        dirty: true,
        buffer: h(""),
    };
    n.r.fence_report(editor, vec![entry("a.md"), entry(path)])
        .unwrap();
    let other = editor_session(&mut n);
    n.r.fence_report(other, vec![entry(path)]).unwrap();
    assert!(
        n.r.fence_report(other, vec![entry(path), entry("a.md")])
            .is_err()
    );
    let doc = "---\nkind: mdbase.type\nname: task\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n";
    n.r.submit(
        n.s,
        SubmitParams {
            ops: vec![Op::ResourcePut(mdbn_wire::intent::ResourcePut {
                path: path.into(),
                doc: Text::Inline(doc.into()),
                base_revision: None,
                must_not_exist: None,
            })],
            mutation_id: None,
            conflict_mode: None,
            timezone: None,
            allow_partial: None,
            mutation_ids: None,
            dry_run: None,
            include: None,
            wait: None,
            validation: None,
            source: None,
            room: None,
        },
    )
    .unwrap();
    assert_eq!(n.file(path).as_deref(), Some(doc));
    assert!(
        !n.r.take_pushes()
            .iter()
            .any(|(_, p)| matches!(p, crate::api::Push::FenceApply { .. }))
    );
}

#[test]
fn editor_fence_only_live_not_open_releases_the_write() {
    use crate::api::{CallbackId, FenceResult};
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "base");
    let r = app_document(&mut n, "base", "next");
    let (cb, _) = editor_apply(&mut n, editor);
    assert!(n.r.fence_result(n.s, cb, FenceResult::NotOpen).is_err());
    assert!(
        n.r.fence_result(editor, CallbackId(cb.0 + 1), FenceResult::NotOpen)
            .is_err()
    );
    assert_eq!(n.file("a.md").as_deref(), Some("base"));
    n.r.fence_result(editor, cb, FenceResult::NotOpen).unwrap();
    assert_eq!(n.file("a.md").as_deref(), Some("next"));
    assert_eq!(
        n.r.receipt(n.s, r.mutation).unwrap().published,
        Some(mdbn_wire::client::PublishState::Published)
    );
}

#[test]
fn editor_fence_successive_writes_publish_the_newest_prefix_seen() {
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState::*;
    for intermediate in [false, true] {
        let svc = FakeLogService::new();
        let (mut n, editor) = fenced_note(&svc, "A");
        let first = app_document(&mut n, "A", "B").mutation;
        let second = app_document(&mut n, "B", "C").mutation;
        let (id, request) = editor_apply(&mut n, editor);
        assert_eq!(request.expected, h("B"));
        n.r.fence_result(editor, id, FenceResult::Applied).unwrap();
        if intermediate {
            editor_save(&mut n, "B");
            let (id, request) = editor_apply(&mut n, editor);
            assert_eq!((request.base, request.expected), (h("B"), h("C")));
            n.r.fence_result(editor, id, FenceResult::Applied).unwrap();

            assert_eq!(n.r.receipt(n.s, first).unwrap().published, Some(Published));
            assert_eq!(
                n.r.receipt(n.s, second).unwrap().published,
                Some(Publishing)
            );
        }
        editor_save(&mut n, "C");
        assert_eq!(n.r.receipt(n.s, first).unwrap().published, Some(Published));
        assert_eq!(n.r.receipt(n.s, second).unwrap().published, Some(Published));
        n.r.fence_report(
            editor,
            vec![crate::api::FenceEditor {
                path: "a.md".into(),
                dirty: false,
                buffer: h("C"),
            }],
        )
        .unwrap();
        assert!(n.r.store().editor_writes().unwrap().is_empty());
    }
}

#[test]
fn editor_fence_successive_writes_need_all_changed_parts() {
    use mdbn_wire::client::PublishState::*;
    let svc = FakeLogService::new();
    let old = "---\nstate: old\n---\nA";
    let field = old.replace("old", "new");
    let both = field.replace('A', "B");
    let (mut n, _) = fenced_note(&svc, old);
    let first = app_document(&mut n, old, &field).mutation;
    let second = app_document(&mut n, &field, &both).mutation;
    editor_save(&mut n, &old.replace('A', "B"));
    for m in [first, second] {
        assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Publishing));
    }
    editor_save(&mut n, &both);
    for m in [first, second] {
        assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Published));
    }
}

#[test]
fn editor_fence_first_deadline_leaves_second_write_publishable() {
    use mdbn_wire::client::PublishState::*;
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "A");
    let start = n.clock.get();
    let first = app_document(&mut n, "A", "B").mutation;
    let (old_id, _) = editor_apply(&mut n, editor);
    n.clock.set(start + 1000);
    let second = app_document(&mut n, "B", "C").mutation;
    n.clock.set(start + 300_000);
    n.r.tick();
    assert!(
        n.r.fence_result(editor, old_id, crate::api::FenceResult::NotOpen)
            .is_err()
    );
    assert_eq!(
        n.r.receipt(n.s, first).unwrap().published,
        Some(NotPublished)
    );
    assert_eq!(
        n.r.receipt(n.s, second).unwrap().published,
        Some(Publishing)
    );
    assert_eq!(n.r.store().editor_writes().unwrap()[0].steps.len(), 1);
    editor_save(&mut n, "C");
    assert_eq!(
        n.r.receipt(n.s, first).unwrap().published,
        Some(NotPublished)
    );
    assert_eq!(n.r.receipt(n.s, second).unwrap().published, Some(Published));
}

#[test]
fn editor_fence_a_source_comment_can_change_alongside_a_field() {
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState;
    let base = "---\n# first instruction\nstatus: draft\n---\nbody";
    let target = "---\n# second instruction\nstatus: done\n---\nbody";
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, base);
    let mutation = app_document(&mut n, base, target).mutation;
    let (callback, request) = editor_apply(&mut n, editor);
    assert_eq!(request.expected, h(target));
    n.r.fence_result(editor, callback, FenceResult::Applied)
        .unwrap();
    // The user had changed status independently before the callback. This save
    // shows its value, but is missing the write's other change to the document.
    let stale = base.replace("draft", "done");
    editor_save(&mut n, &stale);
    assert_eq!(n.file("a.md").as_deref(), Some(stale.as_str()));
    assert_eq!(
        n.r.receipt(n.s, mutation).unwrap().published,
        Some(PublishState::Publishing)
    );
}

#[test]
fn editor_fence_properties_save_after_applied_captures_only_the_persons_change() {
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState;
    use mdbn_wire::intent::Source;
    let base = "---\nstatus: draft\n---\nbody";
    let target = "---\nstatus: done\n---\nbody";
    let saved = "---\nstatus: done\npriority: high\n---\nbody";
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, base);
    let app = app_document(&mut n, base, target).mutation;
    let (callback, _) = editor_apply(&mut n, editor);
    n.r.fence_result(editor, callback, FenceResult::Applied)
        .unwrap();
    n.disk.borrow_mut().keep_committed = true;
    editor_save(&mut n, saved);
    settle(&mut [&mut n]);
    assert_eq!(
        n.r.receipt(n.s, app).unwrap().published,
        Some(PublishState::Published)
    );
    assert!(n.r.list_holds(n.s).unwrap().is_empty());
    assert_eq!(n.file("a.md").as_deref(), Some(saved));
    assert_eq!(
        n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
        saved
    );
    let disk = n.disk.borrow();
    let external: Vec<_> = disk
        .committed
        .iter()
        .flat_map(|tx| &tx.pending_put)
        .filter(|p| p.mutation.source == Source::External)
        .collect();
    assert_eq!(external.len(), 1);
    let [mdbn_wire::attachment_runtime_v1::Op::Legacy(Op::Document(change))] =
        external[0].mutation.ops.as_slice()
    else {
        panic!("external document change")
    };
    assert_eq!(
        change.base.as_ref().unwrap().doc,
        Text::Inline(target.into())
    );
    assert_eq!(change.new.as_ref().unwrap().doc, Text::Inline(saved.into()));
}

#[test]
fn editor_fence_restarts_before_and_after_applied_wait_for_reclaim() {
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState::*;
    for applied in [false, true] {
        for reclaim in [false, true] {
            let svc = FakeLogService::new();
            let (mut n, editor) = fenced_note(&svc, "original");
            let m = app_document(&mut n, "original", "target").mutation;
            let (id, _) = editor_apply(&mut n, editor);
            if applied {
                n.r.fence_result(editor, id, FenceResult::Applied).unwrap();
            }
            settle(&mut [&mut n]);
            let mut n = restart(&svc, 1, n);
            n.r.planner = Box::new(crate::plan::CorePlanner);
            let start = n.clock.get();
            n.clock.set(start + 4_999);
            n.r.tick();
            assert_eq!(n.file("a.md").as_deref(), Some("original"));
            assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Publishing));
            if reclaim {
                let editor = open_editor(&mut n);
                let (callback, req) = editor_apply(&mut n, editor);
                assert_eq!(req.expected, h("target"));
                n.r.fence_result(editor, callback, FenceResult::Applied)
                    .unwrap();
                n.clock.set(start + 5_000);
                n.r.tick();
                assert_eq!(n.file("a.md").as_deref(), Some("original"));
                editor_save(&mut n, "target");
            } else {
                n.clock.set(start + 5_000);
                n.r.tick();
            }
            assert_eq!(n.file("a.md").as_deref(), Some("target"));
            assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Published));
            assert!(n.r.store().editor_writes().unwrap().is_empty());
        }
    }
}

#[test]
fn editor_fence_gone_session_accepts_no_callback_and_merges_disk_typing_after_grace() {
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState::*;
    let svc = FakeLogService::new();
    let base = "---\nstatus: draft\n---\nbody";
    let target = base.replace("draft", "done");
    let typed = format!("{base} typing");
    let (mut n, editor) = fenced_note(&svc, base);
    let m = app_document(&mut n, base, &target).mutation;
    let (callback, _) = editor_apply(&mut n, editor);
    n.r.close(editor);
    assert!(
        n.r.fence_result(editor, callback, FenceResult::NotOpen)
            .is_err()
    );
    editor_save(&mut n, &typed);
    assert_eq!(n.file("a.md").as_deref(), Some(typed.as_str()));
    let start = n.clock.get();
    n.clock.set(start + 4_999);
    n.r.tick();
    assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Publishing));
    n.clock.set(start + 5_000);
    n.r.tick();
    settle(&mut [&mut n]);
    assert_eq!(n.file("a.md"), Some(format!("{target} typing")));
    assert!(n.r.list_holds(n.s).unwrap().is_empty());
    assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Published));
}

#[test]
fn editor_fence_save_during_restart_grace_survives_reconciliation() {
    use mdbn_wire::client::PublishState;
    let svc = FakeLogService::new();
    let base = "---\nstatus: draft\n---\nbody";
    let target = base.replace("draft", "done");
    let saved = format!("{target} typing");
    let (mut n, editor) = fenced_note(&svc, base);
    let m = app_document(&mut n, base, &target).mutation;
    let (cb, _) = editor_apply(&mut n, editor);
    n.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();
    settle(&mut [&mut n]);
    n.disk.borrow_mut().user_write("a.md", Some(&saved));
    let mut n = restart(&svc, 1, n);
    n.r.planner = Box::new(crate::plan::CorePlanner);
    n.r.observe(None).unwrap();
    settle(&mut [&mut n]);
    assert_eq!(n.file("a.md").as_deref(), Some(saved.as_str()));
    assert_eq!(
        n.r.receipt(n.s, m).unwrap().published,
        Some(PublishState::Published)
    );
    assert!(n.r.list_holds(n.s).unwrap().is_empty());
}

#[test]
fn editor_fence_timeout_and_restart_preserve_the_rewritten_body() {
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState;
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "base");
    let m = app_document(&mut n, "base", "target").mutation;
    let (id, _) = editor_apply(&mut n, editor);
    n.r.fence_result(editor, id, FenceResult::Applied).unwrap();
    settle(&mut [&mut n]);
    editor_save(&mut n, "rewritten");
    n.clock.set(n.clock.get() + 300_000);
    n.r.tick();
    let mut n = restart(&svc, 1, n);
    assert_eq!(n.file("a.md").as_deref(), Some("rewritten"));
    assert_eq!(
        n.r.receipt(n.s, m).unwrap().published,
        Some(PublishState::NotPublished)
    );
}

#[test]
fn editor_fence_stale_properties_save_and_two_replicas_merge_the_same_entry() {
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState;
    let base = "---\npriority: low # first instruction\n---\nbody";
    let target = "---\npriority: low # second instruction\n---\nbody";
    let stale = "---\npriority: high # first instruction\n---\nbody";
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, base);
    let app = app_document(&mut n, base, target).mutation;
    let (callback, request) = editor_apply(&mut n, editor);
    assert_eq!(request.expected, h(target));
    n.r.fence_result(editor, callback, FenceResult::Applied)
        .unwrap();
    settle(&mut [&mut n]);
    // Core takes the changed YAML entry whole, including its inline comment.
    // This save started before the app changed the comment on that same entry.
    editor_save(&mut n, stale);
    assert_eq!(
        n.r.receipt(n.s, app).unwrap().published,
        Some(PublishState::Published)
    );
    settle(&mut [&mut n]);
    let confirmed = n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc;
    assert_eq!(confirmed, stale);
    assert_eq!(n.file("a.md").as_deref(), Some(stale));
    assert!(n.r.list_holds(n.s).unwrap().is_empty());
    assert_eq!(
        n.r.receipt(n.s, app).unwrap().published,
        Some(PublishState::Published)
    );

    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    b.r.planner = Box::new(crate::plan::CorePlanner);
    create(&mut a, 1, "a.md", base);
    settle(&mut [&mut a, &mut b]);
    app_document(&mut a, base, target);
    settle(&mut [&mut a]);
    // B still has the original file when its independent Properties save lands.
    assert_eq!(b.file("a.md").as_deref(), Some(base));
    editor_save(&mut b, stale);
    settle(&mut [&mut a, &mut b]);
    for peer in [&mut a, &mut b] {
        assert_eq!(
            peer.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
            confirmed
        );
        assert_eq!(peer.file("a.md").as_deref(), Some(stale));
        assert!(peer.r.list_holds(peer.s).unwrap().is_empty());
    }
}

#[test]
fn editor_fence_snapshot_swap_delivers_to_the_open_buffer() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    let editor = open_editor(&mut b);
    save(&mut a, "a.md", Some("from snapshot"));
    settle(&mut [&mut a]);
    let seq = a.r.head().seq;
    a.r.build_snapshot_now().unwrap();
    settle(&mut [&mut a]);
    svc.compact(&COL, seq);
    let _ = crate::log::LogClient::poll_pushes(&mut b.log);
    crate::log::LogPort::on_log_push(&mut b.r, crate::log::LogPush::Reconnected);
    settle(&mut [&mut b]);
    assert_eq!(b.r.stats.snapshots_installed, 1);
    let (cb, req) = editor_apply(&mut b, editor);
    assert_eq!(
        (req.base, req.expected),
        (h("original"), h("from snapshot"))
    );
    assert_eq!(b.file("a.md").as_deref(), Some("original"));
    b.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();
    editor_save(&mut b, "from snapshot");
    assert!(b.r.store().editor_writes().unwrap().is_empty());
}

#[test]
fn editor_fence_a_save_retires_its_callback_before_the_next_write() {
    use crate::api::FenceResult;
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "A");
    app_document(&mut n, "A", "B");
    let (first, _) = editor_apply(&mut n, editor);
    editor_save(&mut n, "B");
    app_document(&mut n, "B", "C");
    assert!(
        n.r.fence_result(editor, first, FenceResult::NotOpen)
            .is_err()
    );
    let (_, next) = editor_apply(&mut n, editor);
    assert_eq!((next.base, next.expected), (h("B"), h("C")));
    assert_eq!(n.file("a.md").as_deref(), Some("B"));
}

#[test]
fn editor_fence_one_expiry_during_grace_preserves_the_later_writes_reclaim_time() {
    use mdbn_wire::client::PublishState::*;
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "A");
    let start = n.clock.get();
    let first = app_document(&mut n, "A", "B").mutation;
    n.clock.set(start + 299_000);
    let second = app_document(&mut n, "B", "C").mutation;
    n.r.close(editor);
    n.clock.set(start + 300_000);
    n.r.tick();
    assert_eq!(
        n.r.receipt(n.s, first).unwrap().published,
        Some(NotPublished)
    );
    assert_eq!(
        n.r.receipt(n.s, second).unwrap().published,
        Some(Publishing)
    );
    assert_eq!(n.file("a.md").as_deref(), Some("A"));
    n.clock.set(start + 304_000);
    n.r.tick();
    assert_eq!(n.file("a.md").as_deref(), Some("C"));
    assert_eq!(n.r.receipt(n.s, second).unwrap().published, Some(Published));
}

#[test]
fn editor_fence_partial_save_during_grace_keeps_the_second_write_recoverable() {
    use mdbn_wire::client::PublishState::*;
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "A");
    let first = app_document(&mut n, "A", "B").mutation;
    let second = app_document(&mut n, "B", "C").mutation;
    n.r.close(editor);
    editor_save(&mut n, "B");
    assert_eq!(n.r.receipt(n.s, first).unwrap().published, Some(Published));
    assert_eq!(
        n.r.receipt(n.s, second).unwrap().published,
        Some(Publishing)
    );
    n.clock.set(n.clock.get() + 5_000);
    n.r.tick();
    assert_eq!(n.file("a.md").as_deref(), Some("C"));
    assert_eq!(n.r.receipt(n.s, second).unwrap().published, Some(Published));
}

#[test]
fn editor_fence_remote_write_preserves_a_local_pending_property() {
    use crate::api::FenceResult;
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    for n in [&mut a, &mut b] {
        n.r.planner = Box::new(crate::plan::CorePlanner);
    }
    let base = "---\nstatus: draft\n---\nold";
    let property = base.replace("draft", "done");
    let remote = base.replace("old", "new");
    let both = property.replace("old", "new");
    create(&mut a, 1, "a.md", base);
    settle(&mut [&mut a, &mut b]);
    let editor = open_editor(&mut b);
    app_document(&mut b, base, &property);
    let (cb, _) = editor_apply(&mut b, editor);
    b.r.fence_result(editor, cb, FenceResult::Applied).unwrap();
    app_document(&mut a, base, &remote);
    settle(&mut [&mut a]);
    settle(&mut [&mut b]);
    editor_save(&mut b, &property);
    let (_, request) = editor_apply(&mut b, editor);
    assert_eq!(request.base, h(&property));
    assert_eq!(request.expected, h(&both), "deliver the rebased local view");
}

#[test]
fn editor_fence_creation_at_a_claimed_absent_path_uses_ordinary_conditional_creation() {
    let svc = FakeLogService::new();
    let mut n = node(&svc, 1);
    let editor = editor_session(&mut n);
    n.r.fence_report(
        editor,
        vec![crate::api::FenceEditor {
            path: "a.md".into(),
            dirty: true,
            buffer: h(""),
        }],
    )
    .unwrap();
    let m = create(&mut n, 1, "a.md", "created").mutation;
    assert_eq!(n.file("a.md").as_deref(), Some("created"));
    assert_eq!(
        n.r.receipt(n.s, m).unwrap().published,
        Some(mdbn_wire::client::PublishState::Published)
    );
    assert!(
        !n.r.take_pushes()
            .iter()
            .any(|(_, p)| matches!(p, crate::api::Push::FenceApply { .. }))
    );
}

#[test]
fn editor_fence_saving_the_first_target_does_not_reverse_a_later_entry_edit() {
    use mdbn_wire::client::PublishState::*;
    let svc = FakeLogService::new();
    let a = "---\nstatus: draft # original\n---\nbody";
    let b = a.replace("draft", "done");
    let c = a.replace("original", "new comment");
    let (mut n, editor) = fenced_note(&svc, a);
    let first = app_document(&mut n, a, &b).mutation;
    let (cb, _) = editor_apply(&mut n, editor);
    n.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();
    let second = app_document(&mut n, &b, &c).mutation;
    editor_save(&mut n, &b);
    let (cb, _) = editor_apply(&mut n, editor);
    n.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();

    assert_eq!(n.r.receipt(n.s, first).unwrap().published, Some(Published));
    assert_eq!(
        n.r.receipt(n.s, second).unwrap().published,
        Some(Publishing)
    );
    editor_save(&mut n, &c);
    assert_eq!(n.r.receipt(n.s, second).unwrap().published, Some(Published));
}

#[test]
fn editor_fence_a_properties_edit_can_supersede_the_remaining_write_after_a_prefix() {
    use mdbn_wire::client::PublishState::*;
    let svc = FakeLogService::new();
    let a = "---\nstatus: draft # old\n---\nbody";
    let b = a.replace("body", "new body");
    let c = b.replace("# old", "# new");
    let saved = b.replace("draft", "done");
    let (mut n, editor) = fenced_note(&svc, a);
    let first = app_document(&mut n, a, &b).mutation;
    let (cb, _) = editor_apply(&mut n, editor);
    n.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();
    let second = app_document(&mut n, &b, &c).mutation;
    editor_save(&mut n, &saved);
    settle(&mut [&mut n]);
    for m in [first, second] {
        assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Published));
    }
    assert_eq!(n.file("a.md"), Some(saved));
    assert!(n.r.list_holds(n.s).unwrap().is_empty());
}

fn delete_open_note(n: &mut Node) -> mdbn_wire::client::Receipt {
    n.r.submit(n.s, delete_note_params()).unwrap().remove(0)
}

fn delete_note_params() -> SubmitParams {
    SubmitParams {
        ops: vec![Op::Delete(mdbn_wire::intent::Delete {
            id: B16([1; 16]),
            base_revision: None,
            if_revision: None,
        })],
        mutation_id: None,
        conflict_mode: None,
        timezone: None,
        allow_partial: None,
        mutation_ids: None,
        dry_run: None,
        include: None,
        wait: None,
        validation: None,
        source: None,
        room: None,
    }
}

#[test]
fn editor_fence_verified_delete_publishes_in_order_and_ends_the_path_claim() {
    use crate::api::{FenceResult, Push};
    use mdbn_wire::client::PublishState::*;
    for retry in [false, true] {
        let svc = FakeLogService::new();
        let (mut n, editor) = fenced_note(&svc, "old");
        let first = app_document(&mut n, "old", "unsaved").mutation;
        let (cb, _) = editor_apply(&mut n, editor);
        let cb = if retry {
            n.r.fence_result(editor, cb, FenceResult::BufferChanged("old".into()))
                .unwrap();
            editor_apply(&mut n, editor).0
        } else {
            cb
        };
        let second = delete_open_note(&mut n).mutation;
        assert_eq!(n.file("a.md"), None);
        let mut publications: Vec<_> =
            n.r.take_pushes()
                .into_iter()
                .filter(|(s, _)| *s == n.s)
                .filter_map(|(_, push)| match push {
                    Push::Receipt(r) if r.published == Some(Published) => Some(r.mutation),
                    _ => None,
                })
                .collect();
        publications.dedup();
        assert_eq!(publications, vec![first, second]);
        settle(&mut [&mut n]);
        for m in [first, second] {
            assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Published));
        }
        assert!(n.r.store().record(&B16([1; 16])).unwrap().is_none());
        assert!(n.r.list_holds(n.s).unwrap().is_empty());
        for result in [
            FenceResult::Applied,
            FenceResult::NotOpen,
            FenceResult::BufferChanged("old".into()),
        ] {
            assert!(n.r.fence_result(editor, cb, result).is_err());
        }
        assert_eq!(n.file("a.md"), None);
        create(&mut n, 2, "a.md", "replacement");
        assert_eq!(n.file("a.md").as_deref(), Some("replacement"));
        assert!(
            !n.r.take_pushes()
                .iter()
                .any(|(_, p)| matches!(p, Push::FenceApply { .. }))
        );
    }
}

#[test]
fn editor_fence_delete_racing_the_save_holds_the_file_as_ordinary_ingest_does() {
    use mdbn_wire::client::{HoldReason, PublishState::*};
    // Control: a real file edit racing an ordinary conditional deletion.
    for fenced in [false, true] {
        let svc = FakeLogService::new();
        let mut n = node(&svc, 1);
        n.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut n, 1, "a.md", "old");
        settle(&mut [&mut n]);
        let first = if fenced {
            let editor = open_editor(&mut n);
            let m = app_document(&mut n, "old", "saved").mutation;
            let (cb, _) = editor_apply(&mut n, editor);
            n.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
                .unwrap();
            Some(m)
        } else {
            None
        };
        // The editor's save beats the conditional removal, before its watcher notification.
        n.disk.borrow_mut().user_write("a.md", Some("saved"));
        let second = delete_open_note(&mut n).mutation;
        n.r.observe(None).unwrap();
        settle(&mut [&mut n]);
        assert_eq!(
            n.r.receipt(n.s, second).unwrap().published,
            Some(NotPublished)
        );
        if let Some(m) = first {
            assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Published));
        }
        assert_eq!(n.file("a.md").as_deref(), Some("saved"));
        let holds = n.r.list_holds(n.s).unwrap();
        assert_eq!(holds.len(), 1);
        assert_eq!(holds[0].reason, HoldReason::UnknownProvenance);
        assert_eq!(
            holds[0].mine,
            mdbn_wire::snapshot::TextOrBlob::Text("saved".into())
        );
    }
}

#[test]
fn editor_fence_a_save_after_verified_removal_is_an_ordinary_new_record() {
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "old");
    app_document(&mut n, "old", "pending");
    let (cb, _) = editor_apply(&mut n, editor);
    delete_open_note(&mut n);
    assert_eq!(n.file("a.md"), None);
    editor_save(&mut n, "late save");
    settle(&mut [&mut n]);
    let fresh = n.r.store().record_at("a.md").unwrap().unwrap();
    assert_ne!(fresh, B16([1; 16]));
    assert_eq!(
        n.r.store().record(&fresh).unwrap().unwrap().doc,
        "late save"
    );
    assert!(n.r.list_holds(n.s).unwrap().is_empty());
    assert!(
        n.r.fence_result(editor, cb, crate::api::FenceResult::NotOpen)
            .is_err()
    );
}

#[test]
fn editor_fence_restart_verifies_a_delete_without_offering_the_old_text() {
    use mdbn_wire::client::PublishState::*;
    for (already_removed, late_save) in [(false, None), (true, None), (true, Some("old"))] {
        let svc = FakeLogService::new();
        let (mut n, editor) = fenced_note(&svc, "old");
        let first = app_document(&mut n, "old", "unsaved").mutation;
        let _ = editor_apply(&mut n, editor);
        n.disk.borrow_mut().defer = true;
        let second = delete_open_note(&mut n).mutation;
        assert_eq!(n.r.receipt(n.s, first).unwrap().published, Some(Publishing));
        assert_eq!(
            n.r.receipt(n.s, second).unwrap().published,
            Some(Publishing)
        );
        {
            let mut d = n.disk.borrow_mut();
            if already_removed {
                d.complete();
                d.results.clear();
                if let Some(text) = late_save {
                    d.user_write("a.md", Some(text));
                }
            } else {
                d.deferred.clear();
            }
            d.defer = false;
        }
        let mut n = restart(&svc, 1, n);
        settle(&mut [&mut n]);
        assert_eq!(n.file("a.md").as_deref(), late_save);
        assert!(n.r.store().editor_writes().unwrap().is_empty());
        for m in [first, second] {
            assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Published));
        }
        if late_save.is_some() {
            let replacement = n.r.store().record_at("a.md").unwrap().unwrap();
            assert_ne!(replacement, B16([1; 16]));
            assert!(n.r.list_holds(n.s).unwrap().is_empty());
        }
        n.clock.set(n.clock.get() + 5_000);
        n.r.tick();
        assert_eq!(n.file("a.md").as_deref(), late_save);
    }
}

#[test]
fn editor_fence_an_observed_removal_ends_the_claim() {
    let svc = FakeLogService::new();
    let (mut n, _) = fenced_note(&svc, "old");
    n.disk.borrow_mut().user_write("a.md", None);
    n.r.observe(None).unwrap();
    settle(&mut [&mut n]);
    assert!(n.r.store().record(&B16([1; 16])).unwrap().is_none());
    create(&mut n, 2, "a.md", "replacement");
    assert_eq!(n.file("a.md").as_deref(), Some("replacement"));
    assert!(
        !n.r.take_pushes()
            .iter()
            .any(|(_, p)| matches!(p, crate::api::Push::FenceApply { .. }))
    );
}

#[test]
fn a_queued_file_store_grants_rooms_without_the_room_file_rule() {
    let mut n = node(&FakeLogService::new(), 1);
    n.disk.borrow_mut().defer = true;
    let mut request = editor_hello();
    request.features = Some(vec![
        "fence".into(),
        "room-v1".into(),
        "room-file-v1".into(),
    ]);
    let (_, hello) = n.r.hello(SessionAuth::Host, request).unwrap();
    assert!(hello.features.iter().any(|f| f == "room-v1"));
    assert!(
        !hello
            .features
            .iter()
            .any(|f| f == "fence" || f == "room-file-v1")
    );
}

#[test]
fn a_queued_file_store_refuses_editor_fence_negotiation_and_methods() {
    let mut n = node(&FakeLogService::new(), 1);
    n.disk.borrow_mut().defer = true;
    let (s, hello) = n.r.hello(SessionAuth::Host, editor_hello()).unwrap();
    assert!(!hello.features.iter().any(|f| f == "fence"));
    assert!(n.r.fence_report(s, vec![]).is_err());
    assert!(
        n.r.fence_result(
            s,
            crate::api::CallbackId(0),
            crate::api::FenceResult::NotOpen
        )
        .is_err()
    );
}

#[test]
fn editor_fence_a_read_before_the_timer_publishes_each_unexpired_target() {
    use mdbn_wire::client::PublishState::*;
    let svc = FakeLogService::new();
    let (mut n, _) = fenced_note(&svc, "A");
    let start = n.clock.get();
    let first = app_document(&mut n, "A", "B").mutation;
    n.clock.set(start + 1_000);
    let second = app_document(&mut n, "B", "C").mutation;
    n.clock.set(start + 300_000);
    editor_save(&mut n, "C");
    n.r.tick();
    n.clock.set(start + 301_001);
    n.r.tick();
    assert_eq!(
        n.r.receipt(n.s, first).unwrap().published,
        Some(NotPublished)
    );
    assert_eq!(n.r.receipt(n.s, second).unwrap().published, Some(Published));
}

#[test]
fn editor_fence_an_observed_unlink_uses_the_verified_file_base() {
    let svc = FakeLogService::new();
    let (mut n, _) = fenced_note(&svc, "A");
    app_document(&mut n, "A", "B");
    settle(&mut [&mut n]);
    n.disk.borrow_mut().user_write("a.md", None);
    n.r.observe(None).unwrap();
    settle(&mut [&mut n]);
    assert!(
        n.r.store().record(&B16([1; 16])).unwrap().is_none()
            || !n.r.list_holds(n.s).unwrap().is_empty(),
        "observed delete left a live record and no hold"
    );
}

#[test]
fn editor_fence_a_remote_move_uses_the_known_source_and_ends_its_claim() {
    let svc = FakeLogService::new();
    let (mut a, editor) = fenced_note(&svc, "A");
    let mut b = node(&svc, 2);
    b.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a, &mut b]);
    a.r.fence_report(
        editor,
        vec![crate::api::FenceEditor {
            path: "a.md".into(),
            dirty: true,
            buffer: h("A typing"),
        }],
    )
    .unwrap();
    move_file(&mut b, "a.md", "b.md", "A");
    settle(&mut [&mut b, &mut a]);
    assert_eq!(a.file("a.md"), None);
    assert_eq!(a.file("b.md").as_deref(), Some("A"));
    create(&mut a, 3, "a.md", "replacement");
    assert_eq!(a.file("a.md").as_deref(), Some("replacement"));
}

#[test]
fn editor_fence_a_suspect_save_enters_the_ordinary_suspect_hold() {
    let svc = FakeLogService::new();
    let base = "---\nstatus: draft\n---\nbody";
    let target = base.replace("draft", "done");
    let (mut n, _) = fenced_note(&svc, base);
    app_document(&mut n, base, &target);
    {
        let mut disk = n.disk.borrow_mut();
        disk.user_write("a.md", Some(&format!("{target} uncertain")));
        disk.queued.last_mut().unwrap().provenance = Provenance::Suspect;
    }
    n.r.observe(None).unwrap();
    settle(&mut [&mut n]);
    assert!(
        n.r.list_holds(n.s)
            .unwrap()
            .iter()
            .any(|h| h.reason == mdbn_wire::client::HoldReason::SuspectWrite),
        "suspect text confirmed as {:?}",
        n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc
    );
}

#[test]
fn editor_fence_receipt_expiry_preserves_the_later_reclaim_deadline() {
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "original");
    app_document(&mut n, "original", "target");
    settle(&mut [&mut n]);
    let start = n.clock.get();
    n.clock.set(start + 299_000);
    n.r.close(editor);
    n.clock.set(start + 300_000);
    n.r.tick();
    n.clock.set(start + 304_000);
    n.r.tick();
    settle(&mut [&mut n]);
    assert_eq!(n.file("a.md").as_deref(), Some("target"));
}

#[test]
fn editor_fence_restart_before_conditional_publication_preserves_the_obligation() {
    use mdbn_wire::client::PublishState::*;
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "A");
    let m = app_document(&mut n, "A", "B").mutation;
    let (cb, _) = editor_apply(&mut n, editor);
    settle(&mut [&mut n]);
    n.disk.borrow_mut().defer = true;
    n.r.fence_result(editor, cb, crate::api::FenceResult::NotOpen)
        .unwrap();
    assert_eq!(n.file("a.md").as_deref(), Some("A"));
    assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(Publishing));
    {
        let mut d = n.disk.borrow_mut();
        d.deferred.clear();
        d.defer = false;
        d.user_write("a.md", Some("outside"));
    }
    let mut n = restart(&svc, 1, n);
    settle(&mut [&mut n]);
    assert_eq!(n.file("a.md").as_deref(), Some("outside"));
    assert_ne!(
        n.r.receipt(n.s, m).unwrap().published,
        Some(Published),
        "published an unseen write; holds {:?}",
        n.r.list_holds(n.s).unwrap()
    );
}

#[test]
fn editor_fence_restoring_older_text_after_a_newer_save_is_an_external_edit() {
    let svc = FakeLogService::new();
    let (mut a, editor) = fenced_note(&svc, "A");
    let mut b = node(&svc, 2);
    b.r.planner = Box::new(crate::plan::CorePlanner);
    app_document(&mut a, "A", "B");
    let (cb, _) = editor_apply(&mut a, editor);
    a.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();
    app_document(&mut a, "B", "C");
    editor_save(&mut a, "B");
    let (cb, _) = editor_apply(&mut a, editor);
    a.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();
    editor_save(&mut a, "C");
    editor_save(&mut a, "B");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.file("a.md").as_deref(), Some("B"));
    assert!(a.r.list_holds(a.s).unwrap().is_empty());
}

#[test]
fn editor_fence_snapshot_replacement_at_the_same_path_uses_the_old_file() {
    let svc = FakeLogService::new();
    let mut a = node(&svc, 1);
    let mut b = node(&svc, 2);
    for n in [&mut a, &mut b] {
        n.r.planner = Box::new(crate::plan::CorePlanner);
    }
    create(&mut a, 1, "a.md", "original");
    settle(&mut [&mut a, &mut b]);
    let editor = open_editor(&mut b);
    b.r.fence_report(
        editor,
        vec![crate::api::FenceEditor {
            path: "a.md".into(),
            dirty: false,
            buffer: h("original"),
        }],
    )
    .unwrap();
    delete_open_note(&mut a);
    settle(&mut [&mut a]);
    create(&mut a, 2, "a.md", "replacement");
    settle(&mut [&mut a]);
    let seq = a.r.head().seq;
    a.r.build_snapshot_now().unwrap();
    settle(&mut [&mut a]);
    svc.compact(&COL, seq);
    let _ = crate::log::LogClient::poll_pushes(&mut b.log);
    crate::log::LogPort::on_log_push(&mut b.r, crate::log::LogPush::Reconnected);
    settle(&mut [&mut b]);
    assert_eq!(b.r.stats.snapshots_installed, 1);
    assert_eq!(b.file("a.md").as_deref(), Some("original"));
    let (cb, req) = editor_apply(&mut b, editor);
    assert_eq!(req.base, h("original"));
    b.r.fence_result(
        editor,
        cb,
        crate::api::FenceResult::BufferChanged("original".into()),
    )
    .unwrap();
    settle(&mut [&mut b]);
    assert!(
        b.r.list_holds(b.s).unwrap().is_empty(),
        "unchanged original produced holds {:?}",
        b.r.list_holds(b.s).unwrap()
    );
    let (_, retry) = editor_apply(&mut b, editor);
    let text = retry.edits[0].2.clone();
    editor_save(&mut b, &text);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        a.file("a.md").as_deref(),
        Some("replacement"),
        "clean editor replay injected the discarded record into the replacement: {text:?}"
    );
}

#[test]
fn editor_fence_single_write_cas_rejection_delivers_the_rollback_to_the_holder() {
    use mdbn_wire::intent::{DocVersion, Document};
    let svc = FakeLogService::new();
    let (mut a, editor) = fenced_note(&svc, "A");
    let mut b = node(&svc, 2);
    b.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a, &mut b]);
    app_document(&mut b, "A", "peer");
    settle(&mut [&mut b]);
    let v = |t: &str| {
        Some(DocVersion {
            path: "a.md".into(),
            doc: Text::Inline(t.into()),
        })
    };
    let params = SubmitParams {
        ops: vec![Op::Document(Document {
            id: B16([1; 16]),
            base: v("A"),
            new: v("B"),
            if_revision: Some(h("A")),
        })],
        mutation_id: None,
        conflict_mode: None,
        timezone: None,
        allow_partial: None,
        mutation_ids: None,
        dry_run: None,
        include: None,
        wait: None,
        validation: None,
        source: None,
        room: None,
    };
    let m = a.r.submit(a.s, params).unwrap().remove(0).mutation;
    let (cb, _) = editor_apply(&mut a, editor);
    a.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();
    editor_save(&mut a, "B");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        a.r.receipt(a.s, m).unwrap().state,
        mdbn_wire::client::ReceiptState::Rejected
    );
    assert_eq!(a.file("a.md").as_deref(), Some("B"));
    let (_, req) = editor_apply(&mut a, editor);
    assert_eq!((req.base, req.expected), (h("B"), h("peer")));
}

#[test]
fn editor_fence_rejecting_a_batch_routes_rollback_to_the_claimed_buffer() {
    use mdbn_wire::intent::{DocVersion, Document};
    let svc = FakeLogService::new();
    let (mut a, editor) = fenced_note(&svc, "A");
    let mut b = node(&svc, 2);
    b.r.planner = Box::new(crate::plan::CorePlanner);
    create(&mut a, 2, "g.md", "G");
    settle(&mut [&mut a, &mut b]);
    let doc = |id, path: &str, old: &str, new: &str, cas| {
        let version = |s: &str| DocVersion {
            path: path.into(),
            doc: Text::Inline(s.into()),
        };
        Op::Document(Document {
            id: B16([id; 16]),
            base: Some(version(old)),
            new: Some(version(new)),
            if_revision: cas,
        })
    };
    let params = |ops| SubmitParams {
        ops,
        mutation_id: None,
        conflict_mode: None,
        timezone: None,
        allow_partial: None,
        mutation_ids: None,
        dry_run: None,
        include: None,
        wait: None,
        validation: None,
        source: None,
        room: None,
    };
    b.r.submit(b.s, params(vec![doc(2, "g.md", "G", "peer", None)]))
        .unwrap();
    settle(&mut [&mut b]);
    let m =
        a.r.submit(
            a.s,
            params(vec![
                doc(1, "a.md", "A", "B", None),
                doc(2, "g.md", "G", "ours", Some(h("G"))),
            ]),
        )
        .unwrap()
        .remove(0)
        .mutation;
    let (cb, _) = editor_apply(&mut a, editor);
    a.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();
    editor_save(&mut a, "B");
    a.r.fence_report(
        editor,
        vec![crate::api::FenceEditor {
            path: "a.md".into(),
            dirty: true,
            buffer: h("B typing"),
        }],
    )
    .unwrap();
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        a.r.receipt(a.s, m).unwrap().state,
        mdbn_wire::client::ReceiptState::Rejected
    );
    assert_eq!(
        a.file("a.md").as_deref(),
        Some("B"),
        "rollback of another record's CAS wrote directly to a dirty claim"
    );
}

#[test]
fn editor_fence_typing_after_expiry_keeps_the_confirmed_field_or_a_hold() {
    let svc = FakeLogService::new();
    let base = "---\nstatus: draft\n---\nbody";
    let confirmed = base.replace("draft", "done");
    let (mut n, editor) = fenced_note(&svc, base);
    app_document(&mut n, base, &confirmed);
    let _ = editor_apply(&mut n, editor);
    settle(&mut [&mut n]);
    n.clock.set(n.clock.get() + 300_000);
    n.r.tick();
    let next = confirmed.replace("body", "body!");
    app_document(&mut n, &confirmed, &next);
    editor_save(&mut n, &format!("{base} typing"));
    settle(&mut [&mut n]);
    let doc = n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc;
    assert!(
        doc.contains("status: done") || !n.r.list_holds(n.s).unwrap().is_empty(),
        "{doc}"
    );
}

#[test]
fn editor_fence_a_failed_ordinary_sibling_survives_restart_and_editor_save() {
    use mdbn_wire::client::PublishState::*;
    use mdbn_wire::intent::{DocVersion, Document};
    let svc = FakeLogService::new();
    let (mut n, _) = fenced_note(&svc, "A");
    create(&mut n, 2, "g.md", "G");
    settle(&mut [&mut n]);
    n.disk.borrow_mut().user_write("g.md", Some("outside"));
    let op = |id, path: &str, before: &str, after: &str| {
        let v = |s: &str| {
            Some(DocVersion {
                path: path.into(),
                doc: Text::Inline(s.into()),
            })
        };
        Op::Document(Document {
            id: B16([id; 16]),
            base: v(before),
            new: v(after),
            if_revision: None,
        })
    };
    let p = SubmitParams {
        ops: vec![op(1, "a.md", "A", "B"), op(2, "g.md", "G", "ours")],
        mutation_id: None,
        conflict_mode: None,
        timezone: None,
        allow_partial: None,
        mutation_ids: None,
        dry_run: None,
        include: None,
        wait: None,
        validation: None,
        source: None,
        room: None,
    };
    let m = n.r.submit(n.s, p).unwrap().remove(0).mutation;
    assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(NotPublished));
    let mut n = restart(&svc, 1, n);
    editor_save(&mut n, "B");
    settle(&mut [&mut n]);
    assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(NotPublished));
}

#[test]
fn becoming_a_viewer_before_append_keeps_the_pending_mutation_and_file_with_or_without_a_holder() {
    for held in [false, true] {
        let svc = FakeLogService::new();
        let mut n = node(&svc, 1);
        n.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut n, 1, "a.md", "A");
        settle(&mut [&mut n]);
        let editor = held.then(|| open_editor(&mut n));
        let m = app_document(&mut n, "A", "B").mutation;
        if let Some(editor) = editor {
            let (cb, _) = editor_apply(&mut n, editor);
            n.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
                .unwrap();
            editor_save(&mut n, "B");
        }
        set_member_role(&svc, &mut [&mut n], mdbn_wire::policy::Role::Viewer);
        assert_eq!(
            n.r.receipt(n.s, m).unwrap().state,
            mdbn_wire::client::ReceiptState::Pending
        );
        assert_eq!(n.file("a.md").as_deref(), Some("B"));
    }
}

#[test]
fn editor_fence_checks_the_merged_retry_against_the_record_size_limit() {
    use mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES;
    let base = "---\nstatus: a\n---\nbody";
    let target = base.replace("status: a", "status: accepted");
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, base);
    app_document(&mut n, base, &target);
    let (id, _) = editor_apply(&mut n, editor);
    let buffer = format!("{base}{}", "x".repeat(SYNCED_RECORD_MAX_BYTES - base.len()));
    let error =
        n.r.fence_result(editor, id, crate::api::FenceResult::BufferChanged(buffer))
            .unwrap_err();
    assert_eq!(error.problem().reason.as_deref(), Some("record_too_large"));
    assert!(
        n.r.take_pushes()
            .iter()
            .all(|(_, p)| !matches!(p, crate::api::Push::FenceApply { .. }))
    );
    assert_eq!(n.file("a.md").as_deref(), Some(base));
}

#[test]
fn not_open_for_an_earlier_target_requires_a_new_answer_for_the_successor() {
    use crate::api::FenceResult;
    let svc = FakeLogService::new();
    let (mut n, editor) = fenced_note(&svc, "A");
    app_document(&mut n, "A", "B");
    let (first, _) = editor_apply(&mut n, editor);
    app_document(&mut n, "B", "C");
    n.r.fence_result(editor, first, FenceResult::NotOpen)
        .unwrap();
    assert_eq!(n.file("a.md").as_deref(), Some("A"));
    let (second, req) = editor_apply(&mut n, editor);
    assert_eq!((req.base, req.expected), (h("A"), h("C")));
    n.r.fence_result(editor, second, FenceResult::NotOpen)
        .unwrap();
    assert_eq!(n.file("a.md").as_deref(), Some("C"));
}

#[test]
fn a_read_only_volume_records_the_failure_when_it_cannot_publish_a_held_path() {
    let svc = FakeLogService::new();
    let mut writer = node(&svc, 1);
    let mut reader = node(&svc, 2);
    writer.r.planner = Box::new(crate::plan::CorePlanner);
    create(&mut writer, 1, "a.md", "A");
    settle(&mut [&mut writer, &mut reader]);
    reader.disk.borrow_mut().read_only = true;
    let mut reader = restart(&svc, 2, reader);
    open_editor(&mut reader);
    let m = app_document(&mut writer, "A", "B").mutation;
    settle(&mut [&mut writer, &mut reader]);
    assert_eq!(reader.file("a.md").as_deref(), Some("A"));
    assert_eq!(
        reader.r.store().editor_outcomes().unwrap(),
        vec![(m, crate::store::EditorOutcome::NotPublished)]
    );
    assert!(
        reader.r.store().editor_writes().unwrap()[0]
            .steps
            .is_empty()
    );
}

mod fence_observations {
    use super::*;
    use crate::api::FenceResult;
    use mdbn_wire::client::PublishState;

    #[test]
    fn a_live_read_at_the_original_text_can_show_a_later_write() {
        let (mut n, editor) = fenced_note(&FakeLogService::new(), "A");
        let first = app_document(&mut n, "A", "B").mutation;
        let (cb, _) = editor_apply(&mut n, editor);
        n.r.fence_result(editor, cb, FenceResult::Applied).unwrap();
        // The editor saves B before the watcher checks the path.
        n.disk.borrow_mut().files.insert("a.md".into(), "B".into());
        let second = app_document(&mut n, "B", "A").mutation;
        assert!(
            n.r.take_pushes()
                .iter()
                .all(|(_, p)| !matches!(p, crate::api::Push::FenceApply { .. }))
        );
        for m in [first, second] {
            assert_eq!(
                n.r.receipt(n.s, m).unwrap().published,
                Some(PublishState::Publishing)
            );
        }
        editor_save(&mut n, "A");
        for m in [first, second] {
            assert_eq!(
                n.r.receipt(n.s, m).unwrap().published,
                Some(PublishState::Published)
            );
        }
        // Both receipts are proven. The editor still has unshown text and
        // its acknowledgement must wait for an actual save.
        let rows = n.r.store().editor_writes().unwrap();
        assert!(rows[0].steps.is_empty());
        assert_eq!(rows[0].acknowledged.as_ref().unwrap().logical, "B");
    }

    #[test]
    fn retained_file_typing_cannot_publish_a_write_to_the_live_file() {
        let svc = FakeLogService::new();
        let old = "---\nstate: old\n---\nbody";
        let new = old.replace("old", "new");
        let mut n = node(&svc, 1);
        n.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut n, 1, "a.md", old);
        settle(&mut [&mut n]);
        app_document(&mut n, old, &new);
        settle(&mut [&mut n]);
        open_editor(&mut n);
        let m = app_document(&mut n, &new, old).mutation;
        // FileStore's retained evidence has no known_after and ack leaves the live index alone.
        n.r.ingest(vec![Observation {
            from_replaced_file: true,
            token: ObservationId(999),
            path: "a.md".into(),
            base: Some(h(old)),
            now: Some(Observed::Text(format!("{old} typing"))),
            moved_from: None,
            provenance: Provenance::Normal,
        }]);
        assert_eq!(n.file("a.md").as_deref(), Some(new.as_str()));
        assert_ne!(
            n.r.receipt(n.s, m).unwrap().published,
            Some(PublishState::Published),
            "a retained file proved the live path"
        );
        assert_eq!(
            n.r.store().editor_writes().unwrap()[0].disk.as_deref(),
            Some(new.as_str())
        );
        settle(&mut [&mut n]);
        let record = n.r.store().record(&B16([1; 16])).unwrap().unwrap();
        assert_eq!(record.doc, format!("{old} typing"));
        assert_eq!(n.file("a.md").as_deref(), Some(new.as_str()));
    }

    #[test]
    fn retained_evidence_on_a_claim_without_a_row_uses_the_live_file_as_base() {
        let (mut n, editor) = fenced_note(&FakeLogService::new(), "base");
        assert!(n.r.store().editor_writes().unwrap().is_empty());
        n.r.ingest(vec![Observation {
            token: ObservationId(999),
            path: "a.md".into(),
            base: Some(h("base")),
            now: Some(Observed::Text("base typing".into())),
            moved_from: None,
            provenance: Provenance::Normal,
            from_replaced_file: true,
        }]);
        let (_, req) = editor_apply(&mut n, editor);
        assert_eq!((req.base, req.expected), (h("base"), h("base typing")));
        assert_eq!(n.file("a.md").as_deref(), Some("base"));
        assert_eq!(
            n.r.store().editor_writes().unwrap()[0].disk.as_deref(),
            Some("base")
        );
    }
}

mod fence_lifecycle {
    use super::*;
    use crate::api::{FenceEditor, FenceResult, Push};
    use mdbn_wire::client::PublishState;
    use mdbn_wire::snapshot::TextOrBlob;

    fn install_snapshot(a: &mut Node, b: &mut Node, svc: &FakeLogService) {
        settle(&mut [a]);
        let seq = a.r.head().seq;
        a.r.build_snapshot_now().unwrap();
        settle(&mut [a]);
        svc.compact(&COL, seq);
        let _ = crate::log::LogClient::poll_pushes(&mut b.log);
        crate::log::LogPort::on_log_push(&mut b.r, crate::log::LogPush::Reconnected);
        settle(&mut [b]);
        assert_eq!(b.r.stats.snapshots_installed, 1);
    }

    #[test]
    fn verified_absence_ends_an_unverified_claim_and_the_ordinary_create_proves_its_receipt() {
        let svc = FakeLogService::new();
        let mut n = node(&svc, 1);
        n.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut n, 1, "a.md", "A");
        settle(&mut [&mut n]);
        n.disk.borrow_mut().drop_publishes = 1;
        app_document(&mut n, "A", "B");
        settle(&mut [&mut n]);
        open_editor(&mut n);
        n.disk.borrow_mut().editor_read_settling = true;
        n.disk.borrow_mut().files.remove("a.md");
        let m = app_document(&mut n, "B", "C").mutation;
        assert_eq!(n.r.store().editor_writes().unwrap()[0].disk, None);
        n.disk.borrow_mut().editor_read_settling = false;
        n.disk.borrow_mut().user_write("a.md", None);
        n.r.observe(None).unwrap();
        settle(&mut [&mut n]);
        assert_eq!(n.file("a.md").as_deref(), Some("C"));
        assert!(n.r.store().editor_writes().unwrap().is_empty());
        assert_eq!(
            n.r.receipt(n.s, m).unwrap().published,
            Some(PublishState::Published)
        );
        open_editor(&mut n);
    }

    #[test]
    fn undecodable_live_bytes_keep_the_claim_and_only_the_deadline_fails_the_receipt() {
        for reopen in [false, true] {
            let svc = FakeLogService::new();
            let (mut n, editor) = fenced_note(&svc, "A");
            let m = app_document(&mut n, "A", "B").mutation;
            let (cb, _) = editor_apply(&mut n, editor);
            let attempts = n.disk.borrow().publish_attempts;
            n.disk.borrow_mut().editor_file_binary = true;
            // FileStore's stable read of 0xff. Ordinary ingest keeps the evidence.
            n.r.ingest(vec![Observation {
                path: "a.md".into(),
                token: ObservationId(999),
                base: Some(h("A")),
                from_replaced_file: false,
                now: Some(Observed::Attachment {
                    digest: mdbn_wire::hash::sha256(&[0xff]),
                    size: 1,
                    class: AttachmentClass::Ordinary,
                }),
                moved_from: None,
                provenance: Provenance::Normal,
            }]);
            assert!(n.r.fence_result(editor, cb, FenceResult::NotOpen).is_err());
            settle(&mut [&mut n]);
            if reopen {
                n = restart(&svc, 1, n);
                open_editor(&mut n);
                settle(&mut [&mut n]);
            }
            assert_eq!(n.disk.borrow().publish_attempts, attempts);
            assert_eq!(n.r.store().editor_writes().unwrap()[0].disk, None);
            assert_eq!(
                n.r.receipt(n.s, m).unwrap().published,
                Some(PublishState::Publishing)
            );
            assert!(
                !n.r.take_pushes()
                    .into_iter()
                    .any(|(_, p)| matches!(p, Push::FenceApply { .. }))
            );
            if reopen {
                n.clock.set(n.clock.get() + 300_000);
                n.r.tick();
                assert_eq!(
                    n.r.receipt(n.s, m).unwrap().published,
                    Some(PublishState::NotPublished)
                );
                assert_eq!(n.r.store().editor_writes().unwrap()[0].disk, None);
            }
            n.disk.borrow_mut().editor_file_binary = false;
            editor_save(&mut n, "B");
            assert!(n.r.store().editor_writes().unwrap().is_empty());
            let expected = if reopen {
                PublishState::NotPublished
            } else {
                PublishState::Published
            };
            assert_eq!(n.r.receipt(n.s, m).unwrap().published, Some(expected));
        }
    }

    #[test]
    fn the_seventeenth_step_retires_the_oldest_receipt_and_keeps_its_changed_piece() {
        let base = "---\nstate: old\n---\n0";
        let mut current = base.replace("old", "new");
        let (mut n, editor) = fenced_note(&FakeLogService::new(), base);
        let first = app_document(&mut n, base, &current).mutation;
        let (old, _) = editor_apply(&mut n, editor);
        for i in 1..=16 {
            let next = format!("---\nstate: new\n---\n{i}");
            app_document(&mut n, &current, &next);
            current = next;
        }
        let row = n.r.store().editor_writes().unwrap().pop().unwrap();
        assert_eq!(row.steps.len(), 16);
        assert_eq!(row.steps[0].changed, [true, true]);
        assert_eq!(
            n.r.receipt(n.s, first).unwrap().published,
            Some(PublishState::NotPublished)
        );
        assert!(n.r.fence_result(editor, old, FenceResult::NotOpen).is_err());
        let (_, req) = editor_apply(&mut n, editor);
        assert_eq!(req.expected, h(&current));
        editor_save(&mut n, &current);
        for step in row.steps {
            assert_eq!(
                n.r.receipt(n.s, step.mutation).unwrap().published,
                Some(PublishState::Published)
            );
        }
    }

    #[test]
    fn a_report_reoffers_failure_but_leaves_an_overlap_or_live_request_alone() {
        let (mut n, editor) = fenced_note(&FakeLogService::new(), "A");
        let report = |n: &mut Node| {
            n.r.fence_report(
                editor,
                vec![FenceEditor {
                    path: "a.md".into(),
                    dirty: true,
                    buffer: h("X"),
                }],
            )
            .unwrap()
        };
        app_document(&mut n, "A", "B");
        let (cb, _) = editor_apply(&mut n, editor);
        report(&mut n);
        n.r.fence_result(editor, cb, FenceResult::Failed).unwrap();
        report(&mut n);
        let (cb, _) = editor_apply(&mut n, editor);
        n.r.fence_result(editor, cb, FenceResult::BufferChanged("X".into()))
            .unwrap();
        report(&mut n);
        assert!(
            !n.r.take_pushes()
                .into_iter()
                .any(|(_, p)| matches!(p, Push::FenceApply { .. }))
        );
        assert_eq!(n.file("a.md").as_deref(), Some("A"));
    }

    #[test]
    fn a_successor_cannot_send_or_persist_an_oversized_merge() {
        use mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES;
        let base = "---\nstate: a\n---\nbody";
        let b = base.replace("state: a", "state: b");
        let (mut n, s) = fenced_note(&FakeLogService::new(), base);
        app_document(&mut n, base, &b);
        let (cb, _) = editor_apply(&mut n, s);
        let typed = format!("{base}{}", "x".repeat(SYNCED_RECORD_MAX_BYTES - base.len()));
        n.r.fence_result(s, cb, FenceResult::BufferChanged(typed))
            .unwrap();
        let (cb, _) = editor_apply(&mut n, s);
        n.r.fence_result(s, cb, FenceResult::Applied).unwrap();
        app_document(&mut n, &b, &b.replace("state: b", "state: longer"));
        assert!(
            !n.r.take_pushes()
                .into_iter()
                .any(|(_, p)| matches!(p, Push::FenceApply { .. }))
        );
        let row = n.r.store().editor_writes().unwrap().pop().unwrap();
        assert!(
            row.steps
                .iter()
                .all(|s| s.expected.as_ref().unwrap().len() <= SYNCED_RECORD_MAX_BYTES)
        );
        assert_eq!(n.file("a.md").as_deref(), Some(base));
    }

    #[test]
    fn a_truncate_keeps_admission_and_restart_independent_of_the_quiet_recheck() {
        for reopen in [false, true] {
            let svc = FakeLogService::new();
            let mut n = node(&svc, 1);
            n.r.planner = Box::new(crate::plan::CorePlanner);
            create(&mut n, 1, "a.md", "A");
            settle(&mut [&mut n]);
            n.disk.borrow_mut().drop_publishes = 1;
            app_document(&mut n, "A", "B");
            settle(&mut [&mut n]);
            open_editor(&mut n);
            n.disk.borrow_mut().editor_read_settling = true;
            n.disk
                .borrow_mut()
                .files
                .insert("a.md".into(), String::new());
            let m = app_document(&mut n, "B", "C").mutation;
            settle(&mut [&mut n]);
            if reopen {
                n = restart(&svc, 1, n);
                n.clock.set(n.clock.get() + 5000);
                n.r.tick();
                settle(&mut [&mut n]);
            }
            assert_eq!(
                n.r.receipt(n.s, m).unwrap().published,
                Some(PublishState::Publishing)
            );
            let row = n.r.store().editor_writes().unwrap().pop().unwrap();
            assert_eq!(row.disk, None);
            assert_eq!(row.steps[0].mutation, m);
            assert_eq!(n.file("a.md").as_deref(), Some(""));
            assert!(
                !n.r.take_pushes()
                    .into_iter()
                    .any(|(_, p)| matches!(p, Push::FenceApply { .. }))
            );
            n.disk.borrow_mut().editor_read_settling = false;
            editor_save(&mut n, "A typing");
            settle(&mut [&mut n]);
            assert_eq!(
                n.r.store().editor_writes().unwrap()[0].disk.as_deref(),
                Some("A typing")
            );
            assert_eq!(n.file("a.md").as_deref(), Some("A typing"));
            assert!(
                n.r.list_holds(n.s)
                    .unwrap()
                    .iter()
                    .any(|h| matches!(&h.mine,TextOrBlob::Text(s) if s=="A typing"))
            );
        }
    }

    #[test]
    fn folder_exclusion_uses_ordinary_record_publication_and_retires_claims() {
        use mdbn_wire::intent::{DocVersion, Document, SyncSettings};
        let path = "notes/a.md";
        for held in [false, true] {
            let svc = FakeLogService::new();
            let mut n = node(&svc, 1);
            n.r.planner = Box::new(crate::plan::CorePlanner);
            create(&mut n, 1, path, "A");
            settle(&mut [&mut n]);
            let editor = editor_session(&mut n);
            let report = |n: &mut Node, session| {
                n.r.fence_report(
                    session,
                    vec![FenceEditor {
                        path: path.into(),
                        dirty: false,
                        buffer: h("A"),
                    }],
                )
                .unwrap()
            };
            let set_exclusion = |n: &mut Node, exclude| {
                let mut p = delete_note_params();
                p.ops = vec![Op::SyncSettings(SyncSettings {
                    inclusion: FileInclusion {
                        include: vec![],
                        exclude,
                        max_size: None,
                    },
                })];
                n.r.submit(n.s, p).unwrap();
                settle(&mut [n]);
            };
            if !held {
                set_exclusion(&mut n, Some(vec!["notes".into()]));
            }
            report(&mut n, editor);
            let version = |text: &str| {
                Some(DocVersion {
                    path: path.into(),
                    doc: Text::Inline(text.into()),
                })
            };
            let mut p = delete_note_params();
            p.ops = vec![Op::Document(Document {
                id: B16([1; 16]),
                base: version("A"),
                new: version("B"),
                if_revision: None,
            })];
            let m = n.r.submit(n.s, p).unwrap()[0].mutation;
            if held {
                assert_eq!(editor_apply(&mut n, editor).1.path, path);
                assert_eq!(n.file(path).as_deref(), Some("A"));
                set_exclusion(&mut n, Some(vec!["notes".into()]));
            }
            assert_eq!(n.file(path).as_deref(), Some("B"));
            assert!(n.r.store().editor_writes().unwrap().is_empty());
            assert_eq!(
                n.r.receipt(n.s, m).unwrap().published,
                Some(PublishState::Published)
            );
            let other = editor_session(&mut n);
            report(&mut n, other);
            report(&mut n, editor);
            set_exclusion(&mut n, None);
            report(&mut n, other);
            assert!(
                n.r.fence_report(
                    editor,
                    vec![FenceEditor {
                        path: path.into(),
                        dirty: false,
                        buffer: h("B")
                    }]
                )
                .is_err()
            );
        }
    }

    #[test]
    fn reporting_a_dirty_path_revokes_permission_to_retry_a_locked_write() {
        let (mut n, s) = fenced_note(&FakeLogService::new(), "A");
        app_document(&mut n, "A", "B");
        let (cb, _) = editor_apply(&mut n, s);
        n.disk.borrow_mut().lock_next_publish = true;
        n.r.fence_result(s, cb, FenceResult::NotOpen).unwrap();
        assert_eq!(n.file("a.md").as_deref(), Some("A"));
        n.r.fence_report(
            s,
            vec![FenceEditor {
                path: "a.md".into(),
                dirty: true,
                buffer: h("A typing"),
            }],
        )
        .unwrap();
        n.r.tick();
        assert_eq!(
            n.file("a.md").as_deref(),
            Some("A"),
            "retry overwrote a reported open file"
        );
        assert_eq!(editor_apply(&mut n, s).1.expected, h("B"));
    }

    #[test]
    fn applied_snapshot_retry_keeps_the_acknowledged_typing() {
        let svc = FakeLogService::new();
        let mut a = node(&svc, 1);
        let mut b = node(&svc, 2);
        let base = "---\nstate: old\n---\nbody";
        let target = base.replace("old", "new");
        create(&mut a, 1, "a.md", base);
        settle(&mut [&mut a, &mut b]);
        let s = open_editor(&mut b);
        save(&mut a, "a.md", Some(&target));
        install_snapshot(&mut a, &mut b, &svc);
        let (cb, _) = editor_apply(&mut b, s);
        b.r.fence_result(s, cb, FenceResult::BufferChanged(format!("{base} typing")))
            .unwrap();
        let (cb, req) = editor_apply(&mut b, s);
        assert_eq!(req.expected, h(&format!("{target} typing")));
        b.r.fence_result(s, cb, FenceResult::Applied).unwrap();
        let extra =
            b.r.take_pushes()
                .into_iter()
                .find(|(_, p)| matches!(p, Push::FenceApply { .. }));
        assert!(extra.is_none(), "unexpected edit after applied: {extra:?}");
    }

    #[test]
    fn expiring_a_field_write_preserves_its_proof_on_the_body_successor() {
        let svc = FakeLogService::new();
        let base = "---\nstate: old\n---\nA";
        let new = base.replace("old", "new");
        let (mut n, _) = fenced_note(&svc, base);
        let start = n.clock.get();
        let w1 = app_document(&mut n, base, &new).mutation;
        n.clock.set(start + 1000);
        let w2 = app_document(&mut n, &new, &new.replace('A', "B")).mutation;
        settle(&mut [&mut n]);
        n.clock.set(start + 300_000);
        n.r.tick();
        editor_save(&mut n, &base.replace('A', "B"));
        settle(&mut [&mut n]);
        let state = n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc;
        let successor = n.r.receipt(n.s, w2).unwrap().published;
        assert_eq!(
            n.r.receipt(n.s, w1).unwrap().published,
            Some(PublishState::NotPublished)
        );
        assert!(
            state.contains("state: new") || !n.r.list_holds(n.s).unwrap().is_empty(),
            "field reversed: {state:?}, successor {:?}",
            successor
        );
        assert_ne!(successor, Some(PublishState::Published));
    }

    #[test]
    fn reopening_after_the_row_commit_accepts_a_save_ahead_of_the_disk_index() {
        let svc = FakeLogService::new();
        let (mut n, _) = fenced_note(&svc, "A");
        app_document(&mut n, "A", "B");
        app_document(&mut n, "B", "C");
        settle(&mut [&mut n]);
        editor_save(&mut n, "B");
        assert_eq!(
            n.r.store().editor_writes().unwrap()[0].disk.as_deref(),
            Some("B")
        );
        // Crash image between FileStore's inner commit and finish_commit's disk index ack.
        n.disk.borrow_mut().known.insert("a.md".into(), h("A"));
        let mut n = restart(&svc, 1, n);
        n.clock.set(n.clock.get() + 5000);
        n.r.tick();
        settle(&mut [&mut n]);
        assert!(
            n.r.list_holds(n.s).unwrap().is_empty(),
            "holds: {:?}",
            n.r.list_holds(n.s).unwrap()
        );
        assert_eq!(n.file("a.md").as_deref(), Some("C"));
    }

    #[test]
    fn snapshot_removal_releases_the_claim_on_the_recreated_path() {
        let svc = FakeLogService::new();
        let mut a = node(&svc, 1);
        let mut b = node(&svc, 2);
        for n in [&mut a, &mut b] {
            n.r.planner = Box::new(crate::plan::CorePlanner);
        }
        create(&mut a, 1, "a.md", "A");
        settle(&mut [&mut a, &mut b]);
        open_editor(&mut b);
        delete_open_note(&mut a);
        install_snapshot(&mut a, &mut b, &svc);
        assert!(b.file("a.md").is_none());
        create(&mut b, 2, "a.md", "new");
        open_editor(&mut b);
    }

    #[test]
    fn an_external_rename_uses_the_verified_source_file() {
        let svc = FakeLogService::new();
        let (mut n, _) = fenced_note(&svc, "A");
        app_document(&mut n, "A", "B");
        settle(&mut [&mut n]);
        move_file(&mut n, "a.md", "renamed.md", "A");
        n.r.observe(None).unwrap();
        settle(&mut [&mut n]);
        assert!(
            n.r.list_holds(n.s)
                .unwrap()
                .iter()
                .all(|h| h.reason != mdbn_wire::client::HoldReason::UnknownProvenance),
            "holds: {:?}",
            n.r.list_holds(n.s).unwrap()
        );
        let rec = n.r.store().record(&B16([1; 16])).unwrap().unwrap();
        assert_eq!((rec.path.as_str(), rec.doc.as_str()), ("renamed.md", "B"));
    }

    #[test]
    fn saving_an_expired_failed_write_allows_the_next_delivery() {
        let svc = FakeLogService::new();
        let (mut n, s) = fenced_note(&svc, "A");
        app_document(&mut n, "A", "B");
        let (cb, _) = editor_apply(&mut n, s);
        n.r.fence_result(s, cb, FenceResult::Failed).unwrap();
        settle(&mut [&mut n]);
        n.clock.set(n.clock.get() + 300_000);
        n.r.tick();
        editor_save(&mut n, "B");
        assert!(n.r.store().editor_writes().unwrap().is_empty());
        app_document(&mut n, "B", "C");
        assert_eq!(editor_apply(&mut n, s).1.expected, h("C"));
    }

    #[test]
    fn a_record_read_fault_aborts_capture_before_deletion() {
        let svc = FakeLogService::new();
        let (mut n, _) = fenced_note(&svc, "A");
        n.disk.borrow_mut().fail_row_read = Some(9);
        let result = n.r.submit(n.s, delete_note_params());
        settle(&mut [&mut n]);
        let record = n.r.store().record(&B16([1; 16])).unwrap();
        assert!(
            result.is_err(),
            "submit={result:?}, record={record:?}, file={:?}",
            n.file("a.md")
        );
        assert!(record.is_some());
        assert_eq!(n.file("a.md").as_deref(), Some("A"));
    }

    #[test]
    fn an_unobserved_change_is_ingested_before_it_can_become_the_editor_base() {
        let svc = FakeLogService::new();
        let indexed = "---\nstate: old\n---\nbody";
        let view = indexed.replace("old", "new");
        let typed = format!("{indexed} typing");
        let mut n = node(&svc, 1);
        n.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut n, 1, "a.md", indexed);
        settle(&mut [&mut n]);
        n.disk.borrow_mut().drop_publishes = 1;
        app_document(&mut n, indexed, &view);
        settle(&mut [&mut n]);
        assert_eq!(n.disk.borrow().known.get("a.md"), Some(&h(indexed)));
        assert_eq!(
            n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
            view
        );
        open_editor(&mut n);
        n.disk.borrow_mut().user_write("a.md", Some(&typed));
        let acked = n.disk.borrow().acknowledged;
        app_document(&mut n, &view, &view.replace("new", "done"));
        assert!(
            n.disk.borrow().acknowledged > acked,
            "ordinary ingest must see the unindexed edit"
        );
        assert_eq!(
            n.r.store().editor_writes().unwrap()[0].disk.as_ref(),
            Some(&typed)
        );
        n.r.observe(None).unwrap();
        settle(&mut [&mut n]);
        let rec = n.r.store().record(&B16([1; 16])).unwrap().unwrap();
        assert!(
            rec.doc.contains("typing")
                || n.r
                    .list_holds(n.s)
                    .unwrap()
                    .iter()
                    .any(|hold| matches!(&hold.mine,TextOrBlob::Text(t) if t.contains("typing")))
        );
    }
}

#[test]
fn review_r3_locked_not_open_needs_a_callback_for_a_new_target_without_a_report() {
    use crate::api::FenceResult;
    let (mut n, s) = fenced_note(&FakeLogService::new(), "A");
    app_document(&mut n, "A", "B");
    let (cb, _) = editor_apply(&mut n, s);
    n.disk.borrow_mut().lock_next_publish = true;
    n.r.fence_result(s, cb, FenceResult::NotOpen).unwrap();
    assert_eq!(n.file("a.md").as_deref(), Some("A"));
    app_document(&mut n, "B", "C");
    assert_eq!(
        n.file("a.md").as_deref(),
        Some("A"),
        "permission for B allowed C"
    );
    let (_, ask) = editor_apply(&mut n, s);
    assert_eq!(ask.expected, h("C"));
}

#[test]
fn review_r3_report_error_keeps_the_previous_claim_set() {
    use crate::api::{FenceEditor, FenceResult};
    let svc = FakeLogService::new();
    let (mut n, s) = fenced_note(&svc, "A");
    create(&mut n, 2, "b.md", "two");
    settle(&mut [&mut n]);
    app_document(&mut n, "A", "B");
    let (cb, _) = editor_apply(&mut n, s);
    let other = editor_session(&mut n);
    let claim = |path: &str| {
        vec![FenceEditor {
            path: path.into(),
            buffer: h("buffer"),
            dirty: true,
        }]
    };
    // The eligibility read succeeds. The first record read after replacing the
    // session's claim set returns a store I/O error.
    n.disk.borrow_mut().fail_row_read = Some(1);
    let result = n.r.fence_report(s, claim("b.md"));
    assert!(result.is_err(), "fault was not reached: {result:?}");
    let takeover = n.r.fence_report(other, claim("a.md"));
    let late = n.r.fence_result(s, cb, FenceResult::Applied);
    assert!(
        takeover.is_err() && late.is_ok(),
        "failed report changed ownership. response={result:?} takeover={takeover:?} pending callback={late:?}"
    );
}

#[test]
fn review_r3_suspect_unchanged_text_cannot_publish_a_cyclic_prefix() {
    use mdbn_wire::client::PublishState;
    let svc = FakeLogService::new();
    let (mut n, _) = fenced_note(&svc, "A");
    let m1 = app_document(&mut n, "A", "B").mutation;
    let m2 = app_document(&mut n, "B", "A").mutation;
    n.r.ingest(vec![Observation {
        path: "a.md".into(),
        token: ObservationId(999),
        base: Some(h("A")),
        now: Some(Observed::Text("A".into())),
        moved_from: None,
        from_replaced_file: false,
        provenance: Provenance::Suspect,
    }]);
    assert!(!n.r.list_holds(n.s).unwrap().is_empty());
    for m in [m1, m2] {
        assert_ne!(
            n.r.receipt(n.s, m).unwrap().published,
            Some(PublishState::Published)
        );
    }
}

#[test]
fn an_in_flight_save_after_a_body_delivery_captures_only_the_typed_suffix() {
    use crate::api::FenceResult;
    let (mut n, editor) = fenced_note(&FakeLogService::new(), "First");
    app_document(&mut n, "First", "Second!");
    let (id, _) = editor_apply(&mut n, editor);
    n.r.fence_result(editor, id, FenceResult::Applied).unwrap();
    n.disk.borrow_mut().keep_committed = true;
    editor_save(&mut n, "First!");
    settle(&mut [&mut n]);
    let disk = n.disk.borrow();
    let ops: Vec<_> = disk
        .committed
        .iter()
        .flat_map(|tx| &tx.pending_put)
        .filter(|p| p.mutation.source == mdbn_wire::intent::Source::External)
        .flat_map(|p| &p.mutation.ops)
        .collect();
    let [mdbn_wire::attachment_runtime_v1::Op::Legacy(Op::Document(change))] = ops.as_slice()
    else {
        panic!("expected exactly one captured document edit: {ops:?}");
    };
    assert_eq!(
        change.base.as_ref().unwrap().doc,
        Text::Inline("First".into())
    );
    assert_eq!(
        change.new.as_ref().unwrap().doc,
        Text::Inline("First!".into())
    );
}

#[test]
fn a_clean_partial_save_reoffers_the_missing_piece_and_any_queued_peer_change() {
    use crate::api::{FenceResult, Push};
    let old = "---\nstate: draft\n---\nFirst";
    let delivered = "---\nstate: done\n---\nSecond";
    let partial = "---\nstate: draft\n---\nSecond";
    for successor in [false, true] {
        let svc = FakeLogService::new();
        let (mut n, editor) = fenced_note(&svc, old);
        let first = app_document(&mut n, old, delivered).mutation;
        let (id, _) = editor_apply(&mut n, editor);
        n.r.fence_result(editor, id, FenceResult::Applied).unwrap();
        n.disk.borrow_mut().keep_committed = true;
        editor_save(&mut n, partial);
        assert_eq!(
            n.r.receipt(n.s, first).unwrap().published,
            Some(mdbn_wire::client::PublishState::Publishing)
        );
        if successor {
            let mut peer = node(&svc, 2);
            peer.r.planner = Box::new(crate::plan::CorePlanner);
            settle(&mut [&mut n, &mut peer]);
            app_document(&mut peer, delivered, &delivered.replace("Second", "Third"));
            settle(&mut [&mut peer, &mut n]);
        }
        assert!(
            n.r.take_pushes()
                .iter()
                .all(|(_, p)| !matches!(p, Push::FenceApply { .. }))
        );
        n.r.fence_report(
            editor,
            vec![crate::api::FenceEditor {
                path: "a.md".into(),
                dirty: false,
                buffer: h(partial),
            }],
        )
        .unwrap();
        let mut buffer = partial.to_owned();
        for _ in 0..6 {
            let Some((id, apply)) = n.r.take_pushes().into_iter().find_map(|(_, p)| match p {
                Push::FenceApply { id, apply } => Some((id, apply)),
                _ => None,
            }) else {
                break;
            };
            let answer = if h(&buffer) == apply.expected {
                FenceResult::Applied
            } else if h(&buffer) == apply.base {
                buffer = apply.edits[0].2.clone();
                assert_eq!(h(&buffer), apply.expected);
                FenceResult::Applied
            } else {
                FenceResult::BufferChanged(buffer.clone())
            };
            n.r.fence_result(editor, id, answer).unwrap();
        }
        let final_text = if successor {
            delivered.replace("Second", "Third")
        } else {
            delivered.to_owned()
        };
        assert_eq!(buffer, final_text);
        editor_save(&mut n, &buffer);
        settle(&mut [&mut n]);
        assert_eq!(
            n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
            final_text
        );
        let disk = n.disk.borrow();
        let external = disk
            .committed
            .iter()
            .flat_map(|tx| &tx.pending_put)
            .filter(|p| p.mutation.source == mdbn_wire::intent::Source::External)
            .count();
        assert_eq!(external, 0);
    }
}

#[test]
fn a_displaced_write_with_the_live_base_revision_proves_no_fenced_target() {
    let mut n = node(&FakeLogService::new(), 1);
    n.r.planner = Box::new(crate::plan::CorePlanner);
    create(&mut n, 1, "a.md", "A");
    settle(&mut [&mut n]);
    app_document(&mut n, "A", "B");
    settle(&mut [&mut n]);
    app_document(&mut n, "B", "A");
    settle(&mut [&mut n]);
    open_editor(&mut n);
    let m = app_document(&mut n, "A", "B").mutation;
    n.r.ingest(vec![Observation {
        token: ObservationId(999),
        from_replaced_file: true,
        path: "a.md".into(),
        base: Some(h("A")),
        now: Some(Observed::Text("B".into())),
        moved_from: None,
        provenance: Provenance::Normal,
    }]);
    assert_eq!(
        n.r.receipt(n.s, m).unwrap().published,
        Some(mdbn_wire::client::PublishState::Publishing)
    );
    assert_eq!(
        n.r.store().editor_writes().unwrap()[0].disk.as_deref(),
        Some("A")
    );
    assert_eq!(n.file("a.md").as_deref(), Some("A"));
}

#[test]
fn a_peer_edit_racing_a_local_unlink_can_be_restored_without_an_editor() {
    // Both holds expose empty mine. Only the unlink expects absence.
    for local_text in [None, Some("")] {
        let svc = FakeLogService::new();
        let mut peer = node(&svc, 1);
        let mut local = node(&svc, 2);
        create(&mut peer, 1, "a.md", "A");
        settle(&mut [&mut peer, &mut local]);
        local.disk.borrow_mut().user_write("a.md", local_text);
        peer.disk.borrow_mut().user_write("a.md", Some("B"));
        settle(&mut [&mut peer]);
        settle(&mut [&mut local, &mut peer]);
        let hold = local.r.list_holds(local.s).unwrap().remove(0);
        assert_eq!(local.file("a.md").as_deref(), local_text);
        assert_eq!(
            hold.theirs,
            Some(mdbn_wire::snapshot::TextOrBlob::Text("B".into()))
        );
        local
            .r
            .resolve_hold(local.s, hold.id, HoldResolution::TakeTheirs)
            .unwrap();
        settle(&mut [&mut local, &mut peer]);
        assert_eq!(local.file("a.md").as_deref(), Some("B"));
        assert!(local.r.list_holds(local.s).unwrap().is_empty());
    }
}

#[test]
fn repeating_a_clean_report_before_a_request_is_answered_commits_no_row() {
    let (mut n, editor) = fenced_note(&FakeLogService::new(), "A");
    app_document(&mut n, "A", "B");
    let (cb, _) = editor_apply(&mut n, editor);
    n.disk.borrow_mut().keep_committed = true;
    n.r.fence_report(
        editor,
        vec![crate::api::FenceEditor {
            path: "a.md".into(),
            buffer: h("A"),
            dirty: false,
        }],
    )
    .unwrap();
    assert!(n.disk.borrow().committed.is_empty());
    n.r.fence_result(editor, cb, crate::api::FenceResult::Applied)
        .unwrap();
    assert!(
        n.r.store().editor_writes().unwrap()[0]
            .acknowledged
            .is_some()
    );
}

#[test]
fn an_unrelated_write_reads_the_same_records_with_a_reserved_room_or_ordinary_file() {
    let reads = |bind| {
        let svc = FakeLogService::new();
        let mut n = node(&svc, 1);
        n.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut n, 1, "a.md", "first");
        create(&mut n, 2, "b.md", "reserved");
        settle(&mut [&mut n]);
        let mut hello = editor_hello();
        hello.features = Some(vec![
            "fence".into(),
            "room-v1".into(),
            "room-file-v1".into(),
        ]);
        let (editor, _) = n.r.hello(SessionAuth::Host, hello).unwrap();
        n.r.fence_report(
            editor,
            vec![crate::api::FenceEditor {
                path: "b.md".into(),
                dirty: false,
                buffer: h("reserved"),
            }],
        )
        .unwrap();
        if bind {
            n.r.room_join(editor, B16([2; 16])).unwrap();
        }
        let mut peer = node(&svc, 2);
        settle(&mut [&mut n, &mut peer]);
        peer.disk
            .borrow_mut()
            .user_write("b.md", Some("peer update"));
        settle(&mut [&mut n, &mut peer]);
        n.r.close(editor);
        let rows = n.r.store().editor_writes().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].path, "b.md");
        assert_eq!(rows[0].room_file.is_some(), bind);
        n.disk.borrow_mut().read_probe = Some((B16([1; 16]), 0));
        app_document(&mut n, "first", "second");
        settle(&mut [&mut n]);
        assert_eq!(n.file("a.md").as_deref(), Some("second"));
        n.disk.borrow().read_probe.unwrap().1
    };
    assert_eq!(reads(true), reads(false));
}

#[test]
fn unbound_entry_skips_document_reads_with_other_editor_obligations() {
    let run = |bind, count: u8| {
        let svc = FakeLogService::new();
        let mut n = node(&svc, 1);
        n.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut n, 180, "bound.md", "room");
        let mut claims = Vec::new();
        for id in 1..=count {
            let path = format!("n-{id}.md");
            create(&mut n, id, &path, "old");
            claims.push(crate::api::FenceEditor {
                path,
                dirty: false,
                buffer: h("old"),
            });
        }
        settle(&mut [&mut n]);
        let (editor, _) = n.r.hello(SessionAuth::Host, editor_hello()).unwrap();
        claims.push(crate::api::FenceEditor {
            path: "bound.md".into(),
            dirty: false,
            buffer: h("room"),
        });
        n.r.fence_report(editor, claims).unwrap();
        if bind {
            n.r.room_join(editor, B16([180; 16])).unwrap();
        }
        // Establish an ordinary obligation for every ordinary claim before the measured batch.
        for id in 1..=count {
            let path = format!("n-{id}.md");
            let version = |s: &str| mdbn_wire::intent::DocVersion {
                path: path.clone(),
                doc: Text::Inline(s.into()),
            };
            let op = Op::Document(mdbn_wire::intent::Document {
                id: B16([id; 16]),
                base: Some(version("old")),
                new: Some(version("between")),
                if_revision: None,
            });
            n.r.submit(
                n.s,
                SubmitParams {
                    ops: vec![op],
                    mutation_id: None,
                    conflict_mode: None,
                    timezone: None,
                    allow_partial: None,
                    mutation_ids: None,
                    dry_run: None,
                    include: None,
                    wait: None,
                    validation: None,
                    source: None,
                    room: None,
                },
            )
            .unwrap();
        }
        settle(&mut [&mut n]);
        assert_eq!(
            n.r.store()
                .editor_writes()
                .unwrap()
                .iter()
                .filter(|r| r.room_file.is_none())
                .count(),
            usize::from(count)
        );
        n.disk.borrow_mut().read_probe = Some((B16([1; 16]), 0));
        n.r.deliver_entry_for_unbound_record(B16([1; 16]), "n-1.md");
        assert_eq!(n.disk.borrow().read_probe.unwrap().1, 0);
    };
    for bind in [false, true] {
        run(bind, 8);
    }
}

#[test]
fn unrelated_entry_leave_snapshot_and_receipt_read_no_extra_records() {
    let run = |bind| {
        let svc = FakeLogService::new();
        let mut a = node(&svc, 1);
        let mut b = node(&svc, 2);
        a.r.planner = Box::new(crate::plan::CorePlanner);
        b.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut a, 1, "a.md", "target");
        create(&mut a, 2, "bound.md", "room");
        let mut claims = vec![crate::api::FenceEditor {
            path: "bound.md".into(),
            dirty: false,
            buffer: h("room"),
        }];
        for id in 3..11 {
            let path = format!("ordinary-{id}.md");
            create(&mut a, id, &path, "old");
            claims.push(crate::api::FenceEditor {
                path,
                dirty: false,
                buffer: h("old"),
            });
        }
        settle(&mut [&mut a, &mut b]);
        let (s, _) = b.r.hello(SessionAuth::Host, editor_hello()).unwrap();
        b.r.fence_report(s, claims).unwrap();
        for id in 3..11 {
            save(&mut a, &format!("ordinary-{id}.md"), Some("replacement"));
        }
        settle(&mut [&mut a, &mut b]);
        assert_eq!(b.r.store().editor_writes().unwrap().len(), 8);
        if bind {
            b.r.room_join(s, B16([2; 16])).unwrap();
        }
        b.r.room_join(s, B16([1; 16])).unwrap(); // Room member without a file row.
        settle(&mut [&mut a, &mut b]);
        let count = |n: &Node| n.disk.borrow().read_probe.unwrap().1;
        let reset = |n: &Node| n.disk.borrow_mut().read_probe = Some((B16([1; 16]), 0));
        reset(&b);
        app_document(&mut a, "target", "entry");
        settle(&mut [&mut a, &mut b]);
        let apply = count(&b);
        assert_eq!(b.file("a.md").as_deref(), Some("entry"));
        assert!(b.r.take_pushes().iter().any(|(_,p)|matches!(p,crate::api::Push::RoomEntry{record,body:Some(doc),..} if *record==B16([1;16]) && doc=="entry")));
        reset(&b);
        b.r.room_leave(s, B16([1; 16])).unwrap();
        let leave = count(&b);
        app_document(&mut a, "entry", "compacted");
        settle(&mut [&mut a]);
        let seq = a.r.head().seq;
        a.r.build_snapshot_now().unwrap();
        settle(&mut [&mut a]);
        svc.compact(&COL, seq);
        let _ = crate::log::LogClient::poll_pushes(&mut b.log);
        crate::log::LogPort::on_log_push(&mut b.r, crate::log::LogPush::Reconnected);
        reset(&b);
        settle(&mut [&mut b]);
        assert_eq!(b.r.stats.snapshots_installed, 1);
        assert_eq!(b.file("a.md").as_deref(), Some("compacted"));
        let snapshot = count(&b);
        let m = app_document(&mut b, "compacted", "pending").mutation;
        assert!(b.r.store().pending_get(&m).unwrap().is_some());
        reset(&b);
        b.r.resolve_confirmed_without_entry(m, seq + 1).unwrap();
        let receipt = count(&b);
        (apply, leave, snapshot, receipt)
    };
    let base = run(false);
    let with = run(true);
    eprintln!(
        "record reads (apply+entry+materialization, leave, snapshot, included receipt) ordinary={base:?} mixed={with:?}"
    );
    assert_eq!(base, with);
}

#[test]
fn r10_file_delivery_error_does_not_skip_the_next_rooms_entry() {
    use mdbn_wire::intent::{DocVersion, Document};
    for (remove_second, fail) in [(false, false), (false, true), (true, false), (true, true)] {
        let svc = FakeLogService::new();
        let mut p = node(&svc, 1);
        let mut h = node(&svc, 2);
        p.r.planner = Box::new(crate::plan::CorePlanner);
        h.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut p, 1, "a.md", "old");
        create(&mut p, 2, "b.md", "old");
        settle(&mut [&mut p, &mut h]);
        let (editor, _) = h.r.hello(SessionAuth::Host, editor_hello()).unwrap();
        h.r.fence_report(
            editor,
            vec![crate::api::FenceEditor {
                path: "a.md".into(),
                dirty: false,
                buffer: self::h("old"),
            }],
        )
        .unwrap();
        for id in [1, 2] {
            h.r.room_join(editor, B16([id; 16])).unwrap();
        }
        settle(&mut [&mut p, &mut h]);
        h.r.take_pushes();
        let ops = ["a.md", "b.md"]
            .into_iter()
            .enumerate()
            .map(|(i, path)| {
                if i == 1 && remove_second {
                    return Op::Delete(mdbn_wire::intent::Delete {
                        id: B16([2; 16]),
                        base_revision: None,
                        if_revision: None,
                    });
                }
                let v = |doc: &str| DocVersion {
                    path: path.into(),
                    doc: Text::Inline(doc.into()),
                };
                Op::Document(Document {
                    id: B16([(i + 1) as u8; 16]),
                    base: Some(v("old")),
                    new: Some(v("new")),
                    if_revision: None,
                })
            })
            .collect();
        let m =
            p.r.submit(
                p.s,
                SubmitParams {
                    ops,
                    mutation_id: None,
                    conflict_mode: None,
                    timezone: None,
                    allow_partial: None,
                    mutation_ids: None,
                    dry_run: None,
                    include: None,
                    wait: None,
                    validation: None,
                    source: None,
                    room: None,
                },
            )
            .unwrap()
            .remove(0);
        if fail {
            h.disk.borrow_mut().fail_confirmed_read = Some((B16([1; 16]), "new".into()));
        }
        settle(&mut [&mut p, &mut h]);
        assert!(h.disk.borrow().fail_confirmed_read.is_none());
        let seq = p.r.receipt(p.s, m.mutation).unwrap().seq.unwrap();
        let mut delivered = Vec::new();
        for _ in 0..3 {
            delivered.extend(
                h.r.take_pushes()
                    .into_iter()
                    .filter_map(|(_, push)| match push {
                        crate::api::Push::RoomEntry {
                            record,
                            body: Some(body),
                            ..
                        } if body == "new" => Some(record),
                        crate::api::Push::RoomEnd {
                            record,
                            reason: "removed",
                        } if remove_second => Some(record),
                        _ => None,
                    }),
            );
            settle(&mut [&mut p, &mut h]);
        }
        for id in [1, 2] {
            let row = h.r.store().record(&B16([id; 16])).unwrap();
            if id == 2 && remove_second {
                assert!(row.is_none());
            } else {
                let row = row.unwrap();
                assert_eq!((row.modified_seq, row.doc.as_str()), (seq, "new"));
            }
        }
        eprintln!(
            "fault={fail} head={} committed seq={seq} rooms notified={delivered:?}",
            h.r.head().seq
        );
        assert!(
            delivered.contains(&B16([1; 16])) && delivered.contains(&B16([2; 16])),
            "a second joined room missed a committed change (fault={fail}): {delivered:?}"
        );
    }
}

#[test]
fn r10_retry_leave_after_transient_read_settles_an_already_observed_save() {
    for fail in [false, true] {
        let svc = FakeLogService::new();
        let mut n = node(&svc, 1);
        n.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut n, 1, "a.md", "initial");
        settle(&mut [&mut n]);
        let (s, _) = n.r.hello(SessionAuth::Host, editor_hello()).unwrap();
        let report = |txt: &str| {
            vec![crate::api::FenceEditor {
                path: "a.md".into(),
                dirty: false,
                buffer: h(txt),
            }]
        };
        n.r.fence_report(s, report("initial")).unwrap();
        n.r.room_join(s, B16([1; 16])).unwrap();
        editor_save(&mut n, "saved while in the room");
        n.r.fence_report(s, report("saved while in the room"))
            .unwrap();
        settle(&mut [&mut n]);
        assert_eq!(
            n.r.store().record(&B16([1; 16])).unwrap().unwrap().doc,
            "initial"
        );
        n.disk.borrow_mut().fail_editor_observation = fail;
        let first = n.r.room_leave(s, B16([1; 16]));
        assert_eq!(first.is_err(), fail);
        n.r.room_leave(s, B16([1; 16])).unwrap();
        n.clock.set(n.clock.get() + 20_000);
        settle(&mut [&mut n]);
        let rec = n.r.store().record(&B16([1; 16])).unwrap().unwrap();
        let rows = n.r.store().editor_writes().unwrap();
        assert!(rows.is_empty(), "unsettled row after leave: {rows:?}");
        assert!(n.r.store().holds().unwrap().is_empty());
        assert_eq!(
            rec.doc, "saved while in the room",
            "retry and elapsed exit deadline (fail={fail})"
        );
    }
}

#[test]
fn a_failed_file_read_does_not_suppress_another_rooms_snapshot_reset() {
    use mdbn_wire::intent::{DocVersion, Document};
    let mut missed = Vec::new();
    for (remove_second, fail) in [(false, false), (true, false), (false, true), (true, true)] {
        let svc = FakeLogService::new();
        let mut p = node(&svc, 1);
        let mut h = node(&svc, 2);
        p.r.planner = Box::new(crate::plan::CorePlanner);
        h.r.planner = Box::new(crate::plan::CorePlanner);
        create(&mut p, 1, "a.md", "old");
        create(&mut p, 2, "b.md", "old");
        settle(&mut [&mut p, &mut h]);
        let (editor, _) = h.r.hello(SessionAuth::Host, editor_hello()).unwrap();
        h.r.fence_report(
            editor,
            vec![crate::api::FenceEditor {
                path: "a.md".into(),
                dirty: false,
                buffer: self::h("old"),
            }],
        )
        .unwrap();
        for id in [1, 2] {
            h.r.room_join(editor, B16([id; 16])).unwrap();
        }
        settle(&mut [&mut p, &mut h]);
        h.r.take_pushes();
        let ops = ["a.md", "b.md"]
            .into_iter()
            .enumerate()
            .map(|(i, path)| {
                if i == 1 && remove_second {
                    return Op::Delete(mdbn_wire::intent::Delete {
                        id: B16([2; 16]),
                        base_revision: None,
                        if_revision: None,
                    });
                }
                let v = |doc: &str| DocVersion {
                    path: path.into(),
                    doc: Text::Inline(doc.into()),
                };
                Op::Document(Document {
                    id: B16([(i + 1) as u8; 16]),
                    base: Some(v("old")),
                    new: Some(v("new")),
                    if_revision: None,
                })
            })
            .collect();
        let m =
            p.r.submit(
                p.s,
                SubmitParams {
                    ops,
                    mutation_id: None,
                    conflict_mode: None,
                    timezone: None,
                    allow_partial: None,
                    mutation_ids: None,
                    dry_run: None,
                    include: None,
                    wait: None,
                    validation: None,
                    source: None,
                    room: None,
                },
            )
            .unwrap()
            .remove(0);
        settle(&mut [&mut p]);
        p.r.build_snapshot_now().unwrap();
        settle(&mut [&mut p]);
        svc.compact(&COL, p.r.head().seq);
        let _ = crate::log::LogClient::poll_pushes(&mut h.log);
        crate::log::LogPort::on_log_push(&mut h.r, crate::log::LogPush::Reconnected);
        if fail {
            h.disk.borrow_mut().fail_confirmed_read = Some((B16([1; 16]), "new".into()));
            h.disk.borrow_mut().skip_confirmed_reads = 1;
        }
        settle(&mut [&mut h]);
        assert_eq!(h.r.stats.snapshots_installed, 1);
        assert!(h.disk.borrow().fail_confirmed_read.is_none());
        let seq = p.r.receipt(p.s, m.mutation).unwrap().seq.unwrap();
        let mut delivered = Vec::new();
        for _ in 0..3 {
            delivered.extend(
                h.r.take_pushes()
                    .into_iter()
                    .filter_map(|(_, push)| match push {
                        crate::api::Push::RoomEntry {
                            record,
                            body: Some(body),
                            reset: true,
                            ..
                        } if body == "new" => Some(record),
                        crate::api::Push::RoomEnd {
                            record,
                            reason: "removed",
                        } if remove_second => Some(record),
                        _ => None,
                    }),
            );
            settle(&mut [&mut p, &mut h]);
        }
        for id in [1, 2] {
            let row = h.r.store().record(&B16([id; 16])).unwrap();
            if id == 2 && remove_second {
                assert!(row.is_none());
            } else {
                let row = row.unwrap();
                assert_eq!((row.modified_seq, row.doc.as_str()), (seq, "new"));
            }
        }
        eprintln!(
            "fault={fail} head={} committed seq={seq} rooms notified={delivered:?}",
            h.r.head().seq
        );
        if !delivered.contains(&B16([2; 16])) {
            missed.push((remove_second, fail));
        }
        assert!(delivered.contains(&B16([1; 16])));
    }
    assert!(
        missed.is_empty(),
        "snapshot failed to deliver second room (removal, fault): {missed:?}"
    );
}
