//! Two approved, independent Noise sessions on a daemon hosting a synced folder.
use super::{HOSTED, cloud_fixture, server_records, uuid};
use crate as daemon;
use crate::noise::Transport;
use futures_util::{SinkExt, StreamExt};
use mdbn_wire::{
    Wire,
    cbor::Cbor,
    client::{
        ClientFrame, ClientRequest, ClientResponse, HelloParams, HelloResult, PublishState, Receipt,
    },
    common::{B16, Text, Version},
    intent::{DocVersion, Document, Op},
};
use std::{
    path::Path,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use tokio_tungstenite::tungstenite::Message;
#[path = "client.rs"]
mod link_client;
use link_client::{Ws, open_link};

struct Client {
    ws: Ws,
    noise: Transport,
    reader: crate::session::FrameReader,
}

impl Client {
    async fn send(&mut self, frame: ClientFrame) {
        for m in crate::session::seal_frame(&mut self.noise, &frame.to_bytes().unwrap()).unwrap() {
            self.ws.send(Message::binary(m)).await.unwrap();
        }
    }
    async fn next(&mut self) -> ClientFrame {
        loop {
            let Message::Binary(m) = self.ws.next().await.unwrap().unwrap() else {
                continue;
            };
            let plain = self.noise.open(&m).unwrap();
            let frames = self.reader.push(&plain).unwrap();
            for bytes in frames {
                let frame = ClientFrame::from_bytes(&bytes).unwrap();
                if !matches!(frame, ClientFrame::Push(_)) {
                    return frame;
                }
            }
        }
    }
    async fn call(&mut self, id: u64, method: &str, params: Cbor) -> Cbor {
        self.send(ClientFrame::Request(ClientRequest {
            id,
            method: method.into(),
            params,
        }))
        .await;
        let ClientFrame::Response(r) = self.next().await else {
            panic!("expected {method} response")
        };
        assert_eq!(id, r.id);
        assert!(r.problem.is_none(), "{method}: {:?}", r.problem);
        r.result.unwrap()
    }
    async fn callback(&mut self, base: &str, target: &str) -> u64 {
        let ClientFrame::Request(r) = self.next().await else {
            panic!("expected fence callback")
        };
        assert_eq!(r.method, "fence_apply");
        let Cbor::Map(fields) = r.params else {
            panic!("fence parameters")
        };
        for (key, hash) in [(1, base), (3, target)] {
            assert!(fields.contains(&(
                Cbor::Uint(key),
                mdbn_wire::hash::sha256(hash.as_bytes()).to_cbor()
            )));
        }
        r.id
    }
    async fn reply(&mut self, id: u64, outcome: u64, buffer: Option<&str>) {
        let mut fields = vec![(Cbor::Uint(0), Cbor::Uint(outcome))];
        if let Some(s) = buffer {
            fields.push((Cbor::Uint(1), Cbor::Text(s.into())))
        }
        self.send(ClientFrame::Response(ClientResponse {
            id,
            result: Some(Cbor::Map(fields)),
            problem: None,
        }))
        .await;
        // A request on the same channel fences delivery of the callback answer.
        if outcome != 2 {
            self.call(60, "get_status", Cbor::Map(vec![])).await;
        }
    }
}

async fn wait_file(path: &Path, expected: &str) {
    for _ in 0..200 {
        if std::fs::read_to_string(path).unwrap() == expected {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(std::fs::read_to_string(path).unwrap(), expected);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn editor_fence_over_two_daemon_link_sessions() {
    let dir = crate::testutil::TestDir::new("fence");
    let files = crate::testutil::TestDir::new("vault");
    let fixture = cloud_fixture(&dir, &files).await;
    let d = &fixture.d;
    let _ = d.self_weak.set(Arc::downgrade(d));
    fixture.connect.enrolments.store(1, Ordering::SeqCst);
    let root = files.path().join("desktop");
    std::fs::create_dir(&root).unwrap();
    fixture.download(&root, false).await;
    let link: serde_json::Value =
        serde_json::from_slice(&std::fs::read(d.profile.local_link_file()).unwrap()).unwrap();
    let port = link["port"].as_u64().unwrap() as u16;
    let token = crate::secrets::hex_decode(link["token"].as_str().unwrap()).unwrap();
    let pk = crate::secrets::hex_decode(&d.identity.get().unwrap().public().noise_pk)
        .unwrap()
        .try_into()
        .unwrap();
    let prologue = crate::pipes::prologue(&uuid(HOSTED), &[0; 16], &[0; 16]);
    let session = || async {
        let hello = HelloParams {
            versions: vec![Version { major: 1, minor: 0 }],
            client_name: "fence test".into(),
            client_version: "1".into(),
            features: Some(vec!["fence".into()]),
            timezone: None,
        };
        let (r, ws, noise) = open_link(port, &prologue, &pk, &token, &[7; 32], &hello).await;
        assert!(r.problem.is_none(), "{:?}", r.problem);
        assert!(
            HelloResult::from_cbor(&r.result.unwrap())
                .unwrap()
                .features
                .contains(&"fence".into())
        );
        Client {
            ws,
            noise,
            reader: Default::default(),
        }
    };
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut editor = session().await;
        let mut writer = session().await;
        for (i, (rid, path, base)) in server_records()[..3].iter().copied().enumerate() {
            let path_on_disk = root.join(path);
            let report = Cbor::Map(vec![(
                Cbor::Uint(0),
                Cbor::Array(vec![Cbor::Map(vec![
                    (Cbor::Uint(0), Cbor::Text(path.into())),
                    (Cbor::Uint(1), Cbor::Bool(false)),
                    (
                        Cbor::Uint(2),
                        mdbn_wire::hash::sha256(base.as_bytes()).to_cbor(),
                    ),
                ])]),
            )]);
            editor.call(10, "fence_report", report).await;
            let target = format!("---\nstatus: done\n---\n{base}");
            let v = |s: &str| {
                Some(DocVersion {
                    path: path.into(),
                    doc: Text::Inline(s.into()),
                })
            };
            let change = Op::Document(Document {
                id: B16(uuid(rid)),
                base: v(base),
                new: v(&target),
                if_revision: None,
            });
            let result = writer
                .call(
                    20,
                    "submit",
                    Cbor::Map(vec![(Cbor::Uint(0), vec![change].to_cbor())]),
                )
                .await;
            let receipts = Vec::<Receipt>::from_cbor(&result).unwrap();
            let receipt = &receipts[0];
            assert_eq!(receipt.published, Some(PublishState::Publishing));
            let cb = editor.callback(base, &target).await;
            assert_eq!(std::fs::read_to_string(&path_on_disk).unwrap(), base);
            match i {
                0 => {
                    editor.reply(cb, 0, None).await;
                    assert_eq!(std::fs::read_to_string(&path_on_disk).unwrap(), base);
                    std::fs::write(&path_on_disk, &target).unwrap();
                }
                1 => {
                    let typed = format!("{base} typing");
                    editor.reply(cb, 2, Some(&typed)).await;
                    let merged = format!("{target} typing");
                    let retry = editor.callback(&typed, &merged).await;
                    assert_eq!(std::fs::read_to_string(&path_on_disk).unwrap(), base);
                    editor.reply(retry, 0, None).await;
                    std::fs::write(&path_on_disk, &merged).unwrap();
                }
                _ => {
                    editor.reply(cb, 1, None).await;
                    wait_file(&path_on_disk, &target).await;
                }
            }
            loop {
                let params = Cbor::Map(vec![(Cbor::Uint(0), receipt.mutation.to_cbor())]);
                let updated =
                    Receipt::from_cbor(&writer.call(30, "receipt", params).await).unwrap();
                match updated.published {
                    Some(PublishState::Published) => break,
                    Some(PublishState::Publishing) => {
                        tokio::time::sleep(Duration::from_millis(20)).await
                    }
                    state => panic!("unexpected publication: {state:?}"),
                }
            }
        }
    })
    .await
    .expect("link scenario completed");
    fixture.stop().await;
}
