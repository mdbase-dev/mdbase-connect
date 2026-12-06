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
    for answer in [
        r::api::HoldResolution::KeepMine,
        r::api::HoldResolution::KeepBoth,
        r::api::HoldResolution::TakeTheirs,
    ] {
        let mut outcomes = Vec::new();
        for room in [false, true] {
            let (_, mut peer, mut holder) = open_pair(&format!("{tag}-{room}"), OLD);
            if room {
                holder.r.room_join(holder.s, RID).unwrap();
            }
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
            assert!(
                holder
                    .r
                    .store()
                    .editor_writes()
                    .unwrap()
                    .iter()
                    .all(|r| r.room_file.is_none())
            );
            assert_eq!(fs::read(holder.file()).unwrap(), replacement);
            assert!(holder.r.store().holds().unwrap().is_empty());
            fs::write(holder.file(), "recovered text").unwrap();
            observe_pair(&mut peer, &mut holder);
            let choices = holder.r.store().holds().unwrap();
            let [choice] = choices.as_slice() else {
                panic!("{choices:?}")
            };
            assert_ne!(choice.id, RID);
            assert_eq!(choice.path, PATH);
            assert_eq!(
                choice.mine,
                w::snapshot::TextOrBlob::Text("recovered text".into())
            );
            assert!(choice.theirs.is_none());
            holder
                .r
                .resolve_hold(holder.s, choice.id, answer.clone())
                .unwrap();
            settle(&mut peer, &mut holder);
            peer.op(Op::Document(Document {
                id: RID,
                base: Some(version("later peer edit")),
                new: Some(version("next peer edit")),
                if_revision: None,
            }));
            observe_pair(&mut peer, &mut holder);
            let views = [&peer, &holder].map(|n| {
                assert_eq!(
                    n.r.store().record(&RID).unwrap().unwrap().doc,
                    "next peer edit"
                );
                (
                    super::sequences::files(n),
                    n.r.confirmed_records()
                        .unwrap()
                        .into_iter()
                        .map(|r| (r.path, r.doc))
                        .collect::<std::collections::BTreeMap<_, _>>(),
                )
            });
            outcomes.push(views);
        }
        assert_eq!(outcomes[0], outcomes[1], "{answer:?}");
    }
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

const ASSIGNED: &str = "notes/a (2).md";

fn assigned_source_choice(
    left: bool,
    draft: bool,
    restart: bool,
    resave: bool,
    offline_answer: bool,
    delete: bool,
    answer: usize,
) {
    let tag =
        format!("assigned-{left}-{draft}-{restart}-{resave}-{offline_answer}-{delete}-{answer}");
    let (svc, mut peer, mut h, mover) = queued_room_rename(&tag, left, draft);
    let at = h.dir.join("vault").join(ASSIGNED);
    let mut mine = if draft { "lemon draft" } else { "lemon" };
    assert_eq!(fs::read_to_string(&at).unwrap(), mine);
    assert!(!h.file().exists());
    if resave {
        mine = "lemon draft again";
        fs::write(&at, mine).unwrap();
        observe_pair(&mut peer, &mut h);
    }
    let deletion = h.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(deletion.mine, w::snapshot::TextOrBlob::Text(String::new()));
    assert_eq!(
        deletion.theirs,
        Some(w::snapshot::TextOrBlob::Text("apple".into()))
    );
    let how = if delete {
        r::api::HoldResolution::KeepMine
    } else {
        r::api::HoldResolution::TakeTheirs
    };
    if offline_answer {
        h.r.resolve_hold(h.s, RID, how.clone()).unwrap();
        assert_eq!(fs::read_to_string(&at).unwrap(), mine);
    }
    if restart {
        h = reopen_choice(&svc, h);
    }
    h.log.faults.offline = false;
    h.r.on_log_push(LogPush::Reconnected);
    observe_pair(&mut peer, &mut h);
    h.advance(ROOM_FILE_RECLAIM_MS);
    observe_pair(&mut peer, &mut h);
    if !offline_answer {
        h.r.resolve_hold(h.s, RID, how).unwrap();
        observe_pair(&mut peer, &mut h);
    }
    for n in [&peer, &h] {
        assert_eq!(n.r.store().record_at(ASSIGNED).unwrap(), Some(mover));
        assert_eq!(
            n.r.store().record_at(PATH).unwrap(),
            (!delete).then_some(RID)
        );
    }
    if draft {
        let hold = h.r.store().hold(&mover).unwrap().unwrap();
        assert_eq!(hold.path, ASSIGNED);
        assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(mine.into()));
        assert_eq!(
            hold.theirs,
            Some(w::snapshot::TextOrBlob::Text("lemon".into()))
        );
        state_after_peer_edit(&mut peer, &mut h, mover, answer);
    } else {
        for node in [&peer, &h] {
            assert!(node.r.store().holds().unwrap().is_empty());
            assert_eq!(
                fs::read_to_string(node.dir.join("vault").join(ASSIGNED)).unwrap(),
                "lemon"
            );
        }
    }
}

fn check_assigned_name(left: bool) {
    for restart in [false, true] {
        for delete in [false, true] {
            assigned_source_choice(left, false, restart, false, false, delete, 0);
            for answer in 0..3 {
                assigned_source_choice(left, true, restart, false, false, delete, answer);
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
        for answer in 0..3 {
            assigned_source_choice(true, true, restart, true, false, false, answer);
        }
    }
}

#[test]
fn answering_a_deletion_offline_leaves_the_other_notes_indexed_draft_alone() {
    for left in [false, true] {
        for delete in [false, true] {
            for answer in 0..3 {
                assigned_source_choice(left, true, false, false, true, delete, answer);
            }
        }
    }
}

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
            fs::rename(
                h.dir.join("vault").join(ASSIGNED),
                h.dir.join("vault").join(LAST),
            )
            .unwrap();
            h.log.faults.offline = false;
            h.r.on_log_push(LogPush::Reconnected);
            settle(&mut peer, &mut h);
            assert_eq!(h.r.store().record_at(SUFFIX).unwrap(), Some(id));
            assert_eq!(
                h.r.store().disk_state(ASSIGNED).and_then(|row| row.id),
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
    fs::rename(
        holder.dir.join("vault").join(ASSIGNED),
        holder.dir.join("vault/notes/c.md"),
    )
    .unwrap();
    holder.log.faults.offline = false;
    holder.r.on_log_push(LogPush::Reconnected);
    settle(&mut peer, &mut holder);
    assert_eq!(
        holder.r.store().record_at("notes/a (2).md").unwrap(),
        Some(mover)
    );
    assert_eq!(
        holder.r.store().disk_state(ASSIGNED).and_then(|row| row.id),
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
    use w::snapshot::TextOrBlob;
    for answer in 0..3 {
        let (mut peer, mut holder, mover) = second_rename_after_peer_replacement(false);
        let choice = holder.r.store().hold(&mover).unwrap().unwrap();
        assert_eq!(choice.path, "notes/c.md");
        assert_eq!(choice.mine, TextOrBlob::Text("lemon local".into()));
        assert_eq!(choice.theirs, Some(TextOrBlob::Text("peer word".into())));
        holder
            .r
            .resolve_hold(holder.s, RID, r::api::HoldResolution::TakeTheirs)
            .unwrap();
        observe_pair(&mut peer, &mut holder);
        let state = state_after_peer_edit(&mut peer, &mut holder, mover, answer);
        let original = if answer == 0 {
            "lemon local later"
        } else {
            "peer word later"
        };
        assert_eq!(state["notes/c.md"], original);
        if answer == 1 {
            assert!(state.values().any(|s| s == "lemon local"));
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

pub(super) fn answer_then_peer_edit(peer: &mut Node, holder: &mut Node, id: B16, answer: usize) {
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
}

pub(super) fn state_after_peer_edit(
    peer: &mut Node,
    holder: &mut Node,
    id: B16,
    answer: usize,
) -> std::collections::BTreeMap<String, String> {
    answer_then_peer_edit(peer, holder, id, answer);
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
fn a_peer_body_confirmed_at_the_new_name_is_remembered_by_the_old_room_row() {
    for snapshot in [false, true] {
        let (svc, mut p, mut h) = bound("moved-confirmed-body");
        p.change(Some(OLD), HEADER);
        settle(&mut p, &mut h);
        let ahead = doc("holder ahead").replace("old", "holder title");
        save_file(&mut p, &mut h, &ahead);
        assert!(h.r.store().hold(&RID).unwrap().is_some());
        // Its indexed source is missing and still within the watcher’s move window.
        fs::remove_file(h.file()).unwrap();
        if snapshot {
            h.log.faults.offline = true;
        }
        move_peer(&mut p);
        if !snapshot {
            settle(&mut p, &mut h);
        }
        let later = HEADER.replace("base", "peer word");
        let version = |s: &str| DocVersion {
            path: DEST.into(),
            doc: Text::Inline(s.into()),
        };
        p.op(Op::Document(Document {
            id: RID,
            base: Some(version(HEADER)),
            new: Some(version(&later)),
            if_revision: None,
        }));
        p.drive();
        if snapshot {
            p.r.build_snapshot_now().unwrap();
            p.drive();
            svc.compact(&COL, p.r.head().seq);
            h.log.faults.offline = false;
            let _ = h.log.poll_pushes();
            h.r.on_log_push(LogPush::Reconnected);
        }
        settle(&mut p, &mut h);
        assert_eq!(h.r.stats.snapshots_installed, u64::from(snapshot));
        assert_eq!(h.r.store().record(&RID).unwrap().unwrap().path, DEST);
        let rows = h.r.store().editor_writes().unwrap();
        let history = rows
            .iter()
            .find(|r| r.path == PATH)
            .and_then(|r| r.room_file.as_ref())
            .unwrap();
        assert_eq!(history.record, RID);
        assert!(
            history.bodies.contains(&revision(b"peer word")),
            "snapshot={snapshot}, history={history:?}"
        );
        release(&mut p, &mut h);
        h.advance(ROOM_FILE_RECLAIM_MS);
        observe_pair(&mut p, &mut h);
        let record = record_text(&h).unwrap();
        let hold = h.r.store().hold(&RID).unwrap();
        assert!(
            record.contains("peer word")
                || hold
                    .and_then(|h| h.theirs)
                    .is_some_and(|s| s == w::snapshot::TextOrBlob::Text(later))
        );
    }
}

#[test]
fn compacted_confirmation_remembers_the_peer_body_after_the_original_record_moves() {
    let (svc, mut p, mut h) = open_pair("compacted-moved-room-body", "a\n");
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    confirm_body(&mut p, &mut h, "a\n", "b\na\n");
    save_file(&mut p, &mut h, "a\na\n");
    release(&mut p, &mut h);
    h.now.0.set(h.now.0.get() + ROOM_FILE_RECLAIM_MS);
    h.r.tick();
    let mut accepted = None;
    for _ in 0..20 {
        for call in h.r.take_log_calls() {
            let append = matches!(call.request, LogRequest::Append(_));
            let response = h.log.call(call.request);
            if append && response.is_ok() {
                h.log.faults.offline = true;
                h.r.on_log_reply(call.id, Err(r::log::LogError::NoResponse));
                accepted = Some(h.r.store().pending(None, 1).unwrap()[0].mutation.id);
                break;
            }
            h.r.on_log_reply(call.id, response);
        }
        if accepted.is_some() {
            break;
        }
        h.r.tick();
    }
    let mutation =
        accepted.expect("the log accepted the room capture without delivering its entry");
    let ahead = "a\na\nlocally ahead";
    fs::write(h.file(), ahead).unwrap();
    h.report(h.s, ahead).unwrap();
    // Its indexed source is missing and still within the watcher’s move window.
    fs::remove_file(h.file()).unwrap();
    p.drive();
    let merged = record_text(&p).unwrap();
    assert_eq!(merged, "b\na\na\n");
    move_peer(&mut p);
    let later = format!("{merged}\nlater peer word");
    let version = |doc: String| DocVersion {
        path: DEST.into(),
        doc: Text::Inline(doc),
    };
    p.op(Op::Document(Document {
        id: RID,
        base: Some(version(merged.clone())),
        new: Some(version(later.clone())),
        if_revision: None,
    }));
    p.drive();
    p.r.build_snapshot_now().unwrap();
    p.drive();
    svc.compact(&COL, p.r.head().seq);
    h.log.faults.offline = false;
    let _ = h.log.poll_pushes();
    h.r.on_log_push(LogPush::Reconnected);
    // Hold any duplicate append response until the snapshot has crossed the
    // accepted entry. Its writer receipt must settle the capture by record ID.
    let mut retries = Vec::new();
    for _ in 0..60 {
        for push in h.log.poll_pushes() {
            h.r.on_log_push(push);
        }
        for call in h.r.take_log_calls() {
            if matches!(call.request, LogRequest::Append(_)) && h.r.stats.snapshots_installed == 0 {
                retries.push(call);
                continue;
            }
            let reply = h.log.call(call.request);
            h.r.on_log_reply(call.id, reply);
        }
        h.r.tick();
        if h.r.stats.snapshots_installed != 0 {
            break;
        }
        assert_eq!(h.r.store().pending_count().unwrap(), 1);
    }
    // The old source ended at handoff. Rejoin X at its confirmed name
    // before delivering the compacted receipt for the capture at the old name.
    let current = h.r.store().record(&RID).unwrap().unwrap();
    fs::write(h.dir.join("vault").join(DEST), &current.doc).unwrap();
    h.r.fence_report(h.s, vec![claim(DEST, false, &current.doc)])
        .unwrap();
    h.r.room_join(h.s, RID).unwrap();
    for call in retries {
        let reply = h.log.call(call.request);
        h.r.on_log_reply(call.id, reply);
    }
    settle(&mut p, &mut h);
    assert_eq!(h.r.stats.snapshots_installed, 1);
    assert_eq!(
        h.r.receipt(h.s, mutation).unwrap().state,
        w::client::ReceiptState::Confirmed
    );
    assert_eq!(h.r.store().record(&RID).unwrap().unwrap().path, DEST);
    let rows = h.r.store().editor_writes().unwrap();
    let merged = revision(merged.as_bytes());
    let later = revision(later.as_bytes());
    assert!(
        rows.iter()
            .filter_map(|r| r.room_file.as_ref())
            .any(|history| history.record == RID
                && history.bodies.contains(&merged)
                && history.bodies.contains(&later)),
        "{rows:?}"
    );
}

#[test]
fn both_room_files_for_the_moved_id_remember_its_next_confirmed_body() {
    use std::collections::BTreeSet;

    let (_, mut p, mut h) = bound("room-history-both-names");
    p.change(Some(OLD), HEADER);
    settle(&mut p, &mut h);
    let draft = doc("holder words").replace("old", "holder title");
    save_file(&mut p, &mut h, &draft);
    // Its indexed source is missing and still within the watcher’s move window.
    fs::remove_file(h.file()).unwrap();
    move_peer(&mut p);
    settle(&mut p, &mut h);
    let dest = h.dir.join("vault").join(DEST);
    fs::write(&dest, &draft).unwrap();
    h.r.fence_report(h.s, vec![claim(DEST, false, &draft)])
        .unwrap();
    h.r.room_join(h.s, RID).unwrap();
    let active = || {
        h.r.store()
            .editor_writes()
            .unwrap()
            .into_iter()
            .filter(|r| r.room_file.as_ref().is_some_and(|v| v.record == RID))
            .map(|r| r.path)
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(active(), BTreeSet::from([PATH.to_owned(), DEST.to_owned()]));
    let later = HEADER.replace("base", "additional peer word");
    let version = |s: &str| DocVersion {
        path: DEST.into(),
        doc: Text::Inline(s.into()),
    };
    p.op(Op::Document(Document {
        id: RID,
        base: Some(version(HEADER)),
        new: Some(version(&later)),
        if_revision: None,
    }));
    settle(&mut p, &mut h);
    let rows = h.r.store().editor_writes().unwrap();
    for path in [PATH, DEST] {
        let history = rows
            .iter()
            .find(|r| r.path == path)
            .and_then(|r| r.room_file.as_ref())
            .unwrap();
        assert!(
            history.bodies.contains(&revision(b"additional peer word")),
            "{path}: {history:?}"
        );
    }
}

#[test]
#[ignore = "#2590: rejecting an offline Keep mine after a peer rename loses the selected body"]
fn rejecting_offline_keep_mine_preserves_the_selected_body_after_edit_or_delete() {
    let mut losses = Vec::new();
    for delete in [false, true] {
        let (_, mut peer, mut holder) = conflicted_pair("r8-offline-answer");
        move_peer(&mut peer);
        holder.drive();
        let offered = holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(offered.mine, w::snapshot::TextOrBlob::Text("lemon".into()));
        assert_eq!(
            offered.theirs,
            Some(w::snapshot::TextOrBlob::Text("apple".into()))
        );
        holder.log.faults.offline = true;
        let answer = holder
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
        if delete {
            peer.op(Op::Delete(w::intent::Delete {
                id: RID,
                if_revision: None,
                base_revision: None,
            }));
            peer.drive();
        }
        holder.log.faults.offline = false;
        holder.r.on_log_push(LogPush::Reconnected);
        for _ in 0..3 {
            holder.advance(310_000);
            observe_pair(&mut peer, &mut holder);
        }
        assert_eq!(
            holder.r.receipt(holder.s, answer.mutation).unwrap().state,
            w::client::ReceiptState::Rejected
        );
        let mut kept = false;
        for node in [&mut peer, &mut holder] {
            kept |= node
                .r
                .confirmed_records()
                .unwrap()
                .iter()
                .any(|r| r.doc == "lemon")
                || super::sequences::files(node)
                    .values()
                    .any(|doc| doc == "lemon")
                || node.r.list_holds(node.s).unwrap().iter().any(|h| {
                    std::iter::once(&h.mine).chain(h.theirs.iter()).any(
                        |side| matches!(side, w::snapshot::TextOrBlob::Text(doc) if doc == "lemon"),
                    )
                });
        }
        if !kept {
            losses.push(if delete {
                "peer deleted"
            } else {
                "peer edited"
            });
        }
    }
    assert!(
        losses.is_empty(),
        "selected lemon is missing after {losses:?}"
    );
}

#[test]
fn r9_failed_cold_capture_file_read_keeps_pending_evidence() {
    let k = "a\n";
    let f = "a\na\n";
    let r = "b\na\n";
    let merged = "b\na\na\n";
    let (svc, mut p, mut h) = open_pair("r9-snap-cold-io", k);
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
    let backup = path.with_extension("saved");
    fs::rename(&path, &backup).unwrap();
    fs::create_dir(&path).unwrap();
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
    let h = reopen(&svc, dir.clone(), 2, now.clone());
    let rows = h.r.store().editor_writes().unwrap();
    assert!(
        rows.iter().any(|r| r.path == PATH && r.room_file.is_some()),
        "{rows:?}"
    );
    assert_eq!(h.r.store().pending_count().unwrap(), 1);
    drop(h);
    fs::remove_dir(&path).unwrap();
    fs::rename(&backup, &path).unwrap();
    let mut h = reopen(&svc, dir, 2, now);
    h.advance(ROOM_FILE_RECLAIM_MS + 3_001);
    observe_pair(&mut p, &mut h);
    assert_eq!(h.r.store().pending_count().unwrap(), 0);
    assert_eq!(record_text(&h).as_deref(), Some(merged));
}

#[test]
fn r9_leave_reads_the_current_claim_when_two_paths_name_the_same_room() {
    use std::collections::BTreeSet;

    let (_, mut p, mut h) = bound("r9-two-owned-rows");
    p.change(Some(OLD), HEADER);
    settle(&mut p, &mut h);
    let draft = doc("draft words").replacen("old", "holder title", 1);
    save_file(&mut p, &mut h, &draft);
    // Its indexed source is missing and still within the watcher’s move window.
    fs::remove_file(h.file()).unwrap();
    move_peer(&mut p);
    settle(&mut p, &mut h);
    let dest = h.dir.join("vault").join(DEST);
    fs::write(&dest, &draft).unwrap();
    h.r.fence_report(
        h.s,
        vec![claim(PATH, false, &draft), claim(DEST, false, &draft)],
    )
    .unwrap();
    h.r.room_join(h.s, RID).unwrap();
    let active = || {
        h.r.store()
            .editor_writes()
            .unwrap()
            .into_iter()
            .filter(|r| r.room_file.as_ref().is_some_and(|v| v.record == RID))
            .map(|r| r.path)
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(active(), BTreeSet::from([PATH.to_owned(), DEST.to_owned()]));
    let latest = doc("second file saved during leave").replace("old", "second title");
    fs::write(&dest, &latest).unwrap();
    assert_ne!(
        h.r.store().disk_revision(DEST),
        Some(revision(latest.as_bytes()))
    );
    h.r.room_leave(h.s, RID).unwrap();
    h.advance(ROOM_FILE_RECLAIM_MS + 1);
    settle(&mut p, &mut h);
    let records = h.r.confirmed_records().unwrap();
    let holds = h.r.store().holds().unwrap();
    let idx = h.r.store().disk_revision(DEST);
    let rows = h.r.store().editor_writes().unwrap();
    assert!(
        idx == Some(revision(latest.as_bytes()))
            || records.iter().any(|row| row.doc == latest)
            || holds
                .iter()
                .any(|h| h.mine == w::snapshot::TextOrBlob::Text(latest.clone())),
        "current file missed by leave: records={records:?} holds={holds:?} rows={rows:?} idx={idx:?}"
    );
}

#[test]
#[ignore = "#2590: a rejected offline answer can lose the selected side"]
fn r8_check_both_offline_keep_mine_suffixes_against_the_pristine_main_log() {
    for delete in [false, true] {
        let (_, mut peer, mut holder) = conflicted_pair("r9-offline-answer-suffixes");
        move_peer(&mut peer);
        holder.drive();
        let offered = holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(offered.mine, w::snapshot::TextOrBlob::Text("lemon".into()));
        assert_eq!(
            offered.theirs,
            Some(w::snapshot::TextOrBlob::Text("apple".into()))
        );
        holder.log.faults.offline = true;
        let answer = holder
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
        if delete {
            peer.op(Op::Delete(w::intent::Delete {
                id: RID,
                if_revision: None,
                base_revision: None,
            }));
            peer.drive();
        }
        holder.log.faults.offline = false;
        holder.r.on_log_push(LogPush::Reconnected);
        for _ in 0..3 {
            holder.advance(310_000);
            observe_pair(&mut peer, &mut holder);
        }
        assert_eq!(
            holder.r.receipt(holder.s, answer.mutation).unwrap().state,
            w::client::ReceiptState::Rejected
        );
        assert!(
            [&mut peer, &mut holder].into_iter().any(|n| {
                n.r.confirmed_records()
                    .unwrap()
                    .iter()
                    .any(|r| r.doc.contains("lemon"))
                    || super::sequences::files(n)
                        .values()
                        .any(|s| s.contains("lemon"))
                    || n.r.list_holds(n.s).unwrap().iter().any(|h| {
                        [Some(&h.mine), h.theirs.as_ref()].into_iter().flatten().any(|side| {
                        matches!(side, w::snapshot::TextOrBlob::Text(s) if s.contains("lemon"))
                    })
                    })
            }),
            "the rejected answer must retain the selected lemon (delete={delete})"
        );
    }
}

#[test]
fn r10_two_file_leave_order_and_owner() {
    for destination in ["notes/b.md", "notes/0.md"] {
        for split in [false, true] {
            let (_, mut p, mut h) =
                bound(&format!("r10-leave-{}-{split}", destination.as_bytes()[6]));
            p.change(Some(OLD), HEADER);
            settle(&mut p, &mut h);
            let draft = doc("draft words").replace("old", "holder title");
            save_file(&mut p, &mut h, &draft);
            // Its indexed source is missing and still within the watcher’s move window.
            fs::remove_file(h.file()).unwrap();
            p.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: destination.into(),
                if_revision: None,
                update_refs: false,
            }));
            p.drive();
            settle(&mut p, &mut h);
            let dest = h.dir.join("vault").join(destination);
            fs::write(&dest, &draft).unwrap();
            h.r.fence_report(h.s, vec![claim(PATH, false, &draft)])
                .unwrap();
            h.r.room_join(h.s, RID).unwrap();
            let session = if split { session(&mut h.r) } else { h.s };
            let mut claims = vec![claim(destination, false, &draft)];
            if !split {
                claims.push(claim(PATH, false, &draft));
            }
            h.r.fence_report(session, claims).unwrap();
            h.r.room_join(session, RID).unwrap();
            assert_eq!(
                h.r.store()
                    .editor_writes()
                    .unwrap()
                    .iter()
                    .filter(|r| r.room_file.as_ref().is_some_and(|v| v.record == RID))
                    .count(),
                2
            );
            let latest = doc("save at current name").replace("old", "latest");
            fs::write(&dest, &latest).unwrap();
            if split {
                assert!(
                    h.r.fence_report(
                        h.s,
                        vec![
                            claim(PATH, false, &draft),
                            claim(destination, false, &draft)
                        ]
                    )
                    .is_err()
                );
                h.r.room_leave(h.s, RID).unwrap();
                assert_ne!(
                    h.r.store().disk_revision(destination),
                    Some(revision(latest.as_bytes()))
                );
                h.r.room_send(session, RID, vec![5]).unwrap();
            }
            h.r.room_leave(session, RID).unwrap();
            h.advance(ROOM_FILE_RECLAIM_MS + 1);
            settle(&mut p, &mut h);
            assert!(
                h.r.store().disk_revision(destination) == Some(revision(latest.as_bytes()))
                    || h.r
                        .store()
                        .record(&RID)
                        .unwrap()
                        .is_some_and(|r| r.doc == latest)
                    || h.r
                        .store()
                        .holds()
                        .unwrap()
                        .iter()
                        .any(|h| h.mine == w::snapshot::TextOrBlob::Text(latest.clone())),
                "{destination} split={split}: missed current save"
            );
        }
    }
}

#[test]
fn r10_leave_observes_both_files() {
    for destination in ["notes/b.md", "notes/0.md"] {
        for split in [false, true] {
            let (_, mut p, mut h) =
                bound(&format!("r10-both-{}-{split}", destination.as_bytes()[6]));
            p.change(Some(OLD), HEADER);
            settle(&mut p, &mut h);
            let draft = doc("draft words").replace("old", "holder title");
            save_file(&mut p, &mut h, &draft);
            // Its indexed source is missing and still within the watcher’s move window.
            fs::remove_file(h.file()).unwrap();
            p.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: destination.into(),
                if_revision: None,
                update_refs: false,
            }));
            p.drive();
            settle(&mut p, &mut h);
            let dest = h.dir.join("vault").join(destination);
            fs::write(&dest, &draft).unwrap();
            h.r.fence_report(h.s, vec![claim(PATH, false, &draft)])
                .unwrap();
            h.r.room_join(h.s, RID).unwrap();
            let session = if split { session(&mut h.r) } else { h.s };
            let mut claims = vec![claim(destination, false, &draft)];
            if !split {
                claims.push(claim(PATH, false, &draft));
            }
            h.r.fence_report(session, claims).unwrap();
            h.r.room_join(session, RID).unwrap();
            assert_eq!(
                h.r.store()
                    .editor_writes()
                    .unwrap()
                    .iter()
                    .filter(|r| r.room_file.as_ref().is_some_and(|v| v.record == RID))
                    .count(),
                2
            );
            let latest = doc("save at current name").replace("old", "latest");
            let old_latest = doc("save at old name").replace("old", "old changed");
            fs::write(h.file(), &old_latest).unwrap();
            fs::write(&dest, &latest).unwrap();
            if split {
                assert!(
                    h.r.fence_report(
                        h.s,
                        vec![
                            claim(PATH, false, &draft),
                            claim(destination, false, &draft)
                        ]
                    )
                    .is_err()
                );
                h.r.room_leave(h.s, RID).unwrap();
                assert_ne!(
                    h.r.store().disk_revision(destination),
                    Some(revision(latest.as_bytes()))
                );
                h.r.room_send(session, RID, vec![5]).unwrap();
            }
            h.r.room_leave(session, RID).unwrap();
            h.advance(ROOM_FILE_RECLAIM_MS + 1);
            settle(&mut p, &mut h);
            // Recreating the missing old file does not make it X's current
            // file. Its content still has to survive ordinary ingestion.
            observe_pair(&mut p, &mut h);
            let old_visible = fs::read_to_string(h.file()).ok().as_ref() == Some(&old_latest)
                || h.r
                    .confirmed_records()
                    .unwrap()
                    .iter()
                    .any(|r| r.doc == old_latest)
                || h.r
                    .store()
                    .holds()
                    .unwrap()
                    .iter()
                    .any(|q| q.mine == w::snapshot::TextOrBlob::Text(old_latest.clone()));
            assert!(old_visible, "{destination} split={split}: missed old save");
            assert!(
                h.r.store().disk_revision(destination) == Some(revision(latest.as_bytes()))
                    || h.r
                        .store()
                        .record(&RID)
                        .unwrap()
                        .is_some_and(|r| r.doc == latest)
                    || h.r
                        .store()
                        .holds()
                        .unwrap()
                        .iter()
                        .any(|h| h.mine == w::snapshot::TextOrBlob::Text(latest.clone())),
                "{destination} split={split}: missed current save"
            );
        }
    }
}

#[test]
fn an_answer_after_a_handed_off_exit_capture_matches_the_ordinary_choice() {
    use r::api::HoldResolution::{KeepBoth, KeepMine, TakeTheirs, Use};

    for answer in [KeepMine, TakeTheirs, KeepBoth, Use("kumquat".into())] {
        let mut controls = Vec::new();
        for mode in ["ordinary", "queued", "sent"] {
            let (_, mut p, mut h) = open_pair("handed-off-receipt", "pear");
            if mode == "ordinary" {
                release(&mut p, &mut h);
                h.log.faults.offline = true;
                save_file(&mut p, &mut h, "lemon");
                p.change(Some("pear"), "apple");
                p.drive();
                h.log.faults.offline = false;
                h.r.on_log_push(LogPush::Reconnected);
                settle(&mut p, &mut h);
                move_peer(&mut p);
            } else {
                h.r.room_join(h.s, RID).unwrap();
                p.r.room_join(p.s, RID).unwrap();
                save_file(&mut p, &mut h, "lemon");
                release(&mut p, &mut h);
                if mode == "queued" {
                    h.r.on_log_push(LogPush::Disconnected);
                    h.log.faults.offline = true;
                }
                h.now.0.set(h.now.0.get() + ROOM_FILE_RECLAIM_MS);
                h.r.tick();
                let capture = h.r.store().pending(None, 1).unwrap()[0].mutation.id;
                let mut sent = None;
                for _ in 0..if mode == "sent" { 8 } else { 0 } {
                    for call in h.r.take_log_calls() {
                        if matches!(call.request, LogRequest::Append(_)) {
                            assert!(sent.replace(call).is_none());
                        } else {
                            let reply = h.log.call(call.request);
                            h.r.on_log_reply(call.id, reply);
                        }
                    }
                    h.r.tick();
                }
                assert_eq!(sent.is_some(), mode == "sent");
                checkpoint(&mut p, "pear", "apple");
                p.drive();
                move_peer(&mut p);
                if let Some(call) = sent {
                    for push in h.log.poll_pushes() {
                        h.r.on_log_push(push);
                    }
                    let reply = h.log.call(call.request);
                    h.r.on_log_reply(call.id, reply);
                } else {
                    h.log.faults.offline = false;
                    h.r.on_log_push(LogPush::Reconnected);
                }
                settle(&mut p, &mut h);
                assert_eq!(
                    h.r.receipt(h.s, capture).unwrap().state,
                    w::client::ReceiptState::Rejected
                );
                assert_eq!(h.r.refused_files().count(), 0);
            }
            settle(&mut p, &mut h);
            assert_original_choice(&mut h, PATH, "lemon", "apple");
            assert!(h.r.store().editor_writes().unwrap().is_empty());
            h.now.0.set(1_700_000_310_000);
            h.r.testing_set_entropy(Box::new(r::crypto::TestEntropy::new(84)));
            h.r.resolve_hold(h.s, RID, answer.clone()).unwrap();
            let mut outcome = Vec::new();
            for later in [false, true] {
                if later {
                    let doc = p.r.store().record(&RID).unwrap().unwrap();
                    let at = |text| DocVersion {
                        path: doc.path.clone(),
                        doc: Text::Inline(text),
                    };
                    p.op(Op::Document(Document {
                        id: RID,
                        base: Some(at(doc.doc.clone())),
                        new: Some(at(format!("{} later", doc.doc))),
                        if_revision: None,
                    }));
                }
                settle(&mut p, &mut h);
                h.advance(310_000);
                observe_pair(&mut p, &mut h);
                for node in [&p, &h] {
                    let rows = node
                        .r
                        .confirmed_records()
                        .unwrap()
                        .into_iter()
                        .map(|r| (r.path, (r.id, r.doc)))
                        .collect::<std::collections::BTreeMap<_, _>>();
                    let files = super::sequences::files(node);
                    let holds = node.r.store().holds().unwrap();
                    if answer == KeepBoth {
                        assert!(holds.is_empty());
                        assert_eq!(files[DEST], if later { "apple later" } else { "apple" });
                        assert!(
                            files
                                .iter()
                                .any(|(p, d)| p.contains("(conflict ") && d == "lemon")
                        );
                    }
                    outcome.push((rows, files, holds));
                }
            }
            controls.push(outcome);
        }
        assert_eq!(controls[0], controls[1], "queued capture, {answer:?}");
        assert_eq!(controls[0], controls[2], "sent capture, {answer:?}");
    }
}
