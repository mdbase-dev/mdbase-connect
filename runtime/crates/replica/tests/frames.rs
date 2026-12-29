//! The frame layer against a scripted `ClientApi`: dispatch, problems, pushes,
//! `wait: confirmed`, `await` with timeout, `cancel`, and fence callbacks.

use mdbn_replica::api::*;
use mdbn_replica::frames::Frames;
use mdbn_wire::cbor::{self, Cbor};
use mdbn_wire::client::*;
use mdbn_wire::common::{B16, B32, DataMap, Hash, Uuid, Value};
use mdbn_wire::intent::{FileInclusion, MediaClass};
use mdbn_wire::policy::Role;
use mdbn_wire::schema::Wire;

fn uuid(n: u8) -> Uuid {
    B16([n; 16])
}

#[test]
fn file_commit_deadline_never_fabricates_receipt_and_terminal_error_wins() {
    for terminal in [false, true] {
        let (mut api, mut frames, session) = open();
        api.file_pending = true;
        frames.tick(&mut api, 0);
        frames.on_frame(
            &mut api,
            session,
            &request(1, "commit_upload", smap(vec![(0, uuid(8).to_cbor())])),
        );
        assert!(frames_out(&mut frames).is_empty());
        if terminal {
            api.file_error = Some(ErrorCode::QuotaExceeded);
        }
        frames.tick(&mut api, mdbn_replica::frames::MAX_HOLD_MS);
        let out = frames_out(&mut frames);
        assert_eq!(out.len(), 1);
        let r = response(&out[0]);
        assert_eq!(r.id, 1);
        assert!(r.result.is_none());
        let problem = r.problem.as_ref().unwrap();
        if terminal {
            assert_eq!(problem.code, "quota_exceeded");
        } else {
            assert_eq!(
                problem.reason.as_deref(),
                Some("file_upload_outcome_unknown")
            );
        }
    }
}

#[test]
fn file_fragment_holds_have_one_four_mib_budget_and_scoped_cancel() {
    let (mut api, mut frames, session) = open();
    api.file_pending = true;
    for id in 1..=5 {
        frames.on_frame(
            &mut api,
            session,
            &request(
                id,
                "upload_chunk",
                UploadChunkParams {
                    transfer: uuid(8),
                    index: id - 1,
                    bytes: mdbn_wire::common::Bytes(vec![0x41; 1 << 20]),
                }
                .to_cbor(),
            ),
        );
    }
    let out = frames_out(&mut frames);
    assert_eq!(out.len(), 1);
    assert_eq!(response(&out[0]).id, 5);
    assert_eq!(
        response(&out[0])
            .problem
            .as_ref()
            .unwrap()
            .reason
            .as_deref(),
        Some("file_upload_backpressure")
    );
    frames.on_frame(
        &mut api,
        session,
        &request(99, "cancel", smap(vec![(0, Cbor::Uint(2))])),
    );
    let out = frames_out(&mut frames);
    assert!(out.iter().any(|f| {
        response(f).id == 2
            && response(f)
                .problem
                .as_ref()
                .is_some_and(|p| p.code == "cancelled")
    }));
    api.file_pending = false;
    frames.pump(&mut api);
    let ids: Vec<_> = frames_out(&mut frames)
        .iter()
        .map(|f| response(f).id)
        .collect();
    assert_eq!(ids, vec![1, 3, 4]);
}

#[test]
fn closing_file_rpc_drops_held_requests_without_late_answers() {
    let (mut api, mut frames, session) = open();
    api.file_pending = true;
    frames.on_frame(
        &mut api,
        session,
        &request(1, "commit_upload", smap(vec![(0, uuid(8).to_cbor())])),
    );
    assert!(frames_out(&mut frames).is_empty());
    frames.close(&mut api, session);
    api.file_error = Some(ErrorCode::QuotaExceeded);
    frames.pump(&mut api);
    assert!(frames_out(&mut frames).is_empty());
    assert_eq!(api.closed, vec![session]);
}

#[test]
fn bounded_file_chunk_encoder_preserves_existing_wire_bytes() {
    for count in [0, 1, 1 << 20] {
        let chunk = FileChunk {
            stream: (1 << 53) - 1,
            offset: u64::MAX - count as u64,
            bytes: mdbn_wire::common::Bytes(vec![0x65; count]),
            last: true,
        };
        let standard = ClientFrame::Push(ClientPush {
            kind: "file_chunk".into(),
            payload: chunk.to_cbor(),
        })
        .to_bytes()
        .unwrap();
        assert_eq!(mdbn_replica::frames::file_chunk_push(chunk), standard);
    }
}

#[test]
fn hosted_file_request_codec_preserves_ids_and_refuses_bad_ranges() {
    use mdbn_replica::frames::{FileReadRequest, file_read_request};
    let req = |method: &str, params: Cbor| {
        ClientFrame::Request(ClientRequest {
            id: 42,
            method: method.into(),
            params,
        })
        .to_bytes()
        .unwrap()
    };
    let frame = req(
        "read_file",
        Cbor::Map(vec![
            (Cbor::Uint(0), uuid(2).to_cbor()),
            (
                Cbor::Uint(1),
                Cbor::Array(vec![Cbor::Uint(4), Cbor::Uint(5)]),
            ),
        ]),
    );
    let (id, parsed) = file_read_request(&frame).unwrap();
    assert_eq!(id, 42);
    assert!(matches!(
        parsed.unwrap(),
        FileReadRequest::Read {
            target: Target::Id(_),
            range: Some((4, 5)),
            revision: None
        }
    ));
    let frame = req(
        "read_file",
        Cbor::Map(vec![
            (Cbor::Uint(0), uuid(2).to_cbor()),
            (Cbor::Uint(1), Cbor::Array(vec![Cbor::Uint(4)])),
        ]),
    );
    let (id, parsed) = file_read_request(&frame).unwrap();
    assert_eq!(id, 42);
    assert!(parsed.is_err());
    assert!(file_read_request(&req("status", Cbor::Null)).is_none());
}

fn status() -> SyncStatus {
    SyncStatus {
        grant: None,
        resyncing: None,
        confirmed_head: None,
        mode: SyncMode::Synced,
        confirmed_through: 7,
        head_known: 7,
        pending: 0,
        oldest_pending: None,
        holds: 0,
        unresolved: 0,
        connection: Connection::Online,
        installing: None,
        incidents: vec![],
    }
}

fn record(id: Uuid) -> RecordView {
    RecordView {
        id,
        path: "a.md".into(),
        revision: B32([1; 32]),
        frontmatter: DataMap(vec![("status".into(), Value::Text("open".into()))]),
        effective: None,
        body: None,
        document: None,
        types: vec!["task".into()],
        state: RecordState {
            state: Confirmation::Confirmed,
            confirmed_seq: 7,
            hold: None,
            unresolved: None,
        },
        diagnostics: None,
        values: None,
        mtime: None,
    }
}

fn pending(m: Uuid) -> Receipt {
    Receipt {
        relocated_from: None,
        mutation: m,
        state: ReceiptState::Pending,
        seq: None,
        status: None,
        conflicts: None,
        records: None,
        problem: None,
        published: None,
    }
}

/// A scripted replica: answers a few methods, queues pushes the test asks for.
#[derive(Default)]
struct Mock {
    resolved: Vec<(Uuid, Option<Hash>)>,
    pushes: Vec<(SessionId, Push)>,
    receipts: Vec<Receipt>,
    submit_receipts: Option<Vec<Receipt>>,
    fence_callback: Option<(SessionId, CallbackId)>,
    fence_results: Vec<(CallbackId, FenceResult)>,
    closed: Vec<SessionId>,
    next_session: u64,
    describe_empty: bool,
    query_calls: Vec<(Value, Include)>,
    resource_calls: Vec<ListResources>,
    backlinks_calls: Vec<Backlinks>,
    resolve_links_calls: Vec<ResolveLinks>,
    file_pending: bool,
    file_error: Option<ErrorCode>,
    validation_rows: Option<Vec<RecordValidation>>,
    validation_calls: Vec<Validate>,
    room_calls: Vec<(&'static str, Uuid, Vec<u8>)>,
}

fn nyi<T>() -> ApiResult<T> {
    Err(ErrorCode::Unavailable.err_with_reason("not_implemented", "mock"))
}

impl ClientApi for Mock {
    fn hello(&mut self, auth: SessionAuth, p: HelloParams) -> ApiResult<(SessionId, HelloResult)> {
        if p.client_name == "refused" {
            return Err(ErrorCode::Forbidden.err("no"));
        }
        self.next_session += 1;
        let grant = match auth {
            SessionAuth::Host | SessionAuth::LocalWeb(_) => None,
            SessionAuth::Grant { grant, .. } => Some(grant),
        };
        Ok((
            SessionId(self.next_session),
            HelloResult {
                version: p.versions[0],
                runtime_version: "test".into(),
                sem: mdbn_wire::common::Version { major: 1, minor: 0 },
                collection: uuid(9),
                grant: GrantInfo {
                    grant,
                    capabilities: vec!["collection.read".into()],
                    role: Role::Owner,
                    file_folders: None,
                },
                status: status(),
                features: vec![],
                head_witness: None,
            },
        ))
    }
    fn close(&mut self, s: SessionId) {
        self.closed.push(s);
    }
    fn new_type_file(&mut self, _: SessionId, source: String) -> ApiResult<NewTypeFile> {
        Ok(NewTypeFile {
            name: source.clone(),
            path: format!("_types/{source}.md"),
        })
    }
    fn map_contract_write(
        &mut self,
        _: SessionId,
        r: ContractWriteRequest,
    ) -> ApiResult<ContractWritePlan> {
        let Value::Map(fields) = r.fields else {
            unreachable!()
        };
        Ok(ContractWritePlan {
            type_name: format!(
                "{}@{}{}",
                r.selection.contract,
                r.selection.version,
                if r.promote { "+promote" } else { "" }
            ),
            patch: DataMap(fields),
            unset: r.unset,
            base: vec![],
            contract_digest: B32([1; 32]),
            implementation_digest: B32([2; 32]),
            record: match r.target {
                Some(Target::Path(p)) => Some((B16([3; 16]), p, B32([4; 32]))),
                _ => None,
            },
        })
    }
    fn describe_definitions(&mut self, s: SessionId) -> ApiResult<Describe> {
        let mut d = self.describe(s)?;
        for t in &mut d.types {
            t.version = Some(2);
            t.revision = Some(B32([0x11; 32]));
            t.definition = Some(Value::Map(vec![(
                "name".into(),
                Value::Text(t.name.clone()),
            )]));
            t.schema = Some(Value::Map(vec![]));
            t.implements[0].digest = Some(B32([0x22; 32]));
        }
        d.contracts[0].schemas = Some(DataMap(vec![("record_schema".into(), Value::Bool(true))]));
        Ok(d)
    }
    fn describe(&mut self, _: SessionId) -> ApiResult<Describe> {
        Ok(Describe {
            spec_version: "0.3.0-rc.5".into(),
            types: if self.describe_empty {
                vec![]
            } else {
                vec![TypeSummary {
                    name: "task".into(),
                    path: "_types/task.md".into(),
                    implements: vec![ContractImplementation {
                        contract: "acme.task".into(),
                        version: "1.2.0".into(),
                        fields: mdbn_wire::common::DataMap(vec![(
                            "/done".into(),
                            "/completed".into(),
                        )]),
                        binding: Some(Value::Map(vec![(
                            "workspace".into(),
                            Value::Text("personal".into()),
                        )])),
                        digest: None,
                    }],
                    version: None,
                    revision: None,
                    definition: None,
                    schema: None,
                }]
            },
            settings: Value::Map(vec![]),
            inclusion: FileInclusion {
                include: vec![MediaClass::Image],
                exclude: None,
                max_size: None,
            },
            issues: vec![],
            contracts: if self.describe_empty {
                vec![]
            } else {
                vec![ContractSummary {
                    id: "acme.task".into(),
                    version: "1.2.0".into(),
                    path: "_contracts/task.md".into(),
                    digest: mdbn_wire::common::B32([0x55; 32]),
                    contract_type: "record".into(),
                    implemented_by: vec!["task".into()],
                    schemas: None,
                }]
            },
        })
    }
    fn get_resource(&mut self, _: SessionId, path: String) -> ApiResult<ResourceView> {
        Ok(ResourceView {
            path,
            revision: B32([8; 32]),
            size: 3,
            confirmed: true,
            text: "abc".into(),
        })
    }
    fn list_resources(&mut self, _: SessionId, params: ListResources) -> ApiResult<ResourceList> {
        self.resource_calls.push(params.clone());
        Ok(ResourceList {
            resources: vec![ResourceListEntry {
                path: "_types/task.md".into(),
                revision: B32([8; 32]),
                size: 3,
                confirmed: true,
                text: params.text.unwrap_or(false).then(|| "abc".into()),
            }],
            complete: true,
            cursor: None,
        })
    }
    fn get(&mut self, _: SessionId, t: Target, _: Include) -> ApiResult<RecordView> {
        match t {
            Target::Id(id) => Ok(record(id)),
            Target::Path(_) => Err(ErrorCode::NotFound.err("no such record")),
        }
    }
    fn backlinks(&mut self, _: SessionId, request: Backlinks) -> ApiResult<BacklinksResult> {
        self.backlinks_calls.push(request);
        nyi()
    }
    fn resolve_links(
        &mut self,
        _: SessionId,
        request: ResolveLinks,
    ) -> ApiResult<ResolveLinksResult> {
        self.resolve_links_calls.push(request);
        nyi()
    }
    fn query(&mut self, _: SessionId, query: Value, include: Include) -> ApiResult<QueryResult> {
        self.query_calls.push((query, include));
        nyi()
    }
    fn subscribe(&mut self, s: SessionId, _: Value, _: Include) -> ApiResult<u64> {
        self.pushes.push((
            s,
            Push::QueryUpdate(QueryUpdate {
                sub: 3,
                kind: UpdateKind::Snapshot,
                added: Some(vec![record(uuid(2))]),
                changed: None,
                removed: None,
                order: None,
                complete: true,
                as_of: 1,
                metadata: None,
            }),
        ));
        Ok(3)
    }
    fn unsubscribe(&mut self, _: SessionId, _: u64) -> ApiResult<()> {
        Ok(())
    }
    fn changes(
        &mut self,
        _: SessionId,
        _: Option<String>,
        _: Option<u32>,
        _: bool,
    ) -> ApiResult<ChangesResult> {
        nyi()
    }
    fn validate(&mut self, _: SessionId, scope: Validate) -> ApiResult<Vec<RecordValidation>> {
        self.validation_calls.push(scope);
        self.validation_rows
            .take()
            .ok_or_else(|| ErrorCode::Unavailable.err_with_reason("not_implemented", "mock"))
    }
    fn submit(&mut self, _: SessionId, p: SubmitParams) -> ApiResult<Vec<Receipt>> {
        let rs = self
            .submit_receipts
            .take()
            .unwrap_or_else(|| vec![pending(p.mutation_id.unwrap_or(uuid(5)))]);
        self.receipts.extend(rs.iter().cloned());
        Ok(rs)
    }
    fn receipt(&mut self, _: SessionId, m: Uuid) -> ApiResult<Receipt> {
        self.receipts
            .iter()
            .rev()
            .find(|r| r.mutation == m)
            .cloned()
            .ok_or_else(|| ErrorCode::NotFound.err("no such mutation"))
    }
    fn status(&mut self, _: SessionId) -> ApiResult<SyncStatus> {
        Ok(status())
    }
    fn subscribe_status(&mut self, _: SessionId) -> ApiResult<()> {
        Ok(())
    }
    fn list_holds(&mut self, _: SessionId) -> ApiResult<Vec<Hold>> {
        Ok(vec![])
    }
    fn subscribe_holds(&mut self, _: SessionId) -> ApiResult<()> {
        Ok(())
    }
    fn resolve_hold_if(
        &mut self,
        _: SessionId,
        id: Uuid,
        _: HoldResolution,
        expected: Option<Hash>,
    ) -> ApiResult<Receipt> {
        self.resolved.push((id, expected));
        Ok(pending(id))
    }
    fn list_conflicts(&mut self, _: SessionId, _: Option<Uuid>) -> ApiResult<Vec<ConflictEntry>> {
        Ok(vec![])
    }
    fn subscribe_conflicts(&mut self, _: SessionId) -> ApiResult<()> {
        Ok(())
    }
    fn pending_devices(&mut self, _: SessionId) -> ApiResult<Vec<PendingDevice>> {
        nyi()
    }
    fn approve_device(&mut self, _: SessionId, _: Uuid, _: String) -> ApiResult<()> {
        nyi()
    }
    fn reject_device(&mut self, _: SessionId, _: Uuid) -> ApiResult<()> {
        nyi()
    }
    fn pending_grants(&mut self, _: SessionId) -> ApiResult<Vec<PendingGrant>> {
        nyi()
    }
    fn approve_grant(
        &mut self,
        _: SessionId,
        _: Uuid,
        _: Vec<String>,
        _: Option<Vec<String>>,
    ) -> ApiResult<()> {
        nyi()
    }
    fn list_files(&mut self, _: SessionId, _: ListFiles) -> ApiResult<FileList> {
        nyi()
    }
    fn get_file(&mut self, _: SessionId, _: Target) -> ApiResult<FileView> {
        nyi()
    }
    fn open_upload(&mut self, _: SessionId, _: OpenUploadParams) -> ApiResult<OpenUploadResult> {
        nyi()
    }
    fn upload_chunk(&mut self, _: SessionId, _: UploadChunkParams) -> ApiResult<u64> {
        if let Some(code) = self.file_error {
            return Err(code.err("native terminal file error"));
        }
        if self.file_pending {
            return Err(ErrorCode::Unavailable
                .err_with_reason("file_upload_pending", "native upload pending"));
        }
        Ok(31)
    }
    fn commit_upload(&mut self, _: SessionId, _: Uuid) -> ApiResult<Receipt> {
        if let Some(code) = self.file_error {
            return Err(code.err("native terminal file error"));
        }
        if self.file_pending {
            return Err(ErrorCode::Unavailable
                .err_with_reason("file_upload_pending", "native upload pending"));
        }
        self.receipts
            .first()
            .cloned()
            .ok_or_else(|| ErrorCode::NotFound.err("no actual native receipt"))
    }
    fn abort_upload(&mut self, _: SessionId, _: Uuid) -> ApiResult<()> {
        nyi()
    }
    fn read_file(
        &mut self,
        _: SessionId,
        _: Target,
        _: Option<(u64, u64)>,
        _: Option<Hash>,
    ) -> ApiResult<(StreamId, FileView)> {
        nyi()
    }
    fn ack_chunks(&mut self, _: SessionId, _: StreamId, _: u64) -> ApiResult<()> {
        nyi()
    }
    fn cancel_stream(&mut self, _: SessionId, _: StreamId) -> ApiResult<()> {
        nyi()
    }
    fn fetch_file(&mut self, _: SessionId, _: Uuid) -> ApiResult<()> {
        nyi()
    }
    fn evict_file(&mut self, _: SessionId, _: Uuid) -> ApiResult<()> {
        nyi()
    }
    fn get_materialization(&mut self, _: SessionId) -> ApiResult<Materialization> {
        nyi()
    }
    fn set_materialization(&mut self, _: SessionId, _: Materialization) -> ApiResult<()> {
        nyi()
    }
    fn presence_join(&mut self, _: SessionId, _: Uuid, _: Value) -> ApiResult<()> {
        Ok(())
    }
    fn presence_update(&mut self, _: SessionId, _: Uuid, _: Value) -> ApiResult<()> {
        Ok(())
    }
    fn presence_leave(&mut self, _: SessionId, _: Uuid) -> ApiResult<()> {
        Ok(())
    }
    fn subscribe_presence(&mut self, _: SessionId, _: Uuid) -> ApiResult<()> {
        Ok(())
    }
    fn unsubscribe_presence(&mut self, _: SessionId, _: Uuid) -> ApiResult<()> {
        Ok(())
    }
    fn room_join(&mut self, _: SessionId, record: Uuid) -> ApiResult<RoomJoinResult> {
        self.room_calls.push(("join", record, Vec::new()));
        Ok(RoomJoinResult {
            member: mdbn_wire::common::Bytes(vec![1; 32]),
            writer: true,
            head: RoomHead {
                seq: 41,
                revision: B32([2; 32]),
                body: "Hello\n".into(),
            },
            members: vec![RoomMember {
                id: mdbn_wire::common::Bytes(vec![3; 16]),
                writer: false,
            }],
            link: true,
        })
    }
    fn room_send(&mut self, _: SessionId, record: Uuid, frame: Vec<u8>) -> ApiResult<()> {
        self.room_calls.push(("send", record, frame));
        Ok(())
    }
    fn room_leave(&mut self, _: SessionId, record: Uuid) -> ApiResult<()> {
        self.room_calls.push(("leave", record, Vec::new()));
        Ok(())
    }
    fn fence_report(&mut self, s: SessionId, editors: Vec<FenceEditor>) -> ApiResult<()> {
        // Ask the client to apply an edit to the first open file.
        if let Some(e) = editors.first() {
            self.fence_callback = Some((s, CallbackId(77)));
            self.pushes.push((
                s,
                Push::FenceApply {
                    id: CallbackId(77),
                    apply: FenceApply {
                        path: e.path.clone(),
                        base: e.buffer,
                        edits: vec![(0, 0, "x".into())],
                        expected: B32([3; 32]),
                    },
                },
            ));
        }
        Ok(())
    }
    fn fence_result(&mut self, s: SessionId, id: CallbackId, r: FenceResult) -> ApiResult<()> {
        if self.fence_callback != Some((s, id)) {
            return Err(ErrorCode::InvalidRequest.err("unknown callback"));
        }
        self.fence_callback = None;
        self.fence_results.push((id, r));
        Ok(())
    }
    fn take_pushes(&mut self) -> Vec<(SessionId, Push)> {
        std::mem::take(&mut self.pushes)
    }
}

fn smap(e: Vec<(u64, Cbor)>) -> Cbor {
    Cbor::Map(e.into_iter().map(|(k, v)| (Cbor::Uint(k), v)).collect())
}

fn request(id: u64, method: &str, params: Cbor) -> Vec<u8> {
    ClientFrame::Request(ClientRequest {
        id,
        method: method.into(),
        params,
    })
    .to_bytes()
    .unwrap()
}

fn frames_out(f: &mut Frames) -> Vec<ClientFrame> {
    f.take_outgoing()
        .into_iter()
        .map(|(_, b)| ClientFrame::from_cbor(&cbor::decode(&b).unwrap()).unwrap())
        .collect()
}

fn open() -> (Mock, Frames, SessionId) {
    let mut api = Mock::default();
    let mut f = Frames::new();
    let session = open_session(&mut api, &mut f, SessionAuth::Host);
    (api, f, session)
}

fn open_session(api: &mut Mock, f: &mut Frames, auth: SessionAuth) -> SessionId {
    let hello = HelloParams {
        versions: vec![mdbn_wire::common::Version { major: 1, minor: 0 }],
        client_name: "t".into(),
        client_version: "0".into(),
        features: None,
        timezone: None,
    };
    let out = f.hello(api, auth, &request(0, "hello", hello.to_cbor()));
    let s = out.session.expect("session");
    match ClientFrame::from_cbor(&cbor::decode(&out.response).unwrap()).unwrap() {
        ClientFrame::Response(r) => {
            assert_eq!(r.id, 0);
            let h = HelloResult::from_cbor(&r.result.unwrap()).unwrap();
            assert_eq!(h.collection, uuid(9));
        }
        other => panic!("{other:?}"),
    }
    s
}

fn response(fr: &ClientFrame) -> &ClientResponse {
    match fr {
        ClientFrame::Response(r) => r,
        other => panic!("expected a response, got {other:?}"),
    }
}

#[test]
fn validation_frame_preserves_actual_witness_and_core_diagnostic_fields() {
    let (mut api, mut f, s) = open();
    let mut issue = mdbn_core::validate::Issue::new(
        "schema_type",
        mdbn_core::validate::Severity::Warning,
        mdbn_core::validate::Tier::SingleRecord,
        "Expected boolean",
    )
    .at("/done")
    .with_type("Task");
    issue.details = Some(mdbn_core::value::Value::string("real core detail"));
    let revision = mdbn_wire::hash::sha256(b"document");
    api.validation_rows = Some(vec![RecordValidation {
        id: uuid(2),
        path: "tasks/a.md".into(),
        revision,
        issues: vec![issue],
    }]);
    f.on_frame(
        &mut api,
        s,
        &request(
            1,
            "validate",
            smap(vec![(
                0,
                Cbor::Array(vec![uuid(2).to_cbor(), Cbor::Text("tasks/a.md".into())]),
            )]),
        ),
    );
    let frames = frames_out(&mut f);
    assert_eq!(
        api.validation_calls,
        vec![Validate::Targets(vec![
            Target::Id(uuid(2)),
            Target::Path("tasks/a.md".into())
        ])]
    );
    let expected = smap(vec![
        (0, uuid(2).to_cbor()),
        (
            1,
            Cbor::Array(vec![smap(vec![
                (0, Cbor::Text("schema_type".into())),
                (1, Severity::Warning.to_cbor()),
                (2, Cbor::Text("Expected boolean".into())),
                (3, Value::Text("real core detail".into()).to_cbor()),
                (4, Cbor::Text("/done".into())),
                (5, Cbor::Text("Task".into())),
                (6, Cbor::Text("single_record".into())),
            ])]),
        ),
        (2, Cbor::Text("tasks/a.md".into())),
        (3, revision.to_cbor()),
    ]);
    assert_eq!(
        response(&frames[0]).result,
        Some(Cbor::Array(vec![expected]))
    );
}

#[test]
fn validation_frame_refuses_malformed_and_overbound_targets_before_api_dispatch() {
    for params in [
        smap(vec![(0, Cbor::Array(vec![uuid(2).to_cbor(); 1001]))]),
        smap(vec![(0, Cbor::Bool(true))]),
        smap(vec![(1, Cbor::Array(vec![]))]),
        smap(vec![(2, Cbor::Null)]),
        smap(vec![(1, smap(vec![(1, Cbor::Null)]))]),
        smap(vec![(0, Cbor::Array(vec![])), (1, Cbor::Map(vec![]))]),
    ] {
        let (mut api, mut f, s) = open();
        f.on_frame(&mut api, s, &request(1, "validate", params));
        let frames = frames_out(&mut f);
        assert!(response(&frames[0]).problem.is_some());
        assert!(api.validation_calls.is_empty());
    }
    for params in [Cbor::Map(vec![]), smap(vec![(0, Cbor::Null)])] {
        let (mut api, mut f, s) = open();
        api.validation_rows = Some(vec![]);
        f.on_frame(&mut api, s, &request(1, "validate", params));
        assert_eq!(api.validation_calls, vec![Validate::All]);
        assert_eq!(
            response(&frames_out(&mut f)[0]).result,
            Some(Cbor::Array(vec![]))
        );
    }
    for (params, after) in [
        (smap(vec![(1, Cbor::Map(vec![]))]), None),
        (
            smap(vec![
                (0, Cbor::Null),
                (1, smap(vec![(0, uuid(2).to_cbor())])),
            ]),
            Some(uuid(2)),
        ),
    ] {
        let (mut api, mut f, s) = open();
        api.validation_rows = Some(vec![]);
        f.on_frame(&mut api, s, &request(1, "validate", params));
        assert_eq!(api.validation_calls, vec![Validate::Page { after }]);
        assert!(response(&frames_out(&mut f)[0]).problem.is_none());
    }
}

#[test]
fn guarded_hold_targets_never_fall_back_to_an_unguarded_answer() {
    let (mut api, mut f, s) = open();
    let id = uuid(3);
    let revision = B32([4; 32]);
    for (i, target) in [
        id.to_cbor(),
        Cbor::Array(vec![Cbor::Uint(1), id.to_cbor(), revision.to_cbor()]),
        Cbor::Array(vec![Cbor::Uint(1), id.to_cbor()]),
        Cbor::Array(vec![Cbor::Uint(1), id.to_cbor(), Cbor::Null]),
        Cbor::Array(vec![Cbor::Uint(2), id.to_cbor(), revision.to_cbor()]),
    ]
    .into_iter()
    .enumerate()
    {
        let params = smap(vec![(0, target), (1, Cbor::Uint(1))]);
        f.on_frame(&mut api, s, &request(i as u64 + 1, "resolve_hold", params));
        assert_eq!(response(&frames_out(&mut f)[0]).problem.is_some(), i >= 2);
    }
    assert_eq!(api.resolved, vec![(id, None), (id, Some(revision))]);
}

#[test]
fn hello_refused_is_a_problem_response() {
    let mut api = Mock::default();
    let mut f = Frames::new();
    let hello = HelloParams {
        versions: vec![mdbn_wire::common::Version { major: 1, minor: 0 }],
        client_name: "refused".into(),
        client_version: "0".into(),
        features: None,
        timezone: None,
    };
    let out = f.hello(
        &mut api,
        SessionAuth::Host,
        &request(0, "hello", hello.to_cbor()),
    );
    assert!(out.session.is_none());
    let fr = ClientFrame::from_cbor(&cbor::decode(&out.response).unwrap()).unwrap();
    assert_eq!(response(&fr).problem.as_ref().unwrap().code, "forbidden");
}

#[test]
fn first_request_must_be_hello() {
    let mut api = Mock::default();
    let mut f = Frames::new();
    let out = f.hello(
        &mut api,
        SessionAuth::Host,
        &request(0, "describe", Cbor::Null),
    );
    assert!(out.session.is_none());
    let fr = ClientFrame::from_cbor(&cbor::decode(&out.response).unwrap()).unwrap();
    assert_eq!(
        response(&fr).problem.as_ref().unwrap().code,
        "unauthenticated"
    );
}

#[test]
fn dispatches_reads_and_maps_errors() {
    let (mut api, mut f, s) = open();
    f.on_frame(
        &mut api,
        s,
        &request(1, "get", smap(vec![(0, uuid(4).to_cbor())])),
    );
    f.on_frame(
        &mut api,
        s,
        &request(2, "get", smap(vec![(0, Cbor::Text("x.md".into()))])),
    );
    f.on_frame(&mut api, s, &request(3, "nope", Cbor::Null));
    f.on_frame(&mut api, s, &request(4, "get", Cbor::Text("bad".into())));
    f.on_frame(&mut api, s, &request(5, "describe", Cbor::Null));
    let out = frames_out(&mut f);
    assert_eq!(out.len(), 5);
    let r = RecordView::from_cbor(response(&out[0]).result.as_ref().unwrap()).unwrap();
    assert_eq!(r.id, uuid(4));
    assert_eq!(
        response(&out[1]).problem.as_ref().unwrap().code,
        "not_found"
    );
    let p = response(&out[2]).problem.as_ref().unwrap();
    assert_eq!(
        (p.code.as_str(), p.reason.as_deref()),
        ("invalid_request", Some("unknown_method"))
    );
    assert_eq!(
        response(&out[3]).problem.as_ref().unwrap().code,
        "invalid_request"
    );
    assert!(response(&out[4]).result.is_some());
}

#[test]
fn query_rejects_unknown_params_before_evaluation() {
    for key in [2, 3, u64::MAX] {
        let (mut api, mut f, s) = open();
        let query = Value::Map(vec![("type".into(), Value::Text("task".into()))]);
        f.on_frame(
            &mut api,
            s,
            &request(
                1,
                "query",
                smap(vec![
                    (0, query.to_cbor()),
                    (key, Cbor::Text("acme.task".into())),
                ]),
            ),
        );
        let out = frames_out(&mut f);
        assert_eq!(out.len(), 1);
        let reply = response(&out[0]);
        assert!(reply.result.is_none());
        let problem = reply.problem.as_ref().unwrap();
        assert_eq!(problem.code, "invalid_request");
        assert_eq!(problem.reason.as_deref(), Some("unknown_param"));
        assert!(
            api.query_calls.is_empty(),
            "unknown filter must not be ignored"
        );
    }
}

#[test]
fn query_known_params_still_reach_the_existing_evaluator() {
    for explicit_include in [false, true] {
        let (mut api, mut f, s) = open();
        let query = Value::Map(vec![("type".into(), Value::Text("task".into()))]);
        let include = Include {
            effective: None,
            body: explicit_include.then_some(true),
            document: None,
            diagnostics: None,
        };
        let mut params = vec![(0, query.to_cbor())];
        if explicit_include {
            params.push((1, include.to_cbor()));
        }
        f.on_frame(&mut api, s, &request(1, "query", smap(params)));
        let out = frames_out(&mut f);
        assert_eq!(out.len(), 1);
        assert_eq!(api.query_calls, vec![(query, include)]);
        // The scripted evaluator's ordinary refusal proves dispatch reached it.
        let problem = response(&out[0]).problem.as_ref().unwrap();
        assert_eq!(problem.code, "unavailable");
        assert_eq!(problem.reason.as_deref(), Some("not_implemented"));
    }
}

#[test]
fn resource_frame_emits_exact_existing_sdk_source_shape() {
    let (mut api, mut f, s) = open();
    f.on_frame(
        &mut api,
        s,
        &request(
            1,
            "get_resource",
            smap(vec![(0, Cbor::Text("_types/task.md".into()))]),
        ),
    );
    let replies = f.take_outgoing();
    assert_eq!(replies.len(), 1);
    let fixture = include_str!("../../../conformance/resources/get.hex").trim();
    assert_eq!(
        replies[0]
            .1
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>(),
        fixture
    );
    let frame = ClientFrame::from_cbor(&cbor::decode(&replies[0].1).unwrap()).unwrap();
    let ClientFrame::Response(reply) = frame else {
        panic!("response expected")
    };
    assert_eq!(
        reply.result,
        Some(smap(vec![
            (0, Cbor::Text("_types/task.md".into())),
            (1, B32([8; 32]).to_cbor()),
            (2, Cbor::Uint(3)),
            (3, Cbor::Uint(0)),
            (4, Cbor::Text("abc".into())),
        ]))
    );
    for params in [
        Cbor::Null,
        smap(vec![]),
        smap(vec![(0, Cbor::Uint(1))]),
        smap(vec![
            (0, Cbor::Text("mdbase.yaml".into())),
            (1, Cbor::Bool(true)),
        ]),
    ] {
        f.on_frame(&mut api, s, &request(2, "get_resource", params));
        let replies = f.take_outgoing();
        let ClientFrame::Response(reply) =
            ClientFrame::from_cbor(&cbor::decode(&replies[0].1).unwrap()).unwrap()
        else {
            panic!("response expected")
        };
        assert!(reply.result.is_none());
        assert_eq!(reply.problem.unwrap().code, "invalid_request");
    }
}

#[test]
fn list_resource_dispatch_defaults_options_and_rejections_are_typed() {
    let (mut api, mut f, s) = open();
    for (params, want) in [
        (smap(vec![]), ListResources::default()),
        (
            smap(vec![
                (0, Cbor::Text("_types".into())),
                (1, Cbor::Bool(true)),
                (2, Cbor::Text("r1.00000000000000000000000000000000".into())),
                (3, Cbor::Uint(7)),
            ]),
            ListResources {
                folder: Some("_types".into()),
                text: Some(true),
                cursor: Some("r1.00000000000000000000000000000000".into()),
                limit: Some(7),
            },
        ),
    ] {
        f.on_frame(&mut api, s, &request(1, "list_resources", params));
        let out = frames_out(&mut f);
        assert_eq!(api.resource_calls.last(), Some(&want));
        let result = response(&out[0]).result.as_ref().unwrap();
        let mut row = vec![
            (0, Cbor::Text("_types/task.md".into())),
            (1, B32([8; 32]).to_cbor()),
            (2, Cbor::Uint(3)),
            (3, Cbor::Uint(0)),
        ];
        if want.text.unwrap_or(false) {
            row.push((4, Cbor::Text("abc".into())));
        }
        assert_eq!(
            result,
            &smap(vec![
                (0, Cbor::Array(vec![smap(row)])),
                (1, Cbor::Bool(true))
            ])
        );
    }
    let before = api.resource_calls.len();
    for (params, code, reason) in [
        (Cbor::Null, "invalid_request", "invalid_resource_params"),
        (
            smap(vec![(4, Cbor::Uint(1))]),
            "invalid_request",
            "unknown_param",
        ),
        (
            Cbor::Map(vec![(
                Cbor::Text("folder".into()),
                Cbor::Text("_types".into()),
            )]),
            "invalid_request",
            "unknown_param",
        ),
        (
            smap(vec![(0, Cbor::Null)]),
            "invalid_request",
            "invalid_resource_params",
        ),
        (
            smap(vec![(1, Cbor::Uint(1))]),
            "invalid_request",
            "invalid_resource_params",
        ),
        (
            smap(vec![(2, Cbor::Bool(false))]),
            "invalid_request",
            "invalid_resource_params",
        ),
        (
            smap(vec![(3, Cbor::Bool(true))]),
            "invalid_request",
            "invalid_resource_params",
        ),
        (
            smap(vec![(3, Cbor::Uint(0))]),
            "invalid_request",
            "invalid_resource_params",
        ),
        (
            smap(vec![(3, Cbor::Uint(129))]),
            "too_large",
            "resource_budget_exceeded",
        ),
        (
            smap(vec![(3, Cbor::Uint(u64::MAX))]),
            "too_large",
            "resource_budget_exceeded",
        ),
        (
            smap(vec![(0, Cbor::Text("x".repeat(4097)))]),
            "too_large",
            "resource_budget_exceeded",
        ),
        (
            smap(vec![(2, Cbor::Text("x".repeat(4097)))]),
            "too_large",
            "resource_budget_exceeded",
        ),
    ] {
        f.on_frame(&mut api, s, &request(2, "list_resources", params));
        let out = frames_out(&mut f);
        let problem = response(&out[0]).problem.as_ref().unwrap();
        assert_eq!(problem.code, code);
        assert_eq!(problem.reason.as_deref(), Some(reason));
        assert_eq!(
            api.resource_calls.len(),
            before,
            "invalid params reached producer"
        );
    }
}

#[test]
fn describe_emits_required_contracts_and_type_maps() {
    let (mut api, mut f, s) = open();
    f.on_frame(&mut api, s, &request(1, "describe", Cbor::Null));
    let out = frames_out(&mut f);
    let result = response(&out[0]).result.as_ref().unwrap();
    let Cbor::Map(fields) = result else {
        panic!("describe must be a map")
    };
    assert!(
        fields.iter().any(|(key, _)| *key == Cbor::Uint(5)),
        "required contracts key5"
    );
    let types = &fields
        .iter()
        .find(|(key, _)| *key == Cbor::Uint(1))
        .unwrap()
        .1;
    let Cbor::Array(types) = types else {
        panic!("types must be an array")
    };
    assert!(
        matches!(&types[0], Cbor::Map(_)),
        "types must contain TypeSummary maps, not names"
    );
}

#[test]
fn describe_empty_catalog_keeps_required_arrays() {
    let (mut api, mut f, s) = open();
    api.describe_empty = true;
    f.on_frame(&mut api, s, &request(1, "describe", Cbor::Null));
    let out = frames_out(&mut f);
    let Cbor::Map(fields) = response(&out[0]).result.as_ref().unwrap() else {
        panic!("describe must be a map")
    };
    for key in [1, 5] {
        assert_eq!(
            fields
                .iter()
                .find(|(k, _)| *k == Cbor::Uint(key))
                .unwrap()
                .1,
            Cbor::Array(vec![])
        );
    }
}

#[test]
fn describe_frame_matches_shared_sdk_fixture() {
    let (mut api, mut f, s) = open();
    f.on_frame(&mut api, s, &request(1, "describe", Cbor::Null));
    let out = frames_out(&mut f);
    let hex = include_str!("../../../conformance/describe/populated.hex").trim();
    let bytes: Vec<u8> = hex
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect();
    assert_eq!(
        cbor::encode(response(&out[0]).result.as_ref().unwrap()).unwrap(),
        bytes
    );
}

#[test]
fn subscribe_answers_then_pushes_the_snapshot() {
    let (mut api, mut f, s) = open();
    f.on_frame(
        &mut api,
        s,
        &request(1, "subscribe", smap(vec![(0, Cbor::Map(vec![]))])),
    );
    let out = frames_out(&mut f);
    assert_eq!(out.len(), 2);
    assert_eq!(
        response(&out[0]).result,
        Some(smap(vec![(0, Cbor::Uint(3))]))
    );
    match &out[1] {
        ClientFrame::Push(p) => {
            assert_eq!(p.kind, "query_update");
            assert_eq!(QueryUpdate::from_cbor(&p.payload).unwrap().sub, 3);
        }
        other => panic!("{other:?}"),
    }
}

fn submit_params(m: Uuid, wait: Option<WaitFor>) -> Cbor {
    SubmitParams {
        ops: vec![mdbn_wire::intent::Op::Delete(mdbn_wire::intent::Delete {
            id: uuid(4),
            base_revision: None,
            if_revision: None,
        })],
        mutation_id: Some(m),
        conflict_mode: None,
        timezone: None,
        allow_partial: None,
        mutation_ids: None,
        dry_run: None,
        include: None,
        wait,
        validation: None,
        source: None,
        room: None,
    }
    .to_cbor()
}

fn confirmed(m: Uuid) -> Receipt {
    Receipt {
        state: ReceiptState::Confirmed,
        seq: Some(8),
        status: Some(mdbn_wire::entry::Status::Applied),
        ..pending(m)
    }
}

#[test]
fn wait_confirmed_holds_the_response_until_the_receipt_settles() {
    let (mut api, mut f, s) = open();
    f.on_frame(
        &mut api,
        s,
        &request(
            1,
            "submit",
            submit_params(uuid(6), Some(WaitFor::Confirmed)),
        ),
    );
    assert!(frames_out(&mut f).is_empty(), "held");
    let other = open_session(&mut api, &mut f, SessionAuth::LocalWeb(uuid(7)));
    api.pushes.push((other, Push::Receipt(confirmed(uuid(6)))));
    f.pump(&mut api);
    assert_eq!(f.receipt_waits(s), 1);
    assert!(
        f.take_outgoing()
            .into_iter()
            .all(|(recipient, _)| recipient == other)
    );
    api.receipts.push(confirmed(uuid(6)));
    api.pushes.push((s, Push::Receipt(confirmed(uuid(6)))));
    f.pump(&mut api);
    let out = frames_out(&mut f);
    // The receipt push, then the held response.
    assert_eq!(out.len(), 2);
    let r = Vec::<Receipt>::from_cbor(response(&out[1]).result.as_ref().unwrap()).unwrap();
    assert_eq!(r[0].state, ReceiptState::Confirmed);
}

#[test]
fn wait_published_and_confirmation_are_independent() {
    for published_first in [false, true] {
        let (mut api, mut f, s) = open();
        let mut r = pending(uuid(6));
        r.published = Some(PublishState::Publishing);
        api.submit_receipts = Some(vec![r]);
        f.on_frame(
            &mut api,
            s,
            &request(
                1,
                "submit",
                submit_params(uuid(6), Some(WaitFor::Published)),
            ),
        );
        f.on_frame(
            &mut api,
            s,
            &request(2, "await", smap(vec![(0, uuid(6).to_cbor())])),
        );
        assert!(frames_out(&mut f).is_empty());
        let mut intermediate = if published_first {
            pending(uuid(6))
        } else {
            confirmed(uuid(6))
        };
        intermediate.published = Some(if published_first {
            PublishState::Published
        } else {
            PublishState::Publishing
        });
        api.receipts.push(intermediate.clone());
        api.pushes.push((s, Push::Receipt(intermediate.clone())));
        f.pump(&mut api);
        let out = frames_out(&mut f);
        assert_eq!(out.len(), 2, "only one criterion is satisfied");
        assert!(matches!(out[0], ClientFrame::Push(_)));
        assert_eq!(response(&out[1]).id, if published_first { 1 } else { 2 });
        if published_first {
            let rs = Vec::<Receipt>::from_cbor(response(&out[1]).result.as_ref().unwrap()).unwrap();
            assert_eq!(rs, vec![intermediate]);
        } else {
            let rc = Receipt::from_cbor(response(&out[1]).result.as_ref().unwrap()).unwrap();
            assert_eq!(rc, intermediate);
        }
        let mut final_receipt = confirmed(uuid(6));
        final_receipt.published = Some(PublishState::Published);
        api.receipts.push(final_receipt.clone());
        api.pushes.push((s, Push::Receipt(final_receipt)));
        f.pump(&mut api);
        let out = frames_out(&mut f);
        assert_eq!(out.len(), 2);
        assert!(matches!(out[0], ClientFrame::Push(_)));
        assert_eq!(response(&out[1]).id, if published_first { 2 } else { 1 });
    }
}

#[test]
fn wait_published_returns_immediately_for_final_or_absent_publication() {
    for state in [
        ReceiptState::Pending,
        ReceiptState::Confirmed,
        ReceiptState::Rejected,
        ReceiptState::Unknown,
    ] {
        for published in [
            None,
            Some(PublishState::Published),
            Some(PublishState::NotPublished),
            Some(PublishState::Publishing),
        ] {
            if matches!(state, ReceiptState::Pending | ReceiptState::Confirmed)
                && published == Some(PublishState::Publishing)
            {
                continue;
            }
            let (mut api, mut f, s) = open();
            let r = Receipt {
                state,
                published,
                ..pending(uuid(6))
            };
            api.submit_receipts = Some(vec![r.clone()]);
            f.on_frame(
                &mut api,
                s,
                &request(
                    1,
                    "submit",
                    submit_params(uuid(6), Some(WaitFor::Published)),
                ),
            );
            let out = frames_out(&mut f);
            assert_eq!(out.len(), 1, "{state:?} {published:?}");
            let rs = Vec::<Receipt>::from_cbor(response(&out[0]).result.as_ref().unwrap()).unwrap();
            assert_eq!(rs, vec![r]);
        }
    }
}

#[test]
fn wait_published_waits_for_every_receipt_and_preserves_order() {
    let (mut api, mut f, s) = open();
    let mut first = pending(uuid(6));
    first.published = Some(PublishState::Publishing);
    let mut second = confirmed(uuid(7));
    second.published = Some(PublishState::Publishing);
    api.submit_receipts = Some(vec![first.clone(), second.clone()]);
    f.on_frame(
        &mut api,
        s,
        &request(
            1,
            "submit",
            submit_params(uuid(6), Some(WaitFor::Published)),
        ),
    );
    assert!(frames_out(&mut f).is_empty());
    first.published = Some(PublishState::Published);
    api.pushes.push((s, Push::Receipt(first.clone())));
    f.pump(&mut api);
    let out = frames_out(&mut f);
    assert_eq!(out.len(), 1);
    assert!(matches!(out[0], ClientFrame::Push(_)));
    first = confirmed(uuid(6));
    first.published = Some(PublishState::Published);
    api.pushes.push((s, Push::Receipt(first.clone())));
    f.pump(&mut api);
    let out = frames_out(&mut f);
    assert_eq!(out.len(), 1, "another mutation is still publishing");
    assert!(matches!(out[0], ClientFrame::Push(_)));
    second.published = Some(PublishState::NotPublished);
    api.pushes.push((s, Push::Receipt(second.clone())));
    f.pump(&mut api);
    let out = frames_out(&mut f);
    assert_eq!(out.len(), 2);
    let rs = Vec::<Receipt>::from_cbor(response(&out[1]).result.as_ref().unwrap()).unwrap();
    assert_eq!(rs, vec![first, second]);
}

#[test]
fn wait_published_settles_on_nonpublication_or_rejection() {
    for state in [
        ReceiptState::Pending,
        ReceiptState::Confirmed,
        ReceiptState::Rejected,
        ReceiptState::Unknown,
    ] {
        let (mut api, mut f, s) = open();
        let mut r = pending(uuid(6));
        r.published = Some(PublishState::Publishing);
        api.submit_receipts = Some(vec![r.clone()]);
        f.on_frame(
            &mut api,
            s,
            &request(
                1,
                "submit",
                submit_params(uuid(6), Some(WaitFor::Published)),
            ),
        );
        assert!(frames_out(&mut f).is_empty());
        r.state = state;
        r.published = if matches!(state, ReceiptState::Pending | ReceiptState::Confirmed) {
            Some(PublishState::NotPublished)
        } else {
            None
        };
        api.pushes.push((s, Push::Receipt(r.clone())));
        f.pump(&mut api);
        let out = frames_out(&mut f);
        assert_eq!(out.len(), 2);
        let rs = Vec::<Receipt>::from_cbor(response(&out[1]).result.as_ref().unwrap()).unwrap();
        assert_eq!(rs, vec![r]);
    }
}

#[test]
fn wait_published_keeps_the_timeout_cancel_and_close_bounds() {
    use mdbn_replica::frames::MAX_HOLD_MS;
    for action in ["timeout", "cancel", "close"] {
        let (mut api, mut f, s) = open();
        let mut r = pending(uuid(6));
        r.published = Some(PublishState::Publishing);
        api.submit_receipts = Some(vec![r.clone()]);
        f.on_frame(
            &mut api,
            s,
            &request(
                1,
                "submit",
                submit_params(uuid(6), Some(WaitFor::Published)),
            ),
        );
        assert!(frames_out(&mut f).is_empty());
        match action {
            "timeout" => {
                f.tick(&mut api, 100);
                f.tick(&mut api, 100 + MAX_HOLD_MS - 1);
                assert!(frames_out(&mut f).is_empty());
                f.tick(&mut api, 100 + MAX_HOLD_MS);
                let out = frames_out(&mut f);
                assert_eq!(out.len(), 1);
                let rs =
                    Vec::<Receipt>::from_cbor(response(&out[0]).result.as_ref().unwrap()).unwrap();
                assert_eq!(rs, vec![r.clone()]);
            }
            "cancel" => {
                f.on_frame(
                    &mut api,
                    s,
                    &request(2, "cancel", smap(vec![(0, Cbor::Uint(1))])),
                );
                let out = frames_out(&mut f);
                assert_eq!(out.len(), 2);
                assert_eq!(response(&out[0]).id, 1);
                assert_eq!(
                    response(&out[0]).problem.as_ref().unwrap().code,
                    "cancelled"
                );
                assert_eq!(response(&out[1]).id, 2);
            }
            "close" => {
                f.close(&mut api, s);
                assert_eq!(f.take_closed(), vec![s]);
            }
            _ => unreachable!(),
        }
        r.published = Some(PublishState::Published);
        api.pushes.push((s, Push::Receipt(r)));
        f.pump(&mut api);
        let out = frames_out(&mut f);
        assert!(
            out.iter().all(|fr| !matches!(fr, ClientFrame::Response(_))),
            "no second response after {action}"
        );
    }
}

#[test]
fn submit_without_wait_returns_pending_now() {
    let (mut api, mut f, s) = open();
    f.on_frame(
        &mut api,
        s,
        &request(1, "submit", submit_params(uuid(6), None)),
    );
    let out = frames_out(&mut f);
    let r = Vec::<Receipt>::from_cbor(response(&out[0]).result.as_ref().unwrap()).unwrap();
    assert_eq!(r[0].state, ReceiptState::Pending);
}

#[test]
fn await_times_out_with_the_pending_receipt_and_can_be_cancelled() {
    let (mut api, mut f, s) = open();
    f.tick(&mut api, 1_000);
    f.on_frame(
        &mut api,
        s,
        &request(1, "submit", submit_params(uuid(6), None)),
    );
    frames_out(&mut f);
    f.on_frame(
        &mut api,
        s,
        &request(
            2,
            "await",
            smap(vec![(0, uuid(6).to_cbor()), (1, Cbor::Uint(500))]),
        ),
    );
    f.on_frame(
        &mut api,
        s,
        &request(3, "await", smap(vec![(0, uuid(6).to_cbor())])),
    );
    assert!(frames_out(&mut f).is_empty());
    f.tick(&mut api, 1_499);
    assert!(frames_out(&mut f).is_empty());
    f.tick(&mut api, 1_500);
    let out = frames_out(&mut f);
    assert_eq!(response(&out[0]).id, 2);
    assert_eq!(
        Receipt::from_cbor(response(&out[0]).result.as_ref().unwrap())
            .unwrap()
            .state,
        ReceiptState::Pending
    );
    f.on_frame(
        &mut api,
        s,
        &request(4, "cancel", smap(vec![(0, Cbor::Uint(3))])),
    );
    let out = frames_out(&mut f);
    assert_eq!(response(&out[0]).id, 3);
    assert_eq!(
        response(&out[0]).problem.as_ref().unwrap().code,
        "cancelled"
    );
    assert_eq!(response(&out[1]).id, 4);
}

#[test]
fn fence_apply_round_trips_as_a_replica_request() {
    for (result, problem, expected) in [
        (
            Some(smap(vec![
                (0, Cbor::Uint(2)),
                (1, Cbor::Text("buf".into())),
            ])),
            None,
            FenceResult::BufferChanged("buf".into()),
        ),
        (
            Some(smap(vec![(0, Cbor::Uint(2))])),
            None,
            FenceResult::Failed,
        ),
        (
            Some(smap(vec![(0, Cbor::Uint(1)), (1, Cbor::Bool(false))])),
            None,
            FenceResult::Failed,
        ),
        (
            Some(smap(vec![
                (0, Cbor::Uint(1)),
                (
                    1,
                    Cbor::Text("x".repeat(mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES + 1)),
                ),
            ])),
            None,
            FenceResult::Failed,
        ),
        (
            None,
            Some(ErrorCode::Unavailable.problem("failed")),
            FenceResult::Failed,
        ),
    ] {
        let (mut api, mut f, s) = open();
        let report = smap(vec![(
            0,
            Cbor::Array(vec![smap(vec![
                (0, Cbor::Text("a.md".into())),
                (1, Cbor::Bool(false)),
                (2, B32([2; 32]).to_cbor()),
            ])]),
        )]);
        f.on_frame(&mut api, s, &request(1, "fence_report", report));
        let out = frames_out(&mut f);
        let req = out
            .iter()
            .find_map(|fr| match fr {
                ClientFrame::Request(r) => Some(r.clone()),
                _ => None,
            })
            .expect("fence_apply request");
        assert_eq!(req.method, "fence_apply");
        let answer = ClientFrame::Response(ClientResponse {
            id: req.id,
            result,
            problem,
        })
        .to_bytes()
        .unwrap();
        f.on_frame(&mut api, s, &answer);
        f.on_frame(&mut api, s, &answer);
        assert_eq!(api.fence_results, vec![(CallbackId(77), expected)]);
    }
}

#[test]
fn closing_quarantines_already_serialized_but_unsent_plaintext() {
    let (mut api, mut f, s) = open();
    f.on_frame(
        &mut api,
        s,
        &request(1, "get", smap(vec![(0, uuid(4).to_cbor())])),
    );
    f.on_frame(
        &mut api,
        s,
        &request(2, "subscribe", smap(vec![(0, Cbor::Map(vec![]))])),
    );
    // Both a private reply and query snapshot are already in Frames' out buffer.
    let other = f
        .hello(
            &mut api,
            SessionAuth::Host,
            &request(
                0,
                "hello",
                HelloParams {
                    versions: vec![mdbn_wire::common::Version { major: 1, minor: 0 }],
                    client_name: "other".into(),
                    client_version: "0".into(),
                    features: None,
                    timezone: None,
                }
                .to_cbor(),
            ),
        )
        .session
        .unwrap();
    assert_ne!(other, s);
    f.on_frame(
        &mut api,
        other,
        &request(3, "get", smap(vec![(0, uuid(5).to_cbor())])),
    );
    api.pushes.push((
        s,
        Push::Closed(
            ErrorCode::Unavailable
                .problem_with_reason("apply_recovering", "reconnect after recovery"),
        ),
    ));
    f.pump(&mut api);
    // Duplicate close calls / queued closed pushes cannot delete the final closed
    // frame, nor enqueue it a second time after the session has been removed.
    f.close(&mut api, s);
    api.pushes
        .push((s, Push::Closed(ErrorCode::Unavailable.problem("duplicate"))));
    f.pump(&mut api);
    assert_eq!(f.take_closed(), vec![s]);
    assert!(f.take_closed().is_empty());
    let out = f.take_outgoing();
    assert_eq!(
        out.len(),
        2,
        "only target closed and unrelated reply remain"
    );
    let target: Vec<_> = out.iter().filter(|(id, _)| *id == s).collect();
    assert_eq!(target.len(), 1);
    assert!(
        matches!(ClientFrame::from_cbor(&cbor::decode(&target[0].1).unwrap()).unwrap(), ClientFrame::Push(p) if p.kind == "closed")
    );
    assert_eq!(out.iter().filter(|(id, _)| *id == other).count(), 1);
    assert_eq!(api.closed, vec![s]);
}

#[test]
fn explicit_and_malformed_close_purge_unsent_data() {
    for malformed in [false, true] {
        let (mut api, mut f, s) = open();
        f.on_frame(
            &mut api,
            s,
            &request(1, "get", smap(vec![(0, uuid(4).to_cbor())])),
        );
        if malformed {
            f.on_frame(&mut api, s, &[0xff]);
        } else {
            f.close(&mut api, s);
        }
        assert!(frames_out(&mut f).is_empty());
        assert_eq!(f.take_closed(), vec![s]);
    }
}

#[test]
fn closed_push_is_forwarded_and_closes_the_session() {
    let (mut api, mut f, s) = open();
    api.pushes.push((
        s,
        Push::Closed(ErrorCode::Unauthenticated.problem("grant revoked")),
    ));
    f.pump(&mut api);
    let out = frames_out(&mut f);
    match &out[0] {
        ClientFrame::Push(p) => assert_eq!(p.kind, "closed"),
        other => panic!("{other:?}"),
    }
    assert_eq!(f.take_closed(), vec![s]);
    assert_eq!(api.closed, vec![s]);
    // Frames for a closed session are ignored.
    f.on_frame(&mut api, s, &request(9, "describe", Cbor::Null));
    assert!(frames_out(&mut f).is_empty());
}

#[test]
fn a_malformed_frame_closes_the_session() {
    let (mut api, mut f, s) = open();
    f.on_frame(&mut api, s, &[0xff]);
    assert_eq!(f.take_closed(), vec![s]);
}

#[test]
fn held_requests_answer_by_the_hold_limit_even_without_a_receipt_push() {
    use mdbn_replica::frames::MAX_HOLD_MS;
    let (mut api, mut f, s) = open();
    // Not ticked yet: the hold starts at the first tick.
    f.on_frame(
        &mut api,
        s,
        &request(
            1,
            "submit",
            submit_params(uuid(6), Some(WaitFor::Confirmed)),
        ),
    );
    f.on_frame(
        &mut api,
        s,
        &request(2, "await", smap(vec![(0, uuid(6).to_cbor())])),
    );
    assert!(frames_out(&mut f).is_empty());
    f.tick(&mut api, 10_000);
    f.tick(&mut api, 10_000 + MAX_HOLD_MS - 1);
    assert!(frames_out(&mut f).is_empty());
    f.tick(&mut api, 10_000 + MAX_HOLD_MS);
    let out = frames_out(&mut f);
    assert_eq!(out.len(), 2);
    let r = Vec::<Receipt>::from_cbor(response(&out[0]).result.as_ref().unwrap()).unwrap();
    assert_eq!(r[0].state, ReceiptState::Pending);
    let r = Receipt::from_cbor(response(&out[1]).result.as_ref().unwrap()).unwrap();
    assert_eq!(r.state, ReceiptState::Pending);
}

/// Plain `submit` keeps refusing attachment ops (`intent.md` §3.11): its legacy
/// op union rejects FileAttach13 as an unknown critical variant before the
/// replica sees the request, so nothing is planned or recorded. Uploads go
/// through the dedicated upload API, never a caller-built manifest.
#[test]
fn plain_submit_refuses_file_attach_as_upgrade_required() {
    use mdbn_wire::attachment::{AttachmentContentV1, AttachmentRefV1, FileAttach};
    use mdbn_wire::attachment_runtime_v1::Op as RuntimeOp;
    let (mut api, mut f, s) = open();
    let attach = RuntimeOp::FileAttach(FileAttach {
        mtime: None,
        id: uuid(4),
        path: "assets/big.bin".into(),
        content: AttachmentContentV1 {
            reference: AttachmentRefV1 {
                collection: uuid(9),
                key_epoch: 1,
                attachment_id: B32([8; 32]),
                manifest_cipher_hash: B32([9; 32]),
            },
            whole_plain_hash: B32([10; 32]),
            total_plain_bytes: 50_000_000,
        },
        if_revision: None,
        base: None,
    });
    let params = smap(vec![
        (0, Cbor::Array(vec![attach.to_cbor()])),
        (1, uuid(6).to_cbor()),
    ]);
    f.on_frame(&mut api, s, &request(1, "submit", params));
    let out = frames_out(&mut f);
    let problem = response(&out[0]).problem.as_ref().expect("refused");
    assert_eq!(problem.code, "upgrade_required");
    assert!(api.receipts.is_empty(), "the replica never saw the submit");
}

#[test]
fn describe_definitions_param_selects_the_rich_projection() {
    let (mut api, mut f, s) = open();
    f.on_frame(
        &mut api,
        s,
        &request(1, "describe", smap(vec![(0, Cbor::Bool(true))])),
    );
    f.on_frame(
        &mut api,
        s,
        &request(2, "describe", smap(vec![(1, Cbor::Bool(true))])),
    );
    let out = frames_out(&mut f);
    let keys = |c: &Cbor| match c {
        Cbor::Map(m) => m.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>(),
        _ => panic!("not a map"),
    };
    let field = |c: &Cbor, k: u64| match c {
        Cbor::Map(m) => m
            .iter()
            .find(|(key, _)| *key == Cbor::Uint(k))
            .unwrap()
            .1
            .clone(),
        _ => panic!("not a map"),
    };
    let result = response(&out[0]).result.clone().unwrap();
    let Cbor::Array(types) = field(&result, 1) else {
        panic!("types")
    };
    assert_eq!(keys(&types[0]), (0..=6).map(Cbor::Uint).collect::<Vec<_>>());
    let Cbor::Array(implements) = field(&types[0], 2) else {
        panic!("implements")
    };
    assert_eq!(field(&implements[0], 4), B32([0x22; 32]).to_cbor());
    let Cbor::Array(contracts) = field(&result, 5) else {
        panic!("contracts")
    };
    assert!(keys(&contracts[0]).contains(&Cbor::Uint(6)));
    let p = response(&out[1]).problem.as_ref().unwrap();
    assert_eq!(
        (p.code.as_str(), p.reason.as_deref()),
        ("invalid_request", Some("unknown_param"))
    );
}

#[test]
fn new_type_file_returns_name_and_path() {
    let (mut api, mut f, s) = open();
    f.on_frame(
        &mut api,
        s,
        &request(
            1,
            "new_type_file",
            smap(vec![(0, Cbor::Text("note".into()))]),
        ),
    );
    f.on_frame(&mut api, s, &request(2, "new_type_file", Cbor::Null));
    let out = frames_out(&mut f);
    assert_eq!(
        response(&out[0]).result,
        Some(smap(vec![
            (0, Cbor::Text("note".into())),
            (1, Cbor::Text("_types/note.md".into()))
        ]))
    );
    assert_eq!(
        response(&out[1]).problem.as_ref().unwrap().code,
        "invalid_request"
    );
}

#[test]
fn map_contract_write_decodes_the_selection_and_encodes_the_plan() {
    let (mut api, mut f, s) = open();
    let params = |extra: Vec<(u64, Cbor)>| {
        let mut m = vec![
            (0, Cbor::Uint(1)),
            (1, Cbor::Text("acme.task".into())),
            (2, Cbor::Text("1.0.0".into())),
            (4, Cbor::Text("a.md".into())),
            (5, smap(vec![])),
            (6, Cbor::Array(vec![Cbor::Text("/done".into())])),
        ];
        m.extend(extra);
        smap(m)
    };
    f.on_frame(
        &mut api,
        s,
        &request(1, "map_contract_write_v1", params(vec![])),
    );
    f.on_frame(
        &mut api,
        s,
        &request(2, "map_contract_write_v1", params(vec![(8, Cbor::Null)])),
    );
    f.on_frame(
        &mut api,
        s,
        &request(
            3,
            "map_contract_write_v1",
            params(vec![(7, Cbor::Bool(true))]),
        ),
    );
    let out = frames_out(&mut f);
    let result = response(&out[0]).result.clone().unwrap();
    let Cbor::Map(m) = result else { panic!() };
    let get = |k: u64| {
        m.iter()
            .find(|(key, _)| *key == Cbor::Uint(k))
            .map(|(_, v)| v.clone())
    };
    assert_eq!(get(1), Some(Cbor::Text("acme.task@1.0.0".into())));
    assert_eq!(get(3), Some(Cbor::Array(vec![Cbor::Text("/done".into())])));
    assert_eq!(get(8), Some(Cbor::Text("a.md".into())));
    assert_eq!(
        response(&out[1]).problem.as_ref().unwrap().code,
        "invalid_request"
    );
    let Some(Cbor::Map(promoted)) = response(&out[2]).result.clone() else {
        panic!()
    };
    assert!(promoted.contains(&(Cbor::Uint(1), Cbor::Text("acme.task@1.0.0+promote".into()))));
}

#[test]
fn backlinks_frame_decodes_selection_and_refuses_bad_params_before_dispatch() {
    let (mut api, mut f, s) = open();
    let body = Include {
        effective: None,
        body: Some(true),
        document: None,
        diagnostics: None,
    };
    f.on_frame(
        &mut api,
        s,
        &request(
            1,
            "backlinks",
            smap(vec![
                (0, Cbor::Text("notes/Target.md".into())),
                (1, body.to_cbor()),
                (2, Cbor::Uint(50)),
                (3, Cbor::Text("b1.00000000000000000000000000000000".into())),
            ]),
        ),
    );
    frames_out(&mut f);
    assert_eq!(
        api.backlinks_calls,
        vec![Backlinks {
            target: Target::Path("notes/Target.md".into()),
            include: body,
            limit: Some(50),
            cursor: Some("b1.00000000000000000000000000000000".into()),
        }]
    );
    for (params, code, reason) in [
        (
            smap(vec![(0, Cbor::Text("a.md".into())), (4, Cbor::Uint(1))]),
            "invalid_request",
            Some("unknown_param"),
        ),
        (
            smap(vec![(0, Cbor::Text("a.md".into())), (2, Cbor::Uint(0))]),
            "invalid_request",
            None,
        ),
        (
            smap(vec![(0, Cbor::Text("a.md".into())), (2, Cbor::Uint(1001))]),
            "too_large",
            Some("backlinks_budget_exceeded"),
        ),
        (
            smap(vec![(0, Cbor::Text("a.md".into())), (3, Cbor::Uint(1))]),
            "invalid_request",
            Some("invalid_backlinks_cursor"),
        ),
        (smap(vec![]), "invalid_request", None),
    ] {
        f.on_frame(&mut api, s, &request(2, "backlinks", params));
        let out = frames_out(&mut f);
        let problem = response(&out[0]).problem.as_ref().unwrap();
        assert_eq!(problem.code, code);
        assert_eq!(problem.reason.as_deref(), reason);
    }
    assert_eq!(api.backlinks_calls.len(), 1);
}

#[test]
fn resolve_links_frame_decodes_links_and_refuses_bad_params_before_dispatch() {
    let (mut api, mut f, s) = open();
    let links = |raws: &[&str]| Cbor::Array(raws.iter().map(|r| Cbor::Text((*r).into())).collect());
    f.on_frame(
        &mut api,
        s,
        &request(
            1,
            "resolve_links",
            smap(vec![
                (0, Cbor::Text("notes/draft.md".into())),
                (1, links(&["[[Target]]", "![a](../b.png)"])),
            ]),
        ),
    );
    frames_out(&mut f);
    assert_eq!(
        api.resolve_links_calls,
        vec![ResolveLinks {
            from: "notes/draft.md".into(),
            links: vec!["[[Target]]".into(), "![a](../b.png)".into()],
        }]
    );
    let from = || (0, Cbor::Text("a.md".into()));
    let many = Cbor::Array(vec![Cbor::Text("[[x]]".into()); 513]);
    let long = links(&[&"x".repeat(4097)]);
    for (params, code, reason) in [
        (
            smap(vec![from(), (1, links(&["[[x]]"])), (2, Cbor::Uint(1))]),
            "invalid_request",
            Some("unknown_param"),
        ),
        (smap(vec![from(), (1, links(&[]))]), "invalid_request", None),
        (
            smap(vec![from(), (1, Cbor::Array(vec![Cbor::Uint(1)]))]),
            "invalid_request",
            None,
        ),
        (smap(vec![from()]), "invalid_request", None),
        (
            smap(vec![(0, Cbor::Uint(1)), (1, links(&["[[x]]"]))]),
            "invalid_request",
            None,
        ),
        (
            smap(vec![from(), (1, many)]),
            "too_large",
            Some("resolve_links_budget_exceeded"),
        ),
        (
            smap(vec![from(), (1, long)]),
            "too_large",
            Some("resolve_links_budget_exceeded"),
        ),
    ] {
        f.on_frame(&mut api, s, &request(2, "resolve_links", params));
        let out = frames_out(&mut f);
        let problem = response(&out[0]).problem.as_ref().unwrap();
        assert_eq!(problem.code, code);
        assert_eq!(problem.reason.as_deref(), reason);
    }
    assert_eq!(api.resolve_links_calls.len(), 1);
}

/// The room methods and pushes as `replica-client-api.md` §15 writes them.
#[test]
fn room_requests_and_pushes_have_the_contract_shapes() {
    let (mut api, mut f, s) = open();
    let record = uuid(5);
    let rec = || record.to_cbor();
    f.on_frame(
        &mut api,
        s,
        &request(1, "room_join", smap(vec![(0, rec())])),
    );
    f.on_frame(
        &mut api,
        s,
        &request(
            2,
            "room_send",
            smap(vec![(0, rec()), (1, Cbor::Bytes(vec![9, 8, 7]))]),
        ),
    );
    f.on_frame(
        &mut api,
        s,
        &request(
            3,
            "room_send",
            smap(vec![(0, rec()), (1, Cbor::Text("not bytes".into()))]),
        ),
    );
    f.on_frame(
        &mut api,
        s,
        &request(4, "room_leave", smap(vec![(0, rec())])),
    );
    assert_eq!(
        api.room_calls,
        vec![
            ("join", record, vec![]),
            ("send", record, vec![9, 8, 7]),
            ("leave", record, vec![]),
        ]
    );
    let out = frames_out(&mut f);
    assert_eq!(out.len(), 4);
    assert_eq!(
        response(&out[0]).result,
        Some(smap(vec![
            (0, Cbor::Bytes(vec![1; 32])),
            (1, Cbor::Bool(true)),
            (
                2,
                smap(vec![
                    (0, Cbor::Uint(41)),
                    (1, Cbor::Bytes(vec![2; 32])),
                    (2, Cbor::Text("Hello\n".into())),
                ])
            ),
            (
                3,
                Cbor::Array(vec![smap(vec![
                    (0, Cbor::Bytes(vec![3; 16])),
                    (1, Cbor::Bool(false)),
                ])])
            ),
            (4, Cbor::Bool(true)),
        ]))
    );
    assert!(response(&out[1]).problem.is_none());
    assert_eq!(
        response(&out[2]).problem.as_ref().map(|p| p.code.as_str()),
        Some("invalid_request"),
        "a frame is a byte string"
    );
    assert!(response(&out[3]).problem.is_none());

    let revision = B32([4; 32]);
    api.pushes = vec![
        (
            s,
            Push::RoomFrame {
                record,
                from: vec![3; 16],
                writer: true,
                frame: vec![9, 8, 7],
            },
        ),
        (
            s,
            Push::RoomMembers {
                record,
                members: vec![RoomMember {
                    id: mdbn_wire::common::Bytes(vec![3; 16]),
                    writer: true,
                }],
                link: false,
                writer: true,
            },
        ),
        (
            s,
            Push::RoomEntry {
                record,
                seq: 42,
                revision,
                body: Some("Hi\n".into()),
                data: Some(vec![6; 4]),
                reset: false,
            },
        ),
        (
            s,
            Push::RoomEntry {
                record,
                seq: 40,
                revision,
                body: None,
                data: None,
                reset: true,
            },
        ),
        (
            s,
            Push::RoomEnd {
                record,
                reason: "removed",
            },
        ),
    ];
    f.pump(&mut api);
    let pushed: Vec<(String, Cbor)> = frames_out(&mut f)
        .into_iter()
        .map(|fr| match fr {
            ClientFrame::Push(p) => (p.kind, p.payload),
            other => panic!("{other:?}"),
        })
        .collect();
    let member = smap(vec![(0, Cbor::Bytes(vec![3; 16])), (1, Cbor::Bool(true))]);
    assert_eq!(
        pushed,
        vec![
            (
                "room_frame".to_string(),
                smap(vec![
                    (0, rec()),
                    (1, Cbor::Bytes(vec![3; 16])),
                    (2, Cbor::Bool(true)),
                    (3, Cbor::Bytes(vec![9, 8, 7])),
                ])
            ),
            (
                "room_members".to_string(),
                smap(vec![
                    (0, rec()),
                    (1, Cbor::Array(vec![member])),
                    (2, Cbor::Bool(false)),
                    (3, Cbor::Bool(true)),
                ])
            ),
            (
                "room_entry".to_string(),
                smap(vec![
                    (0, rec()),
                    (1, Cbor::Uint(42)),
                    (2, Cbor::Bytes(vec![4; 32])),
                    (3, Cbor::Text("Hi\n".into())),
                    (4, Cbor::Bytes(vec![6; 4])),
                ])
            ),
            (
                "room_entry".to_string(),
                smap(vec![
                    (0, rec()),
                    (1, Cbor::Uint(40)),
                    (2, Cbor::Bytes(vec![4; 32])),
                    (5, Cbor::Bool(true)),
                ])
            ),
            (
                "room_end".to_string(),
                smap(vec![(0, rec()), (1, Cbor::Text("removed".into()))])
            ),
        ]
    );
}
