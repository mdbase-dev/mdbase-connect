//! Invariants of planned record paths, attacked with table and property tests.
//!
//! Whatever `plan` accepts must satisfy the portable path policy
//! (`paths::check_path`) and keep path keys unique. The request checks see only
//! the paths a mutation names; a written path can also be derived from a type's
//! path pattern or carry the collision suffix, so these tests check the result.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::collections::BTreeMap;

use mdbn_core::ids::Uuid;
use mdbn_core::intent::{
    ConflictMode, Create, Delete, Mutation, Op, OpClock, Rename, Source, Update,
};
use mdbn_core::paths::{check_path, path_key};
use mdbn_core::plan::{Effect, PlanOptions, Planned, Stage};
use mdbn_core::state::{MemState, StateView};
use mdbn_core::value::{Map, Value};
use support::Rng;

const CONFIG: &str = "spec_version: \"0.3.0\"\nsettings:\n  validation: warn\n";
/// A type whose path is derived from `title` (not stored in the path).
const NOTE: &str = "---\nkind: mdbase.type\nname: note\nmatch: {path_glob: 'notes/*.md'}\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      title: {type: string}\ncollection:\n  path:\n    pattern: 'notes/{title}.md'\n---\n";
/// A type whose `title` is stored in the path.
const TASK: &str = "---\nkind: mdbase.type\nname: task\nmatch: {path_glob: 'tasks/*.md'}\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    required: [title]\n    properties:\n      title: {type: string}\ncollection:\n  path:\n    pattern: 'tasks/{title}.md'\n    fields: [title]\n---\n";

fn id(n: u16) -> Uuid {
    let mut b = [0u8; 16];
    b[0] = 0x01;
    b[14] = (n >> 8) as u8;
    b[15] = n as u8;
    Uuid(b)
}

fn state() -> MemState {
    let mut s = MemState::new();
    s.insert_resource("mdbase.yaml", CONFIG);
    s.insert_resource("_types/note.md", NOTE);
    s.insert_resource("_types/task.md", TASK);
    s
}

fn mutation(n: u16, ops: Vec<Op>) -> Mutation {
    Mutation {
        id: id(0x4000 + n),
        origin: id(0x7fff),
        base_seq: 0,
        clock: OpClock {
            instant_ms: 1_767_225_600_000,
            tz: "UTC".into(),
            local_date: "2026-01-01".into(),
        },
        seed: [7; 32],
        source: Source::Api,
        ops,
        on_behalf: None,
        conflict_mode: ConflictMode::Record,
        validated_at: None,
        room: None,
    }
}

fn title(t: &str) -> Option<Map> {
    Some(
        [("title".to_owned(), Value::string(t))]
            .into_iter()
            .collect(),
    )
}

fn create_by_title(rid: Uuid, ty: &str, t: &str) -> Op {
    Op::Create(Create {
        id: rid,
        type_name: Some(ty.into()),
        frontmatter: title(t),
        ..Create::default()
    })
}

/// The paths a planned result writes records or files to.
fn effect_paths(p: &Planned) -> Vec<&str> {
    p.effects
        .iter()
        .filter_map(|e| match e {
            Effect::PutRecord { path, .. }
            | Effect::PutFile { path, .. }
            | Effect::PutAttachmentFile { path, .. }
            | Effect::PutUnindexedMarkdown { path, .. }
            | Effect::ReindexUnindexedMarkdown { path, .. }
            | Effect::ReindexOrdinaryFile { path, .. } => Some(path.as_str()),
            _ => None,
        })
        .collect()
}

fn assert_effect_paths_valid(p: &Planned, context: &str) {
    for path in effect_paths(p) {
        assert_eq!(
            check_path(path),
            Ok(()),
            "{context}: the plan was accepted with an effect path the policy refuses \
             ({} bytes, last segment {} bytes): {path:?}",
            path.len(),
            path.rsplit('/').next().map_or(0, str::len),
        );
    }
}

/// Every stage that can accept a plan.
fn stages() -> [PlanOptions; 2] {
    [
        PlanOptions {
            stage: Stage::Submit {
                level: mdbn_core::intent::Level::Error,
            },
        },
        PlanOptions { stage: Stage::Head },
    ]
}

/// The collision rule appends ` (n)` to a derived path. When the derived name
/// is within four bytes of the 255-byte segment limit, the suffixed name is
/// over it. The plan must reject, or allocate a path the policy accepts.
#[test]
fn a_collision_suffix_never_leaves_the_path_policy() {
    // `notes/<title>.md`: the last segment is `title.len() + 3` bytes.
    for (label, t) in [
        ("ascii at the segment limit", "a".repeat(252)),
        ("ascii one under the limit", "a".repeat(251)),
        ("ascii, suffix lands on the limit", "a".repeat(248)),
        // 84 three-byte characters: a realistic CJK title of 84 characters.
        ("cjk at the segment limit", "語".repeat(84)),
        ("emoji near the segment limit", "😀".repeat(63)),
    ] {
        let mut s = state();
        let first = mutation(1, vec![create_by_title(id(1), "note", &t)]);
        let p = mdbn_core::plan(&first, &s, &PlanOptions { stage: Stage::Head })
            .unwrap_or_else(|r| panic!("{label}: first create rejected: {r:?}"));
        assert_effect_paths_valid(&p, label);
        s.apply(&p);

        for opts in stages() {
            let second = mutation(2, vec![create_by_title(id(2), "note", &t)]);
            match mdbn_core::plan(&second, &s, &opts) {
                // A rejection is an acceptable outcome: the caller is told.
                Err(_) => {}
                Ok(p) => assert_effect_paths_valid(&p, &format!("{label}, {:?}", opts.stage)),
            }
        }
    }
}

/// The same rule against the whole-path limit of 1,024 bytes.
#[test]
fn a_collision_suffix_never_exceeds_the_path_limit() {
    // A type five folders deep, so the whole path reaches exactly 1,024 bytes
    // with every segment under 255: 5 + 3 * 251 + 63 + 200 + 3.
    let deep = "---\nkind: mdbase.type\nname: deep\nmatch: {path_glob: 'deep/**/*.md'}\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      a: {type: string}\n      b: {type: string}\n      c: {type: string}\n      d: {type: string}\n      title: {type: string}\ncollection:\n  path:\n    pattern: 'deep/{a}/{b}/{c}/{d}/{title}.md'\n---\n";
    let mut s = state();
    s.insert_resource("_types/deep.md", deep);
    let seg = "s".repeat(250);
    let d = "s".repeat(62);
    let t = "t".repeat(200);
    let fm = || -> Option<Map> {
        Some(
            [
                ("a".to_owned(), Value::string(seg.as_str())),
                ("b".to_owned(), Value::string(seg.as_str())),
                ("c".to_owned(), Value::string(seg.as_str())),
                ("d".to_owned(), Value::string(d.as_str())),
                ("title".to_owned(), Value::string(t.as_str())),
            ]
            .into_iter()
            .collect(),
        )
    };
    let create = |rid: Uuid| {
        Op::Create(Create {
            id: rid,
            type_name: Some("deep".into()),
            frontmatter: fm(),
            ..Create::default()
        })
    };
    let p = mdbn_core::plan(
        &mutation(1, vec![create(id(1))]),
        &s,
        &PlanOptions { stage: Stage::Head },
    )
    .expect("a 1,024-byte derived path is legal");
    assert_eq!(effect_paths(&p).first().map(|p| p.len()), Some(1024));
    assert_effect_paths_valid(&p, "first");
    s.apply(&p);
    for opts in stages() {
        if let Ok(p) = mdbn_core::plan(&mutation(2, vec![create(id(2))]), &s, &opts) {
            assert_effect_paths_valid(&p, &format!("second, {:?}", opts.stage));
        }
    }
}

/// Titles and names chosen to sit on the edges of the path rules.
const NAMES: &[&str] = &[
    "a",
    "A",
    "Straße",
    "STRASSE",
    "strasse",
    "Café",
    "Cafe\u{301}",
    "CAFÉ",
    "ǰ",
    "J\u{30c}",
    "ı",
    "I",
    "i",
    "İ",
    "ﬁle",
    "file",
    "FILE",
    "ᾳ",
    "ΑΙ",
    "αι",
    "Kelvin K",
    "kelvin \u{212a}",
    "Call Bob",
    "Call Bob (2)",
    "call bob",
    "x.y",
    "x.Y",
    "日本",
    "😀",
    "con1",
    "a~b",
];

const TYPES: &[&str] = &["note", "task"];
const FOLDERS: &[&str] = &["notes", "Notes", "tasks", "misc"];

fn gen_name(r: &mut Rng) -> String {
    match r.below(10) {
        // Near the 255-byte segment limit, so a suffix or `.md` crosses it.
        0 => "n".repeat(246 + r.usize(8)),
        1 => "語".repeat(82 + r.usize(3)),
        _ => (*r.pick(NAMES)).to_owned(),
    }
}

/// Random mutations against one state. After every accepted plan:
/// 1. each effect path satisfies the path policy;
/// 2. no two live records share a path key;
/// 3. every live record's path satisfies the path policy.
#[test]
fn accepted_plans_keep_paths_valid_and_keys_unique() {
    for seed in 0..120u64 {
        let mut r = Rng::new(seed);
        let mut s = state();
        let mut live: Vec<Uuid> = Vec::new();
        let mut next = 1u16;
        for step in 0..40u16 {
            let op = match r.below(10) {
                0..=2 => {
                    let rid = id(next);
                    next += 1;
                    let ty: &str = *r.pick(TYPES);
                    create_by_title(rid, ty, &gen_name(&mut r))
                }
                3 => {
                    let rid = id(next);
                    next += 1;
                    Op::Create(Create {
                        id: rid,
                        path: Some({
                            let folder: &str = *r.pick(FOLDERS);
                            format!("{folder}/{}.md", gen_name(&mut r))
                        }),
                        frontmatter: title("t"),
                        ..Create::default()
                    })
                }
                4..=6 if !live.is_empty() => {
                    let rid = *r.pick(&live);
                    let from = s.record(&rid).map(|x| x.path).unwrap_or_default();
                    Op::Rename(Rename {
                        id: rid,
                        from,
                        to: {
                            let folder: &str = *r.pick(FOLDERS);
                            format!("{folder}/{}.md", gen_name(&mut r))
                        },
                        update_refs: r.chance(1, 2),
                        if_revision: None,
                    })
                }
                7..=8 if !live.is_empty() => Op::Update(Update {
                    id: *r.pick(&live),
                    patch: title(&gen_name(&mut r)),
                    ..Update::default()
                }),
                _ if !live.is_empty() => Op::Delete(Delete {
                    id: *r.pick(&live),
                    ..Delete::default()
                }),
                _ => continue,
            };
            let m = mutation(step, vec![op.clone()]);
            let stage = if r.chance(1, 2) {
                Stage::Head
            } else {
                Stage::Submit {
                    level: mdbn_core::intent::Level::Warn,
                }
            };
            let Ok(p) = mdbn_core::plan(&m, &s, &PlanOptions { stage }) else {
                continue;
            };
            assert_effect_paths_valid(&p, &format!("seed {seed} step {step} {op:?}"));
            s.apply(&p);
            live = s.record_ids();

            let mut by_key: BTreeMap<String, String> = BTreeMap::new();
            for rid in &live {
                let rec = s.record(rid).unwrap();
                assert_eq!(
                    check_path(&rec.path),
                    Ok(()),
                    "seed {seed} step {step}: live record at a refused path {:?}",
                    rec.path
                );
                if let Some(other) = by_key.insert(path_key(&rec.path), rec.path.clone()) {
                    panic!(
                        "seed {seed} step {step}: {:?} and {other:?} share a path key after {op:?}",
                        rec.path
                    );
                }
            }
        }
    }
}
