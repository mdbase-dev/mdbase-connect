//! End to end: a local-only replica over a real folder, SQLite index and
//! native platform. Create a record through the client API, see the file,
//! edit it outside, see the change, reopen with the same identity.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::path::PathBuf;

use mdbn_local_host::{
    Descriptor, HostKind, HostLock, Identity, LocalReplica, OsEntropy, ReplicaOptions,
    StoreOptions, SystemClock, open_store,
};
use mdbn_replica::api::{ClientApi, ContractQuery, Target};
use mdbn_wire::client::{Include, ReceiptState, SubmitParams};
use mdbn_wire::common::{B16, DataMap, Text, Value};
use mdbn_wire::intent::{Create, Op};

fn test_dir(tag: &str) -> PathBuf {
    let p =
        PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn include() -> Include {
    Include {
        effective: None,
        body: Some(true),
        document: Some(true),
        diagnostics: Some(true),
    }
}

fn open(root: &std::path::Path) -> (HostLock, LocalReplica) {
    let opts = StoreOptions::default();
    let lock = HostLock::try_acquire(
        root,
        &opts.private_dir,
        Some(Descriptor::new(HostKind::Library, 1)),
    )
    .unwrap();
    let state = opts.state_dir(root);
    std::fs::create_dir_all(&state).unwrap();
    let identity =
        Identity::load_or_create(&state.join("identity.json"), 1, &mut OsEntropy).unwrap();
    let store = open_store(root, &opts, Box::new(SystemClock)).unwrap();
    let rep = LocalReplica::open(store, &identity, ReplicaOptions::default()).unwrap();
    (lock, rep)
}

#[test]
fn create_publish_outside_edit_reopen() {
    let root = test_dir("local");
    std::fs::write(root.join("mdbase.yaml"), "spec_version: \"0.3.0\"\n").unwrap();
    let (lock, mut rep) = open(&root);
    rep.rescan().unwrap();

    let id = B16(mdbn_local_host::host::uuid_v7(
        1_700_000_000_000,
        &mut OsEntropy,
    ));
    let session = rep.session();
    let receipts = rep
        .replica()
        .submit(
            session,
            SubmitParams {
                ops: vec![Op::Create(Create {
                    id,
                    path: Some("notes/hello.md".into()),
                    type_name: None,
                    frontmatter: Some(DataMap(vec![("title".into(), Value::Text("Hello".into()))])),
                    body: Some(Text::Inline("Body text.\n".into())),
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
    assert_eq!(receipts.len(), 1);
    let mutation = receipts[0].mutation;
    rep.tick();
    let receipt = rep.replica().receipt(session, mutation).unwrap();
    assert_eq!(receipt.state, ReceiptState::Confirmed, "{receipt:?}");
    assert!(receipt.seq.is_none(), "local-only has no log position");

    let text = std::fs::read_to_string(root.join("notes/hello.md")).unwrap();
    assert!(text.contains("title: Hello"), "{text}");
    assert!(text.ends_with("Body text.\n"), "{text}");

    let rec = rep
        .replica()
        .get(session, Target::Path("notes/hello.md".into()), include())
        .unwrap();
    assert_eq!(rec.id, id);
    assert_eq!(rec.body.as_deref(), Some("Body text.\n"));

    // An outside edit is ingested on rescan.
    std::fs::write(
        root.join("notes/hello.md"),
        "---\ntitle: Changed\n---\nNew body.\n",
    )
    .unwrap();
    rep.rescan().unwrap();
    let rec = rep
        .replica()
        .get(session, Target::Path("notes/hello.md".into()), include())
        .unwrap();
    assert_eq!(rec.body.as_deref(), Some("New body.\n"), "{rec:?}");

    // A second host is refused while we hold the lock.
    assert!(matches!(
        HostLock::try_acquire(&root, ".mdbase", None),
        Err(mdbn_local_host::LockError::Held(Some(_)))
    ));

    // Reopen: same identity, same record.
    let replica = rep.close();
    drop(replica);
    drop(lock);
    let (_lock, mut rep) = open(&root);
    rep.rescan().unwrap();
    let session = rep.session();
    let rec = rep
        .replica()
        .get(session, Target::Path("notes/hello.md".into()), include())
        .unwrap();
    assert_eq!(rec.id, id, "the record ID survives a reopen");
    let _ = std::fs::remove_dir_all(&root);
}

fn contract_source(id: &str, version: &str) -> String {
    format!(
        "---\nkind: mdbase.contract\ncontract_type: record\nid: {id}\nversion: '{version}'\nrecord_schema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      name: {{type: string}}\n      identities: {{type: array}}\n---\n"
    )
}
fn contract_fixture(tag: &str) -> (PathBuf, HostLock, LocalReplica) {
    let root = test_dir(tag);
    std::fs::write(root.join("mdbase.yaml"), "spec_version: '0.3.0'\n").unwrap();
    std::fs::create_dir_all(root.join("_contracts")).unwrap();
    std::fs::create_dir_all(root.join("_types")).unwrap();
    std::fs::create_dir_all(root.join("people")).unwrap();
    for (path, id, version) in [
        ("person", "mdbase.person", "2.0.0"),
        ("person3", "mdbase.person", "3.0.0"),
        ("other", "acme.other", "2.0.0"),
    ] {
        std::fs::write(
            root.join(format!("_contracts/{path}.md")),
            contract_source(id, version),
        )
        .unwrap();
    }
    let mut source = "---\nkind: mdbase.type\nname: arbitraryContact\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      full_name: {type: string}\n      identities: {type: array}\nimplements:\n".to_string();
    for (id, version) in [("mdbase.person", "2.0.0"), ("acme.other", "2.0.0")] {
        source.push_str(&format!("  - contract: {id}\n    version: '{version}'\n    fields: {{'/name': '/full_name', '/identities': '/identities'}}\n"));
    }
    source.push_str("---\n");
    std::fs::write(root.join("_types/contact3.md"), source.replace("arbitraryContact", "versionThreeContact").replace("version: '2.0.0'", "version: '3.0.0'").replace("  - contract: acme.other\n    version: '3.0.0'\n    fields: {'/name': '/full_name', '/identities': '/identities'}\n", "")).unwrap();
    std::fs::write(root.join("_types/contact.md"), source).unwrap();
    for i in 0..5 {
        std::fs::write(root.join(format!("people/{i}.md")), format!("---\ntype: arbitraryContact\nfull_name: Person {i}\nname: Not the mapped name\nidentities: []\n---\n")).unwrap();
    }
    let (lock, mut rep) = open(&root);
    rep.rescan().unwrap();
    (root, lock, rep)
}
fn contract_request(cursor: Option<String>) -> ContractQuery {
    ContractQuery {
        where_: None,
        contract: "mdbase.person".into(),
        version: "2.0.0".into(),
        limit: 2,
        cursor,
        order_by: None,
    }
}

#[test]
fn native_contract_query_has_real_indexed_complete_pages_and_exact_projection_binding() {
    let (root, _lock, mut rep) = contract_fixture("native-contract-pages");
    let session = rep.session();
    let description = rep.replica().describe(session).unwrap();
    assert!(description.issues.is_empty(), "{description:?}");
    assert!(
        description.types.iter().any(|t| t
            .implements
            .iter()
            .any(|i| i.contract == "mdbase.person" && i.version == "2.0.0")),
        "{description:?}"
    );
    let row = rep
        .replica()
        .get(session, Target::Path("people/0.md".into()), include())
        .unwrap();
    assert_eq!(row.types, ["arbitraryContact"], "{row:?}");
    let first = rep
        .replica()
        .query_contract(session, contract_request(None))
        .unwrap();
    assert!(first.page.complete);
    assert_eq!(first.page.records.len(), 2);
    assert_eq!(first.page.has_more, Some(true));
    assert_eq!(first.page.total_count, None);
    assert_eq!(first.records[0].id, first.page.records[0].id);
    assert_eq!(
        first.records[0].implementations[0].fields,
        DataMap(vec![
            (
                "name".into(),
                first.page.records[0]
                    .frontmatter
                    .get("full_name")
                    .unwrap()
                    .clone()
            ),
            ("identities".into(), Value::List(vec![]))
        ])
    );
    let second = rep
        .replica()
        .query_contract(
            session,
            contract_request(Some(first.page.cursor.clone().unwrap())),
        )
        .unwrap();
    let third = rep
        .replica()
        .query_contract(
            session,
            contract_request(Some(second.page.cursor.clone().unwrap())),
        )
        .unwrap();
    assert_eq!(second.page.records.len(), 2);
    assert_eq!(third.page.records.len(), 1);
    assert!(third.page.cursor.is_none());
    assert_eq!(third.page.has_more, Some(false));
    for page in [&second, &third] {
        assert!(page.page.complete);
        assert_eq!(page.page.as_of, first.page.as_of);
        assert_eq!(page.contract_digest, first.contract_digest);
        assert_eq!(page.page.total_count, None);
    }
    let mut paths: Vec<_> = [&first, &second, &third]
        .into_iter()
        .flat_map(|page| page.page.records.iter().map(|row| row.path.as_str()))
        .collect();
    paths.sort();
    assert_eq!(
        paths,
        [
            "people/0.md",
            "people/1.md",
            "people/2.md",
            "people/3.md",
            "people/4.md"
        ]
    );
    // Ordered contract query over the real SQLite `st_field` index: contract
    // field `name` maps to record field `full_name`.
    let desc_order = Value::List(vec![Value::Map(vec![
        ("field".into(), Value::Text("name".into())),
        ("direction".into(), Value::Text("desc".into())),
    ])]);
    let asc_order = Value::List(vec![Value::Map(vec![
        ("field".into(), Value::Text("name".into())),
        ("direction".into(), Value::Text("asc".into())),
    ])]);
    let o1 = rep
        .replica()
        .query_contract(
            session,
            ContractQuery {
                contract: "mdbase.person".into(),
                version: "2.0.0".into(),
                limit: 2,
                cursor: None,
                where_: None,
                order_by: Some(desc_order.clone()),
            },
        )
        .unwrap();
    assert_eq!(
        o1.page
            .records
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["people/4.md", "people/3.md"]
    );
    let cursor = o1.page.cursor.clone().expect("ordered keyset cursor");
    // Changing `order_by` with the same cursor is refused explicitly.
    let mismatch = rep
        .replica()
        .query_contract(
            session,
            ContractQuery {
                contract: "mdbase.person".into(),
                version: "2.0.0".into(),
                limit: 2,
                cursor: Some(cursor.clone()),
                where_: None,
                order_by: Some(asc_order),
            },
        )
        .unwrap_err();
    assert_eq!(
        mismatch.problem().reason.as_deref(),
        Some("invalid_query_cursor")
    );
    // Continuing with the same `order_by` resumes in exact DESC order.
    let o2 = rep
        .replica()
        .query_contract(
            session,
            ContractQuery {
                contract: "mdbase.person".into(),
                version: "2.0.0".into(),
                limit: 2,
                cursor: Some(cursor),
                where_: None,
                order_by: Some(desc_order.clone()),
            },
        )
        .unwrap();
    let o3 = rep
        .replica()
        .query_contract(
            session,
            ContractQuery {
                contract: "mdbase.person".into(),
                version: "2.0.0".into(),
                limit: 2,
                cursor: o2.page.cursor.clone(),
                where_: None,
                order_by: Some(desc_order.clone()),
            },
        )
        .unwrap();
    assert_eq!(
        [&o1, &o2, &o3]
            .into_iter()
            .flat_map(|p| p.page.records.iter().map(|r| r.path.as_str()))
            .collect::<Vec<_>>(),
        [
            "people/4.md",
            "people/3.md",
            "people/2.md",
            "people/1.md",
            "people/0.md"
        ]
    );
    assert!(o3.page.cursor.is_none());
    // Larger page sizes (up to 1000) fetch all 5 records in one ordered call.
    let all_desc = rep
        .replica()
        .query_contract(
            session,
            ContractQuery {
                contract: "mdbase.person".into(),
                version: "2.0.0".into(),
                limit: 500,
                cursor: None,
                where_: None,
                order_by: Some(desc_order),
            },
        )
        .unwrap();
    assert_eq!(all_desc.page.records.len(), 5);
    assert!(all_desc.page.cursor.is_none());
    assert_eq!(
        rep.replica_ref().query_stats().indexed,
        7,
        "actual maintained SQLite path for both path-ordered and field-ordered contract pages"
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn native_contract_cursor_refuses_other_contract_version_session_and_changed_catalog() {
    let (root, _lock, mut rep) = contract_fixture("native-contract-cursor-fences");
    let session = rep.session();
    let cursor = rep
        .replica()
        .query_contract(session, contract_request(None))
        .unwrap()
        .page
        .cursor
        .unwrap();
    for (contract, version) in [("acme.other", "2.0.0"), ("mdbase.person", "3.0.0")] {
        let mut request = contract_request(Some(cursor.clone()));
        request.contract = contract.into();
        request.version = version.into();
        let error = rep.replica().query_contract(session, request).unwrap_err();
        assert_eq!(
            error.problem().reason.as_deref(),
            Some("invalid_query_cursor")
        );
    }
    std::fs::write(
        root.join("people/0.md"),
        "---\ntype: arbitraryContact\nfull_name: Updated\nidentities: []\n---\n",
    )
    .unwrap();
    rep.rescan().unwrap();
    let error = rep
        .replica()
        .query_contract(session, contract_request(Some(cursor)))
        .unwrap_err();
    assert_eq!(error.problem().reason.as_deref(), Some("cursor_stale"));
    let cursor = rep
        .replica()
        .query_contract(session, contract_request(None))
        .unwrap()
        .page
        .cursor
        .unwrap();
    std::fs::write(
        root.join("_contracts/person.md"),
        contract_source("mdbase.person", "2.0.0")
            .replace("type: string", "type: string, minLength: 1"),
    )
    .unwrap();
    rep.rescan().unwrap();
    let error = rep
        .replica()
        .query_contract(session, contract_request(Some(cursor)))
        .unwrap_err();
    // Digest is part of the invocation, checked before the view stamp.
    assert_eq!(
        error.problem().reason.as_deref(),
        Some("invalid_query_cursor")
    );
    let cursor = rep
        .replica()
        .query_contract(session, contract_request(None))
        .unwrap()
        .page
        .cursor
        .unwrap();
    rep.replica().close(session);
    let error = rep
        .replica()
        .query_contract(session, contract_request(Some(cursor)))
        .unwrap_err();
    assert_eq!(
        error.code(),
        Some(mdbn_replica::api::ErrorCode::Unauthenticated)
    );
    let _ = std::fs::remove_dir_all(root);
}

/// A native host answers a per-record (non-indexed) query over more records than
/// the memory-constrained budget (1000 records) allows: it selects the desktop
/// query profile: TaskNotes-shaped list queries at
/// 10k were refused).
#[test]
fn native_host_answers_per_record_queries_over_the_constrained_budget() {
    let root = test_dir("local-desktop-query");
    std::fs::write(root.join("mdbase.yaml"), "spec_version: \"0.3.0\"\n").unwrap();
    std::fs::create_dir_all(root.join("tasks")).unwrap();
    for i in 0..1100 {
        let status = if i % 3 == 0 { "done" } else { "open" };
        std::fs::write(
            root.join(format!("tasks/t{i:04}.md")),
            format!(
                "---\nstatus: {status}\ndue: 2026-10-{:02}\n---\nTask {i}\n",
                1 + i % 28
            ),
        )
        .unwrap();
    }
    let (_lock, mut rep) = open(&root);
    rep.rescan().unwrap();
    let session = rep.session();
    let q = Value::Map(vec![
        ("where".into(), Value::Text("status != \"done\"".into())),
        (
            "order_by".into(),
            Value::List(vec![Value::Map(vec![
                ("field".into(), Value::Text("due".into())),
                ("direction".into(), Value::Text("asc".into())),
            ])]),
        ),
        ("limit".into(), Value::Int(100)),
    ]);
    let out = rep.replica().query(session, q, include()).unwrap();
    assert_eq!(out.records.len(), 100);
    // Answered by the per-record path (the profile does not cover `!=`).
    assert_eq!(rep.replica_ref().query_stats().declined, 1);
    assert_eq!(
        rep.replica_ref().query_execution_profile(),
        mdbn_replica::QueryExecutionProfile::Desktop
    );
}

#[cfg(unix)]
fn open_folder_at(
    root: &std::path::Path,
    state_dir: Option<PathBuf>,
) -> Result<mdbn_local_host::OpenFolder, mdbn_local_host::FolderError> {
    mdbn_local_host::open_folder(
        root,
        &mdbn_local_host::FolderOptions {
            state_dir,
            desktop: true,
            timezone: None,
            take_over: false,
            client: ("test".into(), "0".into()),
        },
    )
}

/// The default state dir lives inside the folder, so the folder's contents
/// decide where it points: a symlinked `library` is refused and nothing is
/// written where it leads.
#[cfg(unix)]
#[test]
fn a_symlinked_default_state_dir_is_refused() {
    let dir = test_dir("state-symlink");
    let (root, outside) = (dir.join("folder"), dir.join("outside"));
    std::fs::create_dir_all(root.join(".mdbase")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(root.join("mdbase.yaml"), "spec_version: \"0.3.0\"\n").unwrap();
    std::os::unix::fs::symlink(&outside, root.join(".mdbase/library")).unwrap();
    match open_folder_at(&root, None) {
        Err(mdbn_local_host::FolderError::Unsafe(p)) => {
            assert!(p.ends_with(".mdbase/library"), "{p:?}")
        }
        other => panic!("{:?}", other.map(|f| f.root)),
    }
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
}

/// Nothing in the default state dir may be a symlink: the index, its WAL and
/// the identity are only ever opened as files in that directory.
#[cfg(unix)]
#[test]
fn a_symlink_inside_the_default_state_dir_is_refused() {
    for name in ["index.sqlite", "index.sqlite-wal", "identity.json"] {
        let dir = test_dir(&format!("state-entry-{name}"));
        let (root, outside) = (dir.join("folder"), dir.join("outside"));
        std::fs::create_dir_all(root.join(".mdbase/library")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("mdbase.yaml"), "spec_version: \"0.3.0\"\n").unwrap();
        std::fs::write(outside.join("kept"), b"unchanged").unwrap();
        std::os::unix::fs::symlink(
            outside.join("target"),
            root.join(".mdbase/library").join(name),
        )
        .unwrap();
        match open_folder_at(&root, None) {
            Err(mdbn_local_host::FolderError::Unsafe(p)) => {
                assert!(p.ends_with(format!(".mdbase/library/{name}")), "{p:?}")
            }
            other => panic!("{name}: {:?}", other.map(|f| f.root)),
        }
        assert!(!outside.join("target").exists(), "{name}");
        assert_eq!(std::fs::read(outside.join("kept")).unwrap(), b"unchanged");
    }
}

/// Symlinks the user chose are left alone: a collection opened through a
/// symlinked path, and an explicit state dir that is itself a symlink.
#[cfg(unix)]
#[test]
fn symlinks_above_the_collection_and_explicit_state_dirs_open() {
    let dir = test_dir("state-chosen-links");
    let real = dir.join("real");
    std::fs::create_dir_all(&real).unwrap();
    std::fs::write(real.join("mdbase.yaml"), "spec_version: \"0.3.0\"\n").unwrap();
    std::os::unix::fs::symlink(&real, dir.join("via")).unwrap();
    drop(open_folder_at(&dir.join("via").join(".").join(""), None).unwrap());
    assert!(real.join(".mdbase/library/index.sqlite").is_file());

    let state = dir.join("state");
    std::fs::create_dir_all(&state).unwrap();
    std::os::unix::fs::symlink(&state, dir.join("state-link")).unwrap();
    drop(open_folder_at(&real, Some(dir.join("state-link"))).unwrap());
    assert!(state.join("index.sqlite").is_file());
}

/// TaskNotes pages its whole task index by path with fresh queries (no
/// continuation cursor), so an edit between pages cannot invalidate the scan:
/// `types` + `order_by: file.path asc` + `where: file.path > <last>`. Both
/// query profiles answer it, in path order, with every task exactly once.
#[test]
fn path_keyset_pages_survive_edits_between_pages() {
    for profile in [
        mdbn_replica::QueryExecutionProfile::Desktop,
        mdbn_replica::QueryExecutionProfile::MemoryConstrained,
    ] {
        let root = test_dir(&format!("path-keyset-{profile:?}"));
        std::fs::write(root.join("mdbase.yaml"), "spec_version: \"0.3.0\"\n").unwrap();
        std::fs::create_dir_all(root.join("_types")).unwrap();
        std::fs::write(
            root.join("_types/task.md"),
            "---\nkind: mdbase.type\nname: task\nversion: 1\nmatch:\n  path_glob: \"tasks/**/*.md\"\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      status: { type: string }\n---\n",
        )
        .unwrap();
        std::fs::create_dir_all(root.join("tasks/ü")).unwrap();
        std::fs::create_dir_all(root.join("notes")).unwrap();
        let mut expected = Vec::new();
        for i in 0..2500 {
            let path = if i % 10 == 0 {
                format!("tasks/ü/t{i:04} it's.md")
            } else {
                format!("tasks/t{i:04}.md")
            };
            std::fs::write(
                root.join(&path),
                format!("---\nstatus: open\n---\nTask {i}\n"),
            )
            .unwrap();
            expected.push(path);
        }
        for i in 0..50 {
            std::fs::write(root.join(format!("notes/n{i}.md")), "plain\n").unwrap();
        }
        expected.sort();
        let (_lock, mut rep) = open(&root);
        rep.rescan().unwrap();
        rep.replica().set_query_execution_profile(profile);
        let session = rep.session();
        let mut seen: Vec<String> = Vec::new();
        let mut after: Option<String> = None;
        for page in 0.. {
            assert!(page < 10, "{profile:?}: too many pages");
            let mut q = vec![
                (
                    "types".into(),
                    Value::List(vec![Value::Text("task".into())]),
                ),
                (
                    "order_by".into(),
                    Value::List(vec![Value::Map(vec![
                        ("field".into(), Value::Text("file.path".into())),
                        ("direction".into(), Value::Text("asc".into())),
                    ])]),
                ),
                ("limit".into(), Value::Int(1000)),
            ];
            if let Some(after) = &after {
                q.push((
                    "where".into(),
                    Value::Text(format!(
                        "file.path > {}",
                        serde_json::to_string(after).unwrap()
                    )),
                ));
            }
            let out = rep
                .replica()
                .query(session, Value::Map(q), include())
                .unwrap_or_else(|e| panic!("{profile:?} page {page}: {e:?}"));
            assert!(out.complete);
            seen.extend(out.records.iter().map(|r| r.path.to_string()));
            if out.cursor.is_none() {
                break;
            }
            after = seen.last().cloned();
            // An outside edit between pages.
            std::fs::write(
                root.join(format!("tasks/t{:04}.md", 1 + page)),
                format!("---\nstatus: done\n---\nEdited {page}\n"),
            )
            .unwrap();
            rep.rescan().unwrap();
        }
        assert_eq!(seen, expected, "{profile:?}");
        eprintln!("{profile:?}: {:?}", rep.replica_ref().query_stats());
        let _ = std::fs::remove_dir_all(root);
    }
}

#[test]
fn read_only_volume_reads_ingested_files_and_refuses_writes_including_wait_published() {
    use mdbn_replica::Store as _;
    use mdbn_replica::api::SessionAuth;
    use mdbn_replica::frames::Frames;
    use mdbn_wire::Wire;
    use mdbn_wire::cbor;
    use mdbn_wire::client::{
        ClientFrame, ClientRequest, ClientResponse, HelloParams, IncidentKind, WaitFor,
    };
    use mdbn_wire::common::Version;

    let root = test_dir("read-only-volume");
    std::fs::write(root.join("mdbase.yaml"), "spec_version: \"0.3.0\"\n").unwrap();
    std::fs::create_dir_all(root.join("notes")).unwrap();
    std::fs::write(
        root.join("notes/existing.md"),
        "---\ntitle: Existing\n---\nBody.\n",
    )
    .unwrap();

    let opts = StoreOptions {
        force_read_only: true,
        ..StoreOptions::default()
    };
    let _lock = HostLock::try_acquire(
        &root,
        &opts.private_dir,
        Some(Descriptor::new(HostKind::Library, 1)),
    )
    .unwrap();
    let state = opts.state_dir(&root);
    std::fs::create_dir_all(&state).unwrap();
    let identity =
        Identity::load_or_create(&state.join("identity.json"), 1, &mut OsEntropy).unwrap();
    let store = open_store(&root, &opts, Box::new(SystemClock)).unwrap();
    assert!(store.files_read_only());
    let mut rep = LocalReplica::open(store, &identity, ReplicaOptions::default()).unwrap();
    rep.rescan().unwrap();

    let session = rep.session();
    assert!(
        rep.replica()
            .status(session)
            .unwrap()
            .incidents
            .iter()
            .any(|i| i.kind == IncidentKind::ReadOnly)
    );
    let rec = rep
        .replica()
        .get(session, Target::Path("notes/existing.md".into()), include())
        .unwrap();
    assert_eq!(rec.body.as_deref(), Some("Body.\n"));

    let submit = SubmitParams {
        ops: vec![Op::Create(Create {
            id: B16(mdbn_local_host::host::uuid_v7(
                1_700_000_000_000,
                &mut OsEntropy,
            )),
            path: Some("notes/blocked.md".into()),
            type_name: None,
            frontmatter: Some(DataMap(vec![(
                "title".into(),
                Value::Text("Blocked".into()),
            )])),
            body: Some(Text::Inline("Should not land.\n".into())),
            document: None,
        })],
        mutation_id: None,
        conflict_mode: None,
        timezone: None,
        allow_partial: None,
        mutation_ids: None,
        dry_run: None,
        include: None,
        wait: Some(WaitFor::Published),
        validation: None,
        source: None,
        room: None,
    };

    // Direct API submit refuses immediately without mutating SQLite or disk.
    let err = rep.replica().submit(session, submit.clone()).unwrap_err();
    assert_eq!(err.problem().code, "forbidden");
    assert_eq!(err.problem().reason.as_deref(), Some("read_only_volume"));
    assert_eq!(rep.replica_ref().store().record_count().unwrap(), 1);
    assert_eq!(rep.replica_ref().sync_status().pending, 0);
    assert!(!root.join("notes/blocked.md").exists());

    // The framed WaitFor::Published path (used by CLI) responds immediately instead of timing out.
    let mut frames = Frames::new();
    let hello_bytes = ClientFrame::Request(ClientRequest {
        id: 0,
        method: "hello".into(),
        params: HelloParams {
            versions: vec![Version { major: 1, minor: 0 }],
            client_name: "test-cli".into(),
            client_version: "0".into(),
            features: None,
            timezone: None,
        }
        .to_cbor(),
    })
    .to_bytes()
    .unwrap();
    let framed_session = frames
        .hello(rep.replica(), SessionAuth::Host, &hello_bytes)
        .session
        .unwrap();
    let req_bytes = ClientFrame::Request(ClientRequest {
        id: 1,
        method: "submit".into(),
        params: submit.to_cbor(),
    })
    .to_bytes()
    .unwrap();
    frames.on_frame(rep.replica(), framed_session, &req_bytes);
    frames.pump(rep.replica());
    let outgoing = frames.take_outgoing();
    assert_eq!(outgoing.len(), 1);
    let ClientFrame::Response(ClientResponse {
        id: 1,
        problem: Some(problem),
        ..
    }) = ClientFrame::from_cbor(&cbor::decode(&outgoing[0].1).unwrap()).unwrap()
    else {
        panic!("expected immediate problem response");
    };
    assert_eq!(problem.code, "forbidden");
    assert_eq!(problem.reason.as_deref(), Some("read_only_volume"));
    assert_eq!(rep.replica_ref().store().record_count().unwrap(), 1);
    assert!(!root.join("notes/blocked.md").exists());

    let _ = std::fs::remove_dir_all(&root);
}
