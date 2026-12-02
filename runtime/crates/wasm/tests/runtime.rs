//! The runtime the ABI wraps, run natively: open, info, hello over frames.

use mdbn_core::host::{Clock, Entropy};
use mdbn_replica::Host;
use mdbn_wasm::runtime::{ABI_MAJOR, Out, Runtime, info};
use mdbn_wire::cbor::{self, Cbor};
use mdbn_wire::client::{ClientFrame, ClientRequest, HelloParams};
use mdbn_wire::common::Version;
use mdbn_wire::schema::Wire;

struct Fixed;
impl Clock for Fixed {
    fn now_ms(&self) -> u64 {
        1_791_100_000_000
    }
}
struct Counter(u8);
impl Entropy for Counter {
    fn fill(&mut self, buf: &mut [u8]) {
        for b in buf {
            self.0 = self.0.wrapping_add(1);
            *b = self.0;
        }
    }
}

// Deterministic entropy is confined to this native test harness.
impl mdbn_replica::crypto::CsprngEntropy for Counter {}

fn host() -> Host {
    Host {
        clock: Box::new(Fixed),
        entropy: Box::new(Counter(0)),
        zones: Box::new(mdbn_replica::replica::UtcOnly),
    }
}

fn config() -> Vec<u8> {
    let m = |k: u64, v: Cbor| (Cbor::Uint(k), v);
    cbor::encode(&Cbor::Map(vec![
        m(0, Cbor::Bytes(vec![1; 16])),
        m(1, Cbor::Bytes(vec![2; 16])),
        m(2, Cbor::Bytes(vec![3; 16])),
        m(3, Cbor::Uint(0)),
        m(4, Cbor::Bytes(vec![4; 32])),
        m(5, Cbor::Bytes(vec![5; 32])),
    ]))
    .unwrap()
}

#[test]
fn info_reports_abi_runtime_and_api() {
    let Cbor::Map(m) = cbor::decode(&info()).unwrap() else {
        panic!("map")
    };
    assert_eq!(m[0], (Cbor::Uint(0), Cbor::Uint(ABI_MAJOR)));
    assert!(matches!(&m[1].1, Cbor::Text(_)));
}

#[test]
fn open_validates_the_config() {
    assert!(Runtime::open(&config(), host()).is_ok());
    let bad = cbor::encode(&Cbor::Map(vec![(Cbor::Uint(0), Cbor::Bytes(vec![1; 3]))])).unwrap();
    assert!(Runtime::open(&bad, host()).is_err());
    assert!(Runtime::open(&[0xff], host()).is_err());
}

/// The generic runtime has no trust anchors: a synced (or synced-by-default)
/// config, or a local-only one carrying synced trust choices, is refused before
/// any key is used (trust-shape validation; synced app collections open through `app`).
#[test]
fn generic_open_refuses_a_synced_trust_shape() {
    let Cbor::Map(base) = cbor::decode(&config()).unwrap() else {
        unreachable!()
    };
    let mut synced = base.clone();
    synced[3].1 = Cbor::Uint(1);
    let mut default_synced = base.clone();
    default_synced.remove(3);
    let mut local_e2e = base;
    local_e2e.push((Cbor::Uint(6), Cbor::Bool(true)));
    for m in [synced, default_synced, local_e2e] {
        match Runtime::open(&cbor::encode(&Cbor::Map(m)).unwrap(), host()) {
            Err(err) => assert!(err.0.starts_with("host trust:"), "{}", err.0),
            Ok(_) => panic!("a synced trust shape opened"),
        }
    }
}

#[test]
fn trusted_profiles_are_per_instance_and_selected_before_serving() {
    use mdbn_replica::QueryExecutionProfile::{Desktop, MemoryConstrained};
    let default = Runtime::open(&config(), host()).unwrap();
    let desktop = Runtime::open_with_query_profile(&config(), host(), Desktop).unwrap();
    let constrained =
        Runtime::open_with_query_profile(&config(), host(), MemoryConstrained).unwrap();
    assert_eq!(default.query_execution_profile(), MemoryConstrained);
    assert_eq!(desktop.query_execution_profile(), Desktop);
    assert_eq!(constrained.query_execution_profile(), MemoryConstrained);
    assert_eq!(
        default
            .query_execution_profile()
            .fallback_source_limits()
            .unwrap()
            .records,
        1000
    );
}

#[test]
fn consuming_bootstrap_wipes_success_refusal_and_unknown_tags() {
    use mdbn_replica::QueryExecutionProfile::{Desktop, MemoryConstrained};
    for (tag, profile) in [(0, MemoryConstrained), (1, Desktop)] {
        let mut input = config();
        let runtime = Runtime::open_consuming(&mut input, host(), tag).unwrap();
        assert!(input.iter().all(|b| *b == 0));
        assert_eq!(runtime.query_execution_profile(), profile);
    }
    for tag in [2, u32::MAX] {
        let mut input = config();
        assert_eq!(
            Runtime::open_consuming(&mut input, host(), tag)
                .unwrap_err()
                .0,
            "unknown query execution profile"
        );
        assert!(input.iter().all(|b| *b == 0));
    }
    let mut trailing = config();
    trailing.push(0);
    for mut input in [
        vec![0xff],
        cbor::encode(&Cbor::Map(vec![])).unwrap(),
        trailing,
    ] {
        assert!(Runtime::open_consuming(&mut input, host(), 1).is_err());
        assert!(input.iter().all(|b| *b == 0));
    }
}

#[test]
fn hello_answers_with_a_response_frame() {
    let mut rt = Runtime::open(&config(), host()).unwrap();
    let hello = ClientFrame::Request(ClientRequest {
        id: 0,
        method: "hello".into(),
        params: HelloParams {
            versions: vec![Version { major: 1, minor: 0 }],
            client_name: "t".into(),
            client_version: "0".into(),
            features: None,
            timezone: None,
        }
        .to_cbor(),
    })
    .to_bytes()
    .unwrap();
    let (session, resp) = rt.hello(None, &hello);
    match ClientFrame::from_cbor(&cbor::decode(&resp).unwrap()).unwrap() {
        // Today the replica answers hello with `not_implemented`; once it opens
        // sessions this is a result and `session` is non-zero.
        ClientFrame::Response(r) => {
            assert_eq!(r.id, 0);
            assert_eq!(session == 0, r.problem.is_some());
        }
        other => panic!("{other:?}"),
    }
    // Frames for an unknown session are ignored, and polling is empty.
    rt.frame(42, &[0xa0]);
    assert_eq!(rt.poll(), Vec::<Out>::new());
    let polled = cbor::decode(&rt.poll_encoded()).unwrap();
    assert_eq!(polled, Cbor::Array(vec![]));
}

#[test]
fn contract_query_frame_requires_exact_version_one_envelope() {
    let mut rt = Runtime::open(&config(), host()).unwrap();
    let request = |id, method: &str, params| {
        ClientFrame::Request(ClientRequest {
            id,
            method: method.into(),
            params,
        })
        .to_bytes()
        .unwrap()
    };
    let hello = request(
        0,
        "hello",
        HelloParams {
            versions: vec![Version { major: 1, minor: 0 }],
            client_name: "contract-frames".into(),
            client_version: "1".into(),
            features: None,
            timezone: None,
        }
        .to_cbor(),
    );
    let (session, response) = rt.hello(None, &hello);
    let ClientFrame::Response(response) =
        ClientFrame::from_cbor(&cbor::decode(&response).unwrap()).unwrap()
    else {
        panic!("response")
    };
    assert!(session != 0 && response.problem.is_none());
    rt.poll();
    let base = vec![
        (Cbor::Uint(0), Cbor::Uint(1)),
        (Cbor::Uint(1), Cbor::Text("mdbase.person".into())),
        (Cbor::Uint(2), Cbor::Text("2.0.0".into())),
    ];
    let mut wrong_version = base.clone();
    wrong_version[0].1 = Cbor::Uint(2);
    let mut extra = base.clone();
    extra.push((Cbor::Uint(7), Cbor::Bool(true)));
    let mut invalid_where = base.clone();
    invalid_where.push((Cbor::Uint(5), Cbor::Bool(true)));
    let mut invalid_order = base.clone();
    invalid_order.push((Cbor::Uint(6), Cbor::Bool(true)));
    let mut invalid_limit = base.clone();
    invalid_limit.push((Cbor::Uint(3), Cbor::Uint(1001)));
    let mut invalid_cursor = base.clone();
    invalid_cursor.push((Cbor::Uint(4), Cbor::Uint(7)));
    let mut missing_version = base.clone();
    missing_version.remove(0);
    for (index, params) in [
        wrong_version,
        extra,
        invalid_where,
        invalid_order,
        invalid_limit,
        invalid_cursor,
        missing_version,
    ]
    .into_iter()
    .enumerate()
    {
        rt.frame(
            session,
            &request(index as u64 + 1, "query_contract_v1", Cbor::Map(params)),
        );
        let responses: Vec<_> = rt
            .poll()
            .into_iter()
            .filter_map(|out| {
                let Out::Frame(s, bytes) = out else {
                    return None;
                };
                assert_eq!(s, session);
                match ClientFrame::from_cbor(&cbor::decode(&bytes).unwrap()).unwrap() {
                    ClientFrame::Response(r) => Some(r),
                    _ => None,
                }
            })
            .collect();
        assert_eq!(responses.len(), 1);
        assert!(responses[0].result.is_none());
        assert_eq!(
            responses[0].problem.as_ref().unwrap().code,
            "invalid_request"
        );
    }
    rt.frame(session, &request(99, "query_contract_v1", Cbor::Map(base)));
    let responses: Vec<_> = rt
        .poll()
        .into_iter()
        .filter_map(|out| {
            let Out::Frame(_, bytes) = out else {
                return None;
            };
            match ClientFrame::from_cbor(&cbor::decode(&bytes).unwrap()).unwrap() {
                ClientFrame::Response(r) => Some(r),
                _ => None,
            }
        })
        .collect();
    assert_eq!(responses.len(), 1);
    assert_eq!(
        responses[0].problem.as_ref().unwrap().reason.as_deref(),
        Some("data_contract_not_found")
    );
}

#[test]
fn wipe_zeroes_key_material() {
    let mut b = vec![7u8; 32];
    mdbn_wasm::runtime::wipe(&mut b);
    assert!(b.iter().all(|x| *x == 0));
}

#[test]
fn host_frame_submit_external_preserves_lifecycle_fields() {
    use mdbn_wire::client::{HelloResult, Include, Receipt, ReceiptState, SubmitParams};
    use mdbn_wire::common::{B16, Text};
    use mdbn_wire::intent::{Create, DocVersion, Document, Op, ResourcePut, Source};

    let mut rt = Runtime::open(&config(), host()).unwrap();
    let req = |id, method: &str, params| {
        ClientFrame::Request(ClientRequest {
            id,
            method: method.into(),
            params,
        })
        .to_bytes()
        .unwrap()
    };
    let hello = req(
        0,
        "hello",
        HelloParams {
            versions: vec![Version { major: 1, minor: 4 }],
            client_name: "obsidian-sync".into(),
            client_version: "1".into(),
            features: Some(vec!["submit-external-source-v1".into()]),
            timezone: Some("UTC".into()),
        }
        .to_cbor(),
    );
    let (session, resp) = rt.hello(None, &hello);
    assert_ne!(session, 0);
    let ClientFrame::Response(resp) =
        ClientFrame::from_cbor(&cbor::decode(&resp).unwrap()).unwrap()
    else {
        panic!("expected hello response");
    };
    let hello_res = HelloResult::from_cbor(resp.result.as_ref().unwrap()).unwrap();
    assert!(
        hello_res
            .features
            .iter()
            .any(|f| f == "submit-external-source-v1")
    );
    rt.poll();

    let submit_and_receipt = |rt: &mut Runtime, id: u64, params: SubmitParams| -> Receipt {
        rt.frame(session, &req(id, "submit", params.to_cbor()));
        let frame = rt
            .poll()
            .into_iter()
            .find_map(|out| {
                let Out::Frame(s, bytes) = out else {
                    return None;
                };
                assert_eq!(s, session);
                match ClientFrame::from_cbor(&cbor::decode(&bytes).unwrap()).unwrap() {
                    ClientFrame::Response(r) if r.id == id => Some(r),
                    _ => None,
                }
            })
            .expect("submit response");
        assert!(frame.problem.is_none(), "{:?}", frame.problem);
        let Cbor::Array(mut receipts) = frame.result.unwrap() else {
            panic!("receipts array");
        };
        Receipt::from_cbor(&receipts.remove(0)).unwrap()
    };

    let task_type = "---\nkind: mdbase.type\nname: task\nmatch:\n  path_glob: \"tasks/**/*.md\"\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      id: { type: string }\n      title: { type: string }\n      dateCreated: { type: string }\n      dateModified: { type: string }\nlifecycle:\n  on_create:\n    set:\n      id: { uuid: true }\n      dateCreated: { now: true }\n      dateModified: { now: true }\n  on_update:\n    set:\n      dateModified: { now: true }\n---\n";
    let r = submit_and_receipt(
        &mut rt,
        1,
        SubmitParams {
            ops: vec![Op::ResourcePut(ResourcePut {
                path: "_types/task.md".into(),
                doc: Text::Inline(task_type.into()),
                base_revision: None,
                must_not_exist: None,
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
    );
    assert_eq!(r.state, ReceiptState::Pending, "{:?}", r.problem);
    rt.tick(1_791_100_000_000);
    rt.poll();

    let on_disk = "---\nid: disk-id-1\ntitle: Existing note\ndateCreated: \"2022-07-04T09:00:00.000Z\"\ndateModified: \"2023-08-05T10:00:00.000Z\"\n---\nDisk body\n";
    let ext = submit_and_receipt(
        &mut rt,
        2,
        SubmitParams {
            ops: vec![Op::Document(Document {
                id: B16([0x31; 16]),
                base: None,
                new: Some(DocVersion {
                    path: "tasks/existing.md".into(),
                    doc: Text::Inline(on_disk.into()),
                }),
                if_revision: None,
            })],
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
            validation: None,
            source: Some(Source::External),
            room: None,
        },
    );
    assert_eq!(ext.state, ReceiptState::Pending, "{:?}", ext.problem);
    assert_eq!(
        ext.records.as_ref().unwrap()[0].document.as_deref(),
        Some(on_disk)
    );
    rt.tick(1_791_100_000_001);
    rt.poll();

    let api = submit_and_receipt(
        &mut rt,
        3,
        SubmitParams {
            ops: vec![Op::Create(Create {
                id: B16([0x32; 16]),
                path: Some("tasks/new-api.md".into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline(on_disk.into())),
            })],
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
            validation: None,
            source: None,
            room: None,
        },
    );
    assert_eq!(api.state, ReceiptState::Pending, "{:?}", api.problem);
    let api_doc = api.records.as_ref().unwrap()[0]
        .document
        .as_deref()
        .unwrap();
    assert!(!api_doc.contains("disk-id-1"), "{api_doc}");
    assert!(!api_doc.contains("2022-07-04"), "{api_doc}");
    rt.tick(1_791_100_000_002);
    rt.poll();
}
