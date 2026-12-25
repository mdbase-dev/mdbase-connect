//! The sync_pair scenario (test tooling, never shipped): shared by the
//! `sync_pair` example (against an external log service) and the CI integration
//! test `tests/sync_pair.rs` (against an in-process in-memory log service).
//!
//! Two daemon runtimes and a hosted-kind runtime converging on one cloud-copy
//! collection through a real log service (test tooling, never shipped).
//!
//! ```text
//! logsvc --listen 127.0.0.1:7700 --testkit-cp conformance --insecure-test-keys &
//! sync_pair --log http://127.0.0.1:7700 --dir <scratch>
//! ```
//!
//! The log service pins the deterministic `conformance` test control plane, so the
//! genesis and the device tokens here are test-only; loopback only. Hosted is played
//! by a third runtime whose policy kind is `hosted`: the same replica code as the
//! hosted Worker's engine. As the first keyed replica, it wraps the epoch to the
//! two desktops.
//!
//! Checks: both desktops keyed by hosted; a write on A appears on B and back;
//! edits made while B is stopped converge after it restarts; concurrent edits of one
//! file converge to the same confirmed records on every replica (compared by digest),
//! with the conflict recorded; a binary attachment dropped on A is uploaded,
//! fetched and placed byte-identical on B, then renamed and deleted there. On disk, the losing device's edit is held, not
//! overwritten, so the two folders differ there by design.
#![allow(dead_code)]

use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use mdbn_daemon::logwire::{Token, TokenSource};
use mdbn_daemon::runtime::{Runtime, RuntimeConfig, Synced};
use mdbn_log_service::testkit::{ControlPlane, Device, sign_digest};
use mdbn_replica::DeviceSecrets;
use mdbn_replica::crypto::hpke::KemKeyPair;
use mdbn_replica::policy::{EffectiveGrant, GrantSource, SERVICE_ACCOUNT};
use mdbn_wire::cbor::Cbor;
use mdbn_wire::common::{B16, B32, Uuid};
use mdbn_wire::log_service::{LsFrame, LsRequest};
use mdbn_wire::policy::{CState, DeviceEnrol, DeviceKind, Genesis, MemberSet, PolicyOp, Role};
use mdbn_wire::schema::Wire;
use tokio_tungstenite::tungstenite::Message;

const CP_LABEL: &str = "conformance";

/// Published-key pins for one root and one policy key (test tooling).
fn pins(root: [u8; 32], policy: [u8; 32]) -> mdbn_replica::policy::PolicyPins {
    use mdbn_replica::policy::{PolicyKeyPin, PolicyPins, RootPin, key_id};
    PolicyPins {
        roots: vec![RootPin {
            root_id: key_id(&root),
            root_pk: B32(root),
        }],
        policy_keys: vec![PolicyKeyPin {
            key_id: key_id(&policy),
            policy_pk: B32(policy),
            root_id: key_id(&root),
        }],
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).unwrap();
    b
}

/// One test device: the testkit's deterministic signing key, a random KEM key.
struct Dev {
    label: &'static str,
    kind: DeviceKind,
    account: Uuid,
    tk: Device,
    kem_sk: [u8; 32],
    noise_pk: B32,
    /// This device's credential store (its epoch keyring lives here, across restarts).
    secrets: Arc<dyn mdbn_daemon::secrets::SecretStore>,
}

impl Dev {
    fn new(label: &'static str, kind: DeviceKind, account: Uuid) -> Dev {
        Dev {
            label,
            kind,
            account,
            tk: Device::new(label, account),
            kem_sk: random(),
            noise_pk: B32(KemKeyPair::from_secret(&random()).pk),
            secrets: Arc::new(mdbn_daemon::secrets::MemoryStore::default()),
        }
    }
    fn secrets(&self) -> DeviceSecrets {
        DeviceSecrets {
            sign_sk: mdbn_wire::hash::sha256(format!("device/{}", self.label).as_bytes()).0,
            kem_sk: self.kem_sk,
        }
    }
    fn enrol(&self) -> PolicyOp {
        self.enrol_with(None)
    }
    fn enrol_with(&self, sas_commit: Option<B32>) -> PolicyOp {
        PolicyOp::DeviceEnrol(DeviceEnrol {
            device: self.tk.id,
            account: self.account,
            kind: self.kind,
            sign_pk: self.tk.pk(),
            kem_pk: B32(KemKeyPair::from_secret(&self.kem_sk).pk),
            noise_pk: self.noise_pk,
            sas_commit,
            local_root: None,
        })
    }
    fn keys(&self) -> mdbn_replica::crypto::keys::EnrolledKeys {
        mdbn_replica::crypto::keys::EnrolledKeys {
            device: self.tk.id,
            sign_pk: self.tk.pk().0,
            kem_pk: KemKeyPair::from_secret(&self.kem_sk).pk,
            noise_pk: self.noise_pk.0,
        }
    }
}

/// Tokens minted by the test control plane: a device's (one collection) or its own.
struct Tokens {
    cp: Arc<ControlPlane>,
    device: Option<Device>,
    collection: Uuid,
}

impl TokenSource for Tokens {
    fn token(
        &self,
    ) -> Pin<Box<dyn std::future::Future<Output = Result<Token, String>> + Send + '_>> {
        let exp = now_ms() + 15 * 60_000;
        let token = match &self.device {
            Some(d) => self.cp.device_token_for(d, exp, Some(self.collection)),
            None => self.cp.cp_token(exp),
        };
        Box::pin(async move {
            Ok(Token {
                token: token.into(),
                expires_at_ms: exp,
            })
        })
    }
    fn current(&self) -> Result<(), String> {
        Ok(())
    } // explicit loopback synthetic source
}

/// Host-only runtimes: no app grants.
struct NoGrants;
impl GrantSource for NoGrants {
    fn grant(&self, _: &Uuid) -> mdbn_replica::api::ApiResult<EffectiveGrant> {
        Err(mdbn_replica::api::ErrorCode::Unauthenticated.err("the grant was revoked"))
    }
}

/// `create_log` with the control plane's own credential, over the transport.
async fn create_log(log: &str, cp: Arc<ControlPlane>, c: Uuid, genesis: Vec<u8>) {
    cp_rpc(
        log,
        cp,
        c,
        "create_log",
        Cbor::Map(vec![
            (Cbor::Uint(0), c.to_cbor()),
            (Cbor::Uint(1), Cbor::Bytes(genesis)),
        ]),
    )
    .await;
}
async fn cp_rpc(log: &str, cp: Arc<ControlPlane>, c: Uuid, method: &str, params: Cbor) -> Cbor {
    // Administrative test-control credential is NOT a Replica log-session port.
    // Keep it on its own raw LOOPBACK connection; no forged reply/prefix scope.
    let url = mdbn_daemon::logwire::ws_url(log, &c).unwrap();
    assert!(
        url.starts_with("ws://127.0.0.1:") || url.starts_with("ws://localhost:"),
        "synthetic admin helper is loopback-only"
    );
    let (mut ws, response) = tokio_tungstenite::connect_async(&url).await.unwrap();
    let nonce: [u8; 32] = mdbn_daemon::secrets::hex_decode(
        response
            .headers()
            .get("x-mdbase-nonce")
            .unwrap()
            .to_str()
            .unwrap(),
    )
    .unwrap()
    .try_into()
    .unwrap();
    let token = cp.cp_token(now_ms() + 15 * 60_000);
    let digest = mdbn_log_service::auth::hello_digest(&nonce, &token);
    let hello_id = 1 << 62;
    let hello = LsFrame::Request(LsRequest {
        id: hello_id,
        method: "hello".into(),
        params: mdbn_wire::log_service::LsHelloParams {
            version: mdbn_wire::common::Version { major: 1, minor: 0 },
            token,
            device: None,
            sig: sign_digest(cp.transport_key(), &digest),
        }
        .to_cbor(),
    });
    ws.send(Message::Binary(hello.to_bytes().unwrap().into()))
        .await
        .unwrap();
    loop {
        if let Some(Ok(Message::Binary(bytes))) = ws.next().await
            && let Ok(LsFrame::Response(r)) = LsFrame::from_bytes(&bytes)
            && r.id == hello_id
        {
            assert!(
                r.error.is_none() && r.result.is_some(),
                "synthetic admin hello refused"
            );
            break;
        }
    }
    let frame = LsFrame::Request(LsRequest {
        id: 1,
        method: method.into(),
        params,
    })
    .to_bytes()
    .unwrap();
    ws.send(Message::Binary(frame.into())).await.unwrap();
    loop {
        if let Some(Ok(Message::Binary(bytes))) = ws.next().await {
            let Ok(LsFrame::Response(r)) = LsFrame::from_bytes(&bytes) else {
                panic!("create_log reply")
            };
            assert!(r.error.is_none(), "{method}: {:?}", r.error);
            return r.result.expect("successful admin result");
        }
    }
}

/// A paired desktop's host authority: its account, incarnation and Noise key.
struct Paired {
    account: Uuid,
    noise_pk: B32,
}
impl GrantSource for Paired {
    fn grant(&self, _: &Uuid) -> mdbn_replica::api::ApiResult<EffectiveGrant> {
        Err(mdbn_replica::api::ErrorCode::Unauthenticated.err("the grant was revoked"))
    }
    fn active_account(&self) -> Option<Uuid> {
        Some(self.account)
    }
    fn authority_epoch(&self) -> Option<u64> {
        Some(1)
    }
    fn device_noise_pk(&self) -> Option<B32> {
        Some(self.noise_pk)
    }
}

fn open(
    dir: &Path,
    log: &str,
    cp: &Arc<ControlPlane>,
    c: Uuid,
    d: &Dev,
    replica: [u8; 16],
    genesis: [u8; 32],
) -> Runtime {
    open_with(dir, log, cp, c, d, replica, genesis, CState::CloudCopy)
}

#[allow(clippy::too_many_arguments)]
fn open_with(
    dir: &Path,
    log: &str,
    cp: &Arc<ControlPlane>,
    c: Uuid,
    d: &Dev,
    replica: [u8; 16],
    genesis: [u8; 32],
    state: CState,
) -> Runtime {
    let private = state == CState::E2e;
    let folder = dir.join(d.label);
    std::fs::create_dir_all(&folder).unwrap();
    let cfg = RuntimeConfig {
        collection: c.0,
        replica_id: replica,
        device_id: d.tk.id.0,
        root: folder,
        private_dir: dir.join(format!("{}-state", d.label)),
        adopt: None,
        id_hints: vec![],
        computer_name: None,
        sync: Some(Synced {
            log_url: log.into(),
            chosen_state: state,
            trusted_roots: vec![cp.root_pk().0],
            trusted_signers: if private { vec![d.tk.id.0] } else { vec![] },
            user_enabled_cloud_copy: !private,
            tokens: Arc::new(Tokens {
                cp: cp.clone(),
                device: Some(Device::new(d.label, d.account)),
                collection: c,
            }),
            secrets: d.secrets.clone(),
            expected_genesis: genesis,
            policy_pins: pins(
                cp.root_pk().0,
                cp.transport_key().verifying_key().to_bytes(),
            ),
        }),
    };
    let grants: Box<dyn GrantSource + Send> = if private {
        Box::new(Paired {
            account: d.account,
            noise_pk: d.noise_pk,
        })
    } else {
        Box::new(NoGrants)
    };
    Runtime::open(cfg, d.secrets(), grants, Default::default())
        .unwrap_or_else(|e| panic!("open {}: {e}", d.label))
}

/// A host session on `rt` (the daemon is the host).
async fn host(rt: &Runtime) -> mdbn_replica::api::SessionId {
    use mdbn_wire::client::{ClientFrame, ClientRequest, HelloParams};
    let hello = ClientFrame::Request(ClientRequest {
        id: 0,
        method: "hello".into(),
        params: HelloParams {
            versions: vec![mdbn_wire::common::Version { major: 1, minor: 0 }],
            client_name: "sync-pair".into(),
            client_version: "0".into(),
            features: None,
            timezone: None,
        }
        .to_cbor(),
    })
    .to_bytes()
    .unwrap();
    let (session, response, out) = rt
        .hello(mdbn_replica::api::SessionAuth::Host, hello)
        .await
        .unwrap();
    std::mem::forget(out); // keep the session's transport open
    session.unwrap_or_else(|| {
        panic!(
            "host hello refused: {:?}",
            ClientFrame::from_bytes(&response)
        )
    })
}

/// The requester's secret state, shared across runtime calls (the daemon keeps
/// it in the OS keychain).
#[derive(Clone, Default)]
struct Journal(Arc<std::sync::Mutex<Option<Vec<u8>>>>);
impl mdbn_replica::replica::ApprovalSecretJournal for Journal {
    fn load(
        &mut self,
    ) -> Result<Option<zeroize::Zeroizing<Vec<u8>>>, mdbn_replica::replica::ApprovalPersistenceError>
    {
        Ok(self.0.lock().unwrap().clone().map(zeroize::Zeroizing::new))
    }
    fn save(
        &mut self,
        state: &[u8],
    ) -> Result<(), mdbn_replica::replica::ApprovalPersistenceError> {
        *self.0.lock().unwrap() = Some(state.to_vec());
        Ok(())
    }
}

async fn approval(
    rt: &Runtime,
    op: mdbn_daemon::runtime::DeviceApprovalOp,
) -> Result<mdbn_daemon::runtime::DeviceApprovalReply, Box<mdbn_wire::client::Problem>> {
    rt.device_approval(op).await.expect("runtime running")
}

/// Second-computer approval on a private collection, through the real log
/// service: A creates it and keys itself; B is enrolled with its commitment and
/// waits; A allows it (no code), B answers, A's key grant keys B, and a note
/// written on A opens on B. The peer inbox between them is the control plane's
/// (tested on its own); here the signed messages are handed across directly.
pub async fn run_private_approval(log: &str, dir: &Path) {
    use mdbn_daemon::runtime::{DeviceApprovalOp as Op, DeviceApprovalReply as Reply};
    use mdbn_replica::replica::{ApprovalDisposition, ApprovalPeerMessage};
    std::fs::create_dir_all(dir).unwrap();
    let cp = Arc::new(ControlPlane::new(CP_LABEL));
    let c = B16(random());
    let owner = B16(random());
    let a = Dev::new("private-a", DeviceKind::Desktop, owner);
    let b = Dev::new("private-b", DeviceKind::Desktop, owner);
    let requester =
        mdbn_replica::approval::NewDevice::new(c, b.keys(), &mut mdbn_local_host::OsEntropy);
    let journal = Journal::default();
    *journal.0.lock().unwrap() = Some(requester.state().to_vec());
    let genesis = cp.policy_item(
        c,
        1,
        B32([0; 32]),
        vec![
            PolicyOp::Genesis(Genesis {
                owner,
                root: mdbn_log_service::policy::key_id(&cp.root_pk()),
                state: CState::E2e,
            }),
            PolicyOp::MemberSet(MemberSet {
                account: owner,
                role: Role::Owner,
            }),
            a.enrol(),
            b.enrol_with(Some(B32(requester.commitment()))),
        ],
        1,
    );
    let pin = mdbn_wire::hash::chain_hash(&genesis).0;
    create_log(log, cp.clone(), c, genesis).await;
    let ra = open_with(dir, log, &cp, c, &a, random(), pin, CState::E2e);
    let rb = open_with(dir, log, &cp, c, &b, random(), pin, CState::E2e);
    let (sa, sb) = (host(&ra).await, host(&rb).await);

    // A keys itself (the initial rekey); B then sees B waiting, A sees it pending.
    let t0 = Instant::now();
    loop {
        let waiting = matches!(
            approval(&rb, Op::Waiting(sb, Box::new(journal.clone()), false)).await,
            Ok(Reply::Waiting {
                waiting: true,
                to_log: None,
                ..
            })
        );
        let pending = matches!(
            approval(&ra, Op::Pending(sa)).await,
            Ok(Reply::Pending(list)) if list.iter().any(|d| d.device == b.tk.id)
        );
        if waiting && pending {
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(60),
            "B never became a pending requester"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    println!(
        "PASS: B waits for approval and A lists it ({:?})",
        t0.elapsed()
    );

    approval(&ra, Op::Reject(sa, b.tk.id)).await.unwrap();
    assert!(matches!(
        approval(&ra, Op::Pending(sa)).await,
        Ok(Reply::Pending(list)) if list.is_empty()
    ));
    let Ok(Reply::Waiting {
        to_log: Some(commitment),
        ..
    }) = approval(&rb, Op::Waiting(sb, Box::new(journal.clone()), true)).await
    else {
        panic!("B did not renew its denied request")
    };
    assert!(matches!(
        approval(&ra, Op::Pending(sa)).await,
        Ok(Reply::Pending(list)) if list.is_empty()
    ));
    append_policy(
        log,
        &cp,
        c,
        vec![PolicyOp::ApprovalRequest(
            mdbn_wire::policy::ApprovalRequest {
                device: b.tk.id,
                sas_commit: commitment,
            },
        )],
    )
    .await;
    let renewal_started = Instant::now();
    loop {
        let pending = matches!(
            approval(&ra, Op::Pending(sa)).await,
            Ok(Reply::Pending(list)) if list.iter().any(|device| device.device == b.tk.id)
        );
        let logged = matches!(
            approval(&rb, Op::Waiting(sb, Box::new(journal.clone()), false)).await,
            Ok(Reply::Waiting {
                waiting: true,
                to_log: None,
                ..
            })
        );
        if pending && logged {
            break;
        }
        assert!(renewal_started.elapsed() < Duration::from_secs(60));
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    println!("PASS: Deny lasts until B's fresh commitment applies on both computers");

    // Listing prepares the exchange before the user's one final Allow.
    assert!(
        approval(&ra, Op::Allow(sa, b.tk.id, "000000".into()))
            .await
            .is_err()
    );
    let Ok(Reply::Envelope(challenge)) = approval(&ra, Op::Start(sa, b.tk.id)).await else {
        panic!("A did not start the exchange")
    };
    assert!(matches!(
        challenge.message,
        ApprovalPeerMessage::Challenge(_)
    ));
    let Ok(Reply::Envelope(reveal)) = approval(
        &rb,
        Op::Challenge(sb, challenge.clone(), Box::new(journal.clone())),
    )
    .await
    else {
        panic!("B did not answer the challenge")
    };
    // The same challenge is answered once only.
    assert!(
        approval(&rb, Op::Challenge(sb, challenge, Box::new(journal.clone())))
            .await
            .is_err()
    );
    assert!(matches!(
        approval(&ra, Op::Reveal(sa, reveal)).await,
        Ok(Reply::Done)
    ));
    let Ok(Reply::Code(Some(requester_code))) = approval(&rb, Op::Code(sb)).await else {
        panic!("B did not show the verification code")
    };
    let Ok(Reply::Pending(list)) = approval(&ra, Op::Pending(sa)).await else {
        panic!("A could not list the verification code")
    };
    let approver_code = list
        .iter()
        .find(|d| d.device == b.tk.id)
        .unwrap()
        .sas
        .as_ref()
        .unwrap();
    assert_eq!(
        approver_code, &requester_code,
        "both computers must show the same code"
    );
    assert_eq!(requester_code.len(), 6);
    let Ok(Reply::Allowed(intent, mut state)) =
        approval(&ra, Op::Allow(sa, b.tk.id, requester_code)).await
    else {
        panic!("A could not allow B")
    };
    let t1 = Instant::now();
    while !matches!(state, ApprovalDisposition::Applied { .. }) {
        assert!(
            !matches!(state, ApprovalDisposition::Refused(_)),
            "approval refused: {state:?}"
        );
        assert!(
            t1.elapsed() < Duration::from_secs(60),
            "key grant never applied: {state:?}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        state = match approval(&ra, Op::Disposition(sa, intent)).await {
            Ok(Reply::Disposition(d)) => d,
            _ => panic!("disposition"),
        };
    }
    println!("PASS: A's key grant applied ({:?})", t1.elapsed());

    // B is keyed: no longer waiting, and A's notes open there.
    std::fs::write(dir.join(a.label).join("from-a.md"), "private on A\n").unwrap();
    converge(
        &dir.join(b.label).join("from-a.md"),
        "private on A\n",
        Duration::from_secs(60),
    )
    .await;
    // Only now, keyed by A's grant, does B keep A as a trusted signer.
    assert!(matches!(
        approval(&rb, Op::Waiting(sb, Box::new(journal.clone()), false)).await,
        Ok(Reply::Waiting { waiting: false, trusted: Some(signer), .. }) if signer == a.tk.id
    ));
    assert!(
        matches!(approval(&ra, Op::Pending(sa)).await, Ok(Reply::Pending(list)) if list.is_empty())
    );
    // A real file watcher, two Private replicas, and the sealed log limit.
    let path = "from-b.md";
    let local = dir.join(b.label).join(path);
    let peer = dir.join(a.label).join(path);
    let original = format!("{}\n", "x".repeat(99)).repeat(3450);
    let edited = format!("{original}{}\n", "y".repeat(99));
    let wait = Duration::from_secs(60);
    for doc in [&original, &edited] {
        std::fs::write(&local, doc).unwrap();
        converge_bytes(&peer, doc.as_bytes(), wait).await;
    }

    let oversized = format!("{edited}{}", "z".repeat(400_000));
    std::fs::write(&local, &oversized).unwrap();
    tokio::time::timeout(wait, async {
        loop {
            let (_, notices) = rb.telemetry().await.unwrap();
            if notices
                .iter()
                .any(|n| n.code == "edit_refused" && n.path.as_deref() == Some(path))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the refused Private edit must be visible in daemon status");
    assert!(std::fs::read(&local).unwrap() == oversized.as_bytes());
    assert!(std::fs::read(&peer).unwrap() == edited.as_bytes());

    std::fs::write(&local, "corrected on B\n").unwrap();
    converge_bytes(&peer, b"corrected on B\n", wait).await;
    assert!(
        !rb.telemetry()
            .await
            .unwrap()
            .1
            .iter()
            .any(|n| n.code == "edit_refused" && n.path.as_deref() == Some(path))
    );
    ra.stop().await;
    rb.stop().await;
}

/// Wait until `path` holds exactly `want`.
async fn converge(path: &Path, want: &str, within: Duration) -> Duration {
    let t0 = Instant::now();
    loop {
        if std::fs::read_to_string(path).ok().as_deref() == Some(want) {
            return t0.elapsed();
        }
        if t0.elapsed() > within {
            panic!(
                "{} never became {want:?} (now {:?})",
                path.display(),
                std::fs::read_to_string(path).ok()
            );
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Wait until `path` holds exactly `want` (binary).
async fn converge_bytes(path: &Path, want: &[u8], within: Duration) {
    let t0 = Instant::now();
    loop {
        if std::fs::metadata(path).is_ok_and(|m| m.len() == want.len() as u64)
            && std::fs::read(path).ok().as_deref() == Some(want)
        {
            return;
        }
        if t0.elapsed() > within {
            panic!(
                "{} never held the expected {} bytes (now {:?} bytes)",
                path.display(),
                want.len(),
                std::fs::metadata(path).ok().map(|m| m.len())
            );
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Wait until `path` no longer exists.
async fn converge_gone(path: &Path, within: Duration) {
    let t0 = Instant::now();
    while path.exists() {
        if t0.elapsed() > within {
            panic!("{} was never removed", path.display());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// One cloud-copy collection on two desktops and the hosted runtime that keys them.
struct CloudCopy {
    cp: Arc<ControlPlane>,
    c: Uuid,
    b: Dev,
    rb_id: [u8; 16],
    pin: [u8; 32],
    t0: Instant,
    rh: Runtime,
    ra: Runtime,
    rb: Runtime,
    pa: std::path::PathBuf,
    pb: std::path::PathBuf,
}

/// Create a cloud-copy log at `log` and open hosted, A and B on it under `dir`.
async fn cloud_copy(log: &str, dir: &Path) -> CloudCopy {
    std::fs::create_dir_all(dir).unwrap();
    let cp = Arc::new(ControlPlane::new(CP_LABEL));
    let c = B16(random());
    let owner = B16(random());
    let hosted = Dev::new("hosted", DeviceKind::Hosted, SERVICE_ACCOUNT);
    let escrow = Dev::new("escrow", DeviceKind::Escrow, SERVICE_ACCOUNT);
    let a = Dev::new("desktop-a", DeviceKind::Desktop, owner);
    let b = Dev::new("desktop-b", DeviceKind::Desktop, owner);
    let genesis = cp.policy_item(
        c,
        1,
        B32([0; 32]),
        vec![
            PolicyOp::Genesis(Genesis {
                owner,
                root: mdbn_log_service::policy::key_id(&cp.root_pk()),
                state: CState::CloudCopy,
            }),
            PolicyOp::MemberSet(MemberSet {
                account: owner,
                role: Role::Owner,
            }),
            hosted.enrol(),
            escrow.enrol(),
            a.enrol(),
            b.enrol(),
        ],
        1,
    );
    let pin = mdbn_wire::hash::chain_hash(&genesis).0;
    create_log(log, cp.clone(), c, genesis).await;
    println!("PASS: created cloud-copy log {}", c.to_uuid_string());

    let t0 = Instant::now();
    let rh = open(dir, log, &cp, c, &hosted, random(), pin);
    let ra = open(dir, log, &cp, c, &a, random(), pin);
    let rb_id: [u8; 16] = random();
    let rb = open(dir, log, &cp, c, &b, rb_id, pin);
    CloudCopy {
        pa: dir.join(a.label),
        pb: dir.join(b.label),
        cp,
        c,
        b,
        rb_id,
        pin,
        t0,
        rh,
        ra,
        rb,
    }
}

/// The policy pins the SDK fixture scripts take, encoded as the app runtime
/// reads them.
fn sdk_pins(cp: &ControlPlane) -> Vec<u8> {
    mdbn_wire::cbor::encode(&Cbor::Array(vec![
        Cbor::Array(vec![Cbor::Array(vec![
            mdbn_replica::policy::key_id(&cp.root_pk().0).to_cbor(),
            cp.root_pk().to_cbor(),
        ])]),
        Cbor::Array(vec![Cbor::Array(vec![
            mdbn_replica::policy::key_id(&cp.transport_key().verifying_key().to_bytes()).to_cbor(),
            B32(cp.transport_key().verifying_key().to_bytes()).to_cbor(),
            mdbn_replica::policy::key_id(&cp.root_pk().0).to_cbor(),
        ])]),
    ]))
    .unwrap()
}

/// A host session that asked for presence, with its outbound frames.
async fn presence_host(
    rt: &Runtime,
) -> (
    mdbn_replica::api::SessionId,
    tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
) {
    use mdbn_wire::client::{ClientFrame, ClientRequest, HelloParams};
    let hello = ClientFrame::Request(ClientRequest {
        id: 0,
        method: "hello".into(),
        params: HelloParams {
            versions: vec![mdbn_wire::common::Version { major: 1, minor: 0 }],
            client_name: "sync-pair-presence".into(),
            client_version: "0".into(),
            features: Some(vec!["presence-v1".into()]),
            timezone: None,
        }
        .to_cbor(),
    })
    .to_bytes()
    .unwrap();
    let (session, response, out) = rt
        .hello(mdbn_replica::api::SessionAuth::Host, hello)
        .await
        .unwrap();
    let session = session.unwrap_or_else(|| {
        panic!(
            "host hello refused: {:?}",
            ClientFrame::from_bytes(&response)
        )
    });
    (session, out)
}

/// One presence request on `session`: `{0: record}` or `{0: record, 1: state}`.
fn presence_call(
    rt: &Runtime,
    session: mdbn_replica::api::SessionId,
    id: u64,
    method: &str,
    record: Uuid,
    state: Option<&str>,
) {
    use mdbn_wire::client::{ClientFrame, ClientRequest};
    use mdbn_wire::common::Value;
    let mut params = vec![(Cbor::Uint(0), record.to_cbor())];
    if let Some(state) = state {
        params.push((Cbor::Uint(1), Value::Text(state.into()).to_cbor()));
    }
    let frame = ClientFrame::Request(ClientRequest {
        id,
        method: method.into(),
        params: Cbor::Map(params),
    });
    assert!(rt.frame(session, frame.to_bytes().unwrap()), "runtime gone");
}

/// Read `out` until a presence push for `record` lists exactly `want` (the
/// peers' states, in any order). A refused request fails at once.
async fn presence_until(
    out: &mut tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
    record: Uuid,
    want: &[&str],
    within: Duration,
    what: &str,
) -> Duration {
    use mdbn_wire::client::{ClientFrame, Peer};
    use mdbn_wire::common::Value;
    let started = Instant::now();
    let mut last = None;
    loop {
        let left = within
            .checked_sub(started.elapsed())
            .unwrap_or_else(|| panic!("{what}: wanted {want:?}, last saw {last:?}"));
        let Ok(frame) = tokio::time::timeout(left, out.recv()).await else {
            panic!("{what}: wanted {want:?}, last saw {last:?}");
        };
        match ClientFrame::from_bytes(&frame.expect("session closed")).unwrap() {
            ClientFrame::Response(r) => {
                assert!(r.problem.is_none(), "{what}: refused: {:?}", r.problem)
            }
            ClientFrame::Push(push) if push.kind == "presence" => {
                let Cbor::Map(fields) = &push.payload else {
                    panic!("presence push is not a map")
                };
                let field = |k| {
                    fields
                        .iter()
                        .find(|(key, _)| *key == Cbor::Uint(k))
                        .map(|(_, v)| v)
                };
                if field(0) != Some(&record.to_cbor()) {
                    continue;
                }
                let Some(Cbor::Array(peers)) = field(1) else {
                    panic!("presence push has no peers")
                };
                let mut states: Vec<String> = peers
                    .iter()
                    .map(|p| match Peer::from_cbor(p).unwrap().state {
                        Value::Text(t) => t,
                        other => panic!("unexpected presence state {other:?}"),
                    })
                    .collect();
                states.sort();
                let mut want: Vec<String> = want.iter().map(|s| s.to_string()).collect();
                want.sort();
                if states == want {
                    return started.elapsed();
                }
                last = Some(states);
            }
            _ => {}
        }
    }
}

/// Presence between two desktops through the log service's ephemeral streams:
/// each sees the other on a record, a change of state arrives after `idle` with
/// nothing sent in between (long enough for a Durable Object host to
/// hibernate), a leave empties the list, and so does the other desktop
/// stopping without leaving.
pub async fn run_presence(log: &str, dir: &Path, idle: Duration) {
    let CloudCopy {
        ra, rb, rh, pa, pb, ..
    } = cloud_copy(log, dir).await;
    // Both desktops hold the epoch key once a note has crossed.
    std::fs::write(pa.join("open.md"), "open on both\n").unwrap();
    converge(
        &pb.join("open.md"),
        "open on both\n",
        Duration::from_secs(60),
    )
    .await;

    let record = B16(random());
    let wait = Duration::from_secs(20);
    let (sa, mut out_a) = presence_host(&ra).await;
    let (sb, mut out_b) = presence_host(&rb).await;
    presence_call(&ra, sa, 1, "subscribe_presence", record, None);
    presence_call(&ra, sa, 2, "presence_join", record, Some("a reading"));
    presence_call(&rb, sb, 1, "subscribe_presence", record, None);
    presence_call(&rb, sb, 2, "presence_join", record, Some("b reading"));
    let t = presence_until(&mut out_a, record, &["b reading"], wait, "A sees B").await;
    presence_until(&mut out_b, record, &["a reading"], wait, "B sees A").await;
    println!("PASS: two desktops see each other on a record (A saw B after {t:?})");

    tokio::time::sleep(idle).await;
    presence_call(&rb, sb, 3, "presence_update", record, Some("b editing"));
    let t = presence_until(
        &mut out_a,
        record,
        &["b editing"],
        wait,
        "B's change after idling",
    )
    .await;
    println!("PASS: a change of state after {idle:?} idle arrived in {t:?}");

    presence_call(&ra, sa, 3, "presence_leave", record, None);
    presence_until(&mut out_b, record, &[], wait, "A left").await;
    presence_call(&ra, sa, 4, "presence_join", record, Some("a back"));
    presence_until(&mut out_b, record, &["a back"], wait, "A rejoined").await;
    presence_until(&mut out_a, record, &["b editing"], wait, "A sees B again").await;
    println!("PASS: leaving empties the list and rejoining fills it");

    tokio::time::sleep(idle).await;
    // B goes without leaving: only its connection closing tells A.
    rb.stop().await;
    let t = presence_until(&mut out_a, record, &[], wait, "B's desktop stopped").await;
    println!("PASS: a desktop that stopped after {idle:?} idle disappeared in {t:?}");
    ra.stop().await;
    rh.stop().await;
}

/// A host session that asked for rooms, with its outbound frames.
async fn room_host(
    rt: &Runtime,
) -> (
    mdbn_replica::api::SessionId,
    tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
) {
    use mdbn_wire::client::{ClientFrame, ClientRequest, HelloParams, HelloResult};
    let hello = ClientFrame::Request(ClientRequest {
        id: 0,
        method: "hello".into(),
        params: HelloParams {
            versions: vec![mdbn_wire::common::Version { major: 1, minor: 0 }],
            client_name: "sync-pair-room".into(),
            client_version: "0".into(),
            features: Some(vec!["room-v1".into()]),
            timezone: None,
        }
        .to_cbor(),
    })
    .to_bytes()
    .unwrap();
    let (session, response, out) = rt
        .hello(mdbn_replica::api::SessionAuth::Host, hello)
        .await
        .unwrap();
    let answer = ClientFrame::from_bytes(&response).unwrap();
    let ClientFrame::Response(r) = &answer else {
        panic!("host hello answered {answer:?}")
    };
    let granted = HelloResult::from_cbor(r.result.as_ref().expect("hello refused")).unwrap();
    assert!(
        granted.features.iter().any(|f| f == "room-v1"),
        "the desktop replica serves rooms: {:?}",
        granted.features
    );
    (session.expect("session"), out)
}

fn room_call(
    rt: &Runtime,
    session: mdbn_replica::api::SessionId,
    id: u64,
    method: &str,
    params: Cbor,
) {
    use mdbn_wire::client::{ClientFrame, ClientRequest};
    let frame = ClientFrame::Request(ClientRequest {
        id,
        method: method.into(),
        params,
    });
    assert!(rt.frame(session, frame.to_bytes().unwrap()), "runtime gone");
}

/// Read `out` until `pick` takes a frame. A refused request fails at once.
async fn room_until<T>(
    out: &mut tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
    within: Duration,
    what: &str,
    mut pick: impl FnMut(&mdbn_wire::client::ClientFrame) -> Option<T>,
) -> T {
    use mdbn_wire::client::ClientFrame;
    let started = Instant::now();
    loop {
        let left = within
            .checked_sub(started.elapsed())
            .unwrap_or_else(|| panic!("{what}: nothing in {within:?}"));
        let Ok(frame) = tokio::time::timeout(left, out.recv()).await else {
            panic!("{what}: nothing in {within:?}");
        };
        let frame = ClientFrame::from_bytes(&frame.expect("session closed")).unwrap();
        if let ClientFrame::Response(r) = &frame {
            assert!(r.problem.is_none(), "{what}: refused: {:?}", r.problem);
        }
        if let Some(found) = pick(&frame) {
            return found;
        }
    }
}

/// The result of request `id`.
fn room_result(id: u64) -> impl FnMut(&mdbn_wire::client::ClientFrame) -> Option<Cbor> {
    move |frame| match frame {
        mdbn_wire::client::ClientFrame::Response(r) if r.id == id => {
            Some(r.result.clone().unwrap_or(Cbor::Null))
        }
        _ => None,
    }
}

/// The fields of the next `kind` push for `record`.
fn room_push(
    kind: &'static str,
    record: Uuid,
) -> impl FnMut(&mdbn_wire::client::ClientFrame) -> Option<Vec<(Cbor, Cbor)>> {
    move |frame| match frame {
        mdbn_wire::client::ClientFrame::Push(push) if push.kind == kind => {
            let Cbor::Map(fields) = &push.payload else {
                panic!("{kind} push is not a map")
            };
            (room_field(fields, 0) == Some(&record.to_cbor())).then(|| fields.clone())
        }
        _ => None,
    }
}

fn room_field(fields: &[(Cbor, Cbor)], key: u64) -> Option<&Cbor> {
    fields
        .iter()
        .find(|(k, _)| *k == Cbor::Uint(key))
        .map(|(_, v)| v)
}

/// Depending on when the other device joined, its membership arrives in the
/// join result or a later roster push.
async fn other_room_writer(
    out: &mut tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
    record: Uuid,
    joined: &mdbn_wire::client::RoomJoinResult,
    wait: Duration,
    what: &str,
) -> Vec<u8> {
    use mdbn_wire::client::RoomMember;
    let other = |members: &[RoomMember], linked: bool| match members {
        [peer] if linked && peer.writer => Some(peer.id.0.clone()),
        _ => None,
    };
    if let Some(id) = other(&joined.members, joined.link) {
        return id;
    }
    let mut members = room_push("room_members", record);
    room_until(out, wait, what, |frame| {
        let fields = members(frame)?;
        let list = Vec::from_cbor(room_field(&fields, 1)?).unwrap();
        other(&list, room_field(&fields, 2) == Some(&Cbor::Bool(true)))
    })
    .await
}

/// A live room between two desktops (`replica-client-api.md` §15) through the
/// log service: both are given the same confirmed record, each is told the
/// other is there, a frame crosses signed by one device and verified by the
/// other, and a checkpoint reaches both sessions with its data and both
/// folders with its text.
pub async fn run_rooms(log: &str, dir: &Path) {
    use mdbn_wire::client::{Receipt, ReceiptState, RoomJoinResult, SubmitParams, WaitFor};
    use mdbn_wire::common::{Bytes, Text};
    use mdbn_wire::hash::sha256;
    use mdbn_wire::intent::{BodyEdit, Create, Op, Update};

    let CloudCopy {
        ra, rb, rh, pa, pb, ..
    } = cloud_copy(log, dir).await;
    let wait = Duration::from_secs(20);
    let (sa, mut out_a) = room_host(&ra).await;
    let (sb, mut out_b) = room_host(&rb).await;
    let submit = |ops: Vec<Op>, room: Option<Vec<u8>>| {
        SubmitParams {
            ops,
            mutation_id: None,
            conflict_mode: None,
            timezone: None,
            allow_partial: None,
            mutation_ids: None,
            dry_run: None,
            include: None,
            wait: Some(WaitFor::Confirmed),
            validation: None,
            source: None,
            room: room.map(Bytes),
        }
        .to_cbor()
    };
    let confirmed = |result: Cbor| {
        let receipt = Vec::<Receipt>::from_cbor(&result).unwrap().remove(0);
        assert_eq!(
            receipt.state,
            ReceiptState::Confirmed,
            "{:?}",
            receipt.problem
        );
        receipt.seq.expect("a confirmed receipt has a position")
    };

    let record = B16(random());
    room_call(
        &ra,
        sa,
        1,
        "submit",
        submit(
            vec![Op::Create(Create {
                id: record,
                path: Some("room.md".into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("Hello\n".into())),
            })],
            None,
        ),
    );
    let created = confirmed(room_until(&mut out_a, wait, "A's note", room_result(1)).await);
    converge(&pb.join("room.md"), "Hello\n", Duration::from_secs(60)).await;

    let join = Cbor::Map(vec![(Cbor::Uint(0), record.to_cbor())]);
    room_call(&ra, sa, 2, "room_join", join.clone());
    room_call(&rb, sb, 2, "room_join", join);
    let joined_a = room_until(&mut out_a, wait, "A joins", room_result(2)).await;
    let joined_b = room_until(&mut out_b, wait, "B joins", room_result(2)).await;
    let joined_a = RoomJoinResult::from_cbor(&joined_a).unwrap();
    let joined_b = RoomJoinResult::from_cbor(&joined_b).unwrap();
    assert_eq!(joined_a.head, joined_b.head, "one confirmed record");
    assert_eq!(joined_a.head.seq, created);
    assert_eq!(joined_a.head.body, "Hello\n");
    assert!(joined_a.writer && joined_b.writer);

    // Each is told the other device is there, as a writer, on a joined stream.
    let b_device = other_room_writer(&mut out_a, record, &joined_a, wait, "A sees B").await;
    let a_device = other_room_writer(&mut out_b, record, &joined_b, wait, "B sees A").await;
    assert_ne!(a_device, b_device, "each roster names the other device");
    assert_eq!(a_device[..], joined_a.member.0[..16]);
    assert_eq!(b_device[..], joined_b.member.0[..16]);
    println!("PASS: two desktops join one room from the same confirmed record");

    // A frame: sealed and signed by A's device, verified by B's replica.
    room_call(
        &ra,
        sa,
        3,
        "room_send",
        Cbor::Map(vec![
            (Cbor::Uint(0), record.to_cbor()),
            (Cbor::Uint(1), Cbor::Bytes(b"typing".to_vec())),
        ]),
    );
    let frame = room_until(
        &mut out_b,
        wait,
        "A's frame",
        room_push("room_frame", record),
    )
    .await;
    assert_eq!(room_field(&frame, 1), Some(&Cbor::Bytes(a_device.clone())));
    assert_eq!(room_field(&frame, 2), Some(&Cbor::Bool(true)));
    assert_eq!(
        room_field(&frame, 3),
        Some(&Cbor::Bytes(b"typing".to_vec()))
    );
    println!("PASS: a room frame crossed, signed by its device");

    // B checkpoints the room: both sessions get the entry with its data.
    let data = vec![0xa3, 0x00, 0x01, 0x01, 0x18, 0x29, 0x02, 0x42, 0x00, 0x00];
    room_call(
        &rb,
        sb,
        4,
        "submit",
        submit(
            vec![Op::Update(Update {
                id: record,
                patch: None,
                unset: None,
                add: None,
                remove: None,
                body: None,
                body_edits: Some(vec![BodyEdit {
                    start: 0,
                    end: 0,
                    insert: "Oh. ".into(),
                }]),
                body_base: Some(sha256(b"Hello\n")),
                body_base_text: None,
                base: None,
                if_revision: Some(joined_b.head.revision),
                update_refs: None,
            })],
            Some(data.clone()),
        ),
    );
    let mut saved = None;
    for (out, what) in [
        (&mut out_b, "B's own entry"),
        (&mut out_a, "B's entry at A"),
    ] {
        let entry = room_until(out, wait, what, room_push("room_entry", record)).await;
        let Some(Cbor::Uint(seq)) = room_field(&entry, 1) else {
            panic!("{what}: no position")
        };
        assert!(*seq > created, "{what}");
        assert_eq!(
            room_field(&entry, 3),
            Some(&Cbor::Text("Oh. Hello\n".into())),
            "{what}"
        );
        assert_eq!(
            room_field(&entry, 4),
            Some(&Cbor::Bytes(data.clone())),
            "{what}"
        );
        assert_eq!(room_field(&entry, 5), None, "{what}: not a reset");
        assert_eq!(*saved.get_or_insert(*seq), *seq, "one entry, one position");
    }
    assert_eq!(
        Some(confirmed(
            room_until(&mut out_b, wait, "the checkpoint's receipt", room_result(4)).await
        )),
        saved
    );
    converge(&pa.join("room.md"), "Oh. Hello\n", Duration::from_secs(60)).await;
    converge(&pb.join("room.md"), "Oh. Hello\n", Duration::from_secs(60)).await;
    println!("PASS: a room checkpoint reached both sessions and both folders");

    ra.stop().await;
    rb.stop().await;
    rh.stop().await;
}

/// The same app-runtime WASM, push socket and enrolled desktop for both tests.
pub enum SdkScenario {
    Presence(Duration),
    Room,
}

/// Start the Node participant and drive the native side through the real log service.
pub async fn run_sdk_pair(log: &str, dir: &Path, scenario: SdkScenario, node: &str, wasm: &str) {
    std::fs::create_dir_all(dir).unwrap();
    let cp = Arc::new(ControlPlane::new(CP_LABEL));
    let c = B16(random());
    let owner = B16(random());
    let hosted = Dev::new("presence-hosted", DeviceKind::Hosted, SERVICE_ACCOUNT);
    let escrow = Dev::new("presence-escrow", DeviceKind::Escrow, SERVICE_ACCOUNT);
    let app = Dev::new("presence-sdk", DeviceKind::AppRuntime, owner);
    let a = Dev::new("presence-a", DeviceKind::Desktop, owner);
    let genesis = cp.policy_item(
        c,
        1,
        B32([0; 32]),
        vec![
            PolicyOp::Genesis(Genesis {
                owner,
                root: mdbn_log_service::policy::key_id(&cp.root_pk()),
                state: CState::CloudCopy,
            }),
            PolicyOp::MemberSet(MemberSet {
                account: owner,
                role: Role::Owner,
            }),
            hosted.enrol(),
            escrow.enrol(),
            a.enrol(),
            app.enrol(),
        ],
        1,
    );
    let pin = mdbn_wire::hash::chain_hash(&genesis).0;
    create_log(log, cp.clone(), c, genesis).await;
    let rh = open(dir, log, &cp, c, &hosted, random(), pin);
    let ra = open(dir, log, &cp, c, &a, random(), pin);

    let record = B16(random());
    let stage = dir.join("sdk-stage");
    let command = dir.join("sdk-command");
    let fixture = serde_json::json!({
        "publicConformanceFixture": true,
        "scenario": match scenario { SdkScenario::Presence(_) => "presence", SdkScenario::Room => "room" },
        "collection": c.to_uuid_string(),
        "device": app.tk.id.to_uuid_string(),
        "desktop": a.tk.id.to_uuid_string(),
        "account": owner.to_uuid_string(),
        "sign": mdbn_daemon::secrets::hex(&app.secrets().sign_sk),
        "kem": mdbn_daemon::secrets::hex(&app.kem_sk),
        "signPublic": mdbn_daemon::secrets::hex(&app.tk.pk().0),
        "token": cp.device_token_for(&app.tk, now_ms() + 15 * 60_000, Some(c)),
        "log": log,
        "genesis": pin,
        "root": mdbn_daemon::secrets::hex(&cp.root_pk().0),
        "pins": mdbn_daemon::secrets::hex(&sdk_pins(&cp)),
        "record": record.to_uuid_string(),
        "stage": stage,
        "command": command,
    });
    let path = dir.join("sdk-fixture.json");
    std::fs::write(&path, serde_json::to_vec(&fixture).unwrap()).unwrap();
    let script = std::env::current_exe()
        .unwrap()
        .ancestors()
        .nth(4)
        .unwrap()
        .join("packages/sdk/scripts/app-presence-native-pair.mjs");
    let mut child = tokio::process::Command::new(node)
        .arg(script)
        .arg(path)
        .arg(wasm)
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let desktop = async {
        match scenario {
            SdkScenario::Presence(idle) => sdk_presence_peer(&ra, record, dir, idle).await,
            SdkScenario::Room => {
                sdk_room_peer(
                    &ra,
                    record,
                    app.tk.id,
                    dir,
                    &dir.join(a.label).join("room.md"),
                )
                .await
            }
        }
    };
    let sdk = async {
        let status = child.wait().await.unwrap();
        assert!(status.success(), "the SDK participant failed: {status}");
    };
    // Report an SDK assertion even when the desktop is still waiting for a
    // frame the SDK would have sent.
    tokio::pin!(desktop, sdk);
    tokio::select! {
        () = &mut sdk => desktop.await,
        () = &mut desktop => tokio::time::timeout(Duration::from_secs(60), sdk)
            .await.expect("the SDK participant did not exit"),
    }
    ra.stop().await;
    rh.stop().await;
}

async fn sdk_presence_peer(ra: &Runtime, record: Uuid, dir: &Path, idle: Duration) {
    let stage = dir.join("sdk-stage");
    let command = dir.join("sdk-command");
    let wait = Duration::from_secs(60);
    let (sa, mut out_a) = presence_host(ra).await;
    presence_call(ra, sa, 1, "subscribe_presence", record, None);
    presence_call(ra, sa, 2, "presence_join", record, Some("a reading"));
    let t = presence_until(&mut out_a, record, &["sdk reading"], wait, "A sees the app").await;
    converge(&stage, "joined", wait).await;
    println!("PASS: a desktop and the SDK app see each other (A saw the app after {t:?})");

    tokio::time::sleep(idle).await;
    presence_call(ra, sa, 3, "presence_update", record, Some("a editing"));
    std::fs::write(&command, "edit").unwrap();
    let t = presence_until(
        &mut out_a,
        record,
        &["sdk editing"],
        wait,
        "the app's change",
    )
    .await;
    converge(&stage, "edited", wait).await;
    println!("PASS: changes crossed both ways after {idle:?} idle (the app's in {t:?})");

    std::fs::write(&command, "hide").unwrap();
    let t = presence_until(&mut out_a, record, &[], wait, "the app's socket suspended").await;
    converge(&stage, "hidden", wait).await;
    println!("PASS: the app dropped out {t:?} after its push socket was suspended");
    tokio::time::sleep(idle).await;
    std::fs::write(&command, "show").unwrap();
    let t = presence_until(
        &mut out_a,
        record,
        &["sdk editing"],
        wait,
        "the app resumed",
    )
    .await;
    converge(&stage, "shown", wait).await;
    println!(
        "PASS: the app returned {t:?} after its push socket resumed, and saw the desktop again"
    );

    tokio::time::sleep(idle).await;
    std::fs::write(&command, "close").unwrap();
    let t = presence_until(&mut out_a, record, &[], wait, "the app closed").await;
    println!("PASS: the app disappeared {t:?} after closing without leaving");
}

async fn sdk_room_peer(ra: &Runtime, record: Uuid, sdk_id: Uuid, dir: &Path, note: &Path) {
    let wait = Duration::from_secs(60);
    let stage = dir.join("sdk-stage");
    let command = dir.join("sdk-command");
    converge(&stage, "room open", wait).await;
    converge(note, "Hello\n", wait).await;
    let (session, mut out) = room_host(ra).await;
    room_call(
        ra,
        session,
        1,
        "room_join",
        Cbor::Map(vec![(Cbor::Uint(0), record.to_cbor())]),
    );
    let result = room_until(&mut out, wait, "desktop joins SDK room", room_result(1)).await;
    let joined = mdbn_wire::client::RoomJoinResult::from_cbor(&result).unwrap();
    assert!(joined.writer);
    assert_eq!(joined.head.body, "Hello\n");
    let peer = other_room_writer(
        &mut out,
        record,
        &joined,
        wait,
        "SDK writer in desktop roster",
    )
    .await;
    assert_eq!(peer, sdk_id.0);
    room_call(
        ra,
        session,
        2,
        "room_send",
        Cbor::Map(vec![
            (Cbor::Uint(0), record.to_cbor()),
            (Cbor::Uint(1), Cbor::Bytes(b"desktop frame".to_vec())),
        ]),
    );
    let mut frames = room_push("room_frame", record);
    room_until(&mut out, wait, "SDK frame on desktop", |frame| {
        let fields = frames(frame)?;
        (room_field(&fields, 3) == Some(&Cbor::Bytes(b"SDK frame".to_vec()))).then(|| {
            assert_eq!(
                room_field(&fields, 1),
                Some(&Cbor::Bytes(sdk_id.0.to_vec()))
            );
            assert_eq!(room_field(&fields, 2), Some(&Cbor::Bool(true)));
        })
    })
    .await;
    std::fs::write(&command, "checkpoint").unwrap();
    let entry = room_until(
        &mut out,
        wait,
        "SDK checkpoint on desktop",
        room_push("room_entry", record),
    )
    .await;
    assert!(matches!(room_field(&entry, 1), Some(Cbor::Uint(seq)) if *seq > joined.head.seq));
    assert_eq!(
        room_field(&entry, 3),
        Some(&Cbor::Text("SDK Hello\n".into()))
    );
    assert!(matches!(room_field(&entry, 4), Some(Cbor::Bytes(data)) if !data.is_empty()));
    assert_eq!(room_field(&entry, 5), None, "checkpoint, not a reset");
    converge(note, "SDK Hello\n", wait).await;
    println!(
        "PASS: SDK app and desktop share membership, exchange frames and confirm the SDK checkpoint"
    );
}

/// Incompressible pseudo-random bytes for an attachment of `size`.
fn noise(size: usize) -> Vec<u8> {
    let mut bin = vec![0u8; size];
    let mut seed = u64::from_le_bytes(random());
    for b in bin.iter_mut() {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        *b = seed as u8;
    }
    bin
}

/// Run the whole scenario against the log service at `log` (loopback, pinned to
/// the `conformance` test control plane), with scratch folders under `dir`.
pub async fn run(log: &str, dir: &Path, attach_bytes: usize) {
    let CloudCopy {
        cp,
        c,
        b,
        rb_id,
        pin,
        t0,
        rh,
        ra,
        rb,
        pa,
        pb,
    } = cloud_copy(log, dir).await;

    std::fs::write(pa.join("from-a.md"), "written on A\n").unwrap();
    let t = converge(
        &pb.join("from-a.md"),
        "written on A\n",
        Duration::from_secs(60),
    )
    .await;
    println!(
        "PASS: A -> B in {t:?} ({:?} after open; hosted keyed both desktops)",
        t0.elapsed()
    );
    std::fs::write(pb.join("from-b.md"), "written on B\n").unwrap();
    let t = converge(
        &pa.join("from-b.md"),
        "written on B\n",
        Duration::from_secs(30),
    )
    .await;
    println!("PASS: B -> A in {t:?}");

    std::fs::create_dir_all(pa.join("bulk")).unwrap();
    for i in 0..4000 {
        std::fs::write(pa.join(format!("bulk/{i}.md")), "[test] bulk sync\n").unwrap();
    }
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut progress_seen = false;
    loop {
        let (status, _) = tokio::time::timeout(Duration::from_secs(5), ra.telemetry())
            .await
            .expect("synced status blocked behind bulk ingest")
            .unwrap();
        progress_seen |= status.pending > 0;
        tokio::time::timeout(Duration::from_secs(5), ra.grants_barrier())
            .await
            .expect("synced control blocked behind bulk ingest");
        let (peer, _) = tokio::time::timeout(Duration::from_secs(5), rb.telemetry())
            .await
            .expect("peer status blocked behind bulk ingest")
            .unwrap();
        if [&status, &peer].into_iter().all(|s| {
            s.pending == 0
                && s.confirmed_record_digest
                    .as_ref()
                    .is_some_and(|d| d.records == 4002)
        }) {
            break;
        }
        assert!(Instant::now() < deadline, "bulk sync did not converge");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(progress_seen, "bulk sync work was never visible");
    println!("PASS: 4,000-file synced ingest kept status/control responsive and converged");

    // Attachments (attachment-v1): a binary file dropped into A's folder is
    // uploaded as sealed chunk objects, then fetched, authenticated and placed on
    // B; a rename moves it on B without a refetch; a delete removes it on B.
    // Over 1 MiB, sealed chunks use the staged direct transfer
    // (log-service-api §6): `--attach-bytes 52428800` exercises it.
    std::fs::create_dir_all(pa.join("assets")).unwrap();
    let bin = noise(attach_bytes);
    let t = Instant::now();
    std::fs::write(pa.join("assets/drop.bin"), &bin).unwrap();
    converge_bytes(&pb.join("assets/drop.bin"), &bin, Duration::from_secs(300)).await;
    let (status, _) = ra.telemetry().await.unwrap();
    assert_ne!(
        status.last_error.as_deref(),
        Some("integrity"),
        "confirming the uploader's own attachment must tolerate retired touch-index entries"
    );
    println!(
        "PASS: attachment {} bytes A -> B in {:?} (byte-identical on B)",
        bin.len(),
        t.elapsed()
    );
    let t = Instant::now();
    std::fs::rename(pa.join("assets/drop.bin"), pa.join("assets/moved.bin")).unwrap();
    converge_bytes(&pb.join("assets/moved.bin"), &bin, Duration::from_secs(120)).await;
    converge_gone(&pb.join("assets/drop.bin"), Duration::from_secs(60)).await;
    println!(
        "PASS: attachment rename on A reached B in {:?}",
        t.elapsed()
    );
    let t = Instant::now();
    std::fs::remove_file(pa.join("assets/moved.bin")).unwrap();
    converge_gone(&pb.join("assets/moved.bin"), Duration::from_secs(120)).await;
    println!(
        "PASS: attachment delete on A reached B in {:?}",
        t.elapsed()
    );
    let small: Vec<u8> = (0..200_000u32).map(|i| (i * 31 % 251) as u8).collect();
    std::fs::write(pb.join("from-b.png"), &small).unwrap();
    converge_bytes(&pa.join("from-b.png"), &small, Duration::from_secs(120)).await;
    println!("PASS: small attachment B -> A");

    // Where the time goes (both runtimes up): A ingests the file (no watcher: the
    // periodic rescan plus the store's quiescence window), appends; the log pushes the
    // new head; B reads, applies and materializes.
    for i in 0..5 {
        let before = ra.status().await.unwrap().confirmed_through;
        let path = format!("latency-{i}.md");
        let t = Instant::now();
        std::fs::write(pa.join(&path), format!("latency probe {i}\n")).unwrap();
        let (mut a_conf, mut b_conf, mut b_disk) = (None, None, None);
        while b_disk.is_none() || b_conf.is_none() || a_conf.is_none() {
            let sa = ra.status().await.unwrap();
            if a_conf.is_none() && sa.confirmed_through > before && sa.pending == 0 {
                a_conf = Some((t.elapsed(), sa.confirmed_through));
            }
            if let (None, Some((_, seq))) = (b_conf, a_conf)
                && rb.status().await.unwrap().confirmed_through >= seq
            {
                b_conf = Some(t.elapsed());
            }
            if b_disk.is_none() && pb.join(&path).exists() {
                b_disk = Some(t.elapsed());
            }
            if t.elapsed() > Duration::from_secs(30) {
                panic!("latency probe {i} stuck");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let (ac, _) = a_conf.unwrap();
        println!(
            "latency {i}: A ingested+confirmed {:?}, B confirmed +{:?}, B file +{:?} (total {:?})",
            ac,
            b_conf.unwrap().saturating_sub(ac),
            b_disk.unwrap().saturating_sub(b_conf.unwrap()),
            b_disk.unwrap()
        );
    }

    // Offline edits: B stops, both sides edit, B comes back.
    rb.stop().await;
    drop(rb);
    std::fs::write(pa.join("while-b-off.md"), "A wrote while B was off\n").unwrap();
    std::fs::write(pb.join("b-offline.md"), "B wrote offline\n").unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    let rb = open(dir, log, &cp, c, &b, rb_id, pin);
    let t = converge(
        &pb.join("while-b-off.md"),
        "A wrote while B was off\n",
        Duration::from_secs(60),
    )
    .await;
    println!("PASS: B caught up with A's offline-period write in {t:?} after restart");
    let t = converge(
        &pa.join("b-offline.md"),
        "B wrote offline\n",
        Duration::from_secs(60),
    )
    .await;
    println!("PASS: B's offline write reached A in {t:?}");

    // Conflict: the same file edited on both sides while B is stopped. The log
    // orders them; the replicas converge on one confirmed state with the conflict
    // recorded, and the losing device's disk edit is held, never overwritten.
    rb.stop().await;
    drop(rb);
    std::fs::write(pa.join("from-a.md"), "A's edit\n").unwrap();
    std::fs::write(pb.join("from-a.md"), "B's edit\n").unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    let rb = open(dir, log, &cp, c, &b, rb_id, pin);
    let t1 = Instant::now();
    loop {
        let (sa, sb, sh) = (
            ra.status().await.unwrap(),
            rb.status().await.unwrap(),
            rh.status().await.unwrap(),
        );
        let same = sa.confirmed_through == sb.confirmed_through
            && sb.confirmed_through == sh.confirmed_through
            && sa.pending == 0
            && sb.pending == 0;
        let (da, db, dh) = (
            ra.confirmed_digest().await,
            rb.confirmed_digest().await,
            rh.confirmed_digest().await,
        );
        if let Some((n, d)) = da
            && same
            && da == db
            && db == dh
            && sa.unresolved >= 1
            && sb.unresolved >= 1
            && sa.holds + sb.holds >= 1
        {
            println!(
                "PASS: concurrent edits converged in {:?}: confirmed through {}, the same {n} confirmed records on A, B and hosted (digest {}), conflict recorded (A unresolved {} holds {}, B unresolved {} holds {})",
                t1.elapsed(),
                sa.confirmed_through,
                mdbn_wire::render::hex(&d[..8]),
                sa.unresolved,
                sa.holds,
                sb.unresolved,
                sb.holds
            );
            break;
        }
        if t1.elapsed() > Duration::from_secs(60) {
            panic!("conflict never converged: A {sa:?} B {sb:?} H {sh:?}");
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    println!(
        "disk (B's local edit is held, not overwritten): A {:?} / B {:?}",
        std::fs::read_to_string(pa.join("from-a.md")).ok(),
        std::fs::read_to_string(pb.join("from-a.md")).ok()
    );
    let listing = |p: &Path| {
        let mut v: Vec<String> = std::fs::read_dir(p)
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
            .collect();
        v.sort();
        v
    };
    println!("A files: {:?}", listing(&pa));
    println!("B files: {:?}", listing(&pb));
    ra.stop().await;
}

/// One status observation of a desktop runtime, as the daemon reports it.
#[derive(Debug, Clone)]
struct Observed {
    at: Duration,
    state: mdbn_daemon::control::CollectionState,
    pending: u64,
    confirmed_through: u64,
    head_known: u64,
    /// The watched file was in place with the expected bytes after the status read.
    in_place: bool,
}

/// Observe `rt` as the daemon's status does: the serving gate
/// ([`mdbn_daemon::runtime::synced_ready`]), reported through the counters
/// ([`mdbn_daemon::control::CollectionState::observed`]). The file is checked
/// after the status is read, so `in_place` cannot predate the reported state.
async fn observe(rt: &Runtime, t0: Instant, file: Option<(&Path, &[u8])>) -> Observed {
    use mdbn_daemon::control::CollectionState as S;
    let (status, caught_up, _, fence) = rt.readiness().await.expect("runtime stopped");
    let serving = match mdbn_daemon::runtime::synced_ready(&status, fence, caught_up, false) {
        Ok(true) => S::Ready,
        Ok(false) => S::Opening,
        Err(reason) => panic!("terminal readiness {reason}"),
    };
    let (counters, _) = rt.telemetry().await.expect("runtime stopped");
    let state = serving.observed(mdbn_daemon::registry::SyncMode::Synced, Some(&counters));
    let in_place = file.is_some_and(|(path, want)| {
        std::fs::metadata(path).is_ok_and(|m| m.len() == want.len() as u64)
            && std::fs::read(path).ok().as_deref() == Some(want)
    });
    Observed {
        at: t0.elapsed(),
        state,
        pending: counters.pending,
        confirmed_through: counters.confirmed_through,
        head_known: counters.head_known,
        in_place,
    }
}

/// #1122: a large file crosses from A to B over a slow transport (the caller
/// throttles `log`). Neither desktop may report `ready` while its counters show
/// unfinished work; once B knows a head that includes the file, B may not
/// report `ready` until the file is in place byte-identical; and A may not
/// report `ready` after noticing the file until its upload is confirmed.
pub async fn run_ready_waits_for_transfers(log: &str, dir: &Path, bytes: usize) {
    use mdbn_daemon::control::CollectionState as S;
    let p = cloud_copy(log, dir).await;
    std::fs::write(p.pa.join("warm.md"), "keyed\n").unwrap();
    converge(&p.pb.join("warm.md"), "keyed\n", Duration::from_secs(120)).await;
    let t0 = Instant::now();
    loop {
        let (a, b) = (
            observe(&p.ra, t0, None).await,
            observe(&p.rb, t0, None).await,
        );
        if a.state == S::Ready && b.state == S::Ready && a.confirmed_through == b.confirmed_through
        {
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(60),
            "never idle: A {a:?} B {b:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let bin = noise(bytes);
    let target = p.pb.join("large.bin");
    let t0 = Instant::now();
    std::fs::write(p.pa.join("large.bin"), &bin).unwrap();
    let (mut seen_a, mut seen_b) = (Vec::new(), Vec::new());
    loop {
        let a = observe(&p.ra, t0, None).await;
        let b = observe(&p.rb, t0, Some((&target, &bin))).await;
        let done = b.in_place
            && a.state == S::Ready
            && b.state == S::Ready
            && a.confirmed_through == b.confirmed_through;
        seen_a.push(a);
        seen_b.push(b);
        if done {
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(300),
            "transfer never finished: A {:?} B {:?}",
            seen_a.last(),
            seen_b.last()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let file_head = seen_a.last().unwrap().confirmed_through;

    for o in seen_a.iter().chain(&seen_b) {
        assert!(
            o.state != S::Ready || o.pending == 0,
            "ready with pending work: {o:?}"
        );
    }
    let noticed = seen_a
        .iter()
        .position(|o| o.pending > 0)
        .expect("A never counted the upload as pending");
    for o in &seen_a[noticed..] {
        assert!(
            o.state != S::Ready || o.confirmed_through >= file_head,
            "A ready before its upload was confirmed through {file_head}: {o:?}"
        );
    }
    let in_flight: Vec<&Observed> = seen_b
        .iter()
        .filter(|o| o.head_known >= file_head && !o.in_place)
        .collect();
    for o in &in_flight {
        assert_ne!(
            o.state,
            S::Ready,
            "B ready before the file was in place: {o:?}"
        );
    }
    // Not vacuous: the slow transfer was observed in flight on both sides.
    assert!(
        seen_a[noticed..].iter().any(|o| o.state == S::Syncing),
        "A's upload was never observed as syncing"
    );
    assert!(
        in_flight
            .iter()
            .any(|o| o.state == S::Syncing && o.pending > 0),
        "B's download was never observed in flight ({} B samples)",
        seen_b.len()
    );
    println!(
        "PASS: {bytes} bytes A -> B in {:?}; {} A and {} B samples, {} with B's download in flight, none ready early",
        seen_b.last().unwrap().at,
        seen_a.len(),
        seen_b.len(),
        in_flight.len()
    );
    p.ra.stop().await;
    p.rb.stop().await;
    p.rh.stop().await;
}

/// Both conversions over real LS sockets and real daemon actor/SQLite stores.
/// CP intent/floor/cancel and host-file projection are separate HTTP/PG tests.
pub async fn run_modes(log: &str, dir: &Path) {
    run_modes_sdk(log, dir, None).await;
}
pub async fn run_modes_sdk(log: &str, dir: &Path, sdk: Option<(&str, &str)>) {
    use mdbn_daemon::runtime::PrivateSwitchOp as P;
    use mdbn_wire::policy::{CollectionState, DeviceRevoke};
    let cp = Arc::new(ControlPlane::new(CP_LABEL));
    let c = B16(random());
    let owner = B16(random());
    let hosted = Dev::new("mode-hosted", DeviceKind::Hosted, SERVICE_ACCOUNT);
    let escrow = Dev::new("mode-escrow", DeviceKind::Escrow, SERVICE_ACCOUNT);
    let sdk_device = Dev::new("mode-sdk", DeviceKind::AppRuntime, owner);
    let a = Dev::new("mode-a", DeviceKind::Desktop, owner);
    let b = Dev::new("mode-b", DeviceKind::Desktop, owner);
    let genesis = cp.policy_item(
        c,
        1,
        B32([0; 32]),
        vec![
            PolicyOp::Genesis(Genesis {
                owner,
                root: mdbn_log_service::policy::key_id(&cp.root_pk()),
                state: CState::CloudCopy,
            }),
            PolicyOp::MemberSet(MemberSet {
                account: owner,
                role: Role::Owner,
            }),
            hosted.enrol(),
            escrow.enrol(),
            a.enrol(),
            b.enrol(),
            sdk_device.enrol(),
        ],
        1,
    );
    let original = genesis.clone();
    let pin = mdbn_wire::hash::chain_hash(&genesis).0;
    create_log(log, cp.clone(), c, genesis).await;
    let rh = open(dir, log, &cp, c, &hosted, random(), pin);
    let ra = open(dir, log, &cp, c, &a, random(), pin);
    let bid = random();
    let rb = open(dir, log, &cp, c, &b, bid, pin);
    let pa = dir.join(a.label);
    let pb = dir.join(b.label);
    std::fs::write(pa.join("cloud.md"), "initial cloud copy\n").unwrap();
    converge(
        &pb.join("cloud.md"),
        "initial cloud copy\n",
        Duration::from_secs(60),
    )
    .await;
    let mut sdk_child = if let Some((node, wasm)) = sdk {
        let pins = sdk_pins(&cp);
        let fixture = serde_json::json!({"publicConformanceFixture":true,"collection":c.to_uuid_string(),"device":sdk_device.tk.id.to_uuid_string(),"sign":mdbn_daemon::secrets::hex(&sdk_device.secrets().sign_sk),"kem":mdbn_daemon::secrets::hex(&sdk_device.kem_sk),"signPublic":mdbn_daemon::secrets::hex(&sdk_device.tk.pk().0),"token":cp.device_token_for(&sdk_device.tk,now_ms()+15*60_000,Some(c)),"log":log,"genesis":pin,"root":mdbn_daemon::secrets::hex(&cp.root_pk().0),"pins":mdbn_daemon::secrets::hex(&pins),"stage":dir.join("sdk-stage"),"command":dir.join("sdk-command"),"original":mdbn_daemon::secrets::hex(&original)});
        let path = dir.join("sdk-fixture.json");
        std::fs::write(&path, serde_json::to_vec(&fixture).unwrap()).unwrap();
        let executable = std::env::current_exe().unwrap();
        let script = executable
            .ancestors()
            .nth(4)
            .unwrap()
            .join("packages/sdk/scripts/app-mode-native-pair.mjs");
        Some(
            tokio::process::Command::new(node)
                .arg(script)
                .arg(path)
                .arg(wasm)
                .kill_on_drop(true)
                .spawn()
                .unwrap(),
        )
    } else {
        None
    };
    if sdk_child.is_some() {
        converge(&dir.join("sdk-stage"), "cloud", Duration::from_secs(60)).await;
        converge(
            &pa.join("sdk-cloud.md"),
            "written by SDK in cloud\n",
            Duration::from_secs(30),
        )
        .await;
    }
    assert!(matches!(
        ra.private_switch(P::Request, Arc::new(|| true)).await,
        Some(Ok(_))
    ));
    // Keep B online across the conditional CP policy and owner's rekey.
    // Read-only acceptance/status checks must not be replaced by a restart.
    rh.stop().await;
    drop(rh);
    append_policy(
        log,
        &cp,
        c,
        vec![
            PolicyOp::DeviceRevoke(DeviceRevoke {
                device: hosted.tk.id,
            }),
            PolicyOp::DeviceRevoke(DeviceRevoke {
                device: escrow.tk.id,
            }),
            PolicyOp::CollectionState(CollectionState {
                state: CState::E2e,
                compress: None,
                min_sem_major: None,
            }),
        ],
    )
    .await;
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if matches!(
            ra.private_switch(P::Accepted, Arc::new(|| true)).await,
            Some(Ok(Some(_)))
        ) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "native Private acceptance timed out"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if matches!(
            rb.private_switch(P::Accepted, Arc::new(|| true)).await,
            Some(Ok(Some(_)))
        ) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "online B did not observe Private cutover without restart"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    std::fs::write(
        pa.join("private-online.md"),
        "private while B stayed online\n",
    )
    .unwrap();
    converge(
        &pb.join("private-online.md"),
        "private while B stayed online\n",
        Duration::from_secs(30),
    )
    .await;
    println!("PASS: online B accepted Private cutover and new content without restart");
    rb.stop().await;
    drop(rb);
    let rb = open(dir, log, &cp, c, &b, bid, pin);
    std::fs::write(pa.join("private.md"), "private after restart\n").unwrap();
    converge(
        &pb.join("private.md"),
        "private after restart\n",
        Duration::from_secs(60),
    )
    .await;
    assert!(matches!(
        rb.private_switch(P::Accepted, Arc::new(|| true)).await,
        Some(Ok(Some(_)))
    ));
    if sdk_child.is_some() {
        std::fs::write(dir.join("sdk-command"), "private").unwrap();
        converge(&dir.join("sdk-stage"), "private", Duration::from_secs(60)).await;
        converge(
            &pa.join("sdk-private.md"),
            "written by SDK in private\n",
            Duration::from_secs(30),
        )
        .await;
    }
    let h2 = Dev::new("mode-hosted-new", DeviceKind::Hosted, SERVICE_ACCOUNT);
    let e2 = Dev::new("mode-escrow-new", DeviceKind::Escrow, SERVICE_ACCOUNT);
    assert!(matches!(
        ra.private_switch(P::ChooseCloud, Arc::new(|| true)).await,
        Some(Ok(_))
    ));
    append_policy(
        log,
        &cp,
        c,
        vec![
            h2.enrol(),
            e2.enrol(),
            PolicyOp::CollectionState(CollectionState {
                state: CState::CloudCopy,
                compress: None,
                min_sem_major: None,
            }),
        ],
    )
    .await;
    let rh = open(dir, log, &cp, c, &h2, random(), pin);
    std::fs::write(pa.join("cloud-again.md"), "cloud after private history\n").unwrap();
    converge(
        &dir.join(h2.label).join("cloud-again.md"),
        "cloud after private history\n",
        Duration::from_secs(60),
    )
    .await;
    converge(
        &dir.join(h2.label).join("private.md"),
        "private after restart\n",
        Duration::from_secs(60),
    )
    .await;
    converge(
        &pb.join("cloud-again.md"),
        "cloud after private history\n",
        Duration::from_secs(60),
    )
    .await;
    assert!(matches!(
        rb.private_switch(P::CloudRead, Arc::new(|| true)).await,
        Some(Ok(Some(_)))
    ));
    if sdk_child.is_some() {
        std::fs::write(dir.join("sdk-command"), "cloud-again").unwrap();
        converge(
            &dir.join("sdk-stage"),
            "cloud-again",
            Duration::from_secs(60),
        )
        .await;
        converge(
            &pa.join("sdk-cloud-again.md"),
            "written by SDK in cloud-again\n",
            Duration::from_secs(30),
        )
        .await;
    }
    if let Some(child) = &mut sdk_child {
        assert!(
            tokio::time::timeout(Duration::from_secs(10), child.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
    }
    use mdbn_wire::{
        envelope::{Item, ItemKind, RekeyPayload},
        log_service::{ReadParams, ReadResult},
    };
    let log_items = ReadResult::from_cbor(
        &cp_rpc(
            log,
            cp.clone(),
            c,
            "read",
            ReadParams {
                collection: c,
                after: 0,
                limit: 1024,
                kinds: None,
                max_bytes: None,
            }
            .to_cbor(),
        )
        .await,
    )
    .unwrap();
    let epochs = log_items
        .items
        .iter()
        .map(|row| Item::from_bytes(&row.item.0).unwrap())
        .filter(|item| item.kind == ItemKind::Rekey)
        .map(|item| RekeyPayload::from_bytes(&item.body.0).unwrap().epoch)
        .collect::<Vec<_>>();
    assert_eq!(
        epochs,
        vec![1, 2],
        "Cloud handover must not create a replacement epoch"
    );
    ra.stop().await;
    rb.stop().await;
    rh.stop().await;
    println!(
        "PASS: native Cloud -> Private -> Cloud, offline receiver replay, same epoch/history handover, receiver-only read choice"
    );
}
async fn append_policy(log: &str, cp: &Arc<ControlPlane>, collection: Uuid, ops: Vec<PolicyOp>) {
    use mdbn_wire::log_service::{AppendParams, HeadParams, HeadResult};
    let head = HeadResult::from_cbor(
        &cp_rpc(
            log,
            cp.clone(),
            collection,
            "head",
            HeadParams { collection }.to_cbor(),
        )
        .await,
    )
    .unwrap();
    let item = cp.policy_item(collection, head.head + 1, head.head_chain, ops, now_ms());
    cp_rpc(
        log,
        cp.clone(),
        collection,
        "append",
        AppendParams {
            collection,
            expect_seq: head.head + 1,
            expect_prev: head.head_chain,
            items: vec![mdbn_wire::common::Bytes(item)],
        }
        .to_cbor(),
    )
    .await;
}

/// MEASUREMENT fixture (issue 1648): a cloud-copy log holding `creates` note
/// entries followed by `updates` rewrites of the first notes, written by one
/// desktop and keyed by a hosted-kind runtime, plus the identity of an enrolled
/// app-runtime device that has never opened it. Writes `out` (JSON) for the
/// browser harness and returns with every writer stopped; the caller keeps the
/// log service alive.
pub async fn run_replay_fixture(log: &str, dir: &Path, creates: usize, updates: usize, out: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    let cp = Arc::new(ControlPlane::new(CP_LABEL));
    let c = B16(random());
    let owner = B16(random());
    let hosted = Dev::new("replay-hosted", DeviceKind::Hosted, SERVICE_ACCOUNT);
    let escrow = Dev::new("replay-escrow", DeviceKind::Escrow, SERVICE_ACCOUNT);
    let sdk_device = Dev::new("replay-sdk", DeviceKind::AppRuntime, owner);
    let a = Dev::new("replay-a", DeviceKind::Desktop, owner);
    let genesis = cp.policy_item(
        c,
        1,
        B32([0; 32]),
        vec![
            PolicyOp::Genesis(Genesis {
                owner,
                root: mdbn_log_service::policy::key_id(&cp.root_pk()),
                state: CState::CloudCopy,
            }),
            PolicyOp::MemberSet(MemberSet {
                account: owner,
                role: Role::Owner,
            }),
            hosted.enrol(),
            escrow.enrol(),
            a.enrol(),
            sdk_device.enrol(),
        ],
        1,
    );
    let pin = mdbn_wire::hash::chain_hash(&genesis).0;
    create_log(log, cp.clone(), c, genesis).await;
    let rh = open(dir, log, &cp, c, &hosted, random(), pin);
    let ra = open(dir, log, &cp, c, &a, random(), pin);
    let pa = dir.join(a.label);
    let note = |i: usize, rev: usize| {
        format!(
            "---\ntitle: Synthetic note {i}\nstatus: {}\ndue: 2026-01-{:02}\ntags:\n  - fixture\n  - batch-{}\nrevision: {rev}\n---\n\nSynthetic note {i} for the replay measurement. It links to [[note-{:05}]] and carries a short body so the entry is the size of an ordinary task or note.\n",
            if i.is_multiple_of(3) { "done" } else { "open" },
            1 + i % 28,
            i / 100,
            (i + 1) % creates.max(1),
        )
    };
    let settle = |want: u64| {
        let ra = &ra;
        async move {
            let t0 = Instant::now();
            let mut last = (0, 0);
            loop {
                let s = ra.status().await.expect("writer stopped");
                if s.pending == 0 && s.confirmed_through >= want {
                    return s.confirmed_through;
                }
                if (s.confirmed_through, s.pending) != last {
                    last = (s.confirmed_through, s.pending);
                    eprintln!(
                        "writer: confirmed {} pending {} ({:?})",
                        s.confirmed_through,
                        s.pending,
                        t0.elapsed()
                    );
                }
                assert!(
                    t0.elapsed() < Duration::from_secs(3600),
                    "writer never settled"
                );
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
    };
    std::fs::create_dir_all(pa.join("notes")).unwrap();
    // In slices, so the watcher and the appender see ordinary bursts.
    let mut written = 0u64;
    for start in (0..creates).step_by(500) {
        for i in start..creates.min(start + 500) {
            std::fs::write(pa.join(format!("notes/note-{i:05}.md")), note(i, 0)).unwrap();
        }
        written += (creates.min(start + 500) - start) as u64;
        settle(written).await;
    }
    for start in (0..updates).step_by(500) {
        for i in start..updates.min(start + 500) {
            std::fs::write(pa.join(format!("notes/note-{i:05}.md")), note(i, 1)).unwrap();
        }
        written += (updates.min(start + 500) - start) as u64;
        settle(written).await;
    }
    // Let a due snapshot build and register before the writers stop.
    tokio::time::sleep(Duration::from_secs(if written >= 10_000 { 60 } else { 3 })).await;
    let head = settle(written).await;
    let pins = mdbn_wire::cbor::encode(&Cbor::Array(vec![
        Cbor::Array(vec![Cbor::Array(vec![
            mdbn_replica::policy::key_id(&cp.root_pk().0).to_cbor(),
            cp.root_pk().to_cbor(),
        ])]),
        Cbor::Array(vec![Cbor::Array(vec![
            mdbn_replica::policy::key_id(&cp.transport_key().verifying_key().to_bytes()).to_cbor(),
            B32(cp.transport_key().verifying_key().to_bytes()).to_cbor(),
            mdbn_replica::policy::key_id(&cp.root_pk().0).to_cbor(),
        ])]),
    ]))
    .unwrap();
    let fixture = serde_json::json!({
        "publicConformanceFixture": true,
        "collection": c.to_uuid_string(),
        "device": sdk_device.tk.id.to_uuid_string(),
        "sign": mdbn_daemon::secrets::hex(&sdk_device.secrets().sign_sk),
        "kem": mdbn_daemon::secrets::hex(&sdk_device.kem_sk),
        "signPublic": mdbn_daemon::secrets::hex(&sdk_device.tk.pk().0),
        "token": cp.device_token_for(&sdk_device.tk, now_ms() + 12 * 3_600_000, Some(c)),
        "log": log,
        "genesis": mdbn_daemon::secrets::hex(&pin),
        "root": mdbn_daemon::secrets::hex(&cp.root_pk().0),
        "pins": mdbn_daemon::secrets::hex(&pins),
        "creates": creates,
        "updates": updates,
        "head": head,
    });
    ra.stop().await;
    rh.stop().await;
    std::fs::write(out, serde_json::to_vec(&fixture).unwrap()).unwrap();
    println!("READY head {head} fixture {}", out.display());
}
