//! A source-chase regression: freezing an existing folder must capture its
//! original records/config, not only previously indexed or session-authored data.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use mdbn_daemon::runtime::{Runtime, RuntimeConfig};
use mdbn_replica::DeviceSecrets;
use mdbn_wire::common::B16;

struct NoAuthority;
impl mdbn_replica::policy::GrantSource for NoAuthority {
    fn grant(&self, _: &B16) -> mdbn_replica::api::ApiResult<mdbn_replica::policy::EffectiveGrant> {
        Err(mdbn_replica::api::ErrorCode::Unauthenticated.err("the grant was revoked"))
    }
}

fn existing(tag: &str) -> (std::path::PathBuf, Runtime) {
    existing_config(
        tag,
        "name: '[test] inherited local'\nsettings:\n  timezone: UTC\nspec_version: 0.3.0\nx-mdbase-connect:\n  collection_id: 00000000-0000-4000-8000-000000000001\n",
    )
}

fn existing_config(tag: &str, config: &str) -> (std::path::PathBuf, Runtime) {
    let root = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("existing-{tag}-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let folder = root.join("source");
    std::fs::create_dir_all(folder.join("notes")).unwrap();
    // Toy-redacted old local config; no original account/collection identifiers.
    std::fs::write(folder.join("mdbase.yaml"), config).unwrap();
    for name in ["a", "b"] {
        std::fs::write(
            folder.join(format!("notes/{name}.md")),
            format!(
                "---\ntitle: '[test] existing {name}'\ntags:\n  - test\n---\nOriginal toy body\n"
            ),
        )
        .unwrap();
    }
    let rt = Runtime::open(
        RuntimeConfig {
            collection: [1; 16],
            replica_id: [2; 16],
            device_id: [3; 16],
            root: folder.clone(),
            private_dir: root.join("state"),
            adopt: None,
            id_hints: vec![],
            computer_name: None,
            sync: None,
        },
        DeviceSecrets {
            sign_sk: [4; 32],
            kem_sk: [5; 32],
        },
        Box::new(NoAuthority),
        Default::default(),
    )
    .unwrap();
    (root, rt)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn immediate_freeze_includes_preexisting_markdown_and_config() {
    let (root, rt) = existing("freeze");
    // No sleeps, app writes, inventory query or second observation first:
    // collection.add may be followed immediately by sync.enable.
    let frozen = tokio::time::timeout(std::time::Duration::from_secs(10), rt.freeze())
        .await
        .unwrap()
        .expect("existing-folder freeze must finish");
    assert_eq!(
        (frozen.inventory.0.len(), frozen.inventory.1.len()),
        (2, 1),
        "freeze lost preexisting records/config"
    );
    let paths: Vec<&str> = frozen.inventory.0.iter().map(|(_, p)| p.as_str()).collect();
    assert!(paths.contains(&"notes/a.md") && paths.contains(&"notes/b.md"));
    assert!(frozen.inventory.1.iter().any(|p| p == "mdbase.yaml"));
    assert_eq!(frozen.holds, 0);
    assert_eq!(frozen.unresolved, 0);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn freeze_refuses_an_invalid_resource_capture_instead_of_an_empty_base() {
    let invalid = "spec_version: 99.0.0\nsettings:\n  timezone: UTC\n";
    let (root, rt) = existing_config("invalid", invalid);
    let failure = rt
        .freeze()
        .await
        .expect_err("a resource-ingest incident is not a successful empty inventory")
        .expect("the resource-ingest incident must retain its diagnostic");
    assert_eq!(
        failure.cause,
        Some(mdbn_daemon::sync_failure::Cause::ResourceIngestDeferred)
    );
    assert_eq!(failure.paths, vec!["mdbase.yaml"]);
    assert_eq!(
        std::fs::read_to_string(root.join("source/mdbase.yaml")).unwrap(),
        invalid
    );
    assert!(root.join("source/notes/a.md").exists() && root.join("source/notes/b.md").exists());
    assert!(
        rt.readiness().await.is_none(),
        "writers remain stopped on failure"
    );
    std::fs::remove_dir_all(root).unwrap();
}

// Diagnostic split: the same ONE observation without stopping lets us inspect
// typed incident metadata. Never print free-form details, paths, IDs or content.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_existing_folder_observation_has_no_terminal_incident() {
    let (root, rt) = existing("observe");
    let inventory = rt.inventory().await.unwrap();
    let (status, _, _, _) = rt.readiness().await.unwrap();
    rt.stop().await;
    let kinds: Vec<_> = status.incidents.iter().map(|i| i.kind).collect();
    let deferred = status.incidents.iter().any(|i| matches!(&i.details,
        Some(mdbn_wire::common::Value::Text(t)) if t == "Resource ingestion deferred: incomplete, unstable, invalid, over-budget or previously refused registry; original observations retained."));
    let bounded_observed_source_unavailable = status.incidents.iter().any(|i| matches!(&i.details,
        Some(mdbn_wire::common::Value::Text(t)) if t == "resource ingest: store i/o: bounded observed resource source unavailable"));
    let bounded_query_unavailable = status.incidents.iter().any(|i| matches!(&i.details,
        Some(mdbn_wire::common::Value::Text(t)) if t == "resource ingest: store i/o: bounded resource query unavailable"));
    let categories: Vec<&str> = status
        .incidents
        .iter()
        .map(|i| match &i.details {
            Some(mdbn_wire::common::Value::Text(t))
                if t.starts_with("resource ingest: store i/o: ") =>
            {
                "resource_ingest_io"
            }
            Some(mdbn_wire::common::Value::Text(t))
                if t.starts_with("resource ingest: store corrupt: ") =>
            {
                "resource_ingest_corrupt"
            }
            Some(mdbn_wire::common::Value::Text(t)) if t == "resource ingest: store full" => {
                "resource_ingest_full"
            }
            Some(mdbn_wire::common::Value::Text(t))
                if t.starts_with("resource ingest: store commit aborted: ") =>
            {
                "resource_ingest_commit_aborted"
            }
            Some(mdbn_wire::common::Value::Text(t)) if t.starts_with("resource ingest: ") => {
                "resource_ingest_store_error"
            }
            Some(mdbn_wire::common::Value::Text(t)) if t.starts_with("ingest refused: ") => {
                "resource_planner_refused"
            }
            Some(mdbn_wire::common::Value::Text(t)) if t.starts_with("store: ") => "store_error",
            Some(mdbn_wire::common::Value::Text(t)) if t.starts_with("Store suspended: ") => {
                "store_suspended"
            }
            _ => "other",
        })
        .collect();
    assert!(
        kinds.is_empty(),
        "typed kinds {kinds:?}; categories {categories:?}; bounded_query_unavailable={bounded_query_unavailable}; bounded_observed_source_unavailable={bounded_observed_source_unavailable}; static resource_deferred={deferred}; records={}, resources={}, pending={}",
        inventory.0.len(),
        inventory.1.len(),
        status.pending
    );
    assert_eq!((inventory.0.len(), inventory.1.len()), (2, 1));
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn status_and_control_stay_responsive_during_4000_file_ingest() {
    let (root, rt) = existing("bulk-status");
    for i in 0..4000 {
        std::fs::write(
            root.join(format!("source/notes/bulk-{i}.md")),
            "---\ntitle: '[test] bulk'\n---\nBulk ingest\n",
        )
        .unwrap();
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    let mut progress_seen = false;
    let mut inventory_checked = false;
    loop {
        let (status, _) = tokio::time::timeout(std::time::Duration::from_secs(5), rt.telemetry())
            .await
            .expect("status waited behind bulk ingest")
            .unwrap();
        if !inventory_checked
            && status.pending > 0
            && status
                .confirmed_record_digest
                .as_ref()
                .is_some_and(|d| d.records + status.pending == 4002)
        {
            let inventory =
                tokio::time::timeout(std::time::Duration::from_secs(10), rt.inventory())
                    .await
                    .unwrap()
                    .unwrap();
            assert_eq!(
                inventory.0.len(),
                4002,
                "inventory discarded queued observations"
            );
            inventory_checked = true;
        }
        progress_seen |= status.pending > 0;
        tokio::time::timeout(std::time::Duration::from_secs(5), rt.grants_barrier())
            .await
            .expect("control waited behind bulk ingest");
        if status
            .confirmed_record_digest
            .as_ref()
            .is_some_and(|d| d.records == 4002)
            && status.pending == 0
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "bulk ingest did not finish"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        progress_seen,
        "unfinished disk ingestion must be visible in status"
    );
    assert!(
        inventory_checked,
        "inventory must inspect an owned ingest queue"
    );
    rt.stop().await;
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn freeze_drains_captured_changes_before_building_the_sync_base() {
    let (root, rt) = existing("bulk-freeze");
    for i in 0..4000 {
        std::fs::write(
            root.join(format!("source/notes/bulk-{i}.md")),
            "[test] queued change\n",
        )
        .unwrap();
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let (telemetry, _) =
            tokio::time::timeout(std::time::Duration::from_secs(5), rt.telemetry())
                .await
                .unwrap()
                .unwrap();
        if telemetry.pending > 0
            && telemetry
                .confirmed_record_digest
                .as_ref()
                .is_some_and(|d| d.records + telemetry.pending == 4002)
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "did not observe captured work"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let frozen = tokio::time::timeout(std::time::Duration::from_secs(15), rt.freeze())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        frozen.inventory.0.len(),
        4002,
        "freeze omitted captured disk changes"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_folder_with_more_than_64_definitions_loads_all_and_freezes() {
    let root = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("many-defs-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let folder = root.join("source");
    std::fs::create_dir_all(folder.join("_contracts")).unwrap();
    std::fs::create_dir_all(folder.join("_types")).unwrap();
    std::fs::create_dir_all(folder.join("notes")).unwrap();
    std::fs::write(
        folder.join("mdbase.yaml"),
        "spec_version: 0.3.0\nsettings:\n  types_folder: _types\n  record_extensions:\n    - md\n    - base\n",
    )
    .unwrap();
    for i in 0..40 {
        std::fs::write(
            folder.join(format!("_contracts/example.c{i:02}.md")),
            format!(
                "---\nkind: mdbase.contract\nid: example.c{i:02}\nversion: 1.0.0\ncontract_type: record\nrecord_schema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
            ),
        )
        .unwrap();
    }
    for i in 0..31 {
        std::fs::write(
            folder.join(format!("_types/t{i:02}.md")),
            format!(
                "---\nkind: mdbase.type\nname: t{i:02}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
            ),
        )
        .unwrap();
    }
    for i in 0..4 {
        std::fs::write(
            folder.join(format!("_types/old-{i}.md.bak")),
            "backup copy\n",
        )
        .unwrap();
    }
    for i in 0..2000 {
        let ext = if i % 10 == 0 { "base" } else { "md" };
        std::fs::write(folder.join(format!("notes/note-{i:04}.{ext}")), "hello\n").unwrap();
    }
    let rt = Runtime::open(
        RuntimeConfig {
            collection: [1; 16],
            replica_id: [2; 16],
            device_id: [3; 16],
            root: folder,
            private_dir: root.join("state"),
            adopt: None,
            id_hints: vec![],
            computer_name: None,
            sync: None,
        },
        DeviceSecrets {
            sign_sk: [4; 32],
            kem_sk: [5; 32],
        },
        Box::new(NoAuthority),
        Default::default(),
    )
    .unwrap();
    let (_, notices) = tokio::time::timeout(std::time::Duration::from_secs(10), rt.telemetry())
        .await
        .unwrap()
        .unwrap();
    assert!(
        !notices.iter().any(|n| n.code == "resource_ingest_deferred"),
        "76 definition files must not defer: {notices:?}"
    );
    let frozen = tokio::time::timeout(std::time::Duration::from_secs(30), rt.freeze())
        .await
        .unwrap()
        .expect("fresh folder with >64 definition files must freeze for sync enable");
    assert_eq!(frozen.inventory.1.len(), 76);
    assert_eq!(frozen.inventory.0.len(), 2000);
    assert_eq!((frozen.holds, frozen.unresolved), (0, 0));
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn freeze_over_resource_ops_limit_reports_explicit_ops_limit() {
    let root = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("over-ops-defs-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let folder = root.join("source");
    std::fs::create_dir_all(folder.join("_types")).unwrap();
    std::fs::write(folder.join("mdbase.yaml"), "spec_version: 0.3.0\n").unwrap();
    for i in 0..mdbn_replica::store::RESOURCE_INGEST_MAX_OPS {
        std::fs::write(
            folder.join(format!("_types/t{i:04}.md")),
            format!(
                "---\nkind: mdbase.type\nname: t{i:04}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
            ),
        )
        .unwrap();
    }
    let rt = Runtime::open(
        RuntimeConfig {
            collection: [1; 16],
            replica_id: [2; 16],
            device_id: [3; 16],
            root: folder,
            private_dir: root.join("state"),
            adopt: None,
            id_hints: vec![],
            computer_name: None,
            sync: None,
        },
        DeviceSecrets {
            sign_sk: [4; 32],
            kem_sk: [5; 32],
        },
        Box::new(NoAuthority),
        Default::default(),
    )
    .unwrap();
    let (_, notices) = tokio::time::timeout(std::time::Duration::from_secs(15), rt.telemetry())
        .await
        .unwrap()
        .unwrap();
    assert!(
        notices.iter().any(|n| {
            n.code == "resource_ingest_deferred"
                && n.message == mdbn_replica::RESOURCE_INGEST_OPS_LIMIT
        }),
        "live status notice must name the 1,000-op limit: {notices:?}"
    );
    let failure = tokio::time::timeout(std::time::Duration::from_secs(15), rt.freeze())
        .await
        .unwrap()
        .expect_err("over-limit definition batch must refuse freeze")
        .expect("over-limit refusal must retain failure diagnostic");
    assert_eq!(
        failure.cause,
        Some(mdbn_daemon::sync_failure::Cause::ResourceIngestOpsLimit)
    );
    assert_eq!(
        failure.stage,
        mdbn_daemon::sync_failure::Stage::ResourceIngestion
    );
    std::fs::remove_dir_all(root).unwrap();
}

static LARGE_CATALOG_TEST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recovered_over_limit_definitions_drain_all_deferred_notes_promptly_without_false_idle() {
    let _guard = LARGE_CATALOG_TEST.lock().await;
    let root = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("recover-deferred-notes-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let folder = root.join("source");
    std::fs::create_dir_all(folder.join("_types")).unwrap();
    std::fs::create_dir_all(folder.join("notes")).unwrap();
    std::fs::write(folder.join("mdbase.yaml"), "spec_version: 0.3.0\n").unwrap();
    for i in 0..1_005 {
        std::fs::write(
            folder.join(format!("_types/t{i:04}.md")),
            format!(
                "---\nkind: mdbase.type\nname: t{i:04}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
            ),
        )
        .unwrap();
    }
    for i in 0..200 {
        std::fs::write(folder.join(format!("notes/n{i:03}.md")), "body\n").unwrap();
    }
    let rt = Runtime::open(
        RuntimeConfig {
            collection: [1; 16],
            replica_id: [2; 16],
            device_id: [3; 16],
            root: folder.clone(),
            private_dir: root.join("state"),
            adopt: None,
            id_hints: vec![],
            computer_name: None,
            sync: None,
        },
        DeviceSecrets {
            sign_sk: [4; 32],
            kem_sk: [5; 32],
        },
        Box::new(NoAuthority),
        Default::default(),
    )
    .unwrap();
    let (counters, notices) =
        tokio::time::timeout(std::time::Duration::from_secs(15), rt.telemetry())
            .await
            .unwrap()
            .unwrap();
    assert!(
        notices.iter().any(|n| {
            n.code == "resource_ingest_deferred"
                && n.message == mdbn_replica::RESOURCE_INGEST_OPS_LIMIT
        }),
        "expected initial ops-limit deferral notice: {notices:?}"
    );
    assert_eq!(
        counters.confirmed_record_digest.as_ref().map(|d| d.records),
        Some(0)
    );

    // Trim types back under the 1,000-op cap (990 types + mdbase.yaml = 991).
    for i in 990..1_005 {
        std::fs::remove_file(folder.join(format!("_types/t{i:04}.md"))).unwrap();
    }

    // All 200 deferred notes must drain promptly via the event loop (well under
    // the 60s periodic rescan interval), and telemetry must never report
    // pending == 0 with no deferral notice while fewer than 200 notes are indexed.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(90);
    let mut cleared_at = None;
    loop {
        let (counters, notices) =
            tokio::time::timeout(std::time::Duration::from_secs(60), rt.telemetry())
                .await
                .unwrap()
                .unwrap();
        let deferred = notices.iter().any(|n| n.code == "resource_ingest_deferred");
        let records = counters
            .confirmed_record_digest
            .as_ref()
            .map(|d| d.records)
            .unwrap_or(0);
        if !deferred {
            let started = *cleared_at.get_or_insert_with(tokio::time::Instant::now);
            assert!(
                started.elapsed() < std::time::Duration::from_secs(10),
                "deferred notes trickled instead of draining promptly after recovery: records={records}, pending={}",
                counters.pending
            );
        }
        if !deferred && counters.pending == 0 {
            assert_eq!(
                records, 200,
                "telemetry reported pending == 0 before all deferred notes were indexed: {counters:?}"
            );
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "deferred notes did not finish draining promptly: records={records}, pending={}, deferred={deferred}",
            counters.pending
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    let frozen = tokio::time::timeout(std::time::Duration::from_secs(15), rt.freeze())
        .await
        .unwrap()
        .expect("recovered folder must freeze cleanly");
    assert_eq!(frozen.inventory.1.len(), 991);
    assert_eq!(frozen.inventory.0.len(), 200);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_reduction_from_over_inventory_limit_recovers_catalog_and_all_notes_promptly() {
    let _guard = LARGE_CATALOG_TEST.lock().await;
    for remove_head in [false, true] {
        let label = if remove_head { "head" } else { "tail" };
        let root = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("recover-over-inv-{label}-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let folder = root.join("source");
        std::fs::create_dir_all(folder.join("_types")).unwrap();
        let notes_dir = if remove_head { "Anotes" } else { "notes" };
        std::fs::create_dir_all(folder.join(notes_dir)).unwrap();
        std::fs::write(folder.join("mdbase.yaml"), "spec_version: 0.3.0\n").unwrap();
        for i in 0..1_100 {
            std::fs::write(
                folder.join(format!("_types/t{i:04}.md")),
                format!(
                    "---\nkind: mdbase.type\nname: t{i:04}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
                ),
            )
            .unwrap();
        }
        for i in 0..200 {
            let type_idx = if remove_head { 900 + i } else { i };
            std::fs::write(
                folder.join(format!("{notes_dir}/n{i:03}.md")),
                format!("---\ntype: t{type_idx:04}\ntitle: Note {i}\n---\nbody\n"),
            )
            .unwrap();
        }
        let rt = Runtime::open(
            RuntimeConfig {
                collection: [1; 16],
                replica_id: [2; 16],
                device_id: [3; 16],
                root: folder.clone(),
                private_dir: root.join("state"),
                adopt: None,
                id_hints: vec![],
                computer_name: None,
                sync: None,
            },
            DeviceSecrets {
                sign_sk: [4; 32],
                kem_sk: [5; 32],
            },
            Box::new(NoAuthority),
            Default::default(),
        )
        .unwrap();
        let (counters, notices) =
            tokio::time::timeout(std::time::Duration::from_secs(15), rt.telemetry())
                .await
                .unwrap()
                .unwrap();
        assert!(
            notices.iter().any(|n| {
                n.code == "resource_ingest_deferred"
                    && n.message == mdbn_replica::RESOURCE_INGEST_INVENTORY_LIMIT
            }),
            "expected initial inventory-limit deferral notice ({label}): {notices:?}"
        );
        assert_eq!(
            counters.confirmed_record_digest.as_ref().map(|d| d.records),
            Some(0)
        );

        let removed_range = if remove_head { 0..120 } else { 980..1_100 };
        for i in removed_range {
            std::fs::remove_file(folder.join(format!("_types/t{i:04}.md"))).unwrap();
        }

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(90);
        let mut cleared_at = None;
        loop {
            let (counters, notices) =
                tokio::time::timeout(std::time::Duration::from_secs(60), rt.telemetry())
                    .await
                    .unwrap()
                    .unwrap();
            let deferred = notices.iter().any(|n| n.code == "resource_ingest_deferred");
            let records = counters
                .confirmed_record_digest
                .as_ref()
                .map(|d| d.records)
                .unwrap_or(0);
            if !deferred {
                let started = *cleared_at.get_or_insert_with(tokio::time::Instant::now);
                assert!(
                    started.elapsed() < std::time::Duration::from_secs(15),
                    "deferred notes failed to drain promptly ({label}): records={records}, pending={}",
                    counters.pending
                );
            }
            if !deferred && counters.pending == 0 {
                assert_eq!(
                    records, 200,
                    "telemetry reported pending == 0 before all 200 notes indexed ({label}): {counters:?}"
                );
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for live reduction recovery ({label}): records={records}, pending={}, notices={notices:?}",
                counters.pending
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }

        let frozen = tokio::time::timeout(std::time::Duration::from_secs(15), rt.freeze())
            .await
            .unwrap()
            .expect("recovered folder must freeze cleanly");
        assert_eq!(frozen.inventory.1.len(), 981);
        assert_eq!(frozen.inventory.0.len(), 200);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn removing_over_inventory_limit_resource_clears_deferral_notice() {
    let _guard = LARGE_CATALOG_TEST.lock().await;
    let root = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("clear-over-inv-notice-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let folder = root.join("source");
    std::fs::create_dir_all(folder.join("_types")).unwrap();
    for i in 0..900 {
        std::fs::write(
            folder.join(format!("_types/t{i:04}.md")),
            format!(
                "---\nkind: mdbase.type\nname: t{i:04}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
            ),
        )
        .unwrap();
    }
    let rt = Runtime::open(
        RuntimeConfig {
            collection: [1; 16],
            replica_id: [2; 16],
            device_id: [3; 16],
            root: folder.clone(),
            private_dir: root.join("state"),
            adopt: None,
            id_hints: vec![],
            computer_name: None,
            sync: None,
        },
        DeviceSecrets {
            sign_sk: [4; 32],
            kem_sk: [5; 32],
        },
        Box::new(NoAuthority),
        Default::default(),
    )
    .unwrap();
    // Grow cleanly to 1,024 resources (the exact inventory limit).
    for i in 900..1_024 {
        std::fs::write(
            folder.join(format!("_types/t{i:04}.md")),
            format!(
                "---\nkind: mdbase.type\nname: t{i:04}\nschema:\n  dialect: json-schema-2020-12\n  value: {{type: object}}\n---\n"
            ),
        )
        .unwrap();
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        if let Some(inv) = rt.inventory().await
            && inv.1.len() == 1_024
        {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    // Add the 1,025th type: inventory-limit deferral notice must appear.
    let extra = folder.join("_types/t1024.md");
    std::fs::write(
        &extra,
        "---\nkind: mdbase.type\nname: t1024\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n",
    )
    .unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        let (_, notices) = rt.telemetry().await.unwrap();
        if notices.iter().any(|n| {
            n.code == "resource_ingest_deferred"
                && n.message == mdbn_replica::RESOURCE_INGEST_INVENTORY_LIMIT
        }) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected inventory-limit deferral after adding 1,025th type: {notices:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    // Remove the 1,025th type: the deferral notice must clear automatically.
    std::fs::remove_file(&extra).unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        let (_, notices) = rt.telemetry().await.unwrap();
        if !notices.iter().any(|n| n.code == "resource_ingest_deferred") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "stale inventory-limit notice did not clear after removing 1,025th type: {notices:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    let frozen = tokio::time::timeout(std::time::Duration::from_secs(15), rt.freeze())
        .await
        .unwrap()
        .expect("1,024-type folder must freeze cleanly after removing 1,025th type");
    assert_eq!(frozen.inventory.1.len(), 1_024);
    std::fs::remove_dir_all(root).unwrap();
}
