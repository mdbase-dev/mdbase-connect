fn assert_original_choice(holder: &mut Node, path: &str, mine: &str, theirs: &str) {
    let holds = holder.r.list_holds(holder.s).unwrap();
    assert_eq!(holds.len(), 1, "{holds:?}");
    let h = &holds[0];
    assert_eq!((h.id, h.path.as_str()), (RID, path));
    assert_eq!(h.mine, w::snapshot::TextOrBlob::Text(mine.into()));
    assert_eq!(h.theirs, Some(w::snapshot::TextOrBlob::Text(theirs.into())));
}
use super::*;
use r::log::LogRequest;

fn move_peer(p: &mut Node) {
    p.op(Op::Rename(w::intent::Rename {
        id: RID,
        from: PATH.into(),
        to: DEST.into(),
        if_revision: None,
        update_refs: false,
    }));
    p.drive();
}

fn conflicted_pair(tag: &str) -> (FakeLogService, Node, Node) {
    let (svc, mut p, mut h) = open_pair(tag, "pear");
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    confirm_body(&mut p, &mut h, "pear", "apple");
    save_file(&mut p, &mut h, "lemon");
    release(&mut p, &mut h);
    h.r.room_leave(h.s, RID).unwrap();
    h.advance(ROOM_FILE_RECLAIM_MS);
    settle(&mut p, &mut h);
    assert_bodies(&p, &h, "apple", "apple", "lemon");
    assert_eq!(
        h.r.store().hold(&RID).unwrap().unwrap().reason,
        w::client::HoldReason::Conflict
    );
    (svc, p, h)
}

#[test]
fn queued_header_edit_conflicts_after_the_editor_leaves() {
    let (_, mut p, mut h) = bound("r5-header-late");
    p.r.room_join(p.s, RID).unwrap();
    h.log.faults.offline = true;
    let typed = doc("local draft").replace("old", "mine");
    save_file(&mut p, &mut h, &typed);
    assert!(h.r.store().pending_count().unwrap() > 0);
    h.r.room_leave(h.s, RID).unwrap();
    h.r.fence_report(h.s, vec![]).unwrap();
    p.change(Some(OLD), HEADER);
    p.drive();
    checkpoint(&mut p, "base", "peer draft");
    p.drive();
    h.log.faults.offline = false;
    h.r.on_log_push(LogPush::Reconnected);
    settle(&mut p, &mut h);
    let hold = h.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(hold.reason, w::client::HoldReason::Conflict);
    h.r.resolve_hold(h.s, RID, r::api::HoldResolution::KeepMine)
        .unwrap();
    settle(&mut p, &mut h);
    h.advance(ROOM_FILE_RECLAIM_MS);
    observe_pair(&mut p, &mut h);
    let expected = doc("peer draft").replace("old", "mine");
    assert_bodies(&p, &h, &expected, &expected, &typed);
    assert_eq!(
        h.r.store().hold(&RID).unwrap().unwrap().mine,
        w::snapshot::TextOrBlob::Text(typed)
    );
}

#[test]
fn a_snapshot_containing_the_accepted_merge_advances_its_file_ancestor() {
    let k = "a\n";
    let f = "a\na\n";
    let r = "b\na\n";
    let merged = "b\na\na\n";
    let (svc, mut p, mut h) = open_pair("r5-snapshot", k);
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    confirm_body(&mut p, &mut h, k, r);
    save_file(&mut p, &mut h, f);
    release(&mut p, &mut h);
    h.now.0.set(h.now.0.get() + ROOM_FILE_RECLAIM_MS);
    h.r.tick();
    let mut accepted = false;
    for _ in 0..20 {
        for call in h.r.take_log_calls() {
            let append = matches!(&call.request, LogRequest::Append(_));
            let reply = h.log.call(call.request);
            if append && reply.is_ok() {
                accepted = true;
                h.r.on_log_reply(call.id, Err(r::log::LogError::NoResponse));
                break;
            }
            h.r.on_log_reply(call.id, reply);
        }
        if accepted {
            break;
        }
        h.r.tick();
    }
    assert!(accepted);
    p.drive();
    assert_eq!(record_text(&p).as_deref(), Some(merged));
    assert_eq!(record_text(&h).as_deref(), Some(r));
    assert_eq!(h.r.store().pending_count().unwrap(), 1);
    // Add a later entry so the missing confirmation lies behind compaction.
    p.op(Op::Create(Create {
        id: B16([42; 16]),
        path: Some("notes/other.md".into()),
        document: Some(Text::Inline("unrelated".into())),
        type_name: None,
        frontmatter: None,
        body: None,
    }));
    p.drive();
    let seq = p.r.head().seq;
    p.r.build_snapshot_now().unwrap();
    p.drive();
    svc.compact(&COL, seq);
    let _ = h.log.poll_pushes();
    h.r.on_log_push(LogPush::Reconnected);
    settle(&mut p, &mut h);
    assert_eq!(h.r.stats.snapshots_installed, 1);
    assert_bodies(&p, &h, merged, merged, merged);
    assert_eq!(p.r.head().seq, seq);
}

#[test]
fn error_reading_conflicts_during_an_accepted_report_reaches_the_plugin() {
    let (_, mut p, mut h) = bound("r5-error-prepare");
    let saved = doc("base after close");
    save_file(&mut p, &mut h, &saved);
    h.r.room_leave(h.s, RID).unwrap();
    h.advance(ROOM_FILE_RECLAIM_MS);
    // Shadow the list with an unreadable store row. Removing the fixture
    // restores the same real database for the next watcher observation.
    fault_sql(
        &h,
        "CREATE TEMP VIEW st_hold AS SELECT zeroblob(16) AS id, X'ff' AS row",
    );
    let result = h.r.fence_report(h.s, vec![]);
    fault_sql(&h, "DROP VIEW temp.st_hold");
    assert_bodies(&p, &h, OLD, OLD, &saved);
    observe_pair(&mut p, &mut h);
    assert_bodies(&p, &h, &saved, &saved, &saved);
    assert!(result.is_err());
}

#[test]
fn peer_body_change_and_move_while_exit_capture_is_queued() {
    for answer in 0..3 {
        let (_, mut p, mut h) = open_pair("r5-moved-stale", "pear");
        h.r.room_join(h.s, RID).unwrap();
        p.r.room_join(p.s, RID).unwrap();
        save_file(&mut p, &mut h, "lemon");
        release(&mut p, &mut h);
        h.log.faults.offline = true;
        h.advance(ROOM_FILE_RECLAIM_MS);
        let id = h.r.store().pending(None, 1).unwrap()[0].mutation.id;
        checkpoint(&mut p, "pear", "apple");
        p.drive();
        p.op(Op::Rename(w::intent::Rename {
            id: RID,
            from: PATH.into(),
            to: DEST.into(),
            if_revision: None,
            update_refs: false,
        }));
        p.drive();
        h.log.faults.offline = false;
        h.r.on_log_push(LogPush::Reconnected);
        settle(&mut p, &mut h);
        observe_pair(&mut p, &mut h);
        h.advance(310_000);
        observe_pair(&mut p, &mut h);
        assert!(p.r.store().holds().unwrap().is_empty());
        assert!(!p.file().exists());
        assert_eq!(
            h.r.receipt(h.s, id).unwrap().state,
            w::client::ReceiptState::Rejected
        );
        assert_eq!(record_text(&p).as_deref(), Some("apple"));
        assert_eq!(fs::read_to_string(h.file()).unwrap(), "lemon");
        assert_original_choice(&mut h, PATH, "lemon", "apple");
        state_after_peer_edit(&mut p, &mut h, RID, answer);
    }
}

#[test]
fn individually_admissible_saves_can_exceed_the_limit_together() {
    let pad = "anchor";
    let base = format!("left\n{pad}\nright");
    let extra = "extended paragraph ".repeat(30_000);
    let file = format!("left{extra}\n{pad}\nright");
    let record = format!("left\n{pad}\nright{extra}");
    let merged = format!("left{extra}\n{pad}\nright{extra}");
    assert!(file.len() <= 1_048_576 && record.len() <= 1_048_576 && merged.len() > 1_048_576);
    let (svc, mut p, mut h) = open_pair("r5-large-merge", &base);
    h.r.room_join(h.s, RID).unwrap();
    p.r.room_join(p.s, RID).unwrap();
    // Install a snapshot with a large, admissible peer document through the
    // native recovery path. The fake log has a separate inline entry limit.
    p.op(Op::Create(Create {
        id: B16([43; 16]),
        path: Some("notes/other.md".into()),
        document: Some(Text::Inline("snapshot marker".into())),
        type_name: None,
        frontmatter: None,
        body: None,
    }));
    p.drive();
    let mut row = p.r.store().record(&RID).unwrap().unwrap();
    row.doc = record.clone();
    row.revision = revision(record.as_bytes());
    row.modified_seq = p.r.head().seq;
    p.r.store_mut()
        .commit(Tx {
            records_put: vec![row],
            ..Tx::default()
        })
        .unwrap();
    fs::write(p.file(), &record).unwrap();
    p.r.build_snapshot_now().unwrap();
    p.drive();
    svc.compact(&COL, p.r.head().seq);
    let _ = h.log.poll_pushes();
    h.r.on_log_push(LogPush::Reconnected);
    h.drive();
    assert_eq!(h.r.stats.snapshots_installed, 1);
    assert!(record_text(&h).as_deref() == Some(record.as_str()));
    save_file(&mut p, &mut h, &file);
    h.r.room_leave(h.s, RID).unwrap();
    h.advance(ROOM_FILE_RECLAIM_MS);
    let result = h.r.fence_report(h.s, vec![]);
    settle(&mut p, &mut h);
    observe_pair(&mut p, &mut h);
    assert!(
        record_text(&p).as_deref() == Some(record.as_str())
            && record_text(&h).as_deref() == Some(record.as_str())
    );
    assert!(
        fs::read_to_string(p.file()).unwrap() == record
            && fs::read_to_string(h.file()).unwrap() == file
    );
    let pending = h.r.store().pending_count().unwrap();
    let hold = h.r.store().hold(&RID).unwrap().is_some();
    assert!(
        result.is_ok() && hold && pending == 0,
        "the combined document must go directly to a choice"
    );
}

#[test]
fn competing_file_and_peer_renames_leave_the_confirmed_note_visible() {
    for answer in 0..3 {
        let (_, mut p, mut h) = bound("r5-both-move");
        save_file(&mut p, &mut h, AHEAD);
        h.log.faults.offline = true;
        let other = "notes/c.md";
        fs::rename(h.file(), h.dir.join("vault").join(other)).unwrap();
        observe_pair(&mut p, &mut h);
        assert!(h.r.store().pending_count().unwrap() > 0);
        p.op(Op::Rename(w::intent::Rename {
            id: RID,
            from: PATH.into(),
            to: DEST.into(),
            if_revision: None,
            update_refs: false,
        }));
        p.drive();
        h.log.faults.offline = false;
        h.r.on_log_push(LogPush::Reconnected);
        settle(&mut p, &mut h);
        h.advance(ROOM_FILE_RECLAIM_MS);
        observe_pair(&mut p, &mut h);
        let peer = p.r.store().record(&RID).unwrap().unwrap();
        let holder = h.r.store().record(&RID).unwrap().unwrap();
        assert_eq!((&peer.path, &peer.doc), (&holder.path, &holder.doc));
        assert_eq!(peer.path, DEST);
        assert_eq!(peer.doc, OLD);
        assert_eq!(
            fs::read_to_string(h.dir.join("vault").join(other)).unwrap(),
            AHEAD
        );
        assert_original_choice(&mut h, other, AHEAD, OLD);
        state_after_peer_edit(&mut p, &mut h, RID, answer);
    }
}

#[test]
fn changed_file_after_a_compacted_confirmation_and_restart_is_kept() {
    let k = "a\n";
    let f = "a\na\n";
    let r = "b\na\n";
    let merged = "b\na\na\n";
    let latest = "a\na\nthird line\n";
    let (svc, mut p, mut h) = open_pair("r5-snap-cold", k);
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    confirm_body(&mut p, &mut h, k, r);
    save_file(&mut p, &mut h, f);
    release(&mut p, &mut h);
    h.now.0.set(h.now.0.get() + ROOM_FILE_RECLAIM_MS);
    h.r.tick();
    for _ in 0..20 {
        for call in h.r.take_log_calls() {
            let append = matches!(call.request, r::log::LogRequest::Append(_));
            let reply = h.log.call(call.request);
            if append && reply.is_ok() {
                h.log.faults.offline = true;
                h.r.on_log_reply(call.id, Err(r::log::LogError::NoResponse));
                break;
            }
            h.r.on_log_reply(call.id, reply);
        }
        if h.log.faults.offline {
            break;
        }
        h.r.tick();
    }
    p.drive();
    assert_eq!(record_text(&p).as_deref(), Some(merged));
    assert_eq!(h.r.store().pending_count().unwrap(), 1);
    let (dir, now, path) = (h.dir.clone(), h.now.clone(), h.file());
    drop(h);
    fs::write(path, latest).unwrap();
    p.op(Op::Create(Create {
        id: B16([44; 16]),
        path: Some("notes/other.md".into()),
        document: Some(Text::Inline("next entry".into())),
        type_name: None,
        frontmatter: None,
        body: None,
    }));
    p.drive();
    p.r.build_snapshot_now().unwrap();
    p.drive();
    svc.compact(&COL, p.r.head().seq);
    let mut h = reopen(&svc, dir, 2, now);
    h.advance(ROOM_FILE_RECLAIM_MS);
    settle(&mut p, &mut h);
    assert_eq!(h.r.stats.snapshots_installed, 1);
    assert_bodies(&p, &h, merged, merged, latest);
    let hold = h.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(latest.into()));
    assert_eq!(
        hold.theirs,
        Some(w::snapshot::TextOrBlob::Text(merged.into()))
    );
}

fn peer_moves_a_guarded_source(tag: &str, replacement: &[u8]) {
    let (_, mut peer, mut holder) = bound(tag);
    fs::write(holder.file(), replacement).unwrap();
    observe_pair(&mut peer, &mut holder);
    move_peer(&mut peer);
    settle(&mut peer, &mut holder);
    let version = |text: &str| DocVersion {
        path: DEST.into(),
        doc: Text::Inline(text.into()),
    };
    peer.op(Op::Document(Document {
        id: RID,
        base: Some(version(OLD)),
        new: Some(version("later peer edit")),
        if_revision: None,
    }));
    settle(&mut peer, &mut holder);
    for node in [&holder, &peer] {
        assert_eq!(node.r.store().record_at(DEST).unwrap(), Some(RID));
        assert_eq!(record_text(node).as_deref(), Some("later peer edit"));
        assert_eq!(
            fs::read_to_string(node.dir.join("vault").join(DEST)).unwrap(),
            "later peer edit"
        );
    }
    assert!(fs::read(holder.file()).unwrap() == replacement);
    assert!(holder.r.list_holds(holder.s).unwrap().is_empty());
    fs::write(holder.file(), "recovered text").unwrap();
    observe_pair(&mut peer, &mut holder);
    let holds = holder.r.list_holds(holder.s).unwrap();
    assert_eq!(holds.len(), 1);
    assert_eq!(holds[0].path, PATH);
    assert_ne!(holds[0].id, RID);
    assert_eq!(
        holds[0].mine,
        w::snapshot::TextOrBlob::Text("recovered text".into())
    );
    assert_eq!(holder.r.store().record_at(PATH).unwrap(), None);
}

#[test]
fn a_peer_move_leaves_invalid_utf8_guarded_at_the_source() {
    peer_moves_a_guarded_source("guarded-invalid", &[0xff, 0xfe]);
}

#[test]
fn a_peer_move_leaves_oversized_markdown_guarded_at_the_source() {
    let bytes = vec![b'a'; mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES + 1];
    peer_moves_a_guarded_source("guarded-oversize", &bytes);
}

#[test]
fn a_restart_retains_the_original_choice_after_a_peer_move() {
    for answer in 0..3 {
        let (svc, mut peer, mut holder) = conflicted_pair("r6-detached-restart");
        let target = holder.dir.join("vault").join(DEST);
        // Block the conditional create while both halves of the ownership
        // transaction commit. The destination has never been a published file.
        fs::create_dir(&target).unwrap();
        move_peer(&mut peer);
        settle(&mut peer, &mut holder);
        assert_eq!(holder.r.store().record_at(DEST).unwrap(), Some(RID));
        assert!(holder.r.store().disk_revision(DEST).is_none());
        let kept = holder.r.list_holds(holder.s).unwrap();
        assert_eq!(kept.len(), 1);
        assert_original_choice(&mut holder, PATH, "lemon", "apple");
        let (dir, now) = (holder.dir.clone(), holder.now.clone());
        drop(holder);
        fs::remove_dir(&target).unwrap();
        let mut holder = reopen(&svc, dir, 2, now);
        settle(&mut peer, &mut holder);
        assert!(!target.exists());
        assert_eq!(holder.r.list_holds(holder.s).unwrap(), kept);
        state_after_peer_edit(&mut peer, &mut holder, RID, answer);
    }
}

#[test]
fn renaming_a_note_on_the_device_with_an_open_body_choice_preserves_its_source() {
    for answer in 0..3 {
        let (_, mut peer, mut holder) = conflicted_pair("r6-local-api-move");
        move_peer(&mut holder);
        settle(&mut peer, &mut holder);
        observe_pair(&mut peer, &mut holder);
        assert_eq!(holder.r.store().record_at(DEST).unwrap(), Some(RID));
        assert_original_choice(&mut holder, PATH, "lemon", "apple");
        state_after_peer_edit(&mut peer, &mut holder, RID, answer);
    }
}

#[test]
fn room_exit_near_the_synced_size_limit() {
    let limit = mdbn_core::plan::admission::SYNCED_RECORD_MAX_BYTES;
    for size in [limit - 1, limit, limit + 1] {
        room_exit_size(size, limit);
    }
}
fn room_exit_size(size: usize, limit: usize) {
    let pad = "anchor";
    let base = format!("left\n{pad}\nright");
    let n = size - base.len();
    let extra = "x".repeat(n / 2);
    let other = "y".repeat(n - n / 2);
    let file = format!("left{extra}\n{pad}\nright");
    let record = format!("left\n{pad}\nright{other}");
    let merged = format!("left{extra}\n{pad}\nright{other}");
    assert_eq!(merged.len(), size);
    let (svc, mut p, mut h) = open_pair(&format!("r7-{size}"), &base);
    h.r.room_join(h.s, RID).unwrap();
    p.r.room_join(p.s, RID).unwrap();
    // Install a snapshot with a large, admissible peer document through the
    // native recovery path. The fake log has a separate inline entry limit.
    p.op(Op::Create(Create {
        id: B16([43; 16]),
        path: Some("notes/other.md".into()),
        document: Some(Text::Inline("snapshot marker".into())),
        type_name: None,
        frontmatter: None,
        body: None,
    }));
    p.drive();
    let mut row = p.r.store().record(&RID).unwrap().unwrap();
    row.doc = record.clone();
    row.revision = revision(record.as_bytes());
    row.modified_seq = p.r.head().seq;
    p.r.store_mut()
        .commit(Tx {
            records_put: vec![row],
            ..Tx::default()
        })
        .unwrap();
    fs::write(p.file(), &record).unwrap();
    p.r.build_snapshot_now().unwrap();
    p.drive();
    svc.compact(&COL, p.r.head().seq);
    let _ = h.log.poll_pushes();
    h.r.on_log_push(LogPush::Reconnected);
    h.drive();
    assert_eq!(h.r.stats.snapshots_installed, 1);
    assert!(record_text(&h).as_deref() == Some(record.as_str()));
    save_file(&mut p, &mut h, &file);
    h.r.room_leave(h.s, RID).unwrap();
    h.advance(ROOM_FILE_RECLAIM_MS);
    h.log.faults.offline = true;
    let result = h.r.fence_report(h.s, vec![]);
    assert!(result.is_ok(), "{result:?}");
    if size > limit {
        assert!(h.r.store().hold(&RID).unwrap().is_some());
        assert_eq!(h.r.store().pending_count().unwrap(), 0);
    } else {
        assert!(h.r.store().hold(&RID).unwrap().is_none());
        assert_eq!(h.r.store().pending_count().unwrap(), 0);
        assert!(
            h.r.refused_files()
                .any(|(path, problem, _)| path == PATH && problem.code == "too_large")
        );
    }
}

// A previously agreed deletion is still represented by an ordinary prompt.
// Reusing its now empty name tests the publication rule at that name.

fn reopen_choice(svc: &FakeLogService, holder: Node) -> Node {
    let dir = holder.dir.clone();
    let now = holder.now.clone();
    drop(holder);
    reopen(svc, dir, 2, now)
}

fn plain_queued_unlink_choice(tag: &str) -> (FakeLogService, Node, Node) {
    let (svc, mut peer, mut holder) = open_pair(tag, "pear");
    holder.r.fence_report(holder.s, vec![]).unwrap();
    holder.log.faults.offline = true;
    fs::remove_file(holder.file()).unwrap();
    for _ in 0..3 {
        holder.observe();
        holder.advance(3_001);
    }
    assert_eq!(holder.r.store().pending_count().unwrap(), 1);
    peer.change(Some("pear"), "apple");
    peer.drive();
    holder.log.faults.offline = false;
    holder.r.on_log_push(LogPush::Reconnected);
    observe_pair(&mut peer, &mut holder);
    let choices = holder.r.list_holds(holder.s).unwrap();
    assert_eq!(choices.len(), 1);
    assert_eq!(choices[0].id, RID);
    (svc, peer, holder)
}

// A peer may dismiss the logged conflict without answering this holder's
// local choice. Once reopened, zero bytes and an unlink have the same Hold.

// The same queued unlink, peer edit and physical rename. Only the order in
// which the holder sees the choice and the arriving file differs.

fn queued_room_rename(tag: &str, left: bool, draft: bool) -> (FakeLogService, Node, Node, B16) {
    let (svc, mut peer, mut h) = plain_queued_unlink_choice(tag);
    let id = B16([199; 16]);
    peer.op(Op::Create(Create {
        id,
        path: Some(DEST.into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline("lemon".into())),
    }));
    observe_pair(&mut peer, &mut h);
    h.r.fence_report(h.s, vec![claim(DEST, false, "lemon")])
        .unwrap();
    h.r.room_join(h.s, id).unwrap();
    if draft {
        fs::write(h.dir.join("vault").join(DEST), "lemon draft").unwrap();
        observe_pair(&mut peer, &mut h);
    }
    if left {
        h.r.fence_report(h.s, vec![claim(DEST, true, "editing")])
            .unwrap();
        h.r.room_leave(h.s, id).unwrap();
    }
    h.log.faults.offline = true;
    fs::rename(h.dir.join("vault").join(DEST), h.file()).unwrap();
    for _ in 0..3 {
        h.observe();
        h.advance(3_001);
    }
    assert_eq!(h.r.store().pending_count().unwrap(), 1);
    (svc, peer, h, id)
}

fn assigned_source_choice(left: bool, draft: bool, restart: bool, answer: &str, delete: bool) {
    let tag = format!("r7-log-assigned-{left}-{draft}-{restart}-{answer}-{delete}");
    let (svc, mut peer, mut h, id) = queued_room_rename(&tag, left, draft);
    let local = if draft && answer == "resaved" {
        fs::write(h.file(), "lemon draft again").unwrap();
        observe_pair(&mut peer, &mut h);
        let deletion = h.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(deletion.mine, w::snapshot::TextOrBlob::Text(String::new()));
        "lemon draft again"
    } else {
        "lemon draft"
    };
    if restart {
        h = reopen_choice(&svc, h);
    }
    h.log.faults.offline = false;
    h.r.on_log_push(LogPush::Reconnected);
    observe_pair(&mut peer, &mut h);
    h.advance(ROOM_FILE_RECLAIM_MS);
    observe_pair(&mut peer, &mut h);
    let target = "notes/a (2).md";
    for node in [&peer, &h] {
        assert_eq!(node.r.store().record_at(target).unwrap(), Some(id));
        assert_eq!(node.r.store().record_at(PATH).unwrap(), Some(RID));
        assert_eq!(
            fs::read_to_string(node.dir.join("vault").join(target)).unwrap(),
            "lemon"
        );
    }
    let v = |s: &str| DocVersion {
        path: target.into(),
        doc: Text::Inline(s.into()),
    };
    peer.op(Op::Document(Document {
        id,
        base: Some(v("lemon")),
        new: Some(v("lemon peer")),
        if_revision: None,
    }));
    observe_pair(&mut peer, &mut h);
    for node in [&peer, &h] {
        assert_eq!(
            fs::read_to_string(node.dir.join("vault").join(target)).unwrap(),
            "lemon peer"
        );
        assert_eq!(
            node.r.store().record(&id).unwrap().unwrap().doc,
            "lemon peer"
        );
    }

    let choices = h.r.list_holds(h.s).unwrap();
    assert_eq!(choices.len(), 1);
    if draft {
        let copy = &choices[0];
        assert_ne!(copy.id, id);
        assert_ne!(copy.id, RID);
        assert_eq!(copy.path, PATH);
        assert_eq!(copy.mine, w::snapshot::TextOrBlob::Text(local.into()));
        assert!(copy.theirs.is_none());
        assert_eq!(fs::read_to_string(h.file()).unwrap(), local);
        if answer == "occupied" {
            let receipt =
                h.r.resolve_hold(h.s, copy.id, r::api::HoldResolution::KeepMine)
                    .unwrap();
            assert_eq!(
                receipt.problem.unwrap().reason.as_deref(),
                Some("path_taken")
            );
            assert_eq!(h.r.list_holds(h.s).unwrap(), choices);
        }
        let resolution = if answer == "copy" {
            r::api::HoldResolution::KeepBoth
        } else {
            r::api::HoldResolution::TakeTheirs
        };
        h.r.resolve_hold(h.s, copy.id, resolution).unwrap();
        observe_pair(&mut peer, &mut h);
    }
    assert!(!h.file().exists());
    let choices = h.r.list_holds(h.s).unwrap();
    assert_eq!(choices.len(), 1);
    assert_eq!(choices[0].id, RID);
    assert_eq!(choices[0].path, PATH);
    assert_eq!(
        choices[0].mine,
        w::snapshot::TextOrBlob::Text(String::new())
    );
    assert_eq!(
        choices[0].theirs,
        Some(w::snapshot::TextOrBlob::Text("apple".into()))
    );
    let resolution = if delete {
        r::api::HoldResolution::KeepMine
    } else {
        r::api::HoldResolution::TakeTheirs
    };
    h.r.resolve_hold(h.s, RID, resolution).unwrap();
    observe_pair(&mut peer, &mut h);
    for n in [&peer, &h] {
        assert!(n.r.store().holds().unwrap().is_empty());
        let records = n.r.confirmed_records().unwrap();
        assert_eq!(
            records.len(),
            1 + usize::from(!delete) + usize::from(answer == "copy")
        );
        assert_eq!(
            n.r.store().record_at(PATH).unwrap(),
            (!delete).then_some(RID)
        );
        assert_eq!(n.r.store().record_at(target).unwrap(), Some(id));
        assert_eq!(n.file().exists(), !delete);
        assert!(!n.dir.join("vault").join(DEST).exists());
        for record in records {
            let expected = if record.id == id {
                "lemon peer"
            } else if record.id == RID {
                "apple"
            } else {
                "lemon draft"
            };
            assert_eq!(record.doc, expected);
            assert_eq!(
                fs::read_to_string(n.dir.join("vault").join(record.path)).unwrap(),
                expected
            );
        }
    }
}

fn check_assigned_name(left: bool) {
    for restart in [false, true] {
        for delete in [false, true] {
            assigned_source_choice(left, false, restart, "remove", delete);
            for answer in ["occupied", "remove", "copy"] {
                assigned_source_choice(left, true, restart, answer, delete);
            }
        }
    }
}

#[test]
fn a_bound_note_renamed_onto_a_deletion_choice_gets_its_assigned_name() {
    check_assigned_name(false);
}

#[test]
fn an_exit_pending_note_renamed_onto_a_deletion_choice_gets_its_assigned_name() {
    check_assigned_name(true);
}

#[test]
fn saving_an_observed_room_rename_before_confirmation_keeps_the_draft_on_its_own_identity() {
    for restart in [false, true] {
        assigned_source_choice(true, true, restart, "resaved", false);
    }
}

// The holder moves B onto the name of A's queued deletion, then answers A
// offline. The log has not yet selected B's path. A's local side is its unlink.
#[test]
fn answering_a_deletion_offline_leaves_the_other_notes_indexed_draft_alone() {
    for left in [false, true] {
        for delete in [false, true] {
            let tag = format!("r7-answer-before-rename-{left}-{delete}");
            let (_svc, mut peer, mut h, b) = queued_room_rename(&tag, left, true);
            let choices = h.r.list_holds(h.s).unwrap();
            assert_eq!(choices.len(), 1);
            assert_eq!(choices[0].id, RID);
            assert_eq!(h.r.store().disk_state(PATH).and_then(|row| row.id), Some(b));
            let how = if delete {
                r::api::HoldResolution::KeepMine
            } else {
                r::api::HoldResolution::TakeTheirs
            };
            let receipt = h.r.resolve_hold(h.s, RID, how).unwrap();
            assert_eq!(receipt.state, w::client::ReceiptState::Pending);
            assert_eq!(fs::read_to_string(h.file()).unwrap(), "lemon draft");
            h.log.faults.offline = false;
            h.r.on_log_push(LogPush::Reconnected);
            observe_pair(&mut peer, &mut h);
            h.advance(ROOM_FILE_RECLAIM_MS);
            observe_pair(&mut peer, &mut h);
            for node in [&peer, &h] {
                assert_eq!(
                    node.r.store().record(&RID).unwrap().map(|r| r.doc),
                    (!delete).then(|| "apple".into())
                );
                assert!(
                    node.r
                        .confirmed_records()
                        .unwrap()
                        .iter()
                        .all(|r| !r.doc.is_empty())
                );
                let record = node.r.store().record(&b).unwrap().unwrap();
                assert_eq!(
                    fs::read_to_string(node.dir.join("vault").join(record.path)).unwrap(),
                    record.doc
                );
            }
            let choices = h.r.list_holds(h.s).unwrap();
            if h.r.store().record(&b).unwrap().unwrap().doc == "lemon draft" {
                assert!(choices.is_empty());
            } else {
                assert_eq!(choices.len(), 1);
                assert_ne!(choices[0].id, b);
                assert_ne!(choices[0].id, RID);
                assert_eq!(choices[0].path, PATH);
                assert_eq!(
                    choices[0].mine,
                    w::snapshot::TextOrBlob::Text("lemon draft".into())
                );
                assert_eq!(fs::read_to_string(h.file()).unwrap(), "lemon draft");
            }
        }
    }
}

// Seed 337. The two physical actions are identical. Only the order in which
// the holder acknowledges the file move and applies the peer rename changes.

#[test]
fn a_peer_edit_at_the_old_name_counts_in_the_moved_files_room_history() {
    for snapshot in [false, true] {
        let (svc, mut peer, mut holder) = bound("peer-edit-before-move");
        holder.log.faults.offline = true;
        let local = doc("holder draft");
        save_file(&mut peer, &mut holder, &local);
        fs::rename(holder.file(), holder.dir.join("vault").join(DEST)).unwrap();
        observe_pair(&mut peer, &mut holder);
        holder.advance(ROOM_FILE_RECLAIM_MS);
        observe_pair(&mut peer, &mut holder);
        let remote = doc("peer word");
        peer.change(Some(OLD), &remote);
        peer.drive();
        assert_eq!(record_text(&peer).as_ref(), Some(&remote));
        if snapshot {
            peer.r.build_snapshot_now().unwrap();
            peer.drive();
            svc.compact(&COL, peer.r.head().seq);
        }
        holder.log.faults.offline = false;
        holder.r.on_log_push(LogPush::Reconnected);
        observe_pair(&mut peer, &mut holder);
        holder.advance(ROOM_FILE_RECLAIM_MS);
        observe_pair(&mut peer, &mut holder);
        for node in [&holder, &peer] {
            assert_eq!(node.r.store().record_at(DEST).unwrap(), Some(RID));
            assert_eq!(
                record_text(node).as_ref(),
                Some(&remote),
                "snapshot={snapshot}"
            );
        }
        let hold = holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(hold.path, DEST);
        assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(local));
        assert_eq!(hold.theirs, Some(w::snapshot::TextOrBlob::Text(remote)));
    }
}

// The physical source is gone before the first catch-up. Its only recovery
// is the captured write; the published file at the destination belongs to RID.

#[test]
fn a_second_paired_rename_uses_the_indexed_movers_identity_after_assignment() {
    const LAST: &str = "notes/c.md";
    const SUFFIX: &str = "notes/a (2).md";
    for draft in [false, true] {
        for delete in [false, true] {
            let tag = format!("second-paired-after-assignment-{draft}-{delete}");
            let (_svc, mut peer, mut h, id) = queued_room_rename(&tag, false, draft);
            fs::rename(h.file(), h.dir.join("vault").join(LAST)).unwrap();
            h.log.faults.offline = false;
            h.r.on_log_push(LogPush::Reconnected);
            settle(&mut peer, &mut h);
            assert_eq!(h.r.store().record_at(SUFFIX).unwrap(), Some(id));
            assert_eq!(
                h.r.store().disk_state(PATH).and_then(|row| row.id),
                Some(id)
            );
            for _ in 0..3 {
                h.observe();
                h.advance(310_001);
                observe_pair(&mut peer, &mut h);
            }
            if draft {
                let local_choice = h.r.store().hold(&id).unwrap().unwrap();
                assert_eq!(local_choice.path, LAST);
                assert_eq!(
                    local_choice.mine,
                    w::snapshot::TextOrBlob::Text("lemon draft".into())
                );
                assert_eq!(
                    local_choice.theirs,
                    Some(w::snapshot::TextOrBlob::Text("lemon".into()))
                );
                h.r.resolve_hold(h.s, id, r::api::HoldResolution::KeepMine)
                    .unwrap();
                observe_pair(&mut peer, &mut h);
            }
            let body = if draft { "lemon draft" } else { "lemon" };
            for n in [&peer, &h] {
                let r = n.r.store().record(&id).unwrap().unwrap();
                assert_eq!((r.path.as_str(), r.doc.as_str()), (LAST, body));
                assert_eq!(
                    fs::read_to_string(n.dir.join("vault").join(LAST)).unwrap(),
                    body
                );
                assert!(!n.dir.join("vault").join(SUFFIX).exists());
            }
            let choices = h.r.list_holds(h.s).unwrap();
            assert_eq!(choices.len(), 1);
            assert_eq!(choices[0].id, RID);
            assert_eq!(choices[0].path, PATH);
            assert_eq!(
                choices[0].mine,
                w::snapshot::TextOrBlob::Text(String::new())
            );
            assert!(!h.file().exists());
            let answer = if delete {
                r::api::HoldResolution::KeepMine
            } else {
                r::api::HoldResolution::TakeTheirs
            };
            h.r.resolve_hold(h.s, RID, answer).unwrap();
            observe_pair(&mut peer, &mut h);
            for n in [&peer, &h] {
                assert_eq!(
                    n.r.store().record_at(PATH).unwrap(),
                    (!delete).then_some(RID)
                );
                assert_eq!(
                    fs::read_to_string(n.file()).ok().as_deref(),
                    (!delete).then_some("apple")
                );
                assert_eq!(n.r.store().record_at(LAST).unwrap(), Some(id));
                assert!(n.r.store().holds().unwrap().is_empty());
            }
        }
    }
}

fn second_rename_after_peer_replacement(stale: bool) -> (Node, Node, B16) {
    let (_svc, mut peer, mut holder) =
        plain_queued_unlink_choice(&format!("r7-second-rename-replacement-{stale}"));
    let mover = B16([199; 16]);
    peer.op(Op::Create(Create {
        id: mover,
        path: Some(DEST.into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline("lemon".into())),
    }));
    observe_pair(&mut peer, &mut holder);
    if stale {
        holder
            .r
            .fence_report(holder.s, vec![claim(DEST, false, "lemon")])
            .unwrap();
        holder.r.room_join(holder.s, mover).unwrap();
    }
    let version = |text: &str| DocVersion {
        path: DEST.into(),
        doc: Text::Inline(text.into()),
    };
    peer.op(Op::Document(Document {
        id: mover,
        base: Some(version("lemon")),
        new: Some(version("peer word")),
        if_revision: None,
    }));
    observe_pair(&mut peer, &mut holder);
    let file = holder.dir.join("vault").join(DEST);
    let visible = fs::read_to_string(&file).unwrap();
    assert_eq!(visible, if stale { "lemon" } else { "peer word" });
    if !stale {
        holder
            .r
            .fence_report(holder.s, vec![claim(DEST, false, &visible)])
            .unwrap();
        holder.r.room_join(holder.s, mover).unwrap();
    }
    holder.log.faults.offline = true;
    fs::write(&file, "lemon local").unwrap();
    fs::rename(&file, holder.file()).unwrap();
    for _ in 0..3 {
        holder.observe();
        holder.advance(3_001);
    }
    assert_eq!(holder.r.store().pending_count().unwrap(), 1);
    fs::rename(holder.file(), holder.dir.join("vault/notes/c.md")).unwrap();
    holder.log.faults.offline = false;
    holder.r.on_log_push(LogPush::Reconnected);
    settle(&mut peer, &mut holder);
    assert_eq!(
        holder.r.store().record_at("notes/a (2).md").unwrap(),
        Some(mover)
    );
    assert_eq!(
        holder.r.store().disk_state(PATH).and_then(|row| row.id),
        Some(mover)
    );
    for _ in 0..3 {
        holder.observe();
        holder.advance(310_001);
        observe_pair(&mut peer, &mut holder);
    }
    (peer, holder, mover)
}

#[test]
fn a_deliberate_body_replacement_on_a_second_rename_offers_both_documents() {
    use r::api::HoldResolution::{KeepMine, TakeTheirs};
    use w::snapshot::TextOrBlob;
    for (answer, wanted) in [(KeepMine, "lemon local"), (TakeTheirs, "peer word")] {
        let (mut peer, mut holder, mover) = second_rename_after_peer_replacement(false);
        let choice = holder.r.store().hold(&mover).unwrap().unwrap();
        assert_eq!(choice.path, "notes/c.md");
        assert_eq!(choice.mine, TextOrBlob::Text("lemon local".into()));
        assert_eq!(choice.theirs, Some(TextOrBlob::Text("peer word".into())));
        holder.r.resolve_hold(holder.s, mover, answer).unwrap();
        observe_pair(&mut peer, &mut holder);
        for node in [&peer, &holder] {
            let row = node.r.store().record(&mover).unwrap().unwrap();
            assert_eq!(
                (row.path.as_str(), row.doc.as_str()),
                ("notes/c.md", wanted)
            );
            assert_eq!(
                fs::read_to_string(node.dir.join("vault").join(row.path)).unwrap(),
                wanted
            );
            assert!(node.r.store().hold(&mover).unwrap().is_none());
        }
    }
}

#[test]
fn a_stale_file_on_the_second_rename_must_preserve_the_peers_replacement() {
    let (mut peer, mut holder, mover) = second_rename_after_peer_replacement(true);
    let mut recoverable = Vec::new();
    for node in [&mut peer, &mut holder] {
        let record = node.r.store().record(&mover).unwrap().unwrap();
        recoverable.push(record.doc);
        recoverable.push(fs::read_to_string(node.dir.join("vault").join(&record.path)).unwrap());
        for choice in node.r.list_holds(node.s).unwrap() {
            for side in Some(choice.mine).into_iter().chain(choice.theirs) {
                if let w::snapshot::TextOrBlob::Text(text) = side {
                    recoverable.push(text);
                }
            }
        }
    }
    for word in ["lemon local", "peer word"] {
        assert!(
            recoverable.iter().any(|s| s.contains(word)),
            "lost {word:?}: {recoverable:?}"
        );
    }
}

pub(super) fn state_after_peer_edit(
    peer: &mut Node,
    holder: &mut Node,
    id: B16,
    answer: usize,
) -> std::collections::BTreeMap<String, String> {
    let how = [
        r::api::HoldResolution::KeepMine,
        r::api::HoldResolution::KeepBoth,
        r::api::HoldResolution::TakeTheirs,
    ]
    .into_iter()
    .nth(answer)
    .unwrap();
    let receipt = holder.r.resolve_hold(holder.s, id, how).unwrap();
    assert_ne!(receipt.state, w::client::ReceiptState::Rejected);
    settle(peer, holder);
    holder.advance(310_000);
    observe_pair(peer, holder);
    let row = peer.r.store().record(&id).unwrap().unwrap();
    let v = |doc| DocVersion {
        path: row.path.clone(),
        doc: Text::Inline(doc),
    };
    peer.op(Op::Document(Document {
        id,
        base: Some(v(row.doc.clone())),
        new: Some(v(format!("{} later", row.doc))),
        if_revision: None,
    }));
    settle(peer, holder);
    holder.advance(310_000);
    observe_pair(peer, holder);
    let mut snapshots = vec![];
    for node in [peer, holder] {
        let records: std::collections::BTreeMap<_, _> = node
            .r
            .confirmed_records()
            .unwrap()
            .into_iter()
            .map(|r| (r.path, r.doc))
            .collect();
        let files = super::sequences::files(node);
        assert_eq!(records, files, "device {}", node.n);
        assert!(node.r.store().holds().unwrap().is_empty());
        assert!(
            node.r
                .store()
                .record(&id)
                .unwrap()
                .unwrap()
                .doc
                .ends_with(" later")
        );
        snapshots.push(records);
    }
    assert_eq!(snapshots[0], snapshots[1]);
    snapshots.remove(0)
}

#[test]
fn peer_rename_after_body_handoff_matches_the_ordinary_conflict() {
    for answer in 0..3 {
        let mut outcomes = vec![];
        for room in [false, true] {
            let (_, mut peer, mut holder) = if room {
                conflicted_pair("two-sided-room")
            } else {
                let (svc, mut peer, mut holder) = open_pair("two-sided-ordinary", "pear");
                release(&mut peer, &mut holder);
                holder.log.faults.offline = true;
                save_file(&mut peer, &mut holder, "lemon");
                peer.change(Some("pear"), "apple");
                peer.drive();
                holder.log.faults.offline = false;
                holder.r.on_log_push(LogPush::Reconnected);
                settle(&mut peer, &mut holder);
                (svc, peer, holder)
            };
            assert!(
                holder
                    .r
                    .store()
                    .editor_writes()
                    .unwrap()
                    .iter()
                    .all(|r| r.room_file.is_none())
            );
            move_peer(&mut peer);
            observe_pair(&mut peer, &mut holder);
            assert_eq!(holder.r.store().record_at(DEST).unwrap(), Some(RID));
            let holds = holder.r.store().holds().unwrap();
            assert_eq!(holds.len(), 1);
            assert_eq!((holds[0].id, holds[0].path.as_str()), (RID, PATH));
            assert_eq!(holds[0].mine, w::snapshot::TextOrBlob::Text("lemon".into()));
            assert_eq!(
                holds[0].theirs,
                Some(w::snapshot::TextOrBlob::Text("apple".into()))
            );
            assert_eq!(fs::read_to_string(holder.file()).unwrap(), "lemon");
            assert!(!holder.dir.join("vault").join(DEST).exists());
            outcomes.push(state_after_peer_edit(&mut peer, &mut holder, RID, answer));
        }
        assert_eq!(outcomes[0], outcomes[1]);
    }
}

#[test]
fn keeping_mine_offline_after_the_peer_moves_the_note() {
    let (_, mut peer, mut holder) = conflicted_pair("offline-handoff");
    assert!(
        holder
            .r
            .store()
            .editor_writes()
            .unwrap()
            .iter()
            .all(|r| r.room_file.is_none())
    );
    move_peer(&mut peer);
    observe_pair(&mut peer, &mut holder);
    assert_original_choice(&mut holder, PATH, "lemon", "apple");
    holder.log.faults.offline = true;
    let receipt = holder
        .r
        .resolve_hold(holder.s, RID, r::api::HoldResolution::KeepMine)
        .unwrap();
    let version = |text: &str| DocVersion {
        path: DEST.into(),
        doc: Text::Inline(text.into()),
    };
    peer.op(Op::Document(Document {
        id: RID,
        base: Some(version("apple")),
        new: Some(version("apple later")),
        if_revision: None,
    }));
    peer.drive();
    holder.log.faults.offline = false;
    holder.r.on_log_push(LogPush::Reconnected);
    for _ in 0..3 {
        holder.advance(310_000);
        observe_pair(&mut peer, &mut holder);
    }
    eprintln!(
        "Keep mine receipt {:?}",
        holder.r.receipt(holder.s, receipt.mutation).unwrap()
    );
    let mut visible = vec![];
    for n in [&mut holder, &mut peer] {
        let files = super::sequences::files(n);
        let records =
            n.r.confirmed_records()
                .unwrap()
                .into_iter()
                .map(|r| (r.id, r.path, r.doc))
                .collect::<Vec<_>>();
        let holds = n.r.list_holds(n.s).unwrap();
        eprintln!(
            "device {} files={files:?} records={records:?} holds={holds:?}",
            n.n
        );
        visible.extend(files.into_values());
        visible.extend(records.into_iter().map(|(_, _, doc)| doc));
        for hold in holds {
            for side in Some(hold.mine).into_iter().chain(hold.theirs) {
                if let w::snapshot::TextOrBlob::Text(doc) = side {
                    visible.push(doc);
                }
            }
        }
    }
    assert!(
        visible.iter().any(|doc| doc.contains("lemon")),
        "Keep mine lost the holder's text"
    );
}
