//! A collection reached over the network, with no copy of it here.
//!
//! This is the thin client of `replica-client-api.md` §12.3: the control plane says
//! which replicas serve the collection (the hosted one for a cloud copy, the person's
//! own computers for a Private collection), and a Noise session to one of them carries
//! the same frames as local IPC. [`grant`] holds what the person approved.
//!
//! [`Remote`] keeps one session open. A session that ends is replaced, and a request
//! it took down is sent once more: reads repeat safely, and a write carries its
//! mutation ID, which the replica applies once.

mod callback;
mod carrier;
mod grant;

use std::sync::Arc;
use std::time::Duration;

use mdbn_wire::client::{ClientFrame, ClientRequest, ClientResponse};
use tokio::task::JoinHandle;
use tokio::time::Instant;

pub(crate) use carrier::WebSocketCarrier;
pub(crate) use grant::{Account, Approval};

use crate::control::ControlError;
use crate::session::{ClientSession, SessionError};

type Session = ClientSession<WebSocketCarrier>;

/// How long a request waits for a connection that is being made.
const CONNECT_WAIT: Duration = Duration::from_secs(20);
/// Silence after which the other end is asked for a sign of life, and after which a
/// session that gave none is over. A tablet that slept finds out this way.
const QUIET: Duration = Duration::from_secs(10);
/// The same while nothing is being asked.
const IDLE_QUIET: Duration = Duration::from_secs(45);
/// The longest one request may take while the other end stays alive.
const REQUEST_LIMIT: Duration = Duration::from_secs(120);
const FIRST_RETRY: Duration = Duration::from_secs(1);
const LAST_RETRY: Duration = Duration::from_secs(30);

enum Link {
    Open(Box<Session>),
    Opening(JoinHandle<Result<Session, ControlError>>),
    /// Waiting to try again.
    Down(Instant),
}

/// One collection over the network.
pub(crate) struct Remote {
    account: Arc<Account>,
    hello: ClientRequest,
    link: Link,
    retry: Duration,
    next_id: u64,
    /// Whether this session was asked to say when the collection changes.
    pub(crate) watching: bool,
    /// Why there is no session, until there is one.
    pub(crate) trouble: Option<ControlError>,
}

impl Remote {
    /// Start connecting.
    pub(crate) fn new(account: Account, hello: ClientRequest) -> Remote {
        let mut r = Remote {
            account: Arc::new(account),
            hello,
            link: Link::Down(Instant::now()),
            retry: FIRST_RETRY,
            next_id: 0,
            watching: false,
            trouble: None,
        };
        r.begin();
        r
    }

    /// Whether requests have somewhere to go now.
    pub(crate) fn is_open(&self) -> bool {
        matches!(self.link, Link::Open(_))
    }

    /// Whether only the person can bring the connection back, by approving again.
    pub(crate) fn is_over(&self) -> bool {
        self.trouble
            .as_ref()
            .is_some_and(|e| e.code == "unauthenticated")
    }

    fn begin(&mut self) {
        let (account, hello) = (self.account.clone(), self.hello.clone());
        // Its own task, so that a caller who stops waiting never cuts a token refresh
        // in half: the old token is spent as soon as the server answers.
        self.link = Link::Opening(tokio::spawn(async move { account.open(hello).await }));
    }

    fn lost(&mut self, why: ControlError) {
        self.watching = false;
        self.link = Link::Down(Instant::now() + self.retry);
        self.retry = (self.retry * 2).min(LAST_RETRY);
        self.trouble = Some(why);
    }

    /// Take the connection one step further: finish opening it, or start again when
    /// it is time to. Safe to drop at any point.
    async fn advance(&mut self) {
        match &mut self.link {
            Link::Open(_) => {}
            Link::Down(at) => {
                if self
                    .trouble
                    .as_ref()
                    .is_some_and(|e| e.code == "unauthenticated")
                {
                    return std::future::pending().await;
                }
                tokio::time::sleep_until(*at).await;
                self.begin();
            }
            Link::Opening(task) => match task.await {
                Ok(Ok(s)) => {
                    self.link = Link::Open(Box::new(s));
                    self.retry = FIRST_RETRY;
                    self.trouble = None;
                }
                Ok(Err(e)) => self.lost(e),
                Err(e) => self.lost(ControlError::internal(format!("connect: {e}"))),
            },
        }
    }

    /// Wait until something may have changed: the collection, or the connection.
    /// Safe to drop at any point.
    pub(crate) async fn idle(&mut self) {
        let Link::Open(session) = &mut self.link else {
            return self.advance().await;
        };
        let mut asked = false;
        let why = loop {
            match tokio::time::timeout(IDLE_QUIET, session.recv()).await {
                Ok(Ok(Some(ClientFrame::Push(p)))) if p.kind == "changes" => return,
                Ok(Ok(Some(_))) => asked = false,
                Ok(Ok(None)) => break silent(),
                Ok(Err(e)) => break broken(e),
                Err(_) if asked => break silent(),
                Err(_) => {
                    if let Err(e) = session.carrier().ping().await {
                        break broken(e);
                    }
                    asked = true;
                }
            }
        };
        self.lost(why);
        self.link = Link::Down(Instant::now());
    }

    /// One request, answered.
    pub(crate) async fn request(
        &mut self,
        request: ClientRequest,
    ) -> Result<ClientResponse, ControlError> {
        let mut again = false;
        loop {
            // A person is waiting, so a pause before the next try ends now.
            if let Link::Down(_) = self.link
                && !self.is_over()
            {
                self.begin();
            }
            let connected = tokio::time::timeout(CONNECT_WAIT, async {
                while let Link::Opening(_) = self.link {
                    self.advance().await;
                }
            })
            .await;
            let Link::Open(session) = &mut self.link else {
                return Err(match (connected, &self.trouble) {
                    (Ok(()), Some(e)) => e.clone(),
                    _ => ControlError::unavailable("connecting", "still connecting"),
                });
            };
            self.next_id += 1;
            let request = ClientRequest {
                id: self.next_id,
                ..request.clone()
            };
            match exchange(session, request).await {
                Ok(r) => return Ok(r),
                Err(why) => {
                    self.lost(why.clone());
                    if std::mem::replace(&mut again, true) {
                        return Err(why);
                    }
                }
            }
        }
    }
}

/// Send a request and wait for its answer. An error means the session is over.
async fn exchange(
    session: &mut Session,
    request: ClientRequest,
) -> Result<ClientResponse, ControlError> {
    let id = request.id;
    session
        .send(&ClientFrame::Request(request))
        .await
        .map_err(broken)?;
    let deadline = Instant::now() + REQUEST_LIMIT;
    let mut heard = session.carrier().heard();
    let mut asked = false;
    loop {
        match tokio::time::timeout(QUIET, session.recv()).await {
            Ok(Ok(Some(ClientFrame::Response(r)))) if r.id == id => return Ok(r),
            Ok(Ok(Some(_))) => {}
            Ok(Ok(None)) => return Err(silent()),
            Ok(Err(e)) => return Err(broken(e)),
            Err(_) => {
                let now = session.carrier().heard();
                if asked && now == heard {
                    return Err(silent());
                }
                heard = now;
                asked = true;
                session.carrier().ping().await.map_err(broken)?;
            }
        }
        if Instant::now() > deadline {
            return Err(silent());
        }
    }
}

fn broken(e: SessionError) -> ControlError {
    match e {
        SessionError::Closed(why) => *why,
        e => ControlError::unavailable("connection_lost", e.to_string()),
    }
}

fn silent() -> ControlError {
    ControlError::unavailable("connection_lost", "the other end stopped answering")
}

/// A UUID of version 4, as Connect asks for in places.
fn uuid_v4() -> Result<[u8; 16], ControlError> {
    let mut b: [u8; 16] = random()?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    Ok(b)
}

fn random<const N: usize>() -> Result<[u8; N], ControlError> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(|e| ControlError::internal(format!("random bytes: {e}")))?;
    Ok(b)
}
