//! `mdbase serve`: one collection, held open for a program that starts this one.
//!
//! Requests arrive on stdin as one JSON object per line, `{"id": n, "op": ...}`, and
//! are answered in order on stdout: `{"id": n, "ok": ...}` or `{"id": n, "error": ...}`.
//! Records and issues come in `{"id": n, "part": [...]}` lines
//! before it. A line without
//! an `id` is an event: `ready` once, then `changed` when records move.
//!
//! It uses the same [`Transport`] as the other data commands, so a folder the daemon
//! serves is reached through the daemon and any other is opened here.

use std::io::Write as _;
use std::sync::Arc;

use mdbn_core::types::Catalog;
use mdbn_store_file::platform::{FileEvent, FileEventKind, RelPath};
use mdbn_store_file::publish::revision;
use mdbn_wire::client::{BacklinksResult, Change, ChangeKind};

use super::ordered::ShownMap;
use super::*;
use crate::control::Method as Control;
use crate::watch::Watcher;

/// How often the daemon is asked for changes when nothing else is happening.
const ASK_DAEMON: Duration = Duration::from_millis(250);
/// The longest wait before an in-process folder's own timers are looked at.
const IDLE: Duration = Duration::from_millis(1000);
/// How many times, 20 ms apart, a write looks whether a file that someone else just changed
/// has been taken in.
const SETTLE_TURNS: u32 = 150;
/// The same through the daemon, 30 ms apart.
const DAEMON_SETTLE_TURNS: u32 = 50;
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
    /// Every record, with its text unless `text` is false.
    Load {
        #[serde(default = "yes")]
        text: bool,
    },
    /// Nothing. What changed before it has been said by the time it is answered.
    Sync,
    /// Every type, contract and settings file with its text.
    Definitions,
    Read {
        path: String,
    },
    /// Several records; ones that are gone are left out.
    ReadMany {
        paths: Vec<String>,
    },
    /// Every record that matches, with the values asked for.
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
    /// Every record, or only the ones named.
    Validate {
        #[serde(default)]
        paths: Option<Vec<String>>,
    },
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

fn say(v: &impl Serialize) -> Result<(), ClientError> {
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

/// A record with what the program shows of it, its properties in the order of its file.
#[derive(Serialize)]
struct Full<'a> {
    path: &'a str,
    revision: String,
    types: &'a [String],
    frontmatter: ShownMap<'a>,
    /// Left out when it is the same as `frontmatter`.
    #[serde(skip_serializing_if = "Option::is_none")]
    effective: Option<ShownMap<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    document: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mtime: Option<i64>,
}

/// The replica dates a file from when it first saw it, which for one that was there before is too
/// late. A copy that sync made is newer than the change it holds. The earlier of the two is right.
fn edited(r: &RecordView, root: &Path) -> Option<i64> {
    let file = std::fs::metadata(root.join(&r.path))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_millis()).ok());
    r.mtime.into_iter().chain(file).min()
}

fn full<'a>(r: &'a RecordView, root: &Path) -> Full<'a> {
    Full {
        path: &r.path,
        revision: hex(&r.revision.0),
        types: &r.types,
        frontmatter: ShownMap(&r.frontmatter.0),
        effective: r
            .effective
            .as_ref()
            .filter(|e| **e != r.frontmatter)
            .map(|e| ShownMap(&e.0)),
        document: r.document.as_deref(),
        mtime: edited(r, root),
    }
}

/// A record a query found, with the values it asked for.
#[derive(Serialize)]
struct Found<'a> {
    path: &'a str,
    types: &'a [String],
    values: Option<ShownMap<'a>>,
}

fn found(r: &RecordView) -> Found<'_> {
    Found {
        path: &r.path,
        types: &r.types,
        values: r.values.as_ref().map(|v| ShownMap(&v.0)),
    }
}

/// Some of an answer. The rest follows, or the result does.
#[derive(Serialize)]
struct Part<T> {
    id: u64,
    part: Vec<T>,
}

fn everything(document: bool, diagnostics: bool) -> Include {
    Include {
        effective: Some(true),
        body: Some(false),
        document: Some(document),
        diagnostics: Some(diagnostics),
    }
}

fn stale(e: &ClientError) -> bool {
    matches!(e, ClientError::Remote(e) if e.reason.as_deref() == Some("cursor_stale"))
}

pub(super) async fn run(target: &Target, profile: &Profile) -> Result<ExitCode, ClientError> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let started = std::time::Instant::now();
    let (mut t, mut stand_in) = take(target, profile).await?;
    let root = match (&t, &target.root) {
        (Transport::InProcess { folder, .. }, _) => folder.root.clone(),
        (_, Some(root)) => std::fs::canonicalize(root).unwrap_or_else(|_| root.clone()),
        _ => PathBuf::new(),
    };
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
    let mut shape = match definitions(&mut t).await {
        // Said to have changed once they can be listed.
        Err(ClientError::Remote(_)) => Vec::new(),
        r => r?,
    };
    let mut looked = std::time::Instant::now();
    let mut missed = false;
    say(&json!({
        "trouble": told,
        "event": "ready",
        "daemon": watcher.is_none(),
        "stand_in": stand_in.is_some(),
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
                    Ok(Request { id, op }) => match answer(&mut t, &root, id, op).await {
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
        // A refusal here is about this moment, such as a definition being switched over: look
        // again on the next turn. Whatever was missed is covered by reading everything again.
        let moved = match changes(&mut t, &mut cursor).await {
            Ok(moved) if missed => {
                missed = false;
                drop(moved);
                Some(json!({"event": "changed", "paths": [], "gone": [], "reset": true}))
            }
            Ok(moved) => moved,
            Err(ClientError::Remote(e)) => {
                eprintln!("mdbase serve: changes: {e}");
                missed = true;
                cursor = None;
                None
            }
            Err(e) => return Err(e),
        };
        if moved.is_some() || looked.elapsed() >= IDLE {
            looked = std::time::Instant::now();
            let now = match definitions(&mut t).await {
                Ok(now) => now,
                Err(ClientError::Remote(_)) => shape.clone(),
                Err(e) => return Err(e),
            };
            if now != shape {
                shape = now;
                say(&json!({"event": "definitions"}))?;
            }
            // Someone may have registered the folder since. Then it is the daemon's to serve.
            if stand_in.is_none() && watcher.is_some() {
                stand_in = registered(profile, &root)
                    .ok()
                    .flatten()
                    .map(|id| StandIn { id, was: None });
            }
            if let Some(s) = &mut stand_in
                && s.wanted(profile).await
            {
                drop(t);
                s.hand_back(profile).await;
                say(&json!({"event": "handed_back"}))?;
                return Ok(ExitCode::SUCCESS);
            }
        }
        if let Some(event) = moved {
            say(&event)?;
        }
        let now = trouble(&mut t);
        if now != told {
            say(&json!({"event": "trouble", "trouble": now}))?;
            told = now;
        }
    }
}

/// A registered folder the daemon isn't serving: it is off, or the collection is paused.
/// This process holds it meanwhile, and lets go as soon as the daemon wants it.
struct StandIn {
    id: String,
    was: Option<(CollectionState, Option<String>)>,
}

/// Open the folder, in the daemon's place when it is the daemon's and not being served.
async fn take(
    target: &Target,
    profile: &Profile,
) -> Result<(Transport, Option<StandIn>), ClientError> {
    let refused = match open(target, profile).await {
        Ok(t) => return Ok((t, None)),
        Err(e) => e,
    };
    let Some(root) = target
        .root
        .as_ref()
        .and_then(|r| std::fs::canonicalize(r).ok())
    else {
        return Err(refused);
    };
    let Some(id) = registered(profile, &root)? else {
        return Err(refused);
    };
    let mut s = StandIn { id, was: None };
    s.was = match s.status(profile).await {
        Ok(was) => was,
        Err(ClientError::NotRunning) => None,
        Err(_) => return Err(refused),
    };
    if s.was.as_ref().is_some_and(|w| w.0.is_serving()) {
        return Err(refused);
    }
    // The daemon's own refusal says more than that the folder is taken.
    let t = in_process(&root).map_err(|_| refused)?;
    Ok((t, Some(s)))
}

/// The id a folder is registered under, if it is.
fn registered(profile: &Profile, root: &Path) -> Result<Option<String>, ControlError> {
    let registry = Registry::load(&profile.registry_file())
        .map_err(|e| ControlError::internal(format!("collection registry: {e}")))?;
    Ok(registry
        .collections
        .into_iter()
        .find(|e| e.root == root)
        .map(|e| e.id))
}

/// Whether the daemon found the folder taken.
fn taken(reason: Option<&str>) -> bool {
    matches!(reason, Some("open_failed" | "hosted_elsewhere"))
}

impl StandIn {
    async fn status(
        &self,
        profile: &Profile,
    ) -> Result<Option<(CollectionState, Option<String>)>, ClientError> {
        Ok(crate::cli::collections(profile)
            .await?
            .into_iter()
            .find(|c| c.id == self.id)
            .map(|c| (c.state, c.reason)))
    }

    /// Whether the daemon has started on the folder since this process took it.
    async fn wanted(&mut self, profile: &Profile) -> bool {
        let Ok(now) = self.status(profile).await else {
            self.was = None;
            return false;
        };
        // While this process has the folder, "hosted elsewhere" can only mean here. Another
        // failure to open is news once: it may have nothing to do with the folder being taken.
        let wanted = now.as_ref().is_some_and(|(state, reason)| {
            reason.as_deref() == Some("hosted_elsewhere")
                || now != self.was
                    && (state.is_serving()
                        || *state == CollectionState::Opening
                        || taken(reason.as_deref()))
        });
        self.was = now;
        wanted
    }

    /// The folder is free again. A daemon that found it taken doesn't try twice by itself. Wait
    /// until it has the folder: the program that started this one asks for it again at once.
    async fn hand_back(&self, profile: &Profile) {
        let mut asked = false;
        for _ in 0..100 {
            match self.status(profile).await {
                Ok(Some((CollectionState::Opening, _))) => {}
                Ok(Some((_, r))) if taken(r.as_deref()) => {
                    // Resuming alone only retries a failure to open, not a folder that was taken.
                    let elsewhere = r.as_deref() == Some("hosted_elsewhere");
                    let steps: &[&str] = match (asked, elsewhere) {
                        (true, _) => &[],
                        (_, true) => &[Control::COLLECTION_PAUSE, Control::COLLECTION_RESUME],
                        _ => &[Control::COLLECTION_RESUME],
                    };
                    for step in steps {
                        let _ =
                            crate::cli::call(profile, step, json!({"collection": self.id})).await;
                    }
                    asked = true;
                }
                _ => return,
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

/// Which definition files there are and what they say, as one comparable list.
async fn definitions(t: &mut Transport) -> Result<Vec<(String, Cbor)>, ClientError> {
    let mut out = Vec::new();
    let mut cursor = None;
    loop {
        let mut p = vec![(Cbor::Uint(3), Cbor::Uint(128))];
        if let Some(c) = cursor {
            p.insert(0, (Cbor::Uint(2), Cbor::Text(c)));
        }
        let r = t.call(Method::ListResources, Cbor::Map(p)).await?;
        if let Some(Cbor::Array(rows)) = field(&r, 0) {
            out.extend(rows.iter().map(|x| {
                (
                    text(x, 0).unwrap_or_default(),
                    field(x, 1).cloned().unwrap_or(Cbor::Null),
                )
            }));
        }
        cursor = text(&r, 2);
        if cursor.is_none() {
            return Ok(out);
        }
    }
}

/// Every definition with its text.
async fn documents(t: &mut Transport) -> Result<Value, ClientError> {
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

/// The same from the folder. A synced collection doesn't list its definitions while a change to
/// one is on its way to the log, which offline can be days. The files have that change.
fn on_disk(root: &Path) -> Value {
    let mut files = std::collections::BTreeMap::new();
    let mut folders = vec![String::new()];
    while let Some(folder) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(root.join(&folder)) else {
            continue;
        };
        for e in entries.flatten() {
            let Ok(name) = e.file_name().into_string() else {
                continue;
            };
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            let path = if folder.is_empty() {
                name
            } else {
                format!("{folder}/{name}")
            };
            match e.file_type() {
                Ok(k) if k.is_dir() => folders.push(path),
                Ok(k) if k.is_file() => {
                    files.insert(path, None);
                }
                _ => {}
            }
        }
    }
    // Which files are definitions depends on the settings, then on what the contracts name.
    let mut sources = std::collections::BTreeMap::<String, String>::new();
    loop {
        let catalog = Catalog::load(sources.iter().map(|(p, s)| (p.as_str(), s.as_str())));
        let mut more = false;
        for (path, seen) in &mut files {
            if seen.is_none() && catalog.is_resource_path(path) {
                *seen = Some(());
                if let Ok(source) = std::fs::read_to_string(root.join(path)) {
                    sources.insert(path.clone(), source);
                    more = true;
                }
            }
        }
        if !more {
            break;
        }
    }
    sources
        .into_iter()
        .map(|(path, document)| json!({"path": path, "document": document}))
        .collect()
}

/// How much of each record is said.
#[derive(Clone, Copy)]
enum Row<'a> {
    /// Everything, with the folder it is in.
    Full(&'a Path),
    Found,
}

impl Row<'_> {
    fn say(self, id: u64, records: &[RecordView]) -> Result<(), ClientError> {
        match self {
            Self::Full(root) => say(&Part {
                id,
                part: records.iter().map(|r| full(r, root)).collect(),
            }),
            Self::Found => say(&Part {
                id,
                part: records.iter().map(found).collect(),
            }),
        }
    }
}

/// Every record a query matches, a page at a time.
async fn pages(
    t: &mut Transport,
    id: u64,
    mut query: Value,
    show: &Include,
    row: Row<'_>,
) -> Result<Value, ClientError> {
    let whole = query.get("limit").is_none();
    if whole {
        query["limit"] = json!(1000);
    }
    let mut total = 0usize;
    loop {
        let r: QueryResult = decode(
            &t.call(
                Method::Query,
                params(vec![to_wire(&query).to_cbor(), show.to_cbor()]),
            )
            .await?,
        )?;
        total += r.records.len();
        row.say(id, &r.records)?;
        match r.cursor {
            Some(c) if whole => query["cursor"] = c.into(),
            _ => {
                return Ok(json!({
                    "total": r.total_count.unwrap_or(total as u64),
                    "more": r.has_more.unwrap_or(false),
                }));
            }
        }
    }
}

/// The same, from the start again when a change ends its cursor.
async fn all_pages(
    t: &mut Transport,
    id: u64,
    query: Value,
    show: Include,
    row: Row<'_>,
) -> Result<Value, ClientError> {
    for _ in 0..RESTARTS {
        match pages(t, id, query.clone(), &show, row).await {
            Err(e) if stale(&e) => say(&json!({"id": id, "again": true}))?,
            r => return r,
        }
    }
    // Cursors also don't work while a definition is on its way to the log. By place instead.
    let mut total = 0usize;
    loop {
        let mut some = query.clone();
        some["limit"] = json!(1000);
        some["offset"] = json!(total);
        let r: QueryResult = decode(
            &t.call(
                Method::Query,
                params(vec![to_wire(&some).to_cbor(), show.to_cbor()]),
            )
            .await?,
        )?;
        total += r.records.len();
        row.say(id, &r.records)?;
        if r.records.len() < 1000 {
            return Ok(json!({"total": total, "more": false}));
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

/// The file that is there already and that a change is about.
fn written(op: &WriteOp) -> Option<&String> {
    match op {
        WriteOp::Create { .. } => None,
        WriteOp::Document { path, .. }
        | WriteOp::ResourcePut { path, .. }
        | WriteOp::ResourceDelete { path, .. }
        | WriteOp::Update { path, .. }
        | WriteOp::Delete { path, .. }
        | WriteOp::Rename { from: path, .. } => Some(path),
    }
}

/// Take in what someone else just did to files these changes are about. A file that isn't as the
/// store last knew it keeps its text whatever is written, so a change made on the older text
/// has to be refused, not recorded and then dropped.
async fn settle(folder: &mut OpenFolder, ops: &[WriteOp]) -> Result<(), ControlError> {
    for turn in 0..SETTLE_TURNS {
        let events: Vec<FileEvent> = ops
            .iter()
            .filter_map(written)
            .filter(|path| {
                let store = folder.replica.replica_ref().store();
                store.disk_revision(path).is_some_and(|known| {
                    let found = std::fs::read(folder.root.join(path)).ok();
                    found.as_deref().map(revision) != Some(known)
                })
            })
            .filter_map(|path| {
                Some(FileEvent {
                    path: RelPath::new(path).ok()?,
                    kind: FileEventKind::Changed,
                    id: None,
                    cookie: None,
                })
            })
            .collect();
        if events.is_empty() {
            break;
        }
        // Being told again puts off the reading, so not every time.
        if turn % 20 == 0 {
            folder.replica.replica().store_mut().on_events(&events);
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        catch_up(folder)?;
    }
    Ok(())
}

/// The same through the daemon, which watches the folder itself: wait until its record says what
/// the file says. A held file never will, so not for long.
async fn daemon_settles(
    t: &mut Transport,
    root: &Path,
    ops: &[WriteOp],
) -> Result<(), ClientError> {
    for _ in 0..DAEMON_SETTLE_TURNS {
        let mut behind = false;
        for path in ops.iter().filter_map(written) {
            let Ok(file) = std::fs::read(root.join(path)) else {
                continue;
            };
            let known = t
                .call(
                    Method::Get,
                    params(vec![
                        Cbor::Text(path.clone()),
                        include(false, false, false).to_cbor(),
                    ]),
                )
                .await;
            if let Ok(known) = known {
                behind |= decode::<RecordView>(&known)?.revision != revision(&file);
            }
        }
        if !behind {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    Ok(())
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

async fn answer(t: &mut Transport, root: &Path, id: u64, op: Op) -> Result<Value, ClientError> {
    match op {
        Op::Load { text } => {
            all_pages(t, id, json!({}), everything(text, false), Row::Full(root)).await
        }
        Op::Sync => Ok(Value::Null),
        Op::Definitions => match documents(t).await {
            Err(ClientError::Remote(e))
                if e.reason.as_deref() == Some("resource_inventory_pending") =>
            {
                Ok(on_disk(root))
            }
            r => r,
        },
        Op::Read { path } => {
            let view: RecordView = decode(
                &t.call(
                    Method::Get,
                    params(vec![Cbor::Text(path), everything(true, false).to_cbor()]),
                )
                .await?,
            )?;
            Row::Full(root).say(id, &[view])?;
            Ok(Value::Null)
        }
        Op::ReadMany { paths } => {
            let query = json!({
                "where": format!("file.path in {}", json!(paths)),
            });
            all_pages(t, id, query, everything(true, false), Row::Full(root)).await
        }
        Op::Query { query } => {
            let show = include(false, false, false);
            all_pages(t, id, query, show, Row::Found).await
        }
        Op::Write { ops, dry_run, soon } => {
            match t {
                Transport::InProcess { folder, .. } => settle(folder, &ops).await?,
                Transport::Daemon { .. } => daemon_settles(t, root, &ops).await?,
            }
            let (receipt, _) = submit_on(t, ops, dry_run, !soon, everything(true, false)).await?;
            Row::Full(root).say(id, &receipt.records.unwrap_or_default())?;
            Ok(json!({"published": receipt.published != Some(PublishState::NotPublished)}))
        }
        Op::Validate { paths: Some(paths) } => {
            let mut out = Vec::new();
            for some in paths.chunks(VALIDATE_TARGETS) {
                // One that has gone would refuse them all, so then each is asked by itself.
                let all = some.iter().cloned().map(Cbor::Text).collect();
                match t
                    .call(Method::Validate, params(vec![Cbor::Array(all)]))
                    .await
                {
                    Ok(r) => out.extend(rows_of(r)?.iter().flat_map(located)),
                    Err(_) => {
                        for p in some {
                            let one = Cbor::Array(vec![Cbor::Text(p.clone())]);
                            if let Ok(r) = t.call(Method::Validate, params(vec![one])).await {
                                out.extend(rows_of(r)?.iter().flat_map(located));
                            }
                        }
                    }
                }
            }
            Ok(out.into())
        }
        Op::Validate { paths: None } => {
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
                let issues: Vec<Value> = rows.iter().flat_map(located).collect();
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

/// The issues of one validated record, each with where it is.
fn located(row: &Cbor) -> Vec<Value> {
    let path = text(row, 2).unwrap_or_default();
    let Some(Cbor::Array(issues)) = field(row, 1) else {
        return Vec::new();
    };
    issues
        .iter()
        .filter_map(|c| {
            let mut v = issue_json(&decode::<Issue>(c).ok()?);
            v["path"] = path.clone().into();
            v["field"] = json!(text(c, 4));
            v["type"] = json!(text(c, 5));
            Some(v)
        })
        .collect()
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
