//! A failed apply must not leave authorization or keys ahead of durable state.
//! Checkpoints are private, device-local and never published or serialized.

use std::collections::BTreeMap;

use mdbn_wire::client::{Incident, IncidentKind};
use zeroize::Zeroizing;

use super::{Replica, Stats, disk::Before};
use crate::api::{ClientApi, ErrorCode, Push};
use crate::policy::PolicyState;
use crate::store::{Head, Store, meta_keys};

/// Why an instance is fenced until it is reopened ([`Replica::fence`]). The
/// first fence wins; its `integrity` incident names the cause.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fence {
    /// This instance's own storage: a commit, barrier or read whose outcome is
    /// unknown, or keyring or account-key state it could not put back. A
    /// reopen from recovered durable storage re-verifies it and may serve.
    Store,
    /// The log's position 1 differs from the host's pinned genesis
    /// (`ReplicaConfig::expected_genesis`): an integrity problem of the log,
    /// not of this store. Reopening reads the same log.
    Genesis,
}

pub(crate) struct Checkpoint {
    head: Head,
    authority: Authority,
    stalled: Option<(IncidentKind, u64)>,
    incidents: BTreeMap<u64, Incident>,
    status_dirty: bool,
    stats: Stats,
    before: Before,
    pushes_len: usize,
}

/// Who may do what, and with which keys: the state control items change.
struct Authority {
    policy: PolicyState,
    keyring: Option<Zeroizing<Vec<u8>>>,
    /// AK1 device-local wraps/commit/trusted (public data; the pending self-grant
    /// is RAM-only and kept).
    account_key: Vec<u8>,
    private_switch: super::private_switch::PrivateSwitch,
    mode_choice: (
        Option<mdbn_wire::policy::CState>,
        bool,
        bool,
        Vec<mdbn_wire::common::Uuid>,
    ),
    genesis: Option<mdbn_wire::common::Hash>,
    key_untrusted: bool,
    requester_trust: super::approval_requester::RequesterTrust,
    hosted_key_delivery: Option<super::admission::HostedKeyDelivery>,
}

impl Authority {
    fn capture<S: Store>(r: &Replica<S>) -> Self {
        Self {
            policy: r.policy.clone(),
            keyring: r.sealer.export(),
            account_key: r.account_key.to_bytes(),
            private_switch: r.private_switch.clone(),
            mode_choice: (
                r.cfg.chosen_state,
                r.cfg.e2e,
                r.cfg.user_enabled_cloud_copy,
                r.cfg.trusted_signers.clone(),
            ),
            genesis: r.genesis,
            key_untrusted: r.key_untrusted,
            requester_trust: r.requester_trust(),
            hosted_key_delivery: r.hosted_key_delivery,
        }
    }

    /// Whether the keyring and the account key were put back.
    fn put_back<S: Store>(self, r: &mut Replica<S>) -> (bool, bool) {
        r.policy = self.policy;
        let account_key_restored = r.account_key.restore_persisted(&self.account_key);
        r.private_switch = self.private_switch;
        (
            r.cfg.chosen_state,
            r.cfg.e2e,
            r.cfg.user_enabled_cloud_copy,
            r.cfg.trusted_signers,
        ) = self.mode_choice;
        r.genesis = self.genesis;
        r.key_untrusted = self.key_untrusted;
        r.set_requester_trust(self.requester_trust);
        r.hosted_key_delivery = self.hosted_key_delivery;
        let keyring_restored = match self.keyring {
            Some(bytes) => r.sealer.import(&bytes).is_ok(),
            // An opaque sealer without an export cannot be assumed stateless.
            None => false,
        };
        r.sealer.set_epoch(r.policy.epoch);
        (keyring_restored, account_key_restored)
    }
}

impl Checkpoint {
    pub(crate) fn capture<S: Store>(r: &Replica<S>) -> Self {
        Self {
            head: r.head,
            authority: Authority::capture(r),
            stalled: r.stalled,
            incidents: r.incidents.clone(),
            status_dirty: r.status_dirty,
            stats: r.stats.clone(),
            before: r.before.clone(),
            pushes_len: r.pushes.len(),
        }
    }

    pub(crate) fn restore<S: Store>(
        self,
        r: &mut Replica<S>,
        known_abort: bool,
    ) -> Result<(), &'static str> {
        // Logical reads cannot prove durability (e.g. an outer deferred adapter).
        // Only a typed abort guarantees both no effects and durable prior state;
        // unchanged reads are an additional defensive check, never that proof.
        let durable_unchanged = known_abort
            && r.store.head().is_ok_and(|head| head == self.head)
            && r.store
                .meta(meta_keys::POLICY)
                .is_ok_and(|bytes| match bytes {
                    Some(bytes) => {
                        PolicyState::from_bytes(&bytes).is_ok_and(|p| p == self.authority.policy)
                    }
                    None => self.authority.policy == PolicyState::new(),
                })
            && r.store.meta(meta_keys::GENESIS).is_ok_and(|bytes| {
                bytes.as_deref() == self.authority.genesis.as_ref().map(|g| &g.0[..])
            });
        r.stalled = self.stalled;
        r.incidents = self.incidents;
        r.status_dirty = self.status_dirty;
        r.stats = self.stats;
        r.before = self.before;
        r.pushes.truncate(self.pushes_len);
        let (keyring_restored, account_key_restored) = self.authority.put_back(r);
        if !durable_unchanged {
            Err("apply_durability_unknown")
        } else if !keyring_restored {
            Err("apply_keyring_restore_failed")
        } else if !account_key_restored {
            Err("apply_account_key_restore_failed")
        } else {
            Ok(())
        }
    }
}

impl Checkpoint {
    /// Put back the authority state only (policy, keys, account key, mode and
    /// trust), leaving head, status and pushes as they are: for a bootstrap
    /// install whose control read-ahead never reached the store.
    pub(crate) fn restore_authority<S: Store>(
        self,
        r: &mut Replica<S>,
    ) -> Result<(), &'static str> {
        match self.authority.put_back(r) {
            (false, _) => Err("bootstrap_keyring_restore_failed"),
            (_, false) => Err("bootstrap_account_key_restore_failed"),
            _ => Ok(()),
        }
    }
}

impl<S: Store> Replica<S> {
    pub(crate) fn is_apply_recovering(&self) -> bool {
        self.apply_blocked
            .is_some_and(|position| self.head.seq < position)
    }

    pub(crate) fn check_apply_store_health(&self) -> Result<(), crate::store::StoreError> {
        crate::mirror_admission::ensure_open(&self.store)?;
        if self.apply_fault.is_some() || self.is_apply_recovering() {
            return Err(crate::store::StoreError::Io(
                if self.apply_fault.is_some() {
                    "apply_reopen_required"
                } else {
                    "apply_recovering"
                }
                .into(),
            ));
        }
        Ok(())
    }

    /// Fence this instance until it is reopened. The first fence records its
    /// cause as the `integrity` incident, then sets the fault, after which
    /// [`Replica::incident`] keeps that cause; a later fence changes nothing.
    pub(crate) fn raise_fence(&mut self, fence: Fence, why: String) {
        if self.apply_fault.is_none() {
            self.incident(
                IncidentKind::Integrity,
                Some(mdbn_wire::common::Value::Text(why)),
            );
            self.apply_fault = Some(fence);
        }
    }

    /// `cause` is the failure that ended the apply; when the checkpoint cannot
    /// be restored the fence's incident reads `"{reason}: {cause}"`.
    pub(crate) fn failed_apply(
        &mut self,
        checkpoint: Checkpoint,
        position: u64,
        known_abort: bool,
        cause: &dyn std::fmt::Display,
    ) {
        let restored = checkpoint.restore(self, known_abort);
        self.apply_blocked = Some(self.apply_blocked.unwrap_or(0).max(position));
        self.head_known = self.head_known.max(position);
        self.caught_up = false;
        // Disposable snapshot jobs cannot sign/seal on late replies while apply
        // recovery is blocked. Install staging is deliberately left untouched.
        self.build = None;
        self.endorse = None;
        if let Err(reason) = restored {
            // Unknown persistence or an opaque keyring that could not be restored:
            // no serving, sealing, append retries or control evaluation until open.
            self.raise_fence(Fence::Store, format!("{reason}: {cause}"));
            self.store_generation += 1;
            self.calls.clear();
            self.inflight.clear();
            self.append = super::append::AppendState::Stopped;
        }
        self.quarantine_apply_outputs();
    }

    /// A known successful mutation stays committed. A subsequent failed read
    /// fences this instance without restoring its pre-commit checkpoint.
    pub(crate) fn committed_read_fault(&mut self) {
        self.terminal_store_fault("retention_accounting_read_failed");
    }

    /// Unknown durability cannot certify no effect. Fence the instance without
    /// rewriting, cleaning up, or retrying a potentially landed transaction.
    pub(crate) fn terminal_store_fault(&mut self, reason: &str) {
        self.raise_fence(Fence::Store, reason.into());
        self.store_generation += 1;
        self.caught_up = false;
        self.build = None;
        self.endorse = None;
        self.calls.clear();
        self.inflight.clear();
        self.append = super::append::AppendState::Stopped;
        self.quarantine_apply_outputs();
    }

    fn quarantine_apply_outputs(&mut self) {
        // Quarantine the outbound plane, not only request handlers. Previously
        // queued plaintext is discarded, never flushed blindly after recovery.
        // Clients reconnect/resubscribe against freshly verified authorization.
        self.pushes.retain(|(_, p)| matches!(p, Push::Closed(_)));
        let reason = if self.apply_fault.is_some() {
            "apply_reopen_required"
        } else {
            "apply_recovering"
        };
        for id in self.sessions.keys().copied().collect::<Vec<_>>() {
            self.close(id);
            self.pushes.push((
                id,
                Push::Closed(ErrorCode::Unavailable.problem_with_reason(
                    reason,
                    "control apply recovery; reconnect after recovery",
                )),
            ));
        }
        self.status_dirty = true;
    }
}
