//! Seeded operations against two real file stores. The checks read the log
//! projection, the holds and the physical directory independently.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

const NAMES: [&str; 4] = [PATH, "notes/a1.md", DEST, "new/folder/c.md"];
const DOCUMENT: &str = "---\ntitle: initial\n---\nparagraph";

struct Dice(u64);

impl Dice {
    fn pick(&mut self, count: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut x = self.0;
        x = (x ^ (x >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94d049bb133111eb);
        ((x ^ (x >> 31)) % count as u64) as usize
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Step {
    Edit {
        peer: bool,
        header: bool,
        path: String,
    },
    Rename {
        peer: bool,
        from: String,
        to: String,
    },
    Delete {
        peer: bool,
        path: String,
    },
    Create(String),
    Report(String),
    Release,
    Join(String),
    Leave,
    Advance(u64),
    Restart,
    Link(bool),
    Snapshot,
    Answer(bool, B16, usize),
    Dismiss(B16, B16),
}

impl std::fmt::Display for Step {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let who = |peer: bool| if peer { "peer" } else { "holder" };
        match self {
            Self::Edit { peer, header, path } => write!(
                f,
                "{} edits the {} of {path}",
                who(*peer),
                if *header { "header" } else { "body" }
            ),
            Self::Rename { peer, from, to } => write!(f, "{} renames {from} to {to}", who(*peer)),
            Self::Delete { peer, path } => write!(f, "{} deletes {path}", who(*peer)),
            Self::Create(path) => write!(f, "peer creates {path}"),
            Self::Report(path) => write!(f, "editor reports {path} clean"),
            Self::Release => write!(f, "editor releases its path"),
            Self::Join(path) => write!(f, "editor joins the room at {path}"),
            Self::Leave => write!(f, "editor leaves the room"),
            Self::Advance(ms) => write!(f, "advance {ms} ms and scan"),
            Self::Restart => write!(f, "restart holder"),
            Self::Link(v) => write!(f, "holder goes {}", if *v { "online" } else { "offline" }),
            Self::Snapshot => write!(f, "peer snapshots and compacts the log"),
            Self::Dismiss(id, _) => {
                write!(f, "peer dismisses the logged conflict on {}", id.to_hex())
            }
            Self::Answer(peer, id, n) => write!(
                f,
                "{} chooses {} on {}",
                who(*peer),
                ["Keep mine", "Keep both", "Take theirs"][*n],
                id.to_hex()
            ),
        }
    }
}

fn has_room_file(node: &Node, path: &str) -> bool {
    node.r
        .store()
        .editor_writes()
        .unwrap()
        .iter()
        .any(|row| row.path == path && row.room_file.is_some())
}

pub(super) fn files(node: &Node) -> BTreeMap<String, String> {
    let root = node.dir.join("vault");
    let mut result = BTreeMap::new();
    let mut dirs = vec![root.clone()];
    while let Some(dir) = dirs.pop() {
        for e in fs::read_dir(dir).unwrap() {
            let path = e.unwrap().path();
            if path.is_dir() {
                dirs.push(path);
            } else if path.extension().is_some_and(|ext| ext == "md") {
                let name = path.strip_prefix(&root).unwrap().to_str().unwrap();
                result.insert(name.into(), fs::read_to_string(&path).unwrap());
            }
        }
    }
    result
}

fn records(node: &Node) -> BTreeMap<String, (B16, String)> {
    node.r
        .confirmed_records()
        .unwrap()
        .into_iter()
        .map(|r| (r.path, (r.id, r.doc)))
        .collect()
}

fn edited_note(old: &str, header: bool, step: usize) -> String {
    let tag = format!("token{step:02}z");
    if header {
        old.replacen("title: ", &format!("title: {tag} "), 1)
    } else {
        old.replacen("paragraph", &format!("{tag} paragraph"), 1)
    }
}

fn physical_file(node: &Node, path: &str) -> Option<mdbn_store_file::platform::FileId> {
    run_ready(
        &Timers::default(),
        node.r.store().platform().stat(&rp(path)),
    )
    .unwrap()
    .unwrap()
    .id
}

struct RemovedSource {
    /// Identity of the indexed file physically replaced by this rename.
    replaced: Option<B16>,
    text: String,
    physical: Option<mdbn_store_file::platform::FileId>,
    rename: Option<(String, Option<B16>)>,
}

struct Pair {
    svc: FakeLogService,
    peer: Node,
    holder: Node,
    online: bool,
    claim: Option<String>,
    room: Option<B16>,
    fresh: u8,
    trace: Vec<String>,
    edit_index: Option<usize>,
    written: BTreeSet<String>,
    // Local sources that the watcher has not finished correlating. A native
    // ID and a byte match can name different sources in this window on main.
    removed_sources: BTreeMap<String, RemovedSource>,
    dismissed_unlinks: BTreeMap<B16, i64>,
    discarded_sources: BTreeSet<(B16, B16)>,
    missing_save_sources: BTreeMap<B16, (String, bool)>,
    compacted_through: u64,
}

impl Pair {
    fn new(seed: u64) -> Self {
        let svc = service();
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT_PAIR: AtomicUsize = AtomicUsize::new(0);
        let run = format!(
            "{}-{}",
            std::process::id(),
            NEXT_PAIR.fetch_add(1, Ordering::Relaxed)
        );
        let mut peer = start(&svc, &format!("seq-{run}-{seed}-p"), 1);
        let holder = start(&svc, &format!("seq-{run}-{seed}-h"), 2);
        peer.change(None, DOCUMENT);
        let mut pair = Self {
            svc,
            peer,
            holder,
            online: true,
            claim: None,
            room: None,
            fresh: 32,
            trace: vec![],
            edit_index: None,
            written: BTreeSet::new(),
            removed_sources: BTreeMap::new(),
            dismissed_unlinks: BTreeMap::new(),
            discarded_sources: BTreeSet::new(),
            missing_save_sources: BTreeMap::new(),
            compacted_through: 0,
        };
        pair.create(NAMES[1]);
        settle(&mut pair.peer, &mut pair.holder);
        pair
    }

    fn create(&mut self, path: &str) {
        let id = B16([self.fresh; 16]);
        self.fresh += 1;
        self.peer.op(Op::Create(Create {
            id,
            path: Some(path.into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline(DOCUMENT.into())),
        }));
        self.peer.drive();
    }

    fn restart(mut self) -> Self {
        let dir = self.holder.dir.clone();
        let now = self.holder.now.clone();
        // The fixture restarts its deterministic entropy stream. Give the
        // reopened process a fresh UUIDv7 millisecond so pre-crash mutation
        // IDs cannot be replayed for new edits.
        now.0.set(now.0.get() + 1);
        drop(self.holder);
        self.holder = reopen(&self.svc, dir, 2, now);
        // Reopen can append an offline edit. The next generated peer edit is
        // based on the confirmed text the peer has received after that append.
        self.peer.drive();
        self.claim = None;
        self.room = None;
        self.online = true;
        self.trace.push("Restart holder".into());
        self
    }

    fn moved_file<'a>(
        &'a self,
        original: &str,
        id: B16,
        disk: &'a BTreeMap<String, String>,
    ) -> Option<(&'a str, &'a str)> {
        let first = self.removed_sources.get(original)?;
        if first.rename.as_ref()?.1 != Some(id) {
            return None;
        }
        self.renamed_file(first, disk)
    }

    fn renamed_file<'a>(
        &'a self,
        first: &'a RemovedSource,
        disk: &'a BTreeMap<String, String>,
    ) -> Option<(&'a str, &'a str)> {
        let mut to = first.rename.as_ref()?.0.as_str();
        let physical = first.physical?;
        for _ in 0..=self.removed_sources.len() {
            if let Some(file) = disk.get(to)
                && physical_file(&self.holder, to) == Some(physical)
            {
                return Some((to, file.as_str()));
            }
            let next = self.removed_sources.get(to)?;
            let (path, _) = next.rename.as_ref()?;
            if next.physical != Some(physical) {
                return None;
            }
            to = path;
        }
        None
    }

    fn step(&mut self, step: Step) -> Result<(), String> {
        let copy = match &step {
            Step::Answer(false, id, 2) => self.holder.r.store().hold(id).unwrap(),
            Step::Delete { peer: false, path } => self
                .holder
                .r
                .store()
                .holds()
                .unwrap()
                .into_iter()
                .find(|h| h.path == *path && h.base.is_none() && h.theirs.is_none()),
            Step::Answer(false, id, _) => {
                self.discarded_sources.retain(|(_, copy)| copy != id);
                None
            }
            _ => None,
        };
        if let Some(copy) = copy.filter(|h| h.base.is_none() && h.theirs.is_none()) {
            for row in self.holder.r.store().pending(None, 64).unwrap() {
                if !row.submitted && row.mutation.source == w::intent::Source::External
                    && row.mutation.ops.iter().any(|op| {
                        matches!(op, w::attachment_runtime_v1::Op::Legacy(Op::Document(d))
                            if d.id != copy.id && d.new.as_ref().is_some_and(|v| v.path == copy.path))
                    }) {
                    self.discarded_sources.insert((row.mutation.id, copy.id));
                }
            }
        }
        let p = &mut self.peer;
        let h = &mut self.holder;
        let index = self.edit_index.take().unwrap_or(self.trace.len());
        let tag = format!("token{index:02}z");
        self.trace.push(step.to_string());
        match step {
            Step::Edit { peer, header, path } => {
                let node = if peer { &mut *p } else { &mut *h };
                let existing = records(node);
                let old = if peer {
                    existing[&path].1.clone()
                } else {
                    files(node)[&path].clone()
                };
                let doc = edited_note(&old, header, index);
                if doc == old {
                    return Ok(());
                }
                self.written.insert(tag);
                if peer {
                    let v = |s| DocVersion {
                        path: path.clone(),
                        doc: Text::Inline(s),
                    };
                    let receipt = p.op(Op::Document(Document {
                        id: existing[&path].0,
                        base: Some(v(old)),
                        new: Some(v(doc)),
                        if_revision: None,
                    }));
                    p.drive();
                    let settled = p.r.store().local_receipt(&receipt.mutation).unwrap();
                    if settled
                        .as_ref()
                        .is_none_or(|r| r.state != w::client::ReceiptState::Confirmed)
                    {
                        return Err(format!("peer edit did not confirm: {settled:?}"));
                    }
                } else {
                    fs::write(h.dir.join("vault").join(&path), &doc).unwrap();
                    h.observe();
                }
            }
            Step::Rename { peer, from, to } => {
                if peer {
                    p.op(Op::Rename(w::intent::Rename {
                        id: records(p)[&from].0,
                        from,
                        to,
                        if_revision: None,
                        update_refs: false,
                    }));
                } else {
                    let text = fs::read_to_string(h.dir.join("vault").join(&from)).unwrap();
                    let id = h.r.store().disk_state(&from).and_then(|row| row.id);
                    let dst = h.dir.join("vault").join(&to);
                    let replaced = h.r.store().disk_state(&to).and_then(|row| {
                        (dst.is_file()
                            && row.file_id.is_some()
                            && row.file_id == physical_file(h, &to))
                        .then_some(row.id)
                        .flatten()
                    });
                    self.removed_sources.insert(
                        from.clone(),
                        RemovedSource {
                            replaced,
                            text,
                            physical: physical_file(h, &from),
                            rename: Some((to.clone(), id)),
                        },
                    );
                    fs::create_dir_all(dst.parent().unwrap()).unwrap();
                    fs::rename(h.dir.join("vault").join(&from), dst).unwrap();
                    h.observe();
                }
            }
            Step::Delete { peer, path } => {
                let old = if peer {
                    records(p)[&path].1.clone()
                } else {
                    files(h)[&path].clone()
                };
                // An explicit unlink or record deletion discards the document it names.
                self.written.retain(|t| !old.contains(t));
                if peer {
                    p.op(Op::Delete(w::intent::Delete {
                        id: records(p)[&path].0,
                        base_revision: None,
                        if_revision: None,
                    }));
                } else {
                    for pending in h.r.store().pending(None, 64).unwrap() {
                        for op in &pending.mutation.ops {
                            if let w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) = op
                                && let (Some(base), Some(saved)) = (&d.base, &d.new)
                                && saved.path == path
                                && let (Text::Inline(before), Text::Inline(after)) =
                                    (&base.doc, &saved.doc)
                                && after == &old
                            {
                                let header = |s: &str| {
                                    mdbn_core::doc::Document::parse_at(&path, s)
                                        .frontmatter_block_source()
                                        .to_owned()
                                };
                                self.missing_save_sources.insert(
                                    pending.mutation.id,
                                    (path.clone(), header(before) != header(after)),
                                );
                            }
                        }
                    }
                    // This unlink ends every witnessed move of this physical
                    // file. The OS may reuse its native ID for a later arrival.
                    let unlinked = physical_file(h, &path);
                    for source in self.removed_sources.values_mut() {
                        if source.physical == unlinked
                            && source.rename.as_ref().is_some_and(|(to, _)| *to == path)
                        {
                            source.rename = None;
                        }
                    }
                    self.removed_sources.insert(
                        path.clone(),
                        RemovedSource {
                            replaced: None,
                            text: old,
                            physical: None,
                            rename: None,
                        },
                    );
                    let removed = h.dir.join("vault").join(&path);
                    fs::remove_file(&removed).unwrap();
                    assert!(
                        fs::symlink_metadata(&removed)
                            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                    );
                    h.observe();
                }
            }
            Step::Create(path) => self.create(&path),
            Step::Report(path) => {
                let doc = files(h)[&path].clone();
                h.r.fence_report(h.s, vec![claim(&path, false, &doc)])
                    .map_err(|e| format!("{e:?}"))?;
                self.claim = Some(path);
            }
            Step::Release => {
                h.r.fence_report(h.s, vec![])
                    .map_err(|e| format!("{e:?}"))?;
                self.claim = None;
            }
            Step::Join(path) => {
                if let Some((id, _)) = records(h).get(&path)
                    && h.r.room_join(h.s, *id).is_ok()
                {
                    self.room = Some(*id);
                }
            }
            Step::Leave => {
                if let Some(id) = self.room.take() {
                    let _ = h.r.room_leave(h.s, id);
                }
            }
            Step::Advance(ms) => {
                h.advance(ms);
                h.observe();
            }
            Step::Link(on) => {
                self.online = on;
                h.log.faults.offline = !on;
                if on {
                    h.r.on_log_push(LogPush::Reconnected);
                }
            }
            Step::Restart => unreachable!("restart owns and drops the old replica"),
            Step::Snapshot => {
                p.r.build_snapshot_now().map_err(|e| format!("{e:?}"))?;
                p.drive();
                self.compacted_through = p.r.head().seq;
                self.svc.compact(&COL, self.compacted_through);
                let _ = h.log.poll_pushes();
                if self.online {
                    h.r.on_log_push(LogPush::Reconnected);
                }
            }
            Step::Dismiss(id, mutation) => {
                if let Some(hold) = h.r.store().hold(&id).unwrap()
                    && hold.saves == 1
                    && hold.mine == w::snapshot::TextOrBlob::Text(String::new())
                    && h.r.store().local_receipt(&mutation).unwrap().is_some()
                    && p.r.store().conflicts(Some(&id)).unwrap().iter().any(|row| {
                        row.mutation == mutation
                            && row.conflict.kind == w::entry::ConflictKind::Delete
                    })
                {
                    self.dismissed_unlinks.insert(id, hold.since);
                }
                p.op(Op::ConflictDismiss(w::intent::ConflictDismiss {
                    mutation,
                    record: id,
                }));
            }
            Step::Answer(peer, id, i) => {
                let node = if peer { p } else { h };
                let hold = node
                    .r
                    .list_holds(node.s)
                    .unwrap()
                    .into_iter()
                    .find(|hold| hold.id == id)
                    .unwrap();
                let how = match i {
                    0 => r::api::HoldResolution::KeepMine,
                    1 => r::api::HoldResolution::KeepBoth,
                    _ => r::api::HoldResolution::TakeTheirs,
                };
                let discarded = match i {
                    0 => hold.theirs.as_ref(),
                    2 => Some(&hold.mine),
                    _ => None,
                };
                let receipt = node
                    .r
                    .resolve_hold(node.s, id, how)
                    .map_err(|e| format!("resolution: {e:?}"))?;
                if receipt.state == w::client::ReceiptState::Rejected {
                    // A previous Keep both can already own the device/date
                    // conflict name. The refused answer discards neither side.
                    if i == 1
                        && receipt.problem.as_ref().and_then(|p| p.reason.as_deref())
                            == Some("path_taken")
                    {
                        self.trace
                            .push("the conflict-copy name is already taken".into());
                        return Ok(());
                    }
                    return Err(format!("refused choice: {:?}", receipt.problem));
                }
                if let Some(w::snapshot::TextOrBlob::Text(s)) = discarded {
                    self.written.retain(|t| !s.contains(t));
                }
            }
        }
        settle(&mut self.peer, &mut self.holder);
        Ok(())
    }

    fn check(&mut self) -> Result<(), String> {
        let confirmed = records(&self.peer);
        if records(&self.holder) != confirmed {
            return Err("confirmed records differ".into());
        }
        let mut offered = confirmed
            .values()
            .map(|(_, doc)| doc.clone())
            .collect::<Vec<_>>();
        for node in [&mut self.holder, &mut self.peer] {
            let disk = files(node);
            let holds = node.r.list_holds(node.s).unwrap();
            let mut ids = BTreeSet::new();
            let mut held_paths = BTreeSet::new();
            for hold in &holds {
                if !ids.insert(hold.id) || !held_paths.insert(hold.path.as_str()) {
                    return Err(format!(
                        "device {} offers duplicate choices at {}: {holds:?}; records {confirmed:?}; files {disk:?}",
                        node.n, hold.path
                    ));
                }
                let local = disk
                    .get(&hold.path)
                    .map(|f| w::snapshot::TextOrBlob::Text(f.clone()));
                let current = confirmed.iter().find(|(_, (id, _))| id == &hold.id);
                let tombstone = node.r.store().tombstone(&hold.id).unwrap();
                // An existing conflict can survive agreement on deletion. The
                // empty side denotes an unlink only with indexed and physical
                // absence. A zero-byte document follows the content cases below.
                let both_deleted = local.is_none()
                    && node.r.store().disk_revision(&hold.path).is_none()
                    && current.is_none()
                    && tombstone.as_ref().is_some_and(|t| t.path == hold.path)
                    && hold.mine == w::snapshot::TextOrBlob::Text(String::new())
                    && hold.theirs.is_none();
                if both_deleted && !confirmed.contains_key(&hold.path) {
                    continue;
                }
                // A queued unlink that conflicts with a peer edit offers the
                // deletion against the current text on the original identity.
                // A stale index entry for a different, subsequently moved
                // file does not contradict physical absence and a logged unlink.
                if local.is_none()
                    && (node.r.store().disk_revision(&hold.path).is_none()
                        || node
                            .r
                            .store()
                            .disk_state(&hold.path)
                            .and_then(|row| row.id)
                            .is_some_and(|id| id != hold.id)
                            && node
                                .r
                                .store()
                                .conflicts(Some(&hold.id))
                                .unwrap()
                                .iter()
                                .any(|c| {
                                    c.conflict.lost
                                        == w::attachment_runtime_v1::ConflictValue::Legacy(
                                            w::entry::ConflictValue::Deleted,
                                        )
                                        && node
                                            .r
                                            .store()
                                            .local_receipt(&c.mutation)
                                            .unwrap()
                                            .is_some_and(|r| r.seq == Some(c.seq))
                                }))
                    && hold.mine == w::snapshot::TextOrBlob::Text(String::new())
                    && current.is_some_and(|(path, (_, doc))| {
                        path == &hold.path
                            && hold.theirs == Some(w::snapshot::TextOrBlob::Text(doc.clone()))
                    })
                {
                    continue;
                }
                // A save whose source disappeared can survive only in its queued
                // write. Verify that provenance independently of the offered text.
                if local.is_some()
                    && local != Some(hold.mine.clone())
                    && current.is_some_and(|(path, (_, doc))| {
                        path == &hold.path && disk.get(path) == Some(doc) && hold.theirs == local
                    })
                    && !disk.keys().any(|path| {
                        path != &hold.path
                            && node.r.store().disk_state(path).and_then(|row| row.id)
                                == Some(hold.id)
                    })
                {
                    let store = node.r.store();
                    let mut writes = store.pending(None, 64).unwrap();
                    for conflict in store.conflicts(Some(&hold.id)).unwrap() {
                        if let Some((seq, row)) = store
                            .own_retained(conflict.seq.saturating_sub(1), 1)
                            .unwrap()
                            .into_iter()
                            .next()
                            && seq == conflict.seq
                            && row.mutation.id == conflict.mutation
                        {
                            writes.push(row);
                        }
                    }
                    if writes.iter().any(|row| !row.submitted && row.mutation.source == w::intent::Source::External
                        && row.mutation.ops.iter().any(|op| matches!(op,
                            w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) if d.id == hold.id
                            && d.new.as_ref().is_some_and(|v| matches!((&v.doc,&hold.mine),
                                (Text::Inline(saved),w::snapshot::TextOrBlob::Text(mine)) if saved == mine)))))
                    {
                        if let w::snapshot::TextOrBlob::Text(text) = &hold.mine {
                            offered.push(text.clone());
                        }
                        continue;
                    }
                }
                if local.as_ref() != Some(&hold.mine) {
                    return Err(format!(
                        "device {} prompt for {} offers {:?} but disk has {:?}",
                        node.n, hold.path, hold.mine, local
                    ));
                }
                match (current, tombstone) {
                    // An original-identity conflict at its confirmed path offers
                    // the verified local file against the current confirmed bytes.
                    (Some((path, (_, doc))), None)
                        if path == &hold.path
                            && hold.theirs == Some(w::snapshot::TextOrBlob::Text(doc.clone())) => {}
                    // A deleted original offers the file against deletion. Its
                    // tombstone identifies the note that Keep mine can restore.
                    (None, Some(tomb)) if tomb.path == hold.path && hold.theirs.is_none() => {}
                    // A detached draft owns these bytes independently. No
                    // confirmed record or tombstone ever held its identity.
                    (None, None) if hold.base.is_none() && hold.theirs.is_none() => {}
                    _ => {
                        return Err(format!(
                            "device {} invalid ownership or offered text for choice {:?} at {}",
                            node.n, hold, hold.path
                        ));
                    }
                }
                for side in [Some(&hold.mine), hold.theirs.as_ref()]
                    .into_iter()
                    .flatten()
                {
                    if let w::snapshot::TextOrBlob::Text(s) = side {
                        offered.push(s.clone());
                    }
                }
            }
            for (path, (_, doc)) in &confirmed {
                if disk.get(path) != Some(doc) && !held_paths.contains(path.as_str()) {
                    return Err(format!(
                        "device {} lacks confirmed file {path}: actual {:?}, wanted {doc:?}",
                        node.n,
                        disk.get(path)
                    ));
                }
            }
            for path in disk.keys() {
                if !confirmed.contains_key(path) && !held_paths.contains(path.as_str()) {
                    return Err(format!("device {} has orphan file {path}", node.n));
                }
            }
        }
        for t in &self.written {
            if !offered.iter().any(|doc| doc.contains(t)) {
                return Err(format!("missing typed text {t}"));
            }
        }
        Ok(())
    }

    fn observe_until_settled(&mut self) {
        // A full scan first starts the missing-path and move windows. Observe
        // again *after* their deadline before checking the two physical files.
        for _ in 0..2 {
            self.holder.observe();
            self.holder.advance(3_001);
            self.peer.drive();
        }
        self.holder.observe();
        settle(&mut self.peer, &mut self.holder);
    }
}

#[path = "sequence_comparison.rs"]
mod comparison;

#[test]
fn releasing_a_room_file_waits_for_the_offline_header_save() {
    for answer in 0..3 {
        let mut pair = Pair::new(171);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        let edit = |peer| Step::Edit {
            peer,
            header: true,
            path: PATH.into(),
        };
        pair.step(Step::Report(PATH.into())).unwrap();
        pair.step(edit(true)).unwrap();
        pair.step(Step::Link(false)).unwrap();
        pair.step(Step::Rename {
            peer: true,
            from: PATH.into(),
            to: DEST.into(),
        })
        .unwrap();
        pair.step(Step::Join(PATH.into())).unwrap();
        pair.edit_index = Some(10);
        pair.step(edit(false)).unwrap();
        pair.step(Step::Release).unwrap();
        assert!(files(&pair.holder)[PATH].contains("token10z"));
        pair.step(Step::Delete {
            peer: true,
            path: DEST.into(),
        })
        .unwrap();
        pair.step(Step::Link(true)).unwrap();
        pair.step(Step::Leave).unwrap();
        pair.step(Step::Advance(310_000)).unwrap();
        pair.observe_until_settled();
        let choices = pair.holder.r.list_holds(pair.holder.s).unwrap();
        let hold = choices.iter().find(
            |h| matches!(&h.mine, w::snapshot::TextOrBlob::Text(s) if s.contains("token10z")),
        );
        assert!(
            hold.is_some() || files(&pair.holder).values().any(|v| v.contains("token10z")),
            "lost the offline header: {choices:?}"
        );
        if let Some(h) = hold {
            pair.step(Step::Answer(false, h.id, answer)).unwrap();
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}
