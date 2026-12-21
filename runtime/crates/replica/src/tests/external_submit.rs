//! External-source `submit` (`submit-external-source-v1`, `replica-client-api.md` §5):
//! local host sessions mirroring existing on-disk notes preserve exact bytes and
//! skip `api` lifecycle (`on_create` / `on_update`), while normal `api` writes and
//! policy V6 (`on_behalf`) invariants remain intact.

use super::engine::{COL, Node, node, settle};
use crate::api::{ClientApi, ErrorCode, SessionAuth, Target};
use crate::fake::FakeLogService;
use crate::mem::MemStore;
use crate::testkit::TestControlPlane;
use crate::{Store, Tx};
use mdbn_wire::client::{HelloParams, Include, ReceiptState, RecordHistoryParams, SubmitParams};
use mdbn_wire::common::{B16, Text, Version};
use mdbn_wire::hash::sha256;
use mdbn_wire::intent::{
    Create, Delete, DocVersion, Document, Level, Op, Rename, ResourcePut, Source, Update,
};

const FEATURE: &str = "submit-external-source-v1";

const TASK_TYPE: &str = r#"---
kind: mdbase.type
name: task
match:
  path_glob: "tasks/**/*.md"
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [title]
    properties:
      id: { type: string }
      title: { type: string }
      dateCreated: { type: string }
      dateModified: { type: string }
lifecycle:
  on_create:
    set:
      id: { uuid: true }
      dateCreated: { now: true }
      dateModified: { now: true }
  on_update:
    set:
      dateModified: { now: true }
---
"#;

fn hello_asking() -> HelloParams {
    HelloParams {
        versions: vec![Version { major: 1, minor: 4 }],
        client_name: "vault-sync".into(),
        client_version: "1.0.0".into(),
        features: Some(vec![FEATURE.into()]),
        timezone: Some("UTC".into()),
    }
}

fn submit_params(ops: Vec<Op>, source: Option<Source>) -> SubmitParams {
    SubmitParams {
        ops,
        mutation_id: None,
        conflict_mode: None,
        timezone: None,
        allow_partial: None,
        mutation_ids: None,
        dry_run: None,
        include: Some(Include {
            effective: None,
            body: None,
            document: Some(true),
            diagnostics: None,
        }),
        wait: None,
        validation: Some(Level::Warn),
        source,
        room: None,
    }
}

fn setup_pair() -> (FakeLogService, Node, Node) {
    let svc = FakeLogService::new();
    let mut store_a = MemStore::new();
    store_a
        .commit(Tx {
            resources_put: vec![("_types/task.md".into(), TASK_TYPE.into())],
            ..Tx::default()
        })
        .unwrap();
    let mut a = node(&svc, 1, store_a);
    a.r.planner = Box::new(crate::plan::CorePlanner);
    let mut b = node(&svc, 2, MemStore::new());
    b.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a, &mut b]);
    let put_type =
        a.r.submit(
            a.s,
            submit_params(
                vec![Op::ResourcePut(ResourcePut {
                    path: "_types/task.md".into(),
                    doc: Text::Inline(TASK_TYPE.into()),
                    base_revision: None,
                    must_not_exist: None,
                })],
                None,
            ),
        )
        .unwrap();
    assert_eq!(
        put_type[0].state,
        ReceiptState::Pending,
        "{:?}",
        put_type[0].problem
    );
    settle(&mut [&mut a, &mut b]);
    assert!(a.r.catalog.is_valid(), "{:?}", a.r.catalog.issues());
    assert!(b.r.catalog.is_valid(), "{:?}", b.r.catalog.issues());
    (svc, a, b)
}

#[test]
fn external_document_submit_preserves_lifecycle_fields_and_exact_bytes() {
    let (_svc, mut a, mut b) = setup_pair();

    let (host_session, hello) = a.r.hello(SessionAuth::Host, hello_asking()).unwrap();
    assert!(hello.features.iter().any(|f| f == FEATURE));

    let original_doc = "---\nid: existing-task-id-2023\ntitle: Buy milk\ndateCreated: \"2023-05-01T08:30:00.000Z\"\ndateModified: \"2024-02-14T12:00:00.000Z\"\n---\nOriginal body.\n";
    let record_id = B16([0x41; 16]);
    let expected_rev = sha256(original_doc.as_bytes());

    // 1. Mirror existing on-disk note with `source: External` -> NO `on_create` rewrite.
    let receipts =
        a.r.submit(
            host_session,
            submit_params(
                vec![Op::Document(Document {
                    id: record_id,
                    base: None,
                    new: Some(DocVersion {
                        path: "tasks/buy-milk.md".into(),
                        doc: Text::Inline(original_doc.into()),
                    }),
                    if_revision: None,
                })],
                Some(Source::External),
            ),
        )
        .unwrap();
    assert_eq!(
        receipts[0].state,
        ReceiptState::Pending,
        "{:?}",
        receipts[0].problem
    );
    let optimistic = &receipts[0].records.as_ref().unwrap()[0];
    assert_eq!(optimistic.document.as_deref(), Some(original_doc));
    assert_eq!(optimistic.revision, expected_rev);

    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.r.stats.voided, 0);
    assert_eq!(b.r.stats.voided, 0);

    for (label, n) in [("origin", &mut a), ("peer", &mut b)] {
        let confirmed =
            n.r.get(
                n.s,
                Target::Id(record_id),
                Include {
                    effective: None,
                    body: None,
                    document: Some(true),
                    diagnostics: None,
                },
            )
            .unwrap();
        assert_eq!(
            confirmed.document.as_deref(),
            Some(original_doc),
            "{label} document was modified"
        );
        assert_eq!(confirmed.revision, expected_rev, "{label} revision drifted");
    }

    // `record_history` kicks off async log reads; settle then read again.
    let hist_params = RecordHistoryParams {
        record: record_id,
        before: None,
        limit: Some(10),
    };
    let hist = match a.r.record_history(host_session, hist_params.clone()) {
        Ok(h) => h,
        Err(e) if e.problem().reason.as_deref() == Some("history_loading") => {
            settle(&mut [&mut a]);
            a.r.record_history(host_session, hist_params).unwrap()
        }
        Err(e) => panic!("unexpected record_history error: {e:?}"),
    };
    assert_eq!(hist.versions.len(), 1);
    assert_eq!(hist.versions[0].source, Source::External);

    // 2. Mirror an on-disk edit with `source: External` and matching `if_revision` -> NO `on_update`.
    let edited_doc = "---\nid: existing-task-id-2023\ntitle: Buy oat milk\ndateCreated: \"2023-05-01T08:30:00.000Z\"\ndateModified: \"2024-02-14T12:00:00.000Z\"\n---\nEdited on disk.\n";
    let edited_rev = sha256(edited_doc.as_bytes());
    let receipts =
        a.r.submit(
            host_session,
            submit_params(
                vec![Op::Document(Document {
                    id: record_id,
                    base: Some(DocVersion {
                        path: "tasks/buy-milk.md".into(),
                        doc: Text::Inline(original_doc.into()),
                    }),
                    new: Some(DocVersion {
                        path: "tasks/buy-milk.md".into(),
                        doc: Text::Inline(edited_doc.into()),
                    }),
                    if_revision: Some(expected_rev),
                })],
                Some(Source::External),
            ),
        )
        .unwrap();
    assert_eq!(
        receipts[0].state,
        ReceiptState::Pending,
        "{:?}",
        receipts[0].problem
    );
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.doc(0x41).as_deref(), Some(edited_doc));
    assert_eq!(b.doc(0x41).as_deref(), Some(edited_doc));

    // Stale `if_revision` still rejects even with `source: External`.
    let stale =
        a.r.submit(
            host_session,
            submit_params(
                vec![Op::Document(Document {
                    id: record_id,
                    base: Some(DocVersion {
                        path: "tasks/buy-milk.md".into(),
                        doc: Text::Inline(original_doc.into()),
                    }),
                    new: Some(DocVersion {
                        path: "tasks/buy-milk.md".into(),
                        doc: Text::Inline("stale".into()),
                    }),
                    if_revision: Some(expected_rev),
                })],
                Some(Source::External),
            ),
        )
        .unwrap();
    assert_eq!(stale[0].state, ReceiptState::Rejected);
    assert_eq!(stale[0].problem.as_ref().unwrap().code, "conflict");
    assert_eq!(
        a.r.get(
            host_session,
            Target::Id(record_id),
            Include {
                effective: None,
                body: None,
                document: None,
                diagnostics: None,
            },
        )
        .unwrap()
        .revision,
        edited_rev
    );
}

#[test]
fn api_writes_still_run_on_create_and_on_update_lifecycle() {
    let (_svc, mut a, mut b) = setup_pair();

    let draft_doc = "---\nid: caller-supplied\ntitle: New UI task\ndateCreated: \"2023-01-01T00:00:00.000Z\"\n---\nBody.\n";
    let api_create_id = B16([0x42; 16]);
    let receipts =
        a.r.submit(
            a.s,
            submit_params(
                vec![Op::Create(Create {
                    id: api_create_id,
                    path: Some("tasks/new-ui.md".into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline(draft_doc.into())),
                })],
                None,
            ),
        )
        .unwrap();
    assert_eq!(
        receipts[0].state,
        ReceiptState::Pending,
        "{:?}",
        receipts[0].problem
    );
    settle(&mut [&mut a, &mut b]);
    let created = a.doc(0x42).unwrap();
    assert!(
        !created.contains("caller-supplied"),
        "on_create must assign uuid: {created}"
    );
    assert!(
        !created.contains("2023-01-01"),
        "on_create must assign now: {created}"
    );
    assert!(
        created.contains("dateModified:"),
        "on_create must set dateModified: {created}"
    );

    let api_doc_id = B16([0x43; 16]);
    let receipts =
        a.r.submit(
            a.s,
            submit_params(
                vec![Op::Document(Document {
                    id: api_doc_id,
                    base: None,
                    new: Some(DocVersion {
                        path: "tasks/api-doc.md".into(),
                        doc: Text::Inline(draft_doc.into()),
                    }),
                    if_revision: None,
                })],
                Some(Source::Api),
            ),
        )
        .unwrap();
    assert_eq!(
        receipts[0].state,
        ReceiptState::Pending,
        "{:?}",
        receipts[0].problem
    );
    settle(&mut [&mut a, &mut b]);
    let created_doc = a.doc(0x43).unwrap();
    assert!(
        !created_doc.contains("caller-supplied"),
        "api Document must run on_create: {created_doc}"
    );
    assert!(
        !created_doc.contains("2023-01-01"),
        "api Document must run on_create: {created_doc}"
    );
}

#[test]
fn external_submit_rejects_api_only_ops() {
    let (_svc, mut a, _) = setup_pair();

    let api_only_ops = vec![
        Op::Create(Create {
            id: B16([0x51; 16]),
            path: Some("tasks/create.md".into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline("---\ntitle: Nope\n---\n".into())),
        }),
        Op::Update(Update {
            id: B16([0x52; 16]),
            patch: None,
            unset: None,
            add: None,
            remove: None,
            body: Some(Text::Inline("body".into())),
            body_edits: None,
            body_base: None,
            body_base_text: None,
            if_revision: None,
            base: None,
            update_refs: None,
        }),
        Op::Delete(Delete {
            id: B16([0x53; 16]),
            if_revision: None,
            base_revision: None,
        }),
        Op::Rename(Rename {
            id: B16([0x54; 16]),
            from: "tasks/a.md".into(),
            to: "tasks/b.md".into(),
            update_refs: true,
            if_revision: None,
        }),
        Op::ResourcePut(ResourcePut {
            path: "_types/other.md".into(),
            doc: Text::Inline("---\nkind: mdbase.type\nname: other\n---\n".into()),
            base_revision: None,
            must_not_exist: None,
        }),
    ];
    for op in api_only_ops {
        let receipts =
            a.r.submit(a.s, submit_params(vec![op], Some(Source::External)))
                .unwrap();
        assert_eq!(receipts[0].state, ReceiptState::Rejected);
        let problem = receipts[0].problem.as_ref().unwrap();
        assert_eq!(problem.code, "invalid_request");
        assert_eq!(problem.reason.as_deref(), Some("external_op"));
    }
}

#[test]
fn grant_session_cannot_negotiate_or_submit_external_source() {
    let svc = FakeLogService::new();
    let mut cp = TestControlPlane::new(COL);
    let mut a = node(&svc, 1, MemStore::new());
    a.r.planner = Box::new(crate::plan::CorePlanner);
    settle(&mut [&mut a]);

    let grant = B16([0x66; 16]);
    cp.approved_grant(
        &svc,
        grant,
        [0x66; 32],
        &["collection.read", "records.create", "records.edit"],
        None,
        B16([101; 16]),
    );
    settle(&mut [&mut a]);

    let (grant_session, hello) =
        a.r.hello(
            SessionAuth::Grant {
                grant,
                client_pk: [0x66; 32],
            },
            hello_asking(),
        )
        .unwrap();
    assert!(
        !hello.features.iter().any(|f| f == FEATURE),
        "granted session must not negotiate {FEATURE}"
    );

    let err =
        a.r.submit(
            grant_session,
            submit_params(
                vec![Op::Document(Document {
                    id: B16([0x67; 16]),
                    base: None,
                    new: Some(DocVersion {
                        path: "tasks/from-grant.md".into(),
                        doc: Text::Inline("blocked".into()),
                    }),
                    if_revision: None,
                })],
                Some(Source::External),
            ),
        )
        .unwrap_err();
    assert_eq!(err.code(), Some(ErrorCode::Forbidden));
    assert_eq!(
        err.problem().reason.as_deref(),
        Some("external_source_forbidden")
    );
    settle(&mut [&mut a]);
    assert_eq!(a.r.stats.voided, 0);
    assert!(a.doc(0x67).is_none());
}
