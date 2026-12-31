use std::hint::black_box;
use std::time::Instant;

use mdbn_wire::client::{Confirmation, RecordState};

use super::*;

fn query(count: u32) -> QueryResult {
    let diagnostics = vec![Issue {
        code: "example_warning".into(),
        severity: Severity::Warning,
        message: "A warning with a \"quoted\" value".into(),
        details: Some(WireValue::Float(-0.0)),
    }];
    QueryResult {
        records: (0..count)
            .map(|i| {
                let title = format!("Note {i:05}");
                let mut id = [0; 16];
                id[..4].copy_from_slice(&i.to_be_bytes());
                id[15] = 0xab;
                let body = "A line with a quote (\"), Unicode (é) and a newline.\n";
                RecordView {
                    id: B16(id),
                    path: format!("notes/record-{i:05}.md"),
                    revision: B32(mdbn_core::ids::Hash::of(title.as_bytes()).0),
                    frontmatter: DataMap(
                        serde_json::from_value::<Fields>(json!({
                            "title": title,
                            "rank": i,
                            "tags": ["alpha", "beta"],
                            "meta": { "z": true, "a": "café" },
                        }))
                        .unwrap()
                        .0,
                    ),
                    effective: None,
                    body: (i % 3 != 0).then(|| body.into()),
                    document: (i % 5 == 0).then(|| format!("---\ntitle: {title}\n---\n{body}")),
                    types: vec!["note".into()],
                    state: RecordState {
                        state: Confirmation::Confirmed,
                        confirmed_seq: u64::from(i),
                        hold: None,
                        unresolved: None,
                    },
                    diagnostics: (i % 7 == 0).then(|| diagnostics.clone()),
                    values: (i % 2 == 0).then(|| {
                        DataMap(vec![
                            ("title".into(), WireValue::Text(title)),
                            ("rank".into(), WireValue::Int(i64::from(i))),
                        ])
                    }),
                    mtime: None,
                }
            })
            .collect(),
        cursor: Some("not part of CLI stdout".into()),
        complete: true,
        as_of: 0,
        columns: Some(vec!["title".into(), "rank".into()]),
        total_count: Some(u64::from(count)),
        diagnostics: Some(diagnostics),
        view: None,
        groups: None,
        has_more: Some(false),
    }
}

// The previous renderer is an oracle for field ordering, omission and escaping.
fn baseline_record(r: &RecordView) -> Value {
    let mut v = json!({
        "id": uuid_string(&r.id.0),
        "path": r.path,
        "revision": secrets::hex(&r.revision.0),
        "types": r.types,
        "frontmatter": map_json(&r.frontmatter),
    });
    if let Some(b) = &r.body {
        v["body"] = json!(b);
    }
    if let Some(d) = &r.document {
        v["document"] = json!(d);
    }
    if let Some(issues) = &r.diagnostics {
        v["diagnostics"] = issues.iter().map(issue_json).collect();
    }
    if let Some(values) = &r.values {
        v["values"] = map_json(values);
    }
    v
}

fn baseline_query(r: &QueryResult) -> Value {
    let mut v = json!({
        "records": r.records.iter().map(baseline_record).collect::<Vec<_>>(),
        "complete": r.complete,
    });
    if let Some(c) = &r.columns {
        v["columns"] = json!(c);
    }
    if let Some(n) = r.total_count {
        v["total_count"] = json!(n);
    }
    if let Some(m) = r.has_more {
        v["has_more"] = json!(m);
    }
    if let Some(issues) = &r.diagnostics {
        v["diagnostics"] = issues.iter().map(issue_json).collect();
    }
    v
}

fn render(value: Value) -> String {
    let mut stdout = serde_json::to_string_pretty(&value).unwrap();
    stdout.push('\n');
    stdout
}

#[test]
fn record_and_query_json_keep_their_exact_stdout() {
    for count in [0, 32] {
        let mut result = query(count);
        assert_eq!(
            render(query_result_json(&result)),
            render(baseline_query(&result))
        );
        for record in &result.records {
            assert_eq!(render(record_json(record)), render(baseline_record(record)));
        }
        result.columns = None;
        result.total_count = None;
        result.diagnostics = None;
        result.has_more = None;
        assert_eq!(
            render(query_result_json(&result)),
            render(baseline_query(&result))
        );
    }
}

#[test]
#[ignore = "paired release benchmark; run explicitly on an idle machine"]
fn paired_record_json() {
    let variants = [
        baseline_query as fn(&QueryResult) -> Value,
        query_result_json,
    ];
    for count in [32, 1_024, 10_000] {
        let input = query(count);
        let expected = render(baseline_query(&input));
        let mut samples = [Vec::new(), Vec::new()];
        for pair in 0..(10 + 61) {
            for index in [pair % 2, 1 - pair % 2] {
                let start = Instant::now();
                let output = render(variants[index](black_box(&input)));
                let elapsed = start.elapsed();
                assert!(
                    output.as_bytes() == expected.as_bytes(),
                    "{count} rows, pair {pair}, variant {index}"
                );
                if pair >= 10 {
                    samples[index].push(elapsed);
                }
            }
        }
        println!("{count} rows, {} output bytes", expected.len());
        for (label, times) in ["baseline", "candidate"].into_iter().zip(&mut samples) {
            times.sort_unstable();
            let ms = |i: usize| times[i].as_secs_f64() * 1000.0;
            println!("{label}: median {:.4} ms, p95 {:.4} ms", ms(30), ms(57));
        }
    }
}
