//! Security regression tests for consent and feed persistence boundaries.
#[path = "server_capture_stop_tests.rs"]
mod capture_stop_tests;
#[path = "server_conflict_tests.rs"]
mod conflict_tests;
#[cfg(unix)]
#[path = "server_mirror_join_tests.rs"]
pub(in crate::server) mod mirror_join_tests;
#[cfg(unix)]
#[path = "server_private_approval_tests.rs"]
mod private_approval_tests;
use super::enable_sync::{adopt_holds_refusal, sync_e2e};
use super::holds::hold_summary;
use super::*;

#[cfg(unix)]
#[path = "server_grant_session_tests.rs"]
mod grant_sessions;
#[path = "server_recovery_tests.rs"]
mod recovery_tests;
#[path = "server_stall_tests.rs"]
mod stall_tests;
use crate::access::{AccessState, FeedCursor};
use crate::confirm::{Answer, Confirmer, Prompt};
use std::collections::BTreeMap;
use std::sync::Arc;

#[test]
fn cloud_collection_quota_is_not_retryable() {
    let error = cloud_refusal(crate::cloud::CloudError::Server(
        429,
        "account_collection_quota_exceeded".into(),
    ));
    assert_eq!(error.code, "quota_exceeded");
    assert_eq!(
        error.message,
        include_str!("../../../docs/account-collection-quota-message.txt").trim_end()
    );
    assert_eq!(
        error.reason.as_deref(),
        Some("account_collection_quota_exceeded")
    );
    assert_eq!(
        mdbn_wire::client::recovery_for(&error.code),
        Some(mdbn_wire::client::Recovery::FreeSpace)
    );
}

#[test]
fn cloud_rate_limits_are_retryable_control_errors() {
    for (delay, message) in [
        (Some(17), "rate limited; retry after 17 seconds"),
        (None, "rate limited; try again later"),
    ] {
        let error = cloud_refusal(crate::cloud::CloudError::RateLimited(delay));
        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            serde_json::json!({
                "code": "rate_limited",
                "reason": "rate_limited",
                "message": message
            })
        );
        assert_eq!(
            mdbn_wire::client::recovery_for(&error.code),
            Some(mdbn_wire::client::Recovery::Retry)
        );
    }
    assert_eq!(
        cloud_refusal(crate::cloud::CloudError::Server(409, "conflict".into()))
            .reason
            .as_deref(),
        Some("sync_refused")
    );
}

#[test]
fn hold_summary_marks_both_binary_profiles_without_exposing_content() {
    use mdbn_wire::{schema::Wire, snapshot::TextOrBlob};
    let hex = include_str!("../../wire/tests/fixtures/attachment-hold.hex").trim();
    let bytes: Vec<_> = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect();
    let attachment = mdbn_wire::client::Hold::from_bytes(&bytes).unwrap();
    let summary = hold_summary(attachment.clone()).unwrap();
    assert_eq!(
        summary.choice_revision,
        mdbn_wire::hash::sha256(&bytes).to_hex()
    );
    assert!(summary.binary);
    assert_eq!(summary.path, attachment.path);
    assert!(summary.has_theirs);
    let projection = serde_json::to_value(summary).unwrap();
    for key in ["mine", "base", "theirs", "content", "reference"] {
        assert!(projection.get(key).is_none(), "content-free UI projection");
    }
    let fixture = mdbn_wire::fixtures::all()
        .into_iter()
        .find(|f| f.format == "client" && f.name == "hold-file")
        .unwrap();
    let mut legacy = mdbn_wire::client::Hold::from_bytes(&fixture.bytes).unwrap();
    assert!(hold_summary(legacy.clone()).unwrap().binary);
    legacy.mine = TextOrBlob::Text("private held text".into());
    assert!(!hold_summary(legacy).unwrap().binary);
}

pub(super) fn daemon(dir: &crate::testutil::TestDir) -> Arc<Daemon> {
    let d = Arc::new(Daemon {
        profile: Profile::isolated(dir.path()).unwrap(),
        started_at_ms: 0,
        secrets: Arc::new(crate::secrets::MemoryStore::default()),
        readiness: watch::channel(readiness(true, None)).0,
        changes: watch::channel(0).0,
        status_feed: watch::channel(None).0,
        access_events: tokio::sync::broadcast::channel(64).0,
        activity: crate::activity::ActivityLog::open(dir.path().join("activity.jsonl")),
        control_key: std::sync::OnceLock::new(),
        credential_retry: tokio::sync::Notify::new(),
        account: std::sync::Mutex::new(Account::default()),
        account_gate: Mutex::new(()),
        link_prompt: Mutex::new(()),
        approval_wake: Default::default(),
        device_approvals: Default::default(),
        authority: crate::authority::Authority::default(),
        confirmer: std::sync::RwLock::new(Arc::new(crate::confirm::Fixed(Answer::Yes))),
        grant_publications: Default::default(),
        grant_reports: Default::default(),
        self_weak: std::sync::OnceLock::new(),
        online: std::sync::atomic::AtomicBool::new(false),
        link: std::sync::Mutex::new(None),
        // Synthetic, public environment pins; real asset verification is tested
        // separately by trust_tests with the LAB feature enabled.
        trust: Some(Arc::new(crate::trust::fixture_trust())),
        shutdown: watch::channel(false).0,
        tasks: Default::default(),
        identity: Default::default(),
        account_keys: Default::default(),
        mode_driver: Default::default(),
        inner: Mutex::new(Inner {
            registry: Registry {
                collections: vec![crate::registry::Entry {
                    id: "c".into(),
                    name: "Notes".into(),
                    root: dir.path().join("notes"),
                    replica_id: "r".into(),
                    mode: SyncMode::Local,
                    origin: crate::registry::Origin::Created,
                    description: None,
                    added_at_ms: 0,
                    paused: false,
                    ever_e2e: false,
                    owner_account: None,
                    device: None,
                }],
                ..Default::default()
            },
            access: AccessList::default(),
            hosts: Vec::new(),
            device: None,
            init_error: None,
        }),
    });
    d.identity
        .set(Arc::new(DeviceIdentity::generate().unwrap()));
    d
}
/// Hold each startup barrier directly: no sleep or scheduler-dependent race.
#[tokio::test]
async fn readiness_waits_for_account_resume_and_host_refresh() {
    use std::future::{Future, poll_fn};
    use std::task::Poll;

    let dir = crate::testutil::TestDir::new("startup-order");
    let d = daemon(&dir);
    d.readiness
        .send_replace(readiness(false, Some(NotReady::Starting)));
    let account_gate = d.account_gate.lock().await;
    let init = initialize(d.clone());
    tokio::pin!(init);

    // Identity and registry initialization finish, but account resume cannot.
    poll_fn(|cx| {
        assert!(init.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    assert!(d.inner.lock().await.device.is_some());
    assert!(
        !d.is_ready(),
        "readiness was published before account resume"
    );

    // Allow account resume but prevent the subsequent collection refresh.
    let inner = d.inner.lock().await;
    drop(account_gate);
    poll_fn(|cx| {
        assert!(init.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    assert!(!d.is_ready(), "readiness was published before host refresh");
    drop(inner);

    init.await;
    assert!(d.is_ready());
    // Signed-out startup is still ready; it does not manufacture an account.
    assert!(d.authority.incarnation().is_none());
    d.shutdown.send_replace(true);
    if let Some(link) = d.link.lock().unwrap_or_else(|p| p.into_inner()).take() {
        link.stop();
    }
}

#[tokio::test]
async fn shutdown_aborts_and_awaits_every_daemon_task() {
    use std::sync::atomic::{AtomicBool, Ordering};
    struct SetOnDrop(Arc<AtomicBool>);
    impl Drop for SetOnDrop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }
    let dir = crate::testutil::TestDir::new("stop-tasks");
    let d = daemon(&dir);
    let dropped = Arc::new(AtomicBool::new(false));
    let guard = SetOnDrop(dropped.clone());
    d.spawn(async move {
        let _guard = guard;
        std::future::pending::<()>().await;
    })
    .unwrap();
    // Blocking work already running outlives the abort of the task awaiting it;
    // shutdown still waits for it.
    let finished = Arc::new(AtomicBool::new(false));
    let (started, running) = tokio::sync::oneshot::channel();
    let (d2, done) = (d.clone(), finished.clone());
    d.spawn(async move {
        d2.run_blocking(move || {
            let _ = started.send(());
            std::thread::sleep(Duration::from_millis(200));
            done.store(true, Ordering::SeqCst);
        })
        .await;
    })
    .unwrap();
    running.await.unwrap();

    d.shutdown.send_replace(true);
    assert!(d.spawn(async {}).is_none(), "spawned after shutdown began");
    assert!(d.run_blocking(|| ()).await.is_none());
    d.stop_tasks().await;
    assert!(
        dropped.load(Ordering::SeqCst),
        "a pending task outlived shutdown"
    );
    assert!(
        finished.load(Ordering::SeqCst),
        "blocking work outlived shutdown"
    );
}

const TEST_PAIRING_ORIGIN: &str = "http://127.0.0.1:9";

async fn paired_daemon(dir: &crate::testutil::TestDir) -> Arc<Daemon> {
    let d = daemon(dir);
    pair_daemon(&d).await;
    d
}

async fn pair_daemon(d: &Arc<Daemon>) {
    let epoch = d.begin_pairing().await.unwrap();
    let cfg = crate::cloud::CloudConfig {
        schema_version: 1,
        account_epoch: epoch,
        connector_id: Some("connector".into()),
        server_url: TEST_PAIRING_ORIGIN.into(),
        ..Default::default()
    };
    d.publish_pairing(
        epoch,
        cfg,
        "11111111-1111-4111-8111-111111111111",
        b"con_hermetic_fixture",
    )
    .await
    .unwrap();
}

fn grant(pk: u8) -> CachedGrant {
    CachedGrant {
        grant: "g".into(),
        account_id: Some("11111111-1111-4111-8111-111111111111".into()),
        collection: "c".into(),
        app_id: "app".into(),
        app_name: "Reader".into(),
        client_pk: secrets::hex(&[pk; 32]),
        capabilities: vec!["collection.read".into()],
        folders: Some(vec!["Photos".into()]),
        legacy_only: false,
        declared_setup: None,
    }
}
fn snapshot(seq: u64) -> crate::relay::Snapshot {
    crate::relay::Snapshot {
        request_id: seq.to_string(),
        revision: format!("rev{seq}"),
        connector_id: "connector".into(),
        sequence: seq,
        account_epoch: 1,
        lease_expires_ms: fsutil::now_ms() as u64 + 55_000,
        lease_deadline: std::time::Instant::now() + Duration::from_secs(55),
        grants: vec![],
    }
}
fn grants(g: Option<CachedGrant>) -> BTreeMap<String, Vec<CachedGrant>> {
    BTreeMap::from([("c".into(), g.into_iter().collect())])
}
/// Commit the next feed, listing `listed` for collection `c`.
async fn feed(d: &Daemon, listed: &[CachedGrant]) {
    let sequence = d
        .inner
        .lock()
        .await
        .access
        .feed_cursor
        .as_ref()
        .map_or(1, |c| c.sequence + 1);
    let path = d.profile.access_file();
    let listed = BTreeMap::from([("c".into(), listed.to_vec())]);
    d.commit_control_plane_feed_with(&snapshot(sequence), &listed, move |a| a.save(&path))
        .await
        .unwrap();
}

struct Suspended {
    shown: tokio::sync::Notify,
    answer: tokio::sync::Notify,
    message: std::sync::Mutex<String>,
}
impl Confirmer for Suspended {
    fn ask<'a>(&'a self, prompt: &'a Prompt) -> crate::session::BoxFuture<'a, Answer> {
        Box::pin(async move {
            *self.message.lock().unwrap() = prompt.message();
            self.shown.notify_one();
            self.answer.notified().await;
            Answer::Yes
        })
    }
}

#[tokio::test]
async fn displayed_consent_cannot_approve_replacement_or_aba() {
    for aba in [false, true] {
        let dir = crate::testutil::TestDir::new("consent");
        let d = paired_daemon(&dir).await;
        d.inner.lock().await.access.require_grant_approval = true;
        feed(&d, &[grant(1)]).await;
        let before = d.inner.lock().await.access.entries[0].clone();
        let c = Arc::new(Suspended {
            shown: Default::default(),
            answer: Default::default(),
            message: Default::default(),
        });
        d.set_confirmer(c.clone());
        let d2 = d.clone();
        let task = tokio::spawn(async move {
            let req = Request {
                v: PROTOCOL,
                id: 1,
                method: Method::ACCESS_APPROVE.into(),
                params: json!({"grant":"g"}),
            };
            d2.handle(
                &req,
                &mut ConnAuth {
                    privileged: true,
                    ..Default::default()
                },
            )
            .await
        });
        c.shown.notified().await;
        assert!(
            c.message.lock().unwrap().contains("Photos"),
            "folder scope disclosed"
        );
        let mut replacement = grant(2);
        replacement.capabilities.push("collection.write".into());
        replacement.folders = Some(vec!["Private".into()]);
        feed(&d, &[replacement]).await;
        if aba {
            feed(&d, &[grant(1)]).await;
        }
        c.answer.notify_one();
        let error = task.await.unwrap().unwrap_err();
        assert_eq!(error.reason.as_deref(), Some("consent_changed"));
        let inner = d.inner.lock().await;
        assert_eq!(inner.access.entries[0].state, AccessState::PendingApproval);
        assert!(inner.access.entries[0].generation > before.generation);
        let current = inner.access.entries[0].clone();
        drop(inner);
        d.approve_confirmed(&current).await.unwrap();
        assert_eq!(
            d.inner.lock().await.access.entries[0].state,
            AccessState::Active,
            "fresh consent works"
        );
    }
}

#[tokio::test]
async fn private_account_consent_skips_native_confirmation_and_local_opt_in() {
    let dir = crate::testutil::TestDir::new("native-feed");
    let d = paired_daemon(&dir).await;
    d.inner.lock().await.access.require_grant_approval = true;
    const P: &str = "22222222-2222-4222-8222-222222222222";
    const GN: &str = "33333333-3333-4333-8333-333333333333";
    d.inner
        .lock()
        .await
        .registry
        .collections
        .push(crate::registry::Entry {
            id: P.into(),
            name: "Private notes".into(),
            root: dir.path().join("private"),
            replica_id: "r".into(),
            mode: SyncMode::SyncedE2e,
            origin: crate::registry::Origin::Created,
            description: None,
            added_at_ms: 0,
            paused: false,
            ever_e2e: true,
            owner_account: None,
            device: None,
        });
    let mut native = grant(7);
    native.grant = GN.into();
    native.collection = P.into();
    native.folders = None;
    let feed = BTreeMap::from([("c".into(), vec![grant(1)]), (P.into(), vec![native])]);
    d.commit_control_plane_feed(&snapshot(1), &feed)
        .await
        .unwrap();
    {
        let inner = d.inner.lock().await;
        assert_eq!(
            inner
                .access
                .entries
                .iter()
                .find(|e| e.grant.grant == "g")
                .unwrap()
                .state,
            AccessState::PendingApproval
        );
        assert_eq!(
            inner
                .access
                .entries
                .iter()
                .find(|e| e.grant.grant == GN)
                .unwrap()
                .state,
            AccessState::Active
        );
        assert!(
            inner.access.require_grant_approval,
            "the local setting is unchanged"
        );
    }
    // A Linux host without dialog helpers must not block Private access.
    d.set_confirmer(Arc::new(crate::confirm::Fixed(Answer::Unavailable)));
    let result = d
        .handle(
            &Request {
                v: PROTOCOL,
                id: 1,
                method: Method::ACCESS_APPROVE.into(),
                params: json!({"grant":GN}),
            },
            &mut ConnAuth {
                privileged: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(result["state"], "active");
    // Local opt-in still requires the native confirmation.
    let error = d
        .handle(
            &Request {
                v: PROTOCOL,
                id: 2,
                method: Method::ACCESS_APPROVE.into(),
                params: json!({"grant":"g"}),
            },
            &mut ConnAuth {
                privileged: true,
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(error.reason.as_deref(), Some("confirmation_unavailable"));
    d.access_change(|list| list.revoke(GN).cloned())
        .await
        .unwrap();
    d.commit_control_plane_feed(&snapshot(2), &feed)
        .await
        .unwrap();
    assert_eq!(
        d.inner
            .lock()
            .await
            .access
            .entries
            .iter()
            .find(|e| e.grant.grant == GN)
            .unwrap()
            .state,
        AccessState::RevokedLocally
    );
}

#[tokio::test]
async fn automatic_private_publication_requires_a_live_bound_account() {
    let dir = crate::testutil::TestDir::new("native-account-publication");
    let d = paired_daemon(&dir).await;
    let mut entry = AccessEntry {
        grant: grant(1),
        state: AccessState::Active,
        first_seen_ms: 1,
        generation: 1,
        acknowledged: false,
        delisted: false,
    };
    entry.grant.grant = "33333333-3333-4333-8333-333333333333".into();
    // Missing account must never match a signed-out daemon's missing account.
    entry.grant.account_id = None;
    let error = d.publish_native_grant(&entry).await.unwrap_err();
    assert_eq!(error.reason.as_deref(), Some("consent_changed"));
    entry.grant.account_id = Some("99999999-9999-4999-8999-999999999999".into());
    d.inner.lock().await.access.entries.push(entry.clone());
    let error = d.publish_native_grant(&entry).await.unwrap_err();
    assert_eq!(error.reason.as_deref(), Some("consent_changed"));
}

#[tokio::test]
async fn native_activation_cannot_override_changed_terms_or_a_refusal() {
    for deny in [false, true] {
        let dir = crate::testutil::TestDir::new("native-activation");
        let d = paired_daemon(&dir).await;
        d.inner.lock().await.access.require_grant_approval = true;
        feed(&d, &[grant(1)]).await;
        let expected = d.inner.lock().await.access.entries[0].clone();
        if deny {
            d.access_change(|list| list.deny("g").cloned())
                .await
                .unwrap();
        } else {
            feed(&d, &[grant(2)]).await;
        }
        let error = d.activate_native_entry(&expected).await.unwrap_err();
        assert_eq!(error.reason.as_deref(), Some("consent_changed"));
        let fresh = d.inner.lock().await.access.entries[0].clone();
        assert_ne!(fresh.state, AccessState::Active);
        if !deny {
            d.activate_native_entry(&fresh).await.unwrap();
            assert_eq!(
                d.inner.lock().await.access.entries[0].state,
                AccessState::Active
            );
        }
    }
}

#[tokio::test]
async fn silent_pending_removal_and_lease_renewal_are_durable() {
    let dir = crate::testutil::TestDir::new("silent-feed");
    let d = paired_daemon(&dir).await;
    d.inner.lock().await.access.require_grant_approval = true;
    feed(&d, &[grant(1)]).await;
    let mut events = d.access_events.subscribe();
    feed(&d, &[]).await;
    assert!(
        events.try_recv().is_err(),
        "a pending grant leaves silently"
    );
    assert!(d.inner.lock().await.access.entries.is_empty());
    assert!(
        AccessList::load(&d.profile.access_file())
            .unwrap()
            .entries
            .is_empty()
    );
    d.inner.lock().await.access.require_grant_approval = false;
    let initial = snapshot(3);
    d.commit_control_plane_feed(&initial, &grants(Some(grant(1))))
        .await
        .unwrap();
    let mut renew = snapshot(4);
    renew.lease_expires_ms = initial.lease_expires_ms + 10_000;
    let mut events = d.access_events.subscribe();
    d.commit_control_plane_feed(&renew, &grants(Some(grant(1))))
        .await
        .unwrap();
    assert!(
        events.try_recv().is_err(),
        "lease-only renewal emits no notification"
    );
    let loaded = AccessList::load(&d.profile.access_file()).unwrap();
    assert_eq!(loaded.leases["c"], renew.lease_expires_ms);
    assert_eq!(loaded.feed_cursor.as_ref().unwrap().sequence, 4);
    assert!(
        d.inner
            .lock()
            .await
            .access
            .authorize("c", "g", &[1; 32], fsutil::now_ms() as u64)
            .is_ok()
    );
    assert_eq!(
        loaded
            .authorize("c", "g", &[1; 32], fsutil::now_ms() as u64)
            .unwrap_err(),
        crate::access::Refusal::LeaseExpired
    );
    // Replaying the exact same snapshot cannot renew its lease, even if the
    // caller supplies a later local receive deadline.
    let mut duplicate = renew.clone();
    duplicate.lease_expires_ms += 20_000;
    duplicate.lease_deadline += Duration::from_secs(20);
    d.commit_control_plane_feed(&duplicate, &grants(Some(grant(1))))
        .await
        .unwrap();
    assert_eq!(
        d.inner.lock().await.access.leases["c"],
        renew.lease_expires_ms
    );
    // Restart needs a newer sequence: an ACK retry cannot resurrect an old lease.
    d.inner.lock().await.access = loaded;
    d.commit_control_plane_feed(&duplicate, &grants(Some(grant(1))))
        .await
        .unwrap();
    assert!(
        !d.inner
            .lock()
            .await
            .access
            .grant_live("c", "g", fsutil::now_ms() as u64)
    );
    // Empty snapshots remove active entries and commit their cursor together.
    d.commit_control_plane_feed(&snapshot(5), &grants(None))
        .await
        .unwrap();
    let loaded = AccessList::load(&d.profile.access_file()).unwrap();
    assert!(loaded.entries.is_empty());
    assert_eq!(loaded.feed_cursor.unwrap().sequence, 5);
}

#[tokio::test]
async fn local_open_and_pipe_refusals_preserve_consent_and_lease_reasons() {
    use crate::relay::RelayHost;
    use crate::session::{Auth, Handler, Prologue};
    let dir = crate::testutil::TestDir::new("lease-refusals");
    let d = paired_daemon(&dir).await;
    let collection = [4; 16];
    let grant_id = [5; 16];
    let collection_id = secrets::uuid_string(&collection);
    let grant_string = secrets::uuid_string(&grant_id);
    let mut entry = d.inner.lock().await.registry.collections[0].clone();
    entry.id = collection_id.clone();
    entry.owner_account = Some("11111111-1111-4111-8111-111111111111".into());
    entry.device = Some(secrets::uuid_string(&d.identity.get().unwrap().device_id));
    {
        let mut inner = d.inner.lock().await;
        inner.registry.collections = vec![entry.clone()];
        entry.paused = true;
        inner.hosts.push(CollectionHost::open(entry, d.host_ctx()));
        d.authority.publish_registry(&inner.registry);
    }
    for (state, present, live, reason) in [
        (
            AccessState::PendingApproval,
            true,
            true,
            "grant_pending_approval",
        ),
        (AccessState::Denied, true, true, "grant_revoked_on_device"),
        (
            AccessState::RevokedLocally,
            true,
            true,
            "grant_revoked_on_device",
        ),
        (AccessState::Active, false, true, "unknown_grant"),
        (AccessState::Active, true, false, "grant_lease_expired"),
        (
            AccessState::RevokedLocally,
            true,
            false,
            "grant_revoked_on_device",
        ),
    ] {
        {
            let mut cached = grant(1);
            cached.collection = collection_id.clone();
            cached.grant = grant_string.clone();
            let mut inner = d.inner.lock().await;
            inner.access = AccessList::default();
            let now = fsutil::now_ms() as u64;
            inner.access.sync_from_control_plane(
                &collection_id,
                &[cached],
                now,
                now + 60_000,
                false,
            );
            inner.access.entries[0].state = state;
            if !present {
                inner.access.entries.clear();
            }
            if !live {
                inner.access.monotonic_leases.clear();
            }
            d.authority.publish_access(&inner.access);
        }
        let opened = d
            .open(
                Prologue {
                    collection,
                    grant: grant_id,
                    target: d.identity.get().unwrap().device_id,
                },
                Auth::Grant {
                    grant: grant_id,
                    client_pk: [1; 32],
                    origin: crate::session::Origin::LocalIpc,
                },
                mdbn_wire::client::ClientRequest {
                    id: 1,
                    method: "hello".into(),
                    params: mdbn_wire::cbor::Cbor::Null,
                },
            )
            .await;
        assert!(opened.session.is_none());
        let problem = opened.response.problem.unwrap();
        let retry = reason == "grant_lease_expired";
        assert_eq!(problem.reason.as_deref(), Some(reason));
        assert_eq!(
            problem.code,
            if retry { "unavailable" } else { "forbidden" }
        );
        assert_eq!(
            problem.recovery,
            if retry {
                mdbn_wire::client::Recovery::Retry
            } else {
                mdbn_wire::client::Recovery::Reauthorize
            }
        );
        assert_eq!(
            problem.retry_after_ms,
            if retry { Some(1000) } else { None }
        );
        assert_eq!(
            d.grant_refusal(&collection_id, &grant_string)
                .await
                .as_deref(),
            Some(reason)
        );
    }
}

#[tokio::test]
async fn cursor_and_cache_share_one_commit_and_fail_closed_at_each_boundary() {
    for after_rename in [false, true] {
        let dir = crate::testutil::TestDir::new("feed-failure");
        let d = paired_daemon(&dir).await;
        d.commit_control_plane_feed(&snapshot(1), &grants(Some(grant(1))))
            .await
            .unwrap();
        let next = snapshot(2);
        let path = d.profile.access_file();
        let saved_to = path.clone();
        let result = d
            .commit_control_plane_feed_with(&next, &grants(None), move |a| {
                if after_rename {
                    a.save(&saved_to)?;
                }
                Err(crate::access::AccessError::Io(std::io::Error::other(
                    "injected persistence failure",
                )))
            })
            .await;
        assert!(result.is_err());
        let inner = d.inner.lock().await;
        assert!(!inner.access.grant_live("c", "g", fsutil::now_ms() as u64));
        assert_eq!(inner.access.feed_cursor.as_ref().unwrap().sequence, 1);
        drop(inner);
        let attempted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let attempt = attempted.clone();
        assert!(
            d.commit_control_plane_feed_with(&next, &grants(None), move |_| {
                attempt.store(true, std::sync::atomic::Ordering::SeqCst);
                Err(crate::access::AccessError::Io(std::io::Error::other(
                    "still unwritable",
                )))
            })
            .await
            .is_err()
        );
        assert!(
            attempted.load(std::sync::atomic::Ordering::SeqCst),
            "identical redelivery must retry persistence, not acknowledge"
        );
        assert!(
            !d.inner
                .lock()
                .await
                .access
                .grant_live("c", "g", fsutil::now_ms() as u64)
        );
        let reopened = AccessList::load(&path).unwrap();
        assert!(
            !reopened.grant_live("c", "g", fsutil::now_ms() as u64),
            "restart never trusts a cached lease"
        );
        assert_eq!(
            reopened.feed_cursor.as_ref().unwrap().sequence,
            if after_rename { 2 } else { 1 }
        );
        assert_eq!(
            reopened.entries.is_empty(),
            after_rename,
            "cursor and cache are never torn"
        );
        d.commit_control_plane_feed(&next, &grants(None))
            .await
            .unwrap();
        assert_eq!(
            AccessList::load(&path)
                .unwrap()
                .feed_cursor
                .as_ref()
                .unwrap()
                .sequence,
            2
        );
        assert!(d.inner.lock().await.access.entries.is_empty());
        // Successful reconciliation renews access with a cursor newer than either state.
        d.commit_control_plane_feed(&snapshot(3), &grants(Some(grant(1))))
            .await
            .unwrap();
        assert!(
            d.inner
                .lock()
                .await
                .access
                .grant_live("c", "g", fsutil::now_ms() as u64)
        );
        assert_eq!(
            AccessList::load(&path).unwrap().feed_cursor,
            Some(FeedCursor {
                connector: "connector".into(),
                sequence: 3,
                revision: "rev3".into()
            })
        );
    }
}

/// Synced collections get the signed-in Connect client, the credential store and
/// the daemon's own trust (no file/flag path). This fixture uses public synthetic
/// pins; authenticated release verification is the separate LAB-feature test.
#[test]
fn sync_context_needs_sign_in_and_only_uses_the_daemons_trust() {
    let dir = crate::testutil::TestDir::new("sync-ctx");
    let d = daemon(&dir);
    assert!(d.sync_ctx().is_none(), "not signed in");
    crate::cloud::CloudConfig {
        schema_version: 1,
        server_url: "https://connect-lab.mdbase.dev".into(),
        connector_id: Some("66666666-6666-4666-8666-666666666666".into()),
        ..Default::default()
    }
    .save(&d.profile.cloud_file())
    .unwrap();
    assert!(d.sync_ctx().is_none(), "no connector token");
    d.secrets
        .set(crate::cloud::CONNECTOR_TOKEN, b"connector-token")
        .unwrap();
    let ctx = d.sync_ctx().expect("signed in");
    assert_eq!(ctx.connector_id, "66666666-6666-4666-8666-666666666666");
    assert_eq!(ctx.cloud.server(), "https://connect-lab.mdbase.dev");
    let trust = ctx.trust.expect("the daemon's supplied environment trust");
    assert_eq!(trust.environment, "lab");
    assert_eq!(trust.cp_origin, "https://connect-lab.mdbase.dev");
    assert_eq!(trust.log_origin, "https://log.lab.example");
}

#[test]
fn join_folder_may_hold_hidden_entries_but_not_files_or_replica_state() {
    let dir = crate::testutil::TestDir::new("join-empty");
    assert!(super::folder_is_empty(dir.path()).unwrap());
    std::fs::create_dir_all(dir.path().join(".obsidian/plugins")).unwrap();
    std::fs::write(dir.path().join(".obsidian/app.json"), b"{}").unwrap();
    std::fs::write(dir.path().join(".DS_Store"), b"synthetic").unwrap();
    assert!(super::folder_is_empty(dir.path()).unwrap());
    for private in [".mdbase", ".MDBASE", ".mdbase."] {
        std::fs::create_dir(dir.path().join(private)).unwrap();
        assert!(!super::folder_is_empty(dir.path()).unwrap(), "{private}");
        std::fs::remove_dir(dir.path().join(private)).unwrap();
    }
    std::fs::write(dir.path().join("note.md"), b"synthetic").unwrap();
    assert!(!super::folder_is_empty(dir.path()).unwrap());
    std::fs::remove_file(dir.path().join("note.md")).unwrap();
    std::fs::create_dir(dir.path().join("notes")).unwrap();
    assert!(!super::folder_is_empty(dir.path()).unwrap());
}

#[test]
fn local_empty_metadata_gate_never_ignores_private_files_or_other_hidden_entries() {
    let dir = crate::testutil::TestDir::new("empty-owned-metadata");
    std::fs::create_dir_all(dir.path().join(".mdbase/tmp")).unwrap();
    assert!(super::local_bootstrap_folder_is_empty(dir.path()).unwrap());
    let pending = dir.path().join(".mdbase/tmp/pending");
    std::fs::write(&pending, b"synthetic-retained-data").unwrap();
    assert!(!super::local_bootstrap_folder_is_empty(dir.path()).unwrap());
    assert_eq!(std::fs::read(&pending).unwrap(), b"synthetic-retained-data");
    std::fs::remove_file(pending).unwrap();
    std::fs::create_dir(dir.path().join(".user-private")).unwrap();
    assert!(!super::local_bootstrap_folder_is_empty(dir.path()).unwrap());
}

/// The folder host lock's own files (`.mdbase/host.lock`, `.mdbase/host.json`)
/// are not user content: an empty folder hosted by the daemon still bootstraps.
/// Only those names, only as regular files, only directly in the private dir.
#[test]
fn local_empty_metadata_gate_permits_only_the_folder_host_lock_files() {
    let dir = crate::testutil::TestDir::new("empty-host-lock");
    let root = dir.path();
    {
        let _held = mdbn_local_host::HostLock::try_acquire(
            root,
            ".mdbase",
            Some(mdbn_local_host::Descriptor::new(
                mdbn_local_host::HostKind::Daemon,
                1,
            )),
        )
        .unwrap();
        assert!(root.join(".mdbase/host.lock").is_file());
        assert!(root.join(".mdbase/host.json").is_file());
        assert!(super::local_bootstrap_folder_is_empty(root).unwrap());
    }
    // Released: the lock inode stays, the descriptor goes.
    assert!(root.join(".mdbase/host.lock").is_file());
    assert!(super::local_bootstrap_folder_is_empty(root).unwrap());
    std::fs::create_dir_all(root.join(".mdbase/tmp")).unwrap();
    assert!(super::local_bootstrap_folder_is_empty(root).unwrap());
    // One user file anywhere else is still content (adopt).
    std::fs::write(root.join("note.md"), b"synthetic").unwrap();
    assert!(!super::local_bootstrap_folder_is_empty(root).unwrap());
    std::fs::remove_file(root.join("note.md")).unwrap();
    // The names are not permitted deeper in the private dir, nor at the root.
    std::fs::write(root.join(".mdbase/tmp/host.lock"), b"x").unwrap();
    assert!(!super::local_bootstrap_folder_is_empty(root).unwrap());
    std::fs::remove_file(root.join(".mdbase/tmp/host.lock")).unwrap();
    std::fs::write(root.join("host.lock"), b"x").unwrap();
    assert!(!super::local_bootstrap_folder_is_empty(root).unwrap());
    std::fs::remove_file(root.join("host.lock")).unwrap();
    // Any other file in the private dir still denies, including native startup
    // probes. Readiness, not a filename exception, must precede the empty check.
    for name in [
        "other.json".to_string(),
        format!("probe-{}-Aa", std::process::id()),
        format!("probe-{}-b", std::process::id()),
    ] {
        let path = root.join(".mdbase").join(name);
        std::fs::write(&path, b"{}").unwrap();
        assert!(!super::local_bootstrap_folder_is_empty(root).unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), b"{}");
        std::fs::remove_file(path).unwrap();
    }
    assert!(super::local_bootstrap_folder_is_empty(root).unwrap());
    // A symlink under a lock name is not a lock file.
    #[cfg(unix)]
    {
        let outside = crate::testutil::TestDir::new("empty-host-lock-target");
        std::fs::write(outside.path().join("data.md"), b"synthetic").unwrap();
        std::fs::remove_file(root.join(".mdbase/host.lock")).unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("data.md"),
            root.join(".mdbase/host.lock"),
        )
        .unwrap();
        assert!(!super::local_bootstrap_folder_is_empty(root).unwrap());
    }
}

/// LAB smoke regression (main 9b3518aba): `collection add` opens the folder,
/// which takes the folder host lock; the empty-folder gate that `sync enable`
/// (cloud copy and private alike) checks must still pass for that folder, and
/// must still refuse it once it holds one user file.
#[test]
fn empty_folder_check_refuses_unowned_descriptor_temporary_files() {
    let dir = crate::testutil::TestDir::new("foreign-descriptor");
    std::fs::create_dir(dir.path().join(".mdbase")).unwrap();
    for name in [
        "host.json.tmp".to_string(),
        format!("host.json.{}.tmp", std::process::id()),
    ] {
        let path = dir.path().join(".mdbase").join(name);
        std::fs::write(&path, b"unowned diagnostic-looking bytes").unwrap();
        assert!(!super::local_bootstrap_folder_is_empty(dir.path()).unwrap());
        std::fs::remove_file(path).unwrap();
    }
}

#[test]
fn empty_folder_check_during_owned_descriptor_publication() {
    use mdbn_local_host::host_lock::{Descriptor, HostKind, HostLock};
    let dir = crate::testutil::TestDir::new("empty-descriptor");
    let mut lock = HostLock::try_acquire(
        dir.path(),
        ".mdbase",
        Some(Descriptor::new(HostKind::Daemon, 0)),
    )
    .unwrap();
    let start = Arc::new(std::sync::Barrier::new(2));
    let finish = Arc::new(std::sync::Barrier::new(2));
    let writer_start = start.clone();
    let writer_finish = finish.clone();
    let writer = std::thread::spawn(move || {
        writer_start.wait();
        let publication = (|| {
            for n in 1..=128 {
                lock.heartbeat(n)?;
                std::thread::yield_now();
            }
            Ok::<_, mdbn_local_host::host_lock::LockError>(())
        })();
        // Keep the descriptor and OS lock alive until every observation finishes.
        writer_finish.wait();
        publication
    });
    start.wait();
    let mut refused = None;
    for _ in 0..4096 {
        match super::local_bootstrap_folder_is_empty(dir.path()) {
            Ok(true) => {}
            other => {
                refused = Some(other);
                break;
            }
        }
        std::thread::yield_now();
    }
    finish.wait();
    writer.join().unwrap().unwrap();
    assert!(
        refused.is_none(),
        "owned diagnostic publication changed the empty-folder observation: {refused:?}"
    );
}

#[tokio::test]
async fn added_empty_folder_stays_empty_for_sync_enable_with_the_host_lock() {
    let dir = crate::testutil::TestDir::new("add-empty-lock");
    let folder = crate::testutil::TestDir::new("add-empty-lock-folder");
    let d = paired_daemon(&dir).await;
    let status = d
        .add(crate::control::AddCollection {
            initialize: false,
            path: folder.path().to_path_buf(),
            name: None,
            remove_legacy_identity: false,
        })
        .await
        .unwrap();
    let root = std::path::PathBuf::from(status["root"].as_str().unwrap());
    let id = status["id"].as_str().unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while !(root.join(".mdbase/host.lock").is_file() && root.join(".mdbase/host.json").is_file()) {
        assert!(
            std::time::Instant::now() < deadline,
            "the added collection never took the folder host lock"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    // Lock publication precedes NativePlatform::open and its temporary probe
    // files. Establish that this fixture has finished native startup before
    // inspecting it; never retry or relax the empty-folder assertion itself.
    while d.serving(id).await.is_err() {
        assert!(
            std::time::Instant::now() < deadline,
            "the added collection never finished native startup"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(super::local_bootstrap_folder_is_empty(&root).unwrap());
    std::fs::write(root.join("note.md"), b"synthetic").unwrap();
    assert!(!super::local_bootstrap_folder_is_empty(&root).unwrap());
    let mut inner = d.inner.lock().await;
    for host in inner.hosts.iter_mut() {
        host.close().await;
    }
}

/// `sync enable` right after `collection add` waits for the collection to open
/// instead of refusing with `not_serving`.
#[tokio::test]
async fn enable_right_after_add_waits_for_the_open() {
    let dir = crate::testutil::TestDir::new("enable-after-add");
    let mut d = daemon(&dir);
    let mut trust = crate::trust::fixture_trust();
    trust.cp_origin = TEST_PAIRING_ORIGIN.into();
    Arc::get_mut(&mut d).unwrap().trust = Some(Arc::new(trust));
    pair_daemon(&d).await;

    for original in [None, Some("spec_version: '0.3.0'\n# Keep this config\n")] {
        let folder = crate::testutil::TestDir::new("enable-after-add-folder");
        std::fs::write(folder.path().join("note.md"), b"synthetic").unwrap();
        let path = folder.path().join("mdbase.yaml");
        if let Some(source) = original {
            std::fs::write(&path, source).unwrap();
        }
        let status = d
            .add(crate::control::AddCollection {
                initialize: false,
                path: folder.path().into(),
                name: None,
                remove_legacy_identity: false,
            })
            .await
            .unwrap();
        let id = status["id"].as_str().unwrap().to_owned();
        let result = d
            .enable_sync(crate::control::EnableSync {
                collection: id.clone(),
                mode: None,
            })
            .await;
        let yaml = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("config missing after {result:?}: {error}"));
        if let Some(source) = original {
            assert_eq!(yaml, source);
        } else {
            let catalog = mdbn_core::types::Catalog::load([("mdbase.yaml", yaml.as_str())]);
            assert_eq!(
                catalog.settings().timezone,
                mdbn_local_host::SystemZones::detected_machine_zone()
            );
            assert_eq!(catalog.settings().types_folder, "_types");
        }
        if let Err(error) = result {
            assert_ne!(error.reason.as_deref(), Some("not_serving"), "{error:?}");
        }
        d.inner
            .lock()
            .await
            .hosts
            .iter_mut()
            .find(|host| host.entry().id == id)
            .unwrap()
            .close()
            .await;
    }
}

#[tokio::test]
async fn desktop_initialize_and_explicit_timezone_update_use_collection_config() {
    let dir = crate::testutil::TestDir::new("timezone");
    let folder = crate::testutil::TestDir::new("timezone-folder");
    let original = "# Collection config\nspec_version: '0.3.0'\nsettings:\n  types_folder: Types # custom folder\nx-example: retained # comment\n";
    let config = folder.path().join("mdbase.yaml");
    std::fs::write(&config, original).unwrap();
    let d = paired_daemon(&dir).await;
    let added = d
        .add(crate::control::AddCollection {
            path: folder.path().into(),
            name: None,
            initialize: true,
            remove_legacy_identity: false,
        })
        .await
        .unwrap();
    let id = added["id"].as_str().unwrap().to_owned();
    d.settled_status(&id, std::time::Duration::from_secs(20))
        .await
        .unwrap();

    let read = d
        .collection_timezone(crate::control::CollectionTimezone {
            collection: id.clone(),
            timezone: None,
        })
        .await
        .unwrap();
    assert_eq!(read["timezone"], serde_json::Value::Null);
    assert_eq!(
        read["detected_timezone"],
        json!(mdbn_local_host::SystemZones::detected_machine_zone())
    );
    assert_eq!(std::fs::read_to_string(&config).unwrap(), original);
    let invalid = d
        .collection_timezone(crate::control::CollectionTimezone {
            collection: id.clone(),
            timezone: Some("Mars/Olympus".into()),
        })
        .await
        .unwrap_err();
    assert_eq!(invalid.reason.as_deref(), Some("invalid_timezone"));
    assert_eq!(std::fs::read_to_string(&config).unwrap(), original);

    for zone in ["Australia/Melbourne", "Europe/London"] {
        let updated = d
            .collection_timezone(crate::control::CollectionTimezone {
                collection: id.clone(),
                timezone: Some(zone.into()),
            })
            .await
            .unwrap();
        assert_eq!(updated["timezone"], zone);
        let yaml = std::fs::read_to_string(&config).unwrap();
        assert!(yaml.contains("# Collection config"));
        assert!(yaml.contains("x-example: retained # comment"));
        assert!(yaml.contains("  types_folder: Types # custom folder"));
        let catalog = mdbn_core::types::Catalog::load([("mdbase.yaml", yaml.as_str())]);
        assert_eq!(catalog.settings().types_folder, "Types");
        assert_eq!(catalog.settings().timezone.as_deref(), Some(zone));
    }
    for host in &mut d.inner.lock().await.hosts {
        host.close().await;
    }
}

#[tokio::test]
async fn desktop_initialize_records_detected_timezone_in_a_new_folder() {
    let dir = crate::testutil::TestDir::new("timezone-init");
    let folder = crate::testutil::TestDir::new("timezone-init-folder");
    let d = paired_daemon(&dir).await;
    d.add(crate::control::AddCollection {
        path: folder.path().into(),
        name: Some("New notes".into()),
        initialize: true,
        remove_legacy_identity: false,
    })
    .await
    .unwrap();
    let yaml = std::fs::read_to_string(folder.path().join("mdbase.yaml")).unwrap();
    let catalog = mdbn_core::types::Catalog::load([("mdbase.yaml", yaml.as_str())]);
    assert_eq!(
        catalog.settings().timezone,
        mdbn_local_host::SystemZones::detected_machine_zone()
    );
    for host in &mut d.inner.lock().await.hosts {
        host.close().await;
    }
}

/// LAB smoke (main 1a5a20830): `collection resume` returned before the
/// collection served again, so an immediate `holds` got unavailable/not_serving.
/// Resume now returns once it serves.
#[tokio::test]
async fn resume_returns_once_the_collection_serves_again() {
    let dir = crate::testutil::TestDir::new("resume-serves");
    let folder = crate::testutil::TestDir::new("resume-serves-folder");
    let d = paired_daemon(&dir).await;
    let status = d
        .add(crate::control::AddCollection {
            initialize: false,
            path: folder.path().to_path_buf(),
            name: None,
            remove_legacy_identity: false,
        })
        .await
        .unwrap();
    let id = status["id"].as_str().unwrap().to_string();
    for _ in 0..1000 {
        if d.holds(&id).await.is_ok() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    for _ in 0..3 {
        let paused = d.set_paused(&id, true).await.unwrap();
        assert_eq!(paused["state"], "paused");
        assert!(d.holds(&id).await.is_err(), "paused: not serving");
        let resumed = d.set_paused(&id, false).await.unwrap();
        assert_eq!(resumed["state"], "ready", "{resumed}");
        let holds = d.holds(&id).await;
        assert!(holds.is_ok(), "{:?}", holds.err());
    }
    let mut inner = d.inner.lock().await;
    for host in inner.hosts.iter_mut() {
        host.close().await;
    }
}

#[tokio::test]
async fn join_missing_current_account_denies_before_folder_io() {
    let dir = crate::testutil::TestDir::new("join-current-source");
    let d = daemon(&dir);
    crate::cloud::CloudConfig {
        schema_version: 1,
        server_url: "https://connect-lab.mdbase.dev".into(),
        connector_id: Some("66666666-6666-4666-8666-666666666666".into()),
        ..Default::default()
    }
    .save(&d.profile.cloud_file())
    .unwrap();
    d.secrets
        .set(crate::cloud::CONNECTOR_TOKEN, b"synthetic-connector-token")
        .unwrap();
    let error = d
        .join(crate::control::JoinCollection {
            recover_removed: false,
            private: false,
            collection: "44444444-4444-4444-8444-444444444444".into(),
            path: dir.path().join("absent-folder"),
            name: None,
        })
        .await
        .unwrap_err();
    assert_eq!(error.reason.as_deref(), Some("account_changed"));
    assert!(!dir.path().join("absent-folder").exists());
    assert!(
        d.inner
            .lock()
            .await
            .registry
            .get("44444444-4444-4444-8444-444444444444")
            .is_none()
    );
}

/// Joining and enabling sync need a signed-in device whose server is this
/// build's pinned control plane; anything else refuses before Connect or the
/// registry is touched.
#[tokio::test]
async fn join_and_enable_refuse_without_sign_in_or_the_pinned_control_plane() {
    let dir = crate::testutil::TestDir::new("join-refusals");
    let d = daemon(&dir);
    let folder = dir.path().join("joined");
    std::fs::create_dir_all(&folder).unwrap();
    let join = || crate::control::JoinCollection {
        recover_removed: false,
        private: false,
        collection: "44444444-4444-4444-8444-444444444444".into(),
        path: folder.clone(),
        name: None,
    };
    let e = d.join(join()).await.unwrap_err();
    assert_eq!(e.reason.as_deref(), Some("not_signed_in"));
    // Signed in to a server that is not the trusted control plane.
    crate::cloud::CloudConfig {
        schema_version: 1,
        server_url: "https://connect.example".into(),
        connector_id: Some("66666666-6666-4666-8666-666666666666".into()),
        ..Default::default()
    }
    .save(&d.profile.cloud_file())
    .unwrap();
    d.secrets
        .set(crate::cloud::CONNECTOR_TOKEN, b"connector-token")
        .unwrap();
    let e = d.join(join()).await.unwrap_err();
    assert_eq!(e.reason.as_deref(), Some("sync_config_invalid"));
    let e = d
        .enable_sync(crate::control::EnableSync {
            collection: "44444444-4444-4444-8444-444444444444".into(),
            mode: Some(SyncMode::Synced),
        })
        .await
        .unwrap_err();
    assert_eq!(e.reason.as_deref(), Some("sync_config_invalid"));
    assert!(
        d.inner
            .lock()
            .await
            .registry
            .get("44444444-4444-4444-8444-444444444444")
            .is_none()
    );
}

/// `status` names the paired account (not a secret), the signed-in server and the
/// build's environment.
#[tokio::test]
async fn status_names_the_account_server_and_environment() {
    let dir = crate::testutil::TestDir::new("status-account");
    let d = daemon(&dir);
    let s = d.status().await;
    assert_eq!(s.account.account_id, None);
    assert_eq!(s.account.server, None);
    assert_eq!(
        s.account.environment,
        crate::trust::Environment::embedded().name()
    );
    let json = serde_json::to_value(&s.account).unwrap();
    assert!(json.get("account_id").is_none());
    assert!(
        !serde_json::to_string(&s)
            .unwrap()
            .contains("connector-token"),
        "no secret in status"
    );
}

/// `collection.join --private` persists the SAS requester state in the OS
/// keychain BEFORE any Connect I/O: without a keychain backend it refuses, nothing
/// is sent (the control plane here is unreachable) and nothing is registered.
#[tokio::test]
async fn private_join_needs_the_keychain_journal_before_any_io() {
    let dir = crate::testutil::TestDir::new("private-join-journal");
    let d = daemon(&dir);
    let device = mdbn_wire::common::B16(d.identity.get().unwrap().device_id);
    let account = "11111111-1111-4111-8111-111111111111";
    let record = crate::cloud::AccountRecord {
        schema_version: 1,
        epoch: 1,
        signed_in: true,
        connector_id: Some("66666666-6666-4666-8666-666666666666".into()),
        account_id: Some(account.into()),
    };
    let cfg = crate::cloud::CloudConfig {
        schema_version: 1,
        account_epoch: 1,
        // This build's (LAB, in tests) pinned control plane, but nothing listens:
        // reaching Connect would fail with sync_unreachable, not the refusal below.
        server_url: "https://connect-lab.mdbase.dev".into(),
        connector_id: Some("66666666-6666-4666-8666-666666666666".into()),
        ..Default::default()
    };
    cfg.save(&d.profile.cloud_file()).unwrap();
    d.secrets
        .set(crate::cloud::CONNECTOR_TOKEN, b"synthetic-connector-token")
        .unwrap();
    d.authority.publish_account(&record, &cfg, device).unwrap();
    let folder = dir.path().join("private-join");
    std::fs::create_dir_all(&folder).unwrap();
    let e = d
        .join(crate::control::JoinCollection {
            recover_removed: false,
            private: true,
            collection: "44444444-4444-4444-8444-444444444444".into(),
            path: folder.clone(),
            name: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        e.reason.as_deref(),
        Some("credential_store_unsupported"),
        "{e:?}"
    );
    assert!(
        d.inner
            .lock()
            .await
            .registry
            .get("44444444-4444-4444-8444-444444444444")
            .is_none()
    );
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
}

/// `collection.update` renames and describes a collection, persists it, and
/// refuses names that could mislead an approval screen.
#[tokio::test]
async fn update_renames_and_describes_and_persists() {
    let dir = crate::testutil::TestDir::new("update-collection");
    let folder = crate::testutil::TestDir::new("update-collection-folder");
    let d = paired_daemon(&dir).await;
    let added = d
        .add(crate::control::AddCollection {
            initialize: false,
            path: folder.path().to_path_buf(),
            name: None,
            remove_legacy_identity: false,
        })
        .await
        .unwrap();
    let id = added["id"].as_str().unwrap().to_string();
    let update = |name: Option<&str>, description: Option<&str>| crate::control::UpdateCollection {
        collection: id.clone(),
        name: name.map(Into::into),
        description: description.map(Into::into),
    };
    let s = d
        .update_collection(update(Some("  Workouts "), Some("Lifting log")))
        .await
        .unwrap();
    assert_eq!(
        (s["name"].as_str(), s["description"].as_str()),
        (Some("Workouts"), Some("Lifting log"))
    );
    // Omitted fields are unchanged; an empty description clears it.
    let s = d.update_collection(update(None, Some(""))).await.unwrap();
    assert_eq!(s["name"], "Workouts");
    assert!(s.get("description").is_none());
    for bad in [
        "",
        "   ",
        "Notes\u{202e}gpj",
        "a\nb",
        "a\u{2028}b",
        "a\u{2029}b",
        &"x".repeat(101),
    ] {
        let e = d
            .update_collection(update(Some(bad), None))
            .await
            .unwrap_err();
        assert_eq!(e.code, "invalid_request", "{bad:?}");
    }
    let saved = Registry::load(&d.profile.registry_file()).unwrap();
    assert_eq!(saved.get(&id).unwrap().name, "Workouts");
    let mut inner = d.inner.lock().await;
    for host in inner.hosts.iter_mut() {
        host.close().await;
    }
}

/// Changes made through the control API land in `activity.list`, newest first,
/// with the collection's name even after it is removed.
#[tokio::test]
async fn control_changes_are_logged_as_activity() {
    let dir = crate::testutil::TestDir::new("activity-log");
    let folder = crate::testutil::TestDir::new("activity-log-folder");
    let d = paired_daemon(&dir).await;
    let call = |method: &str, params: Value| {
        let d = d.clone();
        let req = Request {
            v: PROTOCOL,
            id: 1,
            method: method.into(),
            params,
        };
        async move { d.handle_and_note(&req, &mut ConnAuth::default()).await }
    };
    let added = call(
        Method::COLLECTION_ADD,
        json!({"path": folder.path(), "name": "Notes"}),
    )
    .await
    .unwrap();
    let id = added["id"].as_str().unwrap().to_string();
    call(
        Method::COLLECTION_UPDATE,
        json!({"collection": id, "name": "Journal"}),
    )
    .await
    .unwrap();
    call(Method::COLLECTION_REMOVE, json!({"collection": id}))
        .await
        .unwrap();
    assert!(
        call(Method::COLLECTION_REMOVE, json!({"collection": id}))
            .await
            .is_err()
    );
    let log = call(Method::ACTIVITY_LIST, json!({})).await.unwrap();
    let seen: Vec<(String, String)> = log
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            (
                e["kind"].as_str().unwrap().into(),
                e["collection_name"].as_str().unwrap().into(),
            )
        })
        .collect();
    assert_eq!(
        seen,
        [
            ("collection_removed".into(), "Journal".into()),
            ("collection_updated".into(), "Journal".into()),
            ("collection_added".into(), "Notes".into()),
        ],
        "a failed call adds nothing"
    );
}

/// Adopt is refused while the local replica has holds or conflicts.
#[test]
fn adopt_is_refused_while_replica_holds_are_open() {
    assert!(adopt_holds_refusal("c", Some((0, 0))).is_ok());
    assert!(adopt_holds_refusal("other", None).is_ok());
    for replica in [(1, 0), (0, 1)] {
        let e = adopt_holds_refusal("c", Some(replica)).unwrap_err();
        assert_eq!(e.reason.as_deref(), Some("holds_pending"));
    }
}

#[tokio::test]
async fn status_is_built_once_per_change_for_every_subscriber() {
    let dir = crate::testutil::TestDir::new("status-feed");
    let d = daemon(&dir);
    let publisher = tokio::spawn(d.clone().publish_status());
    let (mut a, mut b) = (d.status_feed.subscribe(), d.status_feed.subscribe());
    while d.changes.receiver_count() == 0 {
        tokio::task::yield_now().await;
    }
    d.bump();
    for feed in [&mut a, &mut b] {
        tokio::time::timeout(Duration::from_secs(5), feed.changed())
            .await
            .unwrap()
            .unwrap();
    }
    let (a, b) = (a.borrow().clone().unwrap(), b.borrow().clone().unwrap());
    assert!(Arc::ptr_eq(&a, &b), "one build shared by both subscribers");
    assert_eq!(a["pid"], std::process::id());
    publisher.abort();
}

#[test]
fn a_joined_collection_takes_the_account_name() {
    let root = std::path::Path::new("/home/u/Notes folder");
    let name = |given, account| join_name(given, account, root).unwrap();
    assert_eq!(name(Some(" Mine "), Some("Work notes")), "Mine");
    assert_eq!(name(None, Some("Work notes")), "Work notes");
    // The control plane's placeholder, a missing name or an unusable one: the folder.
    assert_eq!(name(None, Some(SERVER_PLACEHOLDER_NAME)), "Notes folder");
    assert_eq!(name(None, None), "Notes folder");
    assert_eq!(name(None, Some("bad\u{202E}name")), "Notes folder");
    assert!(join_name(Some(""), None, root).is_err());
}

#[test]
fn an_unknown_collection_is_not_found_not_refused() {
    use crate::cloud::CloudError;
    let e = join_refusal(CloudError::Server(404, "not_found".into()));
    assert_eq!(
        (e.code.as_str(), e.reason.as_deref()),
        ("not_found", Some("not_found"))
    );
    assert_eq!(
        cloud_refusal(CloudError::Server(404, "not_found".into()))
            .reason
            .as_deref(),
        Some("sync_refused")
    );
    for other in [
        CloudError::Server(404, "error".into()),
        CloudError::Server(409, "not_current_cloud_copy".into()),
    ] {
        assert_eq!(join_refusal(other).reason.as_deref(), Some("sync_refused"));
    }
}

#[test]
fn revoked_join_explains_how_to_pair_a_new_identity() {
    let error = join_refusal(crate::cloud::CloudError::Server(
        409,
        "device_revoked".into(),
    ));
    assert_eq!(error.code, "not_authorized");
    assert_eq!(error.reason.as_deref(), Some("device_revoked"));
    assert!(error.message.contains("--state-dir"));
    assert!(error.message.contains("new empty folder"));
}

#[test]
fn only_the_legacy_identity_entry_is_removed() {
    let id = "4c18af2e-b04a-4b77-b83e-493c3695962e";
    for (before, after) in [
        (
            format!("a: 1\nx-mdbase-connect:\n  collection_id: {id}\n  # note\nb: 2\n"),
            "a: 1\nb: 2\n".to_owned(),
        ),
        (
            format!("x-mdbase-connect: {{collection_id: {id}}}\n\nb: 2\n"),
            "\nb: 2\n".to_owned(),
        ),
        (
            format!("a: 1\n\"x-mdbase-connect\" :\n    collection_id: '{id}'\n"),
            "a: 1\n".to_owned(),
        ),
        (
            format!("# x-mdbase-connect: old\nx-mdbase-connect:\n  collection_id: {id}\n"),
            "# x-mdbase-connect: old\n".to_owned(),
        ),
    ] {
        assert_eq!(
            without_legacy_identity(&before).as_deref(),
            Some(after.as_str())
        );
    }
    // An entry a line edit cannot remove exactly is left for the user.
    for unremovable in [
        format!("{{a: 1, x-mdbase-connect: {{collection_id: {id}}}}}\n"),
        "x-mdbase-connect-other: 1\n".to_owned(),
    ] {
        assert_eq!(without_legacy_identity(&unremovable), None);
    }
}

#[test]
fn a_commented_identity_is_no_claim() {
    let dir = crate::testutil::TestDir::new("classify-comment");
    let folder = dir.path().join("notes");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join("mdbase.yaml"),
        "spec_version: 0.3.0 # x-mdbase-connect\n# x-mdbase-connect:\n#   collection_id: x\n",
    )
    .unwrap();
    assert_eq!(classify_folder(&folder).unwrap(), FolderClaim::Free);
    std::fs::write(folder.join("mdbase.yaml"), "a: [\n").unwrap();
    assert_eq!(
        classify_folder(&folder).unwrap_err().reason.as_deref(),
        Some("invalid_config")
    );
}

/// Turning sync on makes a cloud copy by default, a folder with files included.
/// Only a collection taken over from today's connector stays Private, and an
/// interrupted adopt keeps the mode it started with.
#[test]
fn sync_defaults_to_a_cloud_copy() {
    assert!(!sync_e2e(None, None, false).unwrap());
    assert!(sync_e2e(None, None, true).unwrap());
    assert!(sync_e2e(None, Some(SyncMode::SyncedE2e), false).unwrap());
    assert!(!sync_e2e(None, Some(SyncMode::Synced), true).unwrap());
    assert!(sync_e2e(Some(true), None, false).unwrap());
    assert!(!sync_e2e(Some(false), None, true).unwrap());
    let changed = sync_e2e(Some(true), Some(SyncMode::Synced), false).unwrap_err();
    assert_eq!(changed.reason.as_deref(), Some("adopt_in_progress"));
}

#[tokio::test]
async fn bulk_ack_clears_one_collections_added_access_and_needs_privilege() {
    let dir = crate::testutil::TestDir::new("bulk-ack");
    let d = daemon(&dir);
    let listed = |id: &str, collection: &str| CachedGrant {
        grant: id.into(),
        collection: collection.into(),
        app_name: "Café \"ノート\"".into(),
        folders: Some(vec!["Café/下書き".into()]),
        ..grant(1)
    };
    {
        let mut inner = d.inner.lock().await;
        let access = &mut inner.access;
        access.sync_from_control_plane(
            "c",
            &[listed("a1", "c"), listed("a2", "c")],
            1,
            1000,
            false,
        );
        access.sync_from_control_plane("other", &[listed("o1", "other")], 1, 1000, false);
        access.require_grant_approval = true;
        access.sync_from_control_plane(
            "c",
            &[listed("a1", "c"), listed("a2", "c"), listed("p1", "c")],
            2,
            1000,
            false,
        );
        // Model evidence already retained for an active grant in the cache.
        access.entries[0].grant.declared_setup = Some(
            serde_json::from_value(json!({
                "declaration": {"id": "com.example.notes", "description": "Café/文"},
                "application_id": "com.example.notes",
                "digest": "setup-digest",
                "operations": ["assess_collection_setup", "apply_collection_setup"],
                "authorization_binding_digest": "binding-digest"
            }))
            .unwrap(),
        );
    }
    let original = d.inner.lock().await.access.clone();
    for collection in [None, Some("c"), Some("other"), Some("missing")] {
        let req = Request {
            v: PROTOCOL,
            id: 1,
            method: Method::ACCESS_LIST.into(),
            params: collection.map_or_else(|| json!({}), |id| json!({"collection": id})),
        };
        let reply = d.handle(&req, &mut ConnAuth::default()).await.unwrap();
        let projected: Vec<_> = original
            .list(collection)
            .into_iter()
            .map(|entry| {
                let mut row = entry.clone();
                row.grant.declared_setup = None;
                row
            })
            .collect();
        assert_eq!(
            serde_json::to_vec(&reply).unwrap(),
            serde_json::to_vec(&serde_json::to_value(&projected).unwrap()).unwrap(),
            "access.list {collection:?}"
        );
    }
    assert_eq!(
        serde_json::to_vec(&d.inner.lock().await.access).unwrap(),
        serde_json::to_vec(&original).unwrap()
    );
    let ack = |privileged| {
        let d = d.clone();
        async move {
            let req = Request {
                v: PROTOCOL,
                id: 1,
                method: Method::ACCESS_ACK.into(),
                params: json!({"collection": "c"}),
            };
            d.handle(
                &req,
                &mut ConnAuth {
                    privileged,
                    ..Default::default()
                },
            )
            .await
        }
    };
    let error = ack(false).await.unwrap_err();
    assert_eq!(error.reason.as_deref(), Some("caller_not_authenticated"));
    assert!(
        d.inner
            .lock()
            .await
            .access
            .entries
            .iter()
            .all(|e| !e.acknowledged)
    );

    let acked: Vec<AccessEntry> = serde_json::from_value(ack(true).await.unwrap()).unwrap();
    let ids = |entries: &[AccessEntry]| {
        entries
            .iter()
            .map(|e| e.grant.grant.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&acked), ["a1", "a2"]);
    assert!(
        acked
            .iter()
            .all(|entry| entry.grant.declared_setup.is_none())
    );
    let state = |id: &str| {
        let inner = d.inner.try_lock().unwrap();
        let e = inner
            .access
            .entries
            .iter()
            .find(|e| e.grant.grant == id)
            .unwrap();
        (e.state, e.acknowledged)
    };
    assert_eq!(state("a1"), (AccessState::Active, true));
    assert_eq!(state("a2"), (AccessState::Active, true));
    assert_eq!(state("p1"), (AccessState::PendingApproval, false));
    assert_eq!(state("o1"), (AccessState::Active, false));
    let saved = AccessList::load(&d.profile.access_file()).unwrap();
    assert_eq!(saved.entries, d.inner.lock().await.access.entries);
    assert_eq!(
        serde_json::to_vec(&saved.entries[0].grant.declared_setup).unwrap(),
        serde_json::to_vec(&original.entries[0].grant.declared_setup).unwrap(),
    );
    // Again: nothing left to acknowledge.
    assert!(ids(&serde_json::from_value::<Vec<_>>(ack(true).await.unwrap()).unwrap()).is_empty());
    for params in [json!({}), json!({"grant": "a1", "collection": "c"})] {
        let req = Request {
            v: PROTOCOL,
            id: 2,
            method: Method::ACCESS_ACK.into(),
            params,
        };
        let error = d
            .handle(
                &req,
                &mut ConnAuth {
                    privileged: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(error.reason.as_deref(), Some("invalid_params"));
    }
}

/// A real daemon's `access.list` once overflowed the control frame and the
/// CLI reported the daemon as unreachable.
#[tokio::test]
async fn an_oversized_reply_is_answered_with_a_typed_error() {
    let dir = crate::testutil::TestDir::new("oversized-reply");
    let d = daemon(&dir);
    let big = CachedGrant {
        app_name: "x".repeat(ipc::MAX_CONTROL_FRAME / 2),
        ..grant(1)
    };
    let other = CachedGrant {
        grant: "g2".into(),
        ..big.clone()
    };
    d.inner
        .lock()
        .await
        .access
        .sync_from_control_plane("c", &[big, other], 1, 1000, false);
    let (client, server) = tokio::io::duplex(1 << 16);
    let serving = tokio::spawn(serve_control(d.clone(), Box::new(server)));
    let (mut rd, mut wr) = tokio::io::split(client);
    let reader = tokio::spawn(async move {
        let mut replies = Vec::new();
        while let Some(frame) = ipc::read_frame(&mut rd, ipc::MAX_CONTROL_FRAME)
            .await
            .unwrap()
        {
            replies.push(serde_json::from_slice::<Response>(&frame).unwrap());
            if replies.len() == 2 {
                break;
            }
        }
        replies
    });
    for (id, method) in [(7, Method::ACCESS_LIST), (8, Method::PING)] {
        let req = Request {
            v: PROTOCOL,
            id,
            method: method.into(),
            params: json!({}),
        };
        ipc::write_frame(&mut wr, &serde_json::to_vec(&req).unwrap())
            .await
            .unwrap();
    }
    let replies = reader.await.unwrap();
    let error = replies[0].error.as_ref().unwrap();
    assert_eq!(replies[0].id, Some(7));
    assert_eq!(
        (error.code.as_str(), error.reason.as_deref()),
        ("too_large", Some("response_too_large"))
    );
    assert_eq!(replies[1].id, Some(8), "the connection stays usable");
    assert!(replies[1].result.is_some());
    drop(wr);
    serving.await.unwrap().unwrap();
}

#[tokio::test]
async fn beta_126_folder_recovery_needs_enrollment_consent_and_a_stopped_daemon() {
    use sha2::{Digest, Sha256};
    use std::fs;
    let current = crate::testutil::TestDir::new("new-account");
    let old = crate::testutil::TestDir::new("beta126");
    fsutil::ensure_private_dir(old.path()).unwrap();
    let notes = crate::testutil::TestDir::new("original-notes");
    let root = canonical_dir(notes.path()).unwrap();
    let legacy = Some(old.path());
    let id = "34cdb5ea-69d6-4c3b-ad81-568c40b08bb9";
    fs::write(
        old.path().join("cloud.json"),
        br#"{"version":1,"server_url":"https://connect.example"}"#,
    )
    .unwrap();
    let old_process = fs::File::create(old.path().join("daemon.lock")).unwrap();
    old_process.lock().unwrap();
    let db = rusqlite::Connection::open(old.path().join("connector.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE collections (
            id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
            description TEXT, spec_version TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .unwrap();
    db.execute(
        "INSERT INTO collections(id,path,display_name,spec_version) VALUES(?1,?2,'My Research','0.3.0')",
        rusqlite::params![id, root.to_str().unwrap()],
    ).unwrap();
    let marker = format!("  collection_id: {id}\n");
    let yaml = format!(
        "# vault settings\nspec_version: '0.3.0'\nx-mdbase-connect:\n  # beta metadata\n{marker}  color: blue\nname: Original\n"
    );
    let config = root.join("mdbase.yaml");
    fs::write(&config, &yaml).unwrap();
    fs::write(root.join("note.md"), b"# Local note\r\n").unwrap();
    fs::write(root.join("image.png"), [0xff, 0x00, 0x80, 0xde]).unwrap();
    let hashes =
        || ["note.md", "image.png"].map(|file| Sha256::digest(fs::read(root.join(file)).unwrap()));
    let before = hashes();
    let d = daemon(&current);
    assert_eq!(
        d.legacy_folders(legacy).await.unwrap(),
        serde_json::json!({"phase":"sign_in"})
    );
    pair_daemon(&d).await;
    assert_eq!(
        d.legacy_folders(legacy).await.unwrap(),
        serde_json::json!({"phase":"waiting"})
    );
    let cloud_file = d.profile.cloud_file();
    let mut cfg = crate::cloud::CloudConfig::load(&cloud_file)
        .unwrap()
        .unwrap();
    cfg.device_registered = true;
    cfg.save(&cloud_file).unwrap();
    let offer = d.legacy_folders(legacy).await.unwrap();
    let request = || {
        serde_json::from_value(
            serde_json::json!({"epoch":offer["epoch"],"folder":offer["folders"][0]}),
        )
        .unwrap()
    };
    assert_eq!(offer["folders"], serde_json::json!([{"id":id,"path":root}]));
    // A declined confirmation sends no mutation. Listing only inspected the old registry.
    assert_eq!(fs::read_to_string(&config).unwrap(), yaml);
    assert_eq!(hashes(), before);
    let err = d
        .recover_legacy_folder(legacy, request())
        .await
        .unwrap_err();
    assert_eq!(err.reason.as_deref(), Some("legacy_daemon_running"));
    assert_eq!(fs::read_to_string(&config).unwrap(), yaml);
    assert!(!current.path().join("legacy-folders").exists());
    assert_eq!(hashes(), before);
    drop(old_process);
    // A failed registry commit after retiring the marker must remain retryable.
    let registry = d.profile.registry_file();
    let previous_registry = fsutil::read_optional(&registry).unwrap();
    if previous_registry.is_some() {
        fs::remove_file(&registry).unwrap();
    }
    fs::create_dir(&registry).unwrap();
    assert!(d.recover_legacy_folder(legacy, request()).await.is_err());
    assert_eq!(
        fs::read_to_string(&config).unwrap(),
        yaml.replace(&marker, "")
    );
    fs::remove_dir(&registry).unwrap();
    if let Some(previous) = previous_registry {
        fsutil::write_atomic(&registry, &previous).unwrap();
    }
    // Registry write failures invalidate live authority. Reauthenticate, then
    // confirm the still-visible hint using the new enrollment epoch.
    assert!(d.authority.incarnation().is_none());
    pair_daemon(&d).await;
    let mut cfg = crate::cloud::CloudConfig::load(&cloud_file)
        .unwrap()
        .unwrap();
    cfg.device_registered = true;
    cfg.save(&cloud_file).unwrap();
    assert_eq!(
        d.recover_legacy_folder(legacy, request())
            .await
            .unwrap_err()
            .reason
            .as_deref(),
        Some("account_changed"),
    );
    let after = d.legacy_folders(legacy).await.unwrap();
    let request = || {
        serde_json::from_value(
            serde_json::json!({"epoch":after["epoch"],"folder":after["folders"][0]}),
        )
        .unwrap()
    };
    let added = d.recover_legacy_folder(legacy, request()).await.unwrap();
    assert_ne!(added["id"], id);
    let live = d
        .settled_status(added["id"].as_str().unwrap(), Duration::from_secs(10))
        .await
        .unwrap();
    assert!(live.state.is_serving(), "{live:?}");
    assert_eq!(
        d.recover_legacy_folder(legacy, request()).await.unwrap()["id"],
        added["id"]
    );
    assert_eq!(
        d.legacy_folders(legacy).await.unwrap()["folders"],
        serde_json::json!([])
    );
    assert_eq!(
        fs::read_to_string(config).unwrap(),
        yaml.replace(&marker, "")
    );
    assert_eq!(hashes(), before);
    let receipt = fs::read(
        current
            .path()
            .join("legacy-folders")
            .join(format!("{id}.json")),
    )
    .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&receipt).unwrap(),
        offer["folders"][0]
    );
}
