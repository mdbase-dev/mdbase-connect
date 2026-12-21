//! The three-way body merge against an oracle that does not call it.
//!
//! `merge_properties.rs` checks the merged body against `merge_body` itself.
//! Here each side is built from ground truth (which base lines it kept and what
//! it inserted where), so the expected merge is known without running a diff.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use mdbn_core::merge::merge_body;
use support::Rng;

/// One side's edit of the base, recorded as it is made.
struct Side {
    /// Whether each base line survives.
    kept: Vec<bool>,
    /// Lines inserted before base line `i`; index `n` is after the last line.
    inserted: Vec<Vec<String>>,
}

impl Side {
    /// A random edit. Every inserted line is unique (`tag` and a counter) unless
    /// `fillers`, which also inserts blank lines the base may already hold.
    fn random(r: &mut Rng, n: usize, tag: char, fillers: bool) -> Side {
        let mut counter = 0u32;
        let mut line = |r: &mut Rng| {
            if fillers && r.chance(1, 3) {
                return "\n".to_owned();
            }
            counter += 1;
            format!("{tag}{counter}\n")
        };
        let style = r.below(4);
        let kept = (0..n)
            .map(|_| match style {
                // Mostly appends and inserts.
                0 => true,
                _ => !r.chance(1, 5),
            })
            .collect();
        let inserted = (0..=n)
            .map(|i| {
                let here = match style {
                    // Appends only.
                    0 => i == n,
                    _ => r.chance(1, 5),
                };
                if here {
                    (0..=r.usize(2)).map(|_| line(r)).collect()
                } else {
                    Vec::new()
                }
            })
            .collect();
        Side { kept, inserted }
    }

    /// This side's lines for base lines `lo..hi` and the gaps `lo..=hi`.
    fn chunk(&self, base: &[String], lo: usize, hi: usize) -> Vec<String> {
        let mut out = Vec::new();
        let lines = self.inserted[lo..hi].iter().zip(&self.kept[lo..hi]);
        for ((inserted, kept), line) in lines.zip(&base[lo..hi]) {
            out.extend(inserted.iter().cloned());
            if *kept {
                out.push(line.clone());
            }
        }
        out.extend(self.inserted[hi].iter().cloned());
        out
    }

    fn text(&self, base: &[String]) -> String {
        self.chunk(base, 0, base.len()).concat()
    }

    fn appends_only(&self) -> bool {
        let n = self.kept.len();
        self.kept.iter().all(|k| *k) && self.inserted[..n].iter().all(Vec::is_empty)
    }

    fn unique_inserts(&self) -> impl Iterator<Item = &String> {
        self.inserted.iter().flatten().filter(|l| *l != "\n")
    }
}

/// diff3 over the true alignment: a base line both sides kept is stable; the
/// lines between two stable lines are one chunk.
fn oracle(base: &[String], f: &Side, s: &Side) -> Option<String> {
    let n = base.len();
    let mut out = String::new();
    let mut lo = 0;
    loop {
        let stable = (lo..n).find(|&i| f.kept[i] && s.kept[i]);
        let hi = stable.unwrap_or(n);
        // The gap before a stable line belongs to the chunk it ends.
        let (bc, fc, sc) = (
            base[lo..hi].to_vec(),
            f.chunk(base, lo, hi),
            s.chunk(base, lo, hi),
        );
        let take = if fc == sc || sc == bc {
            fc
        } else if fc == bc {
            sc
        } else {
            return None;
        };
        out.push_str(&take.concat());
        match stable {
            None => return Some(out),
            Some(i) => {
                out.push_str(&base[i]);
                lo = i + 1;
            }
        }
    }
}

fn count(text: &str, line: &str) -> usize {
    text.split_inclusive('\n').filter(|l| *l == line).count()
}

/// The order of `side`'s lines that survive in `merged` is unchanged.
fn assert_order(merged: &str, side: &str, what: &str) {
    let unique = |l: &&str| *l != "\n";
    let m: Vec<&str> = merged.split_inclusive('\n').filter(unique).collect();
    let mut at = 0;
    for l in side.split_inclusive('\n').filter(unique) {
        if let Some(i) = m[at..].iter().position(|x| *x == l) {
            at += i + 1;
        } else {
            assert!(
                !m.contains(&l),
                "{what}: line {l:?} is out of order in the merge\nside:\n{side}\nmerged:\n{merged}"
            );
        }
    }
}

/// Every line unique: the alignment is unambiguous, so the merge must equal the
/// oracle exactly, conflicts included.
#[test]
fn unique_lines_merge_exactly_as_the_true_alignment_says() {
    let (mut clean, mut conflicts, mut appends) = (0u32, 0u32, 0u32);
    for seed in 0..20_000u64 {
        let mut r = Rng::new(seed);
        let n = r.usize(13);
        let base: Vec<String> = (0..n).map(|i| format!("b{i}\n")).collect();
        let f = Side::random(&mut r, n, 'F', false);
        let s = Side::random(&mut r, n, 'S', false);
        let (bt, ft, st) = (base.concat(), f.text(&base), s.text(&base));
        let got = merge_body(&bt, &ft, &st);
        let want = if ft != st && st != bt && ft != bt && f.appends_only() && s.appends_only() {
            // Append-append (spec 12A rule 2): base, first's text, second's.
            appends += 1;
            Some(format!("{ft}{}", s.inserted[n].concat()))
        } else {
            oracle(&base, &f, &s)
        };
        assert_eq!(
            got, want,
            "seed {seed}\nbase:\n{bt}\nfirst:\n{ft}\nsecond:\n{st}"
        );
        match got {
            Some(_) => clean += 1,
            None => conflicts += 1,
        }
    }
    // The generator reaches every outcome.
    assert!(
        clean > 1_000 && conflicts > 1_000 && appends > 100,
        "{clean} {conflicts} {appends}"
    );
}

/// Blank lines repeat in the base and in both sides, so the alignment is
/// ambiguous. Whatever alignment the diff picks, a clean merge keeps every
/// uniquely tagged line either side inserted exactly once, drops every base
/// line either side deleted, and keeps each side's order.
#[test]
fn a_clean_merge_loses_and_doubles_nothing_when_lines_repeat() {
    let (mut clean, mut undone) = (0u32, 0u32);
    for seed in 0..20_000u64 {
        let mut r = Rng::new(seed);
        let n = r.usize(16);
        let base: Vec<String> = (0..n)
            .map(|i| {
                if r.chance(1, 3) {
                    "\n".to_owned()
                } else {
                    format!("b{i}\n")
                }
            })
            .collect();
        let f = Side::random(&mut r, n, 'F', true);
        let s = Side::random(&mut r, n, 'S', true);
        let (mut bt, mut ft, mut st) = (base.concat(), f.text(&base), s.text(&base));
        // Sometimes a text lacks its final line terminator.
        let mut whole = true;
        for t in [&mut bt, &mut ft, &mut st] {
            if r.chance(1, 6) && t.ends_with('\n') {
                t.pop();
                whole = false;
            }
        }
        let Some(merged) = merge_body(&bt, &ft, &st) else {
            continue;
        };
        clean += 1;
        let context =
            format!("seed {seed}\nbase:\n{bt}\nfirst:\n{ft}\nsecond:\n{st}\nmerged:\n{merged}");
        // Compare line contents: a missing final terminator changes the last
        // line's bytes but not what the person wrote on it.
        let has = |line: &str| {
            merged
                .lines()
                .filter(|l| *l == line.trim_end_matches('\n'))
                .count()
        };
        for l in f.unique_inserts().chain(s.unique_inserts()) {
            assert_eq!(
                has(l),
                1,
                "inserted line {l:?} is not in the merge once\n{context}"
            );
        }
        for (i, l) in base.iter().enumerate().filter(|(_, l)| *l != "\n") {
            if f.kept[i] && s.kept[i] {
                assert_eq!(
                    has(l),
                    1,
                    "base line {l:?}, kept by both, is not in the merge once\n{context}"
                );
            } else {
                // A line one side deleted is normally gone. It can survive when
                // the other side's text also reads as moving it (see
                // `a_deletion_is_undone_when_the_other_side_reflows_blank_lines`),
                // but it is never doubled.
                assert!(
                    has(l) <= 1,
                    "deleted base line {l:?} is in the merge twice\n{context}"
                );
                undone += u32::from(has(l) == 1);
            }
        }
        if whole {
            assert_order(&merged, &ft, "first");
            assert_order(&merged, &st, "second");
            // Blank lines are neither invented nor swallowed: the merge holds
            // at most the base's plus every one a side inserted, and at least
            // the base's less every one a side deleted.
            let blank = |t: &str| count(t, "\n");
            let inserted = |x: &Side| x.inserted.iter().flatten().filter(|l| *l == "\n").count();
            let deleted = |x: &Side| (0..n).filter(|&i| base[i] == "\n" && !x.kept[i]).count();
            let (low, high) = (
                blank(&bt).saturating_sub(deleted(&f) + deleted(&s)),
                blank(&bt) + inserted(&f) + inserted(&s),
            );
            assert!(
                (low..=high).contains(&blank(&merged)),
                "the merge holds {} blank lines, outside {low}..={high}\n{context}",
                blank(&merged)
            );
        }
    }
    assert!(clean > 2_000, "only {clean} clean merges");
    // Rare, and only where blank lines make the alignment ambiguous.
    assert!(
        undone * 100 < clean,
        "{undone} deletions undone in {clean} clean merges"
    );
}

/// What the property above tolerates, pinned. `first` deletes the line `b3`;
/// `second` adds a blank line above `b3` and removes one below it. A longest
/// common subsequence of the base and `second` can leave `b3` out (it is as
/// long as one that keeps it), so the merge reads `second` as moving `b3`, and
/// the result is clean with `b3` still in it: `first`'s deletion is undone
/// without a conflict. `git merge-file` does the same with its default Myers
/// diff and reports a conflict with `--diff-algorithm=histogram`.
#[test]
fn a_deletion_is_undone_when_the_other_side_reflows_blank_lines() {
    let base = "b0\n\n\nb3\n\n\nb6\n";
    let first = "b0\n\n\n\n\nb6\n";
    let second = "b0\n\n\n\nb3\n\nb6\n";
    assert_eq!(merge_body(base, first, second).as_deref(), Some(second));
}
