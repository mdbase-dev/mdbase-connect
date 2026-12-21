// Integration cases for mdbn-core's setup_envelope test target.
use super::*;
use mdbn_core::doc::{Document, RecordFormat};
use mdbn_core::packs::{AssessOptions, load_pack};
use mdbn_core::setup::envelope::CollectionSetupTypePack;

const TASK: &str = "_types/task.md";
const SCHEMA: &str = "_schemas/tasknotes/tasknotes-task.schema.json";
const PLUGIN: &str = include_str!("task.md");
const OLD: &str = include_str!("rc20.json");
const CURRENT: &str = include_str!("rc23.json");

fn declaration(json: &str) -> CollectionSetup {
    let provision = mdbn_core::yaml::parse_value(json).unwrap().unwrap();
    let sources = provision.get("resources").unwrap().as_list().unwrap();
    let manifest = provision.get("manifest").unwrap().to_json();
    let pack = load_pack(&manifest, &|path| {
        let row = sources
            .iter()
            .find(|item| item.get("source").and_then(Value::as_str) == Some(path))?;
        row.get("document")?.as_str().map(str::to_owned)
    })
    .unwrap();
    let mut setup = setup();
    setup.application_id = "dev.tasknotes.app".into();
    setup.type_packs.push(CollectionSetupTypePack {
        pack,
        options: AssessOptions {
            installed_by: setup.application_id.clone(),
            ..Default::default()
        },
    });
    setup
}

fn install(f: &mut Fixture, mut setup: CollectionSetup) {
    setup.resolve_installer_targets(&f.state).unwrap();
    let assessment = assess_collection_setup(f, &setup, &clock()).unwrap();
    assert!(
        assessment.applicable,
        "{:?}",
        assessment.type_packs[0]
            .resources
            .iter()
            .filter_map(|r| r.reason.as_ref())
            .collect::<Vec<_>>()
    );
    let (_, ops) = apply_collection_setup(
        f,
        &setup,
        &clock(),
        assessment.collection_revision,
        assessment.assessment_digest,
    )
    .unwrap();
    apply_ops(f, ops, &clock());
    assert!(
        assess_collection_setup(f, &setup, &clock())
            .unwrap()
            .applicable
    );
}

fn plugin_fixture() -> Fixture {
    let old = declaration(OLD);
    let mut f = Fixture::new();
    f.state
        .insert_resource("mdbase.yaml", include_str!("mdbase.yaml"));
    for (index, resource) in old.type_packs[0].pack.resources.iter().enumerate() {
        let path = resource.target.as_str();
        if path == "_contracts/tasknotes.task/0.3.0-rc.6.md" {
            f.state.insert_resource(path, &resource.document);
        } else if path.starts_with("_schemas/tasknotes/") {
            f.file(index as u8, path, &resource.document);
        }
    }
    f.state.insert_resource(TASK, include_str!("task.md"));
    f
}

#[test]
fn setup_restores_a_deleted_task_type_only_while_its_contract_is_missing() {
    let mut f = Fixture::new();
    let setup = declaration(CURRENT);
    install(&mut f, setup.clone());
    let original = f.state.resource(TASK).unwrap();
    f.state
        .apply_effect(&Effect::RemoveResource { path: TASK.into() });

    let pack = &setup.type_packs[0];
    let standalone =
        mdbn_core::packs::assess_type_pack(&f.state, &pack.pack, &pack.options).unwrap();
    assert_eq!(
        standalone
            .resources
            .iter()
            .find(|row| row.target == TASK)
            .unwrap()
            .action,
        mdbn_core::packs::Action::Preserve
    );

    let mut omitted = setup.clone();
    omitted.type_packs[0]
        .options
        .preserve_seed_targets
        .insert(TASK.into());
    let omission = assess_collection_setup(&f, &omitted, &clock()).unwrap();
    assert_eq!(
        omission.type_packs[0]
            .resources
            .iter()
            .find(|row| row.target == TASK)
            .unwrap()
            .action,
        mdbn_core::packs::Action::Preserve
    );

    let review = assess_collection_setup(&f, &setup, &clock()).unwrap();
    let apply_review = |f: &Fixture| {
        apply_collection_setup(
            f,
            &setup,
            &clock(),
            review.collection_revision,
            review.assessment_digest,
        )
    };
    let (_, ops) = apply_review(&f).unwrap();
    let restores_type = |op: &Op| {
        matches!(op, Op::ResourcePut(r)
        if r.path == TASK && r.must_not_exist && r.base_revision.is_none() && r.doc == original.as_ref())
    };
    assert!(ops.iter().any(restores_type));
    // The hosted SDK plans over the resource inventory, sharing the same installer.
    use mdbn_core::setup::envelope::{apply_collection_resources, assess_collection_resources};
    let resource_review =
        assess_collection_resources(&f.state, &setup, &Default::default()).unwrap();
    let (_, resource_ops) = apply_collection_resources(
        &f.state,
        &setup,
        resource_review.assessment_digest,
        &Default::default(),
    )
    .unwrap();
    assert!(resource_ops.iter().any(restores_type));
    assert!(f.state.resource(TASK).is_none());

    // A person can restore their own copy between review and apply.
    f.state.insert_resource(TASK, &original);
    assert!(apply_review(&f).is_err());
    f.state
        .apply_effect(&Effect::RemoveResource { path: TASK.into() });

    // A different type now supplies the same contract. The pending restore is stale.
    f.state.insert_resource(
        "_types/work-item.md",
        &original.replace("name: task\n", "name: work-item\n"),
    );
    assert!(apply_review(&f).is_err());
    assert!(
        !assess_collection_setup(&f, &setup, &clock())
            .unwrap()
            .has_changes()
    );

    f.state.apply_effect(&Effect::RemoveResource {
        path: "_types/work-item.md".into(),
    });
    apply_ops(&mut f, ops, &clock());
    assert_eq!(f.state.resource(TASK).as_deref(), Some(original.as_ref()));
    assert!(
        !assess_collection_setup(&f, &setup, &clock())
            .unwrap()
            .has_changes()
    );
}

#[test]
fn stock_install_upgrades_both_schemas_and_type() {
    let mut f = Fixture::new();
    install(&mut f, declaration(OLD));
    install(&mut f, declaration(CURRENT));
    for resource in declaration(CURRENT).type_packs[0]
        .pack
        .resources
        .iter()
        .filter(|r| r.target == TASK || r.target.starts_with("_schemas/tasknotes/"))
    {
        assert_eq!(
            f.state.resource(&resource.target).as_deref(),
            Some(resource.document.as_str())
        );
    }
}

#[test]
fn first_setup_upgrades_plugin_type_and_preserves_legacy_tasks() {
    let mut f = plugin_fixture();
    let mut records = Vec::new();
    for n in 0..765u128 {
        let id = Uuid((1000 + n).to_be_bytes());
        let due = if n < 6 {
            "2025-10-06T22:32"
        } else {
            "2025-10-07"
        };
        let source = format!(
            "---\ntags: [task]\nstatus: legacy-{}\npriority: legacy-high\ndate_due: '{due}'\n---\n",
            n % 12
        );
        f.state
            .insert_record(id, &format!("Tasks/Rehearsal {n}.md"), &source);
        records.push(f.state.record(&id).unwrap());
    }
    install(&mut f, declaration(CURRENT));
    assert_plugin_contract(&f);
    assert_backup(&f, TASK, PLUGIN);
    for record in records {
        assert_eq!(f.state.record(&record.id).as_ref(), Some(&record));
    }
}

fn assert_plugin_contract(f: &Fixture) {
    let task = Document::parse(
        f.state.resource(TASK).unwrap().as_ref(),
        RecordFormat::Markdown,
    );
    let contracts = task
        .frontmatter()
        .get("implements")
        .unwrap()
        .as_list()
        .unwrap();
    let current = contracts
        .iter()
        .find(|c| {
            c.get("contract").and_then(Value::as_str) == Some("tasknotes.task")
                && c.get("version").and_then(Value::as_str) == Some("0.3.0-rc.7")
        })
        .expect("the plugin type must implement the contract required by TaskNotes");
    let fields = current.get("fields").unwrap();
    for (field, alias) in [("due", "date_due"), ("scheduled", "date_scheduled")] {
        assert_eq!(fields.get(field).and_then(Value::as_str), Some(alias));
    }
    let properties = task
        .frontmatter()
        .get("schema")
        .unwrap()
        .get("value")
        .unwrap()
        .get("properties")
        .unwrap();
    for alias in ["date_due", "date_scheduled"] {
        assert!(
            properties
                .get(alias)
                .unwrap()
                .to_json()
                .contains("local-date-time")
        );
    }
    assert!(
        !properties
            .get("timeEntries")
            .unwrap()
            .to_json()
            .contains("local-date-time")
    );
    let schema = task.frontmatter().get("schema").unwrap().to_json();
    for value in ["legacy-11", "legacy-high"] {
        assert!(schema.contains(value), "missing legacy value {value}");
    }
}

#[test]
fn plugin_type_previously_adopted_by_old_setup_upgrades() {
    let mut f = plugin_fixture();
    install(&mut f, declaration(OLD));
    install(&mut f, declaration(CURRENT));
    assert_plugin_contract(&f);
}

#[test]
fn recognises_the_two_exact_predecessor_schemas() {
    let mut f = plugin_fixture();
    let current = declaration(CURRENT);
    let seed = current.type_packs[0]
        .pack
        .resources
        .iter()
        .find(|r| r.target == TASK)
        .unwrap();
    f.state.insert_resource(TASK, &seed.document);
    let originals: Vec<_> = f
        .files
        .iter()
        .map(|file| (file.path.clone(), f.sources[&file.id].clone()))
        .collect();
    install(&mut f, declaration(CURRENT));
    for (path, original) in originals {
        assert_backup(&f, &path, &original);
    }
    for r in declaration(CURRENT).type_packs[0]
        .pack
        .resources
        .iter()
        .filter(|r| r.target.starts_with("_schemas/tasknotes/"))
    {
        assert_eq!(
            f.state.resource(&r.target).as_deref(),
            Some(r.document.as_str())
        );
    }
}

#[test]
fn unrelated_ordinary_schema_still_blocks_setup() {
    let mut f = Fixture::new();
    f.file(1, SCHEMA, "{\"description\":\"User-authored checks\"}");
    let mut setup = declaration(CURRENT);
    setup.resolve_installer_targets(&f.state).unwrap();
    let assessment = assess_collection_setup(&f, &setup, &clock()).unwrap();
    assert!(!assessment.applicable);
    assert!(!assessment.has_changes());
    let schema = assessment.type_packs[0]
        .resources
        .iter()
        .find(|r| r.target == SCHEMA)
        .unwrap();
    assert!(schema.replaceable());
    let original = f.sources[&id(1)].clone();
    assert_eq!(schema.live, Some(revision(&original)));
    assert_eq!(f.state.file(&id(1)).unwrap().path, SCHEMA);
    assert!(f.state.resource(SCHEMA).is_none());
    apply_choice(&mut f, &setup, SCHEMA, &original);
    assert_backup(&f, SCHEMA, &original);
    assert!(f.state.file(&id(1)).is_none());
    let expected = setup.type_packs[0]
        .pack
        .resources
        .iter()
        .find(|r| r.target == SCHEMA)
        .unwrap();
    assert_eq!(
        f.state.resource(SCHEMA).as_deref(),
        Some(expected.document.as_str())
    );
}

fn assert_backup(f: &Fixture, target: &str, original: &str) {
    let path = format!(
        "_types/setup-backups/{}/{}.bak",
        revision(original).to_hex(),
        target.rsplit('/').next().unwrap()
    );
    assert_eq!(f.state.resource(&path).as_deref(), Some(original));
}

fn apply_choice(f: &mut Fixture, setup: &CollectionSetup, path: &str, original: &str) {
    use mdbn_core::setup::envelope::{
        apply_reviewed_collection_setup, assess_reviewed_collection_setup,
    };
    let choices = BTreeMap::from([(path.to_owned(), revision(original))]);
    let stale = BTreeMap::from([(path.to_owned(), revision("stale"))]);
    assert_eq!(
        assess_reviewed_collection_setup(f, setup, &clock(), &stale, &[])
            .unwrap_err()
            .code,
        "concurrent_modification"
    );
    let reviewed = assess_reviewed_collection_setup(f, setup, &clock(), &choices, &[]).unwrap();
    assert!(reviewed.applicable);
    assert!(!reviewed.review_value().to_json().contains("setup-backups/"));
    let (_, ops) = apply_reviewed_collection_setup(
        f,
        setup,
        &clock(),
        &choices,
        &[],
        reviewed.collection_revision,
        reviewed.assessment_digest,
    )
    .unwrap();
    apply_ops(f, ops, &clock());
}

#[test]
fn edited_plugin_type_in_use_requires_a_reviewed_merge() {
    let mut f = plugin_fixture();
    let edited = PLUGIN
        .replace("legacy-11", "my-custom-status")
        .replace("date_due", "my_deadline");
    f.state.insert_resource(TASK, &edited);
    f.state
        .insert_record(id(99), "Tasks/Local.md", "---\ntags: [task]\n---\n");
    let record = f.state.record(&id(99));
    let mut setup = declaration(CURRENT);
    setup.resolve_installer_targets(&f.state).unwrap();
    let assessment = assess_collection_setup(&f, &setup, &clock()).unwrap();
    assert!(!assessment.applicable);
    assert!(!assessment.has_changes());
    let task = assessment.type_packs[0]
        .resources
        .iter()
        .find(|r| r.target == TASK)
        .unwrap();
    assert!(task.in_use && task.replaceable());
    assert_eq!(f.state.resource(TASK).as_deref(), Some(edited.as_str()));
    apply_choice(&mut f, &setup, TASK, &edited);
    assert_backup(&f, TASK, &edited);
    let upgraded = f.state.resource(TASK).unwrap();
    assert!(upgraded.contains("my-custom-status"));
    assert!(upgraded.contains("my_deadline"));
    assert!(upgraded.contains("0.3.0-rc.7"));
    assert_eq!(f.state.record(&id(99)), record);
}

#[test]
fn ordinary_schema_replacement_requires_authenticated_backup_bytes() {
    let mut f = plugin_fixture();
    let mut setup = declaration(CURRENT);
    setup.resolve_installer_targets(&f.state).unwrap();
    let expected: Vec<_> = f.files.iter().map(|file| file.id).collect();
    let required = collection_setup_source_requirements(&f, &setup, &clock()).unwrap();
    assert_eq!(
        expected,
        required
            .files
            .iter()
            .map(|file| file.id)
            .collect::<Vec<_>>()
    );
    let original = f.files[0].clone();
    f.sources.insert(original.id, "changed after review".into());
    assert_eq!(
        assess_collection_setup(&f, &setup, &clock())
            .unwrap_err()
            .code,
        "collection_setup_metadata_unavailable"
    );
    assert_eq!(f.state.file(&original.id), Some(original));
    assert!(f.state.resource(mdbn_core::types::LOCK_PATH).is_none());
}

#[test]
fn edited_stock_type_in_use_can_be_upgraded_by_choice() {
    let mut f = plugin_fixture();
    let old = declaration(OLD);
    let seed = old.type_packs[0]
        .pack
        .resources
        .iter()
        .find(|r| r.target == TASK)
        .unwrap();
    let edited = seed
        .document
        .replace("A task managed by TaskNotes.", "A local task definition.");
    f.state.insert_resource(TASK, &edited);
    f.state
        .insert_record(id(99), "Tasks/Mine.md", "---\ntags: [task]\n---\n");
    let mut setup = declaration(CURRENT);
    setup.resolve_installer_targets(&f.state).unwrap();
    let assessment = assess_collection_setup(&f, &setup, &clock()).unwrap();
    assert!(!assessment.applicable);
    let task = assessment.type_packs[0]
        .resources
        .iter()
        .find(|r| r.target == TASK)
        .unwrap();
    assert!(task.in_use && task.replaceable());
    apply_choice(&mut f, &setup, TASK, &edited);
    assert_backup(&f, TASK, &edited);
    let upgraded = f.state.resource(TASK).unwrap();
    assert!(upgraded.contains("0.3.0-rc.7") && upgraded.contains("A local task definition."));
}

#[test]
fn already_upgraded_rc7_plugin_type_with_prior_lock_receipt_is_preserved() {
    let mut f = Fixture::new();
    install(&mut f, declaration(OLD));
    // Simulate TaskNotes 5.1.0 upgrading the task type to 0.3.0-rc.7 in place
    // with legacy nullable dates and custom statuses while mdbase.lock.yaml
    // still holds the rc.20 origin_digest.
    let rc7_plugin = PLUGIN
        .replace("version: 5", "version: 6")
        .replace("version: 0.3.0-rc.6", "version: 0.3.0-rc.7")
        .replace(
            "              - type: string\n                format: date\n",
            "              - type: string\n                format: date\n              - type: string\n                format: local-date-time\n",
        );
    f.state.insert_resource(TASK, &rc7_plugin);
    f.state.insert_record(
        id(99),
        "Tasks/Existing.md",
        "---\ntags: [task]\nstatus: legacy-0\n---\n",
    );
    let record = f.state.record(&id(99));
    install(&mut f, declaration(CURRENT));
    assert_eq!(f.state.resource(TASK).as_deref(), Some(rc7_plugin.as_str()));
    assert_eq!(f.state.record(&id(99)), record);
}

#[test]
fn edited_rc5_and_rc3_types_in_use_can_be_upgraded_by_choice() {
    let current = declaration(CURRENT);
    let task_resource = current.type_packs[0]
        .pack
        .resources
        .iter()
        .find(|r| r.target == TASK)
        .unwrap();
    for version in ["0.3.0-rc.5", "0.3.0-rc.3"] {
        let baseline = task_resource
            .baselines
            .iter()
            .find(|b| b.document.contains(&format!("version: {version}")))
            .unwrap();
        // Add a custom status so list lengths differ from the stock baseline,
        // causing 3-way merge to fail while the type is in use.
        let edited = baseline
            .document
            .replace(
                "          - cancelled\n",
                "          - cancelled\n          - waiting\n",
            )
            .replace("A task managed by TaskNotes.", "Custom legacy tasks.");
        let mut f = Fixture::new();
        install(&mut f, declaration(OLD));
        f.state.insert_resource(TASK, &edited);
        f.state.insert_record(
            id(101),
            "Tasks/Legacy.md",
            "---\ntags: [task]\nstatus: waiting\n---\n",
        );
        let record = f.state.record(&id(101));
        let mut setup = declaration(CURRENT);
        setup.resolve_installer_targets(&f.state).unwrap();
        let assessment = assess_collection_setup(&f, &setup, &clock()).unwrap();
        assert!(!assessment.applicable, "{version} should require review");
        let task = assessment.type_packs[0]
            .resources
            .iter()
            .find(|r| r.target == TASK)
            .unwrap();
        assert!(
            task.in_use && task.replaceable(),
            "{version}: in_use={} replaceable={} reason={:?}",
            task.in_use,
            task.replaceable(),
            task.reason
        );
        apply_choice(&mut f, &setup, TASK, &edited);
        assert_backup(&f, TASK, &edited);
        let upgraded = f.state.resource(TASK).unwrap();
        assert!(upgraded.contains("0.3.0-rc.7"));
        assert!(upgraded.contains("Custom legacy tasks."));
        assert!(upgraded.contains("waiting"));
        assert!(!upgraded.contains("time_tracking:"));
        assert!(!upgraded.contains("templating:"));
        assert!(!upgraded.contains("move_on_archive:"));
        assert!(!upgraded.contains("exclude_from_cycle:"));
        assert_eq!(f.state.record(&id(101)), record);
    }
}

#[test]
fn rc6_semver_requirements_in_use_are_handled_cleanly() {
    // `=0.3.0-rc.6` pins rc.6 and requires a reviewed upgrade to rc.7.
    let mut f = plugin_fixture();
    let pinned = PLUGIN.replace("version: 0.3.0-rc.6", "version: =0.3.0-rc.6");
    f.state.insert_resource(TASK, &pinned);
    f.state
        .insert_record(id(99), "Tasks/Pinned.md", "---\ntags: [task]\n---\n");
    let mut setup = declaration(CURRENT);
    setup.resolve_installer_targets(&f.state).unwrap();
    let assessment = assess_collection_setup(&f, &setup, &clock()).unwrap();
    let task = assessment.type_packs[0]
        .resources
        .iter()
        .find(|r| r.target == TASK)
        .unwrap();
    assert!(task.in_use && task.replaceable());
    apply_choice(&mut f, &setup, TASK, &pinned);
    assert!(f.state.resource(TASK).unwrap().contains("0.3.0-rc.7"));

    // `^0.3.0-rc.6` already matches 0.3.0-rc.7 and is preserved without conflict.
    let mut f = plugin_fixture();
    let caret = PLUGIN.replace("version: 0.3.0-rc.6", "version: ^0.3.0-rc.6");
    f.state.insert_resource(TASK, &caret);
    f.state
        .insert_record(id(100), "Tasks/Caret.md", "---\ntags: [task]\n---\n");
    install(&mut f, declaration(CURRENT));
    assert_eq!(f.state.resource(TASK).as_deref(), Some(caret.as_str()));
}

const LEGACY_TASK: &str = "_types/tasknotes-task.md";

fn renamed_rc6() -> String {
    PLUGIN
        .replace("name: task\n", "name: tasknotes-task\n")
        .replace("target_type: task\n", "target_type: tasknotes-task\n")
        .replace("folder: tasks\n", "folder: TaskNotes/Tasks\n")
        .replacen(
            "    properties:\n",
            "    properties:\n      customer:\n        type: string\n        title: Customer\n",
            1,
        )
}

fn legacy_fixture(source: &str, version: &str) -> Fixture {
    let mut f = Fixture::new();
    let setup = declaration(CURRENT);
    let contract_path = format!("_contracts/tasknotes.task/{version}.md");
    let contract = setup.type_packs[0]
        .pack
        .resources
        .iter()
        .find(|resource| resource.target == contract_path)
        .unwrap();
    f.state.insert_resource(&contract_path, &contract.document);
    f.state.insert_resource(LEGACY_TASK, source);
    f
}

#[test]
fn first_setup_upgrades_renamed_rc3_and_rc6_task_types_in_place() {
    use mdbn_core::setup::envelope::{apply_collection_resources, assess_collection_resources};

    for (version, source) in [
        ("0.3.0-rc.3", include_str!("legacy-rc3.md")),
        ("0.3.0-rc.6", renamed_rc6().as_str()),
    ] {
        let mut f = legacy_fixture(source, version);
        let task_path = "TaskNotes/Tasks/Existing.md";
        f.state.insert_record(
            id(99),
            task_path,
            "---\ntags: [task]\ntitle: Existing\nstatus: open\ndateCreated: '2026-12-12T05:21:00Z'\ncustomer: Example\n---\n",
        );
        let task = f.state.record(&id(99)).unwrap();
        let mut setup = declaration(CURRENT);
        setup.resolve_installer_targets(&f.state).unwrap();
        assert_eq!(
            setup.type_packs[0]
                .options
                .target_overrides
                .get(TASK)
                .map(String::as_str),
            Some(LEGACY_TASK),
            "{version}: {:?}",
            f.state.catalog().issues(),
        );

        let native = assess_collection_setup(&f, &setup, &clock()).unwrap();
        let hosted = assess_collection_resources(&f.state, &setup, &Default::default()).unwrap();
        assert!(
            native.applicable && hosted.applicable,
            "{version}: {native:?}"
        );
        let (_, hosted_ops) = apply_collection_resources(
            &f.state,
            &setup,
            hosted.assessment_digest,
            &Default::default(),
        )
        .unwrap();
        assert!(
            !hosted_ops
                .iter()
                .any(|op| matches!(op, Op::ResourcePut(r) if r.path == TASK))
        );
        assert!(hosted_ops.iter().any(|op| matches!(op, Op::ResourcePut(r)
            if r.path == LEGACY_TASK && r.base_revision == Some(revision(source)))));

        install(&mut f, setup);
        assert!(f.state.resource(TASK).is_none(), "{version}");
        assert_backup(&f, LEGACY_TASK, source);
        assert_eq!(f.state.record(&id(99)).as_ref(), Some(&task));

        let catalog = f.state.catalog();
        let record = Document::parse_at(task_path, task.source.as_ref());
        assert_eq!(
            catalog.membership(task_path, record.frontmatter()).types,
            ["tasknotes-task"]
        );
        let implementations = catalog.implementations();
        let task_bindings = implementations
            .iter()
            .filter(|binding| binding.contract == "tasknotes.task")
            .collect::<Vec<_>>();
        assert_eq!(task_bindings.len(), 1, "{version}");
        assert_eq!(task_bindings[0].type_name, "tasknotes-task");
        assert_eq!(task_bindings[0].version.to_string(), "0.3.0-rc.7");

        let original = Document::parse(source, RecordFormat::Markdown);
        let upgraded = f.state.resource(LEGACY_TASK).unwrap();
        let upgraded = Document::parse(upgraded.as_ref(), RecordFormat::Markdown);
        for key in ["name", "match", "collection", "x-tasknotes-generator"] {
            assert_eq!(
                upgraded.frontmatter().get(key),
                original.frontmatter().get(key)
            );
        }
        let customer = |doc: &Document| {
            doc.frontmatter()
                .get("schema")
                .unwrap()
                .get("value")
                .unwrap()
                .get("properties")
                .unwrap()
                .get("customer")
                .unwrap()
                .clone()
        };
        assert_eq!(customer(&upgraded), customer(&original));

        let mut again = declaration(CURRENT);
        again.resolve_installer_targets(&f.state).unwrap();
        assert!(
            !assess_collection_setup(&f, &again, &clock())
                .unwrap()
                .has_changes()
        );
    }
}

#[test]
fn setup_blocks_when_renamed_task_types_cannot_be_upgraded_safely() {
    let source = renamed_rc6();
    let unmarked = source.replace("x-tasknotes-generator:", "x-user-owned:");
    let invalid_schema = source.replace("dialect: json-schema-2020-12", "dialect: unsupported");
    let second = source.replace("name: tasknotes-task\n", "name: second-task\n");
    for (legacy, other) in [
        (unmarked.as_str(), None),
        (invalid_schema.as_str(), None),
        (source.as_str(), Some(second.as_str())),
    ] {
        let mut f = legacy_fixture(legacy, "0.3.0-rc.6");
        if let Some(second) = other {
            f.state.insert_resource("_types/second-task.md", second);
        }
        let mut setup = declaration(CURRENT);
        setup.resolve_installer_targets(&f.state).unwrap();
        let review = assess_collection_setup(&f, &setup, &clock()).unwrap();
        assert!(!review.applicable);
        assert!(!review.has_changes());
        let blocked = review.type_packs[0]
            .resources
            .iter()
            .find(|r| r.kind == "type" && r.action == mdbn_core::packs::Action::Conflict)
            .unwrap();
        assert!(blocked.target == LEGACY_TASK || blocked.target == "_types/second-task.md");
        assert!(!blocked.replaceable());
        assert!(review.review_value().to_json().contains(&blocked.target));
        assert!(f.state.resource(TASK).is_none());
    }
}

#[test]
fn setup_adopts_a_renamed_task_type_already_on_the_current_contract() {
    let source = renamed_rc6().replace("version: 0.3.0-rc.6", "version: ^0.3.0-rc.6");
    let mut f = legacy_fixture(&source, "0.3.0-rc.6");
    install(&mut f, declaration(CURRENT));
    assert_eq!(
        f.state.resource(LEGACY_TASK).as_deref(),
        Some(source.as_str())
    );
    assert!(f.state.resource(TASK).is_none());
}

#[test]
fn custom_mdbase_folder_upgrade_places_new_rc7_contract_in_configured_folder() {
    let mut f = Fixture::new();
    f.state.insert_resource(
        "mdbase.yaml",
        "spec_version: '0.3.0'\nsettings:\n  types_folder: _mdbase/types\n  contracts_folder: _mdbase/contracts\n",
    );
    install(&mut f, declaration(OLD));
    let mdbase_task = "_mdbase/types/task.md";
    let edited = f
        .state
        .resource(mdbase_task)
        .unwrap()
        .replace("A task managed by TaskNotes.", "Custom _mdbase tasks.");
    f.state.insert_resource(mdbase_task, &edited);
    f.state
        .insert_record(id(99), "Tasks/Mdbase.md", "---\ntags: [task]\n---\n");
    let mut setup = declaration(CURRENT);
    setup.resolve_installer_targets(&f.state).unwrap();
    assert_eq!(
        setup.type_packs[0]
            .options
            .target_overrides
            .get("_contracts/tasknotes.task/0.3.0-rc.7.md")
            .map(String::as_str),
        Some("_mdbase/contracts/tasknotes.task/0.3.0-rc.7.md")
    );
    let assessment = assess_collection_setup(&f, &setup, &clock()).unwrap();
    let task = assessment.type_packs[0]
        .resources
        .iter()
        .find(|r| r.target == mdbase_task)
        .unwrap();
    assert!(task.in_use && task.replaceable());
    apply_choice(&mut f, &setup, mdbase_task, &edited);
    assert!(
        f.state
            .resource("_mdbase/contracts/tasknotes.task/0.3.0-rc.7.md")
            .is_some()
    );
    assert!(
        f.state
            .resource("_contracts/tasknotes.task/0.3.0-rc.7.md")
            .is_none()
    );
    assert!(
        f.state
            .resource(mdbase_task)
            .unwrap()
            .contains("0.3.0-rc.7")
    );
}
