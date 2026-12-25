//! Actual Describe producer over catalog resources persisted in the test store.

use super::engine::{Node, node, settle};
use crate::api::{ClientApi, ErrorCode};
use crate::fake::FakeLogService;
use crate::mem::MemStore;
use crate::{Store, Tx};
use mdbn_wire::common::{DataMap, Value};

fn contract(version: &str) -> String {
    format!(
        "---\nkind: mdbase.contract\ncontract_type: record\nid: acme.task\nversion: {version}\nrecord_schema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      done: {{type: boolean}}\nbinding_schema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      workspace: {{type: string}}\n---\n"
    )
}
fn type_source(name: &str, version: &str, binding: bool) -> String {
    let binding = if binding {
        "    binding: {workspace: personal}\n"
    } else {
        ""
    };
    format!(
        "---\nkind: mdbase.type\nname: {name}\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      completed: {{type: boolean}}\nimplements:\n  - contract: acme.task\n    version: '{version}'\n    fields: {{'/done': '/completed'}}\n{binding}---\n"
    )
}
fn configured(resources: Vec<(String, String)>) -> (FakeLogService, Node) {
    let svc = FakeLogService::new();
    let mut store = MemStore::new();
    store
        .commit(Tx {
            resources_put: resources,
            ..Tx::default()
        })
        .unwrap();
    let mut a = node(&svc, 1, store);
    settle(&mut [&mut a]);
    (svc, a)
}
fn resources() -> Vec<(String, String)> {
    vec![
        ("mdbase.yaml".into(), "spec_version: '0.3.0'\n".into()),
        (
            "_types/zebra.md".into(),
            type_source("Zebra", "1.0.0", false),
        ),
        (
            "_types/alpha.md".into(),
            type_source("alpha", "^1.0.0", true),
        ),
        ("_contracts/v2.md".into(), contract("2.0.0")),
        ("_contracts/v1.md".into(), contract("1.0.0")),
        ("_contracts/v12.md".into(), contract("1.2.0")),
    ]
}

#[test]
fn describe_projects_resolved_versions_fields_bindings_paths_and_exact_implementors() {
    let (svc, mut a) = configured(resources());
    assert!(a.r.catalog.is_valid(), "{:?}", a.r.catalog.issues());
    let d = a.r.describe(a.s).unwrap();
    assert_eq!(d.spec_version, "0.3.0");
    assert!(d.issues.is_empty());
    assert_eq!(
        d.types.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
        ["alpha", "Zebra"]
    );
    assert_eq!(d.types[0].path, "_types/alpha.md");
    let i = &d.types[0].implements[0];
    assert_eq!((&*i.contract, &*i.version), ("acme.task", "1.2.0"));
    assert_eq!(
        i.fields,
        DataMap(vec![("/done".into(), "/completed".into())])
    );
    assert_eq!(
        i.binding,
        Some(Value::Map(vec![(
            "workspace".into(),
            Value::Text("personal".into())
        )]))
    );
    assert_eq!(d.types[1].implements[0].version, "1.0.0");
    assert_eq!(d.types[1].implements[0].binding, None);
    assert_eq!(
        d.contracts
            .iter()
            .map(|c| c.version.as_str())
            .collect::<Vec<_>>(),
        ["1.0.0", "1.2.0", "2.0.0"]
    );
    assert_eq!(d.contracts[0].implemented_by, ["Zebra"]);
    assert_eq!(d.contracts[1].implemented_by, ["alpha"]);
    assert!(d.contracts[2].implemented_by.is_empty());
    for (summary, registered) in d.contracts.iter().zip(a.r.catalog.contracts()) {
        assert_eq!(summary.path, registered.source_path);
        assert_eq!(summary.digest, crate::convert::whash(&registered.digest));
        assert_eq!(summary.contract_type, "record");
    }
    // Reopen reconstructs summaries from persisted resources, not DTO/cache claims.
    let store = a.r.into_store();
    let mut reopened = node(&svc, 1, store);
    settle(&mut [&mut reopened]);
    assert_eq!(reopened.r.describe(reopened.s).unwrap(), d);
}

#[test]
fn describe_reports_catalog_issues_without_advertising_invalid_implementations() {
    let mut sources = resources();
    sources.push(("_types/bad.md".into(), type_source("bad", "^9.0.0", false)));
    let (_, mut a) = configured(sources);
    let d = a.r.describe(a.s).unwrap();
    assert!(
        d.issues
            .iter()
            .any(|i| i.code == "data_contract_version_mismatch")
    );
    assert!(
        d.types
            .iter()
            .find(|t| t.name == "bad")
            .unwrap()
            .implements
            .is_empty()
    );
    assert!(
        d.contracts
            .iter()
            .all(|c| !c.implemented_by.iter().any(|t| t == "bad"))
    );
}

fn contract_page(
    a: &mut Node,
    version: &str,
    cursor: Option<String>,
) -> crate::api::ApiResult<crate::api::ContractQueryResult> {
    a.r.query_contract(
        a.s,
        crate::api::ContractQuery {
            where_: None,
            contract: "acme.task".into(),
            version: version.into(),
            limit: 128,
            cursor,
            order_by: None,
        },
    )
}

#[test]
fn contract_query_uses_canonical_mapping_and_preserves_invalid_inspection_data() {
    let (_, mut a) = configured(resources());
    a.create(
        1,
        "rows/a.md",
        "---\ntype: Zebra\ncompleted: false\ndone: true\n---\n",
    );
    a.create(2, "rows/b.md", "---\ntype: Zebra\ncompleted: wrong\n---\n");
    a.create(3, "rows/c.md", "---\ntype: Zebra\ndone: true\n---\n");
    a.create(4, "rows/d.md", "---\ntype: alpha\ncompleted: true\n---\n");
    settle(&mut [&mut a]);
    let first = contract_page(&mut a, "1.0.0", None).unwrap();
    assert_eq!(first.page.records[0].path, "rows/a.md");
    assert_eq!(first.records[0].id, first.page.records[0].id);
    assert_eq!(
        first.records[0].implementations[0].fields,
        DataMap(vec![("done".into(), Value::Bool(false))])
    );
    assert!(first.records[0].implementations[0].issues.is_empty());
    assert_eq!(first.records.len(), 3);
    assert_eq!(
        first.records[1].implementations[0].fields,
        DataMap(vec![("done".into(), Value::Text("wrong".into()))])
    );
    assert_eq!(
        first.records[1].implementations[0].issues[0].code,
        "data_contract_record_invalid"
    );
    assert_eq!(first.page.records[2].path, "rows/c.md");
    // The similarly named raw field is not a mapping/default fallback.
    assert!(first.records[2].implementations[0].fields.0.is_empty());
    assert!(first.page.cursor.is_none());
}

fn pending_resources(a: &mut Node, resources: Vec<(&str, String)>) {
    a.r.planner = Box::new(crate::plan::CorePlanner);
    let receipts =
        a.r.submit(
            a.s,
            mdbn_wire::client::SubmitParams {
                ops: resources
                    .into_iter()
                    .map(|(path, doc)| {
                        mdbn_wire::intent::Op::ResourcePut(mdbn_wire::intent::ResourcePut {
                            path: path.into(),
                            doc: mdbn_wire::common::Text::Inline(doc),
                            base_revision: None,
                            must_not_exist: None,
                        })
                    })
                    .collect(),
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
    assert!(receipts.iter().all(|r| r.problem.is_none()), "{receipts:?}");
    assert!(a.r.layer.catalog().is_some());
}

#[test]
fn contract_query_pending_implementor_is_not_a_complete_empty_confirmed_inventory() {
    let (_, mut a) = configured(resources());
    let receipt = a.create(
        1,
        "rows/pending.md",
        "---\ntype: Zebra\ncompleted: true\n---\n",
    );
    assert!(receipt.problem.is_none(), "{receipt:?}");
    settle(&mut [&mut a]);
    assert!(
        contract_page(&mut a, "2.0.0", None)
            .unwrap()
            .records
            .is_empty()
    );
    pending_resources(
        &mut a,
        vec![("_types/zebra.md", type_source("Zebra", "2.0.0", false))],
    );
    let result = contract_page(&mut a, "2.0.0", None).unwrap();
    assert!(result.page.complete);
    assert_eq!(result.page.records.len(), 1);
    assert_eq!(result.page.records[0].path, "rows/pending.md");
    assert_eq!(
        result.records[0].implementations[0].fields,
        DataMap(vec![("done".into(), Value::Bool(true))])
    );
}

#[test]
fn contract_query_pending_registration_uses_local_admission_instead_of_not_found() {
    let (_, mut a) = configured(vec![
        ("mdbase.yaml".into(), "spec_version: '0.3.0'\n".into()),
        ("_types/zebra.md".into(), "---\nkind: mdbase.type\nname: Zebra\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      completed: {type: boolean}\n---\n".into()),
    ]);
    let receipt = a.create(1, "rows/new.md", "---\ntype: Zebra\ncompleted: true\n---\n");
    assert!(receipt.problem.is_none(), "{receipt:?}");
    settle(&mut [&mut a]);
    assert_eq!(
        contract_page(&mut a, "1.0.0", None).unwrap_err().code(),
        Some(ErrorCode::NotFound)
    );
    pending_resources(
        &mut a,
        vec![
            ("_contracts/new.md", contract("1.0.0")),
            ("_types/zebra.md", type_source("Zebra", "1.0.0", false)),
        ],
    );
    let result = contract_page(&mut a, "1.0.0", None).unwrap();
    assert!(result.page.complete);
    assert_eq!(result.page.records.len(), 1);
    assert_eq!(
        result.records[0].implementations[0].fields,
        DataMap(vec![("done".into(), Value::Bool(true))])
    );
}

#[test]
fn contract_query_pending_mapping_and_digest_match_the_same_record_read_catalog() {
    let (_, mut a) = configured(resources());
    a.create(
        1,
        "rows/mapped.md",
        "---\ntype: Zebra\ncompleted: false\nalternate: true\n---\n",
    );
    settle(&mut [&mut a]);
    let confirmed = contract_page(&mut a, "1.0.0", None).unwrap();
    assert_eq!(
        confirmed.records[0].implementations[0].fields,
        DataMap(vec![("done".into(), Value::Bool(false))])
    );
    pending_resources(
        &mut a,
        vec![
            (
                "_contracts/v1.md",
                contract("1.0.0").replace(
                    "done: {type: boolean}",
                    "done: {type: boolean, title: Pending}",
                ),
            ),
            (
                "_types/zebra.md",
                type_source("Zebra", "1.0.0", false)
                    .replace(
                        "completed: {type: boolean}",
                        "completed: {type: boolean}\n      alternate: {type: boolean}",
                    )
                    .replace("'/completed'", "'/alternate'"),
            ),
        ],
    );
    let catalog = a.r.layer.catalog().unwrap();
    assert!(catalog.is_valid(), "{:?}", catalog.issues());
    let expected = crate::convert::whash(
        &catalog
            .contract(
                "acme.task",
                &mdbn_core::contracts::Version::parse("1.0.0").unwrap(),
            )
            .unwrap()
            .digest,
    );
    let pending = contract_page(&mut a, "1.0.0", None).unwrap();
    assert_ne!(pending.contract_digest, confirmed.contract_digest);
    assert_eq!(pending.contract_digest, expected);
    assert_eq!(
        pending.records[0].implementations[0].fields,
        DataMap(vec![("done".into(), Value::Bool(true))])
    );
}

#[test]
fn contract_query_refuses_unindexed_full_windows_and_checks_session_and_selection() {
    let (_, mut a) = configured(resources());
    a.create(1, "rows/a.md", "---\ntype: Zebra\ncompleted: false\n---\n");
    a.create(2, "rows/b.md", "---\ntype: Zebra\ncompleted: true\n---\n");
    settle(&mut [&mut a]);
    assert_eq!(
        a.r.query_contract(
            a.s,
            crate::api::ContractQuery {
                where_: None,
                contract: "acme.task".into(),
                version: "1.0.0".into(),
                limit: 1,
                cursor: None,
                order_by: None,
            }
        )
        .unwrap_err()
        .problem()
        .reason
        .as_deref(),
        Some("contract_query_cursor_required")
    );
    assert_eq!(
        contract_page(
            &mut a,
            "1.2.0",
            Some("q1.00000000000000000000000000000000".into())
        )
        .unwrap_err()
        .code(),
        Some(ErrorCode::InvalidRequest)
    );
    assert_eq!(
        contract_page(&mut a, "9.0.0", None).unwrap_err().code(),
        Some(ErrorCode::NotFound)
    );
    assert_eq!(
        a.r.query_contract(
            a.s,
            crate::api::ContractQuery {
                where_: None,
                contract: "acme.task".into(),
                version: "1.0.0".into(),
                limit: 1001,
                cursor: None,
                order_by: None,
            }
        )
        .unwrap_err()
        .code(),
        Some(ErrorCode::InvalidRequest)
    );
    a.r.close(a.s);
    assert_eq!(
        contract_page(&mut a, "1.0.0", None).unwrap_err().code(),
        Some(ErrorCode::Unauthenticated)
    );
}

/// A type mapping `mappings` contract fields, each from its `source` field of
/// JSON Schema type `kind`.
fn wide(mappings: usize, source: &str, kind: &str) -> Vec<(String, String)> {
    let properties = (0..mappings)
        .map(|i| format!("      value{i}: {{type: {kind}}}\n"))
        .collect::<String>();
    let fields = (0..mappings)
        .map(|i| format!("'/value{i}': '/{source}'"))
        .collect::<Vec<_>>()
        .join(", ");
    vec![
        ("mdbase.yaml".into(), "spec_version: '0.3.0'\n".into()),
        (
            "_contracts/wide.md".into(),
            format!(
                "---\nkind: mdbase.contract\ncontract_type: record\nid: acme.task\nversion: 1.0.0\nrecord_schema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n{properties}---\n"
            ),
        ),
        (
            "_types/wide.md".into(),
            format!(
                "---\nkind: mdbase.type\nname: wide\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      completed: {{type: boolean}}\n      large: {{type: string}}\nimplements:\n  - contract: acme.task\n    version: 1.0.0\n    fields: {{{fields}}}\n---\n"
            ),
        ),
    ]
}

#[test]
fn contract_query_projection_budget_is_charged_before_wide_mapping_clones() {
    // 128 mappings of one 12 KB value would copy 1.5 MB: refused before the copy.
    let (_, mut a) = configured(wide(128, "large", "string"));
    assert!(a.r.catalog.is_valid(), "{:?}", a.r.catalog.issues());
    a.create(
        1,
        "rows/wide.md",
        &format!(
            "---\ntype: wide\ncompleted: true\nlarge: {}\n---\n",
            "x".repeat(12000)
        ),
    );
    settle(&mut [&mut a]);
    let error = contract_page(&mut a, "1.0.0", None).unwrap_err();
    assert_eq!(error.code(), Some(ErrorCode::TooLarge));
    assert_eq!(
        error.problem().reason.as_deref(),
        Some("contract_projection_budget")
    );
}

#[test]
fn contract_query_projection_budget_charges_mapped_values_not_the_whole_record() {
    // Each record carries 4 KB the contract never maps. Charging the whole
    // record once per mapping (14 x 4 KB x 60 records = 3 MB) refused every
    // page of an ordinary library; the projection itself is 14 booleans a record.
    let (_, mut a) = configured(wide(14, "completed", "boolean"));
    assert!(a.r.catalog.is_valid(), "{:?}", a.r.catalog.issues());
    for i in 0..60u8 {
        a.create(
            i + 1,
            &format!("rows/{i:03}.md"),
            &format!(
                "---\ntype: wide\ncompleted: true\nunmapped: {}\n---\n",
                "x".repeat(4000)
            ),
        );
    }
    settle(&mut [&mut a]);
    let result = contract_page(&mut a, "1.0.0", None).unwrap();
    assert_eq!(result.records.len(), 60);
    assert!(result.records.iter().all(|r| {
        r.implementations.len() == 1
            && r.implementations[0].fields.0.len() == 14
            && r.implementations[0]
                .fields
                .0
                .iter()
                .all(|(_, v)| *v == Value::Bool(true))
    }));
}

#[test]
fn contract_query_empty_implementation_set_is_complete_without_raw_record_inference() {
    let (_, mut a) = configured(resources());
    let result = contract_page(&mut a, "2.0.0", None).unwrap();
    assert!(result.page.complete && result.records.is_empty());
    assert_eq!(result.page.total_count, Some(0));
}

#[test]
fn describe_settings_follow_the_local_config() {
    let config =
        |timezone: &str| format!("spec_version: '0.3.0'\nsettings:\n  timezone: {timezone}\n");
    let (_, mut a) = configured(vec![("mdbase.yaml".into(), config("Australia/Melbourne"))]);
    let timezone = |a: &mut Node| {
        let Value::Map(settings) = a.r.describe(a.s).unwrap().settings else {
            panic!("expected a settings object");
        };
        settings
            .into_iter()
            .find(|(key, _)| key == "timezone")
            .unwrap()
            .1
    };
    assert_eq!(timezone(&mut a), Value::Text("Australia/Melbourne".into()));
    pending_resources(&mut a, vec![("mdbase.yaml", config("Asia/Tokyo"))]);
    assert_eq!(timezone(&mut a), Value::Text("Asia/Tokyo".into()));
    pending_resources(
        &mut a,
        vec![("mdbase.yaml", "spec_version: '0.3.0'\n".into())],
    );
    assert_eq!(timezone(&mut a), Value::Null);
}

#[test]
fn describe_empty_catalog_and_closed_session() {
    let (_, mut a) = configured(vec![(
        "mdbase.yaml".into(),
        "spec_version: '0.3.0'\n".into(),
    )]);
    let d = a.r.describe(a.s).unwrap();
    assert!(d.types.is_empty());
    assert!(d.contracts.is_empty());
    a.r.close(a.s);
    assert_eq!(
        a.r.describe(a.s).unwrap_err().code(),
        Some(ErrorCode::Unauthenticated)
    );
}

#[test]
fn describe_carries_revisions_digests_and_definitions_on_request_over_the_local_view() {
    let (_, mut a) = configured(resources());
    let d = a.r.describe(a.s).unwrap();
    let alpha = &d.types[0];
    let source = a.r.get_resource(a.s, alpha.path.clone()).unwrap();
    assert_eq!(alpha.revision, Some(source.revision));
    assert!(alpha.definition.is_none() && alpha.schema.is_none());
    let catalog = a.r.catalog.clone();
    let implementation = catalog
        .implementations()
        .iter()
        .find(|i| i.type_name == "alpha")
        .unwrap();
    assert_eq!(
        alpha.implements[0].digest,
        Some(crate::convert::whash(&implementation.digest))
    );
    assert!(d.contracts.iter().all(|c| c.schemas.is_none()));

    let full = a.r.describe_definitions(a.s).unwrap();
    let Some(Value::Map(definition)) = &full.types[0].definition else {
        panic!("definition missing: {:?}", full.types[0]);
    };
    assert!(definition.contains(&("name".into(), Value::Text("alpha".into()))));
    let Some(Value::Map(schema)) = &full.types[0].schema else {
        panic!("schema missing");
    };
    assert!(schema.contains(&("type".into(), Value::Text("object".into()))));
    let schemas = full.contracts[0].schemas.as_ref().unwrap();
    assert_eq!(
        schemas
            .0
            .iter()
            .map(|(m, _)| m.as_str())
            .collect::<Vec<_>>(),
        ["binding_schema", "record_schema"]
    );

    // A locally pending type is described with the revision get_resource returns.
    let pending = "---\nkind: mdbase.type\nname: beta\nversion: 3\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n".to_string();
    pending_resources(&mut a, vec![("_types/beta.md", pending.clone())]);
    let d = a.r.describe(a.s).unwrap();
    let beta = d.types.iter().find(|t| t.name == "beta").unwrap();
    assert_eq!(beta.version, Some(3));
    assert_eq!(
        beta.revision,
        Some(crate::convert::whash(&mdbn_core::ids::revision(&pending)))
    );
}

#[test]
fn new_type_file_derives_the_path_from_the_local_catalog() {
    let mut sources = resources();
    sources.push(("_types/gamma.md".into(), "no frontmatter\n".into()));
    let (_, mut a) = configured(sources);
    let source = |name: &str| {
        format!(
            "---\nkind: mdbase.type\nname: {name}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
        )
    };
    let created = a.r.new_type_file(a.s, source("beta")).unwrap();
    assert_eq!(
        (created.name.as_str(), created.path.as_str()),
        ("beta", "_types/beta.md")
    );
    let problem = |e: crate::api::ApiError| {
        let p = e.problem().clone();
        (p.code, p.reason.unwrap_or_default())
    };
    assert_eq!(
        problem(a.r.new_type_file(a.s, source("zebra")).unwrap_err()),
        ("conflict".into(), "type_conflict".into())
    );
    assert_eq!(
        problem(a.r.new_type_file(a.s, source("a/b")).unwrap_err()),
        ("invalid_record".into(), "invalid_type_definition".into())
    );
    // An occupied path holding no valid type is taken; so is a pending type's name.
    assert_eq!(
        problem(a.r.new_type_file(a.s, source("gamma")).unwrap_err()),
        ("conflict".into(), "path_taken".into())
    );
    pending_resources(&mut a, vec![("_types/beta.md", source("beta"))]);
    assert_eq!(
        problem(a.r.new_type_file(a.s, source("Beta")).unwrap_err()),
        ("conflict".into(), "type_conflict".into())
    );
}

#[test]
fn contract_records_read_and_map_writes_through_the_local_catalog() {
    use crate::api::Target;
    use crate::api::{ContractSelection, ContractWriteRequest};
    let (_, mut a) = configured(resources());
    a.r.planner = Box::new(crate::plan::CorePlanner);
    a.create(1, "rows/a.md", "---\ntype: Zebra\ncompleted: false\n---\n");
    a.create(2, "rows/b.md", "---\nother: 1\n---\n");
    let selection = || ContractSelection {
        contract: "acme.task".into(),
        version: "1.0.0".into(),
        type_name: None,
    };
    let view =
        a.r.get_contract(a.s, Target::Path("rows/a.md".into()), selection())
            .unwrap();
    assert_eq!(view.type_name, "Zebra");
    assert_eq!(
        view.fields,
        DataMap(vec![("done".into(), Value::Bool(false))])
    );

    let plan =
        a.r.map_contract_write(
            a.s,
            ContractWriteRequest {
                selection: selection(),
                target: Some(Target::Id(view.id)),
                fields: Value::Map(vec![("done".into(), Value::Bool(true))]),
                unset: vec![],
                promote: false,
            },
        )
        .unwrap();
    assert_eq!(
        plan.patch,
        DataMap(vec![("completed".into(), Value::Bool(true))])
    );
    assert_eq!(plan.record.as_ref().map(|r| r.2), Some(view.revision));
    let receipts =
        a.r.submit(
            a.s,
            mdbn_wire::client::SubmitParams {
                ops: vec![mdbn_wire::intent::Op::Update(mdbn_wire::intent::Update {
                    update_refs: None,
                    id: view.id,
                    patch: Some(plan.patch),
                    unset: None,
                    add: None,
                    remove: None,
                    body: None,
                    body_edits: None,
                    body_base: None,
                    body_base_text: None,
                    base: Some(plan.base),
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
    assert!(receipts.iter().all(|r| r.problem.is_none()), "{receipts:?}");
    let after =
        a.r.get_contract(a.s, Target::Path("rows/a.md".into()), selection())
            .unwrap();
    assert_eq!(
        after.fields,
        DataMap(vec![("done".into(), Value::Bool(true))])
    );

    let missing =
        a.r.get_contract(a.s, Target::Path("rows/b.md".into()), selection());
    let p = missing.unwrap_err().problem().clone();
    assert_eq!(
        (p.code.as_str(), p.reason.as_deref()),
        ("not_found", Some("data_contract_not_implemented"))
    );
}

#[test]
fn contract_query_filters_on_contract_fields() {
    let (_, mut a) = configured(resources());
    a.create(1, "rows/a.md", "---\ntype: Zebra\ncompleted: true\n---\n");
    a.create(
        2,
        "rows/b.md",
        "---\ntype: Zebra\ncompleted: false\ndone: true\n---\n",
    );
    a.create(3, "rows/c.md", "---\ntype: Zebra\ncompleted: true\n---\n");
    settle(&mut [&mut a]);
    let page = |a: &mut Node, where_: &str, limit, cursor: Option<String>| {
        a.r.query_contract(
            a.s,
            crate::api::ContractQuery {
                where_: Some(where_.into()),
                contract: "acme.task".into(),
                version: "1.0.0".into(),
                limit,
                cursor,
                order_by: None,
            },
        )
    };
    // `done` is the contract field (mapped from `completed`), not the raw key.
    let result = page(&mut a, "done == true", 128, None).unwrap();
    let paths: Vec<_> = result
        .page
        .records
        .iter()
        .map(|r| r.path.as_str())
        .collect();
    assert_eq!(paths, ["rows/a.md", "rows/c.md"]);
    assert_eq!(result.records.len(), 2);
    assert_eq!(result.page.total_count, None);
    assert_eq!(
        page(&mut a, "done ==", 128, None)
            .unwrap_err()
            .problem()
            .reason
            .as_deref(),
        Some("invalid_query")
    );
}

#[test]
fn contract_query_orders_by_mapped_field_and_rejects_heterogeneous_or_invalid_order() {
    let (_, mut a) = configured(resources());
    a.create(1, "rows/a.md", "---\ntype: Zebra\ncompleted: false\n---\n");
    a.create(2, "rows/b.md", "---\ntype: Zebra\ncompleted: true\n---\n");
    a.create(3, "rows/c.md", "---\ntype: Zebra\ncompleted: false\n---\n");
    settle(&mut [&mut a]);
    let order = |field: &str, dir: &str| {
        Value::List(vec![Value::Map(vec![
            ("field".into(), Value::Text(field.into())),
            ("direction".into(), Value::Text(dir.into())),
        ])])
    };
    let run = |a: &mut Node, order_by: Option<Value>, limit: u32| {
        a.r.query_contract(
            a.s,
            crate::api::ContractQuery {
                contract: "acme.task".into(),
                version: "1.0.0".into(),
                limit,
                cursor: None,
                where_: None,
                order_by,
            },
        )
    };
    // `done` maps to `completed`; DESC puts true (`b.md`) before false (`a.md`, `c.md`),
    // with ascending `file.path` tie-break. Larger page sizes (up to 1000) are admitted.
    let desc = run(&mut a, Some(order("done", "desc")), 500).unwrap();
    let paths: Vec<_> = desc.page.records.iter().map(|r| r.path.as_str()).collect();
    assert_eq!(paths, ["rows/b.md", "rows/a.md", "rows/c.md"]);
    let path_desc = run(&mut a, Some(order("file.path", "desc")), 1000).unwrap();
    let desc_paths: Vec<_> = path_desc
        .page
        .records
        .iter()
        .map(|r| r.path.as_str())
        .collect();
    assert_eq!(desc_paths, ["rows/c.md", "rows/b.md", "rows/a.md"]);
    // Invalid order terms fail with `invalid_query`.
    for bad in [
        Value::List(vec![]),
        Value::Text("done".into()),
        order("raw.completed", "asc"),
        order("done", "sideways"),
    ] {
        assert_eq!(
            run(&mut a, Some(bad), 128)
                .unwrap_err()
                .problem()
                .reason
                .as_deref(),
            Some("invalid_query")
        );
    }
    // A second implementing type mapping `done` to a different record field refuses explicitly.
    let mut mixed = resources();
    mixed.push((
        "_types/other.md".to_string(),
        "---\nkind: mdbase.type\nname: Other\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      finished: { type: boolean }\nimplements:\n  - contract: acme.task\n    version: '1.0.0'\n    fields: {'/done': '/finished'}\n---\n"
            .into(),
    ));
    let (_, mut b) = configured(mixed);
    b.create(1, "rows/x.md", "---\ntype: Zebra\ncompleted: true\n---\n");
    b.create(2, "rows/y.md", "---\ntype: Other\nfinished: false\n---\n");
    settle(&mut [&mut b]);
    assert_eq!(
        run(&mut b, Some(order("done", "desc")), 128)
            .unwrap_err()
            .problem()
            .reason
            .as_deref(),
        Some("contract_order_unsupported")
    );
}

#[test]
fn contract_query_orders_by_file_mtime_and_omits_feature_without_query_index() {
    let (_, mut a) = configured(resources());
    let (_, hello) =
        a.r.hello(
            crate::api::SessionAuth::Host,
            mdbn_wire::client::HelloParams {
                versions: vec![mdbn_wire::common::Version { major: 1, minor: 0 }],
                client_name: "mtime-test".into(),
                client_version: "1".into(),
                features: Some(vec![
                    "contract-query-order-v1".into(),
                    "contract-query-order-mtime-v1".into(),
                ]),
                timezone: None,
            },
        )
        .unwrap();
    // MemStore does not maintain the query index (`query_index_supported() == false`),
    // so `hello` must not advertise `contract-query-order-mtime-v1`.
    assert!(
        hello
            .features
            .contains(&"contract-query-order-v1".to_owned()),
        "{:?}",
        hello.features
    );
    assert!(
        !hello
            .features
            .contains(&"contract-query-order-mtime-v1".to_owned()),
        "non-indexed store must not advertise contract-query-order-mtime-v1: {:?}",
        hello.features
    );

    let t0 = a.clock.get();
    a.clock.set(t0 + 1_000);
    a.create(
        1,
        "rows/oldest.md",
        "---\ntype: Zebra\ncompleted: false\n---\n",
    );
    settle(&mut [&mut a]);
    a.clock.set(t0 + 2_000);
    // Two records created in one mutation share the exact same capture clock instant (mtime tie).
    a.r.submit(
        a.s,
        mdbn_wire::client::SubmitParams {
            ops: vec![
                mdbn_wire::intent::Op::Create(mdbn_wire::intent::Create {
                    id: mdbn_wire::common::B16([2; 16]),
                    path: Some("rows/tie-b.md".into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(mdbn_wire::common::Text::Inline(
                        "---\ntype: Zebra\ncompleted: false\n---\n".into(),
                    )),
                }),
                mdbn_wire::intent::Op::Create(mdbn_wire::intent::Create {
                    id: mdbn_wire::common::B16([3; 16]),
                    path: Some("rows/tie-a.md".into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(mdbn_wire::common::Text::Inline(
                        "---\ntype: Zebra\ncompleted: true\n---\n".into(),
                    )),
                }),
            ],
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
    .expect("submit tie pair");
    settle(&mut [&mut a]);
    let tie_a_mtime =
        a.r.store()
            .record(&mdbn_wire::common::B16([3; 16]))
            .unwrap()
            .unwrap()
            .mtime;
    let tie_b_mtime =
        a.r.store()
            .record(&mdbn_wire::common::B16([2; 16]))
            .unwrap()
            .unwrap()
            .mtime;
    assert_eq!(tie_a_mtime, tie_b_mtime);
    assert!(tie_a_mtime.is_some());
    a.clock.set(t0 + 3_000);
    a.create(
        4,
        "rows/newest.md",
        "---\ntype: Zebra\ncompleted: true\n---\n",
    );
    settle(&mut [&mut a]);

    let order = |direction: &str| {
        Value::List(vec![Value::Map(vec![
            ("field".into(), Value::Text("file.mtime".into())),
            ("direction".into(), Value::Text(direction.into())),
        ])])
    };
    let desc =
        a.r.query_contract(
            a.s,
            crate::api::ContractQuery {
                contract: "acme.task".into(),
                version: "1.0.0".into(),
                limit: 10,
                cursor: None,
                where_: None,
                order_by: Some(order("desc")),
            },
        )
        .unwrap();
    assert_eq!(
        desc.page
            .records
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        [
            "rows/newest.md",
            "rows/tie-a.md",
            "rows/tie-b.md",
            "rows/oldest.md",
        ]
    );
    let asc =
        a.r.query_contract(
            a.s,
            crate::api::ContractQuery {
                contract: "acme.task".into(),
                version: "1.0.0".into(),
                limit: 10,
                cursor: None,
                where_: None,
                order_by: Some(order("asc")),
            },
        )
        .unwrap();
    assert_eq!(
        asc.page
            .records
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        [
            "rows/oldest.md",
            "rows/tie-a.md",
            "rows/tie-b.md",
            "rows/newest.md",
        ]
    );
}

#[test]
fn in_file_mtime_predicate_preserves_confirmed_mtime_across_pending_edit() {
    let (_, mut a) = configured(resources());
    let t0 = a.clock.get();
    a.clock.set(t0 + 1_000);
    a.create(
        1,
        "rows/confirmed.md",
        "---\ntype: Zebra\ncompleted: false\n---\n",
    );
    settle(&mut [&mut a]);
    let confirmed_mtime =
        a.r.store()
            .record(&mdbn_wire::common::B16([1; 16]))
            .unwrap()
            .unwrap()
            .mtime;
    assert!(confirmed_mtime.is_some());

    let query_in_file = || {
        Value::Map(vec![(
            "where".into(),
            Value::Text("\"mtime\" in file".into()),
        )])
    };
    let include = mdbn_wire::client::Include {
        effective: None,
        body: None,
        document: None,
        diagnostics: None,
    };

    let before = a.r.query(a.s, query_in_file(), include.clone()).unwrap();
    assert_eq!(
        before
            .records
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["rows/confirmed.md"]
    );
    assert_eq!(before.records[0].mtime, confirmed_mtime);

    // Edit the confirmed record and create a new record, both pending (unsettled).
    a.clock.set(t0 + 2_000);
    a.r.submit(
        a.s,
        mdbn_wire::client::SubmitParams {
            ops: vec![
                mdbn_wire::intent::Op::Update(mdbn_wire::intent::Update {
                    id: mdbn_wire::common::B16([1; 16]),
                    patch: Some(mdbn_wire::common::DataMap(vec![(
                        "completed".into(),
                        Value::Bool(true),
                    )])),
                    unset: None,
                    add: None,
                    remove: None,
                    body: None,
                    body_edits: None,
                    body_base: None,
                    body_base_text: None,
                    base: None,
                    if_revision: None,
                    update_refs: None,
                }),
                mdbn_wire::intent::Op::Create(mdbn_wire::intent::Create {
                    id: mdbn_wire::common::B16([2; 16]),
                    path: Some("rows/pending-only.md".into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(mdbn_wire::common::Text::Inline(
                        "---\ntype: Zebra\ncompleted: false\n---\n".into(),
                    )),
                }),
            ],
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
    .expect("submit pending edit and create");

    let during_pending = a.r.query(a.s, query_in_file(), include).unwrap();
    assert_eq!(
        during_pending
            .records
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["rows/confirmed.md"],
        "pending edit on a confirmed record must still match `\"mtime\" in file`"
    );
    assert_eq!(during_pending.records[0].mtime, confirmed_mtime);
}

/// A confirmed catalog change re-derives every record's types, which the feed
/// cannot name: older cursors reset and watchers are told to re-read.
#[test]
fn a_confirmed_catalog_change_resets_the_change_feed() {
    use crate::api::Push;
    let (_, mut a) = configured(resources());
    let before = a.r.changes(a.s, None, None, true).unwrap().cursor;
    a.r.take_pushes();
    a.create(1, "rows/a.md", "---\ntype: Zebra\n---\n");
    settle(&mut [&mut a]);
    let record = a.r.changes(a.s, Some(before.clone()), None, false).unwrap();
    assert!(!record.reset, "a record change does not reset: {record:?}");
    assert!(
        !a.r.take_pushes()
            .iter()
            .any(|(_, p)| matches!(p, Push::Changes(c) if c.reset))
    );
    pending_resources(
        &mut a,
        vec![("_types/zebra.md", type_source("Zebra", "2.0.0", false))],
    );
    settle(&mut [&mut a]);
    assert!(a.r.layer.catalog().is_none(), "the definition is confirmed");
    let pushes = a.r.take_pushes();
    let reset = pushes
        .iter()
        .find_map(|(s, p)| match p {
            Push::Changes(c) if *s == a.s && c.reset => Some(c.clone()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("watcher told to re-read: {pushes:?}"));
    assert!(reset.changes.is_empty());
    let old = a.r.changes(a.s, Some(record.cursor), None, false).unwrap();
    assert!(old.reset, "a cursor from before the catalog change resets");
    let current = a.r.changes(a.s, Some(reset.cursor), None, false).unwrap();
    assert!(
        !current.reset,
        "the reset's own cursor continues: {current:?}"
    );
}
