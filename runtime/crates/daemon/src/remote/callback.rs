//! Where the browser brings the answer back: one page on this device's loopback
//! address, open only while an approval is waited for (RFC 8252 §7.3).
//!
//! Any program on this device can call it. What it accepts has to carry the state of
//! the request that is waiting, and the code it brings is worth nothing without that
//! request's PKCE verifier.

use std::sync::Arc;
use std::time::Duration;

use reqwest::Url;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

use crate::control::ControlError;

/// The longest request line and headers read; a browser's fit easily.
const MOST: usize = 16 * 1024;
/// Browsers open connections ahead of need and may never use them.
const PATIENCE: Duration = Duration::from_secs(10);

pub(super) struct Callback {
    listener: TcpListener,
    path: String,
    /// What opens the app again.
    back: Option<String>,
}

/// An address of an app's own. Nothing a browser shows or runs itself, and nothing that
/// could end the attribute it is written into.
pub(crate) fn app_address(text: &str) -> Result<String, String> {
    let own = |u: &Url| {
        ![
            "http",
            "https",
            "file",
            "data",
            "blob",
            "javascript",
            "about",
            "view-source",
        ]
        .contains(&u.scheme())
    };
    let plain = |c: char| c.is_ascii_alphanumeric() || "-._~:/?=#".contains(c);
    match Url::parse(text) {
        Ok(u) if own(&u) && text.chars().all(plain) => Ok(text.into()),
        _ => Err("an address that opens an app, such as my-app://back".into()),
    }
}

impl Callback {
    /// Listen where `redirect` points, which has to be on this device.
    pub(super) async fn listen(
        redirect: &str,
        back: Option<String>,
    ) -> Result<Callback, ControlError> {
        let url = Url::parse(redirect)
            .ok()
            .filter(|u| u.scheme() == "http" && u.host_str() == Some("127.0.0.1"))
            .ok_or_else(|| {
                ControlError::invalid(
                    "application",
                    "this app's manifest: the first redirect has to be http://127.0.0.1",
                )
            })?;
        let port = url.port_or_known_default().unwrap_or(80);
        let listener = TcpListener::bind(("127.0.0.1", port)).await.map_err(|e| {
            ControlError::unavailable("callback_busy", format!("listen on port {port}: {e}"))
        })?;
        Ok(Callback {
            listener,
            path: url.path().into(),
            back,
        })
    }

    /// The code the browser brings for the request with this `state`.
    pub(super) async fn code(self, state: &str) -> Result<String, ControlError> {
        let (tx, mut rx) = mpsc::channel(1);
        let expected = Arc::new((self.path, state.to_string(), self.back));
        loop {
            tokio::select! {
                Some(answer) = rx.recv() => return answer,
                Ok((stream, _)) = self.listener.accept() => {
                    let (tx, expected) = (tx.clone(), expected.clone());
                    tokio::spawn(async move {
                        let visit = visit(stream, &expected.0, &expected.1, expected.2.as_deref());
                        if let Ok(Some(answer)) = tokio::time::timeout(PATIENCE, visit).await {
                            let _ = tx.send(answer).await;
                        }
                    });
                }
            }
        }
    }
}

/// Answer one request; the outcome if it was the one waited for.
async fn visit(
    mut stream: TcpStream,
    path: &str,
    state: &str,
    back: Option<&str>,
) -> Option<Result<String, ControlError>> {
    let mut head = Vec::new();
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        if head.len() > MOST || stream.read_buf(&mut head).await.ok()? == 0 {
            return None;
        }
    }
    let outcome = outcome(&String::from_utf8_lossy(&head), path, state);
    let (status, text) = match &outcome {
        Some(Ok(_)) => ("200 OK", "You can close this page and go back to the app."),
        Some(Err(_)) => (
            "200 OK",
            "Access was not approved. You can close this page.",
        ),
        None => ("404 Not Found", "There is nothing here."),
    };
    let back = back
        .filter(|_| outcome.is_some())
        .map_or(String::new(), |to| {
            format!(
                "<meta http-equiv=refresh content=\"0;url={to}\"><p><a href=\"{to}\" style=\"\
             display:inline-block;padding:.6em 1em;border:1px solid;border-radius:.5em;\
             color:inherit;text-decoration:none\">Back to the app</a>"
            )
        });
    let page = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\">\
         <title>mdbase</title><body style=\"font:18px system-ui;margin:20vh auto;max-width:24em;\
         padding:0 1em\"><p>{text}{back}"
    );
    // The address holds the code, so nothing may keep it.
    let answer = format!(
        "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\n\
         cache-control: no-store\r\nreferrer-policy: no-referrer\r\nconnection: close\r\n\r\n{page}",
        page.len()
    );
    // The answer counts even if the browser has already gone.
    let _ = stream.write_all(answer.as_bytes()).await;
    let _ = stream.shutdown().await;
    outcome
}

fn outcome(head: &str, path: &str, state: &str) -> Option<Result<String, ControlError>> {
    let target = head.strip_prefix("GET ")?.split(' ').next()?;
    let (at, query) = target.split_once('?')?;
    let field = |name: &str| {
        form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    if at != path || field("state")? != state {
        return None;
    }
    if field("error").is_some() {
        return Some(Err(ControlError::new(
            "forbidden",
            "access_denied",
            "access was not approved",
        )));
    }
    field("code").map(Ok)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_waiting_requests_answer_counts() {
        let get = |t: &str| outcome(&format!("GET {t} HTTP/1.1\r\n\r\n"), "/approved", "s1");
        assert_eq!(
            get("/approved?code=a%2Bb&state=s1&iss=x").unwrap().unwrap(),
            "a+b"
        );
        assert!(
            get("/approved?error=access_denied&state=s1")
                .unwrap()
                .is_err()
        );
        for t in [
            "/approved?code=a&state=s2",
            "/approved?code=a",
            "/favicon.ico",
            "/x?code=a&state=s1",
            "/approved?state=s1",
        ] {
            assert!(get(t).is_none(), "{t}");
        }
    }

    #[test]
    fn only_an_apps_own_address_is_gone_back_to() {
        assert!(app_address("my-app://back").is_ok() && app_address("dev.example:back").is_ok());
        for t in [
            "https://example.com",
            "javascript:alert",
            "data:text",
            "x://a\"b",
            "x://a b",
            "back",
        ] {
            assert!(app_address(t).is_err(), "{t}");
        }
    }

    #[tokio::test]
    async fn an_idle_connection_does_not_hold_up_the_answer() {
        assert!(
            Callback::listen("https://example.com/approved", None)
                .await
                .is_err()
        );
        assert!(
            Callback::listen("http://localhost:1/approved", None)
                .await
                .is_err()
        );
        let callback = Callback {
            listener: TcpListener::bind("127.0.0.1:0").await.unwrap(),
            path: "/approved".into(),
            back: Some("my-app://back".into()),
        };
        let at = callback.listener.local_addr().unwrap();
        let waiting = tokio::spawn(async move { callback.code("s1").await });
        let _idle = TcpStream::connect(at).await.unwrap();
        let mut said = Vec::new();
        for target in [
            "/approved?code=no&state=other",
            "/approved?code=yes&state=s1",
        ] {
            let mut s = TcpStream::connect(at).await.unwrap();
            s.write_all(format!("GET {target} HTTP/1.1\r\nhost: x\r\n\r\n").as_bytes())
                .await
                .unwrap();
            let mut text = String::new();
            s.read_to_string(&mut text).await.unwrap();
            said.push(text);
        }
        assert!(said[0].starts_with("HTTP/1.1 404") && said[1].starts_with("HTTP/1.1 200"));
        assert!(!said[0].contains("my-app:") && said[1].contains("href=\"my-app://back\""));
        assert_eq!(waiting.await.unwrap().unwrap(), "yes");
    }
}
