//! Real localhost WebSocket and Noise client for the daemon link tests.
use super::daemon;
use futures_util::{SinkExt, StreamExt};
use mdbn_wire::{
    Wire,
    cbor::Cbor,
    client::{ClientFrame, HelloParams},
};
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

pub(super) async fn ws(
    port: u16,
    origin: Option<&str>,
) -> Result<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    u16,
> {
    let mut req = format!("ws://127.0.0.1:{port}/v1/plugin")
        .into_client_request()
        .unwrap();
    if let Some(o) = origin {
        req.headers_mut().insert("origin", o.parse().unwrap());
    }
    match tokio_tungstenite::connect_async(req).await {
        Ok((s, _)) => Ok(s),
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => Err(r.status().as_u16()),
        Err(e) => panic!("{e}"),
    }
}

pub(super) type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// One link session: the hello response and, when accepted, the transport.
pub(super) async fn open_link(
    port: u16,
    prologue: &[u8],
    noise_pk: &[u8; 32],
    token: &[u8],
    static_sk: &[u8; 32],
    hello: &HelloParams,
) -> (
    mdbn_wire::client::ClientResponse,
    Ws,
    daemon::noise::Transport,
) {
    let mut s = ws(port, Some("app://obsidian.md")).await.unwrap();
    s.send(Message::binary(prologue.to_vec())).await.unwrap();
    let mut ini = daemon::noise::Initiator::new(static_sk, noise_pk, prologue);
    let m1 = ini
        .write_message_1(&[9; 32], &link_payload(token, hello.to_cbor()))
        .unwrap();
    s.send(Message::binary(m1)).await.unwrap();
    let m2 = match s.next().await.unwrap().unwrap() {
        Message::Binary(b) => b,
        other => panic!("{other:?}"),
    };
    let (resp, t) = ini.read_message_2(&m2).unwrap();
    match ClientFrame::from_bytes(&resp).unwrap() {
        ClientFrame::Response(r) => (r, s, t),
        other => panic!("{other:?}"),
    }
}

pub(super) fn link_payload(token: &[u8], params: Cbor) -> Vec<u8> {
    mdbn_wire::cbor::encode(&Cbor::Map(vec![
        (Cbor::Uint(0), Cbor::Bytes(token.to_vec())),
        (Cbor::Uint(1), params),
    ]))
    .unwrap()
}
