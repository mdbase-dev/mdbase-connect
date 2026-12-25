//! Native ClientApi + real Core planner/validator over MemStore. Not SQL, browser,
//! app-intake, transport cancellation or operational qualification.
use super::engine::{Node, node, settle};
use crate::api::{ClientApi, ErrorCode, SessionId, Target, Validate};
use crate::fake::FakeLogService;
use crate::mem::MemStore;
use crate::{Store, Tx};
use mdbn_wire::client::{Include, ReceiptState, SubmitParams};
use mdbn_wire::common::{B16, Text};
use mdbn_wire::intent::{Op, ResourcePut};

fn configured(level: &str, unique: bool) -> (FakeLogService, Node) {
    let service = FakeLogService::new();
    let mut store = MemStore::new();
    let unique = if unique {
        "collection:\n  links:\n    related: {validate_exists: true}\n  unique:\n    - field: slug\n      enforce: report\n"
    } else {
        ""
    };
    store.commit(Tx { resources_put: vec![
        ("mdbase.yaml".into(),format!("spec_version: '0.3.0'\nsettings:\n  validation: {level}\n")),
        ("_types/task.md".into(),format!("---\nkind: mdbase.type\nname: Task\nmatch:\n  path_glob: 'tasks/**/*.md'\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    required: [title]\n    properties:\n      title: {{type: string}}\n      done: {{type: [boolean, string]}}\n{unique}---\n")),
    ], ..Tx::default() }).unwrap();
    let mut a = node(&service, 1, store);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a]);
    assert!(a.r.catalog.is_valid(), "{:?}", a.r.catalog.issues());
    (service, a)
}
// Preserve the real writer's error-level gate: narrow the definition only after
// the records were genuinely admitted by its prior compatible schema.
fn narrow_schema(a: &mut Node) {
    let source = a.r.store.resource("_types/task.md").unwrap().unwrap();
    let replacement = source.replace("type: [boolean, string]", "type: boolean");
    let receipts =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::ResourcePut(ResourcePut {
                    path: "_types/task.md".into(),
                    doc: Text::Inline(replacement),
                    base_revision: Some(mdbn_wire::hash::sha256(source.as_bytes())),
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
    assert_eq!(
        receipts[0].state,
        ReceiptState::Pending,
        "{:?}",
        receipts[0].problem
    );
}
fn target(n: u8) -> Target {
    Target::Id(B16([n; 16]))
}
fn actual(a: &mut Node, n: u8) -> mdbn_wire::client::RecordView {
    a.r.get(
        a.s,
        target(n),
        Include {
            document: Some(true),
            body: Some(true),
            effective: None,
            diagnostics: None,
        },
    )
    .unwrap()
}

#[test]
fn validation_schema_diagnostics_bind_actual_pending_and_confirmed_document_without_writes() {
    let (_, mut a) = configured("warn", false);
    let write = a.create(
        10,
        "tasks/one.md",
        "---\ntitle: One\ndone: wrong\n---\nBody\n",
    );
    assert_eq!(write.state, ReceiptState::Pending, "{:?}", write.problem);
    narrow_schema(&mut a);
    let seen = actual(&mut a, 10);
    let commits = a.r.store.data().borrow().commits;
    let rows =
        a.r.validate(
            a.s,
            Validate::Targets(vec![
                target(10),
                Target::Path(seen.path.clone()),
                target(10),
            ]),
        )
        .unwrap();
    assert_eq!(a.r.store.data().borrow().commits, commits);
    assert_eq!(rows.len(), 3);
    for row in &rows {
        assert_eq!(row.id, seen.id);
        assert_eq!(row.path, seen.path);
        assert_eq!(row.revision, seen.revision);
        assert_eq!(
            row.revision,
            mdbn_wire::hash::sha256(seen.document.as_ref().unwrap().as_bytes())
        );
        let mut expected = mdbn_core::validate::validate_record(
            &a.r.layer.catalog().unwrap_or_else(|| a.r.catalog.clone()),
            &seen.path,
            seen.document.as_ref().unwrap(),
        );
        expected = mdbn_core::validate::apply_level(expected, mdbn_core::intent::Level::Warn, true);
        assert_eq!(row.issues, expected);
        assert!(row.issues.iter().any(|i| i.code == "schema_type"
            && i.location.as_deref() == Some("/done")
            && i.type_name.as_deref() == Some("Task")
            && i.severity == mdbn_core::validate::Severity::Warning));
    }
    settle(&mut [&mut a]);
    let confirmed = actual(&mut a, 10);
    assert_eq!(
        a.r.validate(a.s, Validate::Targets(vec![target(10)]))
            .unwrap()[0]
            .revision,
        confirmed.revision
    );
    assert_eq!(seen.id, confirmed.id);
}
#[test]
fn validation_off_still_reports_explicit_warnings_and_core_cross_record_links_and_uniqueness() {
    let (_, mut a) = configured("off", true);
    assert_eq!(
        a.create(
            10,
            "tasks/a.md",
            "---\ntitle: A\nslug: same\ndone: wrong\nrelated: '[[missing]]'\n---\n[[missing]]\n"
        )
        .state,
        ReceiptState::Pending
    );
    assert_eq!(
        a.create(11, "tasks/b.md", "---\ntitle: B\nslug: same\n---\nB\n")
            .state,
        ReceiptState::Pending
    );
    narrow_schema(&mut a);
    let rows =
        a.r.validate(a.s, Validate::Targets(vec![target(10)]))
            .unwrap();
    let codes: Vec<_> = rows[0].issues.iter().map(|i| i.code.as_str()).collect();
    assert!(codes.contains(&"schema_type"), "{codes:?}");
    assert!(codes.contains(&"link_not_found"), "{codes:?}");
    assert!(codes.contains(&"duplicate_value"), "{codes:?}");
    assert!(
        rows[0]
            .issues
            .iter()
            .all(|i| i.severity == mdbn_core::validate::Severity::Warning)
    );
    assert!(
        rows[0]
            .issues
            .iter()
            .any(|i| i.tier == mdbn_core::validate::Tier::CrossRecord)
    );
    assert_eq!(a.r.validate(a.s, Validate::All).unwrap().len(), 2);
}
#[test]
fn validation_error_level_retains_real_core_error_severity() {
    let (_, mut a) = configured("error", false);
    assert_eq!(
        a.create(10, "tasks/a.md", "---\ntitle: A\ndone: wrong\n---\nBody\n")
            .state,
        ReceiptState::Pending
    );
    narrow_schema(&mut a);
    let rows =
        a.r.validate(a.s, Validate::Targets(vec![target(10)]))
            .unwrap();
    assert!(
        rows[0]
            .issues
            .iter()
            .any(|i| i.code == "schema_type" && i.severity == mdbn_core::validate::Severity::Error)
    );
}

#[test]
fn validation_missing_or_closed_session_refuses_whole_batch_not_empty_success() {
    let (_, mut a) = configured("error", false);
    a.create(
        10,
        "tasks/good.md",
        "---\ntitle: Good\ndone: true\n---\nGood\n",
    );
    assert!(
        a.r.validate(a.s, Validate::Targets(vec![target(10)]))
            .unwrap()[0]
            .issues
            .is_empty()
    );
    for missing in [target(99), Target::Path("missing.md".into())] {
        assert_eq!(
            a.r.validate(a.s, Validate::Targets(vec![target(10), missing]))
                .unwrap_err()
                .code(),
            Some(ErrorCode::NotFound)
        );
    }
    assert_eq!(
        a.r.validate(SessionId(999), Validate::Targets(vec![]))
            .unwrap_err()
            .code(),
        Some(ErrorCode::Unauthenticated)
    );
    a.r.close(a.s);
    assert_eq!(
        a.r.validate(a.s, Validate::Targets(vec![]))
            .unwrap_err()
            .code(),
        Some(ErrorCode::Unauthenticated)
    );
}
#[test]
fn validation_bounded_targets_and_paths_refuse_before_any_diagnostics() {
    let (_, mut a) = configured("error", false);
    assert_eq!(
        a.r.validate(a.s, Validate::Targets(vec![target(10); 1001]))
            .unwrap_err()
            .code(),
        Some(ErrorCode::TooLarge)
    );
    for path in ["".to_owned(), "é".repeat(2049)] {
        assert_eq!(
            a.r.validate(a.s, Validate::Targets(vec![Target::Path(path)]))
                .unwrap_err()
                .code(),
            Some(ErrorCode::InvalidRequest)
        );
    }
    assert!(
        a.r.validate(a.s, Validate::Targets(vec![]))
            .unwrap()
            .is_empty()
    );
    assert!(a.r.validate(a.s, Validate::All).unwrap().is_empty());
}
#[test]
fn validation_rechecks_actual_grant_authorization_not_hello_snapshot() {
    let (_, mut a) = configured("error", false);
    a.r.sessions.get_mut(&a.s).unwrap().auth = crate::api::SessionAuth::Grant {
        grant: B16([77; 16]),
        client_pk: [88; 32],
    };
    assert_eq!(
        a.r.validate(a.s, Validate::Targets(vec![]))
            .unwrap_err()
            .code(),
        Some(ErrorCode::Unauthenticated)
    );
}

#[test]
fn validation_oversized_real_core_diagnostics_refuse_instead_of_truncating() {
    let (_, mut a) = configured("warn", true);
    a.create(
        10,
        "tasks/base.md",
        "---\ntitle: Base\nslug: same\n---\nBody\n",
    );
    settle(&mut [&mut a]);
    let base = a.r.store.record(&B16([10; 16])).unwrap().unwrap();
    // Synthetic candidates exercise actual Core duplicate diagnostics and output
    // refusal; this is not a claimed signed-sync/SQL confirmation history.
    let mut rows = Vec::new();
    for n in 0..999u32 {
        let mut row = base.clone();
        let mut bytes = [0u8; 16];
        bytes[..4].copy_from_slice(&n.to_be_bytes());
        row.id = B16(bytes);
        row.path = format!("tasks/{}-{n}.md", "x".repeat(1200));
        rows.push(row);
    }
    a.r.store
        .commit(Tx {
            records_put: rows,
            ..Tx::default()
        })
        .unwrap();
    let error =
        a.r.validate(a.s, Validate::Targets(vec![target(10)]))
            .unwrap_err();
    assert_eq!(error.code(), Some(ErrorCode::TooLarge));
    assert_eq!(error.0.reason.as_deref(), Some("validation_budget"));
}

#[test]
fn validation_invalid_catalog_is_not_a_false_clean_record() {
    let service = FakeLogService::new();
    let mut store = MemStore::new();
    store
        .commit(Tx {
            resources_put: vec![("mdbase.yaml".into(), "spec_version: invalid\n".into())],
            ..Tx::default()
        })
        .unwrap();
    let mut a = node(&service, 1, store);
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.validate(a.s, Validate::All).unwrap_err().code(),
        Some(ErrorCode::CollectionInvalid)
    );
}
#[test]
fn validation_document_and_collection_inventory_limits_refuse_whole_result() {
    let (_, mut a) = configured("warn", false);
    a.create(10, "tasks/base.md", "---\ntitle: Base\n---\nBody\n");
    settle(&mut [&mut a]);
    let base = a.r.store.record(&B16([10; 16])).unwrap().unwrap();
    // Synthetic store fixtures exercise bounds; no fabricated confirmation claim.
    let mut large = base.clone();
    large.doc = "X".repeat(1024 * 1024 + 1);
    a.r.store
        .commit(Tx {
            records_put: vec![large],
            ..Tx::default()
        })
        .unwrap();
    assert_eq!(
        a.r.validate(a.s, Validate::Targets(vec![target(10)]))
            .unwrap_err()
            .code(),
        Some(ErrorCode::TooLarge)
    );
    let mut records = vec![base.clone()];
    for n in 0..1001u32 {
        let mut row = base.clone();
        let mut bytes = [0u8; 16];
        bytes[..4].copy_from_slice(&n.to_be_bytes());
        row.id = B16(bytes);
        row.path = format!("tasks/{n}.md");
        records.push(row);
    }
    a.r.store
        .commit(Tx {
            records_put: records,
            ..Tx::default()
        })
        .unwrap();
    assert_eq!(
        a.r.validate(a.s, Validate::All).unwrap_err().code(),
        Some(ErrorCode::TooLarge)
    );
    // An explicit non-unique record does not implicitly sweep a large collection.
    assert!(
        a.r.validate(a.s, Validate::Targets(vec![target(10)]))
            .unwrap()[0]
            .issues
            .is_empty()
    );
}

fn create_at(
    a: &mut Node,
    id: u8,
    doc: &str,
    validation: Option<mdbn_wire::intent::Level>,
) -> mdbn_wire::client::Receipt {
    let mut r =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::Create(mdbn_wire::intent::Create {
                    id: B16([id; 16]),
                    path: Some(format!("tasks/{id}.md")),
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
                validation,
                source: None,
                room: None,
            },
        )
        .unwrap();
    r.remove(0)
}
const UNTITLED: &str = "---\ndone: true\n---\nNo title\n";

// Spec 04: `settings.validation` decides whether a single-record issue rejects an
// engine write; only `error` does.
#[test]
fn submit_follows_the_collection_validation_level() {
    for (level, rejected) in [("off", false), ("warn", false), ("error", true)] {
        let (_, mut a) = configured(level, false);
        let receipt = create_at(&mut a, 20, UNTITLED, None);
        if rejected {
            assert_eq!(receipt.state, ReceiptState::Rejected, "{level}");
            assert_eq!(receipt.problem.as_ref().unwrap().code, "invalid_record");
            assert!(a.doc(20).is_none());
        } else {
            assert_eq!(
                receipt.state,
                ReceiptState::Pending,
                "{level}: {:?}",
                receipt.problem
            );
            settle(&mut [&mut a]);
            assert_eq!(a.doc(20).as_deref(), Some(UNTITLED), "{level}");
        }
    }
}

// A sync tool carries files, which are never rejected for validity (spec 04), so
// it asks for a lower level than the collection's; an editor may ask for a higher one.
#[test]
fn submit_validation_param_overrides_the_collection_level() {
    use mdbn_wire::intent::Level;
    let (_, mut a) = configured("error", false);
    let receipt = create_at(&mut a, 21, UNTITLED, Some(Level::Warn));
    assert_eq!(
        receipt.state,
        ReceiptState::Pending,
        "{:?}",
        receipt.problem
    );
    settle(&mut [&mut a]);
    assert_eq!(a.doc(21).as_deref(), Some(UNTITLED));
    let receipt = create_at(&mut a, 22, UNTITLED, Some(Level::Off));
    assert_eq!(
        receipt.state,
        ReceiptState::Pending,
        "{:?}",
        receipt.problem
    );

    let (_, mut b) = configured("warn", false);
    let receipt = create_at(&mut b, 23, UNTITLED, Some(Level::Error));
    assert_eq!(receipt.state, ReceiptState::Rejected);
    assert_eq!(receipt.problem.as_ref().unwrap().code, "invalid_record");
}

/// A task type with a collection-scoped `slug` rule, beside a note type
/// without one.
fn collection_unique() -> (FakeLogService, Node) {
    let service = FakeLogService::new();
    let mut a = node(&service, 1, unique_store());
    a.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a]);
    assert!(a.r.catalog.is_valid(), "{:?}", a.r.catalog.issues());
    (service, a)
}

/// A store holding `collection_unique`'s Task (unique slug) and Note types.
fn unique_store() -> MemStore {
    let mut store = MemStore::new();
    let task = "---\nkind: mdbase.type\nname: Task\nmatch:\n  path_glob: 'tasks/**/*.md'\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\ncollection:\n  unique:\n    - field: slug\n      enforce: report\n      scope: collection\n---\n";
    let note = "---\nkind: mdbase.type\nname: Note\nmatch:\n  path_glob: 'notes/**/*.md'\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n";
    store
        .commit(Tx {
            resources_put: vec![
                ("mdbase.yaml".into(), "spec_version: '0.3.0'\n".into()),
                ("_types/task.md".into(), task.into()),
                ("_types/note.md".into(), note.into()),
            ],
            ..Tx::default()
        })
        .unwrap();
    store
}

#[test]
fn validation_unique_candidates_follow_pending_path_policy_changes() {
    use mdbn_core::ids::Uuid;
    use mdbn_core::plan::Effect;
    use mdbn_core::state::{MemState, Overlay, StateView};
    use mdbn_core::value::Value;

    let mut base = MemState::new();
    base.insert_resource("mdbase.yaml", "spec_version: '0.3.0'\n");
    let definition = "---\nkind: mdbase.type\nname: Task\nmatch: {path_glob: 'tasks/*.md'}\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object, properties: {title: {type: string}}}\ncollection:\n  path: {pattern: 'tasks/{title}.md', fields: [title]}\n  unique: [{field: title, enforce: report}]\n---\n";
    base.insert_resource("_types/task.md", definition);
    let id = Uuid([10; 16]);
    base.insert_record(id, "tasks/A Same.md", "body");
    let changed = Effect::PutResource {
        path: "_types/task.md".into(),
        doc: definition.replace("tasks/{title}.md", "tasks/{prefix} {title}.md"),
    };
    let mut overlay = Overlay::new(&base);
    overlay.apply_effect(&changed);
    let mut layer = crate::layer::Layer::default();
    layer.apply_effect(&base, &changed);
    let local = crate::layer::LayerView {
        base: &base,
        layer: &layer,
    };
    assert!(
        base.with_value("title", &Value::string("A Same"))
            .contains(&id)
    );
    assert!(
        !base
            .with_value("title", &Value::string("Same"))
            .contains(&id)
    );
    for view in [&overlay as &dyn StateView, &local] {
        assert!(view.catalog().is_valid(), "{:?}", view.catalog().issues());
        assert!(
            view.with_value("title", &Value::string("Same"))
                .contains(&id)
        );
    }
}

fn duplicates(a: &mut Node, n: u8) -> Vec<String> {
    let rows =
        a.r.validate(a.s, Validate::Targets(vec![target(n)]))
            .unwrap();
    rows[0]
        .issues
        .iter()
        .filter(|i| i.code == "duplicate_value")
        .map(|i| format!("{:?}", i.details))
        .collect()
}

#[test]
fn validation_collection_scope_finds_duplicates_held_by_other_types() {
    let (_, mut a) = collection_unique();
    a.create(10, "tasks/a.md", "---\nslug: x\n---\n");
    a.create(11, "notes/n.md", "---\nslug: x\n---\n");
    a.create(12, "tasks/b.md", "---\nslug: y\n---\n");
    // Pending, then confirmed: the local view and the store index agree.
    for _ in 0..2 {
        let found = duplicates(&mut a, 10);
        assert_eq!(found.len(), 1);
        assert!(found[0].contains("notes/n.md"), "{found:?}");
        assert!(duplicates(&mut a, 12).is_empty());
        settle(&mut [&mut a]);
    }
}

#[test]
fn validation_unique_values_compare_maps_in_any_key_order() {
    let (_, mut a) = collection_unique();
    a.create(10, "tasks/a.md", "---\nslug: {a: 1, b: 2}\n---\n");
    a.create(11, "tasks/b.md", "---\nslug: {b: 2.0, a: 1}\n---\n");
    settle(&mut [&mut a]);
    assert_eq!(duplicates(&mut a, 10).len(), 1);
}

#[test]
fn validation_pages_cover_every_record_once_past_one_request() {
    let (_, mut a) = collection_unique();
    // Many links make each record costly, so the collection takes several pages.
    let links: String = (0..40).map(|k| format!("[[missing-{k}]] ")).collect();
    for n in 1..=200u8 {
        let slug = if n == 7 || n == 150 {
            "same".into()
        } else {
            format!("s{n}")
        };
        a.create(
            n,
            &format!("tasks/t{n}.md"),
            &format!("---\nslug: {slug}\n---\n{links}\n"),
        );
        if n == 120 {
            settle(&mut [&mut a]);
        }
    }
    // 121..=200 are pending in the local view; 3 is deleted there.
    let receipt =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::Delete(mdbn_wire::intent::Delete {
                    id: B16([3; 16]),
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
            },
        )
        .unwrap();
    assert_eq!(
        receipt[0].state,
        ReceiptState::Pending,
        "{:?}",
        receipt[0].problem
    );
    assert_eq!(
        a.r.validate(a.s, Validate::All).unwrap_err().code(),
        Some(ErrorCode::TooLarge)
    );
    let mut seen = Vec::new();
    let mut pages = 0;
    let mut after = None;
    loop {
        let rows = a.r.validate(a.s, Validate::Page { after }).unwrap();
        let Some(last) = rows.last() else { break };
        after = Some(last.id);
        pages += 1;
        for row in &rows {
            let dup = row.issues.iter().any(|i| i.code == "duplicate_value");
            let n = row.id.0[0];
            assert_eq!(dup, n == 7 || n == 150, "{}", row.path);
        }
        seen.extend(rows.into_iter().map(|r| r.id.0[0]));
    }
    assert!(pages > 2, "{pages} pages");
    let want: Vec<u8> = (1..=200).filter(|n| *n != 3).collect();
    assert_eq!(seen, want);
}

#[test]
fn validation_index_is_rederived_on_open_when_stale() {
    let (service, mut a) = collection_unique();
    a.create(10, "tasks/a.md", "---\nslug: x\n---\n");
    settle(&mut [&mut a]);
    let key = crate::plan::value_key(&mdbn_core::value::Value::Text("x".into()));
    assert_eq!(a.r.store.unique_holders("slug", &key).unwrap().len(), 1);
    // A store from before this derivation: no stamp, no entries.
    let mut rows =
        a.r.store
            .records(crate::store::Page {
                after: None,
                limit: 10,
            })
            .unwrap();
    for r in &mut rows {
        r.meta.unique.clear();
    }
    a.r.store
        .commit(Tx {
            records_put: rows,
            meta: vec![(crate::store::meta_keys::RECORD_META.into(), None)],
            ..Tx::default()
        })
        .unwrap();
    assert!(a.r.store.unique_holders("slug", &key).unwrap().is_empty());
    let data = a.r.store.data();
    drop(a);
    let b = node(&service, 1, MemStore::shared(data));
    assert_eq!(b.r.store.unique_holders("slug", &key).unwrap().len(), 1);
    assert!(
        b.r.store
            .meta(crate::store::meta_keys::RECORD_META)
            .unwrap()
            .is_some()
    );
}

/// Put a type definition; the submit is accepted.
fn put_type(a: &mut Node, path: &str, doc: &str) {
    let receipts =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::ResourcePut(ResourcePut {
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
    assert!(receipts[0].problem.is_none(), "{:?}", receipts[0].problem);
}

const IDEA: &str = "---\nkind: mdbase.type\nname: Idea\nmatch:\n  path_glob: 'ideas/*.md'\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n";

/// A writer and a catching-up device over `collection_unique`, with two
/// tasks, a note and an untyped idea.
fn catalog_pair() -> (FakeLogService, Node, Node) {
    let (service, mut a) = collection_unique();
    a.create(10, "tasks/a.md", "---\nslug: x\n---\n");
    a.create(11, "tasks/b.md", "---\nslug: y\n---\n");
    a.create(12, "notes/n.md", "---\ntitle: n\n---\n[[a]]\n");
    a.create(13, "ideas/i.md", "---\ntitle: i\n---\n");
    settle(&mut [&mut a]);
    let mut b = node(&service, 2, unique_store());
    b.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(b.r.store.record_count().unwrap(), 4);
    (service, a, b)
}

/// Every record's stored metadata is the one the device's catalog derives, and
/// the stamp names that catalog.
fn assert_metadata_current(b: &Node) {
    let rows =
        b.r.store
            .records(crate::store::Page {
                after: None,
                limit: 100,
            })
            .unwrap();
    for row in rows {
        assert_eq!(
            row.meta,
            crate::plan::record_meta(&b.r.catalog, &row.path, &row.doc),
            "{}",
            row.path
        );
    }
    assert_eq!(
        b.r.store
            .meta(crate::store::meta_keys::RECORD_META)
            .unwrap(),
        Some(crate::plan::record_meta_stamp(&b.r.catalog))
    );
}

/// A schema change leaves every input of record metadata alone: a device
/// applying it writes no record and keeps the stamp.
#[test]
fn a_schema_only_catalog_change_rewrites_no_record_on_a_device() {
    let (_service, mut a, mut b) = catalog_pair();
    let stamp =
        b.r.store
            .meta(crate::store::meta_keys::RECORD_META)
            .unwrap();
    let written = b.r.store.data().borrow().records_written;
    let reindexed = b.r.stats.reindexed;
    let note = a.r.store.resource("_types/note.md").unwrap().unwrap();
    put_type(
        &mut a,
        "_types/note.md",
        &note.replace(
            "value: {type: object}",
            "value: {type: object, required: [title]}",
        ),
    );
    settle(&mut [&mut a, &mut b]);
    assert!(
        b.r.store
            .resource("_types/note.md")
            .unwrap()
            .unwrap()
            .contains("required"),
        "the change is applied"
    );
    assert_eq!(b.r.store.data().borrow().records_written, written);
    assert_eq!(b.r.stats.reindexed, reindexed, "no record is visited");
    assert_eq!(
        b.r.store
            .meta(crate::store::meta_keys::RECORD_META)
            .unwrap(),
        stamp
    );
    assert_metadata_current(&b);
}

/// A new type that matches one record: a device applying it writes that record
/// back and no other, and reads of the metadata see the new type at once.
#[test]
fn a_catalog_change_rewrites_only_the_records_whose_metadata_it_changes() {
    let (_service, mut a, mut b) = catalog_pair();
    let written = b.r.store.data().borrow().records_written;
    let reindexed = b.r.stats.reindexed;
    put_type(&mut a, "_types/idea.md", IDEA);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        b.r.stats.reindexed - reindexed,
        4,
        "every record is visited"
    );
    assert_eq!(
        b.r.store.data().borrow().records_written - written,
        1,
        "only the idea is written"
    );
    let idea = b.r.store.record(&B16([13; 16])).unwrap().unwrap();
    assert_eq!(idea.meta.types, ["Idea"]);
    let key = crate::plan::value_key(&mdbn_core::value::Value::Text("x".into()));
    assert_eq!(b.r.store.unique_holders("slug", &key).unwrap().len(), 1);
    assert_metadata_current(&b);
}

/// A device that stops right after committing a catalog entry (before writing
/// any record back) left no stamp for rows it had not reached; the next open
/// rederives them.
#[test]
fn a_device_stopped_after_a_catalog_entry_reindexes_on_open() {
    let (service, mut a, mut b) = catalog_pair();
    put_type(&mut a, "_types/idea.md", IDEA);
    settle(&mut [&mut a]);
    let seq = a.r.head().seq;
    b.r.store.fail_after_head_commit(seq);
    settle(&mut [&mut b]);
    assert_eq!(b.r.store.head().unwrap().seq, seq, "the entry committed");
    assert!(
        b.r.store
            .meta(crate::store::meta_keys::RECORD_META)
            .unwrap()
            .is_none(),
        "no stamp claims the rows"
    );
    let idea = b.r.store.record(&B16([13; 16])).unwrap().unwrap();
    assert!(idea.meta.types.is_empty(), "not reached");
    let data = b.r.store.data();
    drop(b);
    let mut b = node(&service, 2, MemStore::shared(data));
    b.r.planner = Box::new(crate::plan::CorePlanner);
    let idea = b.r.store.record(&B16([13; 16])).unwrap().unwrap();
    assert_eq!(idea.meta.types, ["Idea"]);
    assert_metadata_current(&b);
}

fn update_body(a: &mut Node, id: u8, body: &str) -> mdbn_wire::client::Receipt {
    let current = a.doc(id).expect("existing record");
    let mut r =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::Update(mdbn_wire::intent::Update {
                    id: B16([id; 16]),
                    patch: None,
                    unset: None,
                    add: None,
                    remove: None,
                    body: Some(Text::Inline(body.into())),
                    body_edits: None,
                    body_base: None,
                    body_base_text: None,
                    base: None,
                    if_revision: Some(mdbn_wire::hash::sha256(current.as_bytes())),
                    update_refs: None,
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
    r.remove(0)
}

#[test]
fn update_saves_existing_note_with_unknown_explicit_type() {
    let service = FakeLogService::new();
    let store = MemStore::new();
    // No mdbase.yaml and no `_types/` definitions (e.g., types sit under
    // `_mdbase/types/` or belong to another app): default settings apply
    // (`types_folder: _types`, `validation: error`, `explicit_type_keys: [type, types]`).
    let mut a = node(&service, 1, store);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a]);

    let initial = "---\ntype: task\ntitle: Buy milk\n---\nOriginal body.\n";
    let created = create_at(&mut a, 30, initial, Some(mdbn_wire::intent::Level::Off));
    assert_eq!(
        created.state,
        ReceiptState::Pending,
        "{:?}",
        created.problem
    );
    settle(&mut [&mut a]);

    let updated = update_body(&mut a, 30, "Original body.\nAppended line.\n");
    assert_eq!(
        updated.state,
        ReceiptState::Pending,
        "unknown frontmatter type must not reject saves: {:?}",
        updated.problem
    );
    settle(&mut [&mut a]);
    assert!(
        a.doc(30)
            .as_deref()
            .is_some_and(|doc| doc.contains("Appended line."))
    );

    // Explicit validation still reports `unknown_type` as a warning.
    let validated =
        a.r.validate(a.s, Validate::Targets(vec![target(30)]))
            .unwrap();
    assert!(validated[0].issues.iter().any(|i| {
        i.code == "unknown_type" && i.severity == mdbn_core::validate::Severity::Warning
    }));

    // Request-level selected type on create still rejects unknown types.
    let bad_create =
        a.r.submit(
            a.s,
            SubmitParams {
                ops: vec![Op::Create(mdbn_wire::intent::Create {
                    id: B16([31; 16]),
                    path: Some("tasks/selected.md".into()),
                    type_name: Some("task".into()),
                    frontmatter: None,
                    body: Some(Text::Inline("Body\n".into())),
                    document: None,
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
    assert_eq!(bad_create[0].state, ReceiptState::Rejected);
    let problem = bad_create[0].problem.as_ref().unwrap();
    assert_eq!(problem.code, "invalid_request");
    assert_eq!(problem.reason.as_deref(), Some("unknown_type"));
}

#[test]
fn update_defined_type_saves_when_valid_and_reports_issue_locations_when_invalid() {
    let service = FakeLogService::new();
    let mut store = MemStore::new();
    store
        .commit(Tx {
            resources_put: vec![(
                "_types/task.md".into(),
                "---\nkind: mdbase.type\nname: task\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    required: [title, status, dateCreated]\n    properties:\n      title: {type: string, minLength: 1}\n      status: {enum: [open, done]}\n      dateCreated: {type: string, format: date-time}\n      dateModified: {type: string, format: date-time}\nlifecycle:\n  on_update:\n    set:\n      dateModified: {now: true}\n---\n"
                    .into(),
            )],
            ..Tx::default()
        })
        .unwrap();
    let mut a = node(&service, 1, store);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a]);

    // 1. Valid defined-type note saves cleanly.
    let valid_doc = "---\ntype: task\ntitle: Valid task\nstatus: open\ndateCreated: \"2026-01-01T00:00:00Z\"\n---\nInitial.\n";
    let seeded = create_at(&mut a, 40, valid_doc, Some(mdbn_wire::intent::Level::Off));
    assert_eq!(seeded.state, ReceiptState::Pending, "{:?}", seeded.problem);
    settle(&mut [&mut a]);

    let saved = update_body(&mut a, 40, "Initial.\nUpdated.\n");
    assert_eq!(saved.state, ReceiptState::Pending, "{:?}", saved.problem);
    settle(&mut [&mut a]);
    let after = a.doc(40).unwrap();
    assert!(after.contains("Updated."), "{after}");
    assert!(after.contains("dateModified:"), "{after}");

    // 2. Mixed defined + unknown type saves when valid against the defined type.
    let mixed_doc = "---\ntypes: [task, ghost]\ntitle: Mixed\nstatus: open\ndateCreated: \"2026-01-01T00:00:00Z\"\n---\nStart.\n";
    let seeded = create_at(&mut a, 41, mixed_doc, Some(mdbn_wire::intent::Level::Off));
    assert_eq!(seeded.state, ReceiptState::Pending, "{:?}", seeded.problem);
    settle(&mut [&mut a]);

    let saved = update_body(&mut a, 41, "Start.\nMore.\n");
    assert_eq!(saved.state, ReceiptState::Pending, "{:?}", saved.problem);
    settle(&mut [&mut a]);
    assert!(a.doc(41).unwrap().contains("More."));

    // 3. Invalid defined-type note is rejected with field locations in problem.issues.
    let invalid_doc = "---\ntype: task\ntitle: Invalid task\nstatus: bogus\n---\nInitial.\n";
    let seeded = create_at(&mut a, 42, invalid_doc, Some(mdbn_wire::intent::Level::Off));
    assert_eq!(seeded.state, ReceiptState::Pending, "{:?}", seeded.problem);
    settle(&mut [&mut a]);

    let refused = update_body(&mut a, 42, "Initial.\nShould not save.\n");
    assert_eq!(refused.state, ReceiptState::Rejected);
    let problem = refused.problem.as_ref().expect("rejection problem");
    assert_eq!(problem.code, "invalid_record");
    let issues = problem.issues.as_ref().expect("validation issues");
    assert!(issues.iter().any(|i| i.code == "schema_required"));
    let enum_issue = issues
        .iter()
        .find(|i| i.code == "schema_enum")
        .expect("schema_enum issue");
    let details = match enum_issue.details.as_ref() {
        Some(mdbn_wire::common::Value::Map(entries)) => entries,
        other => panic!("expected map details with location, got {other:?}"),
    };
    assert!(
        details
            .iter()
            .any(|(k, v)| k == "location" && *v == mdbn_wire::common::Value::Text("/status".into())),
        "expected /status location in details: {details:?}"
    );
    assert!(
        details
            .iter()
            .any(|(k, v)| k == "type" && *v == mdbn_wire::common::Value::Text("task".into())),
        "expected task type in details: {details:?}"
    );
}

#[test]
fn validation_allows_types_up_to_resource_inventory_limit_and_refuses_above() {
    let (svc, mut a) = configured("warn", false);
    a.create(10, "tasks/base.md", "---\ntitle: Base\n---\nBody\n");
    settle(&mut [&mut a]);

    // 1,001 types (within RESOURCE_INGEST_MAX_INVENTORY = 1,024): single-note
    // validation must succeed instead of hitting the 1,000-record cap.
    let resources: Vec<(String, String)> = (0..1_000)
        .map(|i| {
            (
                format!("_types/extra{i:04}.md"),
                format!(
                    "---\nkind: mdbase.type\nname: extra{i:04}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
                ),
            )
        })
        .collect();
    a.r.store
        .commit(Tx {
            resources_put: resources,
            ..Tx::default()
        })
        .unwrap();
    let mut a = node(&svc, 1, a.r.into_store());
    settle(&mut [&mut a]);
    assert_eq!(a.r.catalog.types().len(), 1_001);
    let rows =
        a.r.validate(a.s, Validate::Targets(vec![target(10)]))
            .expect("1,001 types within the 1,024 resource inventory must validate");
    assert_eq!(rows.len(), 1);

    // Above RESOURCE_INGEST_MAX_INVENTORY (1,025 types): still refused with validation_budget.
    let extra: Vec<(String, String)> = (1_000..1_024)
        .map(|i| {
            (
                format!("_types/extra{i:04}.md"),
                format!(
                    "---\nkind: mdbase.type\nname: extra{i:04}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
                ),
            )
        })
        .collect();
    a.r.store
        .commit(Tx {
            resources_put: extra,
            ..Tx::default()
        })
        .unwrap();
    let mut a = node(&svc, 1, a.r.into_store());
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.catalog.types().len(),
        crate::store::RESOURCE_INGEST_MAX_INVENTORY + 1
    );
    let err =
        a.r.validate(a.s, Validate::Targets(vec![target(10)]))
            .unwrap_err();
    assert_eq!(err.code(), Some(ErrorCode::TooLarge));
    assert_eq!(err.0.reason.as_deref(), Some("validation_budget"));
}
