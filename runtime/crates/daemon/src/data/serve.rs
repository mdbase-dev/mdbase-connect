//! `mdbase serve`: one collection, held open for a program that starts this one.
//!
//! Requests arrive on stdin as one JSON object per line, `{"id": n, "op": ...}`, and
//! are answered in order on stdout: `{"id": n, "ok": ...}` or `{"id": n, "error": ...}`.
//! A `load` or `validate` sends `{"id": n, "part": [...]}` lines first. A line without
//! an `id` is an event: `ready` once, then `changed` when records move.
//!
//! It uses the same [`Transport`] as the other data commands, so a folder the daemon
//! serves is reached through the daemon and any other is opened here.

use std::io::Write as _;
use std::sync::Arc;

use mdbn_wire::client::{BacklinksResult, Change, ChangeKind};

use super::*;
use crate::watch::Watcher;

/// How often the daemon is asked for changes when nothing else is happening.
const ASK_DAEMON: Duration = Duration::from_millis(250);
/// The longest wait before an in-process folder's own timers are looked at.
const IDLE: Duration = Duration::from_millis(1000);
/// How many times a paged read starts over when a change ends its cursor.
const RESTARTS: usize = 5;

enum Input {
    Line(String),
    Files,
    End,
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    #[serde(flatten)]
    op: Op,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Op {
    /// Every record with its text.
    Load,
    /// Every type, contract and settings file with its text.
    Definitions,
    Read {
        path: String,
    },
    /// Several records; ones that are gone are left out.
    ReadMany {
        paths: Vec<String>,
    },
    Query {
        query: Value,
    },
    Write {
        ops: Vec<WriteOp>,
        #[serde(default)]
        dry_run: bool,
        /// Answer once the change is recorded, before the files have it.
        #[serde(default)]
        soon: bool,
    },
    Validate,
    Backlinks {
        path: String,
    },
    Base {
        path: String,
        index: u32,
        #[serde(default)]
        dates: Vec<String>,
        timezone: String,
        limit: u32,
    },
}

fn say(v: &Value) -> Result<(), ClientError> {
    let mut out = std::io::stdout().lock();
    serde_json::to_writer(&mut out, v)
        .map_err(std::io::Error::from)
        .and_then(|()| out.write_all(b"\n"))
        .and_then(|()| out.flush())
        .map_err(ClientError::Io)
}

fn error_json(e: ClientError) -> Value {
    match e {
        ClientError::Remote(e) => {
            json!({"code": e.code, "message": e.message, "reason": e.reason})
        }
        e => json!({"code": "unavailable", "message": e.to_string()}),
    }
}

fn full(r: &RecordView) -> Value {
    let mut v = record_json(r);
    if let Some(e) = &r.effective {
        v["effective"] = map_json(e);
    }
    if let Some(at) = r.mtime {
        v["mtime"] = at.into();
    }
    v
}

fn everything(document: bool, diagnostics: bool) -> Cbor {
    Include {
        effective: Some(true),
        body: Some(false),
        document: Some(document),
        diagnostics: Some(diagnostics),
    }
    .to_cbor()
}

fn stale(e: &ClientError) -> bool {
    matches!(e, ClientError::Remote(e) if e.reason.as_deref() == Some("cursor_stale"))
}

pub(super) async fn run(target: &Target, profile: &Profile) -> Result<ExitCode, ClientError> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let started = std::time::Instant::now();
    let mut t = open(target, profile).await?;
    // Started before the first answer, so a change made after `ready` is always seen.
    let watcher = match &t {
        Transport::InProcess { folder, .. } => {
            let wake = tx.clone();
            let w = Watcher::start(
                &folder.root,
                Box::new(move || {
                    let _ = wake.send(Input::Files);
                }),
            )
            .map_err(|e| ControlError::internal(format!("watch the folder: {e}")))?;
            Some(Arc::new(w))
        }
        Transport::Daemon { .. } => None,
    };
    std::thread::spawn(move || {
        for line in std::io::stdin().lines() {
            let Ok(line) = line else { break };
            if tx.send(Input::Line(line)).is_err() {
                return;
            }
        }
        let _ = tx.send(Input::End);
    });
    if let Transport::InProcess { folder, .. } = &mut t {
        catch_up(folder)?;
    }
    let mut cursor = None;
    changes(&mut t, &mut cursor).await?;
    let mut told = trouble(&mut t);
    say(&json!({
        "trouble": told,
        "event": "ready",
        "daemon": watcher.is_none(),
        "ms": started.elapsed().as_millis() as u64,
    }))?;
    loop {
        let wait = match &t {
            Transport::Daemon { .. } => ASK_DAEMON,
            Transport::InProcess { folder, .. } => folder
                .replica
                .next_wakeup_ms()
                .map(|at| Duration::from_millis(at.saturating_sub(mdbn_local_host::host::now_ms())))
                .unwrap_or(IDLE)
                .clamp(Duration::from_millis(5), IDLE),
        };
        let input = tokio::time::timeout(wait, rx.recv()).await;
        if let (Transport::InProcess { folder, .. }, Some(w)) = (&mut t, &watcher) {
            let events = w.take();
            if !events.is_empty() {
                folder.replica.replica().store_mut().on_events(&events);
            }
            catch_up(folder)?;
        }
        match input {
            Ok(None | Some(Input::End)) => return Ok(ExitCode::SUCCESS),
            Ok(Some(Input::Line(line))) if !line.trim().is_empty() => {
                match serde_json::from_str::<Request>(&line) {
                    Ok(Request { id, op }) => match answer(&mut t, id, op).await {
                        Ok(v) => say(&json!({"id": id, "ok": v}))?,
                        Err(e) => say(&json!({"id": id, "error": error_json(e)}))?,
                    },
                    Err(e) => say(&json!({
                        "id": serde_json::from_str::<Value>(&line).ok().map(|v| v["id"].clone()),
                        "error": {"code": "invalid_request", "message": e.to_string()},
                    }))?,
                }
            }
            _ => {}
        }
        if let Some(event) = changes(&mut t, &mut cursor).await? {
            say(&event)?;
        }
        let now = trouble(&mut t);
        if now != told {
            say(&json!({"event": "trouble", "trouble": now}))?;
            told = now;
        }
    }
}

/// Take in what is known to have changed on disk. The store hands out a large scan in
/// batches, so keep going while there is less left each time.
fn catch_up(folder: &mut OpenFolder) -> Result<(), ControlError> {
    let mut left = usize::MAX;
    loop {
        folder
            .replica
            .observe()
            .map_err(|e| ControlError::internal(e.to_string()))?;
        let now = folder
            .replica
            .replica_ref()
            .store()
            .deferred_ordinary_more();
        if now == 0 || now >= left {
            return Ok(());
        }
        left = now;
    }
}

/// Why the folder's files are not all in, when this process holds it.
fn trouble(t: &mut Transport) -> Vec<String> {
    match t {
        Transport::InProcess { folder, .. } => {
            let rep = folder.replica.replica_ref();
            let mut out: Vec<String> = rep
                .sync_status()
                .incidents
                .iter()
                .map(|i| match &i.details {
                    Some(WireValue::Text(s)) => s.clone(),
                    Some(d) => to_json(d).to_string(),
                    None => format!("{:?}", i.kind),
                })
                .collect();
            if !out.is_empty() {
                // The definitions at fault come first.
                out.extend(rep.resource_ingest_paths().into_iter().take(5));
            }
            out
        }
        Transport::Daemon { .. } => Vec::new(),
    }
}

/// What moved since `cursor`, as an event, and the cursor after it.
async fn changes(
    t: &mut Transport,
    cursor: &mut Option<String>,
) -> Result<Option<Value>, ClientError> {
    let mut put = std::collections::BTreeSet::new();
    let mut gone = std::collections::BTreeSet::new();
    let mut reset = false;
    let first = cursor.is_none();
    loop {
        let at = cursor.clone().map_or(Cbor::Null, Cbor::Text);
        let r = t.call(Method::Changes, params(vec![at])).await?;
        let list: Vec<Change> = field(&r, 0).map(decode).transpose()?.unwrap_or_default();
        reset |= matches!(field(&r, 2), Some(Cbor::Bool(true)));
        let next = text(&r, 1);
        let more = !list.is_empty() && next != *cursor;
        *cursor = next;
        for c in list {
            if c.kind == ChangeKind::Remove {
                put.remove(&c.path);
                gone.insert(c.path);
            } else {
                gone.remove(&c.path);
                put.insert(c.path);
            }
        }
        if !more {
            break;
        }
    }
    if first || (put.is_empty() && gone.is_empty() && !reset) {
        return Ok(None);
    }
    Ok(Some(
        json!({"event": "changed", "paths": put, "gone": gone, "reset": reset}),
    ))
}

async fn answer(t: &mut Transport, id: u64, op: Op) -> Result<Value, ClientError> {
    match op {
        Op::Load => {
            for _ in 0..RESTARTS {
                match load(t, id).await {
                    Err(e) if stale(&e) => say(&json!({"id": id, "again": true}))?,
                    r => return r,
                }
            }
            Err(ControlError::unavailable("busy", "the collection kept changing").into())
        }
        Op::Definitions => {
            let mut out = Vec::new();
            let mut cursor = None;
            loop {
                let mut p = vec![
                    (Cbor::Uint(1), Cbor::Bool(true)),
                    (Cbor::Uint(3), Cbor::Uint(128)),
                ];
                if let Some(c) = cursor {
                    p.insert(1, (Cbor::Uint(2), Cbor::Text(c)));
                }
                let r = t.call(Method::ListResources, Cbor::Map(p)).await?;
                if let Some(Cbor::Array(rows)) = field(&r, 0) {
                    out.extend(
                        rows.iter()
                            .map(|x| json!({"path": text(x, 0), "document": text(x, 4)})),
                    );
                }
                cursor = text(&r, 2);
                if cursor.is_none() {
                    return Ok(out.into());
                }
            }
        }
        Op::Read { path } => {
            let view: RecordView = decode(
                &t.call(
                    Method::Get,
                    params(vec![Cbor::Text(path), everything(true, true)]),
                )
                .await?,
            )?;
            Ok(full(&view))
        }
        Op::ReadMany { paths } => {
            let mut out = Vec::new();
            for path in paths {
                let p = params(vec![Cbor::Text(path), everything(true, false)]);
                match t.call(Method::Get, p).await {
                    Ok(c) => out.push(full(&decode(&c)?)),
                    Err(ClientError::Remote(e)) if e.code == "not_found" => {}
                    Err(e) => return Err(e),
                }
            }
            Ok(out.into())
        }
        Op::Query { query } => {
            let r: QueryResult = decode(
                &t.call(
                    Method::Query,
                    params(vec![
                        to_wire(&query).to_cbor(),
                        include(false, false, false).to_cbor(),
                    ]),
                )
                .await?,
            )?;
            let mut v = query_result_json(&r);
            v["cursor"] = json!(r.cursor);
            Ok(v)
        }
        Op::Write { ops, dry_run, soon } => {
            let (receipt, _) = submit_on(t, ops, dry_run, !soon).await?;
            Ok(json!({
                "published": receipt.published != Some(PublishState::NotPublished),
                "records": records_json(&receipt.records.unwrap_or_default()),
            }))
        }
        Op::Validate => {
            let mut after = Vec::new();
            let mut checked = 0usize;
            loop {
                let paged = t.paged_validate();
                let p = if paged {
                    params_at(1, Cbor::Map(after))
                } else {
                    params(vec![])
                };
                let rows = rows_of(t.call(Method::Validate, p).await?)?;
                checked += rows.len();
                let issues: Vec<Value> = validation(&rows)?
                    .iter()
                    .filter(|r| !r.issues.is_empty())
                    .map(ValidatedRecord::to_json)
                    .collect();
                if !issues.is_empty() {
                    say(&json!({"id": id, "part": issues}))?;
                }
                match rows.last().and_then(|r| field(r, 0)) {
                    Some(last) if paged => after = vec![(Cbor::Uint(0), last.clone())],
                    _ => return Ok(json!({"checked": checked})),
                }
            }
        }
        Op::Backlinks { path } => {
            let mut out = Vec::new();
            let mut cursor = Cbor::Null;
            loop {
                let mut p = vec![
                    (Cbor::Uint(0), Cbor::Text(path.clone())),
                    (Cbor::Uint(2), Cbor::Uint(1000)),
                ];
                if cursor != Cbor::Null {
                    p.push((Cbor::Uint(3), cursor));
                }
                let r: BacklinksResult = decode(&t.call(Method::Backlinks, Cbor::Map(p)).await?)?;
                out.extend(r.backlinks.into_iter().map(|b| b.record.path));
                match r.cursor {
                    Some(c) => cursor = Cbor::Text(c),
                    None => return Ok(json!(out)),
                }
            }
        }
        Op::Base {
            path,
            index,
            dates,
            timezone,
            limit,
        } => base(t, path, index, dates, timezone, limit).await,
    }
}

fn params_at(key: u64, v: Cbor) -> Cbor {
    Cbor::Map(vec![(Cbor::Uint(key), v)])
}

async fn load(t: &mut Transport, id: u64) -> Result<Value, ClientError> {
    let mut query = json!({"limit": 1000});
    let mut total = 0usize;
    loop {
        let r: QueryResult = decode(
            &t.call(
                Method::Query,
                params(vec![to_wire(&query).to_cbor(), everything(true, false)]),
            )
            .await?,
        )?;
        total += r.records.len();
        say(&json!({"id": id, "part": r.records.iter().map(full).collect::<Vec<_>>()}))?;
        match r.cursor {
            Some(c) => query["cursor"] = c.into(),
            None => return Ok(json!({"total": total})),
        }
    }
}

/// Run one view of a `.base` file (`app_bases_execute_v1`).
async fn base(
    t: &mut Transport,
    path: String,
    index: u32,
    mut dates: Vec<String>,
    timezone: String,
    limit: u32,
) -> Result<Value, ClientError> {
    let file: RecordView = decode(
        &t.call(
            Method::Get,
            params(vec![
                Cbor::Text(path),
                include(false, false, false).to_cbor(),
            ]),
        )
        .await?,
    )?;
    dates.sort();
    dates.dedup();
    let hints = dates
        .into_iter()
        .map(|d| (Cbor::Text(d), Cbor::Text("date".into())))
        .collect();
    let request = Cbor::Map(vec![
        (Cbor::Uint(0), file.id.to_cbor()),
        (Cbor::Uint(1), file.revision.to_cbor()),
        (Cbor::Uint(2), Cbor::Uint(index.into())),
        (Cbor::Uint(3), Cbor::Map(hints)),
        (Cbor::Uint(4), Cbor::Text(timezone)),
        (
            Cbor::Uint(5),
            Cbor::Text("whole-view-synthetic-policy-reference-v1".into()),
        ),
        (
            Cbor::Uint(6),
            Cbor::Map(vec![
                (Cbor::Uint(0), Cbor::Uint(0)),
                (Cbor::Uint(1), Cbor::Uint(limit.into())),
            ]),
        ),
    ]);
    let bytes =
        cbor::encode(&request).map_err(|e| ControlError::internal(format!("encode: {e:?}")))?;
    let Cbor::Bytes(reply) = t
        .call(Method::BasesExecute, params(vec![Cbor::Bytes(bytes)]))
        .await?
    else {
        return Err(ControlError::internal("unreadable view result").into());
    };
    let r = cbor::decode(&reply)
        .map_err(|e| ControlError::internal(format!("unreadable view result: {e:?}")))?;
    let list = |c: Option<&Cbor>| match c {
        Some(Cbor::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let columns = field(&r, 2).map(|c| list(field(c, 0))).unwrap_or_default();
    let rows: Vec<Value> = list(field(&r, 3))
        .iter()
        .map(|row| {
            let row = list(Some(row));
            json!({
                "path": row.get(1).map(plain),
                "cells": list(row.get(3)).iter().map(cell).collect::<Vec<_>>(),
            })
        })
        .collect();
    let groups: Vec<Value> = list(field(&r, 4))
        .iter()
        .map(|g| {
            let g = list(Some(g));
            json!({
                "key": g.first().map(cell),
                "rows": list(g.get(1)).iter().map(plain).collect::<Vec<_>>(),
            })
        })
        .collect();
    Ok(json!({
        "columns": columns.iter().map(plain).collect::<Vec<_>>(),
        "rows": rows,
        "groups": groups,
        "total": field(&r, 8).and_then(|w| field(w, 2)).map(plain),
    }))
}

fn plain(c: &Cbor) -> Value {
    match c {
        Cbor::Uint(n) => (*n).into(),
        Cbor::Bool(b) => (*b).into(),
        Cbor::Float(f) => json!(f),
        Cbor::Text(s) => s.clone().into(),
        _ => Value::Null,
    }
}

/// A view's cell: `[kind, value...]` (`bases_codec.rs`), as the plain value it shows.
fn cell(c: &Cbor) -> Value {
    let Cbor::Array(a) = c else {
        return Value::Null;
    };
    let Some(Cbor::Uint(kind)) = a.first() else {
        return Value::Null;
    };
    match kind {
        // A whole number is one, however the view computed it.
        2 => match a.get(1) {
            Some(Cbor::Float(f)) if f.fract() == 0.0 && f.abs() < 9e15 => (*f as i64).into(),
            other => other.map_or(Value::Null, plain),
        },
        1 | 3 => a.get(1).map_or(Value::Null, plain),
        4 | 5 => a.get(2).map_or(Value::Null, plain),
        6 => match a.get(1) {
            Some(Cbor::Array(items)) => items.iter().map(cell).collect(),
            _ => Value::Null,
        },
        7 => match a.get(1) {
            Some(Cbor::Map(m)) => Value::Object(
                m.iter()
                    .filter_map(|(k, v)| match k {
                        Cbor::Text(k) => Some((k.clone(), cell(v))),
                        _ => None,
                    })
                    .collect(),
            ),
            _ => Value::Null,
        },
        _ => Value::Null,
    }
}
