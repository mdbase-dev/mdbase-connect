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
    SaveBuffer {
        path: String,
        doc: String,
    },
    Report(String),
    Release,
    Join(String),
    Leave,
    Advance(u64),
    Restart,
    Link(bool),
    RefuseMove,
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
            Self::SaveBuffer { path, doc } => {
                write!(f, "holder saves buffer ")?;
                for byte in doc.as_bytes() {
                    write!(f, "{byte:02x}")?;
                }
                write!(f, " {path}")
            }
            Self::Report(path) => write!(f, "editor reports {path} clean"),
            Self::Release => write!(f, "editor releases its path"),
            Self::Join(path) => write!(f, "editor joins the room at {path}"),
            Self::Leave => write!(f, "editor leaves the room"),
            Self::Advance(ms) => write!(f, "advance {ms} ms and scan"),
            Self::Restart => write!(f, "restart holder"),
            Self::Link(v) => write!(f, "holder goes {}", if *v { "online" } else { "offline" }),
            Self::RefuseMove => write!(f, "reconnect with the pending move refused"),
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

pub(super) fn check_room_owners(node: &Node, step: usize, action: &str) {
    check_room_owners_after_move(node, step, action, |_, _, _| false);
}

pub(super) fn check_room_owners_after_move(
    node: &Node,
    step: usize,
    action: &str,
    verified: impl Fn(&str, &str, B16) -> bool,
) {
    let rows = node.r.store().editor_writes().unwrap();
    let pending_move = |path: &str, id, allow_source| {
        node.r.store().pending(None, 100).unwrap().iter().any(|p| {
            let [w::attachment_runtime_v1::Op::Legacy(Op::Document(d))] = p.mutation.ops.as_slice()
            else {
                return false;
            };
            let (Some(from), Some(to)) = (&d.base, &d.new) else {
                return false;
            };
            if p.mutation.source != w::intent::Source::External
                || d.id != id
                || from.path == to.path
            {
                return false;
            }
            let assigned = p
                .effects
                .iter()
                .find_map(|e| match e {
                    w::entry::Effect::PutRecord(r) if r.id == id => Some(&r.path),
                    _ => None,
                })
                .unwrap_or(&to.path);
            ((allow_source && from.path == path) || assigned == path)
                && verified(&from.path, &to.path, id)
        })
    };
    for (path, id) in node.r.testing_claimed_rooms() {
        assert!(
            rows.iter()
                .any(|r| r.path == path && r.room_file.as_ref().is_some_and(|h| h.record == id))
                || pending_move(&path, id, true),
            "step {step} ({action}): joined holder of {id:?} claims {path} without a binding"
        );
    }
    for row in rows {
        let Some(room) = row.room_file else { continue };
        let owner = node
            .r
            .store()
            .record_at(&mdbn_core::paths::path_key(&row.path))
            .unwrap();
        let pending_move = pending_move(&row.path, room.record, false);
        if owner == Some(room.record) || pending_move {
            continue;
        }
        let base = node.r.store().editor_file_base(&row.path).unwrap();
        let store = node.r.store();
        // A missing or appeared entry itself schedules the next recheck or
        // move-window expiry. A separate room reservation need not be armed.
        let watcher_deadline =
            store.testing_waits_for_move(&row.path) && store.next_wakeup().is_some();
        let waiting = watcher_deadline || node.r.testing_awaiting_room_move(&row.path);
        let reserved = node.r.testing_room_deadline(&row.path);
        assert!(
            (owner.is_none() && waiting && (reserved || watcher_deadline))
                || (reserved
                    && (row.disk.is_none()
                        || (owner.is_none()
                            && matches!(
                                base,
                                r::store::FileBase::Absent | r::store::FileBase::Unverified
                            )))),
            "step {step} ({action}): {:?} retains {} (owner {owner:?}, file {base:?}, watcher {waiting}, reservation {reserved})",
            room.record,
            row.path
        );
    }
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

pub(super) fn physical_file(node: &Node, path: &str) -> Option<mdbn_store_file::platform::FileId> {
    match run_ready(
        &Timers::default(),
        node.r.store().platform().stat(&rp(path)),
    )
    .unwrap()
    {
        Ok(stat) => stat.id,
        Err(e) if e.kind == mdbn_store_file::platform::FsErrorKind::NotFound => None,
        Err(e) => panic!("stat {path}: {e:?}"),
    }
}

struct RemovedSource {
    /// Identity of the indexed file physically replaced by this rename.
    replaced: Option<B16>,
    verified_owner: Option<B16>,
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
    audit: Option<comparison::StepAudit>,
    offline_answer_mutations: BTreeSet<B16>,
    fresh: u8,
    trace: Vec<String>,
    edit_index: Option<usize>,
    written: BTreeSet<String>,
    // Local sources that the watcher has not finished correlating. A native
    // ID and a byte match can name different sources in this window on main.
    removed_sources: BTreeMap<String, RemovedSource>,
    // Only physical renames made by this holder can move an indexed file here.
    renamed_from_index: BTreeMap<String, (mdbn_store_file::platform::FileId, B16)>,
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
            audit: None,
            offline_answer_mutations: BTreeSet::new(),
            fresh: 32,
            trace: vec![],
            edit_index: None,
            written: BTreeSet::new(),
            removed_sources: BTreeMap::new(),
            renamed_from_index: BTreeMap::new(),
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
        if let Some(audit) = &mut self.audit {
            audit.restarted(self.holder.n);
            audit.unlinked_claim = None;
            audit.joined.clear();
            audit.binding = None;
        }
        self.online = true;
        self.trace.push("Restart holder".into());
        self.check_room_owners();
        self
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

    fn check_room_owners(&mut self) {
        if let Some(mut audit) = self.audit.take() {
            audit.check(self);
            self.audit = Some(audit);
        }
        for node in [&self.holder, &self.peer] {
            check_room_owners_after_move(
                node,
                self.trace.len(),
                self.trace.last().map_or("initial", String::as_str),
                |from, to, id| {
                    node.n == self.holder.n
                        && self.removed_sources.get(from).is_some_and(|source| {
                            source.verified_owner == Some(id)
                                && source.rename.as_ref().is_some_and(|(dest, _)| dest == to)
                        })
                },
            );
        }
    }

    fn step(&mut self, step: Step) -> Result<(), String> {
        let result = self.step_checking_destination(step, None);
        self.check_room_owners();
        result
    }

    fn step_checking_destination(
        &mut self,
        step: Step,
        expected_path: Option<&str>,
    ) -> Result<(), String> {
        let index = self.edit_index.take().unwrap_or(self.trace.len());
        let tag = format!("token{index:02}z");
        if let Some(mut audit) = self.audit.take() {
            audit.record_input(self, &step, &tag);
            self.audit = Some(audit);
        }
        let p = &mut self.peer;
        let h = &mut self.holder;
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
                    let indexed = h.r.store().disk_state(&from);
                    let id = indexed.as_ref().and_then(|row| row.id);
                    let physical = physical_file(h, &from);
                    let prior = self.renamed_from_index.remove(&from);
                    self.renamed_from_index.remove(&to);
                    let verified_owner = physical.and_then(|file| {
                        prior
                            .filter(|(previous, _)| *previous == file)
                            .map(|(_, owner)| owner)
                            .or_else(|| indexed.filter(|row| row.file_id == Some(file))?.id)
                    });
                    if let (Some(file), Some(owner)) = (physical, verified_owner) {
                        self.renamed_from_index.insert(to.clone(), (file, owner));
                    }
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
                            verified_owner,
                            text,
                            physical,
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
                            verified_owner: None,
                            text: old,
                            physical: None,
                            rename: None,
                        },
                    );
                    self.renamed_from_index.remove(&path);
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
            Step::SaveBuffer { path, doc } => {
                self.written.insert(tag);
                let file = h.dir.join("vault").join(path);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(file, doc).unwrap();
                h.observe();
            }
            Step::Report(path) => {
                let doc = files(h)[&path].clone();
                h.r.fence_report(h.s, vec![claim(&path, false, &doc)])
                    .map_err(|e| format!("{e:?}"))?;
                if let Some(audit) = &mut self.audit {
                    audit.unlinked_claim = None;
                }
                self.claim = Some(path);
            }
            Step::Release => {
                h.r.fence_report(h.s, vec![])
                    .map_err(|e| format!("{e:?}"))?;
                if let Some(audit) = &mut self.audit {
                    audit.unlinked_claim = None;
                }
                self.claim = None;
            }
            Step::Join(path) => {
                if let Some((id, _)) = records(h).get(&path)
                    && h.r.room_join(h.s, *id).is_ok()
                {
                    self.room = Some(*id);
                    if let Some(audit) = &mut self.audit {
                        audit.joined.insert(*id);
                    }
                }
            }
            Step::Leave => {
                if let Some(id) = self.room.take() {
                    h.r.room_leave(h.s, id).map_err(|e| format!("{e:?}"))?;
                    if let Some(audit) = &mut self.audit {
                        audit.joined.remove(&id);
                    }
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
            Step::RefuseMove => {
                h.log.faults.offline = false;
                self.online = true;
                h.log.faults.item_bytes_limit = Some(1);
                h.r.on_log_push(LogPush::Reconnected);
                settle(p, h);
                h.log.faults.item_bytes_limit = None;
            }
            Step::Snapshot => {
                p.r.build_snapshot_now().map_err(|e| format!("{e:?}"))?;
                p.drive();
                self.svc.compact(&COL, p.r.head().seq);
                // The fake transport keeps offline pushes queued. Drop the missed
                // entries so reconnect actually reads past the compacted prefix.
                h.log.faults.offline = false;
                let _ = h.log.poll_pushes();
                h.log.faults.offline = !self.online;
                if self.online {
                    h.r.on_log_push(LogPush::Reconnected);
                }
            }
            Step::Dismiss(id, mutation) => {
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
                if let Some(path) = expected_path {
                    let pending = node
                        .r
                        .store()
                        .pending_get(&receipt.mutation)
                        .unwrap()
                        .unwrap();
                    assert!(
                        pending.mutation.ops.iter().any(|op| matches!(op,
                            w::attachment_runtime_v1::Op::Legacy(Op::Document(d))
                                if d.id == id && d.new.as_ref().is_some_and(|v| v.path == path)
                        )),
                        "expected document at {path}: {:?}",
                        pending.mutation.ops
                    );
                }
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
                if !peer && !self.online && receipt.state == w::client::ReceiptState::Pending {
                    self.offline_answer_mutations.insert(receipt.mutation);
                }
                if let Some(w::snapshot::TextOrBlob::Text(s)) = discarded {
                    self.written.retain(|t| !s.contains(t));
                }
            }
        }
        settle(&mut self.peer, &mut self.holder);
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
        self.check_room_owners();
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
