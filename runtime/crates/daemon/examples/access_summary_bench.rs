//! Persistent fixture runner for benches/access-summary.py.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::hint::black_box;
use std::io::{self, BufRead, Write};
use std::time::Instant;

use mdbn_daemon::access::{AccessEntry, AccessList, AccessState, CachedGrant};
use mdbn_daemon::declared_setup::DeclaredSetupEvidence;
use serde_json::json;

fn main() {
    let args: Vec<_> = std::env::args().collect();
    let count: usize = args[1].parse().unwrap();
    let with_setup = args[2] == "mixed";
    let collection = (args[3] == "filtered").then_some("notes");
    let repeats: u32 = args[4].parse().unwrap();
    let evidence: DeclaredSetupEvidence = serde_json::from_value(json!({
        "declaration": {
            "id": "com.example.notes",
            "provisions": { "type_packs": (0..32)
                .map(|i| json!({ "name": format!("pack-{i}"), "description": "é/文\\\"".repeat(32) }))
                .collect::<Vec<_>>() }
        },
        "application_id": "com.example.notes",
        "digest": format!("sha256:{}", "ab".repeat(32)),
        "operations": ["assess_collection_setup", "apply_collection_setup"],
        "authorization_binding_digest": format!("sha256:{}", "cd".repeat(32))
    }))
    .unwrap();

    let list = AccessList {
        entries: (0..count)
            .map(|i| AccessEntry {
                grant: CachedGrant {
                    grant: format!("00000000-0000-4000-8000-{i:012x}"),
                    account_id: (i % 3 != 0).then(|| "account".into()),
                    collection: if i % 2 == 0 { "notes" } else { "other" }.into(),
                    app_id: "com.example.notes".into(),
                    app_name: "Notes \"é文\"".into(),
                    client_pk: "ab".repeat(32),
                    capabilities: vec!["collection.read".into(), "definitions.manage".into()],
                    folders: (i % 3 != 0).then(|| vec!["Café/文".into(), "Drafts".into()]),
                    legacy_only: i % 3 == 0,
                    declared_setup: if with_setup && i % 3 != 0 {
                        Some(evidence.clone())
                    } else {
                        None
                    },
                },
                state: [
                    AccessState::Active,
                    AccessState::PendingApproval,
                    AccessState::Denied,
                    AccessState::RevokedLocally,
                ][i % 4],
                first_seen_ms: i as u64,
                generation: i as u64 + 1,
                acknowledged: i % 2 == 0,
                delisted: i % 4 == 3,
            })
            .collect(),
        ..Default::default()
    };

    let mut output = io::stdout().lock();
    writeln!(output, "ready").unwrap();
    output.flush().unwrap();
    for line in io::stdin().lock().lines() {
        assert_eq!(line.unwrap(), "sample");
        let mut summaries = serde_json::Value::Null;
        let started = Instant::now();
        for _ in 0..repeats {
            summaries = black_box(
                serde_json::to_value(black_box(&list).summaries(black_box(collection))).unwrap(),
            );
        }
        let elapsed = started.elapsed().as_nanos();
        let bytes = serde_json::to_vec(&summaries).unwrap();
        writeln!(output, "{elapsed} {}", bytes.len()).unwrap();
        output.write_all(&bytes).unwrap();
        output.flush().unwrap();
    }
}
