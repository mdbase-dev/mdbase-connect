//! Attachments of a collection over the network, moved between it and a file here.
//!
//! The bytes stay out of the JSON lines: the program that asks names a file of its
//! own to read or write. A folder on this device has its attachments in it, so these
//! are only for a collection that is somewhere else.

use mdbn_wire::client::{FileView, OpenUploadParams, OpenUploadResult, UploadChunkParams};
use mdbn_wire::common::Bytes;
use sha2::{Digest, Sha256};

use super::*;

/// The replica takes one transfer at a time, from whichever app.
const BUSY: &str = "hosted_chunk_busy";
const BUSY_WAIT: Duration = Duration::from_secs(60);
/// How long a stored attachment may take to be confirmed.
const CONFIRM_MS: u64 = 60_000;

pub(super) fn file_json(f: &FileView) -> Value {
    json!({
        "id": uuid_string(&f.id.0),
        "path": f.path,
        "size": f.size,
        "revision": hex(&f.digest.0),
        "mtime": f.mtime,
        "media_type": f.media_type,
    })
}

pub(super) async fn view(t: &mut Transport, path: &str) -> Result<FileView, ClientError> {
    let p = params(vec![Cbor::Text(path.into())]);
    Ok(decode(&t.call(Method::GetFile, p).await?)?)
}

/// Every attachment, or those in one folder.
pub(super) async fn list(t: &mut Transport, folder: Option<String>) -> Result<Value, ClientError> {
    let mut out = Vec::new();
    let mut cursor = Cbor::Null;
    loop {
        let folder = folder.clone().map_or(Cbor::Null, Cbor::Text);
        let p = params(vec![folder, Cbor::Null, cursor, Cbor::Uint(500)]);
        let r = t.call(Method::ListFiles, p).await?;
        if let Some(Cbor::Array(rows)) = field(&r, 0) {
            for row in rows {
                out.push(file_json(&decode(row)?));
            }
        }
        match text(&r, 1) {
            Some(c) => cursor = Cbor::Text(c),
            None => return Ok(out.into()),
        }
    }
}

/// Write the attachment at `path` to the local file `to`.
pub(super) async fn get(t: &mut Transport, path: &str, to: &Path) -> Result<Value, ClientError> {
    let (file, bytes) = remote(t)?.download(path).await?;
    if Sha256::digest(&bytes).as_slice() != file.digest.0 {
        return Err(ControlError::internal(format!("{path} arrived damaged")).into());
    }
    crate::fsutil::write_atomic(to, &bytes).map_err(ClientError::Io)?;
    Ok(file_json(&file))
}

/// Store the local file `from` at `path`: a new attachment, or with `if_revision` the
/// next content of the one that is there. Sent again with the same `mutation` it is
/// the same write. With `soon` it isn't waited for: the replica has the bytes.
pub(super) async fn put(
    t: &mut Transport,
    path: &str,
    from: &Path,
    if_revision: Option<String>,
    soon: bool,
    mutation: Option<B16>,
) -> Result<Value, ClientError> {
    remote(t)?;
    let bytes = std::fs::read(from).map_err(ClientError::Io)?;
    let again = mutation.is_some();
    let now = mdbn_local_host::host::now_ms();
    let mutation =
        mutation.unwrap_or_else(|| B16(mdbn_local_host::host::uuid_v7(now, &mut OsEntropy)));
    if !again || !taken(t, mutation).await? {
        let if_revision = revision(if_revision)?;
        let open = OpenUploadParams {
            transfer: mutation,
            path: path.into(),
            size: bytes.len() as u64,
            digest: Some(B32(Sha256::digest(&bytes).into())),
            file_id: match if_revision {
                Some(_) => Some(view(t, path).await?.id),
                None => None,
            },
            if_revision,
            mutation_id: Some(mutation),
        };
        send(t, &open, &bytes).await?;
    }
    let (method, p) = if soon {
        (Method::Receipt, params(vec![mutation.to_cbor()]))
    } else {
        let p = vec![mutation.to_cbor(), Cbor::Uint(CONFIRM_MS)];
        (Method::Await, params(p))
    };
    let receipt: Receipt = decode(&t.call(method, p).await?)?;
    match (receipt.state, &receipt.problem) {
        (ReceiptState::Confirmed, _) => Ok(file_json(&view(t, path).await?)),
        (_, Some(p)) => Err(problem(p).into()),
        _ if soon => Ok(json!({"pending": true})),
        _ => Err(ControlError::unavailable(
            "outcome_unknown",
            "the attachment is not confirmed yet; send it again with the same mutation",
        )
        .into()),
    }
}

/// Whether the replica already has this mutation.
async fn taken(t: &mut Transport, mutation: B16) -> Result<bool, ClientError> {
    match t
        .call(Method::Receipt, params(vec![mutation.to_cbor()]))
        .await
    {
        Ok(_) => Ok(true),
        Err(ClientError::Remote(e)) if e.code == "not_found" => Ok(false),
        Err(e) => Err(e),
    }
}

/// Send the bytes until the replica has captured them.
async fn send(t: &mut Transport, open: &OpenUploadParams, bytes: &[u8]) -> Result<(), ClientError> {
    let give_up = tokio::time::Instant::now() + BUSY_WAIT;
    loop {
        let session = remote(t)?.sessions;
        let e = match send_once(t, open, bytes).await {
            Ok(()) => return Ok(()),
            Err(e) => e,
        };
        let busy = matches!(&e, ClientError::Remote(e) if e.reason.as_deref() == Some(BUSY));
        // A transfer belongs to its session: on the next one it is opened again, and
        // goes on from what arrived. The replica may still be holding the old one.
        let moved = remote(t)?.sessions != session;
        let too_large = matches!(&e, ClientError::Remote(e) if e.code == "too_large");
        if too_large || !(busy || moved) || tokio::time::Instant::now() > give_up {
            return Err(e);
        }
        if moved && taken(t, open.transfer).await? {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

async fn send_once(
    t: &mut Transport,
    open: &OpenUploadParams,
    bytes: &[u8],
) -> Result<(), ClientError> {
    let opened: OpenUploadResult = decode(&t.call(Method::OpenUpload, open.to_cbor()).await?)?;
    let size = usize::try_from(opened.chunk_size)
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(|| ControlError::internal("the replica named no chunk size"))?;
    for (index, chunk) in (0u64..).zip(bytes.chunks(size)) {
        if !opened.received.contains(&index) {
            let chunk = UploadChunkParams {
                transfer: open.transfer,
                index,
                bytes: Bytes(chunk.to_vec()),
            };
            t.call(Method::UploadChunk, chunk.to_cbor()).await?;
        }
    }
    let p = params(vec![open.transfer.to_cbor()]);
    t.call(Method::CommitUpload, p).await?;
    Ok(())
}

fn remote(t: &mut Transport) -> Result<&mut Remote, ClientError> {
    match t {
        Transport::Remote(r) => Ok(r),
        _ => Err(ControlError::invalid(
            "not_remote",
            "this collection's attachments are files in its folder",
        )
        .into()),
    }
}
