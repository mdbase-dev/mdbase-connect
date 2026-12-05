//! Comparative explorer. A reference run emits literal operations for each seed.
//! Replay uses those same paths even if a different build has different choices.
use super::*;
use std::collections::BTreeSet;

#[derive(Default)]
struct Evidence {
    confirmed: BTreeMap<B16, BTreeSet<String>>,
    deletes: BTreeSet<B16>,
    problems: BTreeSet<String>,
    moved_conflict: Option<(B16, ConflictRename)>,
    removed_files: BTreeSet<(u8, String, String)>,
    // A physical unlink or rename over an occupied note already discarded
    // this exact version on the holder. Its still-confirmed replica is the
    // same copy while the watcher delivers that deletion.
    retired_documents: BTreeSet<(B16, String)>,
}

impl Evidence {
    fn observe_republished_files(&mut self, pair: &Pair) {
        // Publication can restore a discarded version, making it an independent
        // surviving source again. Check the holder's own file before a later act.
        if !self.retired_documents.is_empty() {
            let disk = files(&pair.holder);
            for (path, doc) in disk {
                if let Some(owner) = pair
                    .holder
                    .r
                    .store()
                    .disk_state(&path)
                    .and_then(|row| row.id)
                {
                    self.retired_documents.remove(&(owner, doc));
                }
            }
        }
    }

    fn remember_records(&mut self, pair: &Pair) {
        for node in [&pair.peer, &pair.holder] {
            for (id, doc) in records(node).into_values() {
                self.confirmed.entry(id).or_default().insert(doc);
            }
        }
    }
}

// Input-derived ownership survives the loss of a row, claim or membership in the replica.
#[derive(Default)]
pub(super) struct StepAudit {
    pub(super) joined: BTreeSet<B16>,
    pub(super) binding: Option<(B16, String)>,
    pub(super) unlinked_claim: Option<String>,
    origins: BTreeMap<String, B16>,
    carried: Option<(B16, String)>,
    offline_deletions: BTreeMap<B16, u64>,
    snapshots_seen: u64,
    reservations: BTreeMap<(u8, B16, String), i64>,
    findings: BTreeSet<String>,
}

impl StepAudit {
    pub(super) fn record_input(&mut self, pair: &Pair, step: &Step, token: &str) {
        let owner = match step {
            Step::Edit {
                peer: true, path, ..
            } => records(&pair.peer).get(path).map(|r| r.0),
            Step::Edit {
                peer: false, path, ..
            }
            | Step::SaveBuffer { path, .. } => {
                let claimed = self.binding.as_ref().filter(|(_, p)| p == path);
                claimed
                    .map(|(id, _)| *id)
                    .or_else(|| physical_owner(pair, path))
            }
            Step::Delete { peer: false, path } => {
                if self.binding.as_ref().is_some_and(|(id, source)| {
                    source == path && physical_owner(pair, source) == Some(*id)
                }) {
                    self.unlinked_claim = Some(path.clone());
                }
                None
            }
            Step::Rename {
                peer: false,
                from,
                to,
            } => {
                if let Some((id, path)) = &self.binding
                    && from == path
                    && physical_owner(pair, from) == Some(*id)
                {
                    self.carried = Some((*id, to.clone()));
                }
                None
            }
            _ => None,
        };
        if let Some(id) = owner {
            self.origins.insert(token.to_owned(), id);
        }
    }

    pub(super) fn restarted(&mut self, device: u8) {
        self.reservations
            .retain(|(owner, _, _), _| *owner != device);
    }

    pub(super) fn check(&mut self, pair: &Pair) {
        let step = pair.trace.len();
        let action = pair.trace.last().map(String::as_str).unwrap_or("initial");
        let holder = &pair.holder;
        let confirmed = records(holder);
        // A missed deletion ends membership as soon as its entry is delivered,
        // even if a following capture restores the note in the same catch-up.
        if !pair.online {
            for id in &self.joined {
                if let Some(tomb) = pair.peer.r.store().tombstone(id).unwrap()
                    && tomb.seq > holder.r.head().seq
                {
                    self.offline_deletions.insert(*id, tomb.seq);
                }
            }
        }
        let new_snapshot = self.snapshots_seen != holder.r.stats.snapshots_installed;
        self.snapshots_seen = holder.r.stats.snapshots_installed;
        self.offline_deletions.retain(|id, seq| {
            if *seq > holder.r.head().seq {
                return true;
            }
            if !new_snapshot {
                self.joined.remove(id);
            }
            false
        });
        self.joined
            .retain(|id| confirmed.values().any(|r| r.0 == *id));
        // Only the test's explicit unlink followed by a verified disappearance
        // ends this binding. It leaves membership alone. Check the replica's
        // claim and row independently of those inputs.
        if let Some((_, path)) = &self.binding
            && self.unlinked_claim.as_ref() == Some(path)
            && holder.r.store().disk_state(path).is_none()
            && !holder.dir.join("vault").join(path).exists()
        {
            assert!(
                !holder.r.testing_file_claim(holder.s, path),
                "step {step} ({action}) kept claim on {path}"
            );
            assert!(
                !has_room_file(holder, path),
                "step {step} ({action}) kept room row at {path}"
            );
            self.binding = None;
        }
        if let Some((id, source)) = &self.binding
            && let Some((carried, dest)) = &self.carried
            && id == carried
            && holder.r.store().disk_state(source).is_none()
            && holder
                .r
                .store()
                .disk_state(dest)
                .is_some_and(|d| d.id == Some(*id))
            && pair.claim.as_ref() == Some(source)
            && confirmed.get(dest).is_some_and(|r| r.0 == *id)
            && !holder.dir.join("vault").join(source).exists()
        {
            // The session reported the source alone. Once its physical move
            // has settled at the confirmed destination neither name is claimed.
            assert!(!holder.r.testing_file_claim(holder.s, source));
            assert!(!holder.r.testing_file_claim(holder.s, dest));
            self.binding = None;
        }
        if let Some((id, source)) = &self.binding {
            let displaced = confirmed.get(source).is_some_and(|r| r.0 != *id);
            // A move ends the source claim. Retirement at its destination can end
            // membership only if the session reported a claim there.
            let refused = self.carried.as_ref().is_some_and(|(m,dest)|
                m == id && pair.claim.as_ref() == Some(dest) && confirmed.get(dest).is_none_or(|r| r.0 != *id) &&
                holder.r.store().pending(None,100).unwrap().iter().all(|p| !matches!(p.mutation.ops.as_slice(),
                    [w::attachment_runtime_v1::Op::Legacy(Op::Document(d))] if d.id == *id && d.new.as_ref().is_some_and(|v|v.path == *dest))) &&
                action == "reconnect with the pending move refused");
            let moved_to = confirmed.iter().find(|(p, (n, _))| n == id && *p != source);
            let handed_off = moved_to.is_some()
                && holder.r.store().hold(id).unwrap().is_some_and(|h| {
                    h.reason == w::client::HoldReason::Conflict
                        && h.path == *source
                        && files(holder)
                            .get(source)
                            .is_some_and(|file| text(Some(&h.mine)) == Some(file))
                });
            if pair.claim.as_ref() == Some(source) && (displaced || refused || handed_off) {
                self.joined.remove(id);
                self.binding = None;
            } else if let Some((current, _)) = moved_to
                && self.carried.as_ref().is_none_or(|(n, _)| n != id)
                && !holder.dir.join("vault").join(source).exists()
                && physical_owner(pair, current) == Some(*id)
            {
                // The clean file followed X. Reusing the empty source later
                // cannot end membership on X.
                self.binding = None;
            }
        }
        if let Some(path) = &pair.claim
            && holder.r.testing_file_claim(holder.s, path)
            && self.unlinked_claim.as_ref() != Some(path)
            && let Some((id, _)) = confirmed.get(path)
            && self.joined.contains(id)
        {
            self.binding = Some((*id, path.clone()));
        }
        if self.binding.as_ref().is_some_and(|(id, path)| {
            !self.joined.contains(id) || pair.claim.as_ref() != Some(path)
        }) {
            self.binding = None;
        }
        let previous = std::mem::take(&mut self.reservations);
        for node in [&pair.holder, &pair.peer] {
            let actual = node.r.testing_session_rooms(node.s);
            let expected = if node.n == pair.holder.n {
                self.joined.clone()
            } else {
                BTreeSet::new()
            };
            if actual != expected {
                self.findings.insert(format!("step {step} ({action}), membership on device {} expected {expected:?}, got {actual:?}",node.n));
            }
            for row in node.r.store().editor_writes().unwrap() {
                let Some(history) = row.room_file else {
                    continue;
                };
                let key = mdbn_core::paths::path_key(&row.path);
                if row.disk.is_none()
                    && node.r.store().record_at(&key).unwrap() != Some(history.record)
                    && let Some(until) = node.r.testing_room_expiry(&row.path)
                {
                    let reservation = (node.n, history.record, key);
                    if let Some(first) = previous.get(&reservation) {
                        assert!(
                            until <= *first,
                            "step {step} ({action}), reservation for {reservation:?} advanced from {first} to {until} without a restart"
                        );
                    }
                    self.reservations.insert(reservation, until);
                }
            }
            let physical = files(node);
            // Start from the index so an entirely missing choice is visible.
            for (path, indexed) in node.r.store().disk_paths() {
                let Some(id) = node.r.store().disk_state(&path).and_then(|d| d.id) else {
                    continue;
                };
                // A later physical save or unlink has yet to earn this credit.
                let Some(file) = physical
                    .get(&path)
                    .filter(|file| revision(file.as_bytes()) == indexed)
                else {
                    continue;
                };
                let record = node.r.store().record(&id).unwrap();
                let key = mdbn_core::paths::path_key(&path);
                if record
                    .as_ref()
                    .is_some_and(|r| mdbn_core::paths::path_key(&r.path) == key || &r.doc == file)
                {
                    continue;
                }
                let choice = node.r.store().hold(&id).unwrap();
                let mine = choice
                    .as_ref()
                    .filter(|h| mdbn_core::paths::path_key(&h.path) == key)
                    .and_then(|h| text(Some(&h.mine)));
                if mine != Some(file.as_str())
                    && !pair.pending_answer_accounts_for(node, id, &path, file)
                {
                    self.findings.insert(format!(
                        "step {step} ({action}), indexed bytes for {} at {path} lack the matching offer or confirmed text on device {} (file {}, mine {:?})",
                        id.to_hex(), node.n, indexed.to_hex(), mine.map(|text| revision(text.as_bytes()).to_hex()),
                    ));
                }
            }
            for hold in node.r.store().holds().unwrap() {
                if let Some(mine) = text(Some(&hold.mine))
                    && physical.get(&hold.path).is_some_and(|file| file == mine)
                {
                    let indexed = node.r.store().disk_state(&hold.path);
                    let credited = indexed.as_ref().and_then(|row| row.id);
                    let accounted = credited.is_none_or(|id| {
                        id == hold.id || node.r.store().record(&id).unwrap().is_none()
                    });
                    if !accounted
                        || indexed.as_ref().map(|row| row.rev) != Some(revision(mine.as_bytes()))
                    {
                        self.findings.insert(format!(
                            "step {step} ({action}), draft on {} at {} has index {:?} on device {}",
                            hold.id.to_hex(),
                            hold.path,
                            indexed.map(|r| (r.id, r.rev)),
                            node.n
                        ));
                    }
                }

                for (side, doc) in [
                    ("base", text(hold.base.as_ref())),
                    ("mine", text(Some(&hold.mine))),
                    ("theirs", text(hold.theirs.as_ref())),
                ] {
                    if let Some(doc) = doc {
                        for (token, owner) in &self.origins {
                            if *owner != hold.id && doc.contains(token) {
                                self.findings.insert(format!("step {step} ({action}), {side} on {} offers {token} from {} on device {}",hold.id.to_hex(),owner.to_hex(),node.n));
                            }
                        }
                    }
                }
            }
        }
    }
}

// The ordinary conflict has to exist before the physical rename. An orphan
// discovered at the end of a run alone says nothing about how it arose.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ConflictRename {
    from: String,
    to: String,
    mine: String,
}

impl ConflictRename {
    fn at_move(pair: &mut Pair, from: &str, to: &str) -> Option<(B16, Self)> {
        let node = &mut pair.holder;
        let confirmed = records(node);
        let (id, theirs) = confirmed.get(from)?;
        let h = node.r.store().hold(id).unwrap()?;
        match h.reason {
            w::client::HoldReason::Conflict if text(h.base.as_ref()).is_some() => {}
            w::client::HoldReason::UnknownProvenance if h.base.is_none() => {}
            _ => return None,
        }
        if h.path != from
            || text(h.theirs.as_ref()) != Some(theirs)
            || confirmed.contains_key(to)
            || has_room_file(node, from)
        {
            return None;
        }
        let disk = files(node);
        let mine = disk.get(from)?;
        let displayed = node.r.list_holds(node.s).unwrap();
        if !displayed.contains(&h)
            || mine == theirs
            || text(Some(&h.mine)) != Some(mine)
            || disk.contains_key(to)
            || displayed.iter().any(|h| h.path == to)
        {
            return None;
        }
        Some((
            *id,
            Self {
                from: from.into(),
                to: to.into(),
                mine: mine.clone(),
            },
        ))
    }
}

fn visible_choices(pair: &mut Pair) -> Vec<(bool, w::client::Hold)> {
    let mut result = Vec::new();
    for (peer, node) in [(false, &mut pair.holder), (true, &mut pair.peer)] {
        for h in node.r.list_holds(node.s).unwrap() {
            result.push((peer, h));
        }
    }
    result
}

fn text(side: Option<&w::snapshot::TextOrBlob>) -> Option<&str> {
    match side {
        Some(w::snapshot::TextOrBlob::Text(s)) => Some(s),
        _ => None,
    }
}

// A choice can still name a draft’s old filename between the physical
// rename and the watcher’s next scan. Follow only witnessed moves of
// that same file when accounting for an explicit delete.
fn moved_choice_file<'a>(
    pair: &'a Pair,
    ev: &Evidence,
    disk: &'a BTreeMap<String, String>,
    hold: &w::client::Hold,
) -> Option<&'a str> {
    if disk.contains_key(&hold.path) {
        return None;
    }
    if (hold.base.is_some() || hold.theirs.is_some())
        && !ev.moved_conflict.as_ref().is_some_and(|(id, seen)| {
            *id == hold.id
                && seen.from == hold.path
                && text(Some(&hold.mine)) == Some(seen.mine.as_str())
        })
    {
        return None;
    }
    let source = pair.removed_sources.get(&hold.path)?;
    if text(Some(&hold.mine)) != Some(source.text.as_str()) {
        return None;
    }
    pair.renamed_file(source, disk).map(|(path, _)| path)
}

// Let the native watcher settle against the exact index and physical files at
// the answer. Its private clock and in-memory disk rows leave the live pair's
// pending observations and timers alone.
fn observed_move_owner(node: &Node, destination: &str) -> Option<B16> {
    use mdbn_store_file::diskdb::{DiskDb, Kind, MemDiskDb};

    let live = node.r.store();
    let mut index = MemDiskDb::default();
    let rows = live.disk_paths().into_iter().map(|(path, _)| {
        let row = live.disk_state(&path).unwrap();
        (Kind::Disk, path.into_bytes(), Some(row.to_bytes()))
    });
    index.apply(rows.collect()).unwrap();
    let clock = Now(Rc::new(Cell::new(node.now.0.get())));
    let config = mdbn_store_file::Config::default();
    let window = config.move_window_ms;
    let mut watcher = FileStore::open(
        live.platform().clone(),
        MemStore::new(),
        index,
        Box::new(clock.clone()),
        config,
    )
    .unwrap();
    let mut reports = watcher.observe(None).unwrap();
    clock.0.set(clock.0.get() + window + 1);
    reports.extend(watcher.observe(None).unwrap());
    let moved = reports
        .iter()
        .find(|o| o.path == destination && o.moved_from.is_some())?;
    live.disk_state(moved.moved_from.as_deref()?)?.id
}

fn is_note_file(
    node: &Node,
    renamed: &BTreeMap<String, (mdbn_store_file::platform::FileId, B16)>,
    path: &str,
    id: B16,
) -> bool {
    let Some(file) = physical_file(node, path) else {
        return false;
    };
    let witnessed_move = node.n == 2 && renamed.get(path) == Some(&(file, id));
    witnessed_move
        || node
            .r
            .store()
            .disk_state(path)
            .is_some_and(|r| r.file_id == Some(file) && r.id == Some(id))
        || observed_move_owner(node, path) == Some(id)
}

// A moved file belongs to the answered note only with evidence of ownership.
fn discarded_mine_file(
    pair: &Pair,
    answered: &Node,
    evidence: &Evidence,
    hold: &w::client::Hold,
) -> Option<String> {
    let mine = text(Some(&hold.mine))?;
    let (headers, bodies) = confirmed_parts(evidence, hold.id, &hold.path, mine);
    let holder_files = files(answered);
    let mut candidates = holder_files.iter().filter(|(path, doc)| {
        if path.as_str() == hold.path {
            let native = physical_file(answered, path);
            let moved = pair
                .renamed_from_index
                .get(path.as_str())
                .filter(|(file, _)| answered.n == pair.holder.n && Some(*file) == native)
                .map(|(_, owner)| *owner);
            let indexed = answered
                .r
                .store()
                .disk_state(path)
                .filter(|row| native.is_some() && row.file_id == native)
                .and_then(|row| row.id);
            return doc.as_str() == mine
                && indexed.into_iter().chain(moved).all(|owner| {
                    owner == hold.id
                        || [&pair.peer, &pair.holder]
                            .iter()
                            .all(|node| node.r.store().record(&owner).unwrap().is_none())
                });
        }
        let (header, body) = document_parts(path, doc);
        headers.contains(header)
            && bodies.contains(body)
            && is_note_file(answered, &pair.renamed_from_index, path, hold.id)
    });
    let (path, file) = candidates.next()?;
    if candidates.next().is_some() || holder_files.iter().any(|(p, doc)| p != path && doc == file) {
        return None;
    }
    for node in [&pair.peer, &pair.holder] {
        if records(node)
            .values()
            .any(|(id, doc)| *id != hold.id && doc == file)
            || node.r.store().holds().unwrap().iter().any(|h| {
                text(h.theirs.as_ref()) == Some(file)
                    || (node.n != answered.n || h.id != hold.id)
                        && text(Some(&h.mine)) == Some(file)
            })
            || (node.n != answered.n
                && files(node).iter().any(|(p, doc)| {
                    doc == file && !is_note_file(node, &pair.renamed_from_index, p, hold.id)
                }))
        {
            return None;
        }
    }
    Some(path.clone())
}

// The peer's copy of the same note is not a second local choice. A different
// identity, a different physical path, or a selected side still owns its words.
fn protected_words(
    pair: &mut Pair,
    ev: &Evidence,
    id: Option<B16>,
    (device, displayed): (u8, Option<&str>),
    overwritten: Option<&str>,
    selected: &[&str],
    discarded_file: Option<&str>,
) -> BTreeSet<String> {
    let mut texts: Vec<String> = selected.iter().map(|s| s.to_string()).collect();
    let displaced = discarded_file
        .filter(|_| device == pair.holder.n)
        .and_then(|path| {
            let disk = files(&pair.holder);
            pair.holder
                .r
                .list_holds(pair.holder.s)
                .unwrap()
                .iter()
                .find_map(|h| (moved_choice_file(pair, ev, &disk, h) == Some(path)).then_some(h.id))
        });
    let peer_device = pair.peer.n;
    for node in [&mut pair.holder, &mut pair.peer] {
        let rows = records(node);
        for (owner, doc) in rows.values() {
            if Some(*owner) != id && !ev.retired_documents.contains(&(*owner, doc.clone())) {
                texts.push(doc.clone());
            }
        }
        let disk = files(node);
        for (p, doc) in &disk {
            if node.n == device && displayed == Some(p.as_str()) {
                if discarded_file != displayed {
                    texts.push(doc.clone());
                }
                continue;
            }
            if (Some(p.as_str()) != overwritten || node.n != device)
                && !(node.n == device && discarded_file == Some(p.as_str()))
                && !(id.is_some()
                    && rows
                        .get(p)
                        .is_some_and(|(owner, confirmed)| Some(*owner) == id && confirmed == doc)
                    && id.is_some_and(|id| is_note_file(node, &pair.renamed_from_index, p, id)))
                && !(node.n == peer_device
                    && rows.get(p).is_some_and(|(owner, confirmed)| {
                        confirmed == doc
                            && is_note_file(node, &pair.renamed_from_index, p, *owner)
                            && ev.retired_documents.contains(&(*owner, doc.clone()))
                    }))
            {
                texts.push(doc.clone());
            }
        }
        for h in node.r.list_holds(node.s).unwrap() {
            if Some(h.id) != id {
                if let Some(theirs) = text(h.theirs.as_ref()) {
                    texts.push(theirs.to_owned());
                }
                if let Some(mine) = text(Some(&h.mine)) {
                    let verified_unlink = node.n != peer_device
                        && node.n == device
                        && discarded_file == Some(h.path.as_str())
                        && disk.get(&h.path).is_some_and(|doc| doc == mine);
                    // A watcher's prompt may still display the exact file the
                    // person has just unlinked, or removed one step earlier.
                    let discarded_draft = node.n != peer_device && displaced == Some(h.id);
                    if !discarded_draft
                        && !verified_unlink
                        && (disk.contains_key(&h.path)
                            || !ev.removed_files.contains(&(
                                node.n,
                                h.path.clone(),
                                mine.to_owned(),
                            )))
                    {
                        texts.push(mine.to_owned());
                    }
                }
            }
        }
    }
    pair.written
        .iter()
        .filter(|word| texts.iter().any(|s| s.contains(word.as_str())))
        .cloned()
        .collect()
}

fn action_name(step: &Step) -> String {
    match step {
        Step::Dismiss(_, mutation) => format!("{step} for {}", mutation.to_hex()),
        _ => step.to_string(),
    }
}

fn unavailable_answer(error: &str) -> bool {
    ["path_taken", "path_conflict", "PathTaken"]
        .iter()
        .any(|s| error.contains(s))
}

fn ordinary_actions(pair: &mut Pair, preferred: usize, replay: bool) -> Vec<Step> {
    let confirmed = records(&pair.peer);
    let physical = files(&pair.holder);
    let mut steps = vec![
        Step::Restart,
        Step::Link(!pair.online),
        Step::Snapshot,
        Step::Advance(310_000),
        Step::Advance(3_001),
    ];
    if !pair.online && pair.holder.r.store().pending(None, 100).unwrap().iter().any(|p| {
        !p.submitted && matches!(p.mutation.ops.as_slice(), [w::attachment_runtime_v1::Op::Legacy(Op::Document(d))]
            if matches!((&d.base, &d.new), (Some(a), Some(b)) if a.path != b.path))
    }) {
        steps.push(Step::RefuseMove);
    }
    for name in NAMES {
        if !confirmed.contains_key(name) && confirmed.len() < 3 {
            steps.push(Step::Create(name.into()));
        }
    }
    for peer in [true, false] {
        let docs: BTreeMap<&String, &String> = if peer {
            confirmed.iter().map(|(p, (_, s))| (p, s)).collect()
        } else {
            physical.iter().collect()
        };
        for (path, doc) in &docs {
            for header in [true, false] {
                if &edited_note(doc, header, pair.trace.len()) != *doc {
                    steps.push(Step::Edit {
                        peer,
                        header,
                        path: (*path).clone(),
                    });
                }
            }
            steps.push(Step::Delete {
                peer,
                path: (*path).clone(),
            });
            for name in NAMES {
                if name != path.as_str()
                    && (replay && !peer || !docs.contains_key(&name.to_string()))
                {
                    steps.push(Step::Rename {
                        peer,
                        from: (*path).clone(),
                        to: name.into(),
                    });
                }
            }
        }
    }
    for (dev, h) in visible_choices(pair) {
        steps.push(Step::Answer(dev, h.id, preferred));
    }
    for conflict in pair.peer.r.store().conflicts(None).unwrap() {
        steps.push(Step::Dismiss(conflict.conflict.id, conflict.mutation));
    }
    steps
}

// A move may be visible to the person before its destination is indexed.
fn physical_owner(pair: &Pair, path: &str) -> Option<B16> {
    let holder = &pair.holder;
    let file = physical_file(holder, path)?;
    if let Some((_, id)) = pair
        .renamed_from_index
        .get(path)
        .filter(|(f, _)| *f == file)
    {
        return Some(*id);
    }
    holder
        .r
        .store()
        .disk_state(path)
        .filter(|row| row.file_id == Some(file))
        .and_then(|row| row.id)
        .or_else(|| {
            pair.removed_sources.values().find_map(|source| {
                let (to, id) = source.rename.as_ref()?;
                (to == path && source.physical == Some(file))
                    .then_some(*id)
                    .flatten()
            })
        })
        .or_else(|| observed_move_owner(holder, path))
}

// The header includes every byte preceding the body, including delimiters.
fn document_parts<'a>(path: &str, doc: &'a str) -> (&'a str, &'a str) {
    let body_len = mdbn_core::doc::Document::parse_at(path, doc).body().len();
    doc.split_at(doc.len() - body_len)
}

fn confirmed_parts<'a>(
    evidence: &'a Evidence,
    id: B16,
    record_path: &str,
    included: &'a str,
) -> (BTreeSet<&'a str>, BTreeSet<&'a str>) {
    let mut headers = BTreeSet::new();
    let mut bodies = BTreeSet::new();
    for doc in evidence
        .confirmed
        .get(&id)
        .into_iter()
        .flatten()
        .map(String::as_str)
        .chain([included])
    {
        let (header, body) = document_parts(record_path, doc);
        headers.insert(header);
        bodies.insert(body);
    }
    (headers, bodies)
}

// An explicit delete discards the indexed note's file if both exact parts
// were confirmed for this identity. Other files and notes still own their text.
fn protected_after_peer_delete(
    pair: &mut Pair,
    evidence: &Evidence,
    id: B16,
    record_path: &str,
    confirmed: &str,
) -> BTreeSet<String> {
    let (headers, bodies) = confirmed_parts(evidence, id, record_path, confirmed);
    let mut kept = Vec::new();
    for node in [&mut pair.holder, &mut pair.peer] {
        for (owner, doc) in records(node).into_values() {
            if owner != id {
                kept.push(doc);
            }
        }
        for (path, file) in files(node) {
            let (header, body) = document_parts(&path, &file);
            let discarded = headers.contains(header)
                && bodies.contains(body)
                && is_note_file(node, &pair.renamed_from_index, &path, id);
            if !discarded {
                kept.push(file);
            }
        }
        for hold in node.r.list_holds(node.s).unwrap() {
            if hold.id == id {
                continue;
            }
            for side in [Some(&hold.mine), hold.theirs.as_ref()] {
                if let Some(doc) = text(side) {
                    kept.push(doc.to_owned());
                }
            }
        }
    }
    pair.written
        .iter()
        .filter(|word| {
            // A stale side can still display the deleted note's confirmed text.
            // A word never confirmed on that note remains owed wherever it was typed.
            let confirmed_on_deleted_note = headers
                .iter()
                .chain(&bodies)
                .any(|s| s.contains(word.as_str()));
            !confirmed_on_deleted_note || kept.iter().any(|doc| doc.contains(word.as_str()))
        })
        .cloned()
        .collect()
}

fn execute(pair: &mut Pair, evidence: &mut Evidence, action: Step) -> Result<(), String> {
    evidence.observe_republished_files(pair);
    let mut protected = BTreeSet::new();
    let mut delete = None;
    let mut unlinked_occupant = None;
    let mut mover = None;
    let mut before_move = None;
    match &action {
        Step::Delete { peer, path } => {
            let node = if *peer { &pair.peer } else { &pair.holder };
            let peer_doc = peer.then(|| records(node).remove(path).unwrap());
            delete = peer_doc
                .as_ref()
                .map(|(id, _)| *id)
                .or_else(|| physical_owner(pair, path));
            if !*peer {
                // The physical file being removed cannot also be an
                // independent published file still present at another name.
                if let Some(owner) = delete
                    && let Some(record) = node.r.store().record(&owner).unwrap()
                    && record.path != *path
                    && let Some(known) = node.r.store().disk_state(&record.path)
                    && known.id == Some(owner)
                    && known.file_id.is_some()
                    && node.dir.join("vault").join(&record.path).is_file()
                    && physical_file(node, &record.path) == known.file_id
                    && physical_file(node, path) != known.file_id
                {
                    delete = None;
                }
                // The index can still name the previous occupant. A local
                // unlink removes the inode actually moved here. If that move
                // physically overwrote another note, both files are now gone.
                let physical = physical_file(node, path);
                if let Some(copy) = node.r.store().holds().unwrap().into_iter().find(|h| {
                    h.path == *path
                        && h.base.is_none()
                        && h.theirs.is_none()
                        && !records(&pair.holder).values().any(|(id, _)| *id == h.id)
                }) {
                    delete = Some(copy.id);
                }
                let vault = node.dir.join("vault");
                if physical.is_some()
                    && let Some((source, mover)) =
                        pair.removed_sources.iter().find_map(|(from, source)| {
                            let (to, mover) = source.rename.as_ref()?;
                            let mover = (*mover)?;
                            (to == path
                                && source.physical == physical
                                && node.r.store().disk_state(from).and_then(|row| row.id)
                                    == Some(mover)
                                && node
                                    .r
                                    .store()
                                    .record(&mover)
                                    .unwrap()
                                    .is_some_and(|r| r.path == *from)
                                && fs::symlink_metadata(vault.join(from))
                                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound))
                            .then_some((source, mover))
                        })
                {
                    let replaced = source.replaced.filter(|id| {
                        node.r
                            .store()
                            .record(id)
                            .unwrap()
                            .is_some_and(|r| r.path == *path)
                    });
                    unlinked_occupant = replaced;
                    delete = Some(mover);
                }
                if let Some(doc) = files(node).remove(path) {
                    if let Some(owner) = delete {
                        evidence.retired_documents.insert((owner, doc.clone()));
                    }
                    evidence.removed_files.insert((node.n, path.clone(), doc));
                }
            }
            protected = if let Some((id, confirmed)) = peer_doc {
                protected_after_peer_delete(pair, evidence, id, path, &confirmed)
            } else {
                protected_words(
                    pair,
                    evidence,
                    delete,
                    (pair.holder.n, None),
                    Some(path),
                    &[],
                    Some(path),
                )
            };
        }
        Step::Answer(dev, id, how) => {
            let node = if *dev {
                &mut pair.peer
            } else {
                &mut pair.holder
            };
            let h = node
                .r
                .list_holds(node.s)
                .unwrap()
                .into_iter()
                .find(|h| h.id == *id)
                .unwrap();
            let mine = text(Some(&h.mine));
            let theirs = text(h.theirs.as_ref());
            let mut selected = Vec::new();
            if *how != 2 {
                selected.extend(mine);
            }
            if *how != 0 {
                selected.extend(theirs);
            }
            if *how == 0 && mine == Some("") && !files(node).contains_key(&h.path)
                || *how == 2 && theirs.is_none()
            {
                delete = Some(*id);
            }
            let device = node.n;
            let discarded = if *how == 2 {
                discarded_mine_file(
                    pair,
                    if *dev { &pair.peer } else { &pair.holder },
                    evidence,
                    &h,
                )
            } else {
                None
            };
            protected = protected_words(
                pair,
                evidence,
                Some(*id),
                (device, (*how == 2).then_some(h.path.as_str())),
                None,
                &selected,
                discarded.as_deref(),
            );
        }
        Step::Rename {
            peer: false,
            from,
            to,
        } => {
            // A local replacement of another confirmed note edits that
            // destination and deletes its source (including a pending unlink).
            let disk = files(&pair.holder);
            before_move = ConflictRename::at_move(pair, from, to);
            let source = physical_owner(pair, from);
            mover = source.map(|id| (from.clone(), id));
            if let Some(replaced) = disk.get(to) {
                // The physical rename explicitly replaces this file. Preserve
                // words also owned by the mover, a different note, or an offer.
                let records = records(&pair.holder);
                let copy = pair
                    .holder
                    .r
                    .list_holds(pair.holder.s)
                    .unwrap()
                    .into_iter()
                    .find(|h| {
                        h.path == *to
                            && h.base.is_none()
                            && h.theirs.is_none()
                            && text(Some(&h.mine)) == Some(replaced.as_str())
                            && records.values().all(|(id, _)| *id != h.id)
                    });
                let owner = copy.map(|h| h.id).or_else(|| physical_owner(pair, to));
                protected = protected_words(
                    pair,
                    evidence,
                    owner,
                    (pair.holder.n, None),
                    Some(to),
                    &[&disk[from]],
                    None,
                );
                pair.written.retain(|word| !replaced.contains(word));
            }
            let confirmed = records(&pair.holder);
            let witnessed = disk
                .contains_key(to)
                .then(|| physical_file(&pair.holder, to))
                .flatten()
                .and_then(|file| {
                    pair.removed_sources.iter().find_map(|(from, src)| {
                        let (arrived, owner) = src.rename.as_ref()?;
                        let id = (*owner)?;
                        let row = pair.holder.r.store().disk_state(from)?;
                        (arrived == to
                            && src.physical == Some(file)
                            && row.id == Some(id)
                            && row.file_id == Some(file)
                            && row.rev == revision(src.text.as_bytes())
                            && confirmed.get(from).is_some_and(|r| r.0 == id))
                        .then_some(id)
                    })
                });
            if let Some(occupant) = witnessed.or_else(|| confirmed.get(to).map(|r| r.0)) {
                let replaced = disk.contains_key(to)
                    || pair
                        .holder
                        .r
                        .list_holds(pair.holder.s)
                        .unwrap()
                        .iter()
                        .any(|h| {
                            h.id == occupant && h.path == *to && text(Some(&h.mine)) == Some("")
                        });
                // Moving a file over an occupied name deletes its source on either build.
                if replaced {
                    delete = source.filter(|id| *id != occupant);
                }
                if let Some(owner) = delete {
                    evidence
                        .retired_documents
                        .insert((owner, disk[from].clone()));
                }
            }
        }
        _ => {}
    }
    let peer_delete = matches!(action, Step::Delete { peer: true, .. });
    pair.step(action)?;
    if peer_delete {
        pair.written.clear();
    }
    // The local unlink verified absence before either replica could republish.
    evidence.deletes.extend(unlinked_occupant);
    if let Some((id, witness)) = before_move {
        let node = &pair.holder;
        if node
            .r
            .store()
            .hold(&id)
            .unwrap()
            .is_some_and(|h| h.path == witness.from)
            && files(node).get(&witness.to) == Some(&witness.mine)
        {
            evidence.moved_conflict = Some((id, witness));
        }
    }
    // Preserve the witness for the next physical action even if several moves
    // occur before the watcher has indexed any of their destinations.
    if let Some((path, owner)) = mover
        && let Some((_, id)) = pair
            .removed_sources
            .get_mut(&path)
            .and_then(|s| s.rename.as_mut())
    {
        id.get_or_insert(owner);
    }
    pair.written.extend(protected);
    evidence.deletes.extend(delete);
    evidence.remember_records(pair);
    Ok(())
}

fn settle_files(pair: &mut Pair) -> Result<(), String> {
    if !pair.online {
        pair.step(Step::Link(true))?;
    }
    if pair.room.is_some() {
        pair.step(Step::Leave)?;
    }
    if pair.claim.is_some() {
        pair.step(Step::Release)?;
    }
    pair.step(Step::Advance(310_000))?;
    pair.observe_until_settled();
    Ok(())
}

// Seed 28 leaves an original-ID choice at a.md after its file moved to b.md.
fn answer_seed_28_with_moved_file(late_word: bool) {
    let mut pair = Pair::new(28);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    let b = "notes/b.md";
    let edit = |peer, header, path: &str| Step::Edit {
        peer,
        header,
        path: path.into(),
    };
    for step in [
        Step::Link(false),
        Step::Rename {
            peer: true,
            from: PATH.into(),
            to: b.into(),
        },
        edit(false, false, PATH),
        Step::Advance(3001),
        edit(true, false, b),
        Step::Link(true),
        Step::Advance(3001),
        Step::Report(b.into()),
        edit(true, true, b),
        edit(true, false, b),
        Step::Join(b.into()),
        Step::Leave,
        Step::Release,
    ] {
        pair.step(step).unwrap();
    }
    settle_files(&mut pair).unwrap();
    let original = pair
        .holder
        .r
        .list_holds(pair.holder.s)
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!((original.id, original.path.as_str()), (RID, PATH));
    let mine = text(Some(&original.mine)).unwrap();
    assert!(mine.contains("token02z"));
    assert!(text(original.theirs.as_ref()).unwrap().contains("token04z"));
    assert!(!files(&pair.holder).contains_key(PATH));
    assert_eq!(files(&pair.holder)[b], mine);
    assert_eq!(pair.holder.r.store().disk_state(b).unwrap().id, Some(RID));

    if late_word {
        fs::write(
            pair.holder.dir.join("vault").join(b),
            format!("{mine} neighbour"),
        )
        .unwrap();
        pair.written.insert("neighbour".into());
        assert_eq!(
            pair.holder.r.list_holds(pair.holder.s).unwrap(),
            std::slice::from_ref(&original)
        );
        assert_eq!(
            discarded_mine_file(&pair, &pair.holder, &Evidence::default(), &original),
            None
        );
    } else {
        assert_eq!(
            discarded_mine_file(&pair, &pair.holder, &Evidence::default(), &original).as_deref(),
            Some(b)
        );
    }
    let mut evidence = Evidence::default();
    execute(&mut pair, &mut evidence, Step::Answer(false, RID, 2)).unwrap();
    settle_files(&mut pair).unwrap();
    let confirmed = records(&pair.peer);
    assert_eq!(confirmed[b].0, RID);
    assert_eq!(records(&pair.holder), confirmed);
    assert_eq!(files(&pair.peer)[b], confirmed[b].1);
    if late_word {
        assert!(pair.written.contains("neighbour"));
        let choices = pair.holder.r.list_holds(pair.holder.s).unwrap();
        let current = choices.iter().find(|h| h.id == RID && h.path == b).unwrap();
        assert!(text(Some(&current.mine)).unwrap().contains("neighbour"));
        assert_eq!(text(current.theirs.as_ref()), Some(confirmed[b].1.as_str()));
    } else {
        assert!(!pair.written.contains("token02z"));
        assert!(visible_choices(&mut pair).is_empty());
        assert_eq!(files(&pair.holder)[b], confirmed[b].1);
    }
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn seed_28_take_theirs_discards_the_exact_offered_file_on_its_original_id() {
    answer_seed_28_with_moved_file(false);
}

#[test]
fn seed_28_take_theirs_preserves_a_word_typed_after_the_offer() {
    answer_seed_28_with_moved_file(true);
}

// Seed 43. The record has left its old name when the watcher reports the unlink.
#[test]
fn a_verified_room_unlink_keeps_the_peer_name_unpublished_until_its_choice() {
    for restart in [false, true] {
        for answer in 0..3 {
            let mut pair = Pair::new(43);
            let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
            pair.step(Step::Report(PATH.into())).unwrap();
            pair.step(Step::Join(PATH.into())).unwrap();
            pair.step(Step::Delete {
                peer: false,
                path: PATH.into(),
            })
            .unwrap();
            if restart {
                pair = pair.restart();
                pair.step(Step::Advance(3001)).unwrap();
            }
            let b = "notes/b.md";
            pair.step(Step::Rename {
                peer: true,
                from: PATH.into(),
                to: b.into(),
            })
            .unwrap();
            pair.step(Step::Advance(3001)).unwrap();
            let hold = pair.holder.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(hold.path, PATH);
            assert_eq!(text(Some(&hold.mine)), Some(""));
            assert_eq!(text(hold.theirs.as_ref()), Some(DOCUMENT));
            assert!(!files(&pair.holder).contains_key(b));
            pair.step(Step::Delete {
                peer: true,
                path: b.into(),
            })
            .unwrap();
            let mut evidence = Evidence::default();
            final_checks(&mut pair, &mut evidence, answer).unwrap();
            assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
            for node in [&pair.holder, &pair.peer] {
                assert!(!files(node).contains_key(b));
                assert!(!records(node).values().any(|(id, _)| *id == RID));
            }
            drop(pair);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
        }
    }
}

#[test]
fn a_peer_delete_discards_a_verified_lagging_file_and_preserves_a_later_edit() {
    for room in [false, true] {
        for extra in [false, true] {
            let mut pair = Pair::new(23);
            let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
            let mut evidence = Evidence::default();
            let edit = |peer| Step::Edit {
                peer,
                header: false,
                path: PATH.into(),
            };
            pair.edit_index = Some(1);
            execute(&mut pair, &mut evidence, edit(false)).unwrap();
            let agreed = records(&pair.peer)[PATH].1.clone();
            assert!(agreed.contains("token01z"));
            execute(&mut pair, &mut evidence, Step::Report(PATH.into())).unwrap();
            if room {
                pair.step(Step::Join(PATH.into())).unwrap();
            }
            pair.edit_index = Some(2);
            execute(&mut pair, &mut evidence, edit(true)).unwrap();
            assert_eq!(files(&pair.holder)[PATH], agreed);
            if extra {
                pair.edit_index = Some(3);
                execute(&mut pair, &mut evidence, edit(false)).unwrap();
            }
            let confirmed = records(&pair.peer)[PATH].1.clone();
            assert!(confirmed.contains("token01z") && confirmed.contains("token02z"));
            assert!(!confirmed.contains("token03z"));
            execute(
                &mut pair,
                &mut evidence,
                Step::Delete {
                    peer: true,
                    path: PATH.into(),
                },
            )
            .unwrap();
            settle_files(&mut pair).unwrap();
            assert_eq!(pair.written.contains("token01z"), extra);
            if extra {
                assert!(files(&pair.holder)[PATH].contains("token03z"));
                assert!(
                    visible_choices(&mut pair)
                        .iter()
                        .any(|(_, h)| text(Some(&h.mine))
                            .is_some_and(|doc| doc.contains("token03z")))
                );
            } else {
                assert!(!files(&pair.holder).contains_key(PATH));
                assert!(visible_choices(&mut pair).is_empty());
            }
            inspect(&mut pair, &mut evidence, false);
            assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
            drop(pair);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
        }
    }
}

#[test]
fn a_peer_delete_checks_the_confirmed_header_and_body_independently() {
    for room in [false, true] {
        for extra_header_word in [false, true] {
            let mut pair = Pair::new(137);
            let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
            let mut evidence = Evidence::default();
            execute(&mut pair, &mut evidence, Step::Report(PATH.into())).unwrap();
            for (index, peer, header) in [(1, true, false), (2, false, true)] {
                pair.edit_index = Some(index);
                execute(
                    &mut pair,
                    &mut evidence,
                    Step::Edit {
                        peer,
                        header,
                        path: PATH.into(),
                    },
                )
                .unwrap();
            }
            if room {
                execute(&mut pair, &mut evidence, Step::Join(PATH.into())).unwrap();
            }
            let confirmed = records(&pair.peer)[PATH].1.clone();
            let file = files(&pair.holder)[PATH].clone();
            assert_eq!(
                document_parts(PATH, &file).0,
                document_parts(PATH, &confirmed).0
            );
            assert_eq!(
                document_parts(PATH, &file).1,
                document_parts(PATH, DOCUMENT).1
            );
            assert!(confirmed.contains("token01z") && confirmed.contains("token02z"));
            assert!(!evidence.confirmed[&RID].contains(&file));
            if extra_header_word {
                // Save between watcher observations, immediately before peer deletion.
                fs::write(pair.holder.file(), edited_note(&file, true, 3)).unwrap();
                pair.written.insert("token03z".into());
                assert!(
                    !evidence.confirmed[&RID]
                        .iter()
                        .any(|doc| doc.contains("token03z"))
                );
            }
            execute(
                &mut pair,
                &mut evidence,
                Step::Delete {
                    peer: true,
                    path: PATH.into(),
                },
            )
            .unwrap();
            settle_files(&mut pair).unwrap();
            assert_eq!(pair.written.contains("token02z"), extra_header_word);
            if extra_header_word {
                assert!(pair.written.contains("token03z"));
                inspect(&mut pair, &mut evidence, false);
                assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
            } else {
                assert!(!files(&pair.holder).contains_key(PATH));
                assert!(visible_choices(&mut pair).is_empty());
            }
            drop(pair);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
        }
    }
}

#[test]
fn a_returned_file_keeps_its_unconfirmed_title_through_peer_delete_and_restart() {
    let mut pair = Pair::new(155);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    let mut evidence = Evidence::default();
    let rename = |peer, from: &str, to: &str| Step::Rename {
        peer,
        from: from.into(),
        to: to.into(),
    };
    let b = "notes/b.md";
    let c = "new/folder/c.md";
    for step in [
        Step::Report(PATH.into()),
        Step::Join(PATH.into()),
        rename(false, PATH, "notes/a1.md"),
        rename(true, PATH, c),
        rename(false, "notes/a1.md", PATH),
        Step::Edit {
            peer: false,
            header: true,
            path: PATH.into(),
        },
        Step::Advance(15_000),
        rename(true, c, b),
    ] {
        execute(&mut pair, &mut evidence, step).unwrap();
    }
    let confirmed = records(&pair.peer)[b].1.clone();
    let word = pair.written.iter().next().unwrap().clone();
    execute(
        &mut pair,
        &mut evidence,
        Step::Delete {
            peer: true,
            path: b.into(),
        },
    )
    .unwrap();
    pair = pair.restart();
    assert_eq!(confirmed, DOCUMENT);
    assert!(files(&pair.holder)[PATH].contains(&word));
    assert!(
        pair.holder
            .r
            .store()
            .holds()
            .unwrap()
            .iter()
            .any(|h| h.reason == w::client::HoldReason::UnknownProvenance
                && text(Some(&h.mine)).is_some_and(|s| s.contains(&word)))
    );
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn deleting_a_confirmed_room_title_preserves_a_never_confirmed_word() {
    for extra in [false, true] {
        let mut p = Pair::new(155);
        let dirs = [p.peer.dir.clone(), p.holder.dir.clone()];
        let mut e = Evidence::default();
        let title = edited_note(DOCUMENT, true, 5);
        p.peer.change(Some(DOCUMENT), &title);
        p.peer.drive();
        settle(&mut p.peer, &mut p.holder);
        for n in [&p.holder, &p.peer] {
            assert_eq!(n.r.store().record(&RID).unwrap().unwrap().doc, title);
            assert_eq!(files(n)[PATH], title);
        }
        p.written.insert("token05z".into());
        execute(&mut p, &mut e, Step::Report(PATH.into())).unwrap();
        execute(&mut p, &mut e, Step::Join(PATH.into())).unwrap();
        if extra {
            p.edit_index = Some(6);
            execute(
                &mut p,
                &mut e,
                Step::Edit {
                    peer: false,
                    header: false,
                    path: PATH.into(),
                },
            )
            .unwrap();
        }
        let before = files(&p.holder)[PATH].clone();
        assert_eq!(before.contains("token06z"), extra);
        execute(
            &mut p,
            &mut e,
            Step::Delete {
                peer: true,
                path: PATH.into(),
            },
        )
        .unwrap();
        p = p.restart();
        settle_files(&mut p).unwrap();
        assert!(!records(&p.peer).values().any(|(id, _)| *id == RID));
        assert_eq!(p.written.contains("token05z"), extra);
        if extra {
            assert!(p.written.contains("token06z"));
            assert!(
                files(&p.holder).values().any(|doc| doc == &before)
                    || visible_choices(&mut p)
                        .into_iter()
                        .any(|(_, h)| text(Some(&h.mine)) == Some(before.as_str()))
            );
        } else {
            assert!(visible_choices(&mut p).is_empty());
            assert!(!files(&p.holder).contains_key(PATH));
        }
        drop(p);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
fn a_restored_room_file_receives_later_peer_edits_after_the_holder_leaves() {
    let c = "new/folder/c.md";
    for restart in [false, true] {
        for answer in 0..3 {
            let mut pair = Pair::new(150);
            let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
            let mut evidence = Evidence::default();
            for step in [
                Step::Join(PATH.into()),
                Step::Rename {
                    peer: true,
                    from: PATH.into(),
                    to: c.into(),
                },
                Step::Link(false),
                Step::Report(c.into()),
                Step::Edit {
                    peer: false,
                    header: true,
                    path: c.into(),
                },
                Step::Delete {
                    peer: true,
                    path: c.into(),
                },
            ] {
                execute(&mut pair, &mut evidence, step).unwrap();
            }
            let saved = files(&pair.holder)[c].clone();
            assert!(saved.contains("token04z"));
            assert!(!records(&pair.peer).contains_key(c));
            if restart {
                pair = pair.restart();
            } else {
                pair.step(Step::Link(true)).unwrap();
            }
            final_checks(&mut pair, &mut evidence, answer).unwrap();
            assert!(
                evidence.problems.is_empty(),
                "restart={restart} answer={answer}: {:?}",
                evidence.problems
            );
            let expected = format!("{saved}\nfinal{}z", RID.to_hex());
            for node in [&pair.holder, &pair.peer] {
                assert_eq!(records(node)[c], (RID, expected.clone()));
                assert_eq!(files(node)[c], expected);
                assert!(node.r.store().holds().unwrap().is_empty());
            }
            drop(pair);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
        }
    }
}

#[test]
fn the_peer_renames_before_the_watcher_pairs_the_room_file_move() {
    let c = "new/folder/c.md";
    let b = "notes/b.md";
    for restart in [false, true] {
        for (peer_path, onward, typed) in [
            (c, false, true),
            (c, true, true),
            (b, false, false),
            (b, false, true),
        ] {
            for answer in 0..3 {
                let mut pair = Pair::new(21);
                let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
                pair.step(Step::Report(PATH.into())).unwrap();
                pair.step(Step::Join(PATH.into())).unwrap();
                if typed {
                    pair.step(Step::Edit {
                        peer: false,
                        header: false,
                        path: PATH.into(),
                    })
                    .unwrap();
                }
                for step in [
                    Step::Rename {
                        peer: false,
                        from: PATH.into(),
                        to: c.into(),
                    },
                    Step::Rename {
                        peer: true,
                        from: PATH.into(),
                        to: peer_path.into(),
                    },
                ] {
                    pair.step(step).unwrap();
                }
                if restart {
                    pair = pair.restart();
                }
                let final_path = if onward {
                    pair.step(Step::Rename {
                        peer: true,
                        from: c.into(),
                        to: b.into(),
                    })
                    .unwrap();
                    b
                } else {
                    peer_path
                };
                settle_files(&mut pair).unwrap();
                let choices = visible_choices(&mut pair);
                if peer_path == b {
                    assert!(
                        choices.is_empty(),
                        "restart={restart} typed={typed} {choices:?}"
                    );
                }
                if choices.is_empty() {
                    for node in [&pair.holder, &pair.peer] {
                        let confirmed = records(node);
                        assert_eq!(confirmed[final_path].0, RID);
                        assert!(
                            !typed || confirmed[final_path].1.contains("token02z"),
                            "restart={restart} onward={onward} answer={answer} records={confirmed:?}"
                        );
                        assert_eq!(files(node)[final_path], confirmed[final_path].1);
                    }
                } else {
                    let [(false, hold)] = choices.as_slice() else {
                        panic!("the moved room file has extra choices: {choices:?}");
                    };
                    assert_eq!(hold.id, RID, "restart={restart} onward={onward}");
                    assert!(text(Some(&hold.mine)).unwrap().contains("token02z"));
                    assert_eq!(
                        text(hold.theirs.as_ref()),
                        Some(records(&pair.peer)[final_path].1.as_str())
                    );
                    pair.step(Step::Answer(false, RID, answer)).unwrap();
                    settle_files(&mut pair).unwrap();
                }
                pair.step(Step::Edit {
                    peer: true,
                    header: false,
                    path: final_path.into(),
                })
                .unwrap();
                settle_files(&mut pair).unwrap();
                let confirmed = records(&pair.peer);
                assert_eq!(confirmed[final_path].0, RID);
                if peer_path == b {
                    assert_eq!(
                        confirmed.len(),
                        2,
                        "only the original and the untouched note"
                    );
                    assert!(!confirmed.contains_key(c));
                }
                assert_eq!(records(&pair.holder), confirmed);
                assert!(visible_choices(&mut pair).is_empty());
                for node in [&pair.holder, &pair.peer] {
                    let disk = files(node);
                    assert_eq!(disk.len(), confirmed.len());
                    for (path, (_, wanted)) in &confirmed {
                        assert_eq!(
                            disk.get(path),
                            Some(wanted),
                            "restart={restart} onward={onward} answer={answer}"
                        );
                    }
                    if typed && (answer != 2 || peer_path == b) {
                        assert!(disk.values().any(|doc| doc.contains("token02z")));
                    }
                }
                drop(pair);
                for dir in dirs {
                    fs::remove_dir_all(dir).unwrap();
                }
            }
        }
    }
}

fn inspect(pair: &mut Pair, ev: &mut Evidence, final_state: bool) {
    let confirmed = records(&pair.peer);
    let mut visible = Vec::new();
    for node in [&mut pair.holder, &mut pair.peer] {
        let rows = records(node);
        let disk = files(node);
        let choices = node.r.list_holds(node.s).unwrap();
        visible.extend(rows.values().map(|(_, s)| s.clone()));
        visible.extend(disk.values().cloned());
        for h in &choices {
            visible.extend(
                [text(Some(&h.mine)), text(h.theirs.as_ref())]
                    .into_iter()
                    .flatten()
                    .map(str::to_owned),
            );
        }
        if final_state {
            if rows != confirmed {
                ev.problems.insert("stores differ".into());
            }
            if !choices.is_empty() {
                ev.problems.insert("unanswered choice".into());
            }
            for (path, (_, doc)) in &confirmed {
                if disk.get(path) != Some(doc) {
                    ev.problems
                        .insert(format!("device {} missing or stale {path}", node.n));
                }
            }
            for path in disk.keys() {
                if !confirmed.contains_key(path) && !choices.iter().any(|h| &h.path == path) {
                    ev.problems
                        .insert(format!("device {} orphan {path}", node.n));
                }
            }
        }
    }
    for word in &pair.written {
        if !visible.iter().any(|s| s.contains(word)) {
            ev.problems.insert(format!("missing word {word}"));
        }
    }
    if final_state {
        for id in ev.confirmed.keys().filter(|id| !ev.deletes.contains(id)) {
            if !confirmed.values().any(|(found, _)| found == id) {
                ev.problems
                    .insert(format!("identity disappeared {}", id.to_hex()));
            }
        }
    }
}

#[test]
fn a_correlated_move_to_a_deleted_room_file_keeps_the_choice_on_its_original_id() {
    let path = "new/folder/c.md";
    for extra_word in [false, true] {
        for preference in 0..3 {
            let mut pair = Pair::new(153);
            let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
            let mut evidence = Evidence::default();
            for peer in [false, true] {
                execute(
                    &mut pair,
                    &mut evidence,
                    Step::Rename {
                        peer,
                        from: PATH.into(),
                        to: path.into(),
                    },
                )
                .unwrap();
            }
            execute(&mut pair, &mut evidence, Step::Report(path.into())).unwrap();
            execute(&mut pair, &mut evidence, Step::Join(path.into())).unwrap();
            if extra_word {
                pair.edit_index = Some(4);
                execute(
                    &mut pair,
                    &mut evidence,
                    Step::Edit {
                        peer: false,
                        header: false,
                        path: path.into(),
                    },
                )
                .unwrap();
            }
            let latest = files(&pair.holder)[path].clone();
            execute(
                &mut pair,
                &mut evidence,
                Step::Delete {
                    peer: true,
                    path: path.into(),
                },
            )
            .unwrap();
            settle_files(&mut pair).unwrap();
            let choices = visible_choices(&mut pair);
            if extra_word {
                assert!(latest.contains("token04z"));
                let [(false, hold)] = choices.as_slice() else {
                    panic!("expected the holder's choice: {choices:?}")
                };
                assert_eq!(hold.id, RID);
                assert_eq!(hold.path, path);
                assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(latest.clone()));
                assert_eq!(hold.theirs, None);
            } else {
                assert!(choices.is_empty(), "{choices:?}");
                for node in [&pair.holder, &pair.peer] {
                    assert!(!files(node).contains_key(path));
                    assert!(node.r.store().record(&RID).unwrap().is_none());
                }
            }
            final_checks(&mut pair, &mut evidence, preference).unwrap();
            assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
            for node in [&pair.holder, &pair.peer] {
                let docs = records(node);
                assert_eq!(
                    docs.values().any(|(id, _)| *id == RID),
                    extra_word && preference == 0
                );
                assert_eq!(
                    files(node).values().any(|text| text.contains("token04z")),
                    extra_word && preference != 2
                );
            }
            drop(pair);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
        }
    }
}
fn final_checks(pair: &mut Pair, ev: &mut Evidence, preferred: usize) -> Result<(), String> {
    settle_files(pair)?;
    let mut refused = BTreeSet::new();
    for _ in 0..32 {
        let choices = visible_choices(pair);
        if std::env::var_os("ROOM_SEQUENCE_TRACE").is_some() {
            eprintln!("CHOICES {choices:?}");
        }
        let action = [preferred, 0, 1, 2].into_iter().find_map(|how| {
            choices.iter().find_map(|(dev, h)| {
                let key = (*dev, h.id, how);
                (!refused.contains(&key)).then_some(key)
            })
        });
        let Some((dev, id, how)) = action else { break };
        let before = pair.trace.len();
        if let Err(reason) = execute(pair, ev, Step::Answer(dev, id, how)) {
            if unavailable_answer(&reason) {
                refused.insert((dev, id, how));
                continue;
            }
            return Err(reason);
        }
        if pair.trace[before..]
            .iter()
            .any(|s| s.contains("already taken"))
        {
            refused.insert((dev, id, how));
        } else {
            refused.clear();
        }
        settle_files(pair)?;
    }
    for (path, (id, old)) in records(&pair.peer) {
        // Every surviving note gets an actual edit, even an empty note or one
        // whose body lacks the generator's paragraph anchor.
        let word = format!("final{}z", id.to_hex());
        let new = format!("{old}\n{word}");
        let version = |s: String| DocVersion {
            path: path.clone(),
            doc: Text::Inline(s),
        };
        pair.peer.op(Op::Document(Document {
            id,
            base: Some(version(old)),
            new: Some(version(new)),
            if_revision: None,
        }));
        if let Some(audit) = &mut pair.audit {
            audit.origins.insert(word.clone(), id);
        }
        pair.written.insert(word);
        settle(&mut pair.peer, &mut pair.holder);
        pair.check_room_owners();
    }
    settle_files(pair)?;
    inspect(pair, ev, true);
    if std::env::var_os("ROOM_SEQUENCE_TRACE").is_some() {
        for node in [&pair.holder, &pair.peer] {
            eprintln!(
                "FINAL {} records={:?} files={:?}",
                node.n,
                records(node),
                files(node)
            );
        }
    }
    Ok(())
}

// Extra watcher waits taken by the room run are replayed in both ordinary
// controls. They do not consume the input position that identifies typed words.
const WATCHER_WAIT: &str = "watcher wait (ms) ";

// Editor reports carry the actual buffer supplied by the holder. A main
// control may have different bytes at that path by the time the report arrives.
fn editor_call(pair: &Pair, step: &Step) -> Option<String> {
    match step {
        Step::Release => Some("editor release".into()),
        Step::Report(path) => {
            let buffer = revision(files(&pair.holder)[path].as_bytes());
            Some(format!("editor clean {} {path}", buffer.to_hex()))
        }
        _ => None,
    }
}

fn tape_bytes(hex: &str) -> Result<Vec<u8>, String> {
    if !hex.is_ascii() || !hex.len().is_multiple_of(2) {
        return Err("invalid hex bytes".into());
    }
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|e| e.to_string()))
        .collect()
}

fn replay_editor_call(
    pair: &mut Pair,
    evidence: &mut Evidence,
    literal: &str,
) -> Result<(), String> {
    evidence.observe_republished_files(pair);
    let claim = if literal == "editor release" {
        None
    } else {
        let (dirty, args) = if let Some(args) = literal.strip_prefix("editor dirty ") {
            (true, args)
        } else {
            (
                false,
                literal
                    .strip_prefix("editor clean ")
                    .ok_or("invalid editor report")?,
            )
        };
        let (hash, path) = args.split_once(' ').ok_or("invalid editor buffer")?;
        let bytes = tape_bytes(hash)?
            .try_into()
            .map_err(|_| "invalid buffer hash")?;
        Some(FenceEditor {
            path: path.into(),
            dirty,
            buffer: w::common::B32(bytes),
        })
    };
    let path = claim.as_ref().map(|c| c.path.clone());
    pair.holder
        .r
        .fence_report(pair.holder.s, claim.into_iter().collect())
        .map_err(|e| format!("{e:?}"))?;
    pair.claim = path;
    if let Some(audit) = &mut pair.audit {
        audit.unlinked_claim = None;
    }
    pair.trace.push(literal.into());
    settle(&mut pair.peer, &mut pair.holder);
    pair.check_room_owners();
    evidence.remember_records(pair);
    Ok(())
}

impl Pair {
    // The indexed file can already contain the result of an offline answer.
    // Only that answer's own mutation accounts for it, until the receipt settles.
    fn pending_answer_accounts_for(&self, node: &Node, id: B16, path: &str, file: &str) -> bool {
        node.n == self.holder.n
            && self.offline_answer_mutations.iter().any(|mutation| {
                node.r
                    .store()
                    .pending_get(mutation)
                    .unwrap()
                    .is_some_and(|pending| {
                        pending.mutation.ops.iter().any(|op| match op {
                            w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) if d.id == id => {
                                d.new.as_ref().is_some_and(|v| {
                                    v.path == path && matches!(&v.doc, Text::Inline(s) if s == file)
                                })
                            }
                            w::attachment_runtime_v1::Op::Legacy(Op::Create(c)) if c.id == id => {
                                c.path.as_deref() == Some(path)
                                    && matches!(&c.document, Some(Text::Inline(s)) if s == file)
                            }
                            _ => false,
                        })
                    })
            })
    }
}

fn comparison(
    seed: u64,
    preferred: usize,
    room: bool,
    tape: Option<&[String]>,
    profile: Profile,
) -> (Vec<String>, Evidence) {
    comparison_with_end_state(seed, preferred, room, tape, profile, |_| {})
}

fn comparison_with_end_state(
    seed: u64,
    preferred: usize,
    room: bool,
    tape: Option<&[String]>,
    profile: Profile,
    check: impl FnOnce(&Pair),
) -> (Vec<String>, Evidence) {
    let mut pair = Pair::new(seed);
    pair.audit = Some(StepAudit::default());
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    let mut ev = Evidence::default();
    let debug = std::env::var_os("ROOM_SEQUENCE_TRACE").is_some();
    ev.remember_records(&pair);
    let mut rng = Dice(seed);
    let mut room_rng = Dice(seed ^ 0x5183);
    let mut program = vec![];
    let result = (|| -> Result<(), String> {
        if room {
            let report = Step::Report(PATH.into());
            program.push(editor_call(&pair, &report).unwrap());
            execute(&mut pair, &mut ev, report)?;
            pair.step(Step::Join(PATH.into()))?;
        }
        let mut ordinary_index = 0;
        let mut local_rename = false;
        // The same literal moves need the same native evidence on both builds.
        // A deleted inode can otherwise be reused for an unrelated publication
        // before the watcher's move window expires (ordinary seed 1573).
        let mut ordinary_files = BTreeMap::new();
        for slot in 0..tape.map_or(12, <[String]>::len) {
            if profile == Profile::Ordinary {
                for node in [&pair.holder, &pair.peer] {
                    for path in files(node).keys() {
                        let id = physical_file(node, path).expect("physical Markdown file");
                        ordinary_files.entry((node.n, id)).or_insert_with(|| {
                            fs::File::open(node.dir.join("vault").join(path)).unwrap()
                        });
                    }
                }
            }
            let input = tape.map(|script| script[slot].as_str());
            if let Some(literal) = input {
                program.push(literal.to_owned());
                if literal.starts_with("editor ") {
                    if profile == Profile::EditorControl {
                        replay_editor_call(&mut pair, &mut ev, literal)?;
                    }
                    continue;
                }
                if let Some(ms) = literal.strip_prefix(WATCHER_WAIT) {
                    execute(
                        &mut pair,
                        &mut ev,
                        Step::Advance(
                            ms.parse()
                                .map_err(|_| format!("invalid watcher wait {ms}"))?,
                        ),
                    )?;
                    continue;
                }
            }
            let index = ordinary_index;
            ordinary_index += 1;
            pair.edit_index = Some(index);
            let mut choices = ordinary_actions(
                &mut pair,
                preferred,
                tape.is_some() || profile == Profile::FileManager,
            );
            if profile != Profile::Ordinary && tape.is_none() {
                let holder = files(&pair.holder);
                let peer = records(&pair.peer);
                let bound_path = |path: &str| has_room_file(&pair.holder, path);
                choices.retain(|s| match s {
                    Step::Rename {
                        peer: false,
                        from,
                        to,
                    } => {
                        if profile == Profile::FileManager {
                            bound_path(from)
                                || bound_path(to)
                                || (!pair.online
                                    && !holder.contains_key(to)
                                    && physical_owner(&pair, from)
                                        .is_some_and(|owner| owner != RID))
                                || pair.removed_sources.iter().any(|(path, src)| {
                                    bound_path(path)
                                        && src.rename.as_ref().is_some_and(|(name, id)| {
                                            name == from && *id == Some(RID)
                                        })
                                        && src.physical.is_some()
                                        && src.physical == physical_file(&pair.holder, from)
                                })
                        } else {
                            !local_rename
                                && bound_path(from)
                                && physical_owner(&pair, from) == Some(RID)
                                && !holder.contains_key(to)
                                && !peer.contains_key(to)
                        }
                    }
                    Step::Delete { peer: false, path } => {
                        bound_path(path) && physical_owner(&pair, path) == Some(RID)
                    }
                    Step::Edit {
                        peer: false, path, ..
                    } => {
                        holder.contains_key(path)
                            && records(&pair.holder)
                                .get(path)
                                .is_some_and(|(id, _)| *id == RID)
                            || bound_path(path)
                    }
                    Step::Edit {
                        peer: true, path, ..
                    }
                    | Step::Delete { peer: true, path } => {
                        peer.get(path).is_some_and(|(id, _)| *id == RID)
                    }
                    Step::Rename {
                        peer: true,
                        from,
                        to,
                    } => {
                        peer.get(from).is_some_and(|(id, _)| *id == RID)
                            || bound_path(to)
                            || to == PATH
                    }
                    Step::Advance(310_000) | Step::Dismiss(..) => false,
                    _ => true,
                });
            }
            let mut selected =
                if let Some(saved) = input.and_then(|s| s.strip_prefix("holder saves buffer ")) {
                    let (data, path) = saved.split_once(' ').ok_or("invalid save")?;
                    Step::SaveBuffer {
                        path: path.into(),
                        doc: String::from_utf8(tape_bytes(data)?).map_err(|e| e.to_string())?,
                    }
                } else if let Some(literal) = input {
                    let Some(action) = choices.iter().find(|s| action_name(s) == literal) else {
                        if profile == Profile::EditorControl {
                            program.last_mut().unwrap().insert_str(0, "unavailable ");
                        }
                        continue;
                    };
                    action.clone()
                } else {
                    let action = choices[rng.pick(choices.len())].clone();
                    program.push(action_name(&action));
                    action
                };
            // A save through the claimed editor reports its dirty buffer before
            // the physical write and acknowledges the clean buffer afterwards.
            // Both controls replay the same keystroke; the editor control also
            // receives exactly these calls, including the reported hashes.
            let editor_save = if room
                && let Step::Edit {
                    peer: false,
                    path,
                    header,
                } = &selected
                && pair.claim.as_ref() == Some(path)
            {
                let saved = edited_note(&files(&pair.holder)[path], *header, index);
                let hash = revision(saved.as_bytes()).to_hex();
                let dirty = format!("editor dirty {hash} {path}");
                let clean = format!("editor clean {hash} {path}");
                selected = Step::SaveBuffer {
                    path: path.clone(),
                    doc: saved,
                };
                *program.last_mut().unwrap() = action_name(&selected);
                program.insert(program.len() - 1, dirty.clone());
                replay_editor_call(&mut pair, &mut ev, &dirty)?;
                Some(clean)
            } else {
                None
            };
            local_rename |= matches!(selected, Step::Rename { peer: false, .. });
            if selected == Step::Restart {
                pair = pair.restart();
            } else if let Err(e) = execute(&mut pair, &mut ev, selected) {
                if unavailable_answer(&e) {
                    continue;
                }
                ev.problems.insert(format!("action error {e}"));
            }
            if let Some(clean) = editor_save {
                replay_editor_call(&mut pair, &mut ev, &clean)?;
                program.push(clean);
            }
            if debug {
                eprintln!(
                    "OBS {seed} {preferred} {index} {} peer={:?} holder={:?} peer-files={:?} holder-files={:?} kept-words={:?}",
                    program.last().unwrap(),
                    records(&pair.peer),
                    records(&pair.holder),
                    files(&pair.peer),
                    files(&pair.holder),
                    pair.written
                );
                eprintln!(
                    "ROOMSTATE {seed} {preferred} {index} rows={:?} holds={:?}",
                    pair.holder.r.store().editor_writes().unwrap(),
                    pair.holder.r.store().holds().unwrap()
                );
            }
            if room {
                let next = match room_rng.pick(10) {
                    0 if pair.room.is_some() => Some(Step::Leave),
                    1 if pair.claim.is_some() => Some(Step::Release),
                    2 => Some(Step::Advance(ROOM_FILE_RECLAIM_MS)),
                    3 | 4 => {
                        let paths = records(&pair.holder);
                        let disk = files(&pair.holder);
                        let paths: Vec<_> = paths
                            .keys()
                            .filter(|p| disk.contains_key(*p) && paths[*p].0 == RID)
                            .cloned()
                            .collect();
                        if paths.is_empty() {
                            None
                        } else {
                            let path = paths[room_rng.pick(paths.len())].clone();
                            if pair.claim.as_ref() == Some(&path) {
                                Some(Step::Join(path))
                            } else {
                                Some(Step::Report(path))
                            }
                        }
                    }
                    5 if profile == Profile::Room => {
                        // A whole-document choice can already be open when an
                        // editor reports this note and joins its room.
                        let Some(hold) = pair.holder.r.store().hold(&RID).unwrap() else {
                            continue;
                        };
                        if hold.reason != w::client::HoldReason::Conflict
                            || has_room_file(&pair.holder, &hold.path)
                            || !files(&pair.holder).contains_key(&hold.path)
                            || records(&pair.holder)
                                .get(&hold.path)
                                .is_none_or(|(id, _)| *id != RID)
                        {
                            continue;
                        }
                        let report = Step::Report(hold.path.clone());
                        program.push(editor_call(&pair, &report).unwrap());
                        execute(&mut pair, &mut ev, report)?;
                        Some(Step::Join(hold.path))
                    }
                    _ => None,
                };
                if let Some(step) = next {
                    if let Step::Advance(ms) = step {
                        program.push(format!("{WATCHER_WAIT}{ms}"));
                    } else if let Some(call) = editor_call(&pair, &step) {
                        program.push(call);
                    }
                    execute(&mut pair, &mut ev, step)?;
                }
            }
        }
        let final_result = final_checks(&mut pair, &mut ev, preferred);
        if let Some(audit) = &pair.audit {
            ev.problems.extend(audit.findings.iter().cloned());
        }
        final_result?;
        check(&pair);
        if room && matches!(profile, Profile::Room | Profile::FileManager) {
            // settle_files already crossed the deadline, reconnected and scanned.
            // Probe admission only after sampling every endpoint of the program.
            for node in [&mut pair.holder, &mut pair.peer] {
                for row in node.r.store().editor_writes().unwrap() {
                    if let Some(room) = row.room_file {
                        let owner = node
                            .r
                            .store()
                            .record_at(&mdbn_core::paths::path_key(&row.path))
                            .unwrap();
                        assert_eq!(
                            owner,
                            Some(room.record),
                            "seed {seed} left a vacated room at {}",
                            row.path
                        );
                    }
                }
                if !node.r.store().pending(None, 100).unwrap().is_empty() {
                    continue;
                }
                let held = node.r.store().holds().unwrap();
                for (path, (id, doc)) in records(node) {
                    if held.iter().any(|h| h.id == id || h.path == path)
                        || files(node).get(&path) != Some(&doc)
                    {
                        continue;
                    }
                    node.r
                        .fence_report(node.s, vec![claim(&path, false, &doc)])
                        .unwrap();
                    node.r.room_join(node.s, id).unwrap_or_else(|e| {
                        panic!("seed {seed} refused the settled {path}: {e:?}")
                    });
                    node.r.room_leave(node.s, id).unwrap();
                    node.r.fence_report(node.s, vec![]).unwrap();
                }
            }
        }
        if debug {
            eprintln!("TRACE {seed} {preferred} room={room} {:?}", pair.trace);
        }
        Ok(())
    })();
    if let Err(e) = result {
        ev.problems.insert(format!("action error {e}"));
    }

    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    (program, ev)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Profile {
    EditorControl,
    Ordinary,
    Room,
    FileManager,
}

fn explore(profile: Profile) {
    use std::sync::atomic::{AtomicU64, Ordering};
    let start = std::env::var("ROOM_SEQUENCE_START")
        .ok()
        .map_or(0, |n| n.parse().unwrap());
    let next = AtomicU64::new(start);
    let count = std::env::var("ROOM_SEQUENCE_COUNT")
        .ok()
        .map_or(10_000, |v| v.parse().unwrap());
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                loop {
                    let seed = next.fetch_add(1, Ordering::Relaxed);
                    if seed >= start + count {
                        break;
                    }
                    for preferred in 0..3 {
                        let room = profile != Profile::Ordinary;
                        let (tape, ev) = comparison(seed, preferred, room, None, profile);
                        eprintln!("PROGRAM\t{seed}\t{preferred}\t{}", tape.join("\t"));
                        eprintln!("END\t{seed}\t{preferred}\t{:?}", ev.problems);
                        if room {
                            let (_, control) =
                                comparison(seed, preferred, false, Some(&tape), profile);
                            eprintln!("CONTROL\t{seed}\t{preferred}\t{:?}", control.problems);
                        }
                    }
                }
            });
        }
    });
}
// Run on the reference checkout with this same test harness. Input lines
// come from PROGRAM in the room run on the candidate, including editor calls
// and their buffer hashes. A missing file or choice cannot be acted on.
#[test]
#[ignore = "compare literal room programs on main with the same editor"]
fn main_editor_controls() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let path = std::env::var("ROOM_SEQUENCE_EDITOR_TAPES").expect("path to room PROGRAM lines");
    let tapes = fs::read_to_string(path).unwrap();
    let programs: Vec<_> = tapes
        .lines()
        .filter_map(|s| s.strip_prefix("PROGRAM\t"))
        .collect();
    assert!(!programs.is_empty());
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                loop {
                    let Some(line) = programs.get(next.fetch_add(1, Ordering::Relaxed)) else {
                        break;
                    };
                    let mut fields = line.split('\t');
                    let seed = fields.next().unwrap().parse().unwrap();
                    let preferred = fields.next().unwrap().parse().unwrap();
                    let tape: Vec<_> = fields.map(str::to_owned).collect();
                    let (played, ev) =
                        comparison(seed, preferred, false, Some(&tape), Profile::EditorControl);
                    eprintln!("EDITOR\t{seed}\t{preferred}\t{:?}", ev.problems);
                    for skipped in played.iter().filter_map(|s| s.strip_prefix("unavailable ")) {
                        eprintln!("UNAVAILABLE\t{seed}\t{preferred}\t{skipped}");
                    }
                }
            });
        }
    });
}

#[test]
#[ignore = "cross-build ordinary file differential"]
fn ordinary_sequences() {
    explore(Profile::Ordinary);
}
#[test]
#[ignore = "room file differential"]
fn room_sequences() {
    explore(Profile::Room);
}
#[test]
#[ignore = "file manager operations on the room file"]
fn file_manager_sequences() {
    explore(Profile::FileManager);
}

#[cfg(unix)]
#[test]
#[ignore = "measure native reopen file I/O at 1,000 and 10,000 notes"]
fn a_room_move_uses_the_initial_walk_on_reopen() {
    use r::store::{Content, Expect, Publish, bucket16};
    let mut costs = Vec::new();
    for count in [1_000u128, 10_000] {
        let mut by_room = Vec::new();
        for in_room in [false, true] {
            let mut pair = Pair::new(19);
            let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
            if in_room {
                pair.step(Step::Report(PATH.into())).unwrap();
                pair.step(Step::Join(PATH.into())).unwrap();
            }
            pair.step(Step::Rename {
                peer: false,
                from: PATH.into(),
                to: "new/folder/c.md".into(),
            })
            .unwrap();
            pair.step(Step::Rename {
                peer: true,
                from: PATH.into(),
                to: "notes/b.md".into(),
            })
            .unwrap();
            // Install the unrelated notes in both the holder's confirmed index
            // and its disk index. Their publication is outside the measurement.
            let store = pair.holder.r.store_mut();
            let template = store.record(&RID).unwrap().unwrap();
            for start in (2..count).step_by(64) {
                let mut tx = Tx::default();
                for n in start..count.min(start + 64) {
                    let mut row = template.clone();
                    row.id = B16(n.to_be_bytes());
                    row.bucket = bucket16(&row.id);
                    row.path = format!("notes/cost-{n}.md");
                    row.path_key.clone_from(&row.path);
                    tx.publish.push(Publish::Write {
                        id: Some(row.id),
                        path: row.path.clone(),
                        expect: Expect::Absent,
                        content: Content::Text(row.doc.clone()),
                    });
                    tx.records_put.push(row);
                }
                assert!(store.commit(tx).unwrap().drifts.is_empty());
            }
            assert_eq!(u128::from(store.record_count().unwrap()), count);
            assert_eq!(has_room_file(&pair.holder, PATH), in_room);
            pair = pair.restart();
            // The daemon performs this first scan before its event loop starts.
            pair.holder.r.observe(None).unwrap();
            pair.holder.advance(3001);
            pair.holder.r.observe(None).unwrap();
            let store = pair.holder.r.store();
            let sys = store.platform().syscalls();
            let cost = [
                sys.stats,
                sys.file_opens,
                store.stats.files_read,
                sys.dir_opens,
            ];
            eprintln!(
                "REOPEN notes={count} room={in_room} stats={} file_opens={} files_read={} dir_opens={}",
                cost[0], cost[1], cost[2], cost[3]
            );
            by_room.push(cost);
            drop(pair);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
        }
        costs.push(std::array::from_fn::<_, 4, _>(|i| {
            i128::from(by_room[1][i]) - i128::from(by_room[0][i])
        }));
    }
    assert_eq!(costs[0], costs[1], "additional I/O must be constant");
}

#[derive(Clone, Copy)]
enum OrdinaryChange {
    Save,
    Unlink,
    SaveBeforeScan,
}

// Offline observation establishes a conflict. A write still awaiting its
// first scan when the peer publishes establishes an unknown-provenance hold.
fn ordinary_stale_choice(change: OrdinaryChange) -> Pair {
    let mut pair = Pair::new(2575);
    if !matches!(change, OrdinaryChange::SaveBeforeScan) {
        pair.step(Step::Link(false)).unwrap();
    }
    match change {
        OrdinaryChange::Unlink => {
            fs::remove_file(pair.holder.file()).unwrap();
            pair.holder.observe();
            pair.holder.advance(3_001);
            pair.holder.observe();
        }
        OrdinaryChange::Save | OrdinaryChange::SaveBeforeScan => {
            fs::write(pair.holder.file(), "lemon").unwrap();
            if matches!(change, OrdinaryChange::Save) {
                pair.holder.observe();
            }
        }
    }
    pair.peer.change(Some(DOCUMENT), "apple");
    pair.peer.drive();
    if pair.online {
        settle(&mut pair.peer, &mut pair.holder);
    } else {
        pair.step(Step::Link(true)).unwrap();
    }
    observe_pair(&mut pair.peer, &mut pair.holder);
    let shown = pair.holder.r.list_holds(pair.holder.s).unwrap();
    let [choice] = shown.as_slice() else {
        panic!("expected one ordinary choice, got {shown:?}");
    };
    assert_eq!(choice.id, RID);
    let (reason, mine) = match change {
        OrdinaryChange::Unlink => (w::client::HoldReason::Conflict, ""),
        OrdinaryChange::Save => (w::client::HoldReason::Conflict, "lemon"),
        OrdinaryChange::SaveBeforeScan => (w::client::HoldReason::UnknownProvenance, "lemon"),
    };
    assert_eq!(choice.reason, reason);
    assert_eq!(text(Some(&choice.mine)), Some(mine));
    assert_eq!(text(choice.theirs.as_ref()), Some("apple"));
    pair
}

#[test]
fn deleting_a_note_discards_its_confirmed_words_still_displayed_in_its_choice() {
    for separate_copy in [false, true] {
        let mut pair = ordinary_stale_choice(OrdinaryChange::Save);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        if separate_copy {
            fs::write(pair.holder.dir.join("vault/notes/copy.md"), "apple").unwrap();
        }
        pair.written = BTreeSet::from(["lemon".into(), "apple".into()]);
        let mut ev = Evidence::default();
        ev.remember_records(&pair);
        execute(
            &mut pair,
            &mut ev,
            Step::Delete {
                peer: true,
                path: PATH.into(),
            },
        )
        .unwrap();
        assert_eq!(pair.written.contains("apple"), separate_copy);
        assert!(pair.written.contains("lemon"));
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

fn ordinary_stale_answer(change: OrdinaryChange, later: Option<&str>, answers: &[usize]) {
    let wanted = if later.is_some() { "citrus" } else { "apple" };
    let mut losses = vec![];
    for answer in answers {
        let mut pair = ordinary_stale_choice(change);
        let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
        if let Some(later) = later {
            pair.peer.change(Some("apple"), later);
            pair.peer.drive();
        } else {
            pair.step(Step::Delete {
                peer: true,
                path: PATH.into(),
            })
            .unwrap();
        }
        settle(&mut pair.peer, &mut pair.holder);
        let current = pair.holder.r.store().record(&RID).unwrap();
        assert_eq!(current.as_ref().map(|r| r.doc.as_str()), later);
        let how = match answer {
            0 => r::api::HoldResolution::KeepMine,
            1 => r::api::HoldResolution::KeepBoth,
            2 => r::api::HoldResolution::TakeTheirs,
            _ => unreachable!(),
        };
        let result = pair.holder.r.resolve_hold(pair.holder.s, RID, how);
        settle_files(&mut pair).unwrap();
        pair.written.insert(wanted.into());
        let mut evidence = Evidence::default();
        inspect(&mut pair, &mut evidence, false);
        if !evidence.problems.is_empty() {
            losses.push((*answer, format!("{result:?}"), evidence.problems));
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
    assert!(
        losses.is_empty(),
        "selected or unseen text disappeared: {losses:?}"
    );
}

#[test]
#[ignore = "#2575: a deletion confirmed after a body choice can discard its displayed peer text"]
fn an_ordinary_body_choice_keeps_the_selected_peer_text_after_deletion() {
    ordinary_stale_answer(OrdinaryChange::Save, None, &[1, 2]);
}

#[test]
#[ignore = "#2575: an unlink choice can delete a peer edit made after the choice was shown"]
fn an_ordinary_unlink_choice_keeps_a_later_unseen_peer_word() {
    ordinary_stale_answer(OrdinaryChange::Unlink, Some("apple citrus"), &[0]);
}

#[test]
#[ignore = "#2575: a body choice can overwrite a peer edit made after the choice was shown"]
fn an_ordinary_body_choice_keeps_a_later_unseen_peer_word() {
    ordinary_stale_answer(OrdinaryChange::Save, Some("apple citrus"), &[0]);
}

#[test]
#[ignore = "#2575: a deletion confirmed after an unlink choice can discard its displayed peer text"]
fn an_ordinary_unlink_choice_keeps_the_selected_peer_text_after_deletion() {
    ordinary_stale_answer(OrdinaryChange::Unlink, None, &[1, 2]);
}

#[test]
#[ignore = "#2575: settling a queued unlink answer can discard a peer edit confirmed after the answer"]
fn an_ordinary_queued_unlink_answer_keeps_a_later_unseen_word() {
    let mut losses = vec![];
    for restart in [false, true] {
        let mut pair = ordinary_stale_choice(OrdinaryChange::Unlink);
        let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
        let base = if restart {
            pair.peer.change(Some("apple"), "apple amber");
            settle(&mut pair.peer, &mut pair.holder);
            "apple amber"
        } else {
            "apple"
        };
        pair.step(Step::Link(false)).unwrap();
        let receipt = pair
            .holder
            .r
            .resolve_hold(pair.holder.s, RID, r::api::HoldResolution::KeepMine)
            .unwrap();
        assert_eq!(receipt.state, w::client::ReceiptState::Pending);
        let later = format!("{base} citrus");
        pair.peer.change(Some(base), &later);
        pair.peer.drive();
        assert_eq!(
            pair.peer.r.store().record(&RID).unwrap().unwrap().doc,
            later
        );
        if restart {
            pair = pair.restart();
        } else {
            pair.step(Step::Link(true)).unwrap();
        }
        settle_files(&mut pair).unwrap();
        pair.written.insert("citrus".into());
        if restart {
            pair.written.insert("amber".into());
        }
        let mut evidence = Evidence::default();
        inspect(&mut pair, &mut evidence, false);
        if !evidence.problems.is_empty() {
            losses.push((restart, evidence.problems));
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
    assert!(
        losses.is_empty(),
        "queued answer discarded unseen words: {losses:?}"
    );
}

#[test]
#[ignore = "#2575: an unknown-provenance choice can overwrite a peer edit made after display"]
fn an_ordinary_unobserved_save_choice_keeps_a_later_unseen_peer_word() {
    ordinary_stale_answer(OrdinaryChange::SaveBeforeScan, Some("apple citrus"), &[0]);
}

#[test]
#[ignore = "#2575: answering a displayed deletion can remove a recreated record's unseen text"]
fn an_ordinary_empty_file_choice_keeps_a_word_in_the_recreated_record() {
    let mut pair = Pair::new(3057);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    let previous = "large prior text ".repeat(512);
    pair.peer.change(Some(DOCUMENT), &previous);
    settle(&mut pair.peer, &mut pair.holder);
    pair.holder.log.faults.item_bytes_limit = Some(4096);
    fs::write(pair.holder.file(), "").unwrap();
    pair.holder.observe();
    pair.holder.advance(101);
    pair.holder.observe();
    pair.holder.log.faults.item_bytes_limit = None;
    assert_eq!(pair.holder.r.refused_files().count(), 1);

    pair.step(Step::Delete {
        peer: true,
        path: PATH.into(),
    })
    .unwrap();
    observe_pair(&mut pair.peer, &mut pair.holder);
    if pair.holder.file().is_file() {
        pair.step(Step::Delete {
            peer: false,
            path: PATH.into(),
        })
        .unwrap();
    }
    pair.step(Step::Advance(3001)).unwrap();
    observe_pair(&mut pair.peer, &mut pair.holder);
    pair.peer.op(Op::Document(Document {
        id: RID,
        base: None,
        new: Some(DocVersion {
            path: PATH.into(),
            doc: Text::Inline("citrus".into()),
        }),
        if_revision: None,
    }));
    settle(&mut pair.peer, &mut pair.holder);
    let shown = pair.holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(shown.id, RID);
    assert_eq!(shown.reason, w::client::HoldReason::Conflict);
    assert!(!files(&pair.holder).contains_key(PATH));
    assert_eq!(text(Some(&shown.mine)), Some(""));
    assert_eq!(shown.theirs, None);
    assert_eq!(records(&pair.holder)[PATH], (RID, "citrus".to_owned()));
    pair.step(Step::Answer(false, RID, 0)).unwrap();
    settle_files(&mut pair).unwrap();
    pair.written.insert("citrus".into());
    let mut evidence = Evidence::default();
    inspect(&mut pair, &mut evidence, false);
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert!(
        !evidence.problems.contains("missing word citrus"),
        "{:?}",
        evidence.problems
    );
}

#[test]
fn a_peer_delete_checks_the_indexed_source_of_an_unsettled_move() {
    for room in [false, true] {
        for extra_word in [false, true] {
            let mut pair = Pair::new(4731);
            let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
            let mut evidence = Evidence::default();
            let b = "notes/b.md";
            let rename = |peer, from: &str, to: &str| Step::Rename {
                peer,
                from: from.into(),
                to: to.into(),
            };
            for step in [
                rename(true, PATH, b),
                Step::Edit {
                    peer: true,
                    header: true,
                    path: b.into(),
                },
                Step::Report(b.into()),
            ] {
                execute(&mut pair, &mut evidence, step).unwrap();
            }
            if room {
                pair.step(Step::Join(b.into())).unwrap();
            }
            execute(&mut pair, &mut evidence, rename(false, b, PATH)).unwrap();
            execute(&mut pair, &mut evidence, rename(true, b, PATH)).unwrap();
            let confirmed = records(&pair.peer)[PATH].1.clone();
            assert_eq!(files(&pair.holder)[PATH], confirmed);
            if extra_word {
                fs::write(pair.holder.file(), format!("{confirmed} cedar")).unwrap();
                pair.written.insert("cedar".into());
            }
            let protected =
                protected_after_peer_delete(&mut pair, &evidence, RID, PATH, &confirmed);
            assert_eq!(protected.contains("cedar"), extra_word);
            if !extra_word {
                assert!(protected.is_empty(), "{protected:?}");
            }
            execute(
                &mut pair,
                &mut evidence,
                Step::Delete {
                    peer: true,
                    path: PATH.into(),
                },
            )
            .unwrap();
            settle_files(&mut pair).unwrap();
            inspect(&mut pair, &mut evidence, false);
            assert!(
                !evidence.problems.contains("missing word cedar"),
                "room {room}: {:?}",
                evidence.problems
            );
            drop(pair);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
        }
    }
}

#[test]
fn a_moved_room_header_answer_keeps_its_confirmed_ancestor_across_restart() {
    for answer in 0..3 {
        let mut pair = Pair::new(1716);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        let c = "new/folder/c.md";
        pair.step(Step::Report(PATH.into())).unwrap();
        pair.step(Step::Join(PATH.into())).unwrap();
        let peer_edit = || Step::Edit {
            peer: true,
            header: true,
            path: PATH.into(),
        };
        pair.step(peer_edit()).unwrap();
        let peer_header = records(&pair.peer)[PATH].1.clone();
        let mine = DOCUMENT.replace("initial", "lemon initial");
        fs::write(pair.holder.file(), &mine).unwrap();
        pair.holder.observe();
        settle(&mut pair.peer, &mut pair.holder);
        let first = pair.holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(text(Some(&first.mine)), Some(mine.as_str()));
        assert_eq!(text(first.theirs.as_ref()), Some(peer_header.as_str()));
        pair.step(Step::Rename {
            peer: false,
            from: PATH.into(),
            to: c.into(),
        })
        .unwrap();
        pair.step(Step::Link(false)).unwrap();
        pair.step(peer_edit()).unwrap();
        assert!(pair.holder.r.store().disk_revision(PATH).is_some());
        pair.step_checking_destination(
            Step::Answer(false, RID, answer),
            (answer == 0).then_some(PATH),
        )
        .unwrap();
        pair = pair.restart();
        let mut evidence = Evidence::default();
        final_checks(&mut pair, &mut evidence, answer).unwrap();
        assert!(
            evidence.problems.is_empty(),
            "answer {answer}: {:?}",
            evidence.problems
        );
        for node in [&pair.holder, &pair.peer] {
            let docs = records(node);
            let (name, (_, record)) = docs.iter().find(|(_, r)| r.0 == RID).unwrap();
            assert_eq!(files(node)[name], *record);
            assert!(record.contains(&format!("final{}z", RID.to_hex())));
            if answer == 0 {
                assert!(record.contains("lemon"));
                assert!(
                    !docs
                        .values()
                        .any(|(id, doc)| *id != RID && doc.contains("lemon"))
                );
            }
            if answer == 1 {
                assert!(files(node).values().any(|text| text.contains("lemon")));
            }
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
fn answering_a_moved_room_choice_after_unlink_publishes_the_original_again() {
    for answer in 0..3 {
        let mut pair = Pair::new(3006);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        pair.step(Step::Report(PATH.into())).unwrap();
        pair.step(Step::Join(PATH.into())).unwrap();
        let mine = DOCUMENT.replace("paragraph", "lemon paragraph");
        pair.holder.report(pair.holder.s, &mine).unwrap();
        fs::write(pair.holder.file(), &mine).unwrap();
        pair.holder.observe();
        pair.step(Step::Report(PATH.into())).unwrap();
        let c = "new/folder/c.md";
        pair.step(Step::Rename {
            peer: true,
            from: PATH.into(),
            to: c.into(),
        })
        .unwrap();
        pair.step(Step::Delete {
            peer: false,
            path: PATH.into(),
        })
        .unwrap();
        let choice = pair.holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(choice.path, PATH);
        assert_eq!(text(Some(&choice.mine)), Some(mine.as_str()));
        assert_eq!(text(choice.theirs.as_ref()), Some(DOCUMENT));
        assert!(!files(&pair.holder).contains_key(PATH));
        pair.step(Step::Answer(false, RID, answer)).unwrap();
        let path = records(&pair.peer)
            .into_iter()
            .find(|(_, (id, _))| *id == RID)
            .unwrap()
            .0;
        if answer == 0 {
            assert_eq!(path, PATH);
        }
        let b = "notes/b.md";
        pair.step(Step::Rename {
            peer: true,
            from: path,
            to: b.into(),
        })
        .unwrap();
        pair.step(Step::Edit {
            peer: true,
            header: false,
            path: b.into(),
        })
        .unwrap();
        let mut evidence = Evidence::default();
        final_checks(&mut pair, &mut evidence, answer).unwrap();
        // The ordinary_equal_sides control on main has no b.md on the holder
        // until restart. Every chosen word is in the same record or conflict copy.
        assert!(!files(&pair.holder).contains_key(b));
        assert!(visible_choices(&mut pair).is_empty());
        pair = pair.restart();
        settle_files(&mut pair).unwrap();
        for node in [&pair.holder, &pair.peer] {
            let docs = records(node);
            assert_eq!(docs[b].0, RID);
            assert_eq!(files(node)[b], docs[b].1);
            assert_eq!(docs[b].1.contains("lemon"), answer == 0);
            assert_eq!(
                files(node).values().any(|doc| doc.contains("lemon")),
                answer != 2
            );
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
fn the_room_decides_a_paired_destination_from_its_latest_saved_header() {
    let c = "new/folder/c.md";
    for answer in 0..3 {
        let mut pair = Pair::new(3170);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        pair.step(Step::Report(PATH.into())).unwrap();
        pair.step(Step::Join(PATH.into())).unwrap();
        for peer in [false, true] {
            pair.step(Step::Rename {
                peer,
                from: PATH.into(),
                to: c.into(),
            })
            .unwrap();
        }
        for peer in [true, false] {
            pair.step(Step::Edit {
                peer,
                header: true,
                path: c.into(),
            })
            .unwrap();
        }
        let local = files(&pair.holder)[c].clone();
        let remote = records(&pair.peer)[c].1.clone();
        assert_ne!(local, remote);
        pair.step(Step::Advance(15_000)).unwrap();
        let hold = pair.holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(hold.path, c);
        assert_eq!(text(Some(&hold.mine)), Some(local.as_str()));
        assert_eq!(text(hold.theirs.as_ref()), Some(remote.as_str()));
        assert_eq!(files(&pair.holder)[c], local);
        pair.step(Step::Answer(false, RID, answer)).unwrap();
        let mut evidence = Evidence::default();
        final_checks(&mut pair, &mut evidence, answer).unwrap();
        assert!(
            evidence.problems.is_empty(),
            "answer {answer}: {:?}",
            evidence.problems
        );
        for node in [&pair.holder, &pair.peer] {
            let docs = records(node);
            assert_eq!(docs[c].0, RID);
            assert_eq!(docs[c].1, files(node)[c]);
            assert!(docs[c].1.contains(&format!("final{}z", RID.to_hex())));
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
#[ignore = "#2591: after an ordinary conflict and peer rename, Keep mine can leave the next peer edit unpublished"]
fn a_released_editor_file_receives_the_next_edit_after_keep_mine() {
    let mut pair = Pair::new(3065);
    let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
    let mine = DOCUMENT.replace("paragraph", "token00z paragraph");
    let theirs = DOCUMENT.replace("paragraph", "token01z paragraph");
    pair.step(Step::Link(false)).unwrap();
    fs::write(pair.holder.file(), &mine).unwrap();
    pair.holder.observe();
    pair.peer.change(Some(DOCUMENT), &theirs);
    pair.peer.drive();
    pair.step(Step::Link(true)).unwrap();
    observe_pair(&mut pair.peer, &mut pair.holder);
    let conflict = pair.holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(conflict.reason, w::client::HoldReason::Conflict);
    assert_eq!(text(Some(&conflict.mine)), Some(mine.as_str()));
    assert_eq!(text(conflict.theirs.as_ref()), Some(theirs.as_str()));

    let mut evidence = Evidence::default();
    replay_editor_call(
        &mut pair,
        &mut evidence,
        "editor clean 17e5ec23cf46cb9d96b722f5eba7ac4c6a0155e8bbfba75c4326eb3a6d11f72d notes/a.md",
    )
    .unwrap();
    pair.step(Step::Rename {
        peer: true,
        from: PATH.into(),
        to: "notes/b.md".into(),
    })
    .unwrap();
    final_checks(&mut pair, &mut evidence, 0).unwrap();
    let latest = records(&pair.peer)[PATH].clone();
    assert_eq!(latest.0, RID);
    assert!(latest.1.contains(&format!("final{}z", RID.to_hex())));
    assert_eq!(records(&pair.holder)[PATH], latest);
    let saved = files(&pair.holder)[PATH].clone();
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert_eq!(saved, latest.1);
}

#[test]
#[ignore = "#2490: after both sides delete a held note, Keep mine can recreate its record without its file"]
fn keep_mine_recreates_the_ordinary_file_after_both_deletes_and_a_restart() {
    let mut pair = Pair::new(4587);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    let path = "new/folder/c.md";
    let earlier = DOCUMENT.replace("initial", "earlier");
    let local = DOCUMENT.replace("initial", "token07z initial");
    pair.peer.change(Some(DOCUMENT), &earlier);
    pair.step(Step::Rename {
        peer: true,
        from: PATH.into(),
        to: path.into(),
    })
    .unwrap();
    pair.step(Step::Link(false)).unwrap();
    fs::write(pair.holder.dir.join("vault").join(path), &local).unwrap();
    pair.holder.observe();
    let version = |doc: String| DocVersion {
        path: path.into(),
        doc: Text::Inline(doc),
    };
    pair.peer.op(Op::Document(Document {
        id: RID,
        base: Some(version(earlier)),
        new: Some(version(DOCUMENT.into())),
        if_revision: None,
    }));
    pair.peer.drive();
    pair.step(Step::Link(true)).unwrap();
    observe_pair(&mut pair.peer, &mut pair.holder);
    let assert_displayed = |p: &Pair| {
        let shown = p.holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(shown.path, path);
        assert_eq!(shown.reason, w::client::HoldReason::Conflict);
        assert_eq!(text(Some(&shown.mine)), Some(local.as_str()));
        assert_eq!(text(shown.theirs.as_ref()), Some(DOCUMENT));
    };
    assert_displayed(&pair);
    for peer in [true, false] {
        pair.step(Step::Delete {
            peer,
            path: path.into(),
        })
        .unwrap();
    }
    pair = pair.restart();
    settle_files(&mut pair).unwrap();
    assert_displayed(&pair);
    assert!(!files(&pair.holder).contains_key(path));
    let mut evidence = Evidence::default();
    final_checks(&mut pair, &mut evidence, 0).unwrap();
    let latest = records(&pair.peer)[path].clone();
    assert_eq!(latest.0, RID);
    assert!(latest.1.starts_with(&local));
    assert_eq!(records(&pair.holder)[path], latest);
    let saved = files(&pair.holder).remove(path);
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert_eq!(saved, Some(latest.1));
}

#[test]
#[ignore = "#2591: Keep mine on an offline save against a peer rename can leave the chosen file at the abandoned name"]
fn keep_mine_after_an_offline_header_edit_publishes_at_the_chosen_name() {
    let mut pair = Pair::new(3092);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    let moved = "new/folder/c.md";
    let base = DOCUMENT.replace("paragraph", "token00z paragraph");
    let mine = base.replace("initial", "token09z token06z initial");
    let theirs = base.replace("initial", "token10z initial");
    pair.peer.change(Some(DOCUMENT), &base);
    settle(&mut pair.peer, &mut pair.holder);
    pair.step(Step::Link(false)).unwrap();
    pair.step(Step::Rename {
        peer: true,
        from: PATH.into(),
        to: moved.into(),
    })
    .unwrap();
    pair.edit_index = Some(9);
    pair.step(Step::SaveBuffer {
        path: PATH.into(),
        doc: mine.clone(),
    })
    .unwrap();
    let version = |doc| DocVersion {
        path: moved.into(),
        doc: Text::Inline(doc),
    };
    pair.peer.op(Op::Document(Document {
        id: RID,
        base: Some(version(base)),
        new: Some(version(theirs.clone())),
        if_revision: None,
    }));
    pair.peer.drive();
    pair.step(Step::Link(true)).unwrap();
    pair.step(Step::Release).unwrap();
    settle_files(&mut pair).unwrap();
    let shown = pair.holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(shown.path, PATH);
    assert_eq!(shown.reason, w::client::HoldReason::Conflict);
    assert_eq!(text(Some(&shown.mine)), Some(mine.as_str()));
    assert_eq!(text(shown.theirs.as_ref()), Some(theirs.as_str()));
    assert_eq!(files(&pair.holder)[moved], mine);
    assert!(!files(&pair.holder).contains_key(PATH));

    let mut evidence = Evidence::default();
    final_checks(&mut pair, &mut evidence, 0).unwrap();
    let latest = records(&pair.peer)[PATH].clone();
    assert_eq!(latest.0, RID);
    assert!(latest.1.starts_with(&mine));
    assert_eq!(records(&pair.holder)[PATH], latest);
    let mut saved = files(&pair.holder);
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert_eq!(
        (saved.remove(PATH), saved.remove(moved)),
        (Some(latest.1), None)
    );
}

#[test]
fn a_verified_move_carries_the_original_room_choice_after_the_record_is_deleted() {
    let b = "notes/b.md";
    let c = "new/folder/c.md";
    for answer in 0..3 {
        let mut pair = Pair::new(3109);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        let mine = DOCUMENT.replace("paragraph", "token00z paragraph");
        let mut evidence = Evidence::default();
        evidence.remember_records(&pair);
        execute(&mut pair, &mut evidence, Step::Report(PATH.into())).unwrap();
        execute(&mut pair, &mut evidence, Step::Join(PATH.into())).unwrap();
        let dirty = format!("editor dirty {} {PATH}", revision(mine.as_bytes()).to_hex());
        replay_editor_call(&mut pair, &mut evidence, &dirty).unwrap();
        pair.edit_index = Some(0);
        execute(
            &mut pair,
            &mut evidence,
            Step::SaveBuffer {
                path: PATH.into(),
                doc: mine.clone(),
            },
        )
        .unwrap();
        for (peer, from, to) in [
            (true, PATH, c),
            (false, PATH, b),
            (true, c, PATH),
            (true, PATH, b),
        ] {
            execute(
                &mut pair,
                &mut evidence,
                Step::Rename {
                    peer,
                    from: from.into(),
                    to: to.into(),
                },
            )
            .unwrap();
        }
        execute(
            &mut pair,
            &mut evidence,
            Step::Delete {
                peer: true,
                path: b.into(),
            },
        )
        .unwrap();
        settle_files(&mut pair).unwrap();
        let holds = visible_choices(&mut pair);
        // As in main's ordinary_equal_sides control, an ordinary move of
        // the handed-off draft leaves X's offer at a and opens another at b.
        assert_eq!(holds.len(), 2);
        for (peer, hold) in holds {
            assert!(!peer);
            assert_eq!(text(Some(&hold.mine)), Some(mine.as_str()));
            assert_eq!(hold.path, if hold.id == RID { PATH } else { b });
        }
        final_checks(&mut pair, &mut evidence, answer).unwrap();
        assert!(visible_choices(&mut pair).is_empty());
        if answer == 0 {
            assert!(!files(&pair.holder).contains_key(PATH));
        }
        pair = pair.restart();
        settle_files(&mut pair).unwrap();
        for node in [&pair.holder, &pair.peer] {
            let docs = records(node);
            let disk = files(node);
            assert_eq!(
                docs.values()
                    .filter(|(_, d)| d.contains("token00z"))
                    .count(),
                if answer == 2 { 0 } else { 2 }
            );
            for (path, (_, doc)) in &docs {
                assert_eq!(disk.get(path), Some(doc));
            }
            assert_eq!(docs.values().any(|(id, _)| *id == RID), answer == 0);
            if answer == 0 {
                assert_eq!(docs[PATH].0, RID);
                assert_ne!(docs[b].0, RID);
            }
            if answer == 1 {
                assert_eq!(docs.keys().filter(|n| n.contains("(conflict ")).count(), 2);
            }
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
fn an_unverified_room_file_that_disappears_releases_its_path_at_the_exit_deadline() {
    let c = "new/folder/c.md";
    for answer in 0..3 {
        let mut pair = Pair::new(4773);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        pair.step(Step::Rename {
            peer: false,
            from: PATH.into(),
            to: c.into(),
        })
        .unwrap();
        pair.step(Step::Edit {
            peer: true,
            header: true,
            path: PATH.into(),
        })
        .unwrap();
        pair.step(Step::Rename {
            peer: true,
            from: PATH.into(),
            to: c.into(),
        })
        .unwrap();
        let confirmed = records(&pair.peer)[c].1.clone();
        let mut evidence = Evidence::default();
        let call = format!(
            "editor clean {} {c}",
            revision(confirmed.as_bytes()).to_hex()
        );
        replay_editor_call(&mut pair, &mut evidence, &call).unwrap();
        pair.step(Step::Join(c.into())).unwrap();
        let before = pair.holder.r.store().editor_writes().unwrap();
        assert!(has_room_file(&pair.holder, c));
        assert!(before.iter().any(|r| r.path == c && r.disk.is_none()));
        pair.step(Step::Delete {
            peer: false,
            path: c.into(),
        })
        .unwrap();
        pair.step(Step::Leave).unwrap();
        pair.step(Step::Release).unwrap();
        pair.step(Step::Advance(14_999)).unwrap();
        assert!(has_room_file(&pair.holder, c));
        pair.step(Step::Advance(1)).unwrap();
        assert!(!has_room_file(&pair.holder, c));
        final_checks(&mut pair, &mut evidence, answer).unwrap();
        assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
        for node in [&pair.holder, &pair.peer] {
            if let Some((id, doc)) = records(node).get(c) {
                assert_eq!(*id, RID);
                assert!(doc.contains(&format!("final{}z", RID.to_hex())));
                assert_eq!(&files(node)[c], doc);
            }
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
#[ignore = "#2490: Keep mine on a moved ordinary choice can restore the original record without its file"]
fn keep_mine_restores_the_original_file_after_a_held_file_moves_and_the_peer_deletes_it() {
    let b = "notes/b.md";
    let c = "new/folder/c.md";
    let mut pair = Pair::new(3123);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    let earlier = DOCUMENT.replace("paragraph", "earlier");
    let mine = DOCUMENT.replace("paragraph", "token00z paragraph");
    pair.peer.change(Some(DOCUMENT), &earlier);
    settle(&mut pair.peer, &mut pair.holder);
    pair.step(Step::Link(false)).unwrap();
    fs::write(pair.holder.file(), &mine).unwrap();
    pair.holder.observe();
    pair.peer.change(Some(&earlier), DOCUMENT);
    pair.peer.drive();
    pair.step(Step::Link(true)).unwrap();
    observe_pair(&mut pair.peer, &mut pair.holder);
    pair.step(Step::Rename {
        peer: true,
        from: PATH.into(),
        to: c.into(),
    })
    .unwrap();
    let shown = pair.holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(shown.reason, w::client::HoldReason::Conflict);
    assert_eq!(shown.path, PATH);
    assert_eq!(text(Some(&shown.mine)), Some(mine.as_str()));
    assert_eq!(text(shown.theirs.as_ref()), Some(DOCUMENT));
    assert_eq!(files(&pair.holder).get(PATH), Some(&mine));
    assert!(!files(&pair.holder).contains_key(c));
    pair.step(Step::Rename {
        peer: false,
        from: PATH.into(),
        to: b.into(),
    })
    .unwrap();
    pair.step(Step::Delete {
        peer: true,
        path: c.into(),
    })
    .unwrap();
    pair = pair.restart();
    pair.step(Step::Advance(3_001)).unwrap();
    pair.step(Step::Advance(15_000)).unwrap();
    pair.step(Step::Link(false)).unwrap();
    let current = pair.holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!((current.mine, current.theirs), (shown.mine, shown.theirs));
    assert!(pair.holder.r.store().record(&RID).unwrap().is_none());
    pair.step(Step::Answer(false, RID, 0)).unwrap();
    pair.step(Step::Link(true)).unwrap();
    let mut evidence = Evidence::default();
    final_checks(&mut pair, &mut evidence, 0).unwrap();
    let (id, doc) = records(&pair.peer).remove(PATH).unwrap();
    assert_eq!(id, RID);
    assert!(doc.contains("token00z"));
    assert!(doc.contains(&format!("final{}z", RID.to_hex())));
    assert_eq!(records(&pair.holder).get(PATH), Some(&(id, doc.clone())));
    let actual = files(&pair.holder).remove(PATH);
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert_eq!(actual, Some(doc));
}

#[test]
fn a_room_exit_preserves_the_later_peer_body_after_a_moved_header_choice() {
    let b = "notes/b.md";
    let c = "new/folder/c.md";
    for answer in 0..3 {
        let mut p = Pair::new(5773);
        let dirs = [p.holder.dir.clone(), p.peer.dir.clone()];
        for action in [
            Step::Report(PATH.into()),
            Step::Join(PATH.into()),
            Step::Edit {
                peer: true,
                header: true,
                path: PATH.into(),
            },
            Step::Edit {
                peer: false,
                header: true,
                path: PATH.into(),
            },
            Step::Rename {
                peer: false,
                from: PATH.into(),
                to: c.into(),
            },
            Step::Rename {
                peer: true,
                from: PATH.into(),
                to: b.into(),
            },
            Step::Edit {
                peer: true,
                header: false,
                path: b.into(),
            },
            Step::Rename {
                peer: false,
                from: c.into(),
                to: b.into(),
            },
        ] {
            p.step(action).unwrap();
        }
        let peer_word = "token06z";
        let choice = p.holder.r.store().hold(&RID).unwrap().unwrap();
        assert!(!text(choice.theirs.as_ref()).unwrap().contains(peer_word));
        assert!(records(&p.peer)[b].1.contains(peer_word));
        p.step(Step::Answer(false, RID, 1)).unwrap();
        p = p.restart();
        let latest = edited_note(&files(&p.holder)[b], false, 11);
        p.edit_index = Some(11);
        p.step(Step::SaveBuffer {
            path: b.into(),
            doc: latest,
        })
        .unwrap();
        settle_files(&mut p).unwrap();
        let record = &records(&p.peer)[b].1;
        let choice = p.holder.r.store().hold(&RID).unwrap();
        assert!(
            record.contains(peer_word)
                || choice
                    .as_ref()
                    .and_then(|h| text(h.theirs.as_ref()))
                    .is_some_and(|doc| doc.contains(peer_word))
        );
        if !record.contains("token11z") || !record.contains(peer_word) {
            let h = choice.expect("the room exit must offer the two body edits");
            assert_eq!(h.id, RID);
            assert!(text(Some(&h.mine)).unwrap().contains("token11z"));
            assert!(text(h.theirs.as_ref()).unwrap().contains(peer_word));
        }
        let mut evidence = Evidence::default();
        final_checks(&mut p, &mut evidence, answer).unwrap();
        assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
        drop(p);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
fn take_theirs_discards_the_renamed_physical_file_and_protects_a_separate_copy() {
    let c = "new/folder/c.md";
    let b = "notes/b.md";
    for (copy, keep_source) in [(false, false), (true, false), (true, true)] {
        let mut p = Pair::new(5773);
        let dirs = [p.peer.dir.clone(), p.holder.dir.clone()];
        for (index, step) in [
            (0, Step::Report(PATH.into())),
            (0, Step::Join(PATH.into())),
            (
                1,
                Step::Edit {
                    peer: true,
                    header: true,
                    path: PATH.into(),
                },
            ),
            (
                3,
                Step::Edit {
                    peer: false,
                    header: true,
                    path: PATH.into(),
                },
            ),
        ] {
            p.edit_index = Some(index);
            p.step(step).unwrap();
        }
        let room = has_room_file(&p.holder, PATH);
        let source = p.holder.r.store().disk_state(PATH).unwrap();
        assert_eq!(source.id, Some(RID));
        let indexed_file = source.file_id;
        assert_eq!(indexed_file, physical_file(&p.holder, PATH));
        if copy {
            let to = p.holder.dir.join("vault").join(c);
            fs::create_dir_all(to.parent().unwrap()).unwrap();
            fs::copy(p.holder.file(), &to).unwrap();
            assert_ne!(indexed_file, physical_file(&p.holder, c));
            if !keep_source {
                fs::remove_file(p.holder.file()).unwrap();
            }
            p.holder.observe();
        } else {
            p.step(Step::Rename {
                peer: false,
                from: PATH.into(),
                to: c.into(),
            })
            .unwrap();
            assert_eq!(indexed_file, physical_file(&p.holder, c));
        }
        assert_eq!(
            observed_move_owner(&p.holder, c),
            (!keep_source).then_some(RID)
        );
        p.step(Step::Rename {
            peer: true,
            from: PATH.into(),
            to: b.into(),
        })
        .unwrap();
        p = p.restart();
        let choice = p.holder.r.store().hold(&RID).unwrap().unwrap();
        let mine = files(&p.holder)[c].clone();
        assert_eq!(text(Some(&choice.mine)), Some(mine.as_str()));
        assert_eq!(
            discarded_mine_file(&p, &p.holder, &Evidence::default(), &choice).as_deref(),
            (!keep_source).then_some(c)
        );
        let mut evidence = Evidence::default();
        execute(&mut p, &mut evidence, Step::Answer(false, RID, 2)).unwrap();
        p.step(Step::Advance(3_001)).unwrap();
        let copied = files(&p.holder).get(c) == Some(&mine);
        let offers_copy = p
            .holder
            .r
            .store()
            .holds()
            .unwrap()
            .iter()
            .any(|h| h.path == c && text(Some(&h.mine)) == Some(mine.as_str()));
        assert_eq!(copied || offers_copy, keep_source || !room);
        for node in [&p.peer, &p.holder] {
            let (id, doc) = &records(node)[b];
            assert_eq!(*id, RID);
            assert!(doc.contains("token01z"));
            if room || keep_source {
                assert_eq!(files(node).get(b), Some(doc));
            }
            if keep_source {
                assert!(
                    records(node)
                        .get(c)
                        .is_some_and(|(owner, doc)| *owner != RID && doc == &mine)
                        || node
                            .r
                            .store()
                            .holds()
                            .unwrap()
                            .iter()
                            .any(|h| h.path == c && text(Some(&h.mine)) == Some(mine.as_str()))
                );
            }
        }
        p.step(Step::Rename {
            peer: true,
            from: b.into(),
            to: PATH.into(),
        })
        .unwrap();
        // Resolve any further ordinary choice independently of the first one.
        final_checks(&mut p, &mut evidence, if keep_source { 1 } else { 2 }).unwrap();
        assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
        for node in [&p.peer, &p.holder] {
            assert_eq!(records(node)[PATH].0, RID);
            assert_eq!(files(node)[PATH], records(node)[PATH].1);
            if keep_source {
                assert!(files(node).values().any(|s| s.contains("token03z")));
            }
        }
        drop(p);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
fn confirmed_body_survives_the_moved_file_program_for_each_answer() {
    for answer in 0..3 {
        let (_, evidence) = comparison(5773, answer, true, None, Profile::FileManager);
        assert!(
            evidence.problems.is_empty(),
            "answer {answer}: {:?}",
            evidence.problems
        );
    }
}

#[test]
fn a_verified_move_followed_by_unlink_reaches_the_note_back_at_its_original_name() {
    let b = "notes/b.md";
    let c = "new/folder/c.md";
    let rename = |peer, from: &str, to: &str| Step::Rename {
        peer,
        from: from.into(),
        to: to.into(),
    };
    for answer in 0..3 {
        for with_save in [false, true] {
            let mut pair = Pair::new(279);
            let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
            let mut evidence = Evidence::default();
            for step in [
                Step::Report(PATH.into()),
                Step::Join(PATH.into()),
                rename(false, PATH, b),
                rename(true, PATH, c),
            ] {
                execute(&mut pair, &mut evidence, step).unwrap();
            }
            if with_save {
                for i in [2, 3] {
                    pair.edit_index = Some(i);
                    execute(
                        &mut pair,
                        &mut evidence,
                        Step::Edit {
                            peer: true,
                            header: false,
                            path: c.into(),
                        },
                    )
                    .unwrap();
                }
                for step in [
                    rename(true, c, b),
                    Step::Report(b.into()),
                    rename(true, b, c),
                ] {
                    execute(&mut pair, &mut evidence, step).unwrap();
                }
                pair.edit_index = Some(6);
                let doc = edited_note(&files(&pair.holder)[b], false, 6);
                let hash = revision(doc.as_bytes()).to_hex();
                replay_editor_call(
                    &mut pair,
                    &mut evidence,
                    &format!("editor dirty {hash} {b}"),
                )
                .unwrap();
                execute(
                    &mut pair,
                    &mut evidence,
                    Step::SaveBuffer {
                        path: b.into(),
                        doc,
                    },
                )
                .unwrap();
                replay_editor_call(
                    &mut pair,
                    &mut evidence,
                    &format!("editor clean {hash} {b}"),
                )
                .unwrap();
            }
            for step in [
                rename(true, c, PATH),
                Step::Delete {
                    peer: false,
                    path: b.into(),
                },
                Step::Advance(3_001),
                Step::Advance(3_001),
            ] {
                execute(&mut pair, &mut evidence, step).unwrap();
            }
            if with_save {
                execute(&mut pair, &mut evidence, Step::Link(false)).unwrap();
            } else {
                settle_files(&mut pair).unwrap();
                let hold = pair.holder.r.store().hold(&RID).unwrap().unwrap();
                assert_eq!(hold.reason, w::client::HoldReason::Conflict);
                assert_eq!(text(Some(&hold.mine)), Some(""));
                assert_eq!(text(hold.theirs.as_ref()), Some(DOCUMENT));
            }
            final_checks(&mut pair, &mut evidence, answer).unwrap();
            if !with_save {
                assert_eq!(
                    records(&pair.peer).get(PATH).map(|r| r.0),
                    (answer != 0).then_some(RID)
                );
            }
            drop(pair);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
            assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
        }
        let (_, generated) = comparison(279, answer, true, None, Profile::Room);
        assert!(generated.problems.is_empty(), "{:?}", generated.problems);
    }
}

#[test]
fn a_restored_ordinary_draft_receives_the_next_peer_edit() {
    let b = "notes/b.md";
    let c = "new/folder/c.md";
    let mut pair = Pair::new(392);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    for (peer, from, to) in [
        (false, PATH, b),
        (true, PATH, c),
        (true, c, b),
        (true, b, PATH),
    ] {
        pair.step(Step::Rename {
            peer,
            from: from.into(),
            to: to.into(),
        })
        .unwrap();
    }
    pair.edit_index = Some(9);
    pair.step(Step::Edit {
        peer: true,
        header: false,
        path: PATH.into(),
    })
    .unwrap();
    pair.step(Step::Delete {
        peer: true,
        path: PATH.into(),
    })
    .unwrap();
    pair.step(Step::Link(false)).unwrap();
    pair.step(Step::Release).unwrap();
    pair.step(Step::Advance(3_001)).unwrap();
    pair = pair.restart();
    settle_files(&mut pair).unwrap();
    fs::write(pair.holder.dir.join("vault").join(b), DOCUMENT).unwrap();
    let holds = pair.holder.r.store().holds().unwrap();
    let held = holds.iter().find(|h| h.path == b).unwrap();
    assert_ne!(held.id, RID);
    assert_eq!(held.reason, w::client::HoldReason::UnknownProvenance);
    assert_eq!(text(Some(&held.mine)), Some(DOCUMENT));
    assert!(held.base.is_none() && held.theirs.is_none());
    assert!(!records(&pair.peer).contains_key(b));
    let mut ev = Evidence::default();
    execute(&mut pair, &mut ev, Step::Answer(false, held.id, 0)).unwrap();
    settle_files(&mut pair).unwrap();
    assert!(pair.holder.r.store().holds().unwrap().is_empty());
    final_checks(&mut pair, &mut ev, 0).unwrap();
    let (id, record) = records(&pair.peer).remove(b).unwrap();
    assert_eq!(id, held.id);
    let local = files(&pair.holder).remove(b);
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert_eq!(local, Some(record));
}

#[test]
#[ignore = "#2591: an ordinary offline conflict can leave the holder's file behind its answered record"]
fn a_conflict_from_an_offline_edit_receives_the_next_peer_edit_after_each_answer() {
    let b = "notes/b.md";
    let mut results = Vec::new();
    for answer in 0..3 {
        let mut pair = Pair::new(470);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        pair.step(Step::Rename {
            peer: true,
            from: PATH.into(),
            to: b.into(),
        })
        .unwrap();
        settle_files(&mut pair).unwrap();
        pair.step(Step::Link(false)).unwrap();
        pair.step(Step::Advance(15_000)).unwrap();
        for (i, header) in [(4, true), (5, false)] {
            pair.edit_index = Some(i);
            pair.step(Step::Edit {
                peer: true,
                header,
                path: b.into(),
            })
            .unwrap();
        }
        pair.step(Step::Delete {
            peer: true,
            path: b.into(),
        })
        .unwrap();
        pair.edit_index = Some(8);
        pair.step(Step::Edit {
            peer: false,
            header: false,
            path: b.into(),
        })
        .unwrap();
        pair.step(Step::Link(true)).unwrap();
        settle_files(&mut pair).unwrap();
        let h = pair.holder.r.store().hold(&RID).unwrap().unwrap();
        let mine = edited_note(DOCUMENT, false, 8);
        let theirs = edited_note(&edited_note(DOCUMENT, true, 4), false, 5);
        assert_eq!(h.reason, w::client::HoldReason::Conflict);
        assert_eq!(h.path, b);
        assert_eq!(text(h.base.as_ref()), Some(DOCUMENT));
        assert_eq!(text(Some(&h.mine)), Some(mine.as_str()));
        assert_eq!(text(h.theirs.as_ref()), Some(theirs.as_str()));
        assert_eq!(files(&pair.holder)[b], edited_note(&mine, true, 4));
        assert_eq!(records(&pair.holder)[b], (RID, theirs));
        let mut ev = Evidence::default();
        final_checks(&mut pair, &mut ev, answer).unwrap();
        let (_, record) = records(&pair.peer).remove(b).unwrap();
        results.push((files(&pair.holder).remove(b), record));
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
    for (answer, (local, record)) in results.into_iter().enumerate() {
        assert_eq!(local, Some(record), "answer {answer}");
    }
}

#[test]
fn deleting_the_original_after_two_local_moves_keeps_the_second_note() {
    let second = B16([32; 16]);
    let expected = format!("{DOCUMENT}\nfinal{}z", second.to_hex());
    for answer in 0..3 {
        let mut pair = Pair::new(899);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        let mut evidence = Evidence::default();
        evidence.remember_records(&pair);
        let b = "notes/b.md";
        let rename = |peer, from: &str, to: &str| Step::Rename {
            peer,
            from: from.into(),
            to: to.into(),
        };
        pair.edit_index = Some(3);
        for op in [
            Step::Report(PATH.into()),
            Step::Join(PATH.into()),
            rename(false, PATH, b),
            rename(false, NAMES[1], PATH),
            rename(true, PATH, b),
            Step::Release,
            Step::Edit {
                peer: false,
                header: true,
                path: b.into(),
            },
            Step::Leave,
            Step::Link(false),
            Step::Report(b.into()),
        ] {
            execute(&mut pair, &mut evidence, op).unwrap();
        }
        let choices = visible_choices(&mut pair);
        assert_eq!(choices.len(), 1);
        let (dev, hold) = &choices[0];
        for op in [
            Step::Answer(*dev, hold.id, answer),
            Step::Advance(15_000),
            Step::Link(true),
            Step::Delete {
                peer: true,
                path: b.into(),
            },
            Step::Advance(3_001),
            Step::Advance(3_001),
            Step::Link(false),
        ] {
            execute(&mut pair, &mut evidence, op).unwrap();
        }
        pair = pair.restart();
        final_checks(&mut pair, &mut evidence, answer).unwrap();
        for node in [&pair.holder, &pair.peer] {
            let confirmed = records(node);
            assert!(confirmed.values().all(|(id, _)| *id != RID));
            let (path, (_, doc)) = confirmed.iter().find(|(_, (id, _))| *id == second).unwrap();
            assert_eq!(doc, &expected);
            assert_eq!(files(node).get(path), Some(doc));
        }
        assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
fn a_saved_header_at_the_waiting_room_source_survives_the_peer_delete() {
    let c = "new/folder/c.md";
    let rename = |peer, from: &str, to: &str| Step::Rename {
        peer,
        from: from.into(),
        to: to.into(),
    };
    for answer in 0..3 {
        for restart_before_pair in [false, true] {
            let mut p = Pair::new(415);
            let dirs = [p.holder.dir.clone(), p.peer.dir.clone()];
            let mut ev = Evidence::default();
            ev.remember_records(&p);
            for step in [
                Step::Report(PATH.into()),
                Step::Join(PATH.into()),
                Step::Delete {
                    peer: false,
                    path: PATH.into(),
                },
            ] {
                execute(&mut p, &mut ev, step).unwrap();
            }
            p = p.restart();
            for step in [
                rename(true, PATH, DEST),
                rename(false, NAMES[1], PATH),
                Step::Edit {
                    peer: false,
                    header: true,
                    path: PATH.into(),
                },
                rename(false, PATH, c),
                rename(false, c, DEST),
                Step::Delete {
                    peer: true,
                    path: DEST.into(),
                },
            ] {
                p.edit_index = Some(4);
                execute(&mut p, &mut ev, step).unwrap();
            }
            let saved = files(&p.holder)[DEST].clone();
            assert!(saved.contains("token04z"));
            if restart_before_pair {
                p = p.restart();
            } else {
                execute(&mut p, &mut ev, Step::Advance(3001)).unwrap();
            }
            p = p.restart();
            execute(&mut p, &mut ev, Step::Link(false)).unwrap();
            p = p.restart();
            if restart_before_pair {
                settle_files(&mut p).unwrap();
                let offers = visible_choices(&mut p);
                assert_eq!(offers.len(), 1);
                let (peer, choice) = &offers[0];
                assert!(!peer);
                assert_eq!(choice.path, DEST);
                assert_eq!(text(Some(&choice.mine)), Some(saved.as_str()));
                assert!(choice.theirs.is_none());
                assert_eq!(
                    files(&p.holder),
                    BTreeMap::from([(DEST.into(), saved.clone())])
                );
                assert!(files(&p.peer).is_empty());
                assert!(records(&p.holder).is_empty() && records(&p.peer).is_empty());
                execute(&mut p, &mut ev, Step::Answer(false, choice.id, answer)).unwrap();
            }
            final_checks(&mut p, &mut ev, answer).unwrap();
            for node in [&p.holder, &p.peer] {
                let docs = records(node);
                let found = docs.iter().any(|(path, (id, doc))| {
                    (restart_before_pair || *id == B16([32; 16]))
                        && doc.contains("token04z")
                        && files(node).get(path) == Some(doc)
                });
                assert_eq!(found, !restart_before_pair || answer != 2);
            }
            drop(p);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
            assert!(!ev.problems.contains("missing word token04z"));
            if !restart_before_pair {
                assert!(ev.problems.is_empty(), "{:?}", ev.problems);
            }
        }
    }
}

#[test]
fn unlinking_both_names_of_the_room_file_settles_the_missing_destination() {
    let c = "new/folder/c.md";
    for answer in 0..3 {
        let (_, full) = comparison(875, answer, true, None, Profile::Room);
        assert!(full.problems.is_empty(), "{:?}", full.problems);
        let mut pair = Pair::new(875);
        let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
        let mut ev = Evidence::default();
        for step in [
            Step::Report(PATH.into()),
            Step::Join(PATH.into()),
            Step::Rename {
                peer: false,
                from: PATH.into(),
                to: c.into(),
            },
            Step::Rename {
                peer: true,
                from: PATH.into(),
                to: c.into(),
            },
            Step::Report(c.into()),
            Step::Delete {
                peer: false,
                path: c.into(),
            },
            Step::Link(false),
            Step::Leave,
            Step::Rename {
                peer: true,
                from: c.into(),
                to: "notes/b.md".into(),
            },
            Step::Advance(3001),
            Step::Advance(15000),
            Step::Advance(15000),
        ] {
            execute(&mut pair, &mut ev, step).unwrap();
        }
        final_checks(&mut pair, &mut ev, answer).unwrap();
        assert!(!files(&pair.holder).contains_key(c));
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
        assert!(ev.problems.is_empty(), "{:?}", ev.problems);
    }
}

#[test]
fn a_peer_delete_follows_the_verified_room_file_to_its_reported_name() {
    for answer in 0..3 {
        let (_, full) = comparison(392, answer, true, None, Profile::Room);
        assert!(full.problems.is_empty(), "{:?}", full.problems);
        for extra in [false, true] {
            let mut p = Pair::new(392);
            let dirs = [p.holder.dir.clone(), p.peer.dir.clone()];
            let mut ev = Evidence::default();
            ev.remember_records(&p);
            for step in [
                Step::Report(PATH.into()),
                Step::Join(PATH.into()),
                Step::Rename {
                    peer: false,
                    from: PATH.into(),
                    to: DEST.into(),
                },
                Step::Edit {
                    peer: true,
                    header: false,
                    path: PATH.into(),
                },
                Step::Rename {
                    peer: true,
                    from: PATH.into(),
                    to: DEST.into(),
                },
            ] {
                execute(&mut p, &mut ev, step).unwrap();
            }
            p = p.restart();
            execute(&mut p, &mut ev, Step::Report(DEST.into())).unwrap();
            if extra {
                p.edit_index = Some(7);
                execute(
                    &mut p,
                    &mut ev,
                    Step::Edit {
                        peer: false,
                        header: true,
                        path: DEST.into(),
                    },
                )
                .unwrap();
            }
            execute(
                &mut p,
                &mut ev,
                Step::Delete {
                    peer: true,
                    path: DEST.into(),
                },
            )
            .unwrap();
            execute(&mut p, &mut ev, Step::Advance(3001)).unwrap();
            settle_files(&mut p).unwrap();
            let choices = visible_choices(&mut p);
            if extra {
                assert!(choices.iter().any(|(peer, h)| !peer
                    && h.id == RID
                    && h.path == DEST
                    && text(Some(&h.mine)).is_some_and(|doc| doc.contains("token07z"))));
            } else {
                assert!(choices.is_empty(), "{choices:?}");
                assert!(!files(&p.holder).contains_key(DEST));
            }
            final_checks(&mut p, &mut ev, answer).unwrap();
            drop(p);
            for dir in dirs {
                fs::remove_dir_all(dir).unwrap();
            }
            assert!(ev.problems.is_empty(), "{:?}", ev.problems);
        }
    }
}

#[test]
fn a_delayed_room_move_updates_the_choice_already_at_its_destination() {
    for answer in 0..3 {
        let mut pair = Pair::new(1379);
        let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
        let mut ev = Evidence::default();
        let c = "new/folder/c.md";
        let rename = |peer, from: &str, to: &str| Step::Rename {
            peer,
            from: from.into(),
            to: to.into(),
        };
        for step in [
            Step::Report(PATH.into()),
            Step::Join(PATH.into()),
            rename(false, PATH, c),
            rename(true, PATH, c),
            Step::Report(c.into()),
        ] {
            execute(&mut pair, &mut ev, step).unwrap();
        }
        pair.edit_index = Some(2);
        let draft = edited_note(&files(&pair.holder)[c], false, 2);
        let hash = revision(draft.as_bytes()).to_hex();
        replay_editor_call(&mut pair, &mut ev, &format!("editor dirty {hash} {c}")).unwrap();
        execute(
            &mut pair,
            &mut ev,
            Step::SaveBuffer {
                path: c.into(),
                doc: draft,
            },
        )
        .unwrap();
        replay_editor_call(&mut pair, &mut ev, &format!("editor clean {hash} {c}")).unwrap();
        for step in [
            Step::Link(false),
            Step::Leave,
            rename(true, c, PATH),
            Step::Restart,
            Step::Link(false),
            Step::Delete {
                peer: true,
                path: PATH.into(),
            },
            Step::Link(true),
            Step::Edit {
                peer: false,
                header: true,
                path: c.into(),
            },
            Step::Restart,
            Step::Advance(3_001),
        ] {
            if step == Step::Restart {
                pair = pair.restart();
                if pair
                    .holder
                    .r
                    .store()
                    .record(&RID)
                    .unwrap()
                    .is_some_and(|r| r.path == PATH)
                {
                    // Reopen can read c but the watcher has not paired it. An
                    // ordinary_absent_base_handoff is only valid after verification.
                    assert!(has_room_file(&pair.holder, c));
                    assert!(pair.holder.r.store().testing_waits_for_move(c));
                    assert!(pair.holder.r.store().disk_revision(c).is_none());
                    assert!(pair.holder.r.store().hold(&RID).unwrap().is_none());
                }
            } else {
                execute(&mut pair, &mut ev, step).unwrap();
            }
        }
        let offered = pair
            .holder
            .r
            .store()
            .hold(&RID)
            .unwrap()
            .expect("verified draft");
        assert_eq!(offered.path, c);
        assert_eq!(
            pair.holder.r.store().disk_state(c).map(|d| (d.id, d.rev)),
            Some((
                Some(RID),
                revision(text(Some(&offered.mine)).unwrap().as_bytes())
            ))
        );
        final_checks(&mut pair, &mut ev, answer).unwrap();
        let answers: Vec<_> = pair
            .trace
            .iter()
            .filter(|s| s.starts_with("holder chooses "))
            .collect();
        assert!(!answers.is_empty());
        assert!(
            answers.iter().all(|s| s.ends_with(&RID.to_hex())),
            "{answers:?}"
        );
        for node in [&pair.holder, &pair.peer] {
            for (path, (_, document)) in records(node) {
                assert_eq!(files(node).get(&path), Some(&document));
            }
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
        assert!(ev.problems.is_empty(), "answer {answer}: {:?}", ev.problems);
    }
}

#[test]
fn an_offline_room_header_answer_keeps_the_selected_title_after_peer_renames() {
    let mut p = Pair::new(9868);
    let dirs = [p.peer.dir.clone(), p.holder.dir.clone()];
    let c = "new/folder/c.md";
    let mine = edited_note(DOCUMENT, true, 1);
    p.step(Step::Report(PATH.into())).unwrap();
    p.step(Step::Join(PATH.into())).unwrap();
    p = p.restart();
    p.step(Step::SaveBuffer {
        path: PATH.into(),
        doc: mine.clone(),
    })
    .unwrap();
    p.step(Step::Edit {
        peer: true,
        header: true,
        path: PATH.into(),
    })
    .unwrap();
    p.step(Step::Link(false)).unwrap();
    p.step(Step::Advance(15_000)).unwrap();
    assert_eq!(
        text(Some(&p.holder.r.store().hold(&RID).unwrap().unwrap().mine)),
        Some(mine.as_str())
    );
    p.step(Step::Answer(false, RID, 0)).unwrap();
    let rename = |peer, from: &str, to: &str| Step::Rename {
        peer,
        from: from.into(),
        to: to.into(),
    };
    p.step(rename(false, PATH, DEST)).unwrap();
    p.step(rename(true, PATH, c)).unwrap();
    p.step(Step::Edit {
        peer: true,
        header: true,
        path: c.into(),
    })
    .unwrap();
    p.step(rename(true, c, PATH)).unwrap();
    settle_files(&mut p).unwrap();
    let mut ev = Evidence::default();
    p.written = BTreeSet::from(["token01z".into()]);
    inspect(&mut p, &mut ev, false);
    drop(p);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert!(
        !ev.problems.contains("missing word token01z"),
        "the offline-selected title must be confirmed or remain available"
    );
}

#[test]
fn an_answered_room_move_keeps_the_newer_header_in_the_physical_file() {
    let mut p = Pair::new(6313);
    let dirs = [p.peer.dir.clone(), p.holder.dir.clone()];
    let c = "new/folder/c.md";
    let first = edited_note(DOCUMENT, true, 1);
    let later = edited_note(&first, true, 2);
    p.step(Step::Join(PATH.into())).unwrap();
    p.step(Step::Link(false)).unwrap();
    for doc in [&first, &later] {
        p.holder
            .r
            .fence_report(p.holder.s, vec![claim(PATH, true, doc)])
            .unwrap();
        p.claim = Some(PATH.into());
        p.step(Step::SaveBuffer {
            path: PATH.into(),
            doc: doc.clone(),
        })
        .unwrap();
        p.holder
            .r
            .fence_report(p.holder.s, vec![claim(PATH, false, doc)])
            .unwrap();
    }
    let body_ahead = edited_note(&later, false, 3);
    p.holder
        .r
        .fence_report(p.holder.s, vec![claim(PATH, true, &body_ahead)])
        .unwrap();
    p.step(Step::SaveBuffer {
        path: PATH.into(),
        doc: body_ahead.clone(),
    })
    .unwrap();
    p.holder
        .r
        .fence_report(p.holder.s, vec![claim(PATH, false, &body_ahead)])
        .unwrap();
    p.step(Step::Release).unwrap();
    p.step(Step::Rename {
        peer: false,
        from: PATH.into(),
        to: c.into(),
    })
    .unwrap();
    p.step(Step::Edit {
        peer: true,
        header: true,
        path: PATH.into(),
    })
    .unwrap();
    p.step(Step::Link(true)).unwrap();
    p.step(Step::Delete {
        peer: true,
        path: PATH.into(),
    })
    .unwrap();
    let h = p.holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(text(Some(&h.mine)), Some(later.as_str()));
    assert_eq!(files(&p.holder)[c], body_ahead);
    p.step_checking_destination(Step::Answer(false, RID, 0), Some(&h.path))
        .unwrap();
    settle_files(&mut p).unwrap();
    let mut ev = Evidence::default();
    p.written = BTreeSet::from(["token02z".into()]);
    inspect(&mut p, &mut ev, false);
    drop(p);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert!(
        !ev.problems.contains("missing word token02z"),
        "the physical header was never shown or discarded"
    );
}

#[test]
fn an_observation_of_the_current_room_file_settles_a_row_without_a_disk_ancestor() {
    let mut p = Pair::new(2678);
    let dirs = [p.peer.dir.clone(), p.holder.dir.clone()];
    let c = "new/folder/c.md";
    p.step(Step::Join(PATH.into())).unwrap();
    for peer in [false, true] {
        p.step(Step::Rename {
            peer,
            from: PATH.into(),
            to: c.into(),
        })
        .unwrap();
    }
    p.step(Step::Report(c.into())).unwrap();
    p = p.restart();
    for _ in 0..2 {
        p.step(Step::Advance(3001)).unwrap();
    }
    settle_files(&mut p).unwrap();
    p.step(Step::Edit {
        peer: true,
        header: false,
        path: c.into(),
    })
    .unwrap();
    settle_files(&mut p).unwrap();
    let confirmed = p.peer.r.store().record(&RID).unwrap().unwrap();
    assert_eq!(confirmed.path, c);
    for node in [&p.peer, &p.holder] {
        assert_eq!(files(node)[c], confirmed.doc);
        assert!(node.r.store().holds().unwrap().is_empty());
    }
    drop(p);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
#[ignore = "#2575: an unknown-provenance unlink answer after restart can delete two unseen peer edits"]
fn an_ordinary_unobserved_unlink_keeps_peer_edits_confirmed_before_restart() {
    let mut p = Pair::new(3304);
    let dirs = [p.holder.dir.clone(), p.peer.dir.clone()];
    p.step(Step::Rename {
        peer: true,
        from: PATH.into(),
        to: DEST.into(),
    })
    .unwrap();
    settle_files(&mut p).unwrap();
    let source = p.holder.dir.join("vault").join(DEST);
    let mine = edited_note(DOCUMENT, false, 0);
    fs::write(&source, &mine).unwrap();
    let edit = |p: &mut Pair, header, index| {
        p.edit_index = Some(index);
        p.step(Step::Edit {
            peer: true,
            header,
            path: DEST.into(),
        })
        .unwrap();
    };
    let shown = edited_note(&edited_note(DOCUMENT, false, 2), false, 7);
    let version = |doc: &str| DocVersion {
        path: DEST.into(),
        doc: Text::Inline(doc.into()),
    };
    p.peer.op(Op::Document(Document {
        id: RID,
        base: Some(version(DOCUMENT)),
        new: Some(version(&shown)),
        if_revision: None,
    }));
    p.peer.drive();
    settle(&mut p.peer, &mut p.holder);
    observe_pair(&mut p.peer, &mut p.holder);
    let check = |p: &Pair, local: &str| {
        let h = p.holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(h.path, DEST);
        assert_eq!(h.reason, w::client::HoldReason::UnknownProvenance);
        assert!(h.base.is_none());
        assert_eq!(text(Some(&h.mine)), Some(local));
        assert_eq!(text(h.theirs.as_ref()), Some(shown.as_str()));
    };
    check(&p, &mine);
    p.create(PATH);
    observe_pair(&mut p.peer, &mut p.holder);
    fs::write(p.holder.file(), &mine).unwrap();
    p.step(Step::Delete {
        peer: true,
        path: PATH.into(),
    })
    .unwrap();
    observe_pair(&mut p.peer, &mut p.holder);
    let second = p
        .holder
        .r
        .store()
        .holds()
        .unwrap()
        .into_iter()
        .find(|h| h.path == PATH && h.id != RID)
        .unwrap();
    assert_eq!(second.reason, w::client::HoldReason::UnknownProvenance);
    assert!(second.base.is_none() && second.theirs.is_none());
    assert_eq!(text(Some(&second.mine)), Some(mine.as_str()));
    fs::remove_file(&source).unwrap();
    for (header, index) in [(false, 9), (true, 10)] {
        edit(&mut p, header, index);
        check(&p, &mine);
    }
    p = p.restart();
    p.step(Step::Advance(310_000)).unwrap();
    settle_files(&mut p).unwrap();
    check(&p, "");
    assert!(!source.exists());
    let mut evidence = Evidence::default();
    execute(&mut p, &mut evidence, Step::Answer(false, second.id, 0)).unwrap();
    settle_files(&mut p).unwrap();
    check(&p, "");
    let current = &p.holder.r.store().record(&RID).unwrap().unwrap().doc;
    assert!(current.contains("token09z") && current.contains("token10z"));
    execute(&mut p, &mut evidence, Step::Answer(false, RID, 0)).unwrap();
    settle_files(&mut p).unwrap();
    p.written = BTreeSet::from(["token09z".into(), "token10z".into()]);
    inspect(&mut p, &mut evidence, false);
    drop(p);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert!(evidence.problems.is_empty(), "{:?}", evidence.problems);
}

#[test]
#[ignore = "#2575: Take theirs can discard the displayed peer text after an unobserved save and peer deletion"]
fn an_ordinary_unobserved_save_keeps_the_selected_peer_text_after_deletion() {
    ordinary_stale_answer(OrdinaryChange::SaveBeforeScan, None, &[2]);
}

#[test]
#[ignore = "an ordinary queued unlink can remove the only peer file and record carrying a held draft"]
fn moving_a_held_file_over_another_note_keeps_the_word_after_its_queued_unlink() {
    let c = "notes/prior.md";
    let other = "notes/a1.md";
    let mine = edited_note(DOCUMENT, false, 0);
    let rename = |peer, from: &str, to: &str| Step::Rename {
        peer,
        from: from.into(),
        to: to.into(),
    };
    for answer in [1, 2] {
        let mut p = Pair::new(6627);
        let dirs = [p.peer.dir.clone(), p.holder.dir.clone()];
        p.step(rename(true, PATH, c)).unwrap();
        settle_files(&mut p).unwrap();
        p.step(Step::Link(false)).unwrap();
        let source = p.holder.dir.join("vault").join(c);
        fs::write(&source, &mine).unwrap();
        fs::rename(source, p.holder.file()).unwrap();
        p.holder.observe();
        p.holder.advance(3001);
        p.holder.observe();
        p.step(rename(true, c, DEST)).unwrap();
        p.step(Step::Link(true)).unwrap();
        observe_pair(&mut p.peer, &mut p.holder);
        let v = |doc: String| DocVersion {
            path: DEST.into(),
            doc: Text::Inline(doc),
        };
        let original = p.peer.r.store().record(&RID).unwrap().unwrap();
        p.peer.op(Op::Document(Document {
            id: RID,
            base: Some(v(original.doc)),
            new: Some(v(DOCUMENT.into())),
            if_revision: None,
        }));
        p.peer.drive();
        settle(&mut p.peer, &mut p.holder);
        let h = p.holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(h.path, PATH);
        assert_eq!(h.reason, w::client::HoldReason::Conflict);
        assert_eq!(text(h.base.as_ref()), Some(DOCUMENT));
        assert_eq!(text(Some(&h.mine)), Some(mine.as_str()));
        assert_eq!(text(h.theirs.as_ref()), Some(DOCUMENT));
        p.step(rename(false, PATH, other)).unwrap();
        p.edit_index = Some(3);
        p.step(Step::Edit {
            peer: true,
            header: false,
            path: DEST.into(),
        })
        .unwrap();
        p = p.restart().restart();
        p.step(rename(false, other, DEST)).unwrap();
        p.holder
            .r
            .fence_report(p.holder.s, vec![claim(DEST, false, &mine)])
            .unwrap();
        p.claim = Some(DEST.into());
        p.step(Step::Link(false)).unwrap();
        p.step(Step::Advance(15_000)).unwrap();
        p.step(Step::Delete {
            peer: false,
            path: DEST.into(),
        })
        .unwrap();
        for (index, wait) in [(9, true), (11, false)] {
            p.edit_index = Some(index);
            p.step(Step::Edit {
                peer: true,
                header: true,
                path: DEST.into(),
            })
            .unwrap();
            if wait {
                p.step(Step::Advance(3001)).unwrap();
            }
        }
        assert_eq!(records(&p.peer)[other].1, mine);
        assert_eq!(files(&p.peer)[other], mine);
        p.step(Step::Link(true)).unwrap();
        let mut evidence = Evidence::default();
        p.written = BTreeSet::from(["token00z".into()]);
        inspect(&mut p, &mut evidence, false);
        let lost_on_reconnect = evidence.problems.contains("missing word token00z");
        final_checks(&mut p, &mut evidence, answer).unwrap();
        drop(p);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
        assert!(
            !lost_on_reconnect,
            "the queued unlink removed the last copy of token00z"
        );
    }
}
#[test]
#[ignore = "#2595: a file moved over a held or occupied file replaces its text"]
fn an_ordinary_file_moved_over_a_held_file_preserves_its_shown_word() {
    for seed in [3750, 4653] {
        for pref in 0..3 {
            let mut p = Pair::new(seed);
            let dirs = [p.peer.dir.clone(), p.holder.dir.clone()];
            let mut e = Evidence::default();
            let mine = edited_note(DOCUMENT, false, 0);
            let theirs = if seed == 3750 {
                edited_note(&edited_note(DOCUMENT, false, 1), false, 2)
            } else {
                DOCUMENT.into()
            };
            let common = if seed == 3750 {
                DOCUMENT
            } else {
                "---\ntitle: initial\n---\nprior paragraph"
            };
            if common != DOCUMENT {
                p.peer.change(Some(DOCUMENT), common);
                p.peer.drive();
                settle(&mut p.peer, &mut p.holder);
            }
            p.step(Step::Link(false)).unwrap();
            fs::write(p.holder.file(), &mine).unwrap();
            p.holder.observe();
            p.peer.change(Some(common), &theirs);
            p.peer.drive();
            p.step(Step::Link(true)).unwrap();
            observe_pair(&mut p.peer, &mut p.holder);
            let h = p.holder.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(h.path, PATH);
            assert_eq!(h.reason, w::client::HoldReason::Conflict);
            assert_eq!(text(Some(&h.mine)), Some(mine.as_str()));
            assert_eq!(text(h.theirs.as_ref()), Some(theirs.as_str()));
            assert_eq!(records(&p.holder)[PATH].0, RID);
            assert_eq!(records(&p.holder)[PATH].1, theirs);
            let rename = |a: &str, b: &str| Step::Rename {
                peer: false,
                from: a.into(),
                to: b.into(),
            };
            let c = "new/folder/c.md";
            let other = "notes/a1.md";
            p.step(rename(PATH, c)).unwrap();
            if seed == 3750 {
                p.step(rename(c, PATH)).unwrap();
                p.step(Step::Advance(3001)).unwrap();
                p.step(Step::Advance(3001)).unwrap();
                p.step(Step::Link(false)).unwrap();
                p.step(rename(other, PATH)).unwrap();
                p.step(Step::Link(true)).unwrap();
                p.step(Step::Advance(310_000)).unwrap();
                p.observe_until_settled();
            } else {
                p.step(rename(other, PATH)).unwrap();
                p.step(Step::Advance(15_000)).unwrap();
                p.step(rename(PATH, c)).unwrap();
            }

            p.written = BTreeSet::from(["token00z".into()]);
            inspect(&mut p, &mut e, false);
            let lost_before_answer = e.problems.contains("missing word token00z");
            if p.holder.r.store().hold(&RID).unwrap().is_some() {
                p.step(Step::Answer(false, RID, pref)).unwrap();
            }
            final_checks(&mut p, &mut e, pref).unwrap();
            drop(p);
            for d in dirs {
                fs::remove_dir_all(d).unwrap();
            }
            assert!(
                !lost_before_answer,
                "the moved-in file replaced the last copy of token00z"
            );
        }
    }
}

#[test]
fn take_theirs_discards_a_displayed_header_with_a_confirmed_body_but_protects_further_typing() {
    for extra in [false, true] {
        let mut pair = Pair::new(4097);
        let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
        let mut ev = Evidence::default();
        ev.remember_records(&pair);
        let b = "notes/b.md";
        let c = "new/folder/c.md";
        let edit = |header| Step::Edit {
            peer: true,
            header,
            path: PATH.into(),
        };
        let rename = |peer, from: &str, to: &str| Step::Rename {
            peer,
            from: from.into(),
            to: to.into(),
        };
        for (index, step) in [
            (0, Step::Report(PATH.into())),
            (0, Step::Join(PATH.into())),
            (0, edit(true)),
            (1, edit(false)),
            (2, Step::Link(false)),
        ] {
            pair.edit_index = Some(index);
            execute(&mut pair, &mut ev, step).unwrap();
        }
        let saved = edited_note(DOCUMENT, true, 3);
        pair.holder
            .r
            .fence_report(pair.holder.s, vec![claim(PATH, true, &saved)])
            .unwrap();
        pair.edit_index = Some(3);
        execute(
            &mut pair,
            &mut ev,
            Step::SaveBuffer {
                path: PATH.into(),
                doc: saved.clone(),
            },
        )
        .unwrap();
        pair.holder
            .r
            .fence_report(pair.holder.s, vec![claim(PATH, false, &saved)])
            .unwrap();
        for step in [
            rename(false, PATH, b),
            Step::Link(true),
            Step::Leave,
            edit(false),
            rename(true, PATH, c),
        ] {
            execute(&mut pair, &mut ev, step).unwrap();
        }
        pair = pair.restart();
        let choice = pair.holder.r.store().hold(&RID).unwrap().unwrap();
        assert!(text(Some(&choice.mine)).unwrap().contains("token03z"));
        assert_eq!(files(&pair.holder)[b], saved);
        if extra {
            fs::write(
                pair.holder.dir.join("vault").join(b),
                format!("{saved} unshownlime"),
            )
            .unwrap();
            pair.written.insert("unshownlime".into());
        }
        assert_eq!(
            discarded_mine_file(&pair, &pair.holder, &ev, &choice).as_deref(),
            (!extra).then_some(b)
        );
        execute(&mut pair, &mut ev, Step::Answer(false, RID, 2)).unwrap();
        assert_eq!(pair.written.contains("token03z"), extra);
        if extra {
            assert!(pair.written.contains("unshownlime"));
            assert!(files(&pair.holder)[b].contains("unshownlime"));
        }
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
#[ignore = "#2558: moving an ordinary held file can leave a Markdown file without a note after Take theirs"]
fn taking_theirs_after_renaming_a_held_file_leaves_only_the_notes_current_file() {
    let mut pair = Pair::new(1873);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    let old = "notes/initial-name.md";
    let moved = "notes/b.md";
    let current = "new/folder/c.md";
    let mine = DOCUMENT.replace("paragraph", "token00z paragraph");
    let rename = |peer, from: &str, to: &str| Step::Rename {
        peer,
        from: from.into(),
        to: to.into(),
    };
    pair.step(rename(true, PATH, old)).unwrap();
    pair.step(Step::Link(false)).unwrap();
    let vault = pair.holder.dir.join("vault");
    fs::rename(vault.join(old), vault.join(PATH)).unwrap();
    fs::write(vault.join(PATH), &mine).unwrap();
    pair.holder.observe();
    pair.holder.advance(3001);
    pair.holder.observe();
    pair.step(rename(true, old, current)).unwrap();
    pair.step(Step::Link(true)).unwrap();
    observe_pair(&mut pair.peer, &mut pair.holder);
    assert_eq!(records(&pair.peer)[current], (RID, mine.clone()));
    let version = |doc: &str| DocVersion {
        path: current.into(),
        doc: Text::Inline(doc.into()),
    };
    pair.peer.op(Op::Document(Document {
        id: RID,
        base: Some(version(&mine)),
        new: Some(version(DOCUMENT)),
        if_revision: None,
    }));
    pair.peer.drive();
    settle(&mut pair.peer, &mut pair.holder);
    let choice = pair.holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(choice.path, PATH);
    assert_eq!(text(choice.base.as_ref()), Some(DOCUMENT));
    assert_eq!(text(Some(&choice.mine)), Some(mine.as_str()));
    assert_eq!(text(choice.theirs.as_ref()), Some(DOCUMENT));
    pair.step(Step::Report(PATH.into())).unwrap();
    let edit = |peer, header, path: &str| Step::Edit {
        peer,
        header,
        path: path.into(),
    };
    for step in [
        rename(true, current, PATH),
        edit(true, true, PATH),
        rename(false, PATH, moved),
        rename(true, PATH, moved),
        edit(true, false, moved),
        Step::Link(false),
        edit(true, true, moved),
        Step::Answer(false, RID, 2),
        rename(true, moved, current),
        Step::Release,
        edit(false, true, moved),
    ] {
        pair.step(step).unwrap();
    }
    final_checks(&mut pair, &mut Evidence::default(), 2).unwrap();
    let latest = records(&pair.peer)[current].clone();
    assert_eq!(latest.0, RID);
    let holder = files(&pair.holder);
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert_eq!(
        (holder.get(current), holder.get(moved)),
        (Some(&latest.1), None),
    );
}

#[test]
fn keep_mine_publishes_the_restored_room_note_at_its_verified_absent_source() {
    let mut p = Pair::new(2926);
    let dirs = [p.peer.dir.clone(), p.holder.dir.clone()];
    let other = "notes/b.md";
    let rename = |peer, from: &str, to: &str| Step::Rename {
        peer,
        from: from.into(),
        to: to.into(),
    };
    let header = |peer| Step::Edit {
        peer,
        header: true,
        path: other.into(),
    };
    p.step(Step::Report(PATH.into())).unwrap();
    p.step(Step::Join(PATH.into())).unwrap();
    p.step(rename(false, PATH, other)).unwrap();
    p.step(rename(true, PATH, other)).unwrap();
    p.step(header(false)).unwrap();
    p.step(header(true)).unwrap();
    p = p.restart();
    p.step(header(false)).unwrap();
    p.step(rename(true, other, PATH)).unwrap();
    p.step(Step::Advance(3001)).unwrap();
    p.step(rename(true, PATH, "new/folder/c.md")).unwrap();
    settle_files(&mut p).unwrap();
    let secondary = p
        .holder
        .r
        .store()
        .holds()
        .unwrap()
        .into_iter()
        .find(|h| h.id != RID)
        .unwrap();
    p.step(Step::Answer(false, secondary.id, 0)).unwrap();
    settle_files(&mut p).unwrap();
    let shown = p.holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(shown.path, PATH);
    assert!(!has_room_file(&p.holder, PATH));
    assert!(!files(&p.holder).contains_key(PATH));
    assert!(p.holder.r.store().disk_revision(PATH).is_none());
    let surviving = "new/folder/c.md";
    assert_eq!(
        p.holder.r.store().record(&RID).unwrap().unwrap().path,
        surviving
    );
    // check_2926_source_and_answer on pristine main returns X to its
    // displayed name once the source and its index entry are both gone.
    p.step_checking_destination(Step::Answer(false, RID, 0), Some(PATH))
        .unwrap();
    // This fixture bound only the original note. Its former source must no
    // longer reserve publication once Keep mine has been accepted.
    assert!(
        p.holder
            .r
            .store()
            .editor_writes()
            .unwrap()
            .iter()
            .all(|row| !has_room_file(&p.holder, &row.path)),
        "answered room still reserves its file"
    );
    let chosen = records(&p.peer)[PATH].clone();
    assert_eq!(chosen.0, RID);
    assert_eq!(text(Some(&shown.mine)), Some(chosen.1.as_str()));
    final_checks(&mut p, &mut Evidence::default(), 0).unwrap();
    let record = records(&p.peer)[PATH].clone();
    assert!(!files(&p.holder).contains_key(PATH));
    p = p.restart();
    settle_files(&mut p).unwrap();
    let holder = files(&p.holder).remove(PATH);
    assert_eq!(record.0, RID);
    assert!(record.1.starts_with(&chosen.1));
    assert!(record.1.contains(&format!("final{}z", RID.to_hex())));
    assert_eq!(records(&p.holder)[PATH], record);
    drop(p);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert_eq!(holder, Some(record.1));
}

#[test]
fn releasing_a_room_with_a_pending_title_preserves_later_publication() {
    for answer in [1, 2] {
        let mut p = Pair::new(7750);
        let dirs = [p.holder.dir.clone(), p.peer.dir.clone()];
        let path = "notes/b.md";
        let transit = "new/folder/c.md";
        let header = |peer| Step::Edit {
            peer,
            header: true,
            path: path.into(),
        };
        for (from, to) in [(PATH, transit), (transit, path)] {
            p.step(Step::Rename {
                peer: true,
                from: from.into(),
                to: to.into(),
            })
            .unwrap();
        }
        p.step(Step::Report(path.into())).unwrap();
        p.step(header(true)).unwrap();
        p.step(Step::Link(false)).unwrap();
        p.step(Step::Join(path.into())).unwrap();
        p.step(header(true)).unwrap();
        let pending = p
            .holder
            .r
            .store()
            .editor_writes()
            .unwrap()
            .into_iter()
            .find(|r| r.path == path)
            .unwrap();
        assert!(!pending.steps.is_empty());
        assert_ne!(
            pending.steps.last().unwrap().target.as_ref(),
            files(&p.holder).get(path)
        );
        p.step(Step::Release).unwrap();
        let ordinary = p
            .holder
            .r
            .store()
            .editor_writes()
            .unwrap()
            .into_iter()
            .find(|r| r.path == path)
            .unwrap();
        assert!(!has_room_file(&p.holder, path));
        assert_eq!(ordinary.steps, pending.steps);
        p.step(header(false)).unwrap();
        p.step(header(false)).unwrap();
        final_checks(&mut p, &mut Evidence::default(), answer).unwrap();
        let record = records(&p.peer)[path].clone();
        let holder = files(&p.holder).remove(path);
        assert_eq!(record.0, RID);
        assert_eq!(records(&p.holder)[path], record);
        drop(p);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
        assert_eq!(holder, Some(record.1));
    }
}

// These physical-file checks keep each documented room limit reproducible.
fn verify_room_file_after_moves(
    seed: u64,
    preference: usize,
    steps: impl FnOnce(&mut Pair) -> Vec<Step>,
    path: &str,
    orphan: Option<&str>,
) {
    let mut pair = Pair::new(seed);
    let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
    for step in steps(&mut pair) {
        if matches!(step, Step::Restart) {
            pair = pair.restart();
        } else {
            pair.step(step).unwrap();
        }
    }
    final_checks(&mut pair, &mut Evidence::default(), preference).unwrap();
    let confirmed = records(&pair.peer)[path].clone();
    assert_eq!(records(&pair.holder)[path], confirmed);
    let disk = files(&pair.holder);
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
    assert_eq!(disk.get(path), Some(&confirmed.1));
    if let Some(extra) = orphan {
        assert!(!disk.contains_key(extra), "{disk:?}");
    }
}

fn move_note(peer: bool, from: &str, to: &str) -> Step {
    Step::Rename {
        peer,
        from: from.into(),
        to: to.into(),
    }
}

fn save_room_draft(pair: &mut Pair, index: usize) {
    pair.step(Step::Join(PATH.into())).unwrap();
    let doc = edited_note(DOCUMENT, false, index);
    pair.holder
        .r
        .fence_report(pair.holder.s, vec![claim(PATH, true, &doc)])
        .unwrap();
    pair.claim = Some(PATH.into());
    pair.step(Step::SaveBuffer {
        path: PATH.into(),
        doc,
    })
    .unwrap();
}

#[test]
#[ignore = "#2596 (L1): answering a held file while both devices rename it can leave an intermediate file"]
fn two_warm_renames_leave_only_the_current_room_file() {
    let b = "notes/b.md";
    let c = "new/folder/c.md";
    verify_room_file_after_moves(
        6168,
        0,
        |p| {
            save_room_draft(p, 0);
            vec![
                move_note(true, PATH, c),
                move_note(false, PATH, b),
                Step::Answer(false, RID, 0),
                move_note(true, c, b),
            ]
        },
        b,
        Some(c),
    );
}

#[test]
#[ignore = "#2596 (L1): reopening before both devices finish a rename can leave the surviving file missing"]
fn two_renames_before_restart_publish_the_surviving_room_file() {
    let c = "new/folder/c.md";
    verify_room_file_after_moves(
        1714,
        0,
        |p| {
            p.step(Step::Join(PATH.into())).unwrap();
            p.step(move_note(true, PATH, c)).unwrap();
            let reported = edited_note(DOCUMENT, false, 1);
            p.holder
                .r
                .fence_report(p.holder.s, vec![claim(c, false, &reported)])
                .unwrap();
            p.claim = Some(c.into());
            vec![
                move_note(false, c, PATH),
                move_note(true, c, PATH),
                Step::Restart,
                move_note(true, PATH, c),
                Step::Delete {
                    peer: true,
                    path: c.into(),
                },
            ]
        },
        PATH,
        None,
    );
}

#[test]
#[ignore = "#2596 (L2): taking the peer's side after its rename and the holder's unlink can leave its current file missing"]
fn taking_theirs_after_a_room_unlink_publishes_the_renamed_file() {
    let b = "notes/b.md";
    verify_room_file_after_moves(
        4495,
        2,
        |p| {
            p.step(Step::Report(PATH.into())).unwrap();
            p.step(Step::Join(PATH.into())).unwrap();
            vec![
                Step::Link(false),
                Step::SaveBuffer {
                    path: PATH.into(),
                    doc: edited_note(DOCUMENT, false, 2),
                },
                Step::Release,
                move_note(true, PATH, b),
                Step::Advance(15000),
                Step::Delete {
                    peer: false,
                    path: PATH.into(),
                },
                Step::Advance(3001),
                Step::Edit {
                    peer: true,
                    header: true,
                    path: b.into(),
                },
            ]
        },
        b,
        None,
    );
}

#[test]
#[ignore = "#2596 (L3): two ordinary answers after a room restart and peer delete can leave the holder's file stale"]
fn two_answers_after_peer_moves_and_deletion_publish_the_next_edit() {
    let b = "notes/b.md";
    let c = "new/folder/c.md";
    verify_room_file_after_moves(
        6872,
        0,
        |p| {
            save_room_draft(p, 0);
            vec![
                Step::Release,
                Step::Link(false),
                Step::Advance(15000),
                Step::Edit {
                    peer: false,
                    header: true,
                    path: PATH.into(),
                },
                move_note(true, PATH, b),
                Step::Restart,
                move_note(true, b, c),
                Step::Delete {
                    peer: true,
                    path: c.into(),
                },
            ]
        },
        PATH,
        None,
    );
}

#[test]
fn r8_checker_keeps_the_words_of_a_different_file_at_the_displayed_path() {
    let mut pair = Pair::new(283);
    let mut ev = Evidence::default();
    execute(&mut pair, &mut ev, Step::Link(false)).unwrap();
    pair.edit_index = Some(0);
    execute(
        &mut pair,
        &mut ev,
        Step::Edit {
            peer: false,
            header: false,
            path: PATH.into(),
        },
    )
    .unwrap();
    pair.edit_index = Some(1);
    execute(
        &mut pair,
        &mut ev,
        Step::Edit {
            peer: true,
            header: false,
            path: PATH.into(),
        },
    )
    .unwrap();
    execute(&mut pair, &mut ev, Step::Link(true)).unwrap();
    let h = pair
        .holder
        .r
        .list_holds(pair.holder.s)
        .unwrap()
        .into_iter()
        .find(|h| h.id == RID)
        .unwrap();
    let mine = text(Some(&h.mine)).unwrap();
    assert!(mine.contains("token00z"));
    let copy = pair.holder.dir.join("vault").join("independent-draft.md");
    fs::write(&copy, format!("{mine} independent text")).unwrap();
    fs::rename(copy, pair.holder.file()).unwrap();
    // No watcher event yet. This is a different inode and its body differs from both offered sides.
    assert_eq!(discarded_mine_file(&pair, &pair.holder, &ev, &h), None);
    let kept = protected_words(
        &mut pair,
        &ev,
        Some(RID),
        (2, Some(PATH)),
        None,
        &[text(h.theirs.as_ref()).unwrap()],
        None,
    );
    assert!(
        kept.contains("token00z"),
        "Take theirs exempted the independent file by its path"
    );
}

#[test]
fn r9_checker_protects_the_known_mover_with_identical_bytes() {
    let mut pair = Pair::new(283);
    let mut ev = Evidence::default();
    execute(&mut pair, &mut ev, Step::Link(false)).unwrap();
    pair.edit_index = Some(0);
    execute(
        &mut pair,
        &mut ev,
        Step::Edit {
            peer: false,
            header: false,
            path: PATH.into(),
        },
    )
    .unwrap();
    pair.edit_index = Some(1);
    execute(
        &mut pair,
        &mut ev,
        Step::Edit {
            peer: true,
            header: false,
            path: PATH.into(),
        },
    )
    .unwrap();
    execute(&mut pair, &mut ev, Step::Link(true)).unwrap();
    let h = pair
        .holder
        .r
        .list_holds(pair.holder.s)
        .unwrap()
        .into_iter()
        .find(|h| h.id == RID)
        .unwrap();
    let mine = text(Some(&h.mine)).unwrap();
    assert!(mine.contains("token00z"));
    let sibling = NAMES[1];
    let owner = physical_owner(&pair, sibling).unwrap();
    assert_ne!(owner, h.id);
    let native = physical_file(&pair.holder, sibling).unwrap();
    let source = pair.holder.dir.join("vault").join(sibling);
    fs::write(&source, mine).unwrap();
    fs::rename(source, pair.holder.file()).unwrap();
    // Record the same verified source identity Pair::step records for a user rename.
    // The watcher has not observed the occupied destination at answer time.
    pair.renamed_from_index.insert(PATH.into(), (native, owner));
    assert_eq!(physical_owner(&pair, PATH), Some(owner));
    assert!(pair.holder.r.store().record(&owner).unwrap().is_some());
    let discarded = discarded_mine_file(&pair, &pair.holder, &ev, &h);
    let kept = protected_words(
        &mut pair,
        &ev,
        Some(RID),
        (2, Some(PATH)),
        None,
        &[text(h.theirs.as_ref()).unwrap()],
        discarded.as_deref(),
    );
    assert!(
        kept.contains("token00z"),
        "known live sibling {owner:?} at {PATH} was discarded: {discarded:?}"
    );
}

#[test]
fn r9_checker_through_a_generated_move() {
    let mut pair = Pair::new(283);
    let mut ev = Evidence::default();
    execute(&mut pair, &mut ev, Step::Link(false)).unwrap();
    pair.edit_index = Some(0);
    execute(
        &mut pair,
        &mut ev,
        Step::Edit {
            peer: false,
            header: false,
            path: PATH.into(),
        },
    )
    .unwrap();
    pair.edit_index = Some(1);
    execute(
        &mut pair,
        &mut ev,
        Step::Edit {
            peer: true,
            header: false,
            path: PATH.into(),
        },
    )
    .unwrap();
    execute(&mut pair, &mut ev, Step::Link(true)).unwrap();
    let h = pair
        .holder
        .r
        .list_holds(pair.holder.s)
        .unwrap()
        .into_iter()
        .find(|h| h.id == RID)
        .unwrap();
    let mine = text(Some(&h.mine)).unwrap();
    assert!(mine.contains("token00z"));
    let sibling = NAMES[1];
    let owner = physical_owner(&pair, sibling).unwrap();
    assert_ne!(owner, h.id);
    let source = pair.holder.dir.join("vault").join(sibling);
    fs::write(&source, mine).unwrap();
    pair.step(Step::Rename {
        peer: false,
        from: sibling.into(),
        to: PATH.into(),
    })
    .unwrap();
    let h = pair
        .holder
        .r
        .list_holds(pair.holder.s)
        .unwrap()
        .into_iter()
        .find(|v| v.id == RID)
        .unwrap();
    assert_eq!(text(Some(&h.mine)), Some(mine));
    assert_eq!(physical_owner(&pair, PATH), Some(owner));
    assert!(pair.holder.r.store().record(&owner).unwrap().is_some());
    let discarded = discarded_mine_file(&pair, &pair.holder, &ev, &h);
    let kept = protected_words(
        &mut pair,
        &ev,
        Some(RID),
        (2, Some(PATH)),
        None,
        &[text(h.theirs.as_ref()).unwrap()],
        discarded.as_deref(),
    );
    assert!(
        kept.contains("token00z"),
        "known live sibling {owner:?} at {PATH} was discarded: {discarded:?}"
    );
}

#[test]
fn r10_checker_requires_current_native_identity() {
    let mut pair = Pair::new(283);
    let mut ev = Evidence::default();
    execute(&mut pair, &mut ev, Step::Link(false)).unwrap();
    pair.edit_index = Some(0);
    execute(
        &mut pair,
        &mut ev,
        Step::Edit {
            peer: false,
            header: false,
            path: PATH.into(),
        },
    )
    .unwrap();
    pair.edit_index = Some(1);
    execute(
        &mut pair,
        &mut ev,
        Step::Edit {
            peer: true,
            header: false,
            path: PATH.into(),
        },
    )
    .unwrap();
    execute(&mut pair, &mut ev, Step::Link(true)).unwrap();
    let h = pair
        .holder
        .r
        .list_holds(pair.holder.s)
        .unwrap()
        .into_iter()
        .find(|h| h.id == RID)
        .unwrap();
    let mine = text(Some(&h.mine)).unwrap();
    assert!(mine.contains("token00z"));
    let sibling = NAMES[1];
    let owner = physical_owner(&pair, sibling).unwrap();
    assert_ne!(owner, h.id);
    let native = physical_file(&pair.holder, sibling).unwrap();
    let source = pair.holder.dir.join("vault").join(sibling);
    fs::write(&source, mine).unwrap();
    fs::rename(source, pair.holder.file()).unwrap();
    let evidence = |pair: &Pair| discarded_mine_file(pair, &pair.holder, &ev, &h);
    let peer_inode = physical_file(&pair.peer, sibling).unwrap();
    assert_ne!(native, peer_inode);
    pair.renamed_from_index
        .insert(PATH.into(), (peer_inode, owner));
    eprintln!(
        "watcher={:?} sibling={owner:?} stale ledger decision={:?}",
        observed_move_owner(&pair.holder, PATH),
        evidence(&pair)
    );
    let observed = observed_move_owner(&pair.holder, PATH);
    if observed == Some(owner) {
        assert_eq!(
            evidence(&pair),
            None,
            "watcher and source index verified the live sibling"
        );
    }
    pair.renamed_from_index.insert(PATH.into(), (native, owner));
    assert_eq!(evidence(&pair), None);
}

#[test]
fn the_room_profile_can_generate_name_reuse() {
    let (steps, _) = comparison(10, 0, true, None, Profile::Room);
    let positions = [
        "peer renames notes/a.md to new/folder/c.md",
        "peer creates notes/b.md",
        "peer renames notes/b.md to notes/a.md",
    ]
    .map(|step| steps.iter().position(|s| s == step).unwrap());
    assert!(positions[0] < positions[1] && positions[1] < positions[2]);
}

#[test]
fn the_holder_catches_up_across_generated_compaction() {
    let mut pair = Pair::new(10);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    pair.step(Step::Report(PATH.into())).unwrap();
    pair.step(Step::Join(PATH.into())).unwrap();
    for action in [
        Step::Link(false),
        Step::Edit {
            peer: true,
            header: false,
            path: PATH.into(),
        },
        Step::Snapshot,
        Step::Link(true),
    ] {
        assert!(
            ordinary_actions(&mut pair, 0, false)
                .iter()
                .any(|s| action_name(s) == action_name(&action))
        );
        pair.step(action).unwrap();
    }
    assert_eq!(pair.holder.r.stats.snapshots_installed, 1);
    assert_eq!(records(&pair.holder), records(&pair.peer));
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn a_carried_move_settling_elsewhere_retires_its_assigned_sibling() {
    let mut pair = Pair::new(11);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    let id = records(&pair.holder)[PATH].0;
    let assigned = "notes/b (2).md";
    for step in [
        Step::Report(PATH.into()),
        Step::Join(PATH.into()),
        Step::Rename {
            peer: false,
            from: PATH.into(),
            to: DEST.into(),
        },
        Step::Create(DEST.into()),
        Step::Link(false),
        Step::Rename {
            peer: true,
            from: PATH.into(),
            to: NAMES[3].into(),
        },
        Step::Rename {
            peer: true,
            from: NAMES[1].into(),
            to: PATH.into(),
        },
        Step::Leave,
        Step::Advance(3001),
    ] {
        pair.step(step).unwrap();
    }
    assert!(has_room_file(&pair.holder, assigned));
    assert_eq!(records(&pair.holder)[PATH].0, id);
    assert!(
        pair.holder
            .r
            .store()
            .pending(None, 100)
            .unwrap()
            .iter()
            .any(|p| p.effects.iter().any(
                |e| matches!(e,w::entry::Effect::PutRecord(r) if r.id == id && r.path == assigned)
            ))
    );
    pair = pair.restart();
    pair.check_room_owners();
    assert_eq!(records(&pair.holder)[NAMES[3]].0, id);
    assert!(pair.holder.r.store().pending(None, 100).unwrap().is_empty());
    assert!(!has_room_file(&pair.holder, assigned));
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn the_file_manager_profile_can_refuse_a_verified_move() {
    let mut pair = Pair::new(11);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    pair.step(Step::Report(PATH.into())).unwrap();
    pair.step(Step::Join(PATH.into())).unwrap();
    pair.step(Step::Link(false)).unwrap();
    for (from, to) in [(NAMES[1], DEST), (PATH, NAMES[1])] {
        pair.step(Step::Rename {
            peer: false,
            from: from.into(),
            to: to.into(),
        })
        .unwrap();
        pair.step(Step::Advance(3001)).unwrap();
    }
    let queue = pair.holder.r.store().pending(None, 100).unwrap();
    assert_eq!(queue.len(), 2);
    assert!(ordinary_actions(&mut pair, 0, true).contains(&Step::RefuseMove));
    pair.step(Step::RefuseMove).unwrap();
    for m in queue {
        assert_eq!(
            pair.holder
                .r
                .receipt(pair.holder.s, m.mutation.id)
                .unwrap()
                .state,
            w::client::ReceiptState::Rejected
        );
    }
    drop(pair);
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
#[ignore = "run the review and neighbouring seeds for the room ownership checks"]
fn room_ownership_review_seeds() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let inputs: Vec<_> = [("room", Profile::Room), ("manager", Profile::FileManager)]
        .into_iter()
        .flat_map(|(label, profile)| {
            (51_631..51_703)
                .chain(89_240..89_256)
                .chain(109_716..109_728)
                .map(move |seed| (label, profile, seed))
        })
        .collect();
    let next = AtomicUsize::new(0);
    let failures = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                while let Some(&(label, profile, seed)) =
                    inputs.get(next.fetch_add(1, Ordering::Relaxed))
                {
                    for answer in 0..3 {
                        let outcome = std::panic::catch_unwind(|| {
                            let (tape, room) = comparison(seed, answer, true, None, profile);
                            eprintln!("REPLAY\t{label}\t{seed}\t{answer}\t{}", tape.join("\t"));
                            let (_, ordinary) = comparison(
                                seed,
                                answer,
                                false,
                                Some(&tape),
                                Profile::EditorControl,
                            );
                            eprintln!(
                                "OWNERSHIP {label} {seed} {answer} room={:?} ordinary_editor={:?}",
                                room.problems, ordinary.problems
                            );
                            room.problems
                                .iter()
                                .chain(&ordinary.problems)
                                .any(|p| p.starts_with("step "))
                        });
                        match outcome {
                            Ok(false) => (),
                            Ok(true) => {
                                failures.fetch_add(1, Ordering::Relaxed);
                            }
                            Err(failure) => {
                                let reason = failure
                                    .downcast_ref::<String>()
                                    .map(String::as_str)
                                    .or_else(|| failure.downcast_ref::<&str>().copied())
                                    .unwrap_or("panic");
                                eprintln!("OWNERSHIP {label} {seed} {answer} invalid={reason}");
                                failures.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    }
                }
            });
        }
    });
    assert_eq!(
        failures.into_inner(),
        0,
        "programs failing the per-step checks (see OWNERSHIP lines)"
    );
}

#[test]
fn ordinary_held_draft_follows_an_owed_delivery_through_source_reuse() {
    for answer in 0..3 {
        let mut pair = Pair::new(51669);
        let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
        let x = records(&pair.holder)[PATH].0;
        let y = records(&pair.holder)[NAMES[1]].0;
        let moved = NAMES[3];
        let mine = DOCUMENT.replace("initial", "token05z token02z initial");
        pair.step(Step::Report(PATH.into())).unwrap();
        pair.step(Step::Edit {
            peer: true,
            header: true,
            path: PATH.into(),
        })
        .unwrap();
        pair.step(Step::SaveBuffer {
            path: PATH.into(),
            doc: mine.clone(),
        })
        .unwrap();
        let offer = pair
            .holder
            .r
            .store()
            .hold(&x)
            .unwrap()
            .expect("ordinary conflict on X");
        assert_eq!(text(Some(&offer.mine)), Some(mine.as_str()));
        assert!(
            pair.holder
                .r
                .store()
                .editor_writes()
                .unwrap()
                .iter()
                .any(|r| r.path == PATH
                    && r.disk.as_deref() == Some(mine.as_str())
                    && !r.steps.is_empty())
        );
        pair.step(Step::Rename {
            peer: false,
            from: PATH.into(),
            to: moved.into(),
        })
        .unwrap();
        pair.step(Step::Release).unwrap();
        pair.step(Step::Delete {
            peer: true,
            path: PATH.into(),
        })
        .unwrap();
        pair.step(Step::Rename {
            peer: true,
            from: NAMES[1].into(),
            to: PATH.into(),
        })
        .unwrap();
        pair.step(Step::Advance(310_000)).unwrap();
        let st = pair.holder.r.store();
        assert_eq!(
            text(Some(&st.hold(&x).unwrap().unwrap().mine)),
            Some(mine.as_str())
        );
        assert!(st.hold(&y).unwrap().is_none());
        pair.step(Step::Answer(false, x, answer)).unwrap();
        pair.step(Step::Advance(310_000)).unwrap();
        assert!(
            pair.holder
                .r
                .store()
                .editor_writes()
                .unwrap()
                .iter()
                .all(|r| r.path != PATH)
        );
        for node in [&pair.holder, &pair.peer] {
            let confirmed = records(node);
            assert_eq!(confirmed[moved], (y, DOCUMENT.into()));
            assert_eq!(confirmed.values().any(|(id, _)| *id == x), answer == 0);
            assert_eq!(
                confirmed.values().filter(|(_, body)| body == &mine).count(),
                usize::from(answer != 2)
            );
            assert!(node.r.store().holds().unwrap().is_empty());
        }
        drop(pair);
        for d in dirs {
            fs::remove_dir_all(d).unwrap();
        }
    }
}

#[test]
fn refusal_of_a_move_to_an_unclaimed_file_keeps_membership() {
    let mut pair = Pair::new(89243);
    let dirs = [pair.holder.dir.clone(), pair.peer.dir.clone()];
    pair.audit = Some(StepAudit::default());
    let destination = NAMES[2];
    for step in [
        Step::Report(PATH.into()),
        Step::Join(PATH.into()),
        Step::Link(false),
        Step::Rename {
            peer: false,
            from: PATH.into(),
            to: destination.into(),
        },
        Step::Rename {
            peer: false,
            from: destination.into(),
            to: NAMES[1].into(),
        },
        Step::Create(destination.into()),
        Step::Advance(15_000),
    ] {
        pair.step(step).unwrap();
    }
    assert!(has_room_file(&pair.holder, destination));
    for path in [PATH, destination] {
        assert!(!pair.holder.r.testing_file_claim(pair.holder.s, path));
    }
    pair.step(Step::RefuseMove).unwrap();
    assert!(!has_room_file(&pair.holder, destination));
    pair.holder
        .r
        .room_send(pair.holder.s, RID, vec![1])
        .unwrap();
    assert!(
        !pair
            .audit
            .unwrap()
            .findings
            .iter()
            .any(|f| f.contains("membership"))
    );
    drop((pair.holder, pair.peer));
    for dir in dirs {
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn verified_unlink_ends_the_file_claim_while_membership_continues() {
    for room in [false, true] {
        let mut pair = Pair::new(51683);
        let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
        pair.audit = Some(StepAudit::default());
        pair.step(Step::Report(PATH.into())).unwrap();
        if room {
            pair.step(Step::Join(PATH.into())).unwrap();
        }
        assert!(pair.holder.r.testing_file_claim(pair.holder.s, PATH));
        pair.step(Step::Delete {
            peer: false,
            path: PATH.into(),
        })
        .unwrap();
        pair.step(Step::Rename {
            peer: true,
            from: PATH.into(),
            to: NAMES[3].into(),
        })
        .unwrap();
        pair.step(Step::Advance(3001)).unwrap();
        assert!(pair.holder.r.store().disk_state(PATH).is_none());
        assert!(!pair.holder.r.testing_file_claim(pair.holder.s, PATH));
        assert!(!has_room_file(&pair.holder, PATH));
        pair.step(Step::Rename {
            peer: true,
            from: NAMES[1].into(),
            to: PATH.into(),
        })
        .unwrap();
        assert_eq!(
            pair.holder
                .r
                .testing_session_rooms(pair.holder.s)
                .contains(&RID),
            room
        );
        let audit = pair.audit.unwrap();
        assert!(audit.binding.is_none());
        assert!(audit.findings.is_empty(), "{:?}", audit.findings);
        drop(pair.holder);
        drop(pair.peer);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[test]
fn r13_snapshot_index_while_all_four_checks_pass() {
    let mut pair = Pair::new(80703);
    pair.audit = Some(StepAudit::default());
    for step in [
        Step::Report(PATH.into()),
        Step::Join(PATH.into()),
        Step::Edit {
            peer: false,
            header: false,
            path: PATH.into(),
        },
        Step::Link(false),
        Step::Delete {
            peer: true,
            path: PATH.into(),
        },
        Step::Create(PATH.into()),
        Step::Snapshot,
        Step::Link(true),
    ] {
        pair.step(step).unwrap();
    }
    let h = &pair.holder;
    assert_eq!(h.r.stats.snapshots_installed, 1);
    let offer = h.r.store().hold(&RID).unwrap().unwrap();
    let file = fs::read_to_string(h.file()).unwrap();
    assert!(file.contains("token02z"));
    assert_eq!(text(Some(&offer.mine)), Some(file.as_str()));
    let index = h.r.store().disk_state(PATH).unwrap().rev;
    let actual = revision(file.as_bytes());
    let audit = pair.audit.as_ref().unwrap();
    assert_eq!(audit.origins.get("token02z"), Some(&RID));
    assert!(audit.findings.is_empty());
    assert_eq!(
        index, actual,
        "the last four checks passed with an unindexed offered draft"
    );
}
#[test]
fn unclaimed_room_draft_leaves_the_same_owed_editor_steps_as_an_ordinary_draft() {
    for transition in ["reuse", "live", "snapshot", "reopen"] {
        for answer in 0..3 {
            let mut reference = None;
            for room in [false, true] {
                let mut pair = Pair::new(51669);
                let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
                let x = records(&pair.holder)[PATH].0;

                let c = NAMES[3];
                let mine = DOCUMENT.replace("initial", "token05z token02z initial");
                pair.step(Step::Report(PATH.into())).unwrap();
                pair.step(Step::Edit {
                    peer: true,
                    header: true,
                    path: PATH.into(),
                })
                .unwrap();
                pair.step(Step::SaveBuffer {
                    path: PATH.into(),
                    doc: mine.clone(),
                })
                .unwrap();
                let held = pair.holder.r.store().hold(&x).unwrap().unwrap();
                assert_eq!(text(Some(&held.mine)), Some(mine.as_str()));
                if room {
                    pair.step(Step::Join(PATH.into())).unwrap();
                }
                let mut samples = Vec::new();
                let mut state = |p: &Pair, step: &str| {
                    let rows = p.holder.r.store().editor_writes().unwrap();
                    for row in &rows {
                        assert!(row.room_file.is_none(), "{transition} {answer} {step}");
                    }
                    samples.push((step.to_string(), rows));
                };
                if transition == "reuse" {
                    pair.step(Step::Rename {
                        peer: false,
                        from: PATH.into(),
                        to: c.into(),
                    })
                    .unwrap();
                }
                pair.step(Step::Release).unwrap();

                if transition == "reuse" {
                    pair.step(Step::Delete {
                        peer: true,
                        path: PATH.into(),
                    })
                    .unwrap();
                    pair.step(Step::Rename {
                        peer: true,
                        from: NAMES[1].into(),
                        to: PATH.into(),
                    })
                    .unwrap();
                } else {
                    if transition == "snapshot" {
                        pair.step(Step::Link(false)).unwrap();
                    }
                    pair.step(Step::Rename {
                        peer: true,
                        from: PATH.into(),
                        to: c.into(),
                    })
                    .unwrap();
                    if transition == "snapshot" {
                        pair.step(Step::Snapshot).unwrap();
                        pair.step(Step::Link(true)).unwrap();
                    }
                }
                state(&pair, "retired");
                if transition == "reopen" {
                    pair = pair.restart();
                    state(&pair, "reopened");
                }
                pair.step(Step::Advance(310_000)).unwrap();
                state(&pair, "scan");
                if pair.holder.r.store().hold(&x).unwrap().is_some() {
                    pair.step(Step::Answer(false, x, answer)).unwrap();
                }
                pair.step(Step::Advance(310_000)).unwrap();
                state(&pair, "answer");
                for path in [PATH, c] {
                    if records(&pair.peer).contains_key(path) {
                        pair.edit_index = Some(20);
                        pair.step(Step::Edit {
                            peer: true,
                            header: false,
                            path: path.into(),
                        })
                        .unwrap();
                    }
                }
                pair.step(Step::Advance(310_000)).unwrap();
                state(&pair, "later");
                pair = pair.restart();
                pair.step(Step::Advance(310_000)).unwrap();
                state(&pair, "recovery");

                if let Some(control) = reference.take() {
                    assert_eq!(samples, control, "{transition} answer {answer}");
                } else {
                    reference = Some(samples);
                }
                drop(pair);
                for d in dirs {
                    fs::remove_dir_all(d).unwrap();
                }
            }
        }
    }
}

#[test]
fn r14_receipt_cut() {
    for before in [true, false] {
        carried_handoff_interruption(before);
    }
}
#[test]
fn r14_receipt_cut_without_early_credit() {
    // A stop before the choice commits leaves the unconfirmed write on disk.
    // Ordinary provenance recovery offers it on a new identity.
    carried_handoff_interruption(true);
}
fn carried_handoff_interruption(before: bool) {
    let mut pair = Pair::new(11);

    let id = records(&pair.holder)[PATH].0;
    let assigned = "notes/b (2).md";
    for step in [
        Step::Report(PATH.into()),
        Step::Join(PATH.into()),
        Step::Rename {
            peer: false,
            from: PATH.into(),
            to: DEST.into(),
        },
        Step::Create(DEST.into()),
        Step::Link(false),
        Step::Rename {
            peer: true,
            from: PATH.into(),
            to: NAMES[3].into(),
        },
        Step::Rename {
            peer: true,
            from: NAMES[1].into(),
            to: PATH.into(),
        },
        Step::Leave,
        Step::Advance(3001),
    ] {
        pair.step(step).unwrap();
    }
    assert!(has_room_file(&pair.holder, assigned));
    assert_eq!(records(&pair.holder)[PATH].0, id);
    assert!(
        pair.holder
            .r
            .store()
            .pending(None, 100)
            .unwrap()
            .iter()
            .any(|p| p.effects.iter().any(
                |e| matches!(e,w::entry::Effect::PutRecord(r) if r.id == id && r.path == assigned)
            ))
    );

    let peer_dir = pair.peer.dir.clone();
    let dir = pair.holder.dir.clone();
    let now = pair.holder.now.clone();
    let svc = pair.svc.clone();
    let cut = dir.join("cut-image");
    let saved = cut.clone();
    let state = dir.clone();
    let draft = "r14 assigned file save";
    let root = dir.join("vault");
    pair.holder
        .r
        .testing_before_carried_handoff(Box::new(move |path| {
            assert_eq!(path, assigned);
            fs::write(root.join(path), draft).unwrap();
        }));

    pair.holder.r.store().testing_interrupt_file_ack(
        assigned,
        before,
        Box::new(move || {
            fs::create_dir_all(&saved).unwrap();
            for name in ["state.db", "state.db-wal"] {
                if state.join(name).exists() {
                    fs::copy(state.join(name), saved.join(name)).unwrap();
                }
            }
            panic!("r14 persisted cut");
        }),
    );
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| pair.restart()));
    assert!(
        cut.join("state.db").exists(),
        "no credited handoff at the assigned name"
    );
    fs::rename(dir.join("vault"), cut.join("vault")).unwrap();
    let durable = open_store(&cut);
    assert_eq!(
        durable
            .disk_state(assigned)
            .map(|index| (index.id, index.rev)),
        Some((Some(id), revision(DOCUMENT.as_bytes())))
    );
    let offered = durable.hold(&id).unwrap();
    assert_eq!(
        offered.as_ref().and_then(|h| text(Some(&h.mine))),
        (!before).then_some(draft)
    );
    drop(durable);
    let mut h = reopen(&svc, cut, 2, now);
    for _ in 0..3 {
        h.observe();
        h.advance(16001);
    }
    let holds = h.r.store().holds().unwrap();
    assert_eq!(files(&h).get(assigned).map(String::as_str), Some(draft));
    if before {
        assert!(
            holds
                .iter()
                .any(|hold| hold.id != id && text(Some(&hold.mine)) == Some(draft))
        );
    } else {
        assert!(
            holds
                .iter()
                .any(|hold| hold.id == id && text(Some(&hold.mine)) == Some(draft))
        );
        let duplicate = holds
            .iter()
            .find(|q| q.id != id && q.path == assigned)
            .unwrap();
        assert_eq!(text(Some(&duplicate.mine)), Some(draft));
        assert!(h.r.store().record(&duplicate.id).unwrap().is_none());
        h.r.resolve_hold(h.s, duplicate.id, r::api::HoldResolution::TakeTheirs)
            .unwrap();
        h.drive();
        assert!(h.r.store().hold(&duplicate.id).unwrap().is_none());
        assert_eq!(
            text(Some(&h.r.store().hold(&id).unwrap().unwrap().mine)),
            Some(draft)
        );
    }
    drop(h);
    fs::remove_dir_all(peer_dir).unwrap();
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn r14_verified_unoffered_save_passes_five_checks() {
    verified_replacement_with_choice();
}

#[test]
fn r15_audit_detects_missing_offer() {
    let mut pair = verified_replacement_with_choice();
    pair.holder
        .r
        .store_mut()
        .commit(Tx {
            holds_del: vec![RID],
            ..Tx::default()
        })
        .unwrap();
    pair.check_room_owners();
    assert!(
        pair.audit
            .as_ref()
            .unwrap()
            .findings
            .iter()
            .any(|f| f.contains("lack the matching offer"))
    );
}

fn verified_replacement_with_choice() -> Pair {
    let mut pair = Pair::new(88001);
    pair.audit = Some(StepAudit::default());
    for s in [Step::Report(PATH.into()), Step::Join(PATH.into())] {
        pair.step(s).unwrap();
    }
    let mine = DOCUMENT.replace("initial", "holder");
    let late = mine.replace("paragraph", "token777z paragraph");
    pair.peer
        .change(Some(DOCUMENT), &DOCUMENT.replace("initial", "peer"));
    settle(&mut pair.peer, &mut pair.holder);
    let (cb, _) = pair.holder.callback();
    pair.holder
        .r
        .fence_result(pair.holder.s, cb, FenceResult::BufferChanged(mine.clone()))
        .unwrap();
    save_file(&mut pair.peer, &mut pair.holder, &mine);
    pair.check_room_owners();
    pair.audit
        .as_mut()
        .unwrap()
        .origins
        .insert("token777z".into(), RID);
    fs::write(pair.holder.file(), &late).unwrap();
    pair.check_room_owners();
    for s in [
        Step::Link(false),
        move_note(true, PATH, NAMES[3]),
        Step::Create(PATH.into()),
        Step::Snapshot,
        Step::Link(true),
    ] {
        pair.step(s).unwrap();
    }
    assert_eq!(pair.holder.r.stats.snapshots_installed, 1);
    let h = &pair.holder;
    let hold = h.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(
        h.r.store().disk_state(PATH).map(|d| (d.id, d.rev)),
        Some((Some(RID), revision(late.as_bytes())))
    );
    assert!(
        pair.audit.as_ref().unwrap().findings.is_empty(),
        "{:?}",
        pair.audit.as_ref().unwrap().findings
    );

    assert_eq!(text(Some(&hold.mine)), Some(late.as_str()));
    pair
}

#[test]
fn r14_seed_109724_membership_owner() {
    let mut pair = Pair::new(109724);
    pair.audit = Some(StepAudit::default());
    for s in [
        Step::Report(PATH.into()),
        Step::Join(PATH.into()),
        move_note(true, PATH, DEST),
        Step::Report(DEST.into()),
        move_note(false, DEST, PATH),
        Step::Advance(15000),
        Step::Create(DEST.into()),
    ] {
        pair.step(s).unwrap();
    }
    assert!(!pair.holder.r.testing_file_claim(pair.holder.s, DEST));
    assert!(pair.holder.r.room_send(pair.holder.s, RID, vec![7]).is_ok());
    assert!(
        pair.audit.as_ref().unwrap().findings.is_empty(),
        "verified move ended the source claim before reuse"
    );
}

#[test]
fn an_offline_answer_accounts_only_for_the_file_its_mutation_publishes() {
    for answer in [0, 1] {
        let (_, evidence) = comparison(109717, answer, true, None, Profile::Room);
        assert!(
            !evidence
                .problems
                .iter()
                .any(|f| f.contains("lack the matching offer")),
            "{:?}",
            evidence.problems
        );
    }
    let (_, evidence) = comparison(51656, 1, true, None, Profile::FileManager);
    let step = evidence
        .problems
        .iter()
        .filter(|f| f.starts_with("step 15 ") && f.contains("lack the matching offer"))
        .collect::<Vec<_>>();
    assert_eq!(step.len(), 1, "{step:?}");
    assert!(step[0].contains("at notes/a.md "), "{step:?}");
}

#[test]
fn an_offline_answer_credit_expires_when_the_mutation_settles() {
    for answer in [0, 1] {
        let mut pair = ordinary_stale_choice(OrdinaryChange::Save);
        let dirs = [pair.peer.dir.clone(), pair.holder.dir.clone()];
        pair.step(Step::Link(false)).unwrap();
        pair.step(Step::Answer(false, RID, answer)).unwrap();
        let path = if answer == 0 {
            PATH.to_owned()
        } else {
            files(&pair.holder)
                .into_keys()
                .find(|p| p.contains("(conflict "))
                .unwrap()
        };
        let id = pair.holder.r.store().disk_state(&path).unwrap().id.unwrap();
        let file = files(&pair.holder)[&path].clone();
        assert!(pair.pending_answer_accounts_for(&pair.holder, id, &path, &file));
        assert!(!pair.pending_answer_accounts_for(&pair.holder, id, DEST, &file));
        assert!(!pair.pending_answer_accounts_for(&pair.holder, B16([32; 16]), &path, &file));
        assert!(!pair.pending_answer_accounts_for(&pair.holder, id, &path, "different bytes"));
        let answers = std::mem::take(&mut pair.offline_answer_mutations);
        assert!(!pair.pending_answer_accounts_for(&pair.holder, id, &path, &file));
        pair.offline_answer_mutations = answers;
        pair.step(Step::Link(true)).unwrap();
        assert!(!pair.pending_answer_accounts_for(&pair.holder, id, &path, &file));
        drop(pair);
        for dir in dirs {
            fs::remove_dir_all(dir).unwrap();
        }
    }
}
