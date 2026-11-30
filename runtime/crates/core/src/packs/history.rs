//! Publisher history for the TaskNotes rc.20 → rc.23 setup transition (#2179).
//! Entries bind the pack, canonical target and both exact content revisions.
//! The custom source is the v5 model output captured in tasknotes-app#758.
//! Its successor adds the rc.7 local-date-time branch to both bound task dates
//! and advances the two versions, retaining the rest of that profile.
use super::*;

pub(crate) struct Predecessor {
    target: &'static str,
    mode: Mode,
    previous: &'static str,
    desired: &'static str,
}

const HISTORY: &[Predecessor] = &[
    Predecessor {
        target: "_types/task.md",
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

fn rc6_binding(binding: &Value) -> bool {
    binding.get("contract").and_then(Value::as_str) == Some("tasknotes.task")
        && binding.get("version").and_then(Value::as_str) == Some("0.3.0-rc.6")
}

/// Apply the v5 plugin's rc.7 delta at the field names from its own binding.
/// Widening the existing date constraints retains nullable and custom forms.
/// The legacy timestamp and nested time-entry/reminder constraints stay intact.
fn upgrade_bound_task_type(source: &Document) -> Option<String> {
    let original = source.frontmatter();
    // The v5 legacy profile keeps the original coercing timestamp pattern.
    // The stock/non-legacy profile widens created/modified timestamps too.
    let legacy = original
        .get("x-tasknotes-generator")
        .and_then(|g| g.get("legacy_compatibility"))
        .and_then(Value::as_bool)
        == Some(true);
    let mut updated = original.clone();
    let Value::List(bindings) = updated.get_mut("implements")? else {
        return None;
    };
    let binding = bindings.iter_mut().find(|b| rc6_binding(b))?;
    let Value::Map(binding) = binding else {
        return None;
    };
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
    let mut schema = updated.get_mut("schema")?;
    for key in ["value", "properties"] {
        let Value::Map(map) = schema else { return None };
        schema = map.get_mut(key)?;
    }
    let Value::Map(properties) = schema else {
        return None;
    };
    for name in aliases {
        let rule = properties.get_mut(&name)?;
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
    if original.get("version") == Some(&Value::Int(5)) {
        updated.insert("version", Value::Int(6));
    }
    crate::writer::write(source, &crate::writer::diff(original, &updated), None).ok()
}

/// Exact stock predecessors take their published seed baseline. The captured
/// plugin revision takes the binding-preserving migration. Other plugin bytes
/// require a reviewed revision, even when the same migration is applicable.
pub(super) fn plan_seed_upgrade(
    history: &Predecessor,
    resource: &PackResource,
    live: &str,
    adopt: Option<&Hash>,
    fits: &dyn Fn(&str, ImplementationScope) -> bool,
    plan: &mut PlannedResource,
) -> bool {
    let digest = revision(live);
    if resource.baselines.iter().any(|b| b.digest == digest) {
        return false;
    }
    let source = Document::parse(live, RecordFormat::Markdown);
    let rc6 = source
        .frontmatter()
        .get("implements")
        .and_then(Value::as_list)
        .is_some_and(|rows| rows.iter().any(rc6_binding));
    if !rc6 || fits(live, ImplementationScope::Target) {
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
