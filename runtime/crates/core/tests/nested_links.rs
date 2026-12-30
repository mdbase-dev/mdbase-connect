//! Links declared inside objects and lists (`collection.links` with a nested
//! field reference, spec 07 "Field References" and 08) behave like top-level ones.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use mdbn_core::doc::Document;
use mdbn_core::ids::Uuid;
use mdbn_core::intent::{ConflictMode, Mutation, Op, OpClock, Rename, Source};
use mdbn_core::links::{frontmatter_links, links_to};
use mdbn_core::plan::{Effect, PlanOptions, Planned, Stage};
use mdbn_core::state::{MemState, StateView};
use mdbn_core::validate::cross_record_issues;

const CONFIG: &str = "spec_version: \"0.3.0\"\nsettings:\n  validation: warn\n";
const BOARD: &str = "---\nkind: mdbase.type\nname: board\nmatch:\n  path_glob: \"boards/*.md\"\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\ncollection:\n  links:\n    cards[].record:\n      target_type: note\n      validate_exists: true\n    meta.owner:\n      validate_exists: false\n    /first/0/ref:\n      validate_exists: false\n    groups[].members[]:\n      validate_exists: false\n---\n";
const NOTE: &str = "---\nkind: mdbase.type\nname: note\nmatch:\n  path_glob: \"notes/*.md\"\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n---\n";
const SOURCE: &str = "---\ntitle: Board\ncards:\n  - id: c1\n    record: \"[[notes/a|Alpha]]\"\n    x: 1\n  - id: c2\n    record: \"[[notes/b]]\"\n    x: 2\nmeta:\n  owner: ../notes/a.md\nfirst:\n  - ref: \"[[notes/a]]\"\ngroups:\n  - members: [\"[[notes/b]]\", \"[[notes/a]]\"]\nloose:\n  - not_declared: \"[[notes/a]]\"\n---\nBody.\n";

fn id(n: u8) -> Uuid {
    let mut b = [0u8; 16];
    b[0] = 0x01;
    b[15] = n;
    Uuid(b)
}

fn state(board: &str) -> MemState {
    let mut s = MemState::new();
    s.insert_resource("mdbase.yaml", CONFIG);
    s.insert_resource("_types/board.md", BOARD);
    s.insert_resource("_types/note.md", NOTE);
    s.insert_record(id(1), "notes/a.md", "---\ntitle: A\n---\n");
    s.insert_record(id(2), "notes/b.md", "---\ntitle: B\n---\n");
    s.insert_record(id(3), "boards/x.md", board);
    s
}

fn rename_a(s: &MemState) -> Planned {
    let m = Mutation {
        id: id(200),
        origin: id(201),
        base_seq: 0,
        clock: OpClock {
            instant_ms: 1_767_225_600_000,
            tz: "UTC".into(),
            local_date: "2026-01-01".into(),
        },
        seed: [7; 32],
        source: Source::Api,
        ops: vec![Op::Rename(Rename {
            id: id(1),
            from: "notes/a.md".into(),
            to: "notes/z.md".into(),
            update_refs: true,
            if_revision: None,
        })],
        on_behalf: None,
        conflict_mode: ConflictMode::Record,
        validated_at: None,
        room: None,
    };
    mdbn_core::plan(&m, s, &PlanOptions { stage: Stage::Head }).unwrap()
}

#[test]
fn declared_nested_links_are_found_with_their_declared_field() {
    let s = state(SOURCE);
    let catalog = s.catalog();
    let doc = Document::parse_at("boards/x.md", SOURCE);
    let found: Vec<(String, String)> =
        frontmatter_links(&catalog, &["board".into()], doc.frontmatter())
            .into_iter()
            .map(|l| (l.field.unwrap().field, l.raw))
            .collect();
    let has = |f: &str, raw: &str| found.contains(&(f.to_owned(), raw.to_owned()));
    assert!(has("cards[].record", "[[notes/a|Alpha]]"), "{found:?}");
    assert!(has("cards[].record", "[[notes/b]]"), "{found:?}");
    assert!(has("meta.owner", "../notes/a.md"), "{found:?}");
    assert!(has("/first/0/ref", "[[notes/a]]"), "{found:?}");
    assert!(has("groups[].members[]", "[[notes/a]]"), "{found:?}");
    // An undeclared nested wikilink is still not a link (spec 08).
    assert_eq!(found.len(), 6, "{found:?}");
}

#[test]
fn nested_links_are_backlinks() {
    let s = state(SOURCE);
    let to_a = links_to(&s, id(1));
    assert_eq!(to_a.len(), 4, "{to_a:?}");
    assert!(to_a.iter().all(|l| l.path == "boards/x.md"));
}

#[test]
fn a_rename_rewrites_nested_links_and_nothing_else() {
    let p = rename_a(&state(SOURCE));
    let doc = p
        .effects
        .iter()
        .find_map(|e| match e {
            Effect::PutRecord { id: i, doc, .. } if *i == id(3) => Some(doc.clone()),
            _ => None,
        })
        .expect("the board is rewritten");
    let before = Document::parse_at("boards/x.md", SOURCE);
    let after = Document::parse_at("boards/x.md", &*doc);
    let expected = SOURCE
        .replace("\"[[notes/a|Alpha]]\"", "\"[[notes/z|Alpha]]\"")
        .replace("../notes/a.md", "../notes/z.md")
        .replace("- ref: \"[[notes/a]]\"", "- ref: \"[[notes/z]]\"")
        .replace(
            "\"[[notes/b]]\", \"[[notes/a]]\"",
            "\"[[notes/b]]\", \"[[notes/z]]\"",
        );
    let want = Document::parse_at("boards/x.md", &*expected);
    assert_eq!(after.frontmatter(), want.frontmatter(), "{doc}");
    assert_ne!(after.frontmatter(), before.frontmatter());
    assert_eq!(after.body(), before.body());
}

#[test]
fn declared_rules_apply_to_nested_links() {
    let source = SOURCE.replace("[[notes/b]]\"\n    x: 2", "[[notes/gone]]\"\n    x: 2");
    let s = state(&source);
    let issues = cross_record_issues(&s, id(3));
    let missing: Vec<_> = issues
        .iter()
        .filter(|i| i.code == "link_not_found")
        .collect();
    assert_eq!(missing.len(), 1, "{issues:?}");
    assert_eq!(missing[0].location.as_deref(), Some("/cards/1/record"));
}

#[test]
fn malformed_values_under_a_nested_declaration_hold_no_links() {
    let s = state("---\ncards: \"[[notes/a]]\"\nmeta: 3\ngroups: [1, {members: 2}]\n---\n");
    // `cards` is itself a complete wikilink, so it is an undeclared top-level link.
    assert_eq!(links_to(&s, id(1)).len(), 1);
}
