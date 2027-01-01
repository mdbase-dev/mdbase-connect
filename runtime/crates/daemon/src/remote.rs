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

use mdbn_wire::Wire as _;
use mdbn_wire::cbor::Cbor;
use mdbn_wire::client::{ClientFrame, ClientRequest, ClientResponse, FileChunk, FileView, Problem};
use tokio::task::JoinHandle;
use tokio::time::Instant;

pub(crate) use callback::app_address;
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
/// How long after a session ended a request waits to be let in again. The cloud copy
/// closes every session and starts afresh when a type changes.
const READMIT: Duration = Duration::from_secs(10);
const FIRST_RETRY: Duration = Duration::from_secs(1);
const LAST_RETRY: Duration = Duration::from_secs(30);
/// For this long the next try stays soon: a phone that woke, or came back from the
/// browser that approved the app, has its network again within seconds.
const SOON: Duration = Duration::from_secs(30);
const SOON_RETRY: Duration = Duration::from_secs(2);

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
    /// Since when there has been no session.
    since: Instant,
    next_id: u64,
    /// Until when an end that doesn't admit anyone is taken to be starting afresh.
    readmit: Instant,
    /// How many sessions there have been: a transfer belongs to one.
    pub(crate) sessions: u64,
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
            since: Instant::now(),
            next_id: 0,
            readmit: Instant::now(),
            sessions: 0,
            watching: false,
            trouble: None,
        };
        r.begin();
        r
    }

    /// What the account calls the collection.
    pub(crate) async fn name(&self) -> String {
        self.account.name().await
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
        if self.is_open() {
            self.readmit = Instant::now() + READMIT;
            self.since = Instant::now();
        }
        self.link = Link::Down(Instant::now() + self.retry);
        let longest = if self.since.elapsed() < SOON {
            SOON_RETRY
        } else {
            LAST_RETRY
        };
        self.retry = (self.retry * 2).min(longest);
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
                    self.sessions += 1;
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

    /// The session, once there is one, and the number of its last request. Only an end
    /// that is there but doesn't admit anyone yet is waited for.
    async fn session(&mut self) -> Result<(&mut Session, &mut u64), ControlError> {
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
            if self.is_open() || connected.is_err() {
                break;
            }
            match &self.trouble {
                Some(e)
                    if e.reason.as_deref() == Some("not_admitted")
                        && Instant::now() < self.readmit =>
                {
                    tokio::time::sleep(FIRST_RETRY / 2).await;
                }
                Some(e) => return Err(e.clone()),
                None => break,
            }
        }
        match &mut self.link {
            Link::Open(session) => Ok((session, &mut self.next_id)),
            _ => Err(ControlError::unavailable("connecting", "still connecting")),
        }
    }

    /// One request, answered.
    pub(crate) async fn request(
        &mut self,
        request: ClientRequest,
    ) -> Result<ClientResponse, ControlError> {
        let mut again = false;
        loop {
            let (session, id) = self.session().await?;
            match exchange(session, id, request.clone()).await {
                Ok(r) => return Ok(r),
                Err(why) => {
                    self.lost(why.clone());
                    if why.code == "too_large" || std::mem::replace(&mut again, true) {
                        return Err(why);
                    }
                }
            }
        }
    }

    /// An attachment's bytes, at the revision it has when they start to arrive.
    pub(crate) async fn download(
        &mut self,
        path: &str,
    ) -> Result<(FileView, Vec<u8>), ControlError> {
        let mut again = false;
        loop {
            let (session, id) = self.session().await?;
            match receive(session, id, path).await {
                Ok(r) => return r,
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

/// The next frame, asking a silent end for a sign of life. An error means the session
/// is over.
async fn next(session: &mut Session, deadline: Instant) -> Result<ClientFrame, ControlError> {
    let mut heard = session.carrier().heard();
    let mut asked = false;
    loop {
        match tokio::time::timeout(QUIET, session.recv()).await {
            Ok(Ok(Some(frame))) => return Ok(frame),
            Ok(Ok(None)) => return Err(silent()),
            Ok(Err(e)) => return Err(broken(e)),
            Err(_) => {
                let now = session.carrier().heard();
                if (asked && now == heard) || Instant::now() > deadline {
                    return Err(silent());
                }
                heard = now;
                asked = true;
                session.carrier().ping().await.map_err(broken)?;
            }
        }
    }
}

async fn send(
    session: &mut Session,
    last_id: &mut u64,
    method: &str,
    params: Cbor,
) -> Result<u64, ControlError> {
    *last_id += 1;
    let request = ClientRequest {
        id: *last_id,
        method: method.into(),
        params,
    };
    session
        .send(&ClientFrame::Request(request))
        .await
        .map_err(broken)?;
    Ok(*last_id)
}

/// Send a request and wait for its answer. An error means the session is over.
async fn exchange(
    session: &mut Session,
    last_id: &mut u64,
    request: ClientRequest,
) -> Result<ClientResponse, ControlError> {
    let id = send(session, last_id, &request.method, request.params).await?;
    let deadline = Instant::now() + REQUEST_LIMIT;
    loop {
        match next(session, deadline).await? {
            ClientFrame::Response(r) if r.id == id => return Ok(r),
            _ if Instant::now() > deadline => return Err(silent()),
            _ => {}
        }
    }
}

/// Read a whole attachment. The outer error means the session is over.
async fn receive(
    session: &mut Session,
    last_id: &mut u64,
    path: &str,
) -> Result<Result<(FileView, Vec<u8>), ControlError>, ControlError> {
    let map = |values: [Cbor; 2]| Cbor::Map((0..).map(Cbor::Uint).zip(values).collect());
    let refused = |p: Problem| ControlError {
        code: p.code,
        message: p.message,
        reason: p.reason,
    };
    let unreadable = || ControlError::unavailable("connection_lost", "an unreadable download");
    let target = Cbor::Map(vec![(Cbor::Uint(0), Cbor::Text(path.into()))]);
    let id = send(session, last_id, "read_file", target).await?;
    let mut opened: Option<(u64, FileView)> = None;
    let mut bytes = Vec::new();
    loop {
        // Every part that arrives gives the rest its time again.
        match next(session, Instant::now() + REQUEST_LIMIT).await? {
            ClientFrame::Response(r) if r.id == id => {
                if let Some(p) = r.problem {
                    return Ok(Err(refused(p)));
                }
                let Some(Cbor::Map(m)) = r.result else {
                    return Err(unreadable());
                };
                let [(_, stream), (_, view)] = &m[..] else {
                    return Err(unreadable());
                };
                let (Ok(stream), Ok(view)) = (u64::from_cbor(stream), FileView::from_cbor(view))
                else {
                    return Err(unreadable());
                };
                opened = Some((stream, view));
            }
            ClientFrame::Push(p) if p.kind == "file_chunk" => {
                let c = FileChunk::from_cbor(&p.payload).map_err(|_| unreadable())?;
                // A part of a download that was given up is not ours.
                let Some((_, view)) = opened.take_if(|(s, _)| *s == c.stream) else {
                    continue;
                };
                if c.offset != bytes.len() as u64 {
                    return Err(unreadable());
                }
                bytes.extend_from_slice(&c.bytes.0);
                if c.last {
                    return Ok(Ok((view, bytes)));
                }
                opened = Some((c.stream, view));
                let ack = map([Cbor::Uint(c.stream), Cbor::Uint(bytes.len() as u64)]);
                send(session, last_id, "ack_chunks", ack).await?;
            }
            ClientFrame::Push(p) if p.kind == "file_stream_failed" => {
                let Cbor::Map(m) = &p.payload else {
                    return Err(unreadable());
                };
                if let [_, (_, why)] = &m[..] {
                    let why = Problem::from_cbor(why).map_err(|_| unreadable())?;
                    return Ok(Err(refused(why)));
                }
                return Err(unreadable());
            }
            _ => {}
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
