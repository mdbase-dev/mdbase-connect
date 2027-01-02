//! What a person approved for this app, and what it opens.
//!
//! Approval is OAuth with PKCE as a native app does it (`docs/native-app-platform.md`):
//! the person's browser opens a page of mdbase, where they choose the collection and
//! what the app may do, and brings a code back to this device (`callback`). The
//! request carries this app's Noise key, signed as `attest` verifies it, so that the
//! collection's replica knows the key that connects is the one that was approved.
//!
//! The approval is kept in one file, readable only by its owner: whoever holds the
//! file has the access it describes.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use super::callback::Callback;
use super::carrier::{PipeAuth, WebSocketCarrier};
use super::{Session, broken, random, uuid_v4};
use crate::attest::signer::Signer;
use crate::attest::{self, Binding, Contracts, FileRequest, FileScope, Proof};
use crate::control::ControlError;
use crate::fsutil;
use crate::secrets::{hex_decode, uuid_string};
use crate::session::{ClientSession, Prologue};
use mdbn_wire::client::ClientRequest;

/// How long an approval request stays open, at most 15 minutes.
const APPROVE_WITHIN: Duration = Duration::from_secs(10 * 60);
/// How long to go on collecting an approval that was given, without a network.
const FINISH_WITHIN: Duration = Duration::from_secs(2 * 60);
/// A token this close to its end is replaced first.
const TOKEN_MARGIN_MS: u128 = 60_000;
/// Which operations each capability stands for, from the protocol's own catalogue.
const CAPABILITIES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/protocol/schemas/application-capability-catalog.v2.json"
));

/// What the person needs to approve this app.
pub(crate) struct Approval {
    /// The page to open in a browser on this device.
    pub(crate) url: String,
    /// Seconds until it is too late.
    pub(crate) expires_in: u64,
}

/// The approval as kept. Every key is this app's own and never leaves it.
#[derive(Clone, Serialize, Deserialize)]
struct Grant {
    version: u32,
    server: String,
    collection: String,
    /// What the account calls the collection, as of the last refresh.
    #[serde(default)]
    name: String,
    client_id: String,
    /// PKCS#8, base64url: signs token refreshes.
    signing_key: String,
    /// X25519, base64url: opens sessions.
    noise_key: String,
    refresh_token: String,
}

struct Token {
    value: String,
    until_ms: u128,
}

/// An approved app: the grant, and the access token it is currently worth.
pub(crate) struct Account {
    path: PathBuf,
    http: reqwest::Client,
    tls: Arc<rustls::ClientConfig>,
    /// Held across a refresh: a refresh token works once.
    held: Mutex<(Grant, Option<Token>)>,
}

impl Account {
    /// The approval kept at `path`, if there is one.
    pub(crate) fn load(path: PathBuf) -> Result<Option<Account>, ControlError> {
        let bytes = fsutil::read_optional(&path).map_err(|e| kept(&path, e))?;
        let Some(bytes) = bytes else { return Ok(None) };
        fsutil::verify_owner_only(&path).map_err(|e| kept(&path, e))?;
        let grant: Grant = serde_json::from_slice(&bytes)
            .map_err(|_| kept(&path, "it is not a file this version can read"))?;
        if grant.version != 1 {
            return Err(kept(&path, "it is not a file this version can read"));
        }
        let (http, tls) = http()?;
        Ok(Some(Account {
            path,
            http,
            tls,
            held: Mutex::new((grant, None)),
        }))
    }

    /// Ask for access and wait until the person has given it. `show` gets the page to open.
    pub(crate) async fn approve(
        path: PathBuf,
        server: &str,
        manifest: &Value,
        back: Option<String>,
        show: impl FnOnce(&Approval) -> Result<(), ControlError>,
    ) -> Result<Account, ControlError> {
        let server = crate::cloud::canonical_server_url(server)
            .map_err(|e| ControlError::invalid("server", e.to_string()))?;
        let redirect = manifest["redirect_uris"][0].as_str().unwrap_or_default();
        let callback = Callback::listen(redirect, back).await?;
        let (http, tls) = http()?;
        let (status, app) = answer(
            http.post(format!("{server}/v1/apps/register"))
                .json(&json!({ "manifest": manifest })),
        )
        .await?;
        let app = &app["application"];
        let declaration = manifest["id"].as_str().unwrap_or_default();
        let (Some(client_id), Some(digest)) = (app["id"].as_str(), app["manifest_digest"].as_str())
        else {
            return Err(refused("register this app", status, app));
        };

        let (install, _) = key()?;
        let (agreement, _) = key()?;
        let (signing, signing_key) = key()?;
        let noise_key: [u8; 32] = random()?;
        let noise_pk = crate::noise::public_key(&noise_key);
        let authorization = uuid_v4()?;
        let verifier = URL_SAFE_NO_PAD.encode(random::<32>()?);
        let state = URL_SAFE_NO_PAD.encode(random::<24>()?);
        let (operations, files) = asks_for(manifest)?;
        let now = time::OffsetDateTime::now_utc();
        let binding = Binding {
            protocol_version: 5,
            authorization_id: uuid_string(&authorization),
            application_id: client_id.into(),
            application_declaration_id: declaration.into(),
            application_manifest_digest: digest.into(),
            application_installation_id: uuid_string(&attest::installation_id(
                &URL_SAFE_NO_PAD
                    .decode(install.public_b64())
                    .unwrap_or_default(),
            )),
            installation_signing_public_key: install.public_b64(),
            grant_agreement_public_key: agreement.public_b64(),
            grant_signing_public_key: signing.public_b64(),
            flow: "authorization_code".into(),
            authorization_nonce: URL_SAFE_NO_PAD.encode(random::<32>()?),
            issued_at: rfc3339(now)?,
            expires_at: rfc3339(now + APPROVE_WITHIN)?,
            redirect_uri: Some(redirect.into()),
            state: Some(state.clone()),
            code_challenge: sha256_b64(verifier.as_bytes()),
            contracts: Contracts {
                operation_transport: 3,
                operation_transport_recovery: Vec::new(),
                authorization_binding: 5,
                semantic_capabilities: 2,
                durable_mutation: attest::requires_durable(&operations, files.as_ref())
                    .then_some(1),
            },
            requested_operations: operations.clone(),
            requested_files: files,
            collection_id: None,
        };
        let message = binding.signing_message().map_err(|e| {
            ControlError::invalid("application", format!("this app's manifest: {e:?}"))
        })?;
        let challenge = binding.code_challenge.clone();
        let proof = Proof {
            signature: install.sign(&message),
            binding,
        };
        let noise_proof = json!({
            "public_key": URL_SAFE_NO_PAD.encode(noise_pk),
            "signature": signing.sign(&attest::attestation_message(&authorization, &noise_pk)),
        });
        let (status, asked) = answer(
            http.post(format!("{server}/oauth/authorization_request"))
                .form(&[
                    ("client_id", client_id),
                    ("redirect_uri", redirect),
                    ("state", &state),
                    ("operations", &operations.join(",")),
                    ("code_challenge", &challenge),
                    ("code_challenge_method", "S256"),
                    (
                        "application_authorization",
                        &serde_json::to_string(&proof)
                            .map_err(|e| ControlError::internal(e.to_string()))?,
                    ),
                    ("client_noise_key", &noise_proof.to_string()),
                ]),
        )
        .await?;
        // The page is opened on this device, so it has to be Connect's own.
        let url = asked["authorization_uri"]
            .as_str()
            .filter(|u| u.starts_with(&format!("{server}/oauth/authorize?")))
            .ok_or_else(|| refused("ask for access", status, &asked))?;
        show(&Approval {
            url: url.into(),
            expires_in: APPROVE_WITHIN.as_secs(),
        })?;
        let code = tokio::time::timeout(APPROVE_WITHIN, callback.code(&state))
            .await
            .map_err(|_| {
                ControlError::unavailable("approval_expired", "access was not approved in time")
            })??;
        // Android cuts an app's network while the browser that approved it is in front.
        let until = tokio::time::Instant::now() + FINISH_WITHIN;
        let (status, tokens) = loop {
            let asked = answer(http.post(format!("{server}/oauth/token")).form(&[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("client_id", client_id),
                ("redirect_uri", redirect),
                ("code_verifier", &verifier),
            ]))
            .await;
            match asked {
                Err(_) if tokio::time::Instant::now() < until => {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                done => break done?,
            }
        };
        if status != 200 {
            return Err(refused("finish the approval", status, &tokens));
        }
        let grant = Grant {
            version: 1,
            server,
            collection: tokens["collection_id"]
                .as_str()
                .unwrap_or_default()
                .to_ascii_lowercase(),
            name: String::new(),
            client_id: client_id.into(),
            signing_key: URL_SAFE_NO_PAD.encode(signing_key),
            noise_key: URL_SAFE_NO_PAD.encode(noise_key),
            refresh_token: String::new(),
        };
        let account = Account {
            path,
            http,
            tls,
            held: Mutex::new((grant, None)),
        };
        account.keep(&mut *account.held.lock().await, &tokens)?;
        Ok(account)
    }

    /// What the account calls the collection, or nothing when it was approved before that was kept.
    pub(crate) async fn name(&self) -> String {
        self.held.lock().await.0.name.clone()
    }

    /// Take the tokens Connect answered with, the lasting one first to disk.
    fn keep(
        &self,
        (grant, token): &mut (Grant, Option<Token>),
        answer: &Value,
    ) -> Result<(), ControlError> {
        let (Some(access), Some(refresh), Some(lasts)) = (
            answer["access_token"].as_str(),
            answer["refresh_token"].as_str(),
            answer["expires_in"].as_u64(),
        ) else {
            return Err(ControlError::unavailable(
                "control_error",
                "Connect answered without tokens",
            ));
        };
        if attest::uuid_bytes(&grant.collection).is_none()
            || answer["collection_id"]
                .as_str()
                .is_none_or(|c| !c.eq_ignore_ascii_case(&grant.collection))
        {
            return Err(ControlError::unavailable(
                "control_error",
                "Connect answered for another collection",
            ));
        }
        grant.refresh_token = refresh.into();
        if let Some(name) = answer["collection_name"].as_str() {
            grant.name = name.into();
        }
        *token = Some(Token {
            value: access.into(),
            until_ms: fsutil::now_ms() + u128::from(lasts) * 1000,
        });
        let bytes =
            serde_json::to_vec(&*grant).map_err(|e| ControlError::internal(e.to_string()))?;
        fsutil::write_atomic(&self.path, &bytes).map_err(|e| kept(&self.path, e))
    }

    /// The grant and a token that works, asking for a new one when needed.
    async fn token(&self, fresh: bool) -> Result<(Grant, String), ControlError> {
        let mut held = self.held.lock().await;
        if let (grant, Some(t)) = &*held
            && !fresh
            && t.until_ms > fsutil::now_ms() + TOKEN_MARGIN_MS
        {
            return Ok((grant.clone(), t.value.clone()));
        }
        let grant = held.0.clone();
        let signer = URL_SAFE_NO_PAD
            .decode(&grant.signing_key)
            .ok()
            .and_then(|k| Signer::from_pkcs8(&k))
            .ok_or_else(|| kept(&self.path, "its key is damaged"))?;
        // Connect checks the proof against exactly these fields in this order.
        let body = form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "refresh_token")
            .append_pair("refresh_token", &grant.refresh_token)
            .append_pair("client_id", &grant.client_id)
            .finish();
        let at = (fsutil::now_ms() / 1000).to_string();
        let nonce = uuid_string(&uuid_v4()?);
        let message = [
            "mdbase-authority-request-proof-v1",
            "1",
            "POST",
            "/oauth/token",
            &sha256_b64(body.as_bytes()),
            &sha256_b64(grant.refresh_token.as_bytes()),
            &at,
            &nonce,
        ]
        .join("\n");
        let (status, tokens) = answer(
            self.http
                .post(format!("{}/oauth/token", grant.server))
                .header("content-type", "application/x-www-form-urlencoded")
                .header("x-mdbase-proof-version", "1")
                .header("x-mdbase-proof-timestamp", &at)
                .header("x-mdbase-proof-nonce", &nonce)
                .header("x-mdbase-proof-signature", signer.sign(message.as_bytes()))
                .body(body),
        )
        .await?;
        if status == 400 && error_code(&tokens) == Some("invalid_grant") {
            return Err(over());
        }
        if status != 200 {
            return Err(refused("renew this app's access", status, &tokens));
        }
        self.keep(&mut held, &tokens)?;
        let token = held.1.as_ref().map(|t| t.value.clone()).unwrap_or_default();
        Ok((held.0.clone(), token))
    }

    /// Open a session on whichever replica serves the collection now.
    pub(super) async fn open(&self, hello: ClientRequest) -> Result<Session, ControlError> {
        let (mut grant, mut token) = self.token(false).await?;
        let mut route = self.route(&grant, &token).await?;
        if route.0 == 401 {
            (grant, token) = self.token(true).await?;
            route = self.route(&grant, &token).await?;
        }
        let (status, route) = route;
        if status == 401 {
            return Err(over());
        }
        if status != 200 {
            return Err(refused("find the collection", status, &route));
        }
        match route
            .pointer("/availability/reason")
            .and_then(Value::as_str)
        {
            Some(why @ ("sync_required" | "access_removed")) => {
                return Err(ControlError::new(
                    "unauthenticated",
                    why,
                    "this app needs to be approved again for this collection",
                ));
            }
            Some(why) => return Err(ControlError::unavailable(why, why.replace('_', " "))),
            None => {}
        }
        let targets = route["targets"].as_array().map_or(&[][..], Vec::as_slice);
        // The hosted replica is listed first and never says it is online; after it,
        // the computers that are.
        let mut tried = None;
        for target in targets {
            if target["relay_collection"].is_string() && target["online"] != json!(true) {
                continue;
            }
            match self.reach(&grant, &token, &route, target, &hello).await {
                Ok(s) => return Ok(s),
                // The first is the one that should have worked.
                Err(e) => tried = tried.or(Some(e)),
            }
        }
        Err(tried.unwrap_or_else(|| {
            ControlError::unavailable(
                "device_offline",
                "no computer that has this collection is online",
            )
        }))
    }

    async fn route(&self, grant: &Grant, token: &str) -> Result<(u16, Value), ControlError> {
        let url = format!(
            "{}/v1/next/collections/{}/route",
            grant.server, grant.collection
        );
        answer(self.http.get(url).bearer_auth(token)).await
    }

    async fn reach(
        &self,
        grant: &Grant,
        token: &str,
        route: &Value,
        target: &Value,
        hello: &ClientRequest,
    ) -> Result<Session, ControlError> {
        let bad = || ControlError::unavailable("control_error", "Connect gave an unusable address");
        let text = |v: &Value, k: &str| v[k].as_str().map(str::to_string).ok_or_else(bad);
        let (grant_id, device) = (text(route, "grant")?, text(target, "device")?);
        let (url, noise_hex) = (text(target, "url")?, text(target, "noise_pk")?);
        let relay = target["relay_collection"].as_str();
        let id = |s: &str| attest::uuid_bytes(s).ok_or_else(bad);
        let prologue = Prologue {
            collection: id(relay.unwrap_or(&grant.collection))?,
            grant: id(&grant_id)?,
            target: id(&device)?,
        };
        let noise_pk: [u8; 32] = hex_decode(&noise_hex)
            .ok()
            .and_then(|k| k.try_into().ok())
            .ok_or_else(bad)?;
        let secret: [u8; 32] = URL_SAFE_NO_PAD
            .decode(&grant.noise_key)
            .ok()
            .and_then(|k| k.try_into().ok())
            .ok_or_else(|| kept(&self.path, "its key is damaged"))?;
        // Tokens travel in the first message: only a server on this machine may be
        // reached in the clear.
        if !url.starts_with("wss://") && !grant.server.starts_with("http://") {
            return Err(bad());
        }
        let auth = relay.map(|collection| PipeAuth {
            token,
            collection,
            grant: &grant_id,
            device: &device,
            noise_pk: &noise_hex,
        });
        let mut carrier = WebSocketCarrier::open(&url, &self.tls, auth).await?;
        if relay.is_none() {
            // The hosted replica reads the grant from the prologue, sent in clear.
            use crate::session::Carrier as _;
            carrier.send(&prologue.to_bytes()).await.map_err(broken)?;
        }
        let opening = ClientSession::open(carrier, &secret, &noise_pk, prologue, hello.clone());
        let (session, response) = tokio::time::timeout(Duration::from_secs(30), opening)
            .await
            .map_err(|_| ControlError::unavailable("unreachable", "the collection did not answer"))?
            .map_err(broken)?;
        match response.problem {
            None => Ok(session),
            Some(p) => Err(ControlError {
                // Only Connect ends a grant. A replica may simply not have heard of it yet.
                code: if p.code == "unauthenticated" {
                    "unavailable".into()
                } else {
                    p.code
                },
                message: p.message,
                reason: p.reason,
            }),
        }
    }
}

/// The operations and file access a manifest declares.
fn asks_for(manifest: &Value) -> Result<(Vec<String>, Option<FileRequest>), ControlError> {
    let catalogue: Value =
        serde_json::from_str(CAPABILITIES).map_err(|e| ControlError::internal(e.to_string()))?;
    let bad = |m: &str| ControlError::invalid("application", format!("this app's manifest: {m}"));
    let list = |v: &Value| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for key in ["required", "optional"] {
            for s in v[key].as_array().into_iter().flatten() {
                out.extend(s.as_str().map(str::to_string));
            }
        }
        out
    };
    let needs = &manifest["requirements"];
    let mut operations: Vec<String> = Vec::new();
    for capability in list(&needs["capabilities"]) {
        let known = catalogue["capabilities"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|c| c["id"] == json!(capability))
            .ok_or_else(|| bad(&format!("unknown capability {capability}")))?;
        for op in known["operations"].as_array().into_iter().flatten() {
            if let Some(op) = op.as_str()
                && !operations.iter().any(|o| o == op)
            {
                operations.push(op.into());
            }
        }
    }
    let files = match &needs["files"] {
        Value::Null => None,
        f => Some(FileRequest {
            actions: list(f),
            scope: serde_json::from_value::<FileScope>(f["scope"].clone())
                .map_err(|_| bad("file scope"))?,
        }),
    };
    Ok((operations, files))
}

fn key() -> Result<(Signer, Vec<u8>), ControlError> {
    Signer::generate().ok_or_else(|| ControlError::internal("make a key"))
}

fn sha256_b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(bytes))
}

fn rfc3339(t: time::OffsetDateTime) -> Result<String, ControlError> {
    t.replace_nanosecond(0)
        .ok()
        .and_then(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .ok_or_else(|| ControlError::internal("this device's clock"))
}

fn http() -> Result<(reqwest::Client, Arc<rustls::ClientConfig>), ControlError> {
    let tls = crate::cloud::tls_config().map_err(|e| ControlError::internal(e.to_string()))?;
    let http = reqwest::Client::builder()
        .use_preconfigured_tls((*tls).clone())
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(format!("mdbase/{}", crate::BINARY_VERSION))
        .build()
        .map_err(|e| ControlError::internal(format!("network: {e}")))?;
    Ok((http, tls))
}

async fn answer(request: reqwest::RequestBuilder) -> Result<(u16, Value), ControlError> {
    let away = |e: reqwest::Error| {
        // The address can carry an ID, and says nothing a person could use.
        ControlError::unavailable("unreachable", format!("mdbase: {}", e.without_url()))
    };
    let r = request.send().await.map_err(away)?;
    let status = r.status().as_u16();
    let body = r.bytes().await.map_err(away)?;
    Ok((status, serde_json::from_slice(&body).unwrap_or_default()))
}

/// OAuth answers `{"error": "code"}`, the rest of Connect `{"error": {"code": …}}`.
fn error_code(v: &Value) -> Option<&str> {
    v["error"].as_str().or_else(|| v["error"]["code"].as_str())
}

fn refused(what: &str, status: u16, body: &Value) -> ControlError {
    let code = error_code(body).unwrap_or("control_error");
    ControlError::unavailable(code, format!("Connect would not {what} ({status} {code})"))
}

fn over() -> ControlError {
    ControlError::new(
        "unauthenticated",
        "access_removed",
        "this app's access ended; approve it again",
    )
}

fn kept(path: &std::path::Path, why: impl std::fmt::Display) -> ControlError {
    ControlError::internal(format!("the approval in {}: {why}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_manifest_asks_for_its_capabilities_operations() {
        let (ops, files) = asks_for(&json!({"requirements": {
            "capabilities": {"contract_version": 2,
                "required": ["collection.read"], "optional": ["records.edit"]},
            "files": {"required": ["read"], "optional": ["replace"], "scope": {"kind": "collection"}},
        }}))
        .unwrap();
        assert!(ops.contains(&"query".to_string()) && ops.contains(&"update".to_string()));
        assert!(!ops.contains(&"delete".to_string()));
        assert_eq!(files.unwrap().actions, ["read", "replace"]);
        assert!(
            asks_for(&json!({"requirements": {"capabilities": {"required": ["everything"]}}}))
                .is_err()
        );
    }

    #[test]
    fn a_damaged_approval_is_an_error_not_a_missing_one() {
        let dir = crate::testutil::TestDir::new("grant");
        let path = dir.path().join("grant.json");
        assert!(Account::load(path.clone()).unwrap().is_none());
        fsutil::write_atomic(&path, b"{\"version\": 9}").unwrap();
        assert!(Account::load(path).is_err());
    }
}
