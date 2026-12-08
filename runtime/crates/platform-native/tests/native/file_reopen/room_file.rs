use super::*;
use r::replica::ROOM_FILE_RECLAIM_MS;

const OLD: &str = "---\nstatus: old\n---\nbase";
const HEADER: &str = "---\nstatus: new\n---\nbase";
const AHEAD: &str = "---\nstatus: old\n---\ntyping";
const BOTH: &str = "---\nstatus: new\n---\ntyping";

fn checkpoint(n: &mut Node, from: &str, to: &str) -> B16 {
    // Model actual typing edits, including insertions at either end.
    let before: Vec<_> = from.chars().collect();
    let after: Vec<_> = to.chars().collect();
    let start = before
        .iter()
        .zip(&after)
        .take_while(|(a, b)| a == b)
        .count();
    let suffix = before[start..]
        .iter()
        .rev()
        .zip(after[start..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let u = w::intent::Update {
        id: RID,
        patch: None,
        unset: None,
        add: None,
        remove: None,
        body: None,
        body_base: Some(revision(from.as_bytes())),
        body_base_text: None,
        base: None,
        body_edits: Some(vec![w::intent::BodyEdit {
            start: start as u64,
            end: (before.len() - suffix) as u64,
            insert: after[start..after.len() - suffix].iter().collect(),
        }]),
        if_revision: Some(n.r.store().record(&RID).unwrap().unwrap().revision),
        update_refs: None,
    };
    n.r.submit(
        n.s,
        SubmitParams {
            ops: vec![Op::Update(u)],
            room: Some(w::common::Bytes(vec![7])),
            wait: None,
            mutation_id: None,
            conflict_mode: None,
            timezone: None,
            allow_partial: None,
            mutation_ids: None,
            dry_run: None,
            include: None,
            validation: None,
            source: None,
        },
    )
    .unwrap()
    .remove(0)
    .mutation
}

fn clean(h: &mut Node, file: &str) {
    h.r.fence_report(
        h.s,
        vec![FenceEditor {
            path: PATH.into(),
            dirty: false,
            buffer: revision(file.as_bytes()),
        }],
    )
    .unwrap();
}

fn confirm_body(p: &mut Node, h: &mut Node, from: &str, to: &str) {
    checkpoint(p, from, to);
    p.drive();
    h.drive();
}

fn bound(tag: &str) -> (FakeLogService, Node, Node) {
    let (svc, peer, mut holder) = open_pair(tag, OLD);
    holder.r.room_join(holder.s, RID).unwrap();
    (svc, peer, holder)
}

fn settle(p: &mut Node, h: &mut Node) {
    for _ in 0..3 {
        h.drive();
        p.drive();
    }
}

fn release(p: &mut Node, h: &mut Node) {
    h.r.fence_report(h.s, vec![]).unwrap();
    settle(p, h);
}

fn assert_bodies(p: &Node, h: &Node, peer: &str, record: &str, file: &str) {
    assert_eq!(record_text(p).as_deref(), Some(peer), "peer record");
    assert_eq!(fs::read_to_string(p.file()).unwrap(), peer, "peer file");
    assert_eq!(record_text(h).as_deref(), Some(record), "holder record");
    assert_eq!(fs::read_to_string(h.file()).unwrap(), file, "holder file");
}

#[test]
fn owner_leaving_captures_once_even_when_another_member_stays() {
    for drop_path in [false, true] {
        let (_, mut p, mut h) = bound("rf-leave");
        let spectator = session(&mut h.r);
        h.r.room_join(spectator, RID).unwrap();
        let seq = p.r.head().seq;
        save_file(&mut p, &mut h, AHEAD);
        assert_eq!(p.r.head().seq, seq);
        if drop_path {
            h.r.fence_report(h.s, vec![]).unwrap();
        } else {
            h.r.room_leave(h.s, RID).unwrap();
            assert_eq!(p.r.head().seq, seq);
            clean(&mut h, AHEAD);
        }
        h.advance(ROOM_FILE_RECLAIM_MS);
        p.drive();
        h.drive();
        p.drive();
        assert_eq!(p.r.head().seq, seq + 1);
        save_file(&mut p, &mut h, BOTH);
        assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, BOTH);
        assert_eq!(p.r.head().seq, seq + 2);
    }
}

#[test]
fn crash_recovers_ahead_bytes_after_grace_without_rewriting_them() {
    for offline in [AHEAD, BOTH] {
        let (svc, mut p, mut h) = bound("rf-crash");
        let seq = p.r.head().seq;
        save_file(&mut p, &mut h, AHEAD);
        let (dir, now, file) = (h.dir.clone(), h.now.clone(), h.file());
        drop(h);
        fs::write(&file, offline).unwrap();
        let mut h = reopen(&svc, dir, 2, now);
        h.observe();
        p.drive();
        assert_eq!(fs::read_to_string(&file).unwrap(), offline);
        assert_eq!(p.r.head().seq, seq);
        h.advance(ROOM_FILE_RECLAIM_MS);
        p.drive();
        assert_eq!(fs::read_to_string(file).unwrap(), offline);
        assert_eq!(p.r.head().seq, seq + 1);
        assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, offline);
    }
}

#[test]
fn room_exit_uses_a_remembered_body_before_the_deadline() {
    let (_, mut p, mut h) = open_pair("remembered-body", "abc");
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    confirm_body(&mut p, &mut h, "abc", "a");
    confirm_body(&mut p, &mut h, "a", "abc");
    let head = p.r.head().seq;
    save_file(&mut p, &mut h, "a");
    release(&mut p, &mut h);
    assert_bodies(&p, &h, "abc", "abc", "abc");
    assert!(h.r.store().hold(&RID).unwrap().is_none());
    assert_eq!(p.r.head().seq, head);
}

#[test]
fn room_exit_merges_typing_in_independent_paragraphs() {
    let base = "A\n\nseparator\n\nB";
    let first = "Ax\n\nseparator\n\nB";
    let last = "A\n\nseparator\n\nBx";
    let merged = "Ax\n\nseparator\n\nBx";
    for (record, file) in [(first, last), (last, first)] {
        for held in [false, true] {
            let (_, mut p, mut h) = open_pair("paragraph-merge", base);
            p.r.room_join(p.s, RID).unwrap();
            h.r.room_join(h.s, RID).unwrap();
            confirm_body(&mut p, &mut h, base, record);
            let seq = p.r.head().seq;
            save_file(&mut p, &mut h, file);
            h.r.room_leave(h.s, RID).unwrap();
            if held {
                clean(&mut h, file);
            } else {
                release(&mut p, &mut h);
            }
            settle(&mut p, &mut h);
            assert_bodies(&p, &h, record, record, file);
            h.advance(ROOM_FILE_RECLAIM_MS);
            settle(&mut p, &mut h);
            if held {
                let mut buffer = file.to_owned();
                answer_requests(&mut h, &mut buffer);
                assert_eq!(buffer, merged);
                save_file(&mut p, &mut h, &buffer);
                clean(&mut h, &buffer);
            }
            settle(&mut p, &mut h);
            assert!(h.r.store().hold(&RID).unwrap().is_none());
            assert_bodies(&p, &h, merged, merged, merged);
            assert_eq!(p.r.head().seq, seq + 1);
        }
    }
}

fn peer_move(rename: bool) -> Op {
    if rename {
        Op::Rename(w::intent::Rename {
            id: RID,
            from: PATH.into(),
            to: "notes/b.md".into(),
            update_refs: false,
            if_revision: None,
        })
    } else {
        Op::Delete(w::intent::Delete {
            id: RID,
            base_revision: None,
            if_revision: None,
        })
    }
}

fn released(h: &mut Node) -> bool {
    h.r.take_pushes().into_iter().any(|(s, event)| {
        s == h.s
            && matches!(
                event,
                Push::RoomEnd {
                    record: RID,
                    reason: "file_released"
                }
            )
    })
}

#[test]
fn peer_delete_offers_the_verified_draft_on_the_original_note() {
    let (_, mut peer, mut holder) = bound("peer-delete");
    save_file(&mut peer, &mut holder, AHEAD);
    peer.op(peer_move(false));
    settle(&mut peer, &mut holder);
    let hold = holder
        .r
        .store()
        .hold(&RID)
        .unwrap()
        .expect("original note offers draft");
    assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(AHEAD.into()));
    assert!(released(&mut holder));
    assert!(holder.r.room_send(holder.s, RID, vec![1]).is_err());
}

#[test]
fn verified_peer_move_preserves_an_ahead_file_and_its_claim_through_stale_reports() {
    for snapshot in [false, true] {
        let (svc, mut p, mut h) = bound("peer-move-ahead");
        save_file(&mut p, &mut h, AHEAD);
        p.op(peer_move(true));
        p.drive();
        if snapshot {
            let seq = p.r.head().seq;
            p.r.build_snapshot_now().unwrap();
            p.drive();
            svc.compact(&COL, seq);
            let _ = h.log.poll_pushes();
            h.r.on_log_push(LogPush::Reconnected);
        }
        settle(&mut p, &mut h);
        if snapshot {
            assert_eq!(h.r.stats.snapshots_installed, 1);
        }
        let path = "notes/b.md";
        assert!(!h.file().exists());
        assert_eq!(
            fs::read_to_string(h.dir.join("vault").join(path)).unwrap(),
            AHEAD
        );
        assert!(h.r.store().hold(&RID).unwrap().is_none());
        assert!(!released(&mut h));
        h.report(h.s, AHEAD).unwrap();
        let at_new = FenceEditor {
            path: path.into(),
            dirty: true,
            buffer: revision(AHEAD.as_bytes()),
        };
        let other = session(&mut h.r);
        assert!(h.r.fence_report(other, vec![at_new.clone()]).is_err());
        h.r.fence_report(h.s, vec![at_new.clone()]).unwrap();
        h.report(h.s, AHEAD).unwrap();
        h.r.fence_report(other, vec![at_new]).unwrap();
    }
}

#[test]
fn reopening_after_the_destination_create_recovers_the_moved_room_file() {
    let (svc, mut p, mut h) = bound("interrupted-room-move");
    save_file(&mut p, &mut h, AHEAD);
    let old = h.r.store().editor_writes().unwrap().pop().unwrap();
    p.op(peer_move(true));
    settle(&mut p, &mut h);
    let to = "notes/b.md";
    // Reconstruct the durable cut between the two FileStore publish operations:
    // the confirmed rename and the indexed destination exist, the indexed
    // source and its old editor row have not yet been removed.
    h.r.store_mut()
        .commit(Tx {
            editor_writes_del: vec![(to.into(), false)],
            editor_writes_put: vec![old],
            publish: vec![Publish::Write {
                id: Some(RID),
                path: PATH.into(),
                expect: Expect::Absent,
                content: Content::Text(AHEAD.into()),
            }],
            ..Tx::default()
        })
        .unwrap();
    let (dir, now) = (h.dir.clone(), h.now.clone());
    drop(h);
    let h = reopen(&svc, dir, 2, now);
    assert!(!h.file().exists());
    assert_eq!(
        fs::read_to_string(h.dir.join("vault").join(to)).unwrap(),
        AHEAD
    );
    let rows = h.r.store().editor_writes().unwrap();
    assert!(
        rows.iter()
            .any(|row| row.path == to && row.room_file.as_ref().is_some_and(|r| r.record == RID))
    );
    assert!(rows.iter().all(|row| row.path != PATH));
}

#[test]
fn moving_or_removing_the_file_releases_the_editor() {
    for rename in [false, true] {
        let (_, mut p, mut h) = bound("disk-ends-binding");
        if rename {
            save_file(&mut p, &mut h, AHEAD);
            fs::rename(h.file(), h.dir.join("vault/notes/b.md")).unwrap();
        } else {
            fs::remove_file(h.file()).unwrap();
        }
        observe_pair(&mut p, &mut h);
        h.advance(4_000);
        h.observe();
        settle(&mut p, &mut h);
        assert!(released(&mut h));
        assert!(h.r.room_send(h.s, RID, vec![1]).is_err());
        if rename {
            assert_eq!(
                p.r.store().record(&RID).unwrap().unwrap().path,
                "notes/b.md"
            );
            assert_eq!(record_text(&p).as_deref(), Some(AHEAD));
            assert_eq!(
                fs::read_to_string(h.dir.join("vault/notes/b.md")).unwrap(),
                AHEAD
            );
            h.r.fence_report(
                h.s,
                vec![FenceEditor {
                    path: "notes/b.md".into(),
                    dirty: false,
                    buffer: revision(AHEAD.as_bytes()),
                }],
            )
            .unwrap();
            h.r.room_join(h.s, RID).unwrap();
        }
    }
}

#[test]
fn a_conflicting_title_ends_the_room_and_offers_the_saved_document() {
    let (_, mut p, mut h) = bound("header-ends-binding");
    let mine = AHEAD.replace("old", "local");
    p.change(Some(OLD), HEADER);
    settle(&mut p, &mut h);
    let (callback, _) = h.callback();
    h.r.fence_result(h.s, callback, FenceResult::BufferChanged(mine.clone()))
        .unwrap();
    save_file(&mut p, &mut h, &mine);
    let hold =
        h.r.store()
            .hold(&RID)
            .unwrap()
            .expect("ordinary header choice");
    assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(mine));
    assert!(h.r.room_send(h.s, RID, vec![1]).is_err());
    assert!(h.r.room_join(h.s, RID).is_err());
}

#[test]
fn a_reconnected_editor_can_reclaim_its_saved_draft() {
    for restart in [false, true] {
        let (svc, mut p, mut h) = bound("reclaim-binding");
        save_file(&mut p, &mut h, AHEAD);
        if restart {
            let (dir, now) = (h.dir.clone(), h.now.clone());
            drop(h);
            h = reopen(&svc, dir, 2, now);
        } else {
            h.r.close(h.s);
            h.s = session(&mut h.r);
        }
        h.report(h.s, AHEAD).unwrap();
        h.r.room_join(h.s, RID).unwrap();
        h.advance(ROOM_FILE_RECLAIM_MS + 1);
        p.drive();
        assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
        assert_eq!(record_text(&p).as_deref(), Some(OLD));
        assert!(h.r.store().hold(&RID).unwrap().is_none());
    }
}

#[test]
fn generated_saves_remain_in_their_note_or_its_offered_sides() {
    // Vary which device types first, how the editor exits and whether the peer
    // edits the same line. Each device saves one unique word on the same note.
    for seed in 0..32 {
        let base = "north\n\nsouth";
        let local = format!("holder{seed}");
        let remote = format!("peer{seed}");
        let file = base.replace("north", &local);
        let record = base.replace(if seed & 1 == 0 { "north" } else { "south" }, &remote);
        let (svc, mut p, mut h) = open_pair("generated-room-save", base);
        p.r.room_join(p.s, RID).unwrap();
        h.r.room_join(h.s, RID).unwrap();
        if seed & 2 == 0 {
            confirm_body(&mut p, &mut h, base, &record);
        }
        save_file(&mut p, &mut h, &file);
        if seed & 2 != 0 {
            confirm_body(&mut p, &mut h, base, &record);
        }
        match (seed >> 2) % 4 {
            0 => {
                h.r.room_leave(h.s, RID).unwrap();
            }
            1 => {
                h.r.fence_report(h.s, vec![]).unwrap();
            }
            2 => {
                h.r.close(h.s);
            }
            _ => {
                let (dir, now) = (h.dir.clone(), h.now.clone());
                drop(h);
                h = reopen(&svc, dir, 2, now);
            }
        }
        h.advance(ROOM_FILE_RECLAIM_MS + 1);
        settle(&mut p, &mut h);
        if seed & 16 != 0 {
            h.observe();
            settle(&mut p, &mut h);
        }
        let hold = h.r.store().hold(&RID).unwrap();
        for word in [&local, &remote] {
            let confirmed = record_text(&p).unwrap();
            let offered = hold.as_ref().is_some_and(|h| {
                [Some(&h.mine),h.theirs.as_ref()].into_iter().flatten().any(|side|
                    matches!(side,w::snapshot::TextOrBlob::Text(doc) if doc.contains(word)))
            });
            assert!(
                confirmed.contains(word) || offered,
                "seed {seed}, missing {word}, record {confirmed:?}, choice {hold:?}"
            );
        }
        if seed & 1 == 0 {
            assert!(
                hold.is_some(),
                "seed {seed}: overlapping replacements need both sides"
            );
        }
    }
}

#[test]
fn an_unbound_note_has_the_same_files_and_records_with_another_room_open() {
    let run = |room| {
        let (_, mut peer, mut holder) = open_pair("ordinary-neighbour", OLD);
        if room {
            holder.r.room_join(holder.s, RID).unwrap();
        }
        let other = B16([88; 16]);
        let path = "notes/ordinary.md";
        peer.op(Op::Create(Create {
            id: other,
            path: Some(path.into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline("ordinary".into())),
        }));
        settle(&mut peer, &mut holder);
        fs::write(holder.dir.join("vault").join(path), "ordinary saved").unwrap();
        observe_pair(&mut peer, &mut holder);
        let states = [&peer, &holder].map(|node| {
            (
                node.r.store().record(&other).unwrap().unwrap().doc,
                fs::read_to_string(node.dir.join("vault").join(path)).unwrap(),
                node.r.store().hold(&other).unwrap(),
            )
        });
        for (doc, file, choice) in &states {
            assert_eq!(doc, "ordinary saved");
            assert_eq!(file, doc);
            assert!(choice.is_none());
        }
        states
    };
    assert_eq!(run(true), run(false));
}

#[test]
fn overlapping_continuations_offer_both_saved_documents() {
    let base = "A\n\nB";
    let remote = "Ax\n\nB!";
    let local = "A\n\nx\n\nB!";
    let (_, mut p, mut h) = open_pair("overlap-at-exit", base);
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    confirm_body(&mut p, &mut h, base, "A\n\nB!");
    confirm_body(&mut p, &mut h, "A\n\nB!", remote);
    save_file(&mut p, &mut h, local);
    h.r.fence_report(h.s, vec![]).unwrap();
    h.advance(ROOM_FILE_RECLAIM_MS);
    settle(&mut p, &mut h);
    let choice = h.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(choice.mine, w::snapshot::TextOrBlob::Text(local.into()));
    assert_eq!(
        choice.theirs,
        Some(w::snapshot::TextOrBlob::Text(remote.into()))
    );
}

#[test]
fn a_peer_typing_on_after_the_holder_vanishes_leaves_one_copy() {
    // The file was saved while the peer was mid-sentence, at the end of a note
    // with and without a final newline and inside one.
    for (base, saved, later) in [
        ("para", "para hel", "para hello wor"),
        ("para\n", "para hel\n", "para hello wor\n"),
        (
            "a\n\nb\n\nc\n",
            "a\n\nb hel\n\nc\n",
            "a\n\nb hello wor\n\nc\n",
        ),
    ] {
        for restart in [false, true] {
            let (svc, mut p, mut h) = open_pair("typed-on", base);
            p.r.room_join(p.s, RID).unwrap();
            h.r.room_join(h.s, RID).unwrap();
            save_file(&mut p, &mut h, saved);
            confirm_body(&mut p, &mut h, base, later);
            if restart {
                let (dir, now) = (h.dir.clone(), h.now.clone());
                drop(h);
                h = reopen(&svc, dir, 2, now);
            } else {
                h.r.close(h.s);
            }
            h.advance(ROOM_FILE_RECLAIM_MS + 1);
            settle(&mut p, &mut h);
            assert!(h.r.store().hold(&RID).unwrap().is_none());
            assert_bodies(&p, &h, later, later, later);
        }
    }
}

#[test]
fn a_deletion_the_peer_never_saw_is_offered_when_the_peer_typed_on() {
    let (_, mut p, mut h) = open_pair("typed-on-deletion", "hello world");
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    save_file(&mut p, &mut h, "hello");
    confirm_body(&mut p, &mut h, "hello world", "hello world!");
    h.r.close(h.s);
    h.advance(ROOM_FILE_RECLAIM_MS + 1);
    settle(&mut p, &mut h);
    let choice = h.r.store().hold(&RID).unwrap().expect("both sides");
    assert_eq!(choice.mine, w::snapshot::TextOrBlob::Text("hello".into()));
}

#[test]
fn a_peer_rename_moves_a_file_saved_part_way_through_a_sentence() {
    let base = "opening line\nlast sentence";
    let saved = "opening line\nlast sentence while renaming";
    let confirmed = "opening line\nlast sentence while renaming one two";
    let (_, mut p, mut h) = open_pair("rename-typed-on", base);
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    save_file(&mut p, &mut h, saved);
    confirm_body(&mut p, &mut h, base, confirmed);
    p.op(peer_move(true));
    settle(&mut p, &mut h);
    assert!(h.r.store().holds().unwrap().is_empty());
    assert!(!h.file().exists());
    let moved = h.dir.join("vault/notes/b.md");
    assert_eq!(fs::read_to_string(&moved).unwrap(), saved);
    // The checkpoint still uses the same room at the new path.
    assert!(!released(&mut h));
    let all = format!("{confirmed} three");
    checkpoint(&mut h, confirmed, &all);
    settle(&mut p, &mut h);
    h.r.room_leave(h.s, RID).unwrap();
    settle(&mut p, &mut h);
    assert_eq!(record_text(&p).as_deref(), Some(all.as_str()));
    assert_eq!(fs::read_to_string(&moved).unwrap(), saved);
    let (cb, request) = h.callback();
    assert_eq!(request.path, "notes/b.md");
    h.r.fence_result(h.s, cb, FenceResult::Applied).unwrap();
    fs::write(&moved, &all).unwrap();
    observe_pair(&mut p, &mut h);
    assert!(h.r.store().holds().unwrap().is_empty());
    h.r.fence_report(
        h.s,
        vec![FenceEditor {
            path: "notes/b.md".into(),
            dirty: false,
            buffer: revision(all.as_bytes()),
        }],
    )
    .unwrap();
    h.r.room_join(h.s, RID).unwrap();
}

mod receiving_rename {
    use super::*;

    const BASE: &str = "Alpha\nBeta\n";
    const PREFIX: &str = "Alpha\nBeta one two three\n";
    const TYPING: &str = "Alpha\nBeta one two three four fi\n";
    const FINISHED: &str = "Alpha\nBeta one two three four five six seven eight\n";
    const MOVED: &str = "notes/b.md";

    fn renamed_while_typing(tag: &str) -> (Node, Node) {
        let (_, mut a, mut b) = open_pair(tag, BASE);
        a.report(a.s, BASE).unwrap();
        a.r.room_join(a.s, RID).unwrap();
        b.r.room_join(b.s, RID).unwrap();

        // Both room buffers received the prefix. A saved it. B checkpointed it,
        // kept typing, and has not yet flushed its dirty buffer to its own file.
        confirm_body(&mut b, &mut a, BASE, PREFIX);
        save_file(&mut b, &mut a, PREFIX);
        b.report(b.s, TYPING).unwrap();
        assert_eq!(fs::read_to_string(b.file()).unwrap(), BASE);
        assert_eq!(record_text(&b).as_deref(), Some(PREFIX));
        b.r.take_pushes();

        fs::rename(a.file(), a.dir.join("vault").join(MOVED)).unwrap();
        observe_pair(&mut b, &mut a);
        settle(&mut a, &mut b);
        assert!(!b.file().exists());
        assert_eq!(b.r.store().record(&RID).unwrap().unwrap().path, MOVED);
        (a, b)
    }

    #[test]
    fn a_peer_move_keeps_the_saved_bytes_of_the_dirty_receiving_editor() {
        let (_, mut b) = renamed_while_typing("receiving-move");
        let pushes = b.r.take_pushes();
        // This move changed only the path. Neither a room body update nor a
        // fence callback should be needed to move B's existing file.
        assert!(pushes.iter().any(|(_, p)| matches!(
            p,
            Push::RoomEntry {
                record: RID,
                body: None,
                data: None,
                reset: false,
                ..
            }
        )));
        assert!(
            !pushes
                .iter()
                .any(|(_, p)| matches!(p, Push::FenceApply { .. }))
        );
        assert_eq!(
            fs::read_to_string(b.dir.join("vault").join(MOVED)).unwrap(),
            BASE,
            "reloading different file bytes into the dirty pane can apply its own typing twice"
        );
    }

    #[test]
    fn autosaves_at_the_renamed_path_do_not_conflict_with_the_writers_own_checkpoint() {
        let (mut a, mut b) = renamed_while_typing("receiving-autosave");
        // The new path report reaches the replica before the SDK has finished
        // closing the room. The SDK submits its last checkpoint before leaving.
        b.r.fence_report(
            b.s,
            vec![FenceEditor {
                path: MOVED.into(),
                dirty: true,
                buffer: revision(TYPING.as_bytes()),
            }],
        )
        .unwrap();
        checkpoint(&mut b, PREFIX, TYPING);
        b.r.room_leave(b.s, RID).unwrap();
        settle(&mut a, &mut b);
        let path = b.dir.join("vault").join(MOVED);
        // Model two more whole-buffer saves. This also tests the conflict
        // independently of how the editor handles a dirty file reload.
        for saved in ["Alpha\nBeta one two three four five six\n", FINISHED] {
            fs::write(&path, saved).unwrap();
            observe_pair(&mut a, &mut b);
        }
        settle(&mut a, &mut b);
        let hold = b.r.store().hold(&RID).unwrap();
        let a_file = fs::read_to_string(a.dir.join("vault").join(MOVED)).unwrap();
        let b_file = fs::read_to_string(path).unwrap();
        assert!(
            hold.is_none(),
            "A file={a_file:?}, B file={b_file:?}, records={:?}, choice={hold:?}",
            (record_text(&a), record_text(&b))
        );
        assert_eq!(a_file, FINISHED);
        assert_eq!(b_file, FINISHED);
        assert_eq!(record_text(&a).as_deref(), Some(FINISHED));
        assert_eq!(record_text(&b).as_deref(), Some(FINISHED));
    }
}

#[test]
fn leaving_with_a_dirty_claim_delivers_a_known_behind_file_through_the_fence() {
    check_room_exit_after_typing(
        "Alpha\nBeta\n",
        "Alpha\nBeta one two three\n",
        "Alpha\nBeta one two three four fi\n",
    );
}

#[test]
fn a_room_exit_does_not_repeat_the_last_run_in_a_file_without_a_final_newline() {
    check_room_exit_after_typing(
        "Alpha\nBeta",
        "Alpha\nBeta one two three",
        "Alpha\nBeta one two three four fi",
    );
}

fn check_room_exit_after_typing(base: &str, checkpointed: &str, unsaved: &str) {
    let (_, mut peer, mut holder) = open_pair(
        if base.ends_with('\n') {
            "leave-dirty-lf"
        } else {
            "leave-dirty-eof"
        },
        base,
    );
    peer.r.room_join(peer.s, RID).unwrap();
    holder.r.room_join(holder.s, RID).unwrap();
    confirm_body(&mut peer, &mut holder, base, checkpointed);
    holder.report(holder.s, unsaved).unwrap();
    assert_eq!(fs::read_to_string(holder.file()).unwrap(), base);
    assert_eq!(record_text(&holder).as_deref(), Some(checkpointed));
    holder.r.take_pushes();

    holder.r.room_leave(holder.s, RID).unwrap();
    settle(&mut peer, &mut holder);
    let other = session(&mut holder.r);
    assert!(
        holder.report(other, base).is_err(),
        "editor still owns the file"
    );
    assert_eq!(fs::read_to_string(holder.file()).unwrap(), base);
    let (id, request) = holder.callback();
    assert_eq!(request.path, PATH);
    assert_eq!(request.base, revision(base.as_bytes()));
    assert_eq!(request.expected, revision(checkpointed.as_bytes()));
    holder
        .r
        .fence_result(holder.s, id, FenceResult::BufferChanged(unsaved.into()))
        .unwrap();
    holder.no_callback();
    let saved = unsaved.replace("four fi", "four five");
    save_file(&mut peer, &mut holder, &saved);
    settle(&mut peer, &mut holder);
    let hold = holder.r.store().hold(&RID).unwrap();
    assert!(hold.is_none(), "saved={saved:?}, choice={hold:?}");
    assert_bodies(&peer, &holder, &saved, &saved, &saved);
}

#[test]
fn applied_room_exit_target_is_published_by_the_editor_save() {
    let (_, mut peer, mut holder) = bound("exit-applied");
    peer.r.room_join(peer.s, RID).unwrap();
    confirm_body(&mut peer, &mut holder, "base", "typing");
    holder.report(holder.s, AHEAD).unwrap();
    holder.r.room_leave(holder.s, RID).unwrap();
    let (id, request) = holder.callback();
    assert_eq!(request.expected, revision(AHEAD.as_bytes()));
    holder
        .r
        .fence_result(holder.s, id, FenceResult::Applied)
        .unwrap();
    assert_eq!(fs::read_to_string(holder.file()).unwrap(), OLD);
    save_file(&mut peer, &mut holder, AHEAD);
    assert!(holder.r.store().hold(&RID).unwrap().is_none());
    assert_bodies(&peer, &holder, AHEAD, AHEAD, AHEAD);
}
