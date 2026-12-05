use super::*;

const DEST: &str = "notes/b.md";
fn fault_sql(h: &Node, sql: &str) {
    h.r.store()
        .inner()
        .index()
        .borrow_mut()
        .run(&Batch {
            mode: BatchMode::Transaction,
            stmts: vec![Stmt::new(sql, vec![])],
        })
        .unwrap();
}
fn doc(body: &str) -> String {
    OLD.replace("base", body)
}
fn claim(path: &str, dirty: bool, text: &str) -> FenceEditor {
    FenceEditor {
        path: path.into(),
        dirty,
        buffer: revision(text.as_bytes()),
    }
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
#[test]
fn confirmed_atomic_replacement_must_retire_old_bound_identity() {
    let (_, mut p, mut h) = bound("independent-replacement-entry");
    save_file(&mut p, &mut h, AHEAD);
    let new = B16([47; 16]);
    atomic_replacement(&mut p, new);
    settle(&mut p, &mut h);
    assert!(h.r.store().record(&RID).unwrap().is_none());
    let other = session(&mut h.r);
    let claim_result = h.report(other, "replacement body");
    assert_eq!(
        h.r.store().record(&new).unwrap().unwrap().doc,
        "replacement body"
    );
    assert!(
        h.r.store()
            .holds()
            .unwrap()
            .iter()
            .any(|hold| hold.id == RID && hold.mine == w::snapshot::TextOrBlob::Text(AHEAD.into()))
    );

    release(&mut p, &mut h);
    observe_pair(&mut p, &mut h);

    let replacement = p.r.store().record(&new).unwrap().unwrap();
    let local = h.r.store().record(&new).unwrap().unwrap();
    assert_eq!(replacement.doc, local.doc);

    assert_eq!(
        replacement.doc, "replacement body",
        "old file must not become the replacement's body"
    );
    assert!(
        claim_result.is_ok(),
        "new identity's path still belongs to the deleted record's editor"
    );
}

#[test]
#[cfg(unix)]
fn failed_join_preserves_ordinary_file_ingest() {
    use std::os::unix::fs::PermissionsExt;
    for (attempt, restart) in [(false, false), (true, false), (true, true)] {
        let (svc, mut p, mut h) = open_pair("independent-failed-join", OLD);
        // Give the ordinary fence an existing known file, so binding only needs
        // its forced read after preparing a row.
        acknowledge_change(&mut p, &mut h, OLD, HEADER);
        if attempt {
            let perms = fs::metadata(h.file()).unwrap().permissions();
            fs::set_permissions(h.file(), fs::Permissions::from_mode(0o000)).unwrap();
            let join = h.r.room_join(h.s, RID);
            fs::set_permissions(h.file(), perms).unwrap();
            assert!(join.is_err(), "{join:?}");
            assert!(h.r.room_send(h.s, RID, vec![5]).is_err());
        }
        if restart {
            let (dir, now) = (h.dir.clone(), h.now.clone());
            drop(h);
            h = reopen(&svc, dir, 2, now);
            h.advance(ROOM_FILE_RECLAIM_MS);
        }
        let saved = HEADER.replace("base", "base saved after refusal");
        save_file(&mut p, &mut h, &saved);
        h.advance(310_000);
        settle(&mut p, &mut h);

        assert_eq!(record_text(&p).as_ref(), Some(&saved));
    }
}

#[test]
fn editor_reports_destination_before_move_scan_then_saves_again() {
    for report_first in [false, true] {
        let (_, mut p, mut h) = bound("independent-destination-binding");
        let hd = h.dir.join("vault").join(DEST);
        fs::rename(h.file(), &hd).unwrap();
        fs::write(&hd, doc("base A")).unwrap();
        if !report_first {
            observe_pair(&mut p, &mut h);
            settle(&mut p, &mut h);
        }

        assert_eq!(
            h.r.store().record(&RID).unwrap().unwrap().path,
            if report_first { PATH } else { DEST }
        );
        h.r.fence_report(h.s, vec![claim(DEST, true, &doc("base A"))])
            .unwrap();
        observe_pair(&mut p, &mut h);
        h.r.room_send(h.s, RID, vec![5]).unwrap();
        let other = session(&mut h.r);
        let competes = h.r.fence_report(other, vec![claim(DEST, true, "other")]);

        assert!(
            competes.is_err(),
            "same session must still own the destination to exercise the file rule"
        );
        let seq = p.r.head().seq;

        fs::write(&hd, doc("base A B")).unwrap();
        observe_pair(&mut p, &mut h);

        assert_eq!(p.r.head().seq, seq, "report first {report_first}");
        assert_eq!(h.r.store().record(&RID).unwrap().unwrap().path, DEST);
        assert_eq!(fs::read_to_string(&hd).unwrap(), doc("base A B"));
    }
}

#[test]
fn destination_claim_survives_a_rename_racing_a_peer_checkpoint() {
    let (_, mut p, mut h) = bound("independent-rename-dup");
    p.r.room_join(p.s, RID).unwrap();
    let hd = h.dir.join("vault").join(DEST);
    fs::rename(h.file(), &hd).unwrap();
    fs::write(&hd, doc("base A")).unwrap();
    h.r.fence_report(h.s, vec![claim(DEST, true, &doc("base A"))])
        .unwrap();
    observe_pair(&mut p, &mut h);
    assert_eq!(record_text(&p).as_deref(), Some(OLD));
    h.advance(ROOM_FILE_RECLAIM_MS);
    settle(&mut p, &mut h);
    let other = session(&mut h.r);
    assert!(
        h.r.fence_report(other, vec![claim(DEST, true, OLD)])
            .is_err()
    );
    h.r.room_send(h.s, RID, b"B".to_vec()).unwrap();
    let m = checkpoint(&mut p, "base", "base A B and peer");
    fs::write(&hd, doc("base A B")).unwrap();
    for _ in 0..3 {
        h.now.0.set(h.now.0.get() + 1000);
        h.r.store_mut().request_rescan();
        h.r.observe(None).unwrap();
    }
    p.drive();
    settle(&mut p, &mut h);
    observe_pair(&mut p, &mut h);

    assert_eq!(
        p.r.receipt(p.s, m).unwrap().state,
        w::client::ReceiptState::Confirmed
    );
    assert_eq!(record_text(&p), Some(doc("base A B and peer")));
}

#[test]
fn accepted_report_returns_a_capture_error_and_retries_on_observation() {
    for release in [false, true] {
        let (_, mut p, mut h) = bound("independent-postcommit");
        let saved = doc("base local-only");
        save_file(&mut p, &mut h, &saved);
        // Force a failure in the external capture after the report was accepted.

        h.r.room_leave(h.s, RID).unwrap();
        h.advance(ROOM_FILE_RECLAIM_MS);
        fault_sql(
            &h,
            "CREATE TRIGGER reject_capture BEFORE INSERT ON st_pending BEGIN SELECT RAISE(ABORT,'review injected capture failure'); END",
        );

        let result = h.r.fence_report(
            h.s,
            if release {
                vec![]
            } else {
                vec![claim(PATH, false, &saved)]
            },
        );

        fault_sql(&h, "DROP TRIGGER reject_capture");
        observe_pair(&mut p, &mut h);
        assert_eq!(record_text(&p), Some(saved.clone()));
        let other = session(&mut h.r);
        let other_claim = h.report(other, &saved);

        assert!(result.is_err());
        assert_eq!(other_claim.is_ok(), release);
        if release {
            h.r.fence_report(other, vec![]).unwrap();
        }
        observe_pair(&mut p, &mut h);
        assert_eq!(record_text(&p), Some(saved));
    }
}

#[test]
fn a_header_choice_precedes_the_independent_body_decision() {
    for keep in [false, true] {
        for (case, file_body) in [
            ("equal", "base P"),
            ("behind", "base"),
            ("ahead", "base P!"),
            ("diverged", "base L"),
        ] {
            for leave_first in [false, true] {
                let (svc, mut p, mut h) = bound("header-body-decisions");
                p.r.room_join(p.s, RID).unwrap();
                p.change(Some(OLD), HEADER);
                settle(&mut p, &mut h);
                let (cb, _) = h.callback();
                let local = OLD.replace("old", "mine");
                h.r.fence_result(h.s, cb, FenceResult::BufferChanged(local.clone()))
                    .unwrap();
                save_file(&mut p, &mut h, &local);
                confirm_body(&mut p, &mut h, "base", "base P");
                let saved = local.replace("base", file_body);
                save_file(&mut p, &mut h, &saved);
                if leave_first {
                    h.r.room_leave(h.s, RID).unwrap();
                    clean(&mut h, &saved);
                } else {
                    release(&mut p, &mut h);
                }
                let header = if keep { &local } else { HEADER };
                let choice = if keep {
                    r::api::HoldResolution::KeepMine
                } else {
                    r::api::HoldResolution::TakeTheirs
                };
                h.r.resolve_hold(h.s, RID, choice).unwrap();
                settle(&mut p, &mut h);
                if leave_first {
                    release(&mut p, &mut h);
                }
                // The two decisions may straddle another confirmed entry.
                if case == "diverged" {
                    assert!(h.r.store().hold(&RID).unwrap().is_none());
                    if !leave_first {
                        // The header is settled; no second hold has been created.
                        let (dir, now) = (h.dir.clone(), h.now.clone());
                        drop(h);
                        h = reopen(&svc, dir, 2, now);
                    }
                    confirm_body(&mut p, &mut h, "base P", "base P Q");
                }
                h.advance(ROOM_FILE_RECLAIM_MS);
                settle(&mut p, &mut h);
                let final_body = match case {
                    "ahead" => file_body,
                    "diverged" => {
                        let hold = h.r.store().hold(&RID).unwrap().unwrap();
                        assert_eq!(
                            hold.theirs,
                            Some(w::snapshot::TextOrBlob::Text(
                                header.replace("base", "base P Q")
                            ))
                        );
                        let (dir, now) = (h.dir.clone(), h.now.clone());
                        drop(h);
                        h = reopen(&svc, dir, 2, now);
                        assert_eq!(h.r.store().hold(&RID).unwrap(), Some(hold));
                        h.r.resolve_hold(h.s, RID, r::api::HoldResolution::KeepMine)
                            .unwrap();
                        settle(&mut p, &mut h);
                        file_body
                    }
                    _ => "base P",
                };
                let expected = header.replace("base", final_body);
                assert_eq!(
                    record_text(&p),
                    Some(expected.clone()),
                    "keep {keep} {case} leave {leave_first}"
                );
                assert_eq!(record_text(&h), Some(expected.clone()));
                assert_eq!(fs::read_to_string(h.file()).unwrap(), expected);
                assert!(h.r.store().hold(&RID).unwrap().is_none());
            }
        }
    }
}

#[test]
fn deleting_from_the_agreed_body_is_never_an_intermediate_insertion() {
    for (peer, keep) in [(false, true), (true, true), (true, false)] {
        let (_, mut p, mut h) = open_pair("room-insertion-evidence", &doc("A note."));
        h.r.room_join(h.s, RID).unwrap();
        p.r.room_join(p.s, RID).unwrap();
        if peer {
            confirm_body(&mut p, &mut h, "A note.", "A note. remote");
        }
        save_file(&mut p, &mut h, &doc("A note"));
        release(&mut p, &mut h);
        assert!(h.r.store().hold(&RID).unwrap().is_none());
        h.advance(ROOM_FILE_RECLAIM_MS);
        settle(&mut p, &mut h);
        if peer {
            assert!(h.r.store().hold(&RID).unwrap().is_some());
            h.r.resolve_hold(
                h.s,
                RID,
                if keep {
                    r::api::HoldResolution::KeepMine
                } else {
                    r::api::HoldResolution::TakeTheirs
                },
            )
            .unwrap();
            settle(&mut p, &mut h);
        }
        let expected = doc(if keep { "A note" } else { "A note. remote" });
        assert_eq!(record_text(&p), Some(expected.clone()));
        assert_eq!(fs::read_to_string(h.file()).unwrap(), expected);
    }
}

#[test]
fn orderly_release_rechecks_the_peer_checkpoint_on_either_side_of_the_deadline() {
    for own in ["confirmed", "refused", "absent"] {
        for peer_first in [false, true] {
            let (_, mut p, mut h) = bound("checkpoint-order");
            p.r.room_join(p.s, RID).unwrap();
            let base = match own {
                "confirmed" => {
                    confirm_body(&mut h, &mut p, "base", "base P");
                    "base P"
                }
                "refused" => {
                    let m = checkpoint(&mut h, "base", "base!");
                    checkpoint(&mut p, "base", "base P");
                    p.drive();
                    settle(&mut p, &mut h);
                    assert_eq!(
                        h.r.receipt(h.s, m).unwrap().state,
                        w::client::ReceiptState::Rejected
                    );
                    "base P"
                }
                _ => "base",
            };
            let head = p.r.head().seq;
            save_file(&mut p, &mut h, &doc("base P!"));
            h.r.room_leave(h.s, RID).unwrap();
            release(&mut p, &mut h);
            assert_eq!(h.r.store().pending_count().unwrap(), 0);
            h.now
                .0
                .set(h.now.0.get() + ROOM_FILE_RECLAIM_MS - u64::from(peer_first));
            h.r.tick();
            assert_eq!(h.r.store().pending_count().unwrap(), u64::from(!peer_first));
            let m = checkpoint(&mut p, base, "base P! and peer");
            p.drive();
            settle(&mut p, &mut h);
            assert_eq!(
                p.r.receipt(p.s, m).unwrap().state,
                w::client::ReceiptState::Confirmed
            );
            assert_eq!(p.r.head().seq, head + 1, "{own} peer first {peer_first}");
            let expected = doc("base P! and peer");
            assert_bodies(&p, &h, &expected, &expected, &expected);
            assert!(h.r.store().hold(&RID).unwrap().is_none());
        }
    }
}

#[test]
fn body_prompt_waits_for_verified_header_after_a_refused_delivery() {
    let (_, mut p, mut h) = bound("header-retry-before-body");
    p.r.room_join(p.s, RID).unwrap();
    p.change(Some(OLD), HEADER);
    settle(&mut p, &mut h);
    let (cb, _) = h.callback();
    let mine = OLD.replace("old", "mine").replace("base", "local typing");
    h.r.fence_result(h.s, cb, FenceResult::BufferChanged(mine.clone()))
        .unwrap();
    save_file(&mut p, &mut h, &mine);
    confirm_body(&mut p, &mut h, "base", "base P");
    h.r.room_leave(h.s, RID).unwrap();
    clean(&mut h, &mine);
    h.advance(ROOM_FILE_RECLAIM_MS);
    h.r.resolve_hold(h.s, RID, r::api::HoldResolution::TakeTheirs)
        .unwrap();
    settle(&mut p, &mut h);
    let (cb, _) = h.callback();
    h.r.fence_result(h.s, cb, FenceResult::Failed).unwrap();
    assert!(h.r.store().hold(&RID).unwrap().is_none());
    assert_eq!(fs::read_to_string(h.file()).unwrap(), mine);
    clean(&mut h, &mine);
    let (cb, _) = h.callback();
    h.r.fence_result(h.s, cb, FenceResult::BufferChanged(mine.clone()))
        .unwrap();
    let (retry, apply) = h.callback();
    let selected = HEADER.replace("base", "local typing");
    assert_eq!(apply.edits[0].2, selected);
    h.r.fence_result(h.s, retry, FenceResult::Applied).unwrap();
    assert!(h.r.store().hold(&RID).unwrap().is_none());
    save_file(&mut p, &mut h, &selected);
    clean(&mut h, &selected);
    assert_eq!(
        h.r.store().hold(&RID).unwrap().unwrap().mine,
        w::snapshot::TextOrBlob::Text(selected.clone())
    );
    h.r.resolve_hold(h.s, RID, r::api::HoldResolution::KeepMine)
        .unwrap();
    settle(&mut p, &mut h);
    assert_eq!(record_text(&p), Some(selected.clone()));
    assert_eq!(fs::read_to_string(h.file()).unwrap(), selected);
}

#[test]
fn peer_rename_materializes_the_destination_with_a_changed_source() {
    for early in [true, false] {
        for (tag, file, record) in [
            ("current", "base", "base"),
            ("ahead", "base new", "base"),
            ("divergent", "base local", "base peer"),
        ] {
            for answer in 0..if file == record { 1 } else { 3 } {
                let (_, mut p, mut h) = bound(tag);
                p.r.room_join(p.s, RID).unwrap();
                if record != "base" {
                    confirm_body(&mut p, &mut h, "base", record);
                }
                save_file(&mut p, &mut h, &doc(file));
                if early {
                    h.r.fence_report(
                        h.s,
                        vec![
                            claim(PATH, true, &doc(file)),
                            claim(DEST, true, &doc(record)),
                        ],
                    )
                    .unwrap();
                }
                p.op(Op::Rename(w::intent::Rename {
                    id: RID,
                    from: PATH.into(),
                    to: DEST.into(),
                    if_revision: None,
                    update_refs: false,
                }));
                settle(&mut p, &mut h);
                let dest = h.dir.join("vault").join(DEST);

                if file != record {
                    assert_eq!(fs::read_to_string(h.file()).unwrap(), doc(file));
                    let hold = h.r.store().hold(&RID).unwrap().unwrap();
                    assert_eq!(hold.path, PATH);
                    assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(doc(file)));
                    assert_eq!(
                        hold.theirs,
                        Some(w::snapshot::TextOrBlob::Text(doc(record)))
                    );
                    assert!(!dest.exists());
                    release(&mut p, &mut h);
                    settlement::state_after_peer_edit(&mut p, &mut h, RID, answer);
                    continue;
                } else {
                    assert_eq!(fs::read_to_string(dest).unwrap(), doc(record));
                    assert!(!h.file().exists());
                }
                // A replica-initiated retirement tells the editor to rejoin once
                // it follows the clean file to the record's confirmed name.
                let released = h.r.take_pushes().iter().any(|(s, push)| *s == h.s
                    && matches!(push, Push::RoomEnd{record: id,reason:"file_released"} if *id == RID));
                if released {
                    assert!(h.r.room_send(h.s, RID, vec![1]).is_err());
                    h.r.room_join(h.s, RID).unwrap();
                }
                if !early {
                    h.r.fence_report(h.s, vec![claim(DEST, true, &doc(record))])
                        .unwrap();
                }
                assert!(
                    h.r.store()
                        .editor_writes()
                        .unwrap()
                        .iter()
                        .any(|row| row.path == DEST && row.room_file.is_some())
                );
                let competitor = session(&mut h.r);
                h.report(competitor, OLD).unwrap();
            }
        }
    }
}

#[test]
fn editor_move_releases_the_old_path_while_its_body_waits() {
    let (_, mut p, mut h) = bound("move-new-untitled");
    let dest = h.dir.join("vault").join(DEST);
    fs::rename(h.file(), &dest).unwrap();
    fs::write(&dest, doc("base A")).unwrap();
    observe_pair(&mut p, &mut h);
    let moved = p.r.store().record(&RID).unwrap().unwrap();
    assert_eq!(moved.path, DEST);
    assert_eq!(moved.doc, OLD);
    fs::write(h.file(), "new note").unwrap();
    observe_pair(&mut p, &mut h);
    let new = p.r.store().record_at(PATH).unwrap().unwrap();
    assert_ne!(new, RID);
    h.advance(ROOM_FILE_RECLAIM_MS);
    settle(&mut p, &mut h);
    assert_eq!(record_text(&p), Some(doc("base A")));
    assert_eq!(p.r.store().record(&new).unwrap().unwrap().doc, "new note");
}

#[test]
fn an_intermediate_deletion_is_not_a_behind_insertion() {
    let (_, mut p, mut h) = open_pair("deletion-continuation", "abc");
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    confirm_body(&mut p, &mut h, "abc", "a");
    save_file(&mut p, &mut h, "ac");
    release(&mut p, &mut h);
    h.advance(ROOM_FILE_RECLAIM_MS);
    let hold = h.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text("ac".into()));
    assert_eq!(hold.theirs, Some(w::snapshot::TextOrBlob::Text("a".into())));
}

#[test]
fn an_open_header_hold_follows_the_observed_file_move() {
    let (_, mut p, mut h) = bound("moved-header-hold");
    p.change(Some(OLD), HEADER);
    settle(&mut p, &mut h);
    let (cb, _) = h.callback();
    let mine = OLD.replace("old", "mine");
    h.r.fence_result(h.s, cb, FenceResult::BufferChanged(mine.clone()))
        .unwrap();
    save_file(&mut p, &mut h, &mine);
    assert!(h.r.store().hold(&RID).unwrap().is_some());
    let dest = h.dir.join("vault").join(DEST);
    fs::rename(h.file(), &dest).unwrap();
    observe_pair(&mut p, &mut h);
    assert_eq!(p.r.store().record(&RID).unwrap().unwrap().path, DEST);
    assert_eq!(h.r.store().hold(&RID).unwrap().unwrap().path, DEST);
    h.r.resolve_hold(h.s, RID, r::api::HoldResolution::KeepMine)
        .unwrap();
    settle(&mut p, &mut h);
    assert_eq!(record_text(&p), Some(mine.clone()));
    assert_eq!(fs::read_to_string(dest).unwrap(), mine);
}

fn assert_bodies(p: &Node, h: &Node, peer: &str, record: &str, file: &str) {
    assert_eq!(record_text(p).as_deref(), Some(peer), "peer record");
    assert_eq!(fs::read_to_string(p.file()).unwrap(), peer, "peer file");
    assert_eq!(record_text(h).as_deref(), Some(record), "holder record");
    assert_eq!(fs::read_to_string(h.file()).unwrap(), file, "holder file");
}

#[test]
fn room_exit_merges_typing_in_independent_paragraphs() {
    let base = "A\n\nB";
    let first = "Ax\n\nB!";
    let last = "A\n\nx\n\nB!";
    let merged = "Ax\n\nx\n\nB!";
    for (record, file) in [(first, last), (last, first)] {
        for held in [false, true] {
            let (_, mut p, mut h) = open_pair("paragraph-merge", base);
            p.r.room_join(p.s, RID).unwrap();
            h.r.room_join(h.s, RID).unwrap();
            // The room shared the exclamation mark before the split closed.
            confirm_body(&mut p, &mut h, base, "A\n\nB!");
            confirm_body(&mut p, &mut h, "A\n\nB!", record);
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

#[test]
fn room_exit_merges_a_peer_paragraph_deletion_and_a_local_correction() {
    let base = "first\n\nremove this paragraph\n\nunchanged\n\nwordd\n";
    let record = "first\n\nunchanged\n\nwordd\n";
    let file = "first\n\nremove this paragraph\n\nunchanged\n\nword\n";
    let merged = "first\n\nunchanged\n\nword\n";
    let (_, mut p, mut h) = open_pair("separate-deletions", base);
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    confirm_body(&mut p, &mut h, base, record);
    save_file(&mut p, &mut h, file);
    release(&mut p, &mut h);
    h.advance(ROOM_FILE_RECLAIM_MS);
    settle(&mut p, &mut h);
    assert!(h.r.store().hold(&RID).unwrap().is_none());
    assert_bodies(&p, &h, merged, merged, merged);
}

#[test]
fn room_exit_merges_separate_checklist_edits_across_repeated_lines() {
    let base = "- [ ] first\n- [ ] repeat\n- [ ] repeat\n- [ ] last\n";
    let first = base.replace("[ ] first", "[x] first");
    let last = base.replace("[ ] last", "[x] last");
    let merged = first.replace("[ ] last", "[x] last");
    for (record, file) in [(&first, &last), (&last, &first)] {
        let (_, mut peer, mut holder) = open_pair("repeated-checklist", base);
        peer.r.room_join(peer.s, RID).unwrap();
        holder.r.room_join(holder.s, RID).unwrap();
        confirm_body(&mut peer, &mut holder, base, record);
        save_file(&mut peer, &mut holder, file);
        release(&mut peer, &mut holder);
        holder.advance(ROOM_FILE_RECLAIM_MS);
        settle(&mut peer, &mut holder);
        assert!(holder.r.store().hold(&RID).unwrap().is_none());
        assert_bodies(&peer, &holder, &merged, &merged, &merged);
    }
}

#[test]
fn room_exit_same_chunk_conflicts_and_literal_continuations() {
    for (base, record, file, conflict) in [
        ("a", "aP", "aU", true),
        (
            "paragraph",
            "token03z token06z paragraph",
            "token00z paragraph",
            true,
        ),
        ("", "hello wor", "hel", false),
        ("a b", "a peer typed b", "a typed b", false),
        ("ab cd", "ab new c:d", "ab new cd", false),
        ("Ω🙂", "Ω猫🐾🐠🙂", "Ω猫🐾🙂", false),
        ("Ω🙂", "Ω猫🐠🐾🙂", "Ω猫🐾🙂", true),
        ("A note.", "A note", "A note. remote", true),
        ("A note.", "A note. remote", "A note", true),
        ("A note.", "A note!", "A note!. remote", true),
        ("A note.", "A note!. remote", "A note!", true),
        ("a", "axa", "ax", false),
        ("one old word", "one word", "one old word!", true),
    ] {
        for answer in 0..if conflict { 3 } else { 1 } {
            let (_, mut p, mut h) = open_pair("same-chunk", base);
            p.r.room_join(p.s, RID).unwrap();
            h.r.room_join(h.s, RID).unwrap();
            confirm_body(&mut p, &mut h, base, record);
            save_file(&mut p, &mut h, file);
            release(&mut p, &mut h);
            h.advance(ROOM_FILE_RECLAIM_MS);
            settle(&mut p, &mut h);
            let hold = h.r.store().hold(&RID).unwrap();
            assert_eq!(hold.is_some(), conflict);
            assert_bodies(&p, &h, record, record, if conflict { file } else { record });
            if let Some(hold) = hold {
                assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(file.into()));
                assert_eq!(
                    hold.theirs,
                    Some(w::snapshot::TextOrBlob::Text(record.into()))
                );
                settlement::state_after_peer_edit(&mut p, &mut h, RID, answer);
            }
        }
    }
}

#[test]
fn a_clean_room_save_crossing_a_peer_checkpoint_preserves_both_words() {
    for (file_body, remote) in [
        ("token00z base", "token03z token06z base"),
        ("token03z token06z base", "token00z base"),
    ] {
        for answer in 0..3 {
            let (_, mut p, mut h) = bound("crossed-checkpoint");
            p.r.set_stream_link(true);
            h.r.set_stream_link(true);
            p.r.room_join(p.s, RID).unwrap();
            p.advance(100);
            h.advance(100);
            p.advance(100);
            let file = doc(file_body);
            fs::write(h.file(), &file).unwrap();
            observe_now(&mut h);
            let pending = checkpoint(&mut p, "base", remote);
            let frame = file_body.as_bytes().to_vec();
            h.r.room_send(h.s, RID, frame.clone()).unwrap();
            clean(&mut h, &file);
            p.advance(100);
            h.advance(100);
            p.advance(100);
            h.drive();
            assert!(
                p.r.take_pushes().iter().any(
                    |(_, push)| matches!(push, Push::RoomFrame { frame: f, .. } if f == &frame)
                )
            );
            assert_eq!(
                p.r.receipt(p.s, pending).unwrap().state,
                w::client::ReceiptState::Confirmed
            );
            release(&mut p, &mut h);
            h.advance(ROOM_FILE_RECLAIM_MS);
            settle(&mut p, &mut h);
            let confirmed = doc(remote);
            assert_bodies(&p, &h, &confirmed, &confirmed, &file);
            let choice = h.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(choice.mine, w::snapshot::TextOrBlob::Text(file));
            assert_eq!(
                choice.theirs,
                Some(w::snapshot::TextOrBlob::Text(confirmed))
            );
            settlement::state_after_peer_edit(&mut p, &mut h, RID, answer);
        }
    }
}

#[test]
fn room_exit_limit_a_save_during_removal_can_delete_restored_text_again() {
    let (_, mut p, mut h) = open_pair("delayed-revert", "abc");
    p.r.room_join(p.s, RID).unwrap();
    h.r.room_join(h.s, RID).unwrap();
    confirm_body(&mut p, &mut h, "abc", "a");
    h.r.room_leave(h.s, RID).unwrap();
    save_file(&mut p, &mut h, "ab");
    clean(&mut h, "ab");
    confirm_body(&mut p, &mut h, "a", "abc");
    release(&mut p, &mut h);
    assert_bodies(&p, &h, "abc", "abc", "ab");
    h.advance(ROOM_FILE_RECLAIM_MS);
    settle(&mut p, &mut h);
    assert_bodies(&p, &h, "ab", "ab", "ab");
    assert!(h.r.store().hold(&RID).unwrap().is_none());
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
fn room_exit_confirms_the_file_ancestor_before_delivering_a_merge() {
    for unit in ["a\n", "\n\n"] {
        for (restart, later) in [(false, false), (false, true), (true, false), (true, true)] {
            let (svc, mut p, mut h) = open_pair("merge-ancestor", unit);
            p.r.room_join(p.s, RID).unwrap();
            h.r.room_join(h.s, RID).unwrap();
            let file = unit.repeat(2);
            let record = format!("b\n{unit}");
            let merged = format!("b\n{file}");
            confirm_body(&mut p, &mut h, unit, &record);
            save_file(&mut p, &mut h, &file);
            release(&mut p, &mut h);
            let head = p.r.head().seq;
            h.log.faults.offline = true;
            h.advance(ROOM_FILE_RECLAIM_MS);
            assert_eq!(h.r.store().pending_count().unwrap(), 1);
            assert_eq!(
                h.r.store().disk_revision(PATH),
                Some(revision(file.as_bytes()))
            );
            let newer = if later {
                format!("{file}more\n")
            } else {
                file.clone()
            };
            if later {
                save_file(&mut p, &mut h, &newer);
                assert_eq!(h.r.store().pending_count().unwrap(), 1);
                assert_bodies(&p, &h, &record, &record, &newer);
            }
            if restart {
                let (dir, now) = (h.dir.clone(), h.now.clone());
                drop(h);
                h = reopen(&svc, dir, 2, now);
                h.advance(ROOM_FILE_RECLAIM_MS);
            } else {
                h.log.faults.offline = false;
                h.r.on_log_push(LogPush::Reconnected);
            }
            settle(&mut p, &mut h);
            if restart && later {
                let hold = h.r.store().hold(&RID).unwrap().unwrap();
                assert_eq!(hold.reason, w::client::HoldReason::UnknownProvenance);
                assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(newer.clone()));
                assert_eq!(
                    hold.theirs,
                    Some(w::snapshot::TextOrBlob::Text(merged.clone()))
                );
                assert_bodies(&p, &h, &merged, &merged, &newer);
            } else {
                assert!(h.r.store().hold(&RID).unwrap().is_none());
                let final_text = if later {
                    format!("{merged}more\n")
                } else {
                    merged
                };
                assert_bodies(&p, &h, &final_text, &final_text, &final_text);
            }
            assert_eq!(p.r.head().seq, head + 1 + u64::from(later && !restart));
        }
    }
}

#[test]
fn confirmed_room_exit_persists_the_new_ancestor_and_removal_evidence() {
    let base = "left\nanchor\nright";
    let file = "left+\nanchor\nright";
    for (record, merged, removed) in [
        ("left\nanchor\nright!", "left+\nanchor\nright!", false),
        ("left\nanchor\nt", "left+\nanchor\nt", true),
    ] {
        let (svc, mut p, mut h) = open_pair("ancestor-on-confirmation", base);
        p.r.room_join(p.s, RID).unwrap();
        h.r.room_join(h.s, RID).unwrap();
        confirm_body(&mut p, &mut h, base, record);
        save_file(&mut p, &mut h, file);
        h.r.room_leave(h.s, RID).unwrap();
        clean(&mut h, file);
        h.log.faults.offline = true;
        h.advance(ROOM_FILE_RECLAIM_MS);
        assert_eq!(h.r.store().pending_count().unwrap(), 1);
        // While the owner is dirty again it cannot yet receive the result.
        h.report(h.s, file).unwrap();
        h.log.faults.offline = false;
        h.r.on_log_push(LogPush::Reconnected);
        settle(&mut p, &mut h);
        assert_bodies(&p, &h, merged, merged, file);
        let row = h.r.store().editor_writes().unwrap().remove(0);
        assert_eq!(row.disk.as_deref(), Some(file));
        let history = row.room_file.unwrap();
        assert_eq!(history.bodies, vec![revision(merged.as_bytes())]);
        assert_eq!(history.removed, removed);
        let (dir, now) = (h.dir.clone(), h.now.clone());
        drop(h);
        h = reopen(&svc, dir, 2, now);
        h.advance(ROOM_FILE_RECLAIM_MS);
        settle(&mut p, &mut h);
        assert_bodies(&p, &h, merged, merged, merged);
        assert!(h.r.store().hold(&RID).unwrap().is_none());
    }
}

mod held_files {
    include!("room_holds.rs");
}

#[test]
fn a_computed_merge_proves_publication_only_after_the_merged_file_is_seen() {
    let base = "A\nanchor\nB";
    let file = "Ax\nanchor\nB";
    let record = "A\nanchor\nBy";
    let merged = "Ax\nanchor\nBy";
    let (_, mut p, mut h) = open_pair("merged-receipt", base);
    h.r.room_join(h.s, RID).unwrap();
    save_file(&mut p, &mut h, file);
    h.r.room_leave(h.s, RID).unwrap();
    let m = p.change(Some(base), record).mutation;
    settle(&mut p, &mut h);
    clean(&mut h, file);
    h.advance(ROOM_FILE_RECLAIM_MS);
    settle(&mut p, &mut h);
    assert_bodies(&p, &h, merged, merged, file);
    assert_ne!(h.publication(m), Some(PublishState::Published));
    let mut buffer = file.to_string();
    answer_requests(&mut h, &mut buffer);
    assert_eq!(buffer, merged);
    save_file(&mut p, &mut h, &buffer);
    clean(&mut h, &buffer);
    settle(&mut p, &mut h);
    assert_bodies(&p, &h, merged, merged, merged);
    assert_eq!(h.publication(m), Some(PublishState::Published));
}

#[path = "room_settlement.rs"]
mod settlement;

#[path = "room_sequences.rs"]
mod sequences;

fn atomic_replacement(p: &mut Node, new: B16) {
    p.r.submit(
        p.s,
        SubmitParams {
            ops: vec![
                Op::Delete(w::intent::Delete {
                    id: RID,
                    base_revision: None,
                    if_revision: None,
                }),
                Op::Create(Create {
                    id: new,
                    path: Some(PATH.into()),
                    type_name: None,
                    frontmatter: None,
                    body: None,
                    document: Some(Text::Inline("replacement body".into())),
                }),
            ],
            room: None,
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
    .unwrap();
}

#[test]
fn r8_snapshot_reuses_source_after_peer_moves_the_bound_id() {
    let (svc, mut peer, mut holder) = bound("r8-move-then-reuse");
    let draft = doc("never confirmed local draft");
    save_file(&mut peer, &mut holder, &draft);
    holder.log.faults.offline = true;
    peer.op(Op::Rename(w::intent::Rename {
        id: RID,
        from: PATH.into(),
        to: DEST.into(),
        if_revision: None,
        update_refs: false,
    }));
    peer.drive();
    let replacement = B16([77; 16]);
    peer.op(Op::Create(Create {
        id: replacement,
        path: Some(PATH.into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline("different note at original path".into())),
    }));
    peer.drive();
    peer.r.build_snapshot_now().unwrap();
    peer.drive();
    svc.compact(&COL, peer.r.head().seq);
    holder.log.faults.offline = false;
    let _ = holder.log.poll_pushes();
    holder.r.on_log_push(LogPush::Reconnected);
    settle(&mut peer, &mut holder);
    let status = holder.r.status(holder.s);
    assert_eq!(
        holder.r.stats.snapshots_installed,
        1,
        "peer {:?}, holder {:?}, status {:?}, rows {:?}",
        peer.r.head(),
        holder.r.head(),
        status,
        peer.r.confirmed_records()
    );
    release(&mut peer, &mut holder);
    holder.advance(ROOM_FILE_RECLAIM_MS + 3_001);
    observe_pair(&mut peer, &mut holder);
    let holds = holder.r.list_holds(holder.s).unwrap();
    let original = holder.r.store().record(&RID).unwrap().unwrap();
    let other = holder.r.store().record(&replacement).unwrap().unwrap();
    assert_eq!(other.doc, "different note at original path");
    assert!(
        original.doc == draft
            || holds
                .iter()
                .any(|h| h.id == RID && h.mine == w::snapshot::TextOrBlob::Text(draft.clone())),
        "original {original:?}, holds {holds:?}, files {:?}",
        sequences::files(&holder)
    );
}

#[test]
fn r8_snapshot_replacement_at_case_equivalent_path_retires_the_old_claim() {
    let (svc, mut peer, mut holder) = bound("r8-case-replacement");
    let draft = doc("local draft never transmitted");
    save_file(&mut peer, &mut holder, &draft);
    peer.op(Op::Delete(w::intent::Delete {
        id: RID,
        base_revision: None,
        if_revision: None,
    }));
    peer.drive();
    let new = B16([77; 16]);
    peer.op(Op::Create(Create {
        id: new,
        path: Some("notes/A.md".into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline("replacement".into())),
    }));
    peer.drive();
    assert_eq!(
        peer.r.store().record(&new).unwrap().unwrap().path,
        "notes/A.md"
    );
    peer.r.build_snapshot_now().unwrap();
    peer.drive();
    svc.compact(&COL, peer.r.head().seq);
    let _ = holder.log.poll_pushes();
    holder.r.on_log_push(LogPush::Reconnected);
    holder.drive();
    assert_eq!(holder.r.stats.snapshots_installed, 1);
    let other = session(&mut holder.r);
    let result = holder
        .r
        .fence_report(other, vec![claim("notes/A.md", false, "replacement")]);
    let holds = holder.r.list_holds(holder.s).unwrap();
    assert!(
        result.is_ok(),
        "deleted original's claim still blocks its replacement: {result:?}; holds {holds:?}"
    );
    let offered_id = holds.iter().find_map(|hold| {
        (hold.mine == w::snapshot::TextOrBlob::Text(draft.clone())).then_some(hold.id)
    });
    if let Some(id) = offered_id {
        holder
            .r
            .resolve_hold(holder.s, id, r::api::HoldResolution::KeepMine)
            .unwrap();
        release(&mut peer, &mut holder);
        holder.advance(ROOM_FILE_RECLAIM_MS + 3_001);
        observe_pair(&mut peer, &mut holder);
    }
    let replacement = peer.r.store().record(&new).unwrap();
    assert!(
        offered_id == Some(RID) && replacement.as_ref().is_some_and(|r| r.doc == "replacement"),
        "wrong draft attribution: offers {holds:?}, peer replacement after Keep mine {replacement:?}"
    );
}

#[test]
fn r8_leaving_an_unbound_room_never_reads_the_note_document() {
    let (_, mut peer, mut holder) = open_pair("r8-unbound-leave", OLD);
    peer.op(Op::Create(Create {
        id: B16([55; 16]),
        path: Some(DEST.into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline("unrelated".into())),
    }));
    settle(&mut peer, &mut holder);
    holder
        .r
        .fence_report(holder.s, vec![claim(DEST, false, "unrelated")])
        .unwrap();
    holder.r.room_join(holder.s, RID).unwrap();
    assert!(
        holder
            .r
            .store()
            .editor_writes()
            .unwrap()
            .iter()
            .all(|r| r.room_file.is_none())
    );
    fault_sql(
        &holder,
        "CREATE TEMP VIEW st_rec AS SELECT id,path_key,bucket,X'ff' AS row FROM main.st_rec",
    );
    let left = holder.r.room_leave(holder.s, RID);
    fault_sql(&holder, "DROP VIEW temp.st_rec");
    assert!(left.is_ok(), "unrelated record read broke leave: {left:?}");
}

#[test]
fn r9_snapshot_folded_directory_early_delete_false() {
    let (svc, mut peer, mut holder) = bound("r9-folded-no-prior-del");
    let draft = doc("local draft never transmitted");
    save_file(&mut peer, &mut holder, &draft);
    peer.op(Op::Delete(w::intent::Delete {
        id: RID,
        base_revision: None,
        if_revision: None,
    }));
    peer.drive();
    let new = B16([77; 16]);
    peer.op(Op::Create(Create {
        id: new,
        path: Some("noteſ/A.md".into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline("replacement".into())),
    }));
    peer.drive();
    assert_eq!(
        peer.r.store().record(&new).unwrap().unwrap().path,
        "noteſ/A.md"
    );
    peer.r.build_snapshot_now().unwrap();
    peer.drive();
    svc.compact(&COL, peer.r.head().seq);
    let _ = holder.log.poll_pushes();
    holder.r.on_log_push(LogPush::Reconnected);
    holder.drive();
    assert_eq!(holder.r.stats.snapshots_installed, 1);
    let other = session(&mut holder.r);
    let result = holder
        .r
        .fence_report(other, vec![claim("noteſ/A.md", false, "replacement")]);
    let holds = holder.r.list_holds(holder.s).unwrap();
    assert!(
        result.is_ok(),
        "deleted original's claim still blocks its replacement: {result:?}; holds {holds:?}"
    );
    let offered_id = holds.iter().find_map(|hold| {
        (hold.mine == w::snapshot::TextOrBlob::Text(draft.clone())).then_some(hold.id)
    });
    if let Some(id) = offered_id {
        holder
            .r
            .resolve_hold(holder.s, id, r::api::HoldResolution::KeepMine)
            .unwrap();
        release(&mut peer, &mut holder);
        holder.advance(ROOM_FILE_RECLAIM_MS + 3_001);
        observe_pair(&mut peer, &mut holder);
    }
    let replacement = peer.r.store().record(&new).unwrap();
    assert!(
        offered_id == Some(RID) && replacement.as_ref().is_some_and(|r| r.doc == "replacement"),
        "wrong draft attribution: offers {holds:?}, peer replacement after Keep mine {replacement:?}"
    );
}

#[test]
fn r9_snapshot_folded_directory_early_delete_true() {
    let (svc, mut peer, mut holder) = bound("r9-folded-prior-del");
    let draft = doc("local draft never transmitted");
    save_file(&mut peer, &mut holder, &draft);
    peer.op(Op::Delete(w::intent::Delete {
        id: RID,
        base_revision: None,
        if_revision: None,
    }));
    peer.drive();
    holder.drive();
    assert!(holder.r.store().record(&RID).unwrap().is_none());
    let new = B16([77; 16]);
    peer.op(Op::Create(Create {
        id: new,
        path: Some("noteſ/A.md".into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline("replacement".into())),
    }));
    peer.drive();
    assert_eq!(
        peer.r.store().record(&new).unwrap().unwrap().path,
        "noteſ/A.md"
    );
    peer.r.build_snapshot_now().unwrap();
    peer.drive();
    svc.compact(&COL, peer.r.head().seq);
    let _ = holder.log.poll_pushes();
    holder.r.on_log_push(LogPush::Reconnected);
    holder.drive();
    assert_eq!(holder.r.stats.snapshots_installed, 1);
    let other = session(&mut holder.r);
    let result = holder
        .r
        .fence_report(other, vec![claim("noteſ/A.md", false, "replacement")]);
    let holds = holder.r.list_holds(holder.s).unwrap();
    assert!(
        result.is_ok(),
        "deleted original's claim still blocks its replacement: {result:?}; holds {holds:?}"
    );
    let offered_id = holds.iter().find_map(|hold| {
        (hold.mine == w::snapshot::TextOrBlob::Text(draft.clone())).then_some(hold.id)
    });
    if let Some(id) = offered_id {
        holder
            .r
            .resolve_hold(holder.s, id, r::api::HoldResolution::KeepMine)
            .unwrap();
        release(&mut peer, &mut holder);
        holder.advance(ROOM_FILE_RECLAIM_MS + 3_001);
        observe_pair(&mut peer, &mut holder);
    }
    let replacement = peer.r.store().record(&new).unwrap();
    assert!(
        offered_id == Some(RID) && replacement.as_ref().is_some_and(|r| r.doc == "replacement"),
        "wrong draft attribution: offers {holds:?}, peer replacement after Keep mine {replacement:?}"
    );
}

#[test]
fn r9_unbound_leave_with_a_different_active_room_row() {
    let (_, mut p, mut h) = bound("r9-mixed-leave");
    let second = B16([55; 16]);
    p.op(Op::Create(Create {
        id: second,
        path: Some(DEST.into()),
        document: Some(Text::Inline("other".into())),
        type_name: None,
        frontmatter: None,
        body: None,
    }));
    settle(&mut p, &mut h);
    h.r.room_join(h.s, second).unwrap();
    assert!(h.r.store().editor_writes().unwrap().iter().any(|row| {
        row.room_file
            .as_ref()
            .is_some_and(|room| room.record == RID)
    }));
    fault_sql(
        &h,
        "CREATE TEMP VIEW st_rec AS SELECT id,path_key,bucket,X'ff' AS row FROM main.st_rec",
    );
    let result = h.r.room_leave(h.s, second);
    fault_sql(&h, "DROP VIEW temp.st_rec");
    assert!(result.is_ok(), "{result:?}");
}
