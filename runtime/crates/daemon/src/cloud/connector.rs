//! Pairing as a connector, device registration and the connector's own account calls.

use super::*;

/// A started pairing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pairing {
    /// Pairing ID.
    pub pairing_id: String,
    /// Where the user approves it.
    pub verification_uri: String,
    /// Seconds until it expires.
    pub expires_in: u64,
    /// The pairing secret (kept in memory by the daemon only).
    #[serde(skip)]
    pub secret: String,
}

/// Start pairing (`POST /v1/pairing-requests`, unauthenticated).
pub async fn pairing_start(
    tls: &Arc<rustls::ClientConfig>,
    server: &str,
    name: &str,
) -> Result<Pairing, CloudError> {
    let r = http(tls)?
        .post(format!("{server}/v1/pairing-requests"))
        .json(&json!({ "connector_name": name }))
        .send()
        .await
        .map_err(CloudError::network)?;
    let (_, v) = json_response(r).await?;
    let get = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let uri = get("verification_uri").ok_or_else(|| CloudError::Server(200, "malformed".into()))?;
    // The approval page must be on the same origin as the server.
    if canonical_server_url(&uri).ok().as_deref() != Some(server) {
        return Err(CloudError::Server(200, "verification_uri_origin".into()));
    }
    Ok(Pairing {
        pairing_id: get("pairing_id").ok_or_else(|| CloudError::Server(200, "malformed".into()))?,
        verification_uri: uri,
        expires_in: v.get("expires_in").and_then(Value::as_u64).unwrap_or(600),
        secret: get("pairing_secret").ok_or_else(|| CloudError::Server(200, "malformed".into()))?,
    })
}

/// An authenticated successful pairing. No Debug implementation exposes the token.
pub struct Paired {
    /// Connector identity (not the account).
    pub connector_id: String,
    /// Canonical account UUID from the authenticated exchange response.
    pub account_id: String,
    /// Connector credential, retained only in memory/keychain.
    pub token: Zeroizing<String>,
}

fn paired_response(status: u16, v: &Value) -> Result<Paired, CloudError> {
    let malformed = || CloudError::Server(status, "invalid_pairing_identity".into());
    let account = v
        .get("account_id")
        .and_then(Value::as_str)
        .ok_or_else(malformed)?;
    crate::authority::account_id(account).ok_or_else(malformed)?;
    let connector = v
        .pointer("/connector/id")
        .and_then(Value::as_str)
        .ok_or_else(malformed)?;
    let token = v
        .get("token")
        .and_then(Value::as_str)
        .filter(|t| t.starts_with("con_") && t.len() >= 24 && !t.contains(char::is_whitespace))
        .ok_or_else(malformed)?;
    Ok(Paired {
        connector_id: connector.into(),
        account_id: account.into(),
        token: Zeroizing::new(token.into()),
    })
}

/// Poll a pairing once: an authenticated account/connector/credential once approved.
pub async fn pairing_exchange(
    tls: &Arc<rustls::ClientConfig>,
    server: &str,
    p: &Pairing,
) -> Result<Option<Paired>, CloudError> {
    let r = http(tls)?
        .post(format!(
            "{server}/v1/pairing-requests/{}/exchange",
            p.pairing_id
        ))
        .bearer_auth(&p.secret)
        .send()
        .await
        .map_err(CloudError::network)?;
    let (status, v) = json_response(r).await?;
    if status == 202 {
        return Ok(None);
    }
    Ok(Some(paired_response(status, &v)?))
}

impl Cloud {
    /// Register this device to the connector (idempotent for the same keys).
    pub async fn register_device(
        &self,
        connector_id: &str,
        identity: &DeviceIdentity,
    ) -> Result<(), CloudError> {
        let c = self.post("/v1/next/devices/challenge", &json!({})).await?;
        let challenge = c
            .get("challenge")
            .and_then(Value::as_str)
            .and_then(|h| secrets::hex_decode(h).ok())
            .filter(|b| b.len() == 32)
            .ok_or_else(|| CloudError::Server(200, "malformed".into()))?;
        let p = identity.public();
        let challenge: [u8; 32] = challenge
            .try_into()
            .map_err(|_| CloudError::Server(200, "malformed".into()))?;
        let connector = crate::attest::uuid_bytes(connector_id)
            .ok_or_else(|| CloudError::Local("uuid".into()))?;
        let pk = |h: &str| -> Result<[u8; 32], CloudError> {
            secrets::hex_decode(h)
                .ok()
                .and_then(|b| b.try_into().ok())
                .ok_or_else(|| CloudError::Local("key".into()))
        };
        let digest = mdbn_replica::crypto::proof::cp_enrol_digest(
            &challenge,
            &mdbn_wire::common::B16(connector),
            &mdbn_wire::common::B16(identity.device_id),
            &pk(&p.sign_pk)?,
            &pk(&p.kem_pk)?,
            &pk(&p.noise_pk)?,
        );
        let sig = identity.sign_digest(&digest.0);
        self.post(
            "/v1/next/devices",
            &json!({
                "device_id": p.device,
                "kind": "desktop",
                "capabilities": crate::relay::CAPABILITIES,
                "sign_pk": p.sign_pk,
                "kem_pk": p.kem_pk,
                "noise_pk": p.noise_pk,
                "challenge": secrets::hex(&challenge),
                "sig": secrets::hex(&sig),
            }),
        )
        .await?;
        Ok(())
    }

    /// Rename this computer in the account (`PATCH /v1/connectors/self`); returns
    /// the name the account stored.
    pub async fn rename_self(&self, name: &str) -> Result<String, CloudError> {
        let r = self
            .http
            .patch(format!("{}/v1/connectors/self", self.server))
            .bearer_auth(self.token.as_str())
            .json(&json!({ "name": name }))
            .send()
            .await
            .map_err(CloudError::network)?;
        let (status, v) = json_response(r).await?;
        v.pointer("/connector/name")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| CloudError::Server(status, "invalid_connector_rename".into()))
    }

    /// The apps approved anywhere in this computer's account
    /// (`GET /v1/connectors/self/applications`). Only well-formed entries are
    /// returned; a malformed reply is refused whole.
    pub async fn account_applications(&self) -> Result<Vec<AccountApplication>, CloudError> {
        self.about_account("applications", parse_account_applications)
            .await
    }

    /// The account's synced collections, on this computer or not
    /// (`GET /v1/connectors/self/collections`). A malformed reply is refused whole.
    pub async fn account_collections(&self) -> Result<Vec<AccountCollection>, CloudError> {
        self.about_account("collections", parse_account_collections)
            .await
    }

    async fn about_account<T>(
        &self,
        what: &str,
        parse: fn(Value) -> Option<T>,
    ) -> Result<T, CloudError> {
        let r = self
            .http
            .get(format!("{}/v1/connectors/self/{what}", self.server))
            .bearer_auth(self.token.as_str())
            .send()
            .await
            .map_err(CloudError::network)?;
        let (status, v) = json_response(r).await?;
        parse(v).ok_or_else(|| CloudError::Server(status, "malformed".into()))
    }

    /// Publish the collection inventory (`POST /v1/connectors/sync`).
    pub async fn inventory(
        &self,
        revision: u64,
        collections: Vec<Value>,
    ) -> Result<(), CloudError> {
        self.post(
            "/v1/connectors/sync",
            &json!({ "inventory_revision": revision, "collections": collections }),
        )
        .await?;
        Ok(())
    }

    /// Revoke a grant the user revoked on this device
    /// (`DELETE /v1/connectors/grants/:id`). The relay must keep acking
    /// snapshots while this is in flight.
    pub async fn revoke_grant(&self, grant: &str) -> Result<(), CloudError> {
        let r = self
            .http
            .delete(format!("{}/v1/connectors/grants/{grant}", self.server))
            .bearer_auth(self.token.as_str())
            .send()
            .await
            .map_err(CloudError::network)?;
        json_response(r).await?;
        Ok(())
    }

    /// Report this device's `grant_approval` of an app grant on a Private
    /// collection (`POST /v1/next/grants/:id/approval`, `policy.md` §5.1). The
    /// approval item is sealed, so this is how the control plane's timers and
    /// notifications learn what was approved. It verifies the signature and that
    /// this device's `grant_approval` is at `approval.seq`.
    pub async fn report_grant_approval(
        &self,
        approval: &GrantApprovalReport,
        identity: &DeviceIdentity,
        current: &(dyn Fn() -> Result<(), String> + Send + Sync),
    ) -> Result<(), CloudError> {
        let client_fp = mdbn_wire::hash::h("mdbase/v1/client-fp", &approval.client_pk).0;
        let sig = identity.sign_digest(&approval.digest(&client_fp));
        self.post_current(
            &format!(
                "/v1/next/grants/{}/approval",
                secrets::uuid_string(&approval.grant)
            ),
            &json!({
                "device_id": secrets::uuid_string(&identity.device_id),
                "seq": approval.seq,
                "capabilities": approval.capabilities,
                "client_fp": secrets::hex(&client_fp),
                "sig": secrets::hex(&sig),
            }),
            current,
        )
        .await?;
        Ok(())
    }
}

/// This device's approval of an app grant on a Private collection, as the
/// control plane records it ([`Cloud::report_grant_approval`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantApprovalReport {
    /// Collection ID.
    pub collection: [u8; 16],
    /// Log grant ID.
    pub grant: [u8; 16],
    /// Log position of the `grant_approval` item.
    pub seq: u64,
    /// Approved capability groups, sorted and without duplicates.
    pub capabilities: Vec<String>,
    /// The app's client key from the grant op.
    pub client_pk: [u8; 32],
}

impl GrantApprovalReport {
    /// The report for `device`'s approval of an active grant, or `None` when the
    /// replica holds no approval yet or another device signed it.
    pub fn approved_by_device(
        collection: &str,
        grant: &str,
        state: &mdbn_replica::api::GrantApprovalState,
        device: &[u8; 16],
    ) -> Option<Self> {
        if !state.active || state.approved_by?.0 != *device {
            return None;
        }
        let mut capabilities = state.approved_capabilities.clone()?;
        capabilities.sort();
        capabilities.dedup();
        Some(Self {
            collection: crate::attest::uuid_bytes(collection)?,
            grant: crate::attest::uuid_bytes(grant)?,
            seq: state.approved_seq?,
            capabilities,
            client_pk: state.client_pk,
        })
    }

    /// `H("mdbase/v1/grant-approval-report", collection ‖ grant ‖ u64be(seq) ‖
    /// cbor(capabilities) ‖ client_fp)`: what the device signs.
    fn digest(&self, client_fp: &[u8; 32]) -> [u8; 32] {
        let capabilities = mdbn_wire::cbor::encode(&mdbn_wire::cbor::Cbor::Array(
            self.capabilities
                .iter()
                .cloned()
                .map(mdbn_wire::cbor::Cbor::Text)
                .collect(),
        ))
        .expect("a list of capability names encodes");
        secrets::domain_hash(
            "mdbase/v1/grant-approval-report",
            &[
                &self.collection,
                &self.grant,
                &self.seq.to_be_bytes(),
                &capabilities,
                client_fp,
            ],
        )
    }
}

/// An app approved somewhere in the account, as `account.applications` reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountApplication {
    /// Application ID.
    pub id: String,
    /// Display name.
    pub name: String,
    /// How the app is delivered.
    pub distribution: AppDistribution,
    /// Where the app is opened, when it has a web home.
    pub homepage: Option<String>,
    /// Icon URL.
    pub icon: Option<String>,
    /// The account collections it is approved for.
    pub collections: Vec<AccountApplicationCollection>,
}

/// How an approved app is delivered.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppDistribution {
    /// Served from the web.
    Web,
    /// Installed locally.
    Portable,
}

/// A collection an approved app can use, by account ID and name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountApplicationCollection {
    /// Account collection ID.
    pub id: String,
    /// Display name.
    pub name: String,
}

/// A synced collection of the account, as `account.collections` reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountCollection {
    /// Collection ID.
    pub id: String,
    /// Display name, when the account knows one.
    pub name: Option<String>,
    /// How it syncs.
    pub sync: AccountCollectionSync,
    /// Whether this account owns it. A computer can only join its own account's.
    pub owned: bool,
}

/// How a collection of the account syncs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountCollectionSync {
    /// End-to-end encrypted.
    Private,
    /// With a copy that the service can read.
    CloudCopy,
}

fn parse_account_collections(value: Value) -> Option<Vec<AccountCollection>> {
    #[derive(Deserialize)]
    struct Reply {
        collections: Vec<AccountCollection>,
    }
    let reply: Reply = serde_json::from_value(value).ok()?;
    let id = |c: &AccountCollection| {
        secrets::hex_decode(&c.id.replace('-', "")).is_ok_and(|b| b.len() == 16)
    };
    reply
        .collections
        .iter()
        .all(id)
        .then_some(reply.collections)
}

fn parse_account_applications(value: Value) -> Option<Vec<AccountApplication>> {
    #[derive(Deserialize)]
    struct Reply {
        applications: Vec<AccountApplication>,
    }
    let reply: Reply = serde_json::from_value(value).ok()?;
    let well_formed = reply.applications.iter().all(|a| {
        !a.id.is_empty()
            && !a.name.is_empty()
            && a.collections
                .iter()
                .all(|c| !c.id.is_empty() && !c.name.is_empty())
    });
    well_formed.then_some(reply.applications)
}

/// The relay device-bind signature:
/// `Ed25519(H("mdbase/v1/relay-device", connector_id ‖ utf8(session_id) ‖ nonce))`.
pub fn device_bind_sig(
    identity: &DeviceIdentity,
    connector_id: &[u8; 16],
    session_id: &str,
    nonce: &[u8; 32],
) -> [u8; 64] {
    let d = mdbn_replica::crypto::proof::relay_device_digest(
        &mdbn_wire::common::B16(*connector_id),
        session_id,
        nonce,
    );
    identity.sign_digest(&d.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_identity_is_explicit_and_never_inferred_from_connector_or_token() {
        let mut response = json!({"connector":{"id":"22222222-2222-4222-8222-222222222222"},"token":"con_test_pairing_fixture_12345"});
        for value in [
            Value::Null,
            json!(""),
            json!("SERVICE_ACCOUNT"),
            json!("00000000-0000-0000-0000-000000000000"),
            json!("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"),
        ] {
            response["account_id"] = value;
            assert!(paired_response(200, &response).is_err());
        }
        response.as_object_mut().unwrap().remove("account_id");
        assert!(paired_response(200, &response).is_err());
        response["account_id"] = json!("11111111-1111-4111-8111-111111111111");
        let paired = paired_response(200, &response).unwrap();
        assert_ne!(paired.account_id, paired.connector_id);
        assert_eq!(paired.account_id, "11111111-1111-4111-8111-111111111111");
    }

    /// Computer rename is the connector's own PATCH, and the stored name comes from
    /// the account's reply, not from what was sent.
    #[tokio::test]
    async fn rename_self_patches_the_connector_and_returns_the_stored_name() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mock = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 4096];
            while !String::from_utf8_lossy(&request).contains("}") {
                let n = socket.read(&mut buffer).await.unwrap();
                request.extend_from_slice(&buffer[..n]);
            }
            let body = r#"{"connector":{"id":"c","name":"Studio iMac"}}"#;
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(reply.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&request).to_string()
        });
        let cloud = Cloud {
            http: reqwest::Client::new(),
            server: format!("http://{address}"),
            clock_skew: std::sync::atomic::AtomicBool::new(false),
            token: Zeroizing::new("synthetic-token".into()),
        };
        assert_eq!(
            cloud.rename_self(" Studio iMac ").await.unwrap(),
            "Studio iMac"
        );
        let request = mock.await.unwrap();
        assert!(
            request.starts_with("PATCH /v1/connectors/self "),
            "{request}"
        );
        assert!(request.contains(r#"{"name":" Studio iMac "}"#), "{request}");
    }

    // The control plane verifies the same bytes (services/server/src/features/next/grant-approval.test.ts).
    #[test]
    fn grant_approval_report_digest_matches_the_control_plane() {
        let client_pk = [7u8; 32];
        let client_fp = mdbn_wire::hash::h("mdbase/v1/client-fp", &client_pk).0;
        assert_eq!(
            secrets::hex(&client_fp),
            "0a48806846ec711727eb0ee656c07a6b917c911a5ac76032a8f83810f8fba18b"
        );
        let report = GrantApprovalReport {
            collection: crate::attest::uuid_bytes("11111111-2222-4333-8444-555555555555").unwrap(),
            grant: crate::attest::uuid_bytes("66666666-7777-4888-9999-aaaaaaaaaaaa").unwrap(),
            seq: 42,
            capabilities: vec!["background.schedule".into(), "collection.read".into()],
            client_pk,
        };
        assert_eq!(
            secrets::hex(&report.digest(&client_fp)),
            "397427dc9bb136a1e3f900c9965496c5a9ed9cdb3547a68e595e85670651d2b0"
        );
    }

    fn approval_state(by: [u8; 16]) -> mdbn_replica::api::GrantApprovalState {
        mdbn_replica::api::GrantApprovalState {
            active: true,
            app_id: "app".into(),
            capabilities: vec!["collection.read".into(), "background.schedule".into()],
            client_pk: [7; 32],
            folder_scoped: false,
            approved_capabilities: Some(vec![
                "collection.read".into(),
                "background.schedule".into(),
                "collection.read".into(),
            ]),
            approved_folders: None,
            approved_seq: Some(42),
            approved_by: Some(B16(by)),
            queued: false,
            failure: None,
        }
    }

    const COLLECTION: &str = "11111111-2222-4333-8444-555555555555";
    const GRANT: &str = "66666666-7777-4888-9999-aaaaaaaaaaaa";

    #[test]
    fn only_this_devices_applied_approval_of_an_active_grant_is_reported() {
        let here = [1; 16];
        let report = GrantApprovalReport::approved_by_device(
            COLLECTION,
            GRANT,
            &approval_state(here),
            &here,
        )
        .unwrap();
        assert_eq!(report.seq, 42);
        assert_eq!(
            report.capabilities,
            ["background.schedule", "collection.read"]
        );
        assert_eq!(report.client_pk, [7; 32]);
        let other = approval_state([2; 16]);
        assert!(
            GrantApprovalReport::approved_by_device(COLLECTION, GRANT, &other, &here).is_none()
        );
        let mut pending = approval_state(here);
        pending.approved_capabilities = None;
        pending.approved_seq = None;
        pending.approved_by = None;
        assert!(
            GrantApprovalReport::approved_by_device(COLLECTION, GRANT, &pending, &here).is_none()
        );
        let mut revoked = approval_state(here);
        revoked.active = false;
        assert!(
            GrantApprovalReport::approved_by_device(COLLECTION, GRANT, &revoked, &here).is_none()
        );
    }

    #[tokio::test]
    async fn grant_approval_report_posts_the_signed_approval() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mock = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 4096];
            while !String::from_utf8_lossy(&request).ends_with('}') {
                let n = socket.read(&mut buffer).await.unwrap();
                request.extend_from_slice(&buffer[..n]);
            }
            let body = r#"{"grant_id":"g","approved_seq":42,"capabilities":[]}"#;
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(reply.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&request).to_string()
        });
        let cloud = Cloud {
            http: reqwest::Client::new(),
            server: format!("http://{address}"),
            clock_skew: std::sync::atomic::AtomicBool::new(false),
            token: Zeroizing::new("synthetic-token".into()),
        };
        let identity = DeviceIdentity::generate().unwrap();
        let report = GrantApprovalReport::approved_by_device(
            COLLECTION,
            GRANT,
            &approval_state(identity.device_id),
            &identity.device_id,
        )
        .unwrap();
        cloud
            .report_grant_approval(&report, &identity, &|| Ok(()))
            .await
            .unwrap();
        let request = mock.await.unwrap();
        assert!(
            request.starts_with(&format!("POST /v1/next/grants/{GRANT}/approval ")),
            "{request}"
        );
        assert!(
            request.contains("authorization: Bearer synthetic-token"),
            "{request}"
        );
        let body: Value = serde_json::from_str(&request[request.find('{').unwrap()..]).unwrap();
        assert_eq!(body["device_id"], secrets::uuid_string(&identity.device_id));
        assert_eq!(body["seq"], 42);
        assert_eq!(
            body["capabilities"],
            json!(["background.schedule", "collection.read"])
        );
        let client_fp = mdbn_wire::hash::h("mdbase/v1/client-fp", &[7; 32]).0;
        assert_eq!(body["client_fp"], secrets::hex(&client_fp));
        let sig: [u8; 64] = secrets::hex_decode(body["sig"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let sign_pk: [u8; 32] = secrets::hex_decode(&identity.public().sign_pk)
            .unwrap()
            .try_into()
            .unwrap();
        use ed25519_dalek::Verifier;
        ed25519_dalek::VerifyingKey::from_bytes(&sign_pk)
            .unwrap()
            .verify(
                &report.digest(&client_fp),
                &ed25519_dalek::Signature::from_bytes(&sig),
            )
            .unwrap();
    }

    #[test]
    fn domain_hash_prefixes_the_tag_length() {
        use sha2::{Digest, Sha256};
        let mut d = Sha256::new();
        d.update([22u8]);
        d.update(b"mdbase/v1/relay-device");
        d.update(b"x");
        let want: [u8; 32] = d.finalize().into();
        assert_eq!(
            secrets::domain_hash("mdbase/v1/relay-device", &[b"x"]),
            want
        );
    }
}
