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
