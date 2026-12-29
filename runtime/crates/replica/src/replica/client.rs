//! The in-process client API (`replica-client-api.md`), implemented on [`Replica`].

mod backlinks;
mod contract_query;
mod contract_records;
mod describe;
pub(crate) mod pending;
mod per_record;
pub(super) mod projected_query;
mod resolve_links;
mod resources;
mod type_packs;
mod validation;

use mdbn_core::query::{Query, QueryEnv, QueryRecord, Verdict};
use mdbn_core::state::StateView;
use mdbn_wire::client::{
    FileContentProfile, FileState, FileView, GrantInfo, HelloParams, HelloResult, Hold, Include,
    Issue, Materialization, MaterializeMode, OpenUploadParams, OpenUploadResult, QueryResult,
    Receipt, ReceiptState, RecordView, SubmitParams, SyncStatus, UploadChunkParams,
};
use mdbn_wire::common::{Hash, Uuid, Value, Version};
use mdbn_wire::policy::Role;

use super::submit::store_err;
use super::{Replica, Session, local_web};
use crate::api::{
    ApiResult, CallbackId, ChangesResult, ClientApi, ConflictEntry, Describe, ErrorCode,
    FenceEditor, FenceResult, FileList, HoldResolution, ListFiles, NewTypeFile, PendingDevice,
    Push, SessionAuth, SessionId, StreamId, Target,
};
use crate::convert;
use crate::layer::LayerView;
use crate::plan::StoreView;
use crate::store::{FileLocal, Page, Store};

/// The client API version this replica serves (compatible back through 1.0).
/// 1.1: upload file identity. 1.2: grant file scope and change-feed entity.
/// 1.3: current role-effective grant in status. 1.4: record history.
pub const API_VERSION: Version = Version { major: 1, minor: 4 };

/// Every capability (`policy.md` §5), granted to the hosting app.
pub const ALL_CAPABILITIES: [&str; 9] = [
    "collection.read",
    "records.create",
    "records.edit",
    "records.delete",
    "views.manage",
    "definitions.manage",
    "background.schedule",
    "offline.replica",
    "history.read",
];

const LOCAL_WEB_CAPABILITIES: [&str; 4] = {
    use crate::policy::capability::{CREATE, DELETE, EDIT, READ};
    [READ, CREATE, EDIT, DELETE]
};

fn not_yet<T>(what: &str) -> ApiResult<T> {
    Err(ErrorCode::Unavailable
        .err_with_reason("not_implemented", format!("{what} is not implemented yet")))
}

impl<S: Store> Replica<S> {
    /// The hosted replica has no stream connection to the log service yet
    /// (`replica-client-api.md` §11): it neither admits the marker nor serves
    /// the methods, rather than showing only the peers on its own actor.
    fn presence_served(&self) -> ApiResult<()> {
        if self.is_hosted() {
            return not_yet("presence");
        }
        Ok(())
    }

    /// As for presence: a room needs the stream the hosted replica lacks
    /// (`replica-client-api.md` §15).
    fn room_served(&self) -> ApiResult<()> {
        if self.is_hosted() {
            return not_yet("rooms");
        }
        Ok(())
    }

    /// Terminal apply faults require disposal of this instance and its sealer.
    /// Recover/reload durable storage, supply a fresh sealer, then `Replica::open`;
    /// reusing a failed logical cache or toggling a flag is NOT recovery.
    /// A known aborted transaction may retry normally and returns `false` here.
    /// Client sessions are closed on either fault and must reconnect/resubscribe.
    pub fn requires_reopen(&self) -> bool {
        self.apply_fault.is_some()
    }

    /// What fenced this instance, while [`Self::requires_reopen`]. The
    /// `integrity` incident then names the cause, not a later
    /// `apply_reopen_required` echo.
    pub fn fence(&self) -> Option<super::Fence> {
        self.apply_fault
    }

    pub(crate) fn check_apply_health(&self) -> ApiResult<()> {
        if self.apply_fault.is_some() {
            return Err(ErrorCode::Unavailable.err_with_reason(
                "apply_reopen_required",
                "dispose and reopen the replica from recovered durable storage",
            ));
        }
        if self.is_apply_recovering() {
            return Err(ErrorCode::Unavailable.err_with_reason(
                "apply_recovering",
                "control apply is recovering; retry after its verified prefix is restored",
            ));
        }
        if !self.hosted_serving() {
            return Err(ErrorCode::Unavailable.err_with_reason(
                "hosted_rebuilding",
                "the hosted replica is rebuilding from the log; retry",
            ));
        }
        Ok(())
    }

    pub(crate) fn session(&self, s: SessionId) -> ApiResult<&Session> {
        self.check_apply_health()?;
        self.sessions
            .get(&s)
            .filter(|session| match session.auth {
                SessionAuth::LocalWeb(owner) => self.local_web_live(owner),
                _ => true,
            })
            .ok_or_else(|| ErrorCode::Unauthenticated.err("no such session"))
    }

    /// Whether this replica may serve app (granted) sessions at all: its key must be
    /// trusted on this device and the collection state in the log must be
    /// the one the user chose (a log that claims cloud copy
    /// on its own serves no apps).
    pub(crate) fn serves_apps(&self) -> Result<(), &'static str> {
        // while lost control is latched, or a rollback has not
        // finished, only the hosting app is served.
        if self.lost_control_pending() {
            return Err("re-syncing after a lost log tail; only the hosting app is served");
        }
        if self.private_key_repair_blocked() {
            return Err("the collection key is being verified against the applied policy");
        }
        if self.key_untrusted {
            return Err("the collection key is not trusted on this device");
        }
        if let Some(chosen) = self.cfg.chosen_state
            && self.policy.cstate.is_some()
            && self.policy.cstate != Some(chosen)
        {
            return Err("the collection state differs from the one chosen on this device");
        }
        Ok(())
    }

    pub(crate) fn grant_now(&self, grant: &Uuid) -> ApiResult<crate::policy::EffectiveGrant> {
        // no grant is effective while lost control is latched (only the
        // hosting app is served), and a latched grant stays revoked until the log
        // shows it again.
        if self.lost_control_pending() || self.grant_latched(grant) {
            return Err(ErrorCode::Unauthenticated.err("the grant was revoked"));
        }
        if self.local_only() {
            let mut grant = self
                .grant_source
                .as_ref()
                .ok_or_else(|| ErrorCode::Unauthenticated.err("no grant authority"))?
                .grant(grant)?;
            grant.role = grant.role.min(
                self.authorize(grant.account, self.cfg.collection)
                    .ok_or_else(|| {
                        ErrorCode::Forbidden.err_with_reason(
                            "grant_account_mismatch",
                            "grant account is not authorized here",
                        )
                    })?,
            );
            Ok(grant)
        } else {
            self.policy
                .effective_grant(grant)
                .ok_or_else(|| ErrorCode::Unauthenticated.err("the grant was revoked"))
        }
    }

    pub(crate) fn grant_for_client(
        &self,
        grant: &Uuid,
        client_pk: &[u8; 32],
    ) -> ApiResult<crate::policy::EffectiveGrant> {
        let current = self.grant_now(grant)?;
        if current.client_pk.0 != *client_pk {
            return Err(ErrorCode::Unauthenticated
                .err_with_reason("grant_key_mismatch", "the grant belongs to another client"));
        }
        Ok(current)
    }

    /// Current collection authority for an independently authenticated account.
    /// Local-only uses registered ownership; synced/shared uses current signed
    /// membership and role, never the original creator or stale local metadata.
    /// The caller authenticates `active_account`; this lookup does not do so.
    pub fn authorize(
        &self,
        active_account: Uuid,
        collection: Uuid,
    ) -> Option<mdbn_wire::policy::Role> {
        if self.apply_fault.is_some()
            || collection != self.cfg.collection
            || active_account == crate::policy::SERVICE_ACCOUNT
            // a member removed in a lost window stays removed here.
            || self.latch.members.contains(&active_account)
        {
            return None;
        }
        if !self.local_only() {
            return self.policy.members.get(&active_account).copied();
        }
        let source = self.grant_source.as_ref()?;
        if source.active_account() != Some(active_account) {
            return None;
        }
        source
            .owner_identity()
            .filter(|owner| {
                owner.collection.0 != [0; 16]
                    && owner.device.0 != [0; 16]
                    && owner.collection == collection
                    && owner.device == self.cfg.device_id
                    && owner.account == active_account
            })
            .map(|_| mdbn_wire::policy::Role::Owner)
    }

    pub(crate) fn serving_account_matches(&self, account: &Uuid) -> bool {
        if !self.local_only() {
            return self
                .policy
                .writer_serves_account(&self.cfg.device_id, account);
        }
        self.grant_source
            .as_ref()
            .and_then(|source| source.active_account())
            .is_some_and(|active| {
                active == *account && self.authorize(active, self.cfg.collection).is_some()
            })
    }

    /// This replica instance's wake identity (random per open; the host's live
    /// admission bridge compares it with each observation).
    pub fn wake_instance(&self) -> u64 {
        self.live.instance
    }

    /// Read-only policy binding: the policy of the last applied verified prefix holds
    /// an active grant `grant` bound to `client_pk`. Not freshness, a current head,
    /// account, custody or Ready: hosts combine it with live verified admission, and
    /// the replica still authorizes each method/path/record itself.
    pub fn grant_authorized(&self, grant: &Uuid, client_pk: &[u8; 32]) -> bool {
        self.apply_fault.is_none()
            && !self.local_only()
            && self.policy.grant_for_client(grant, client_pk).is_some()
    }

    /// Install the trusted host's dynamic local grant/ownership provider. Synced
    /// authority remains policy-based. Missing/changed provenance closes sessions.
    pub fn set_grant_source(&mut self, source: Box<dyn crate::policy::GrantSource>) {
        self.grant_source = Some(source);
        self.close_revoked_sessions();
    }

    /// Call on grant/lease/owner changes; reads and outputs also recheck dynamically.
    pub fn grants_changed(&mut self) {
        self.close_revoked_sessions();
        self.cancel_stale_approvals();
    }

    /// Preserve Host capture before bootstrap; a confirmed Viewer role narrows it.
    pub(crate) fn host_is_viewer(&self) -> bool {
        self.host_member_role() == Some(Role::Viewer)
    }

    fn host_member_role(&self) -> Option<Role> {
        if self.local_only() || self.is_hosted() {
            return None;
        }
        self.policy
            .devices
            .get(&self.cfg.device_id)
            .filter(|device| device.active)
            .and_then(|device| self.policy.members.get(&device.account))
            .copied()
    }

    pub(super) fn session_grant(&self, auth: &SessionAuth) -> ApiResult<GrantInfo> {
        Ok(match auth {
            SessionAuth::Host => {
                let role = self.host_member_role().unwrap_or(Role::Owner);
                GrantInfo {
                    grant: None,
                    capabilities: ALL_CAPABILITIES
                        .iter()
                        .filter(|cap| {
                            **cap == crate::policy::capability::READ || role >= Role::Editor
                        })
                        .map(|s| s.to_string())
                        .collect(),
                    role,
                    file_folders: None,
                }
            }
            SessionAuth::LocalWeb(owner) => {
                if !self.local_web_live(*owner) {
                    return Err(local_web::revoked());
                }
                GrantInfo {
                    grant: None,
                    capabilities: LOCAL_WEB_CAPABILITIES
                        .iter()
                        .map(|cap| (*cap).into())
                        .collect(),
                    role: Role::Editor,
                    file_folders: None,
                }
            }
            SessionAuth::Grant { grant, client_pk } => {
                if let Err(why) = self.serves_apps() {
                    return Err(ErrorCode::Unavailable.err_with_reason("untrusted", why));
                }
                let g = self.grant_for_client(grant, client_pk)?;
                if !self.serving_account_matches(&g.account) {
                    return Err(ErrorCode::Forbidden.err_with_reason(
                        "grant_account_mismatch",
                        "this device may not serve another account's grant",
                    ));
                }
                // Advertise current role-effective capabilities, not merely the
                // approved/declarative intersection. Calls still reauthorize.
                let caps: Vec<String> = g
                    .capabilities
                    .iter()
                    .filter(|cap| g.allows(cap))
                    .cloned()
                    .collect();
                if caps.is_empty() {
                    return Err(ErrorCode::Forbidden.err("the grant allows nothing"));
                }
                GrantInfo {
                    grant: Some(*grant),
                    capabilities: caps,
                    role: g.role,
                    file_folders: g.file_folders.clone(),
                }
            }
        })
    }

    pub(crate) fn session_status(&self, session: SessionId) -> ApiResult<SyncStatus> {
        let mut status = self.sync_status();
        let auth = &self.session(session)?.auth;
        self.scope_web_status(auth, &mut status)?;
        status.grant = self.session_grant(auth).ok();
        Ok(status)
    }

    pub(super) fn scope_web_status(
        &self,
        auth: &SessionAuth,
        status: &mut SyncStatus,
    ) -> ApiResult<()> {
        if let SessionAuth::LocalWeb(owner) = auth {
            status.oldest_pending = None;
            if status.pending == 0 {
                return Ok(());
            }
            if status.pending > u64::from(pending::SCAN_ROWS) {
                return Err(ErrorCode::TooLarge.err_with_reason(
                    "pending_inventory_budget",
                    "pending status exceeds the local web scan limit",
                ));
            }
            status.pending = 0;
            let mut after = None;
            while let Some(row) = self.store.pending(after, 1).map_err(store_err)?.pop() {
                after = Some(row.order);
                if local_web::pending_owner(&row) == Some(*owner) {
                    status.pending += 1;
                    status
                        .oldest_pending
                        .get_or_insert(row.mutation.clock.instant);
                }
            }
        }
        Ok(())
    }

    pub(crate) fn read_only_volume_err() -> crate::api::ApiError {
        ErrorCode::Forbidden.err_with_reason(
            "read_only_volume",
            "this volume does not support atomic file replacement, so changes cannot be saved",
        )
    }

    fn is_read_only_capability(cap: &str) -> bool {
        matches!(
            cap,
            crate::policy::capability::READ | crate::policy::capability::HISTORY
        )
    }

    /// The session, checked for `cap` against its grant in the current confirmed
    /// policy (`policy.md` §7). A synced host also follows its member role.
    pub(crate) fn require(&self, s: SessionId, cap: &str) -> ApiResult<()> {
        let sess = self.session(s)?;
        let write = !Self::is_read_only_capability(cap);
        if matches!(sess.auth, SessionAuth::LocalWeb(_)) {
            if !(self.local_only() && LOCAL_WEB_CAPABILITIES.contains(&cap)) {
                return Err(ErrorCode::Forbidden
                    .err_with_reason("local_web_scope", "capability outside local web scope"));
            }
            if write && self.store.files_read_only() {
                return Err(Self::read_only_volume_err());
            }
            return Ok(());
        }
        let SessionAuth::Grant { grant, client_pk } = &sess.auth else {
            if write && self.host_is_viewer() {
                return Err(ErrorCode::Forbidden.err_with_reason(
                    "read_only",
                    "You have view access, so changes cannot be saved.",
                ));
            }
            if write && self.store.files_read_only() {
                return Err(Self::read_only_volume_err());
            }
            return Ok(());
        };
        let g = self.grant_for_client(grant, client_pk)?;
        if !self.serving_account_matches(&g.account) {
            return Err(ErrorCode::Forbidden.err_with_reason(
                "grant_account_mismatch",
                "this device may not serve this account's grant",
            ));
        }
        if let Err(why) = self.serves_apps() {
            return Err(ErrorCode::Unavailable.err_with_reason("untrusted", why));
        }
        if !g.allows(cap) {
            let mut p = ErrorCode::Forbidden.problem(format!("the grant lacks {cap}"));
            p.details = Some(Value::Map(vec![(
                "capability".into(),
                Value::Text(cap.to_string()),
            )]));
            return Err(p.into());
        }
        if write && self.store.files_read_only() {
            return Err(Self::read_only_volume_err());
        }
        Ok(())
    }

    /// The folder scope of a session's file namespace (`policy.md` §5):
    /// `None` when unrestricted (the hosting app, or a grant without folders).
    pub(crate) fn file_scope(&self, s: SessionId) -> Option<Vec<String>> {
        let SessionAuth::Grant { grant, .. } = &self.sessions.get(&s)?.auth else {
            return None;
        };
        match self
            .grant_now(grant)
            .ok()
            .filter(|g| self.serving_account_matches(&g.account))
        {
            Some(g) => g.file_folders,
            // No effective grant: nothing is visible.
            None => Some(Vec::new()),
        }
    }

    /// Whether a file at `path` is visible to the session. Outside the scope a file
    /// does not exist for it.
    pub(crate) fn file_visible(&self, s: SessionId, path: &str) -> bool {
        match self.file_scope(s) {
            None => true,
            Some(folders) => {
                crate::policy::within_folders(path, &folders, &mdbn_core::paths::path_key)
            }
        }
    }

    /// Whether a change-feed entry is visible to the session: records always (grants
    /// are collection-wide for records), files only within the scope.
    pub(crate) fn change_visible(&self, s: SessionId, c: &mdbn_wire::client::Change) -> bool {
        if self.file_scope(s).is_none() {
            return true;
        }
        let is_file = self.store.file(&c.id).ok().flatten().is_some()
            || self
                .store
                .tombstone(&c.id)
                .ok()
                .flatten()
                .is_some_and(|t| t.kind == mdbn_wire::snapshot::EntityKind::File)
            || self.layer.file_known(&crate::convert::uuid(&c.id));
        !is_file || self.file_visible(s, &c.path)
    }

    /// Receipt output needs a current authenticated session, but not read
    /// capability: write-only clients still receive their own outcomes.
    fn receipt_session_current(&self, id: SessionId) -> bool {
        let Ok(session) = self.session(id) else {
            return false;
        };
        match &session.auth {
            SessionAuth::Host => true,
            SessionAuth::LocalWeb(_) => true,
            SessionAuth::Grant { grant, client_pk } => {
                self.serves_apps().is_ok()
                    && self
                        .grant_for_client(grant, client_pk)
                        .is_ok_and(|g| self.serving_account_matches(&g.account))
            }
        }
    }

    /// Fan out only after a durable receipt-state commit. Ownership comes from
    /// the persisted pending/local receipt, never an expired submitter connection.
    /// A failed ownership read suppresses output; receipt polling can retry.
    pub(super) fn push_durable_receipt(&mut self, receipt: Receipt) {
        // Pending capture must retain the original session for explicitly
        // nonpersisted Hosted collision/ticket resolution. Terminal states retire it.
        if receipt.state != ReceiptState::Pending {
            self.submitted_by.remove(&receipt.mutation);
        }
        let targets: Vec<_> = self
            .sessions
            .keys()
            .copied()
            .filter(|id| {
                self.receipt_session_current(*id)
                    && self
                        .known_receipt_for(&receipt.mutation, self.sessions[id].grant())
                        .is_ok_and(|r| r.is_some())
            })
            .collect();
        self.pushes.extend(
            targets
                .into_iter()
                .map(|id| (id, Push::Receipt(receipt.clone()))),
        );
    }

    fn session_revoked_problem(&self, s: &Session) -> Option<mdbn_wire::client::Problem> {
        match &s.auth {
            SessionAuth::Grant { grant, client_pk } => {
                match self.grant_for_client(grant, client_pk) {
                    Err(error) => Some(*error.0),
                    Ok(current)
                        if self.local_only() && !self.serving_account_matches(&current.account) =>
                    {
                        Some(ErrorCode::Forbidden.problem_with_reason(
                            "grant_account_mismatch",
                            "grant account is not authorized here",
                        ))
                    }
                    Ok(_) => None,
                }
            }
            SessionAuth::Host | SessionAuth::LocalWeb(_) => None,
        }
    }

    /// Record currently open granted sessions whose grant is ineffective at this
    /// point, preserving the first invalidation problem for each session.
    pub(crate) fn collect_revoked_sessions(
        &self,
        revoked: &mut std::collections::BTreeMap<SessionId, mdbn_wire::client::Problem>,
    ) {
        for (id, s) in &self.sessions {
            if revoked.contains_key(id) {
                continue;
            }
            if let Some(problem) = self.session_revoked_problem(s) {
                revoked.insert(*id, problem);
            }
        }
    }

    /// Close the given sessions and discard any queued non-close pushes for them.
    pub(crate) fn close_sessions_with_problems(
        &mut self,
        gone: impl IntoIterator<Item = (SessionId, mdbn_wire::client::Problem)>,
    ) {
        for (id, problem) in gone {
            if !self.sessions.contains_key(&id) {
                continue;
            }
            self.pushes
                .retain(|(session, p)| *session != id || matches!(p, Push::Closed(_)));
            self.pushes.push((id, Push::Closed(problem)));
            self.client_files_close(id);
            self.editor_session_ended(id);
            self.bases_discovery.remove(id);
            self.query_cursors.close(id);
            self.submitted_by.retain(|_, s| *s != id);
            self.drop_session_live(id);
            self.presence_drop_session(id);
            self.room_drop_session(id);
        }
    }

    /// Close granted sessions whose grant is no longer effective (`policy.md` §7.4).
    pub(crate) fn close_revoked_sessions(&mut self) {
        let mut gone = std::collections::BTreeMap::new();
        self.collect_revoked_sessions(&mut gone);
        self.close_sessions_with_problems(gone);
    }

    pub(super) fn host_only(&self, s: SessionId) -> ApiResult<()> {
        match self.session(s)?.auth {
            SessionAuth::Host => Ok(()),
            SessionAuth::Grant { .. } | SessionAuth::LocalWeb(_) => {
                Err(ErrorCode::Forbidden.err("only the hosting app may do this"))
            }
        }
    }

    /// Files queued or actively downloading into this replica's folder.
    pub fn pending_downloads(&self) -> u64 {
        self.attachment_fetches.pending() + self.unindexed_blob_fetches.pending()
    }

    /// File transfers not yet represented by unconfirmed mutation rows.
    pub fn pending_file_transfers(&self) -> u64 {
        self.pending_downloads() + self.pending_attachment_ingests()
    }

    /// "Confirmed through N, plus pending".
    pub fn sync_status(&self) -> SyncStatus {
        // Resurrected acknowledged writes are re-syncing, not pending (§6).
        let pending = self
            .store
            .pending_count()
            .unwrap_or(0)
            .saturating_sub(self.resurrected.len() as u64);
        let oldest = self
            .store
            .pending(None, 1)
            .ok()
            .and_then(|r| r.first().map(|r| r.mutation.clock.instant));
        SyncStatus {
            grant: None,
            resyncing: self.resyncing(),
            confirmed_head: self.confirmed_handover_head(),
            mode: self.cfg.mode,
            confirmed_through: if self.local_only() { 0 } else { self.head.seq },
            head_known: if self.local_only() {
                0
            } else {
                self.head_known.max(self.head.seq)
            },
            pending,
            oldest_pending: oldest,
            holds: self.store.holds().map(|h| h.len() as u64).unwrap_or(0),
            unresolved: self.store.conflict_count().unwrap_or(0),
            connection: self.connection,
            installing: self.install.as_ref().map(|_| mdbn_wire::client::Progress {
                done: self.install_progress.0,
                total: self.install_progress.1,
            }),
            incidents: self.incidents.values().cloned().collect(),
        }
    }

    fn resolve_target(&self, v: &dyn StateView, t: &Target) -> Option<Uuid> {
        match t {
            Target::Id(id) => Some(*id),
            Target::Path(p) => {
                let k = mdbn_core::paths::path_key(p);
                match v.at_path_key(&k) {
                    Some(mdbn_core::state::PathHolder::Record(id)) => Some(convert::wuuid(&id)),
                    Some(mdbn_core::state::PathHolder::File(id)) => Some(convert::wuuid(&id)),
                    None => v.alias(&k).map(|id| convert::wuuid(&id)),
                }
            }
        }
    }

    pub(super) fn query_env(
        &self,
        session: SessionId,
        now: i64,
        zone: Option<&str>,
        catalog: &mdbn_core::types::Catalog,
    ) -> ApiResult<QueryEnv> {
        let session_zone = self.session(session)?.tz.as_deref();
        QueryEnv::capture(now, zone, catalog, session_zone, || {
            self.host.zones.default_zone()
        })
        .map_err(|e| ErrorCode::InvalidRequest.err_with_reason(&e.code, e.message))
    }

    pub(super) fn run_query(
        &self,
        session: SessionId,
        query: &Value,
        include: &Include,
        now: i64,
    ) -> ApiResult<QueryResult> {
        self.run_query_mode(session, query, include, now, true)
    }

    pub(super) fn run_query_mode(
        &self,
        session: SessionId,
        query: &Value,
        include: &Include,
        now: i64,
        try_index: bool,
    ) -> ApiResult<QueryResult> {
        let cq = convert::value(query).map_err(|e| ErrorCode::InvalidRequest.err(e.to_string()))?;
        let q = Query::from_value(&cq).map_err(|e| {
            ErrorCode::InvalidRequest.err_with_reason("invalid_query", format!("{e:?}"))
        })?;
        let view = StoreView::new(&self.store, self.catalog.clone());
        let lv = LayerView {
            base: &view,
            layer: &self.layer,
        };
        let catalog = lv.catalog();
        let env = self.query_env(session, now, q.timezone.as_deref(), &catalog)?;
        let plan = mdbn_core::query::compile(&q, &catalog).map_err(|e| {
            ErrorCode::InvalidRequest.err_with_reason("invalid_query", format!("{e:?}"))
        })?;
        if plan.requires_whole_metadata() {
            return Err(ErrorCode::InvalidRequest.err_with_reason(
                "query_profile_unavailable",
                "grouping and summaries require a bounded whole-query executor",
            ));
        }
        // Link predicates need the same bounded original-state host as link
        // projections; the ordinary residual evaluator has no cross-record host.
        if !q.select.is_empty()
            || !q.projections.is_empty()
            || plan.requirements.links
            || plan.requirements.context
        {
            return self.run_projected_query(&plan, &view, &lv, &env, include);
        }
        // Declined queries take the per-record path below, which is complete.
        if try_index && let Ok(result) = self.indexed_query(&plan, &lv, &env, include)? {
            if let Some(e) = view.error() {
                return Err(store_err(e));
            }
            return Ok(result);
        }
        let (records, has_more) = self.per_record_window(&plan, &lv, &catalog, &env, include)?;
        if let Some(e) = view.error() {
            return Err(store_err(e));
        }
        Ok(QueryResult {
            records,
            cursor: None,
            complete: self.install.is_none(),
            as_of: self.view_version,
            columns: None,
            total_count: None,
            diagnostics: None,
            view: None,
            groups: None,
            has_more: Some(has_more),
        })
    }

    fn file_view(&self, f: &crate::store::FileRow) -> FileView {
        FileView {
            id: f.id,
            path: f.path.clone(),
            size: f.content.size(),
            digest: f.content.plain_hash(),
            media: f.media,
            state: match f.local {
                FileLocal::Materialized => FileState::Materialized,
                FileLocal::Remote => FileState::Remote,
                FileLocal::Fetching => FileState::Fetching,
            },
            confirmed_seq: f.modified_seq,
            hold: None,
            mtime: f.mtime,
            media_type: mdbn_core::paths::media_type(&f.path).map(str::to_string),
            content_profile: match (f.kind, &f.content) {
                (
                    mdbn_wire::unindexed_markdown::FileKindV1::Ordinary,
                    mdbn_wire::attachment::FileContent::Blob(_),
                ) => Some(FileContentProfile::OrdinaryBlob),
                (
                    mdbn_wire::unindexed_markdown::FileKindV1::Ordinary,
                    mdbn_wire::attachment::FileContent::AttachmentV1(_),
                ) => Some(FileContentProfile::OrdinaryAttachmentV1),
                (
                    mdbn_wire::unindexed_markdown::FileKindV1::UnindexedOversizedMarkdown,
                    mdbn_wire::attachment::FileContent::Blob(_),
                ) => Some(FileContentProfile::UnindexedMarkdownBlob),
                (
                    mdbn_wire::unindexed_markdown::FileKindV1::UnindexedOversizedMarkdown,
                    mdbn_wire::attachment::FileContent::AttachmentV1(_),
                ) => Some(FileContentProfile::UnindexedMarkdownAttachmentV1),
                _ => None, // future content families are unknown, never guessed
            },
        }
    }
}

/// Indexed `file.mtime` ordering (and `file.mtime` exposure in queries).
/// Granted only when this replica's store supports indexed query paging
/// (`Store::query_index_supported`).
const CONTRACT_QUERY_ORDER_MTIME_FEATURE: &str = "contract-query-order-mtime-v1";

/// `submit` key 10 (`source = external`) for mirroring observed on-disk files
/// without running `api` lifecycle. Granted only to non-hosted `Host` sessions.
const SUBMIT_EXTERNAL_SOURCE_FEATURE: &str = "submit-external-source-v1";

const LOCAL_WEB_FEATURES: &[&str] = &[
    "bases-discovery-unreadable-v1",
    "bases-row-properties-v1",
    "contract-query-order-v1",
];

/// `hello` features this build grants when asked (`replica-client-api.md` §2).
/// `attachment-v1` is bare codec support only (`intent.md` §3.11); the
/// qualified directions are decided per replica by `attachment_direction`.
const GRANTABLE_FEATURES: &[&str] = &[
    super::attachment_runtime::ATTACHMENT_V1_FEATURE,
    super::client_files::FILE_STREAM_FAILURE_FEATURE,
    "validate-page-v1",
    // Bases discovery request version 2 names unreadable records.
    "bases-discovery-unreadable-v1",
    // Bases execution key 7 requests projected row properties + types (key 10).
    "bases-row-properties-v1",
    // Contract query key 6 (`order_by`) and page sizes up to 1000.
    "contract-query-order-v1",
];

impl<S: Store> Replica<S> {
    /// The qualified attachment-v1 directions (`intent.md` §3.9, §3.11):
    /// - `.read`: this replica applies attachment entries and fetches and
    ///   authenticates their content from its log (a synced device replica;
    ///   the hosted read path is separate work);
    /// - `.materialize`: its store also places attachment files on disk.
    ///
    /// `.write` (app uploads) is not granted yet.
    fn attachment_direction(&self, feature: &str) -> bool {
        let reads = !self.is_hosted() && !self.local_only();
        match feature {
            "attachment-v1.read" => reads,
            "attachment-v1.materialize" => reads && self.store.materializes_attachments(),
            _ => false,
        }
    }
}

impl<S: Store> ClientApi for Replica<S> {
    fn authorize_frame(&self, session: SessionId, method: &str) -> ApiResult<()> {
        if !self
            .sessions
            .get(&session)
            .is_some_and(|sess| matches!(sess.auth, SessionAuth::LocalWeb(_)))
        {
            return Ok(());
        }
        self.session(session)?;
        if matches!(
            method,
            "cancel"
                | "cancel_stream"
                | "submit"
                | "await"
                | "receipt"
                | "validate"
                | "describe"
                | "get"
                | "query"
                | "subscribe"
                | "unsubscribe"
                | "changes"
                | "backlinks"
                | "resolve_links"
                | "get_resource"
                | "list_resources"
                | "get_contract_v1"
                | "query_contract_v1"
                | "map_contract_write_v1"
                | "app_bases_execute_v1"
                | "app_bases_list_views_v1"
                | "app_bases_read_view_source_v1"
                | "get_status"
                | "subscribe_status"
                | "list_pending"
                | "list_files"
                | "get_file"
                | "open_upload"
                | "upload_chunk"
                | "commit_upload"
                | "abort_upload"
                | "read_file"
                | "ack_chunks"
        ) {
            Ok(())
        } else {
            Err(ErrorCode::Forbidden
                .err_with_reason("local_web_scope", "method outside local web scope"))
        }
    }

    fn app_collection_setup(&mut self, session: SessionId, request: &[u8]) -> ApiResult<Vec<u8>> {
        self.declared_setup_rpc(session, request)
    }
    fn app_bases_execute(&mut self, session: SessionId, request: &[u8]) -> ApiResult<Vec<u8>> {
        self.encode_app_bases_execute(session, request)
    }
    fn app_bases_list_views(&mut self, session: SessionId, request: &[u8]) -> ApiResult<Vec<u8>> {
        self.encode_app_bases_list_views(session, request)
    }
    fn app_bases_read_view_source(
        &mut self,
        session: SessionId,
        request: &[u8],
    ) -> ApiResult<Vec<u8>> {
        self.encode_app_bases_read_view_source(session, request)
    }

    fn hello(
        &mut self,
        auth: SessionAuth,
        params: HelloParams,
    ) -> ApiResult<(SessionId, HelloResult)> {
        self.check_apply_health()?;
        let version = params
            .versions
            .iter()
            .filter(|v| {
                v.major == API_VERSION.major
                    && v.minor <= API_VERSION.minor
                    && v.minor >= API_VERSION.minor.saturating_sub(4)
            })
            .max_by_key(|v| v.minor)
            .cloned()
            .ok_or_else(|| ErrorCode::UpgradeRequired.err("no common API version"))?;
        let grant_info = self.session_grant(&auth)?;
        let local_web = matches!(auth, SessionAuth::LocalWeb(_));
        let mut status = self.sync_status();
        self.scope_web_status(&auth, &mut status)?;
        if let Some(tz) = &params.timezone
            && self.host.zones.local_date(0, tz).is_none()
        {
            return Err(ErrorCode::InvalidRequest
                .err_with_reason("invalid_timezone", format!("unknown time zone {tz}")));
        }
        let serves_fence = matches!(auth, SessionAuth::Host)
            && !self.local_only()
            && !self.is_hosted()
            && self.store.has_files()
            && self.store.publishes_immediately();
        let fence = serves_fence
            && params
                .features
                .as_ref()
                .is_some_and(|wanted| wanted.iter().any(|f| f == "fence"));
        let id = SessionId(self.next_session);
        self.next_session += 1;
        self.sessions.insert(
            id,
            Session {
                auth,
                tz: params.timezone.clone(),
                editors: fence.then(Default::default),
                former_room_paths: Default::default(),
                status_sub: false,
                holds_sub: false,
                conflicts_sub: false,
                pending_cursors: Default::default(),
                pending_time_floor: i64::MIN,
                file_stream_failure: !local_web
                    && params.features.as_ref().is_some_and(|features| {
                        features
                            .iter()
                            .any(|f| f == super::client_files::FILE_STREAM_FAILURE_FEATURE)
                    }),
                app: params.client_name.clone(),
            },
        );
        let setup_supported = self
            .sessions
            .get(&id)
            .and_then(|s| match s.auth {
                SessionAuth::Grant { grant, .. } => Some(grant),
                _ => None,
            })
            .is_some_and(|grant| self.supports_declared_setup(grant));
        let external_source_supported = self
            .sessions
            .get(&id)
            .is_some_and(|s| matches!(s.auth, SessionAuth::Host))
            && !self.is_hosted();
        let mtime_order_supported = self.store.query_index_supported();
        let wanted = params.features.clone().unwrap_or_default();
        let head_witness = status
            .confirmed_head
            .as_ref()
            .and_then(|head| self.signed_handover_head(head))
            .map(mdbn_wire::common::Bytes);
        Ok((
            id,
            HelloResult {
                version,
                runtime_version: self.cfg.runtime_version.clone(),
                sem: Version {
                    major: mdbn_core::semantics::SEM.major,
                    minor: mdbn_core::semantics::SEM.minor,
                },
                collection: self.cfg.collection,
                grant: grant_info,
                status,
                features: wanted
                    .into_iter()
                    .filter(|f| {
                        if local_web {
                            LOCAL_WEB_FEATURES.contains(&f.as_str())
                                || (mtime_order_supported
                                    && f == CONTRACT_QUERY_ORDER_MTIME_FEATURE)
                        } else {
                            (serves_fence && (f == "fence" || f == super::room::FILE_FEATURE))
                                || GRANTABLE_FEATURES.contains(&f.as_str())
                                || (f == super::presence::FEATURE && !self.is_hosted())
                                || (f == super::room::FEATURE && !self.is_hosted())
                                || (mtime_order_supported
                                    && f == CONTRACT_QUERY_ORDER_MTIME_FEATURE)
                                || (external_source_supported
                                    && f == SUBMIT_EXTERNAL_SOURCE_FEATURE)
                                || (setup_supported
                                    && f == super::collection_setup::SETUP_RPC_FEATURE)
                                || self.attachment_direction(f.as_str())
                        }
                    })
                    .collect(),
                head_witness,
            },
        ))
    }

    fn close(&mut self, session: SessionId) {
        self.local_web_close(session);
        self.hosted_drop_session(session);
        self.client_files_close(session);
        self.editor_session_ended(session);
        self.declared_setup_rpc_prune();
        self.bases_discovery.remove(session);
        self.query_cursors.close(session);
        self.submitted_by.retain(|_, s| *s != session);
        self.drop_session_live(session);
        self.presence_drop_session(session);
        self.room_drop_session(session);
        self.cancel_stale_approvals();
    }

    fn describe(&mut self, session: SessionId) -> ApiResult<Describe> {
        self.describe_view(session, false)
    }

    fn describe_definitions(&mut self, session: SessionId) -> ApiResult<Describe> {
        let d = self.describe_view(session, true)?;
        describe::within_budget(&d)?;
        Ok(d)
    }

    fn new_type_file(&mut self, session: SessionId, source: String) -> ApiResult<NewTypeFile> {
        self.require(session, crate::policy::capability::READ)?;
        let base = StoreView::new(&self.store, self.catalog.clone());
        let local = LayerView {
            base: &base,
            layer: &self.layer,
        };
        let created = mdbn_core::plan::new_type_file(&local, &source);
        if let Some(error) = base.error() {
            return Err(store_err(error));
        }
        let created = created
            .map_err(|r| crate::api::ApiError::from(super::submit::rejection_problem(&r)))?;
        Ok(NewTypeFile {
            name: created.name,
            path: created.path,
        })
    }

    fn get_resource(
        &mut self,
        session: SessionId,
        path: String,
    ) -> ApiResult<crate::api::ResourceView> {
        self.read_resource(session, path)
    }

    fn list_resources(
        &mut self,
        session: SessionId,
        params: crate::api::ListResources,
    ) -> ApiResult<crate::api::ResourceList> {
        self.read_resource_page(session, params)
    }

    fn get(
        &mut self,
        session: SessionId,
        target: Target,
        include: Include,
    ) -> ApiResult<RecordView> {
        self.require(session, crate::policy::capability::READ)?;
        let view = StoreView::new(&self.store, self.catalog.clone());
        let lv = LayerView {
            base: &view,
            layer: &self.layer,
        };
        let id = self
            .resolve_target(&lv, &target)
            .ok_or_else(|| ErrorCode::NotFound.err("no such record"))?;
        let r = self.view_of(&lv, &id, &include, true);
        if let Some(e) = view.error() {
            return Err(store_err(e));
        }
        r.ok_or_else(|| ErrorCode::NotFound.err("no such record"))
    }

    fn query(
        &mut self,
        session: SessionId,
        query: Value,
        include: Include,
    ) -> ApiResult<QueryResult> {
        self.require(session, crate::policy::capability::READ)?;
        self.query_keyset(session, &query, &include)
    }

    fn backlinks(
        &mut self,
        session: SessionId,
        request: crate::api::Backlinks,
    ) -> ApiResult<mdbn_wire::client::BacklinksResult> {
        self.backlinks_page(session, request)
    }

    fn resolve_links(
        &mut self,
        session: SessionId,
        request: crate::api::ResolveLinks,
    ) -> ApiResult<mdbn_wire::client::ResolveLinksResult> {
        self.resolve_links_now(session, request)
    }

    fn record_history(
        &mut self,
        session: SessionId,
        params: mdbn_wire::client::RecordHistoryParams,
    ) -> ApiResult<mdbn_wire::client::RecordHistory> {
        self.history_page(session, params)
    }

    fn record_version(
        &mut self,
        session: SessionId,
        params: mdbn_wire::client::RecordVersionParams,
    ) -> ApiResult<mdbn_wire::client::RecordVersion> {
        self.history_version(session, params)
    }

    fn query_contract(
        &mut self,
        session: SessionId,
        query: crate::api::ContractQuery,
    ) -> ApiResult<crate::api::ContractQueryResult> {
        self.inspect_contract_page(session, query)
    }

    fn get_contract(
        &mut self,
        session: SessionId,
        target: Target,
        selection: crate::api::ContractSelection,
    ) -> ApiResult<crate::api::ContractRecordView> {
        self.contract_record_view(session, target, selection)
    }

    fn map_contract_write(
        &mut self,
        session: SessionId,
        request: crate::api::ContractWriteRequest,
    ) -> ApiResult<crate::api::ContractWritePlan> {
        self.contract_write_plan(session, request)
    }

    fn plan_type_pack(
        &mut self,
        session: SessionId,
        request: crate::api::TypePackRequest,
    ) -> ApiResult<crate::api::TypePackPlan> {
        self.type_pack_plan(session, request)
    }

    fn subscribe(&mut self, session: SessionId, query: Value, include: Include) -> ApiResult<u64> {
        self.require(session, crate::policy::capability::READ)?;
        if super::query_cursor::supplied(&query)?.is_some() {
            return Err(ErrorCode::InvalidRequest.err_with_reason(
                "invalid_query_cursor",
                "subscriptions cannot use page cursors",
            ));
        }
        self.subscribe_query(session, query, include)
    }

    fn unsubscribe(&mut self, session: SessionId, sub: u64) -> ApiResult<()> {
        self.require(session, crate::policy::capability::READ)?;
        self.unsubscribe_query(session, sub)
    }

    fn changes(
        &mut self,
        session: SessionId,
        cursor: Option<String>,
        limit: Option<u32>,
        watch: bool,
    ) -> ApiResult<ChangesResult> {
        self.require(session, crate::policy::capability::READ)?;
        self.feed_changes(session, cursor, limit, watch)
    }

    fn validate(
        &mut self,
        session: SessionId,
        scope: crate::api::Validate,
    ) -> ApiResult<Vec<crate::api::RecordValidation>> {
        self.validate_current(session, scope)
    }

    fn submit(&mut self, session: SessionId, params: SubmitParams) -> ApiResult<Vec<Receipt>> {
        if self.is_hosted() {
            // A `pending` answer is not an acknowledgement in hosted mode.
            return Err(ErrorCode::Internal.err_with_reason(
                "hosted_submit_logged",
                "a hosted replica acknowledges writes only through submit_logged",
            ));
        }
        let mut rs = self.submit_ops(session, params)?;
        for r in &mut rs {
            self.stamp_published(r);
        }
        Ok(rs)
    }

    fn receipt(&mut self, session: SessionId, mutation: Uuid) -> ApiResult<Receipt> {
        let grant = self.session(session)?.grant();
        self.hosted_owner_check(&mutation, grant)?;
        // a granted session sees only receipts of its own grant.
        let mut r = self
            .known_receipt_for(&mutation, grant)
            .map_err(store_err)?
            .ok_or_else(|| ErrorCode::NotFound.err("no such mutation"))?;
        self.stamp_published(&mut r);
        Ok(r)
    }

    fn list_pending(
        &mut self,
        session: SessionId,
        cursor: Option<Uuid>,
    ) -> ApiResult<crate::api::PendingPage> {
        self.pending_page(session, cursor)
    }

    fn status(&mut self, session: SessionId) -> ApiResult<SyncStatus> {
        self.require(session, crate::policy::capability::READ)?;
        self.session_status(session)
    }

    fn applied_prefix(
        &mut self,
        session: SessionId,
        seq: u64,
    ) -> ApiResult<mdbn_wire::client::AppliedPrefix> {
        self.handover_applied_prefix(session, seq)
    }

    fn subscribe_status(&mut self, session: SessionId) -> ApiResult<()> {
        self.require(session, crate::policy::capability::READ)?;
        if let Some(s) = self.sessions.get_mut(&session) {
            s.status_sub = true;
        }
        let st = self.session_status(session)?;
        self.pushes.push((session, Push::Status(st)));
        Ok(())
    }

    fn list_holds(&mut self, session: SessionId) -> ApiResult<Vec<Hold>> {
        self.require(session, crate::policy::capability::READ)?;
        self.holds_view().map_err(store_err)
    }

    fn subscribe_holds(&mut self, session: SessionId) -> ApiResult<()> {
        self.require(session, crate::policy::capability::READ)?;
        if let Some(s) = self.sessions.get_mut(&session) {
            s.holds_sub = true;
        }
        Ok(())
    }

    fn resolve_hold_if(
        &mut self,
        session: SessionId,
        id: Uuid,
        how: HoldResolution,
        expected: Option<Hash>,
    ) -> ApiResult<Receipt> {
        let cap = match how {
            HoldResolution::TakeTheirs
                if self
                    .store
                    .hold(&id)
                    .map_err(store_err)?
                    .is_some_and(|hold| hold.reason == mdbn_wire::client::HoldReason::ReadOnly) =>
            {
                crate::policy::capability::READ
            }
            HoldResolution::Delete => crate::policy::capability::DELETE,
            _ => crate::policy::capability::EDIT,
        };
        self.require(session, cap)?;
        if self.store.files_read_only() {
            return Err(Self::read_only_volume_err());
        }
        self.resolve_hold_with(session, id, how, expected)
    }

    fn list_conflicts(
        &mut self,
        session: SessionId,
        record: Option<Uuid>,
    ) -> ApiResult<Vec<ConflictEntry>> {
        self.require(session, crate::policy::capability::READ)?;
        Ok(self
            .store
            .conflicts(record.as_ref())
            .map_err(store_err)?
            .into_iter()
            .map(|c| ConflictEntry {
                mutation: c.mutation,
                seq: c.seq,
                conflict: c.conflict,
            })
            .collect())
    }

    fn subscribe_conflicts(&mut self, session: SessionId) -> ApiResult<()> {
        self.require(session, crate::policy::capability::READ)?;
        if let Some(s) = self.sessions.get_mut(&session) {
            s.conflicts_sub = true;
        }
        Ok(())
    }

    fn pending_devices(&mut self, session: SessionId) -> ApiResult<Vec<PendingDevice>> {
        self.pending_private_devices(session)
    }

    fn approve_device(&mut self, session: SessionId, _device: Uuid, _sas: String) -> ApiResult<()> {
        self.host_only(session)?;
        not_yet("approve_device")
    }

    fn reject_device(&mut self, session: SessionId, device: Uuid) -> ApiResult<()> {
        self.reject_device_approval(session, device)
    }

    fn pending_grants(&mut self, session: SessionId) -> ApiResult<Vec<crate::api::PendingGrant>> {
        self.host_only(session)?;
        Ok(self.pending_grant_infos())
    }

    fn approve_grant(
        &mut self,
        session: SessionId,
        grant: Uuid,
        capabilities: Vec<String>,
        folders: Option<Vec<String>>,
    ) -> ApiResult<()> {
        self.host_only(session)?;
        self.queue_grant_approval(grant, capabilities, folders)
    }

    fn list_files(&mut self, session: SessionId, params: ListFiles) -> ApiResult<FileList> {
        self.require(session, crate::policy::capability::READ)?;
        if params.limit == Some(0) {
            return Err(ErrorCode::InvalidRequest.err("file page limit must be positive"));
        }
        let folder = params
            .folder
            .as_ref()
            .map(|f| format!("{}/", mdbn_core::paths::path_key(f.trim_end_matches('/'))));
        let position = self.begin_files_page(session, folder.as_deref(), &params)?;
        let limit = params.limit.map(|n| n as usize);
        // The store scans in ID order. Retain only the earliest matching paths
        // after the cursor, even if the collection is much larger than a page.
        let mut files = std::collections::BTreeMap::new();
        let mut after = None;
        loop {
            let page = self
                .store
                .files(Page { after, limit: 1024 })
                .map_err(store_err)?;
            let Some(last) = page.last() else { break };
            after = Some(last.id);
            for f in page {
                if position.after.as_ref().is_some_and(|path| f.path <= *path)
                    || folder
                        .as_ref()
                        .is_some_and(|prefix| !f.path_key.starts_with(prefix))
                    || params
                        .media
                        .as_ref()
                        .is_some_and(|media| !media.contains(&f.media))
                    || !self.file_visible(session, &f.path)
                {
                    continue;
                }
                if Some(files.len()) == limit {
                    if files
                        .last_key_value()
                        .is_some_and(|(last, _)| f.path >= *last)
                    {
                        continue;
                    }
                    files.pop_last();
                }
                files.insert(f.path.clone(), f);
            }
        }
        let next = if Some(files.len()) == limit {
            files.last_key_value().map(|(path, _)| path.clone())
        } else {
            None
        };
        let cursor = self.finish_local_path_page(
            session,
            super::query_cursor::PathList::Files,
            position,
            next,
        )?;
        Ok(FileList {
            files: files.into_values().map(|f| self.file_view(&f)).collect(),
            complete: cursor.is_none(),
            cursor,
        })
    }

    fn get_file(&mut self, session: SessionId, target: Target) -> ApiResult<FileView> {
        self.require(session, crate::policy::capability::READ)?;
        let id = match target {
            Target::Id(id) => id,
            Target::Path(p) => self
                .store
                .file_at(&mdbn_core::paths::path_key(&p))
                .map_err(store_err)?
                .ok_or_else(|| ErrorCode::NotFound.err("no such file"))?,
        };
        let f = self
            .store
            .file(&id)
            .map_err(store_err)?
            .filter(|f| self.file_visible(session, &f.path))
            .ok_or_else(|| ErrorCode::NotFound.err("no such file"))?;
        Ok(self.file_view(&f))
    }

    fn open_upload(
        &mut self,
        session: SessionId,
        params: OpenUploadParams,
    ) -> ApiResult<OpenUploadResult> {
        if self.session(session)?.auth.local_web_owner().is_some() {
            return self.local_web_open_upload(session, params);
        }
        self.client_open_upload(session, params)
    }

    fn upload_chunk(&mut self, session: SessionId, params: UploadChunkParams) -> ApiResult<u64> {
        if self.session(session)?.auth.local_web_owner().is_some() {
            return self.local_web_upload_chunk(session, params);
        }
        self.client_upload_chunk(session, params)
    }

    fn commit_upload(&mut self, session: SessionId, transfer: Uuid) -> ApiResult<Receipt> {
        if self.session(session)?.auth.local_web_owner().is_some() {
            return self.local_web_commit_upload(session, transfer);
        }
        self.client_commit_upload(session, transfer)
    }

    fn abort_upload(&mut self, session: SessionId, transfer: Uuid) -> ApiResult<()> {
        if self.session(session)?.auth.local_web_owner().is_some() {
            return self.local_web_abort_upload(session, transfer);
        }
        self.client_abort_upload(session, transfer)
    }

    fn read_file(
        &mut self,
        session: SessionId,
        target: Target,
        range: Option<(u64, u64)>,
        revision: Option<Hash>,
    ) -> ApiResult<(StreamId, FileView)> {
        if self.session(session)?.auth.local_web_owner().is_some() {
            return self.local_web_read_file(session, target, range, revision);
        }
        self.client_read_file(session, target, range, revision)
    }

    fn ack_chunks(&mut self, session: SessionId, stream: StreamId, offset: u64) -> ApiResult<()> {
        if self.session(session)?.auth.local_web_owner().is_some() {
            return Ok(());
        }
        self.client_ack_chunks(session, stream, offset)
    }

    fn cancel_stream(&mut self, session: SessionId, stream: StreamId) -> ApiResult<()> {
        if self.session(session)?.auth.local_web_owner().is_some() {
            return Ok(());
        }
        self.client_cancel_stream(session, stream)
    }

    fn fetch_file(&mut self, session: SessionId, file: Uuid) -> ApiResult<()> {
        // Check live READ authority and folder visibility before touching the
        // device's materialization queue or reporting its storage capabilities.
        self.get_file(session, Target::Id(file))?;
        self.request_attachment_materialization(file)
    }

    fn evict_file(&mut self, session: SessionId, file: Uuid) -> ApiResult<()> {
        self.host_only(session)?;
        self.get_file(session, Target::Id(file))?;
        self.evict_materialized_file(file)
    }

    fn get_materialization(&mut self, session: SessionId) -> ApiResult<Materialization> {
        self.require(session, crate::policy::capability::READ)?;
        Ok(Materialization {
            mode: MaterializeMode::All,
            pinned: None,
            media: None,
            max_size: None,
        })
    }

    fn set_materialization(
        &mut self,
        session: SessionId,
        _policy: Materialization,
    ) -> ApiResult<()> {
        self.host_only(session)?;
        not_yet("set_materialization")
    }

    fn presence_join(&mut self, session: SessionId, record: Uuid, state: Value) -> ApiResult<()> {
        self.presence_served()?;
        self.presence_join_now(session, record, state)
    }

    fn presence_update(&mut self, session: SessionId, record: Uuid, state: Value) -> ApiResult<()> {
        self.presence_served()?;
        self.presence_update_now(session, record, state)
    }

    fn presence_leave(&mut self, session: SessionId, record: Uuid) -> ApiResult<()> {
        self.presence_served()?;
        self.presence_leave_now(session, record)
    }

    fn subscribe_presence(&mut self, session: SessionId, record: Uuid) -> ApiResult<()> {
        self.presence_served()?;
        self.presence_subscribe_now(session, record)
    }

    fn unsubscribe_presence(&mut self, session: SessionId, record: Uuid) -> ApiResult<()> {
        self.presence_served()?;
        self.presence_unsubscribe_now(session, record)
    }

    fn room_join(
        &mut self,
        session: SessionId,
        record: Uuid,
    ) -> ApiResult<mdbn_wire::client::RoomJoinResult> {
        self.room_served()?;
        self.room_join_now(session, record)
    }

    fn room_send(&mut self, session: SessionId, record: Uuid, frame: Vec<u8>) -> ApiResult<()> {
        self.room_served()?;
        self.room_send_now(session, record, frame)
    }

    fn room_leave(&mut self, session: SessionId, record: Uuid) -> ApiResult<()> {
        self.room_served()?;
        self.room_leave_now(session, record)
    }

    fn fence_report(&mut self, session: SessionId, editors: Vec<FenceEditor>) -> ApiResult<()> {
        self.host_only(session)?;
        if self.session(session)?.editors.is_none() {
            return Err(ErrorCode::Unavailable.err("editor fence was not negotiated"));
        }
        let catalog = self.layer.catalog().unwrap_or_else(|| self.catalog.clone());
        let mut paths = std::collections::BTreeMap::new();
        let mut reported = Vec::new();
        let mut bindings = std::collections::BTreeMap::new();
        let mut prepared = std::collections::BTreeMap::new();
        let mut tx = crate::store::Tx::default();
        let settings = self.store.settings().map_err(store_err)?;
        let previous = &self.sessions[&session].former_room_paths;
        let mut former = std::collections::BTreeMap::new();
        let names: std::collections::BTreeSet<_> =
            editors.iter().map(|e| e.path.as_str()).collect();
        for report in &editors {
            mdbn_core::paths::check_path(&report.path)
                .map_err(|_| ErrorCode::InvalidRequest.err("invalid editor path"))?;
            let mut editor = report.clone();
            let reported_key = mdbn_core::paths::path_key(&report.path);
            if let Some(id) = previous.get(&report.path)
                && let Some(row) = self.room_row_for_record(*id)
                && row.path != report.path
                && self.owner(&row.path) == Some(session)
                && !names.contains(row.path.as_str())
                && (mdbn_core::paths::path_key(&row.path) == reported_key
                    || (self
                        .read_holder_at(&report.path)
                        .map_err(store_err)?
                        .is_none()
                        && self
                            .store
                            .record_at(&reported_key)
                            .map_err(store_err)?
                            .is_none()))
            {
                former.extend(
                    previous
                        .iter()
                        .filter(|(_, record)| *record == id)
                        .map(|(path, id)| (path.clone(), *id)),
                );
                editor.path.clone_from(&row.path);
            }
            let key = mdbn_core::paths::path_key(&editor.path);
            if !catalog.is_record_path(&editor.path)
                || !self
                    .store
                    .mirrors_path(&editor.path, &settings)
                    .map_err(store_err)?
                || self.store.file_at(&key).map_err(store_err)?.is_some()
            {
                continue;
            }
            if self.sessions.iter().any(|(id, s)| {
                *id != session && s.editors.as_ref().is_some_and(|p| p.contains_key(&key))
            }) {
                return Err(ErrorCode::Conflict.err_with_reason(
                    "editor_path_claimed",
                    "another editor session holds this path",
                ));
            }
            // Resolve the publication key before accepting any part of the report.
            let record = self.read_holder_at(&editor.path).map_err(store_err)?;
            let member = record.filter(|id| self.room_member(*id, session));
            if let Some(id) = member
                && self
                    .read_view_doc(&super::disk::DiskKey::Record(id))
                    .map_err(store_err)?
                    .is_some_and(|(resolved, _)| resolved != editor.path)
            {
                return Err(
                    ErrorCode::InvalidRequest.err("editor path spelling differs from the record")
                );
            }
            let claim = super::editor_fence::EditorClaim {
                path: editor.path.clone(),
                clean_buffer: (!editor.dirty).then_some(editor.buffer),
            };
            let fresh = if let Some(id) = member
                && self
                    .room_claim_conflict(&editor.path, id)
                    .map_err(store_err)?
                    .is_none()
            {
                let row = self
                    .prepare_room_binding(&editor.path, id)
                    .map_err(store_err)?;
                if row.is_some() {
                    bindings.insert(key.clone(), id);
                }
                row
            } else {
                None
            };
            if let Some(row) = fresh {
                prepared.insert(key.clone(), row);
            }
            reported.push((editor.path.clone(), record));
            paths.insert(key, claim);
        }
        let old = self.sessions[&session]
            .editors
            .as_ref()
            .expect("negotiated editor session");
        let ended: Vec<_> = old
            .keys()
            .filter(|key| !paths.contains_key(*key))
            .cloned()
            .collect();
        // A report can name the destination before its watcher move. Leave
        // the missing source to the existing reclaim deadline until pairing.
        if reported.iter().any(|(_, id)| id.is_none()) {
            for key in &ended {
                if let Some(row) = self.room_file_row(key)
                    && let Some(room) = &row.room_file
                    && self.room_member(room.record, session)
                    && matches!(
                        self.store.editor_file_base(&row.path).map_err(store_err)?,
                        crate::store::FileBase::Absent
                    )
                {
                    former.insert(row.path.clone(), room.record);
                }
            }
            for (key, id) in previous {
                if self.reclaiming_room_file(key) && self.room_member(*id, session) {
                    former.insert(key.clone(), *id);
                }
            }
        }
        for (key, claim) in &paths {
            if let Some(mut row) = prepared
                .remove(key)
                .map(std::borrow::Cow::Owned)
                .or_else(|| self.editor_row(&claim.path).map(std::borrow::Cow::Borrowed))
            {
                self.confirm_clean_file(&mut row, claim, None)
                    .map_err(store_err)?;
                if let std::borrow::Cow::Owned(row) = row {
                    tx.editor_writes_put.push(row);
                }
            }
        }
        if !tx.editor_writes_put.is_empty() {
            self.commit_editor(tx).map_err(store_err)?;
        }
        let state = self.sessions.get_mut(&session).expect("validated session");
        state.editors = Some(paths);
        state.former_room_paths = former;
        for key in ended {
            if self.room_file_row(&key).is_some_and(|row| {
                self.sessions[&session]
                    .former_room_paths
                    .contains_key(&row.path)
            }) {
                self.editor_claim_ended(&key);
            } else if let Some(path) = self.room_file_row(&key).map(|r| r.path.clone()) {
                self.resume_room_file(&path).map_err(store_err)?;
            } else {
                self.editor_claim_ended(&key);
            }
        }
        for (path, record) in reported {
            self.editor_claim_reported(&path, record);
            if let Some(id) = bindings.get(&mdbn_core::paths::path_key(&path)) {
                self.activate_room_file(&path, *id).map_err(store_err)?;
            } else if self.room_file_row(&path).is_some() {
                self.observe_claimed_file(&path).map_err(store_err)?;
            }
        }
        // As with a committed mutation, subsequent file delivery has its own
        // outcome. A store error during delivery cannot retroactively reject a report.
        if let Err(error) = self.materialize() {
            self.incident(
                mdbn_wire::client::IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(format!(
                    "editor delivery: {error}"
                ))),
            );
        }
        Ok(())
    }

    fn fence_result(
        &mut self,
        session: SessionId,
        id: CallbackId,
        result: FenceResult,
    ) -> ApiResult<()> {
        self.answer_editor(session, id, result)
    }

    fn take_pushes(&mut self) -> Vec<(SessionId, Push)> {
        self.cancel_stale_approvals();
        // A live lease/owner change can precede the host's notification. Never
        // drain queued plaintext for a now-invalid granted session.
        if self.local_only() {
            self.close_revoked_sessions();
        }
        if self.apply_fault.is_some() || self.is_apply_recovering() {
            self.room_hold();
            self.pushes.retain(|(_, p)| matches!(p, Push::Closed(_)));
        } else {
            self.flush_status();
            self.flush_live_reset();
            self.room_flush();
        }
        let file = self.client_file_push();
        let mut pushes = std::mem::take(&mut self.pushes);
        if let Some(file) = file {
            pushes.push(file);
        }
        for (_, p) in &mut pushes {
            if let Push::Receipt(r) = p {
                self.stamp_published(r);
            }
        }
        // Policy/account changes can happen after queueing an outcome. Recheck
        // receipt sessions at delivery in every profile, including synced.
        pushes.retain(|(session, push)| {
            !matches!(push, Push::Receipt(_)) || self.receipt_session_current(*session)
        });
        if !self.local_only() {
            return pushes;
        }
        pushes
            .into_iter()
            .filter(|(session, push)| {
                matches!(
                    push,
                    Push::Closed(_)
                        | Push::Receipt(mdbn_wire::client::Receipt { records: None, .. })
                ) || self
                    .require(*session, crate::policy::capability::READ)
                    .is_ok()
            })
            .collect()
    }
}
