use super::*;

fn header_conflict(peer: &mut Node, holder: &mut Node, mine: &str) {
    peer.change(Some(OLD), HEADER);
    settle(peer, holder);
    let (callback, _) = holder.callback();
    holder
        .r
        .fence_result(holder.s, callback, FenceResult::BufferChanged(mine.into()))
        .unwrap();
    save_file(peer, holder, mine);
    assert!(holder.r.store().hold(&RID).unwrap().is_some());
}

#[test]
fn a_room_header_answer_settles_when_a_peer_deletes_the_record() {
    #[derive(Clone, Copy)]
    enum Deletion {
        BeforeAnswer,
        BeforeReopen,
        WhileAnswerPending,
    }
    use Deletion::*;
    use r::api::HoldResolution::{KeepBoth, KeepMine, TakeTheirs};
    for timing in [BeforeAnswer, BeforeReopen, WhileAnswerPending] {
        for how in [KeepMine, KeepBoth, TakeTheirs] {
            let (svc, mut p, mut h) = bound("room-header-delete");
            let mine = OLD
                .replace("old", "holder title")
                .replace("base", "holder body");
            header_conflict(&mut p, &mut h, &mine);
            let pending = matches!(timing, WhileAnswerPending);
            let queued = if pending {
                h.log.faults.offline = true;
                let receipt = h.r.resolve_hold(h.s, RID, how.clone()).unwrap();
                assert_eq!(receipt.state, w::client::ReceiptState::Pending);
                Some(receipt)
            } else {
                None
            };
            p.op(Op::Delete(w::intent::Delete {
                id: RID,
                base_revision: None,
                if_revision: None,
            }));
            p.drive();
            assert!(record_text(&p).is_none());
            if pending {
                h.log.faults.offline = false;
                h.r.on_log_push(LogPush::Reconnected);
            }
            settle(&mut p, &mut h);
            if matches!(timing, BeforeReopen) {
                let (dir, now) = (h.dir.clone(), h.now.clone());
                drop(h);
                h = reopen(&svc, dir, 2, now);
            }
            let receipt = queued.unwrap_or_else(|| {
                assert!(record_text(&h).is_none());
                assert_eq!(
                    h.r.store().hold(&RID).unwrap().unwrap().mine,
                    w::snapshot::TextOrBlob::Text(mine.clone())
                );
                h.r.resolve_hold(h.s, RID, how.clone()).unwrap()
            });
            settle(&mut p, &mut h);
            release(&mut p, &mut h);
            h.advance(ROOM_FILE_RECLAIM_MS);
            observe_pair(&mut p, &mut h);
            assert_eq!(
                h.r.store()
                    .local_receipt(&receipt.mutation)
                    .unwrap()
                    .unwrap()
                    .state,
                w::client::ReceiptState::Confirmed
            );
            if pending && how != KeepMine {
                // The first answer concerned the header while the record still
                // existed. The saved, independent body now faces a deletion.
                let holds = h.r.list_holds(h.s).unwrap();
                assert_eq!(holds.len(), 1);
                assert_eq!(holds[0].id, RID);
                assert_eq!(holds[0].mine, w::snapshot::TextOrBlob::Text(mine.clone()));
                assert!(holds[0].theirs.is_none());
                h.r.resolve_hold(h.s, RID, TakeTheirs).unwrap();
                settle(&mut p, &mut h);
            }
            let rows = p.r.confirmed_records().unwrap();
            assert_eq!(rows.len(), usize::from(how != TakeTheirs));
            if let Some(row) = rows.first() {
                assert_eq!(row.id == RID, how == KeepMine);
                assert_eq!(row.doc, mine);
                let v = |doc: String| DocVersion {
                    path: row.path.clone(),
                    doc: Text::Inline(doc),
                };
                p.op(Op::Document(Document {
                    id: row.id,
                    base: Some(v(mine.clone())),
                    new: Some(v(format!("{mine} later"))),
                    if_revision: None,
                }));
                settle(&mut p, &mut h);
            }
            h.advance(310_000);
            observe_pair(&mut p, &mut h);
            for node in [&mut p, &mut h] {
                let expected: std::collections::BTreeMap<_, _> = rows
                    .iter()
                    .map(|r| (r.path.clone(), format!("{mine} later")))
                    .collect();
                assert_eq!(
                    super::sequences::files(node),
                    expected,
                    "answer={how:?}, pending={pending}"
                );
                assert!(node.r.list_holds(node.s).unwrap().is_empty());
            }
        }
    }
}

#[test]
fn whole_file_choices_survive_a_new_binding() {
    for custom in [false, true] {
        let (_, mut p, mut h) = bound("whole-hold-rebound");
        p.r.room_join(p.s, RID).unwrap();
        confirm_body(&mut p, &mut h, "base", "peer");
        let mine = doc("outside");
        save_file(&mut p, &mut h, &mine);
        release(&mut p, &mut h);
        h.r.room_leave(h.s, RID).unwrap();
        h.advance(ROOM_FILE_RECLAIM_MS);
        assert_eq!(
            h.r.store().hold(&RID).unwrap().unwrap().mine,
            w::snapshot::TextOrBlob::Text(mine.clone())
        );
        h.report(h.s, &mine).unwrap();
        h.r.room_join(h.s, RID).unwrap();
        let (choice, chosen) = if custom {
            let text = doc("hand merged");
            (r::api::HoldResolution::Use(text.clone()), text)
        } else {
            (r::api::HoldResolution::KeepMine, mine.clone())
        };
        h.r.resolve_hold(h.s, RID, choice).unwrap();
        settle(&mut p, &mut h);
        assert_bodies(&p, &h, &chosen, &chosen, &mine);
        save_file(&mut p, &mut h, &chosen);
        assert_bodies(&p, &h, &chosen, &chosen, &chosen);
        assert!(h.r.store().holds().unwrap().is_empty());
    }
}

#[test]
fn each_verified_header_is_the_predecessor_for_the_next_edit() {
    for restart in [false, true] {
        for status in ["mine", "third"] {
            let (svc, mut p, mut h) = bound("verified-header-edit");
            p.r.room_join(p.s, RID).unwrap();
            let mine = OLD.replace("old", "mine").replace("base", "my draft");
            header_conflict(&mut p, &mut h, &mine);
            confirm_body(&mut p, &mut h, "base", "remote");
            release(&mut p, &mut h);
            h.r.resolve_hold(h.s, RID, r::api::HoldResolution::TakeTheirs)
                .unwrap();
            settle(&mut p, &mut h);
            let accepted = HEADER.replace("base", "my draft");
            assert_eq!(fs::read_to_string(h.file()).unwrap(), accepted);
            if restart {
                let (dir, now) = (h.dir.clone(), h.now.clone());
                drop(h);
                h = reopen(&svc, dir, 2, now);
            }
            let edited = accepted.replace("new", status);
            fs::write(h.file(), &edited).unwrap();
            h.advance(ROOM_FILE_RECLAIM_MS);
            observe_pair(&mut p, &mut h);
            let hold = h.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(edited.clone()));
            assert_eq!(
                hold.theirs,
                Some(w::snapshot::TextOrBlob::Text(
                    edited.replace("my draft", "remote")
                ))
            );
            h.r.resolve_hold(h.s, RID, r::api::HoldResolution::KeepMine)
                .unwrap();
            settle(&mut p, &mut h);
            assert_bodies(&p, &h, &edited, &edited, &edited);
        }
    }
}

#[test]
fn consecutive_file_and_folder_renames_carry_the_agreement() {
    for (folder, last) in [(false, "notes/c.md"), (false, PATH), (true, PATH)] {
        let (_, mut p, mut h) = bound("repeated-editor-move");
        let vault = h.dir.join("vault");
        let intermediate = if folder { "changed/a.md" } else { DEST };
        if folder {
            fs::rename(vault.join("notes"), vault.join("changed")).unwrap();
        } else {
            fs::rename(h.file(), vault.join(intermediate)).unwrap();
        }
        fs::write(vault.join(intermediate), AHEAD).unwrap();
        observe_pair(&mut p, &mut h);
        assert_eq!(p.r.store().record_at(intermediate).unwrap(), Some(RID));
        assert_eq!(record_text(&p).as_deref(), Some(OLD));
        if folder {
            fs::rename(vault.join("changed"), vault.join("notes")).unwrap();
        } else {
            fs::rename(vault.join(intermediate), vault.join(last)).unwrap();
        }
        observe_pair(&mut p, &mut h);
        assert_eq!(p.r.store().record_at(last).unwrap(), Some(RID));
        h.advance(ROOM_FILE_RECLAIM_MS);
        settle(&mut p, &mut h);
        for node in [&h, &p] {
            assert_eq!(record_text(node).as_deref(), Some(AHEAD));
            assert_eq!(
                fs::read_to_string(node.dir.join("vault").join(last)).unwrap(),
                AHEAD
            );
            assert!(node.r.store().holds().unwrap().is_empty());
        }
    }
}

#[test]
fn a_peer_rename_leaves_one_whole_file_choice_at_the_source() {
    for body in ["base", "local draft"] {
        for answer in 0..3 {
            let (_, mut p, mut h) = bound("moved-with-header-conflict");
            let mut mine = doc(body).replace("old", "mine");
            header_conflict(&mut p, &mut h, &mine);
            p.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: DEST.into(),
                if_revision: None,
                update_refs: false,
            }));
            settle(&mut p, &mut h);
            observe_pair(&mut p, &mut h);
            assert_eq!(fs::read_to_string(h.file()).unwrap(), mine);
            let holds = h.r.store().holds().unwrap();
            assert_eq!(holds.len(), 1);
            let leftover = &holds[0];
            assert_eq!(leftover.id, RID);
            assert_eq!(leftover.path, PATH);
            assert_eq!(leftover.mine, w::snapshot::TextOrBlob::Text(mine.clone()));
            assert_eq!(
                leftover.theirs,
                Some(w::snapshot::TextOrBlob::Text(HEADER.into()))
            );
            if answer == 0 && body == "local draft" {
                mine.push_str(" continued");
                fs::write(h.file(), &mine).unwrap();
                observe_pair(&mut p, &mut h);
                let updated = h.r.store().holds().unwrap();
                assert_eq!(updated.len(), 1);
                assert_eq!(updated[0].id, leftover.id);
                assert_eq!(updated[0].mine, w::snapshot::TextOrBlob::Text(mine.clone()));
            }
            super::settlement::state_after_peer_edit(&mut p, &mut h, RID, answer);
        }
    }
}

#[test]
fn a_whole_document_conflict_raised_before_join_stays_whole() {
    let (_, mut p, mut h) = open_pair("hold-precedes-room", OLD);
    let target = HEADER.replace("base", "before join");
    let mine = AHEAD.replace("old", "mine");
    p.change(Some(OLD), &target);
    settle(&mut p, &mut h);
    let (cb, _) = h.callback();
    h.r.fence_result(h.s, cb, FenceResult::BufferChanged(mine.clone()))
        .unwrap();
    save_file(&mut p, &mut h, &mine);
    assert!(h.r.store().hold(&RID).unwrap().is_some());
    h.r.room_join(h.s, RID).unwrap();
    p.r.room_join(p.s, RID).unwrap();
    confirm_body(&mut p, &mut h, "before join", "newest confirmed");
    h.r.resolve_hold(h.s, RID, r::api::HoldResolution::KeepMine)
        .unwrap();
    settle(&mut p, &mut h);
    assert_bodies(&p, &h, &mine, &mine, &mine);
}

#[test]
fn a_viewer_autosave_stays_in_the_bound_room_file() {
    use w::policy::{MemberSet, PolicyOp, Role};

    for in_room in [false, true] {
        let (svc, mut p, mut h) = open_pair("viewer-autosave", OLD);
        if in_room {
            h.r.room_join(h.s, RID).unwrap();
        }
        r::testkit::TestControlPlane::new(COL).append(
            &svc,
            vec![
                PolicyOp::MemberSet(MemberSet {
                    account: B16([0xab; 16]),
                    role: Role::Owner,
                }),
                PolicyOp::MemberSet(MemberSet {
                    account: r::testkit::TEST_OWNER,
                    role: Role::Viewer,
                }),
            ],
        );
        settle(&mut p, &mut h);
        let draft = doc("viewer draft");
        save_file(&mut p, &mut h, &draft);
        assert_bodies(&p, &h, OLD, OLD, &draft);
        let holds = h.r.store().holds().unwrap();
        if in_room {
            assert!(holds.is_empty());
        } else {
            assert_eq!(holds.len(), 1);
            assert_eq!(holds[0].reason, w::client::HoldReason::ReadOnly);
        }
    }
}
