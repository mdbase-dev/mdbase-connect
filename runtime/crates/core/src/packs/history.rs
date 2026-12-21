//! Publisher history for the TaskNotes rc.20 → rc.23 setup transition (#2179).
//! Entries bind the pack, canonical target and both exact content revisions.
//! The custom source is the v5 model output captured in tasknotes-app#758.
//! Its successor adds the rc.7 local-date-time branch to both bound task dates
//! and advances the two versions, retaining the rest of that profile.
use super::*;

const TASK_SEED_TARGET: &str = "_types/task.md";

pub(crate) fn is_task_seed(pack_id: &str, resource: &PackResource) -> bool {
    pack_id == "tasknotes.task"
        && resource.target == TASK_SEED_TARGET
        && resource.kind == "type"
        && resource.mode == Mode::Seed
}

// Inspect declarations even when a schema error or a missing older contract
// prevents the existing type from appearing in the compiled catalog.
pub(crate) fn task_type_paths(state: &dyn StateView) -> impl Iterator<Item = String> + '_ {
    let folder = format!("{}/", state.catalog().settings().types_folder);
    state.resource_paths().into_iter().filter_map(move |path| {
        if !path.starts_with(&folder) || !path.ends_with(".md") {
            return None;
        }
        let source = state.resource(&path)?;
        let fm = split_frontmatter(&source)?;
        let bindings = fm.get("implements")?.as_list()?;
        (fm.get("kind").and_then(Value::as_str) == Some("mdbase.type")
            && bindings.iter().any(|binding| {
                binding.get("contract").and_then(Value::as_str) == Some("tasknotes.task")
            }))
        .then_some(path)
    })
}

/// Keep a seed redirected to the existing TaskNotes type. The stock document
/// would change the type's identity and membership rules, even in an empty collection.
pub(super) fn plan_redirected_task_seed(
    state: &dyn StateView,
    resource: &PackResource,
    live: &str,
    fits: &dyn Fn(&str, ImplementationScope) -> bool,
    plan: &mut PlannedResource,
) {
    let mut paths = task_type_paths(state);
    let sole_type = paths.next().as_deref() == Some(plan.target.as_str()) && paths.next().is_none();
    if sole_type && fits(live, ImplementationScope::Target) {
        plan.action = Action::Preserve;
        return;
    }
    let source = Document::parse(live, RecordFormat::Markdown);
    if sole_type
        && predecessor("tasknotes.task", resource).is_some()
        && matches!(
            source.frontmatter().get("x-tasknotes-generator"),
            Some(Value::Map(_))
        )
        && let Some(document) = upgrade_bound_task_type(&source)
        && fits(&document, ImplementationScope::Target)
    {
        plan.action = Action::Update;
        plan.document = Some(document);
        plan.origin = Some(resource.digest);
        return;
    }
    plan.action = Action::Conflict;
    plan.requires_manual_resolution = true;
    plan.reason = Some(format!(
        "{}: existing TaskNotes types cannot be resolved safely by setup",
        plan.target
    ));
}

pub(crate) struct Predecessor {
    target: &'static str,
    mode: Mode,
    previous: &'static str,
    desired: &'static str,
}

const HISTORY: &[Predecessor] = &[
    Predecessor {
        target: TASK_SEED_TARGET,
        mode: Mode::Seed,
        previous: "b38922c8cad6f4a5784c3b445e87916b28c3b153d386a0aaf1c4377378a6ad40",
        desired: "2c2ce46f74e1058556095753dcc7784ba5dd4c997cb6a0791643fbb51e76f3d0",
    },
    Predecessor {
        target: "_schemas/tasknotes/tasknotes-task.schema.json",
        mode: Mode::Managed,
        previous: "ac78a55f46669d6e8bd08d608b7c25338fec8ba7606dbf54ebd6b8d4e66b7035",
        desired: "c496ec537805d0a265923e8f748e2a4c7ec88fc531fa1d771943ba84b4a5598b",
    },
    Predecessor {
        target: "_schemas/tasknotes/tasknotes-task-binding.schema.json",
        mode: Mode::Managed,
        previous: "4f8f3288f593ce06a04525697308173147ff957e7066f83d9a922468d06be659",
        desired: "e4eb60d768b4de3511b897002706c91a7d852d0b031a801772eef5a819e1bb24",
    },
];

pub(crate) fn predecessor(pack: &str, resource: &PackResource) -> Option<&'static Predecessor> {
    if pack != "tasknotes.task" {
        return None;
    }
    if !matches!(
        (resource.kind.as_str(), resource.mode),
        ("type", Mode::Seed) | ("schema", Mode::Managed)
    ) {
        return None;
    }
    HISTORY.iter().find(|h| {
        h.target == resource.target
            && h.desired == resource.digest.to_hex()
            && h.mode == resource.mode
    })
}

impl Predecessor {
    pub(crate) fn matches(&self, digest: Hash) -> bool {
        self.previous == digest.to_hex()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PredecessorBinding {
    Rc6,
    Legacy,
}

fn predecessor_binding(binding: &Value) -> Option<PredecessorBinding> {
    if binding.get("contract").and_then(Value::as_str) != Some("tasknotes.task") {
        return None;
    }
    let req =
        crate::contracts::Requirement::parse(binding.get("version").and_then(Value::as_str)?)?;
    let v = |s| Version::parse(s).expect("static version");
    if req.matches(&v("0.3.0-rc.7")) {
        return None;
    }
    if req.matches(&v("0.3.0-rc.6")) {
        return Some(PredecessorBinding::Rc6);
    }
    if ["0.3.0-rc.5", "0.3.0-rc.4", "0.3.0-rc.3"]
        .into_iter()
        .any(|ver| req.matches(&v(ver)))
    {
        return Some(PredecessorBinding::Legacy);
    }
    None
}

/// Remove app-behaviour settings that moved from the rc.3–rc.5 binding into
/// the TaskNotes settings record in rc.6 (rejected by rc.6/rc.7 binding_schema).
fn strip_legacy_binding_settings(binding: &mut Map) {
    let Some(Value::Map(policy)) = binding.get_mut("binding") else {
        return;
    };
    for key in ["nlp", "templating", "time_tracking"] {
        policy.remove(key);
    }
    if let Some(Value::Map(archive)) = policy.get_mut("archive") {
        archive.remove("move_on_archive");
        archive.remove("folder");
    }
    if let Some(Value::Map(recurrence)) = policy.get_mut("recurrence") {
        recurrence.remove("reset_body_checkboxes");
    }
    if let Some(Value::Map(links)) = policy.get_mut("links") {
        links.remove("write_format");
    }
    if let Some(Value::Map(status)) = policy.get_mut("status")
        && let Some(Value::List(defs)) = status.get_mut("definitions")
    {
        for def in defs {
            if let Value::Map(def) = def {
                for key in [
                    "next_status",
                    "exclude_from_cycle",
                    "auto_archive",
                    "auto_archive_delay_minutes",
                ] {
                    def.remove(key);
                }
            }
        }
    }
}

/// Apply the v5 plugin's rc.7 delta at the field names from its own binding.
/// Widening the existing date constraints retains nullable and custom forms.
/// Legacy rc.3–rc.5 bindings drop the app-behaviour keys moved to the settings
/// record in rc.6; legacy timestamps and nested time-entry/reminder rules stay intact.
fn upgrade_bound_task_type(source: &Document) -> Option<String> {
    let original = source.frontmatter();
    // The v5 legacy profile keeps the original coercing timestamp pattern.
    // The stock/non-legacy profile widens created/modified timestamps too.
    let legacy = original
        .get("x-tasknotes-generator")
        .and_then(|g| g.get("legacy_compatibility"))
        .and_then(Value::as_bool)
        == Some(true)
        || matches!(original.get("x-legacy-v0.2"), Some(Value::Map(_)));
    let mut updated = original.clone();
    let Value::List(bindings) = updated.get_mut("implements")? else {
        return None;
    };
    let (kind, binding) = bindings.iter_mut().find_map(|b| {
        let kind = predecessor_binding(b)?;
        let Value::Map(map) = b else { return None };
        Some((kind, map))
    })?;
    let fields = binding.get("fields")?;
    let roles: &[&str] = if legacy {
        &["due", "scheduled"]
    } else {
        &["due", "scheduled", "dateCreated", "dateModified"]
    };
    let aliases: BTreeSet<_> = roles
        .iter()
        .filter_map(|role| fields.get(role)?.as_str().map(str::to_owned))
        .collect();
    binding.insert("version", Value::string("0.3.0-rc.7"));
    if kind == PredecessorBinding::Legacy {
        strip_legacy_binding_settings(binding);
    }
    let mut schema = updated.get_mut("schema")?;
    for key in ["value", "properties"] {
        let Value::Map(map) = schema else { return None };
        schema = map.get_mut(key)?;
    }
    let Value::Map(properties) = schema else {
        return None;
    };
    for name in aliases {
        let Some(rule) = properties.get_mut(&name) else {
            // Nested field references (e.g. `dates.due`) live below a top-level
            // property; leave their schema alone and let `fits` validate the ref.
            if name.contains('.') || name.starts_with('/') {
                continue;
            }
            return None;
        };
        let local_datetime = Value::Map(
            [
                ("type".into(), Value::string("string")),
                ("format".into(), Value::string("local-date-time")),
            ]
            .into_iter()
            .collect(),
        );
        *rule = Value::Map(
            [(
                "anyOf".into(),
                Value::List(vec![rule.clone(), local_datetime]),
            )]
            .into_iter()
            .collect(),
        );
    }
    if original
        .get("version")
        .and_then(Value::as_number)
        .and_then(crate::value::Number::as_i64)
        .is_some_and(|v| (1..=5).contains(&v))
    {
        updated.insert("version", Value::Int(6));
    }
    crate::writer::write(source, &crate::writer::diff(original, &updated), None).ok()
}

/// Exact stock predecessors take their published seed baseline. The captured
/// plugin revision takes the binding-preserving migration. Other plugin bytes
/// (rc.3–rc.6) require a reviewed revision, even when the same migration applies.
pub(super) fn plan_seed_upgrade(
    history: &Predecessor,
    resource: &PackResource,
    live: &str,
    adopt: Option<&Hash>,
    fits: &dyn Fn(&str, ImplementationScope) -> bool,
    plan: &mut PlannedResource,
) -> bool {
    let digest = revision(live);
    if resource
        .baselines
        .iter()
        .any(|b| b.digest == digest || same_type_document(&b.document, live))
    {
        return false;
    }
    let source = Document::parse(live, RecordFormat::Markdown);
    let has_predecessor = source
        .frontmatter()
        .get("implements")
        .and_then(Value::as_list)
        .is_some_and(|rows| rows.iter().any(|row| predecessor_binding(row).is_some()));
    if !has_predecessor || fits(live, ImplementationScope::Target) {
        return false;
    }
    if let Some(doc) =
        upgrade_bound_task_type(&source).filter(|doc| fits(doc, ImplementationScope::Target))
    {
        plan.reviewed_merge = true;
        if adopt.map_or_else(|| history.matches(digest), |choice| *choice == digest) {
            plan.action = Action::Update;
            plan.document = Some(doc);
            plan.origin = Some(resource.digest);
            return true;
        }
    }
    if adopt == Some(&digest) {
        return false;
    }
    plan.action = Action::Conflict;
    plan.reason = Some(format!(
        "{}: review the existing type before upgrading",
        plan.target
    ));
    true
}

/// A byte-exact recovery copy below the configured types folder. The .bak
/// extension keeps it out of the type catalog. Never overwrite a prior copy.
pub(crate) fn backup(
    state: &dyn StateView,
    target: &str,
    digest: Hash,
    original: &str,
) -> Result<Option<Op>, Issue> {
    let name = target.rsplit('/').next().unwrap_or(target);
    let path = format!(
        "{}/setup-backups/{}/{name}.bak",
        state.catalog().settings().types_folder,
        digest.to_hex()
    );
    if state.at_path_key(&crate::paths::path_key(&path)).is_some() {
        return Err(invalid(format!("setup backup path is occupied: {path}")));
    }
    match state.resource(&path) {
        Some(existing) if &*existing == original => Ok(None),
        Some(_) => Err(invalid(format!("setup backup path is occupied: {path}"))),
        None => Ok(Some(Op::ResourcePut(ResourcePut {
            path,
            doc: original.to_owned(),
            base_revision: None,
            must_not_exist: true,
        }))),
    }
}
