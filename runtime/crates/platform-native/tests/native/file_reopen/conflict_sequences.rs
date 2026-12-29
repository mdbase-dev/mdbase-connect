// Seeded sequences of ordinary file edits, moves, deletions, app edits,
// disconnections, restarts and conflict answers on two devices. Every typed
// word is unique, so a word that vanishes without anyone having replaced or
// declined it is a lost edit.
//
// A failing seed is reduced to a short list of steps before it is reported.
// Run more sequences with MDBN_CONFLICT_SEQUENCES=<count>.
use super::seventh_ownership::{projection, quiet, tree};
use super::*;
use r::api::HoldResolution;
use std::collections::{BTreeMap, BTreeSet};
use w::{client::Hold, client::ReceiptState, snapshot::TextOrBlob};

const NAMES: [&str; 3] = [PATH, "notes/b.md", "notes/c.md"];

#[derive(Clone, Copy, Debug)]
enum Step {
    /// An outside editor replaces one line of a file it has read.
    Save {
        dev: usize,
        file: usize,
        line: usize,
    },
    Move {
        dev: usize,
        file: usize,
        to: usize,
    },
    Remove {
        dev: usize,
        file: usize,
    },
    /// An app submits a whole document through the client API.
    App {
        dev: usize,
        note: usize,
        line: usize,
    },
    Offline {
        dev: usize,
    },
    Online {
        dev: usize,
    },
    Restart {
        dev: usize,
    },
    /// Read the open choices, as a view that then stays on screen.
    Look {
        dev: usize,
    },
    /// Answer the choice last looked at, which may no longer be the open one.
    Answer {
        dev: usize,
        how: usize,
    },
    Sync,
}

/// SplitMix64.
struct Seed(u64);
impl Seed {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) % n as u64) as usize
    }
    fn step(&mut self) -> Step {
        let dev = self.below(2);
        let (file, note) = (self.below(4), self.below(4));
        let line = self.below(2);
        match self.below(20) {
            0..=4 => Step::Save { dev, file, line },
            5 => Step::Move {
                dev,
                file,
                to: self.below(NAMES.len()),
            },
            6 => Step::Remove { dev, file },
            7..=8 => Step::App { dev, note, line },
            9 => Step::Offline { dev },
            10..=11 => Step::Online { dev },
            12 => Step::Restart { dev },
            13..=14 => Step::Look { dev },
            15..=17 => Step::Answer {
                dev,
                how: self.below(5),
            },
            _ => Step::Sync,
        }
    }
}

fn words(text: &str) -> BTreeSet<String> {
    text.split_whitespace()
        .filter(|word| word.starts_with("word"))
        .map(str::to_owned)
        .collect()
}
fn side(side: &TextOrBlob) -> &str {
    match side {
        TextOrBlob::Text(text) => text,
        other => panic!("a note became {other:?}"),
    }
}
/// `text` with one of its two separated lines replaced by a new word.
fn typed(text: &str, line: usize, word: &str) -> String {
    let mut lines: Vec<&str> = text.lines().collect();
    lines.resize(lines.len().max(5), "");
    lines[line * 4] = word;
    lines.join("\n") + "\n"
}

/// A change its author saw accepted: what it took away and what it brought.
struct Accepted {
    dev: usize,
    mutation: B16,
    gone: BTreeSet<String>,
    /// Words that stay with the app if the change is refused.
    drafted: BTreeSet<String>,
}

struct Run {
    svc: FakeLogService,
    nodes: Vec<Node>,
    seen: [Option<Hold>; 2],
    next: usize,
    written: BTreeSet<String>,
    replaced: BTreeSet<String>,
    accepted: Vec<Accepted>,
    /// Print both devices after every step.
    trace: bool,
    /// Which behaviours the sequences reached.
    reached: BTreeMap<&'static str, usize>,
}

impl Run {
    fn new(tag: &str, trace: bool) -> Run {
        let base = "word0\n\nkeep\n\nword1\n";
        let svc = service();
        let mut a = start(&svc, &format!("sequence-{tag}-a"), 1);
        let mut b = start(&svc, &format!("sequence-{tag}-b"), 2);
        a.change(None, base);
        for n in [&mut a, &mut b] {
            n.r.fence_report(n.s, vec![]).unwrap();
            n.drive();
        }
        Run {
            svc,
            nodes: vec![a, b],
            seen: [None, None],
            next: 2,
            written: words(base),
            replaced: BTreeSet::new(),
            accepted: Vec::new(),
            trace,
            reached: BTreeMap::new(),
        }
    }
    fn reach(&mut self, what: &'static str) {
        *self.reached.entry(what).or_default() += 1;
    }
    fn word(&mut self) -> String {
        let word = format!("word{}", self.next);
        self.next += 1;
        self.written.insert(word.clone());
        word
    }
    fn file(&self, dev: usize, pick: usize) -> Option<(PathBuf, String)> {
        let files = tree(&self.nodes[dev]);
        let (path, text) = files.iter().nth(pick % files.len().max(1))?;
        Some((self.nodes[dev].dir.join("vault").join(path), text.clone()))
    }
    fn notice(&mut self, dev: usize) {
        for _ in 0..2 {
            self.nodes[dev].observe();
            self.nodes[dev].advance(1000);
        }
    }
    fn sync(&mut self) {
        let (a, b) = self.nodes.split_at_mut(1);
        quiet(&mut a[0], &mut b[0]);
        quiet(&mut b[0], &mut a[0]);
    }
    fn restart(&mut self, dev: usize) {
        let offline = self.nodes[dev].log.faults.offline;
        let node = self.nodes.remove(dev);
        let (dir, n, now) = (node.dir.clone(), node.n, node.now.clone());
        drop(node);
        let mut node = reopen(&self.svc, dir, n, now);
        node.log.faults.offline = offline;
        node.r.fence_report(node.s, vec![]).unwrap();
        self.nodes.insert(dev, node);
        self.notice(dev);
    }
    fn online(&mut self, dev: usize) {
        self.nodes[dev].log.faults.offline = false;
        self.nodes[dev].r.on_log_push(LogPush::Reconnected);
        self.nodes[dev].drive();
    }
    fn answer(&mut self, dev: usize, hold: &Hold, how: usize) {
        let mine = words(side(&hold.mine));
        let theirs = hold
            .theirs
            .as_ref()
            .map(side)
            .map(words)
            .unwrap_or_default();
        let (how, gone) = match how {
            0 => (HoldResolution::KeepMine, theirs),
            1 => (HoldResolution::TakeTheirs, mine.clone()),
            2 => (HoldResolution::KeepBoth, BTreeSet::new()),
            3 => (HoldResolution::Delete, &mine | &theirs),
            _ => {
                let word = self.word();
                let text = typed(side(&hold.mine), 0, &word);
                (HoldResolution::Use(text), &mine | &theirs)
            }
        };
        let kept = match &how {
            HoldResolution::KeepMine => words(side(&hold.mine)),
            HoldResolution::TakeTheirs => hold
                .theirs
                .as_ref()
                .map(side)
                .map(words)
                .unwrap_or_default(),
            HoldResolution::Use(text) => words(text),
            _ => BTreeSet::new(),
        };
        let node = &mut self.nodes[dev];
        let seen = hold.choice_revision().unwrap();
        match node
            .r
            .resolve_hold_if(node.s, hold.id, how.clone(), Some(seen))
        {
            Ok(receipt) if receipt.state != ReceiptState::Rejected => {
                if matches!(how, HoldResolution::Use(_)) {
                    // Edited over in the dialog, whatever becomes of the answer.
                    self.replaced.extend(&mine - &kept);
                }
                self.accepted.push(Accepted {
                    dev,
                    mutation: receipt.mutation,
                    gone: &gone - &kept,
                    drafted: BTreeSet::new(),
                });
                self.reach("answered");
            }
            refused => {
                if refused.is_err_and(|e| e.problem().reason.as_deref() == Some("hold_changed")) {
                    self.reach("outdated answer refused");
                }
                // The text stays in the dialog that was not accepted.
                if let HoldResolution::Use(text) = how {
                    self.replaced.extend(&words(&text) - &mine);
                }
            }
        }
        self.nodes[dev].drive();
    }
    fn take(&mut self, step: Step) {
        match step {
            Step::Save { dev, file, line } => {
                let Some((path, text)) = self.file(dev, file) else {
                    return;
                };
                let new = typed(&text, line, &self.word());
                // Same-size writes inside one filesystem timestamp tick look
                // unchanged to a scan. People do not save that fast.
                std::thread::sleep(std::time::Duration::from_millis(10));
                fs::write(path, &new).unwrap();
                self.replaced.extend(&words(&text) - &words(&new));
                self.notice(dev);
            }
            Step::Move { dev, file, to } => {
                let Some((path, _)) = self.file(dev, file) else {
                    return;
                };
                let to = self.nodes[dev].dir.join("vault").join(NAMES[to]);
                if !to.exists() {
                    fs::rename(path, to).unwrap();
                    self.notice(dev);
                }
            }
            Step::Remove { dev, file } => {
                let Some((path, text)) = self.file(dev, file) else {
                    return;
                };
                fs::remove_file(path).unwrap();
                self.replaced.extend(words(&text));
                self.notice(dev);
            }
            Step::App { dev, note, line } => {
                let notes = projection(&self.nodes[dev]);
                let Some((path, (id, text))) = notes.iter().nth(note % notes.len().max(1)) else {
                    return;
                };
                let word = self.word();
                let new = typed(text, line, &word);
                let version = |doc: &str| DocVersion {
                    path: path.clone(),
                    doc: Text::Inline(doc.into()),
                };
                let receipt = self.nodes[dev].op(Op::Document(Document {
                    id: *id,
                    base: Some(version(text)),
                    new: Some(version(&new)),
                    if_revision: None,
                }));
                self.accepted.push(Accepted {
                    dev,
                    mutation: receipt.mutation,
                    gone: &words(text) - &words(&new),
                    drafted: BTreeSet::from([word]),
                });
                self.nodes[dev].drive();
            }
            Step::Offline { dev } => self.nodes[dev].log.faults.offline = true,
            Step::Online { dev } => self.online(dev),
            Step::Restart { dev } => self.restart(dev),
            Step::Look { dev } => {
                let node = &mut self.nodes[dev];
                self.seen[dev] = node.r.list_holds(node.s).unwrap().into_iter().next();
            }
            Step::Answer { dev, how } => {
                if let Some(hold) = self.seen[dev].clone() {
                    self.answer(dev, &hold, how);
                }
            }
            Step::Sync => self.sync(),
        }
    }
    /// Words still owed to somebody that no note, file or choice shows.
    fn missing(&mut self) -> BTreeSet<String> {
        let mut owed = &self.written - &self.replaced;
        let mut refused = 0;
        for change in &self.accepted {
            let node = &mut self.nodes[change.dev];
            let state = node.r.receipt(node.s, change.mutation).map(|r| r.state);
            // Taking theirs with nothing to submit confirms without a receipt.
            if matches!(state, Ok(ReceiptState::Rejected)) {
                refused += 1;
                owed = &owed - &change.drafted;
            } else {
                owed = &owed - &change.gone;
            }
        }
        if refused > 0 {
            self.reach("refused after acceptance");
        }
        for node in &mut self.nodes {
            for text in tree(node).values() {
                owed = &owed - &words(text);
            }
            for (_, text) in projection(node).values() {
                owed = &owed - &words(text);
            }
            for hold in node.r.list_holds(node.s).unwrap() {
                for text in [Some(&hold.mine), hold.theirs.as_ref()]
                    .into_iter()
                    .flatten()
                {
                    owed = &owed - &words(side(text));
                }
            }
        }
        owed
    }
    fn show(&mut self) -> String {
        let mut out = String::new();
        for node in &mut self.nodes {
            let holds = node.r.list_holds(node.s).unwrap();
            out += &format!(
                "device {}: pending {} files {:?}\n  notes {:?}\n  choices {holds:?}\n  notices {:?}\n",
                node.n,
                node.r.sync_status().pending,
                tree(node),
                projection(node),
                node.r.refused_files().collect::<Vec<_>>(),
            );
        }
        out
    }
    fn trace(&mut self, what: &dyn std::fmt::Debug) {
        if self.trace {
            eprintln!("after {what:?}\n{}", self.show());
        }
    }
    fn finish(&mut self) -> Result<(), String> {
        self.online(0);
        self.online(1);
        self.trace(&"reconnecting");
        self.sync();
        self.sync();
        self.trace(&"settling");
        let missing = self.missing();
        if !missing.is_empty() {
            return Err(format!("lost {missing:?}\n{}", self.show()));
        }
        // Answer everything still open without giving anything up.
        for _ in 0..12 {
            let mut open = false;
            for dev in 0..2 {
                let node = &mut self.nodes[dev];
                if let Some(hold) = node.r.list_holds(node.s).unwrap().first().cloned() {
                    open = true;
                    let absent = !node.dir.join("vault").join(&hold.path).exists();
                    let how = if absent || side(&hold.mine).is_empty() {
                        0
                    } else {
                        2
                    };
                    self.reach("open at the end");
                    self.answer(dev, &hold, how);
                    self.trace(&("last answer", dev, how));
                }
            }
            self.sync();
            if !open {
                break;
            }
        }
        let missing = self.missing();
        if !missing.is_empty() {
            return Err(format!(
                "lost {missing:?} in the last answers\n{}",
                self.show()
            ));
        }
        let notes = projection(&self.nodes[0]);
        for dev in 0..2 {
            let node = &mut self.nodes[dev];
            let mut files = tree(node);
            // A refused change stays on its device under a per-file notice.
            let noticed: Vec<_> = node.r.refused_files().map(|(p, ..)| p.to_owned()).collect();
            let mut expected: BTreeMap<_, _> = notes
                .iter()
                .map(|(path, (_, text))| (path.clone(), text.clone()))
                .collect();
            for path in &noticed {
                files.remove(path);
                expected.remove(path);
            }
            if !node.r.list_holds(node.s).unwrap().is_empty()
                || projection(node) != notes
                || files != expected
            {
                return Err(format!("devices disagree\n{}", self.show()));
            }
            if !noticed.is_empty() {
                self.reach("notice");
            }
        }
        Ok(())
    }
}

type Outcome = Result<BTreeMap<&'static str, usize>, String>;
fn play(tag: &str, steps: &[Step], trace: bool) -> Outcome {
    let mut run = Run::new(tag, trace);
    let mut dirs = Vec::new();
    dirs.extend(run.nodes.iter().map(|n| n.dir.clone()));
    let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        for step in steps {
            run.take(*step);
            run.trace(step);
        }
        run.finish().map(|()| std::mem::take(&mut run.reached))
    }))
    .unwrap_or_else(|panic| {
        let text = panic.downcast_ref::<String>().cloned();
        Err(format!("panicked: {text:?}"))
    });
    drop(run);
    for dir in dirs {
        let _ = fs::remove_dir_all(dir);
    }
    out
}

/// Drop steps while the sequence still fails.
fn reduce(tag: &str, mut steps: Vec<Step>, mut why: String) -> (Vec<Step>, String) {
    let mut at = steps.len();
    while at > 0 {
        at -= 1;
        let mut fewer = steps.clone();
        fewer.remove(at);
        if let Err(e) = play(tag, &fewer, false) {
            (steps, why) = (fewer, e);
            at = at.min(steps.len());
        }
    }
    let _ = play(tag, &steps, true);
    (steps, why)
}

/// Reduced sequences that once lost text or left a device silently behind.
#[test]
fn reduced_sequences_stay_repaired() {
    use Step::*;
    let save = |dev, line| Save { dev, file: 0, line };
    let app = |dev, line| App { dev, note: 0, line };
    let look = |dev| Look { dev };
    let answer = |dev, how| Answer { dev, how };
    let remove = |dev| Remove { dev, file: 0 };
    let shift = |dev, to| Move { dev, file: 0, to };
    let (delete, custom) = (3, 4);
    let mut failed = Vec::new();
    for (what, steps) in [
        (
            "a file deleted just before a peer's edit arrives",
            vec![save(0, 0), remove(1)],
        ),
        (
            "a file deleted just before a peer's rename arrives",
            vec![remove(1), shift(0, 1)],
        ),
        (
            "a file renamed just before a peer's edit arrives",
            vec![save(0, 1), shift(1, 1)],
        ),
        (
            "a file renamed just before a peer's rename arrives",
            vec![shift(1, 1), shift(0, 2)],
        ),
        (
            "a file renamed just before a peer's edit and rename arrive",
            vec![
                Offline { dev: 1 },
                save(1, 0),
                shift(1, 1),
                Online { dev: 1 },
                shift(0, 2),
            ],
        ),
        (
            "both devices give a file the same new name and one edits it",
            vec![
                Offline { dev: 1 },
                save(1, 0),
                shift(1, 1),
                Online { dev: 1 },
                shift(0, 1),
            ],
        ),
        (
            "a file edited and renamed just before a peer's rename arrives",
            vec![
                Offline { dev: 0 },
                save(0, 0),
                shift(0, 2),
                shift(1, 1),
                Online { dev: 0 },
            ],
        ),
        (
            "two offline saves, the first of which conflicts",
            vec![save(0, 0), Offline { dev: 1 }, save(1, 0), save(1, 0)],
        ),
        (
            "a held file that is then moved",
            vec![save(0, 0), save(1, 0), shift(1, 1)],
        ),
        (
            "a held file that is moved twice and saved",
            vec![save(0, 0), save(1, 0), shift(1, 1), shift(1, 2), save(1, 1)],
        ),
        (
            "a peer's edit merged into the file before the next one conflicts",
            vec![app(1, 1), app(1, 0), save(0, 0)],
        ),
        (
            "a peer's rename moving the file under a refused answer",
            vec![
                save(1, 1),
                remove(0),
                Sync,
                shift(1, 2),
                save(1, 0),
                look(0),
                shift(1, 0),
                answer(0, custom),
            ],
        ),
        (
            "deleting a note whose next edit has not arrived",
            vec![
                save(0, 1),
                save(1, 1),
                look(1),
                save(0, 0),
                answer(1, delete),
            ],
        ),
        (
            "deleting offline a note a peer keeps editing",
            vec![
                save(0, 0),
                save(1, 0),
                save(0, 1),
                look(1),
                app(0, 0),
                Offline { dev: 1 },
                answer(1, delete),
            ],
        ),
    ] {
        if let Err(why) = play("known", &steps, false) {
            failed.push(format!("{what}: {why}"));
        }
    }
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

#[test]
fn no_typed_word_is_lost_and_both_devices_agree() {
    let count: u64 = std::env::var("MDBN_CONFLICT_SEQUENCES")
        .map_or(60, |n| n.parse().expect("a sequence count"));
    let mut reached: BTreeMap<&str, usize> = BTreeMap::new();
    let mut failed = Vec::new();
    for seed in 0..count {
        let mut random = Seed(seed);
        let steps: Vec<_> = (0..24).map(|_| random.step()).collect();
        match play("main", &steps, false) {
            Ok(r) => {
                for (what, n) in r {
                    *reached.entry(what).or_default() += n;
                }
            }
            Err(why) => failed.push((seed, steps, why)),
        }
    }
    eprintln!(
        "{count} sequences, {} failed, reached {reached:?}",
        failed.len()
    );
    if !failed.is_empty() {
        let seeds: Vec<_> = failed.iter().map(|(seed, ..)| *seed).collect();
        for (seed, steps, why) in failed.into_iter().take(4) {
            let (steps, why) = reduce("reduced", steps, why);
            eprintln!("seed {seed}: {steps:#?}\n{why}");
        }
        panic!("failing seeds {seeds:?}");
    }
    for what in [
        "answered",
        "outdated answer refused",
        "refused after acceptance",
        "open at the end",
    ] {
        assert!(reached.contains_key(what), "no sequence reached: {what}");
    }
}
