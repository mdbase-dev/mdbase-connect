//! Noise messages over a WebSocket: one per binary message to the hosted replica,
//! `u32be(length) ‖ message` through the relay.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::control::ControlError;
use crate::noise::MAX_MESSAGE;
use crate::session::{BoxFuture, Carrier, SessionError};

const OPEN_LIMIT: Duration = Duration::from_secs(15);

/// What the relay's first message says, before it carries anything.
pub(super) struct PipeAuth<'a> {
    pub token: &'a str,
    pub collection: &'a str,
    pub grant: &'a str,
    pub device: &'a str,
    pub noise_pk: &'a str,
}

/// One WebSocket to a replica.
pub(crate) struct WebSocketCarrier {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    /// Through the relay: messages carry their length and may arrive cut anywhere.
    piped: bool,
    buf: Vec<u8>,
    heard: Instant,
    ended: Option<ControlError>,
}

impl WebSocketCarrier {
    /// Connect to `url`; with `auth`, through the relay's pipe.
    pub(super) async fn open(
        url: &str,
        tls: &std::sync::Arc<rustls::ClientConfig>,
        auth: Option<PipeAuth<'_>>,
    ) -> Result<WebSocketCarrier, ControlError> {
        let connect = tokio_tungstenite::connect_async_tls_with_config(
            url,
            None,
            true,
            Some(tokio_tungstenite::Connector::Rustls(tls.clone())),
        );
        let (ws, _) = tokio::time::timeout(OPEN_LIMIT, connect)
            .await
            .map_err(|_| ControlError::unavailable("unreachable", "connecting took too long"))?
            .map_err(|e| ControlError::unavailable("unreachable", format!("connect: {e}")))?;
        let mut c = WebSocketCarrier {
            ws,
            piped: auth.is_some(),
            buf: Vec::new(),
            heard: Instant::now(),
            ended: None,
        };
        if let Some(a) = auth {
            let first = json!({
                "type": "pipe_auth",
                "access_token": a.token,
                "collection": a.collection,
                "grant": a.grant,
                "device": a.device,
                "device_noise_pk": a.noise_pk,
            });
            c.put(Message::text(first.to_string()))
                .await
                .map_err(super::broken)?;
            tokio::time::timeout(OPEN_LIMIT, c.admitted())
                .await
                .map_err(|_| {
                    ControlError::unavailable("unreachable", "the relay did not answer")
                })??;
        }
        Ok(c)
    }

    /// Wait for the relay to open the pipe.
    async fn admitted(&mut self) -> Result<(), ControlError> {
        loop {
            match self.next().await.map_err(super::broken)? {
                Message::Text(t) if kind(&t).as_deref() == Some("pipe_opened") => {
                    return Ok(());
                }
                _ => {}
            }
        }
    }

    /// The next message that is not a close; that is an error saying why.
    async fn next(&mut self) -> Result<Message, SessionError> {
        let m = match self.ws.next().await {
            None | Some(Err(WsError::ConnectionClosed | WsError::AlreadyClosed)) => {
                return Err(self.ended());
            }
            Some(Err(e)) => return Err(SessionError::Io(std::io::Error::other(e))),
            Some(Ok(m)) => m,
        };
        self.heard = Instant::now();
        match &m {
            Message::Close(c) => {
                let (code, reason) = c
                    .as_ref()
                    .map_or((0, ""), |c| (u16::from(c.code), c.reason.as_str()));
                self.ended.get_or_insert_with(|| refusal(code, reason));
                Err(self.ended())
            }
            Message::Text(t) if kind(t).as_deref() == Some("pipe_close") => {
                let v: Value = serde_json::from_str(t).unwrap_or_default();
                let reason = v["reason"].as_str().unwrap_or_default();
                self.ended = Some(refusal(4000, reason));
                Err(self.ended())
            }
            _ => Ok(m),
        }
    }

    /// When anything last arrived.
    pub(super) fn heard(&self) -> Instant {
        self.heard
    }

    /// Ask the other end for a sign of life.
    pub(super) async fn ping(&mut self) -> Result<(), SessionError> {
        self.put(Message::Ping(Default::default())).await
    }

    async fn put(&mut self, m: Message) -> Result<(), SessionError> {
        self.ws
            .send(m)
            .await
            .map_err(|e| SessionError::Io(std::io::Error::other(e)))
    }

    /// Why the other end closed.
    fn ended(&self) -> SessionError {
        SessionError::Closed(Box::new(self.ended.clone().unwrap_or_else(|| {
            ControlError::unavailable("connection_lost", "the connection was closed")
        })))
    }

    /// A whole message from what a pipe has delivered so far.
    fn take(&mut self) -> Result<Option<Vec<u8>>, SessionError> {
        let Some(head) = self.buf.first_chunk::<4>() else {
            return Ok(None);
        };
        let n = u32::from_be_bytes(*head) as usize;
        if n > MAX_MESSAGE {
            return Err(SessionError::Protocol("message too large"));
        }
        if self.buf.len() < 4 + n {
            return Ok(None);
        }
        let m = self.buf[4..4 + n].to_vec();
        self.buf.drain(..4 + n);
        Ok(Some(m))
    }
}

impl Carrier for WebSocketCarrier {
    fn recv(&mut self) -> BoxFuture<'_, Result<Option<Vec<u8>>, SessionError>> {
        Box::pin(async move {
            loop {
                if let Some(m) = self.take()? {
                    return Ok(Some(m));
                }
                match self.next().await? {
                    Message::Binary(b) if self.piped => self.buf.extend_from_slice(&b),
                    Message::Binary(b) => return Ok(Some(b.to_vec())),
                    _ => {}
                }
            }
        })
    }

    fn send<'a>(&'a mut self, msg: &'a [u8]) -> BoxFuture<'a, Result<(), SessionError>> {
        Box::pin(async move {
            let mut out = Vec::with_capacity(4 + msg.len());
            if self.piped {
                out.extend_from_slice(&(msg.len() as u32).to_be_bytes());
            }
            out.extend_from_slice(msg);
            self.put(Message::binary(out)).await
        })
    }

    fn close(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let _ = self.ws.close(None).await;
        })
    }
}

fn kind(text: &str) -> Option<String> {
    let v: Value = serde_json::from_str(text).ok()?;
    v["type"].as_str().map(str::to_string)
}

/// What a close means (the relay's codes and reasons, as the SDK reads them, and the
/// hosted replica's 1008). None of them ends an approval: Connect is asked before every
/// connection, and says so itself when access is over.
fn refusal(code: u16, reason: &str) -> ControlError {
    // The hosted replica reads no message above 1 MiB.
    if (code, reason) == (1008, "frame") {
        return ControlError {
            code: "too_large".into(),
            message: "this is more than the cloud copy takes from an app at once".into(),
            reason: None,
        };
    }
    let (why, message) = match (code, reason) {
        // Also what a replica says until it has heard of a new grant.
        (_, "grant_inactive" | "grant_revoked" | "unknown_grant") | (1008, _) => (
            "not_admitted",
            "the collection does not admit this app at the moment",
        ),
        (_, "grant_revoked_on_device") => (
            "grant_revoked_on_device",
            "this app's access was removed on the computer that has the collection",
        ),
        (_, "grant_pending_approval") => (
            "approval_required",
            "approve this app on the computer that has the collection",
        ),
        (4404, _) | (_, "connector_offline" | "not_served") => (
            "device_offline",
            "no computer that has this collection is online",
        ),
        (4401, _) | (_, "unauthenticated" | "token_expired") => ("token_expired", "token expired"),
        (_, "device_key_mismatch" | "device_mismatch") => {
            ("device_key_mismatch", "device key mismatch")
        }
        (4429, _) | (_, "connector_busy") => ("busy", "busy"),
        // Anything else the peer wrote is not repeated: it is not ours to vouch for.
        _ => {
            return ControlError::unavailable(
                "connection_lost",
                format!("the connection was closed ({code})"),
            );
        }
    };
    ControlError::unavailable(why, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_close_ends_the_approval_or_repeats_the_peers_words() {
        for (code, reason, why) in [
            (4403, "grant_inactive", "not_admitted"),
            (1008, "secret text", "not_admitted"),
            (4403, "grant_pending_approval", "approval_required"),
            (4404, "connector_offline", "device_offline"),
            (4401, "", "token_expired"),
            (1006, "secret text", "connection_lost"),
        ] {
            let e = refusal(code, reason);
            assert_eq!(e.code, "unavailable", "{code} {reason}");
            assert_eq!(e.reason.as_deref(), Some(why));
            assert!(!e.message.contains("secret"));
        }
    }
}
