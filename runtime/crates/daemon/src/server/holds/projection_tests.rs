use super::*;
use mdbn_wire::{
    Wire,
    cbor::Cbor,
    client::{Hold, HoldReason},
    common::B16,
    snapshot::TextOrBlob,
};

#[test]
fn malformed_hold_fails_the_whole_projection() {
    assert_eq!(holds_json(&Cbor::Array(vec![])).unwrap(), json!([]));
    let row = fixture_hold(0).to_cbor();
    for malformed in [Cbor::Null, Cbor::Array(vec![row, Cbor::Null])] {
        assert_eq!(
            holds_json(&malformed).unwrap_err(),
            ControlError::internal("the replica's holds do not decode")
        );
    }
}

#[test]
fn desktop_passes_the_reviewed_choice_to_the_replica() {
    let hold = fixture_hold(1);
    let view = holds_json(&Cbor::Array(vec![hold.to_cbor()])).unwrap();
    let mut params = json!({"collection":"notes","id":view[0]["id"],"how":"take_theirs"});
    let target = |params| hold_target(&serde_json::from_value(params).unwrap());
    assert_eq!(target(params.clone()).unwrap(), hold.id.to_cbor());
    params["if_revision"] = view[0]["choice_revision"].clone();
    assert_eq!(
        target(params.clone()).unwrap(),
        Cbor::Array(vec![
            Cbor::Uint(1),
            hold.id.to_cbor(),
            hold.choice_revision().unwrap().to_cbor()
        ])
    );
    params["if_revision"] = json!("bad");
    assert!(target(params).is_err());
}

fn fixture_hold(i: usize) -> Hold {
    Hold {
        id: B16((i as u128).to_be_bytes()),
        path: format!("notes/group-{}/note-{i}.md", i % 16),
        reason: HoldReason::Conflict,
        since: i as i64,
        saves: 2,
        mine: TextOrBlob::Text("local edit".repeat(16)),
        base: None,
        theirs: Some(TextOrBlob::Text("remote edit".repeat(12))),
    }
}

// The previous decode / project / serialize path, for this conflict fixture.
fn baseline(result: &Cbor) -> Value {
    let holds = Vec::<Hold>::from_cbor(result).unwrap();
    let summaries: Vec<_> = holds
        .iter()
        .map(|h| HoldSummary {
            id: secrets::uuid_string(&h.id.0),
            choice_revision: h.choice_revision().unwrap().to_hex(),
            path: h.path.clone(),
            reason: match h.reason {
                HoldReason::Conflict => "conflict",
                HoldReason::UnknownProvenance => "unknown_provenance",
                HoldReason::DeletedElsewhere => "deleted_elsewhere",
                HoldReason::ReadOnly => "read_only",
                HoldReason::EditorBusy => "editor_busy",
                HoldReason::SuspectWrite => "suspect_write",
            }
            .into(),
            since: h.since,
            saves: h.saves,
            has_theirs: h.theirs.is_some(),
            binary: matches!(h.mine, TextOrBlob::Blob(_) | TextOrBlob::Attachment(_)),
        })
        .collect();
    json!(summaries)
}

#[test]
#[ignore = "paired release benchmark of the collection.holds IPC projection"]
fn bench_hold_projection() {
    use std::{hint::black_box, time::Instant};

    for files in [32, 1024, 10_000] {
        let fixture = Cbor::Array((0..files).map(|i| fixture_hold(i).to_cbor()).collect());
        let expected = baseline(&fixture);
        assert_eq!(expected.as_array().unwrap().len(), files);
        let mut samples = [Vec::new(), Vec::new()];
        for pair in 0..45 {
            for variant in [pair % 2, 1 - pair % 2] {
                let start = Instant::now();
                let actual = if variant == 0 {
                    baseline(black_box(&fixture))
                } else {
                    holds_json(black_box(&fixture)).unwrap()
                };
                let elapsed = start.elapsed();
                assert_eq!(actual, expected);
                if pair >= 4 {
                    samples[variant].push(elapsed);
                }
            }
        }
        for (label, mut times) in ["before", "after"].into_iter().zip(samples) {
            times.sort_unstable();
            println!(
                "{files} {label}: median {:?}, p95 {:?}",
                times[20], times[38]
            );
        }
    }
}
