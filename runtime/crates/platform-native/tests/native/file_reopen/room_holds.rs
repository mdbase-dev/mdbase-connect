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
            if how == KeepMine && !pending {
                assert_eq!(queued_choice_path(&h, receipt.mutation), PATH);
            }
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
                // The ordinary row survives this restart and Keep mine (#2591).
                let mut expected = expected;
                if matches!(timing, BeforeReopen) && how == KeepMine && node.n == 2 {
                    assert_eq!(
                        node.r.store().record(&RID).unwrap().unwrap().doc,
                        format!("{mine} later")
                    );
                    let retained = node.r.store().editor_writes().unwrap();
                    let [row] = &retained[..] else {
                        panic!("restored ordinary file {retained:?}")
                    };
                    assert!(row.steps.is_empty() && row.room_file.is_none());
                    assert!(!node.r.testing_file_claim(node.s, PATH));
                    expected.insert(PATH.into(), mine.clone());
                }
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
        let receipt = h.r.resolve_hold(h.s, RID, choice).unwrap();
        assert_eq!(queued_choice_path(&h, receipt.mutation), PATH);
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

// Reclaim the ordinary editor after its offline draft meets a peer change.
// This gives the source the same disk ancestor, open offer and zero-step row.
fn ordinary_reclaimed_draft(tag: &str, mine: &str) -> (Node, Node) {
    let (_, mut p, mut h) = open_pair(tag, OLD);
    release(&mut p, &mut h);
    h.log.faults.offline = true;
    save_file(&mut p, &mut h, mine);
    p.change(Some(OLD), HEADER);
    p.drive();
    h.log.faults.offline = false;
    h.r.on_log_push(LogPush::Reconnected);
    settle(&mut p, &mut h);
    let confirmed = p.r.store().record(&RID).unwrap().unwrap();
    if confirmed.doc != HEADER {
        p.change(Some(&confirmed.doc), HEADER);
        settle(&mut p, &mut h);
    }
    assert_eq!(h.r.store().record(&RID).unwrap().unwrap().doc, HEADER);
    h.report(h.s, mine).unwrap();
    (p, h)
}

#[test]
fn a_peer_rename_leaves_one_whole_file_choice_at_the_source() {
    for body in ["base", "local draft"] {
        for answer in 0..3 {
            let mut outcomes = Vec::new();
            for room in [false, true] {
                let mut mine = doc(body).replace("old", "mine");
                let (mut p, mut h) = if room {
                    let (_, mut p, mut h) = bound("moved-with-header-conflict");
                    header_conflict(&mut p, &mut h, &mine);
                    (p, h)
                } else {
                    ordinary_reclaimed_draft("ordinary-moved-header-conflict", &mine)
                };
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
                    // After X moves, main holds a genuine later save on a new ID.
                    assert_eq!(updated.len(), 2);
                    assert!(updated.contains(leftover));
                    assert!(
                        updated.iter().any(|h| h.id != RID
                            && h.mine == w::snapshot::TextOrBlob::Text(mine.clone()))
                    );
                }
                super::settlement::answer_then_peer_edit(&mut p, &mut h, RID, answer);
                let record = h.r.store().record(&RID).unwrap().unwrap();
                assert!(record.doc.ends_with(" later"));
                assert_eq!(record.doc, p.r.store().record(&RID).unwrap().unwrap().doc);
                let remaining: Vec<_> =
                    h.r.store()
                        .holds()
                        .unwrap()
                        .into_iter()
                        .map(|h| (h.id == RID, h.path, h.base, h.mine, h.theirs))
                        .collect();
                assert!(p.r.store().holds().unwrap().is_empty());
                outcomes.push((
                    record.path,
                    record.doc,
                    remaining,
                    super::sequences::files(&h),
                    super::sequences::files(&p),
                ));
            }
            assert_eq!(outcomes[0], outcomes[1], "{body} answer {answer}");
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

fn has_header_marker(node: &Node, id: B16) -> bool {
    node.r.store().editor_writes().unwrap().iter().any(|row| {
        row.room_file
            .as_ref()
            .is_some_and(|room| room.record == id && room.header_choice.is_some())
    })
}

#[test]
fn a_retired_rooms_header_choice_cannot_change_a_later_body_answer() {
    use r::api::HoldResolution::{KeepBoth, KeepMine, TakeTheirs};
    use w::client::ReceiptState::{Confirmed, Pending, Rejected};
    use w::policy::{MemberSet, PolicyOp, Role};

    #[derive(Debug, Clone, Copy, PartialEq)]
    enum History {
        QueuedDismissal,
        PeerDismissal,
        AnswerForbidden,
        RelayRefused,
        ReadOnlyDiscard,
        OpenWhileJoined,
        SameSidesAfterClockRollback,
    }
    use History::*;

    for history in [
        QueuedDismissal,
        PeerDismissal,
        AnswerForbidden,
        RelayRefused,
        ReadOnlyDiscard,
        OpenWhileJoined,
        SameSidesAfterClockRollback,
    ] {
        for answer in [KeepMine, KeepBoth, TakeTheirs] {
            let (svc, mut peer, mut holder) = bound("room-header-choice-lifetime");
            let header_draft = OLD.replace("old", "tart").replace("base", "peel");
            header_conflict(&mut peer, &mut holder, &header_draft);
            let first_choice = holder.r.store().hold(&RID).unwrap().unwrap();
            fs::remove_file(holder.file()).unwrap();
            holder.observe();
            holder.advance(3_001);
            holder.observe();
            settle(&mut peer, &mut holder);
            release(&mut peer, &mut holder);
            holder.r.room_leave(holder.s, RID).unwrap();
            holder.advance(ROOM_FILE_RECLAIM_MS + 1);
            observe_pair(&mut peer, &mut holder);
            assert!(
                holder
                    .r
                    .store()
                    .editor_writes()
                    .unwrap()
                    .iter()
                    .all(|row| row.room_file.is_none())
            );

            let change_role = |peer: &mut Node, holder: &mut Node, role| {
                r::testkit::TestControlPlane::new(COL).append(
                    &svc,
                    vec![
                        PolicyOp::MemberSet(MemberSet {
                            account: B16([0xab; 16]),
                            role: Role::Owner,
                        }),
                        PolicyOp::MemberSet(MemberSet {
                            account: r::testkit::TEST_OWNER,
                            role,
                        }),
                    ],
                );
                settle(peer, holder);
            };
            match history {
                PeerDismissal => {
                    let conflicts = peer.r.store().conflicts(Some(&RID)).unwrap();
                    assert!(!conflicts.is_empty());
                    for c in conflicts {
                        peer.op(Op::ConflictDismiss(w::intent::ConflictDismiss {
                            mutation: c.mutation,
                            record: c.conflict.id,
                        }));
                    }
                    settle(&mut peer, &mut holder);
                    assert!(holder.r.store().conflicts(Some(&RID)).unwrap().is_empty());
                    assert!(holder.r.store().hold(&RID).unwrap().is_some());
                }
                AnswerForbidden => {
                    change_role(&mut peer, &mut holder, Role::Viewer);
                    let err = holder.r.resolve_hold(holder.s, RID, KeepBoth).unwrap_err();
                    assert_eq!(err.problem().code, "forbidden");
                    assert!(holder.r.store().hold(&RID).unwrap().is_some());
                    change_role(&mut peer, &mut holder, Role::Owner);
                }
                RelayRefused => holder.log.faults.item_bytes_limit = Some(1),
                _ => {}
            }
            let first = holder.r.resolve_hold(holder.s, RID, TakeTheirs).unwrap();
            assert_eq!(
                first.state,
                if history == PeerDismissal {
                    Confirmed
                } else {
                    Pending
                }
            );
            settle(&mut peer, &mut holder);
            assert!(holder.r.store().hold(&RID).unwrap().is_none());
            if history == RelayRefused {
                assert_eq!(
                    holder.r.receipt(holder.s, first.mutation).unwrap().state,
                    Rejected
                );
                holder.log.faults.item_bytes_limit = None;
            }
            if history == ReadOnlyDiscard {
                change_role(&mut peer, &mut holder, Role::Viewer);
                fs::write(holder.file(), "separate view-only draft").unwrap();
                holder.observe();
                assert_eq!(
                    holder.r.store().hold(&RID).unwrap().unwrap().reason,
                    w::client::HoldReason::ReadOnly
                );
                assert_eq!(
                    holder
                        .r
                        .resolve_hold(holder.s, RID, TakeTheirs)
                        .unwrap()
                        .state,
                    Confirmed
                );
                change_role(&mut peer, &mut holder, Role::Owner);
            }

            let (mine, theirs) = if history == SameSidesAfterClockRollback {
                let current = record_text(&peer).unwrap();
                peer.change(Some(&current), OLD);
                observe_pair(&mut peer, &mut holder);
                holder.now.0.set(first_choice.since as u64);
                (header_draft.as_str(), HEADER)
            } else {
                ("unique holder lemon", "unique peer apple")
            };
            let before = record_text(&peer).unwrap();
            holder.log.faults.offline = true;
            fs::write(holder.file(), mine).unwrap();
            holder.observe();
            peer.change(Some(&before), theirs);
            peer.drive();
            if history == OpenWhileJoined {
                assert!(holder.r.store().hold(&RID).unwrap().is_none());
                holder.report(holder.s, mine).unwrap();
                holder.r.room_join(holder.s, RID).unwrap();
            }
            holder.log.faults.offline = false;
            holder.r.on_log_push(LogPush::Reconnected);
            observe_pair(&mut peer, &mut holder);
            let choice = holder.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(choice.mine, w::snapshot::TextOrBlob::Text(mine.into()));
            assert_eq!(
                choice.theirs,
                Some(w::snapshot::TextOrBlob::Text(theirs.into()))
            );
            if history == SameSidesAfterClockRollback {
                assert_eq!(
                    (choice.since, &choice.base, &choice.mine, &choice.theirs),
                    (
                        first_choice.since,
                        &first_choice.base,
                        &first_choice.mine,
                        &first_choice.theirs
                    )
                );
            }
            if history != OpenWhileJoined {
                holder.report(holder.s, mine).unwrap();
                holder.r.room_join(holder.s, RID).unwrap();
            }
            assert!(holder.r.store().editor_writes().unwrap().iter().any(|row| {
                row.room_file
                    .as_ref()
                    .is_some_and(|room| room.record == RID)
            }));
            // In the repeated-sides case, the holder changed the body and
            // the peer changed the header. Their record already contains both.
            let confirmed = record_text(&holder).unwrap();
            if history == SameSidesAfterClockRollback {
                assert_eq!(confirmed, HEADER.replace("base", "peel"));
            } else {
                assert_eq!(confirmed, theirs);
            }
            holder
                .r
                .resolve_hold(holder.s, RID, answer.clone())
                .unwrap();
            settle(&mut peer, &mut holder);
            release(&mut peer, &mut holder);
            holder.advance(ROOM_FILE_RECLAIM_MS + 1);
            observe_pair(&mut peer, &mut holder);
            let expected = if answer == KeepMine { mine } else { &confirmed };
            for node in [&peer, &holder] {
                let docs = super::sequences::files(node);
                assert_eq!(
                    record_text(node).as_deref(),
                    Some(expected),
                    "{history:?} {answer:?}"
                );
                assert_eq!(
                    docs.get(PATH).map(String::as_str),
                    Some(expected),
                    "{history:?} {answer:?}"
                );
                if answer == KeepBoth {
                    assert!(
                        docs.iter().any(|(path, doc)| path != PATH && doc == mine),
                        "{history:?}"
                    );
                }
                assert!(
                    node.r.store().holds().unwrap().is_empty(),
                    "{history:?} {answer:?}"
                );
            }
        }
    }
}

#[test]
fn a_header_answer_carries_a_custom_body_that_the_room_never_saw() {
    let (_, mut peer, mut holder) = bound("room-header-custom-body");
    let saved = OLD.replace("old", "tart").replace("base", "saved lemon");
    header_conflict(&mut peer, &mut holder, &saved);
    let custom = saved.replace("saved lemon", "my hand-merged lemon and apple");
    let receipt = holder
        .r
        .resolve_hold(holder.s, RID, r::api::HoldResolution::Use(custom.clone()))
        .unwrap();
    settle(&mut peer, &mut holder);
    assert_eq!(
        holder.r.receipt(holder.s, receipt.mutation).unwrap().state,
        w::client::ReceiptState::Confirmed
    );
    let original_after_answer = record_text(&holder);
    release(&mut peer, &mut holder);
    holder.advance(ROOM_FILE_RECLAIM_MS + 1);
    observe_pair(&mut peer, &mut holder);
    assert_eq!(original_after_answer.as_ref(), Some(&custom));
    for node in [&peer, &holder] {
        assert_eq!(record_text(node).as_ref(), Some(&custom));
    }
}

#[test]
fn retiring_a_marked_room_source_opens_a_whole_document_choice() {
    use r::api::HoldResolution::{KeepBoth, KeepMine, TakeTheirs};
    for replace in [false, true] {
        for answer in [KeepMine, KeepBoth, TakeTheirs] {
            let (_, mut p, mut h) = bound("marked-room-source-retirement");
            let mine = OLD
                .replace("old", "holder title")
                .replace("base", "unconfirmed lemon");
            header_conflict(&mut p, &mut h, &mine);
            assert!(has_header_marker(&h, RID));
            let new = B16([47; 16]);
            if replace {
                atomic_replacement(&mut p, new);
            } else {
                p.op(Op::Rename(w::intent::Rename {
                    id: RID,
                    from: PATH.into(),
                    to: DEST.into(),
                    if_revision: None,
                    update_refs: false,
                }));
            }
            settle(&mut p, &mut h);
            let hold = h.r.store().hold(&RID).unwrap().unwrap();
            assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(mine.clone()));
            assert_eq!(hold.path, PATH);
            assert_eq!(hold.reason, w::client::HoldReason::Conflict);
            assert_eq!(
                hold.theirs,
                Some(w::snapshot::TextOrBlob::Text(HEADER.into()))
            );
            assert!(!has_header_marker(&h, RID));
            let has_source =
                h.r.store().editor_writes().unwrap().into_iter().any(|r| {
                    r.path == PATH && r.room_file.as_ref().is_some_and(|x| x.record == RID)
                });
            assert!(!has_source);
            h.r.resolve_hold(h.s, RID, answer.clone()).unwrap();
            settle(&mut p, &mut h);
            release(&mut p, &mut h);
            h.advance(ROOM_FILE_RECLAIM_MS + 1);
            observe_pair(&mut p, &mut h);
            let holder_dir = h.dir.clone();
            for node in [&mut p, &mut h] {
                let docs = node.r.confirmed_records().unwrap();
                let files = super::sequences::files(node);
                let original = docs.iter().find(|r| r.id == RID);
                let holds = node.r.store().holds().unwrap();
                if replace {
                    assert_eq!(
                        docs.iter().find(|r| r.id == new).unwrap().doc,
                        "replacement body"
                    );
                    assert!(original.is_none());
                    if answer == KeepMine && node.dir == holder_dir {
                        assert!(holds.iter().any(|h| h.id == RID
                            && h.mine == w::snapshot::TextOrBlob::Text(mine.clone())));
                    }
                } else {
                    let original = original.unwrap();
                    let (path, doc) = if answer == KeepMine {
                        (PATH, mine.as_str())
                    } else {
                        (DEST, HEADER)
                    };
                    assert_eq!((&*original.path, &*original.doc), (path, doc));
                    assert_eq!(files.get(path).map(String::as_str), Some(doc));
                    assert!(holds.is_empty());
                }
                if answer == KeepBoth {
                    let copy = docs
                        .iter()
                        .find(|r| r.id != RID && r.id != new && r.doc == mine)
                        .unwrap();
                    assert_eq!(files.get(&copy.path), Some(&mine));
                }
                if answer == TakeTheirs {
                    assert!(!docs.iter().any(|r| r.doc == mine));
                    assert!(!files.values().any(|doc| doc == &mine));
                }
                assert!(!has_header_marker(node, RID));
            }
        }
    }
}

#[test]
fn agreeing_on_the_body_keeps_the_displayed_room_header_choice() {
    let (_, mut peer, mut holder) = bound("room-header-body-agrees");
    let mine = OLD.replace("old", "holder title");
    header_conflict(&mut peer, &mut holder, &mine);
    holder
        .r
        .fence_report(holder.s, vec![claim(PATH, false, &mine)])
        .unwrap();
    let later = HEADER.replace("base", "new peer body");
    peer.change(Some(HEADER), &later);
    settle(&mut peer, &mut holder);
    holder
        .r
        .resolve_hold(holder.s, RID, r::api::HoldResolution::KeepMine)
        .unwrap();
    settle(&mut peer, &mut holder);
    assert_eq!(
        record_text(&peer),
        Some(mine.replace("base", "new peer body"))
    );
}

#[test]
fn r8_keep_mine_with_absent_header_source_preserves_its_saved_body() {
    let (_, mut peer, mut holder) = bound("r8-absent-header-source");
    let mine = OLD
        .replace("old", "my title")
        .replace("base", "sole saved draft");
    header_conflict(&mut peer, &mut holder, &mine);
    let hold = holder.r.store().hold(&RID).unwrap().unwrap();
    assert!(has_header_marker(&holder, RID));
    assert_eq!(hold.mine, w::snapshot::TextOrBlob::Text(mine.clone()));
    fs::remove_file(holder.file()).unwrap();
    let receipt = holder
        .r
        .resolve_hold(holder.s, RID, r::api::HoldResolution::KeepMine)
        .unwrap();
    assert_eq!(queued_choice_path(&holder, receipt.mutation), PATH);
    settle(&mut peer, &mut holder);
    release(&mut peer, &mut holder);
    holder.advance(ROOM_FILE_RECLAIM_MS + 3_001);
    observe_pair(&mut peer, &mut holder);
    let mut surviving = Vec::new();
    let mut states = Vec::new();
    for node in [&mut holder, &mut peer] {
        let records = node.r.confirmed_records().unwrap();
        let files = super::sequences::files(node);
        let holds = node.r.list_holds(node.s).unwrap();
        surviving.extend(records.iter().map(|row| row.doc.clone()));
        surviving.extend(files.values().cloned());
        for hold in &holds {
            for side in std::iter::once(&hold.mine).chain(hold.theirs.iter()) {
                if let w::snapshot::TextOrBlob::Text(text) = side {
                    surviving.push(text.clone());
                }
            }
        }
        states.push((node.n, records, files, holds));
    }
    assert!(
        surviving
            .iter()
            .any(|text| text.contains("sole saved draft")),
        "selected body absent on both devices: {states:?}"
    );
}

#[test]
fn r9_answers_around_a_filesystem_change() {
    use r::api::HoldResolution::*;
    let mut failures = vec![];
    for offline in [false, true] {
        for change in ["removed", "moved", "replaced"] {
            for answer in ["mine", "both", "theirs", "use", "delete"] {
                let tag = format!("r9-{offline}-{change}-{answer}");
                let (_, mut p, mut h) = bound(&tag);
                let mine = doc("first saved words").replace("old", "holder title");
                header_conflict(&mut p, &mut h, &mine);
                assert!(has_header_marker(&h, RID));
                let other_words = "separate replacement words";
                let replacement = h.dir.join("vault/replacement.tmp");
                match change {
                    "removed" => fs::remove_file(h.file()).unwrap(),
                    "moved" => fs::rename(h.file(), h.dir.join("vault/notes/c.md")).unwrap(),
                    _ => {
                        fs::write(&replacement, doc(other_words)).unwrap();
                        fs::rename(replacement, h.file()).unwrap();
                    }
                }
                h.log.faults.offline = offline;
                let use_doc = doc("hand selected words").replace("old", "custom title");
                let choice = match answer {
                    "mine" => KeepMine,
                    "both" => KeepBoth,
                    "theirs" => TakeTheirs,
                    "use" => Use(use_doc),
                    _ => Delete,
                };
                let receipt = h.r.resolve_hold(h.s, RID, choice).unwrap();
                if matches!(answer, "mine" | "use") {
                    assert_eq!(queued_choice_path(&h, receipt.mutation), PATH, "{tag}");
                }
                if offline {
                    h.drive();
                    h.log.faults.offline = false;
                    h.r.on_log_push(LogPush::Reconnected);
                }
                settle(&mut p, &mut h);
                release(&mut p, &mut h);
                h.advance(ROOM_FILE_RECLAIM_MS + 3_001);
                observe_pair(&mut p, &mut h);
                let mut all = vec![];
                for n in [&mut p, &mut h] {
                    let records = n.r.confirmed_records().unwrap();
                    let holds = n.r.list_holds(n.s).unwrap();
                    for row in records {
                        all.push((Some(row.id), row.doc));
                    }
                    for hold in holds {
                        for side in std::iter::once(&hold.mine).chain(hold.theirs.iter()) {
                            if let w::snapshot::TextOrBlob::Text(txt) = side {
                                all.push((Some(hold.id), txt.clone()));
                            }
                        }
                    }
                    for (path, file) in super::sequences::files(n) {
                        let owner =
                            n.r.store()
                                .record_at(&mdbn_core::paths::path_key(&path))
                                .unwrap();
                        all.push((owner, file));
                    }
                }
                let word = if answer == "use" {
                    "hand selected words"
                } else {
                    "first saved words"
                };
                let selected_ok = match answer {
                    "mine" | "use" => all
                        .iter()
                        .any(|(id, s)| *id == Some(RID) && s.contains(word)),
                    "both" => all
                        .iter()
                        .any(|(id, s)| id.is_some() && *id != Some(RID) && s.contains(word)),
                    _ => true,
                };
                let other_ok =
                    change != "replaced" || all.iter().any(|(_, s)| s.contains(other_words));
                if !selected_ok || !other_ok {
                    failures.push(format!(
                        "{tag} selected={selected_ok} replacement={other_ok} {all:?}"
                    ));
                }
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn r9_same_marked_offer_rereads_the_saved_body_for_use() {
    use r::api::HoldResolution::Use;
    for selected_matches_file in [true, false] {
        let tag = format!("r9-marker-live-{selected_matches_file}");
        let (_, mut p, mut h) = bound(&tag);
        let offered = doc("shown body").replace("old", "shown header");
        header_conflict(&mut p, &mut h, &offered);
        assert!(has_header_marker(&h, RID));
        let edited = doc("unobserved live body").replace("old", "file header");
        fs::write(h.file(), &edited).unwrap();
        let selected_body = if selected_matches_file {
            "unobserved live body"
        } else {
            "custom body not in the file"
        };
        let selected = doc(selected_body).replace("old", "custom header");
        let original_hold = h.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(original_hold.mine, w::snapshot::TextOrBlob::Text(offered));
        h.r.resolve_hold(h.s, RID, Use(selected)).unwrap();
        let pending = h.r.store().pending(None, 100).unwrap();
        let sent = pending
            .iter()
            .flat_map(|q| q.mutation.ops.iter())
            .find_map(|op| {
                if let w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) = op {
                    let Text::Inline(s) = &d.new.as_ref()?.doc else {
                        return None;
                    };
                    assert_eq!(d.new.as_ref().unwrap().path, PATH);
                    s.contains("custom header").then_some(s.as_str())
                } else {
                    None
                }
            });
        let want = doc(if selected_matches_file {
            "base"
        } else {
            selected_body
        })
        .replace("old", "custom header");
        assert_eq!(sent, Some(want.as_str()));
        settle(&mut p, &mut h);
        release(&mut p, &mut h);
        h.advance(ROOM_FILE_RECLAIM_MS + 3_001);
        observe_pair(&mut p, &mut h);
        assert!([&p,&h].iter().any(|n| n.r.store().record(&RID).unwrap().is_some_and(|r| r.doc.contains(selected_body)) ||
          n.r.store().hold(&RID).unwrap().is_some_and(|hold| [&hold.mine].into_iter().chain(hold.theirs.as_ref()).any(|side| matches!(side,w::snapshot::TextOrBlob::Text(s) if s.contains(selected_body))))),
          "selected {selected_body:?} did not survive on the original ID");
    }
}

#[test]
fn r9_custom_use_on_marked_missing_source_after_peer_rename() {
    // ordinary_whole_answer_during_the_move_window on main submits at a.md.
    // A waiting room row keeps the surviving name until the watcher settles.
    let mut failures = Vec::new();
    for move_file in [false, true] {
        let (_, mut p, mut h) = bound(&format!("r9-peer-rename-custom-{move_file}"));
        let mine = doc("local draft").replace("old", "my title");
        header_conflict(&mut p, &mut h, &mine);
        if move_file {
            fs::rename(h.file(), h.dir.join("vault/notes/c.md")).unwrap();
        } else {
            fs::remove_file(h.file()).unwrap();
        }
        p.op(Op::Rename(w::intent::Rename {
            id: RID,
            from: PATH.into(),
            to: DEST.into(),
            if_revision: None,
            update_refs: false,
        }));
        p.drive();
        settle(&mut p, &mut h);
        let record = h.r.store().record(&RID).unwrap().unwrap();
        assert_eq!(record.path, DEST);
        let hold = h.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(hold.path, PATH);
        assert!(has_header_marker(&h, RID));
        let selected = doc("unique manually selected text").replace("old", "hand edited");
        h.r.resolve_hold(h.s, RID, r::api::HoldResolution::Use(selected.clone()))
            .unwrap();
        let pending = h.r.store().pending(None, 100).unwrap();
        let to = pending.iter().flat_map(|p| &p.mutation.ops).find_map(|op| {
            if let w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) = op
                && let Some(new) = &d.new
                && new.doc == Text::Inline(selected.clone())
            {
                return Some(new.path.clone());
            }
            None
        });
        settle(&mut p, &mut h);
        let after_answer = p.r.store().record(&RID).unwrap();
        release(&mut p, &mut h);
        h.advance(ROOM_FILE_RECLAIM_MS + 3_001);
        observe_pair(&mut p, &mut h);
        let mut survivors = Vec::new();
        let mut states = Vec::new();
        for n in [&mut p, &mut h] {
            let records = n.r.confirmed_records().unwrap();
            let holds = n.r.list_holds(n.s).unwrap();
            let files = super::sequences::files(n);
            survivors.extend(records.iter().map(|row| row.doc.clone()));
            survivors.extend(files.values().cloned());
            for hold in &holds {
                for side in std::iter::once(&hold.mine).chain(hold.theirs.as_ref()) {
                    if let w::snapshot::TextOrBlob::Text(text) = side {
                        survivors.push(text.clone());
                    }
                }
            }
            states.push((records, holds, files));
        }
        let survives = survivors
            .iter()
            .any(|text| text.contains("unique manually selected text"));
        if to.as_deref() != Some(DEST) || !survives {
            failures.push(format!("moved={move_file} queued={to:?} selected survives={survives} after answer={after_answer:?} final={states:?}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn r9_pending_answer_then_move_and_refill_source() {
    use r::api::HoldResolution::*;
    let mut failures = vec![];
    for offline in [false, true] {
        for answer in ["mine", "both", "theirs", "use", "delete"] {
            let tag = format!("r9-after-{offline}-{answer}");
            let (_, mut p, mut h) = bound(&tag);
            let mine = doc("unconfirmed selected words").replace("old", "holder");
            header_conflict(&mut p, &mut h, &mine);
            let offer = h.r.store().hold(&RID).unwrap().unwrap();
            eprintln!("{tag} offer={offer:?}");
            h.log.faults.offline = offline;
            let selected = match answer {
                "mine" => KeepMine,
                "both" => KeepBoth,
                "theirs" => TakeTheirs,
                "use" => Use(mine.replace("holder", "edited header")),
                _ => Delete,
            };
            let receipt = h.r.resolve_hold(h.s, RID, selected).unwrap();
            let moved = "notes/c.md";
            fs::rename(h.file(), h.dir.join("vault").join(moved)).unwrap();
            fs::write(h.file(), "replacement words at original path").unwrap();
            h.observe();
            h.drive();
            if offline {
                h.log.faults.offline = false;
                h.r.on_log_push(LogPush::Reconnected);
            }
            settle(&mut p, &mut h);
            release(&mut p, &mut h);
            h.advance(ROOM_FILE_RECLAIM_MS + 3001);
            observe_pair(&mut p, &mut h);
            let mut identity_ok = !matches!(answer, "mine" | "use" | "both");
            let mut replacement_ok = false;
            let mut witness = vec![];
            for n in [&mut p, &mut h] {
                let rec = n.r.confirmed_records().unwrap();
                let holds = n.r.list_holds(n.s).unwrap();
                let files = super::sequences::files(n);
                if matches!(answer, "mine" | "use") {
                    assert!(
                        rec.iter().any(|r| r.id == RID && r.path == PATH),
                        "{tag} {rec:?}"
                    );
                    assert!(
                        rec.iter().any(|r| r.id != RID
                            && r.path == moved
                            && r.doc.contains("unconfirmed selected words")),
                        "{tag} {rec:?}"
                    );
                    identity_ok = true;
                }
                for (id, s) in
                    rec.iter()
                        .map(|r| (r.id, r.doc.as_str()))
                        .chain(holds.iter().filter_map(|h| match &h.mine {
                            w::snapshot::TextOrBlob::Text(s) => Some((h.id, s.as_str())),
                            _ => None,
                        }))
                {
                    identity_ok |= (if answer == "both" {
                        id != RID
                    } else {
                        id == RID
                    }) && s.contains("unconfirmed selected words");
                    replacement_ok |= s.contains("replacement words");
                }
                replacement_ok |= files.values().any(|s| s.contains("replacement words"));
                witness.push((rec, holds, files));
            }
            if !identity_ok || !replacement_ok {
                failures.push(format!("{tag} selected={identity_ok} replacement={replacement_ok} receipt={:?} {witness:?}", h.r.receipt(h.s,receipt.mutation)));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn r9_move_only_and_ordinary_controls() {
    use r::api::HoldResolution::*;
    let mut failures = vec![];
    for ordinary in [false, true] {
        let offline = true;
        for refill in [false, true] {
            for answer in ["mine", "use"] {
                let tag = format!("r9-control-{ordinary}-{refill}-{answer}");
                let (_, mut p, mut h) = if ordinary {
                    open_pair(&tag, OLD)
                } else {
                    bound(&tag)
                };
                let mine = doc("unconfirmed selected words").replace("old", "holder");
                header_conflict(&mut p, &mut h, &mine);
                h.log.faults.offline = offline;
                let selected = match answer {
                    "mine" => KeepMine,
                    "both" => KeepBoth,
                    "theirs" => TakeTheirs,
                    "use" => Use(mine.replace("holder", "edited header")),
                    _ => Delete,
                };
                let receipt = h.r.resolve_hold(h.s, RID, selected).unwrap();
                let moved = "notes/c.md";
                fs::rename(h.file(), h.dir.join("vault").join(moved)).unwrap();
                if refill {
                    fs::write(h.file(), "replacement words at original path").unwrap();
                }
                h.observe();
                h.drive();
                if offline {
                    h.log.faults.offline = false;
                    h.r.on_log_push(LogPush::Reconnected);
                }
                settle(&mut p, &mut h);
                release(&mut p, &mut h);
                h.advance(ROOM_FILE_RECLAIM_MS + 3001);
                observe_pair(&mut p, &mut h);
                let mut offered_or_confirmed = false;
                for node in [&mut p, &mut h] {
                    let rows = node.r.confirmed_records().unwrap();
                    if refill {
                        assert!(
                            rows.iter().any(|r| r.id == RID && r.path == PATH),
                            "{tag} {rows:?}"
                        );
                        if !rows.iter().any(|r| {
                            r.id != RID
                                && r.path == moved
                                && r.doc.contains("unconfirmed selected words")
                        }) {
                            failures.push(format!("{tag} receipt={receipt:?} rows={rows:?}"));
                        }
                    } else {
                        assert!(
                            rows.iter().any(|r| r.id == RID && r.path == moved),
                            "{tag} {rows:?}"
                        );
                        offered_or_confirmed |= rows.iter().any(|r| r.id == RID && r.doc.contains("unconfirmed selected words"))
                            || node.r.list_holds(node.s).unwrap().iter().any(|h| h.id == RID && matches!(&h.mine, w::snapshot::TextOrBlob::Text(s) if s.contains("unconfirmed selected words")));
                    }
                }
                assert!(
                    refill || offered_or_confirmed,
                    "{tag}: selected words missing on the original ID"
                );
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn r10_rename_away_from_a_reused_source_stages_its_publication() {
    let mut deliveries = Vec::new();
    let mut endpoints = Vec::new();
    for room in [false, true] {
        let draft = doc("old note private words").replace("old", "holder title");
        let (mut p, mut h) = if room {
            let (_, mut p, mut h) = bound("r10-staging-reused-source");
            header_conflict(&mut p, &mut h, &draft);
            (p, h)
        } else {
            ordinary_reclaimed_draft("ordinary-staging-reused-source", &draft)
        };
        p.op(Op::Rename(w::intent::Rename {
            id: RID,
            from: PATH.into(),
            to: DEST.into(),
            if_revision: None,
            update_refs: false,
        }));
        p.drive();
        settle(&mut p, &mut h);
        let new = B16([72; 16]);
        let second = doc("new note document");
        p.r.testing_set_entropy(Box::new(r::crypto::TestEntropy::new(96)));
        let created = p.op(Op::Create(Create {
            id: new,
            path: Some(PATH.into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline(second.clone())),
        }));
        p.drive();
        settle(&mut p, &mut h);
        assert_eq!(h.r.store().record(&RID).unwrap().unwrap().path, DEST);
        assert_eq!(h.r.store().record(&new).unwrap().unwrap().path, PATH);
        h.r.fence_report(h.s, vec![]).unwrap();
        assert!(!has_header_marker(&h, RID));
        let rows = h.r.store().editor_writes().unwrap();
        let [row] = rows.as_slice() else {
            panic!("successor delivery {rows:?}")
        };
        let [owed] = row.steps.as_slice() else {
            panic!("publication targets {:?}", row.steps)
        };
        assert_eq!(owed.mutation, created.mutation);
        assert_eq!(owed.target.as_deref(), Some(second.as_str()));
        assert_eq!(row.disk.as_deref(), Some(draft.as_str()));
        deliveries.push(rows);
        let editor = session(&mut h.r);
        h.r.fence_report(editor, vec![claim(PATH, true, &draft)])
            .unwrap();
        if room {
            assert_eq!(deliveries[0], deliveries[1]);
            assert_eq!(h.r.room_join(editor, new).unwrap_err().0.code, "conflict");
        }
        h.r.close(editor);
        let receipt = p.op(Op::Rename(w::intent::Rename {
            id: new,
            from: PATH.into(),
            to: "notes/c.md".into(),
            if_revision: None,
            update_refs: false,
        }));
        p.drive();
        settle(&mut p, &mut h);
        assert_eq!(
            h.r.store().record(&new).unwrap().unwrap().path,
            "notes/c.md"
        );
        let outcome =
            h.r.store()
                .editor_outcomes()
                .unwrap()
                .into_iter()
                .find(|(id, _)| *id == receipt.mutation);
        let published = h.r.receipt(h.s, receipt.mutation).unwrap().published;
        let current_file = fs::read_to_string(h.dir.join("vault/notes/c.md")).ok();
        endpoints.push((outcome, published, current_file));
        if room {
            assert_eq!(endpoints[0], endpoints[1]);
            assert_eq!(endpoints[1].2.as_ref(), Some(&second));
        }
        assert_eq!(
            h.r.store().hold(&RID).unwrap().unwrap().mine,
            w::snapshot::TextOrBlob::Text(draft)
        );
    }
}

fn reused_room_source(tag: &str) -> (Node, Node, B16, String) {
    let (_, mut p, mut h) = bound(tag);
    let draft = doc("old note private words").replace("old", "holder title");
    header_conflict(&mut p, &mut h, &draft);
    p.op(Op::Rename(w::intent::Rename {
        id: RID,
        from: PATH.into(),
        to: DEST.into(),
        if_revision: None,
        update_refs: false,
    }));
    p.drive();
    settle(&mut p, &mut h);
    let new = B16([72; 16]);
    let second = doc("new note document");
    p.op(Op::Create(Create {
        id: new,
        path: Some(PATH.into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline(second.clone())),
    }));
    p.drive();
    settle(&mut p, &mut h);
    assert_eq!(h.r.store().record(&RID).unwrap().unwrap().path, DEST);
    assert_eq!(h.r.store().record(&new).unwrap().unwrap().path, PATH);
    assert!(h.r.testing_file_claim(h.s, PATH));
    h.r.fence_report(h.s, vec![]).unwrap();
    (p, h, new, second)
}

#[test]
fn r10_claim_on_reused_source_follows_the_new_records_id() {
    let (mut p, mut h, new, second) = reused_room_source("r10-reused-source");
    let other = session(&mut h.r);
    let before = h.r.store().hold(&RID).unwrap().unwrap();
    h.r.room_join(other, new).unwrap();
    let fresh = "fresh typing for the new note";
    h.r.fence_report(other, vec![claim(PATH, true, fresh)])
        .unwrap();
    save_file(&mut p, &mut h, fresh);
    assert_eq!(h.r.store().hold(&RID).unwrap().unwrap(), before);
    assert_eq!(fs::read_to_string(h.file()).unwrap(), fresh);
    assert_eq!(h.r.store().record(&new).unwrap().unwrap().doc, second);
}

#[test]
fn an_ordinary_editor_can_save_a_reused_room_source_and_an_unrelated_file() {
    let (mut peer, mut holder, replacement, replacement_text) =
        reused_room_source("ordinary-claim-on-reused-source");
    let ordinary = B16([73; 16]);
    let path = "notes/ordinary.md";
    let original = doc("ordinary text");
    peer.op(Op::Create(Create {
        id: ordinary,
        path: Some(path.into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline(original.clone())),
    }));
    peer.drive();
    settle(&mut peer, &mut holder);

    let editor = session(&mut holder.r);
    let local = fs::read_to_string(holder.file()).unwrap();
    let before = holder.r.store().hold(&RID).unwrap().unwrap();
    holder
        .r
        .fence_report(
            editor,
            vec![claim(PATH, false, &local), claim(path, false, &original)],
        )
        .unwrap();
    assert_eq!(holder.r.store().hold(&RID).unwrap().unwrap(), before);
    // Both reported paths remain claimed by the ordinary editor.
    let observer = session(&mut holder.r);
    for (path, contents) in [(PATH, &local), (path, &original)] {
        let conflict = holder
            .r
            .fence_report(observer, vec![claim(path, false, contents)])
            .unwrap_err();
        assert_eq!(conflict.0.message, "another editor session holds this path");
    }

    let draft = format!("{local}continued draft\n");
    let other = doc("independent save");
    fs::write(holder.file(), &draft).unwrap();
    fs::write(holder.dir.join("vault").join(path), &other).unwrap();
    observe_pair(&mut peer, &mut holder);
    settle(&mut peer, &mut holder);
    let held = holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(held, before);
    assert_eq!(fs::read_to_string(holder.file()).unwrap(), draft);
    for node in [&holder, &peer] {
        assert_eq!(
            node.r.store().record(&replacement).unwrap().unwrap().doc,
            replacement_text
        );
        if node.n == holder.n {
            assert_eq!(
                node.r.store().hold(&replacement).unwrap().unwrap().mine,
                w::snapshot::TextOrBlob::Text(draft.clone())
            );
        }
        assert_eq!(
            node.r.store().record(&ordinary).unwrap().unwrap().doc,
            other
        );
        assert_eq!(
            fs::read_to_string(node.dir.join("vault").join(path)).unwrap(),
            other
        );
    }
}

#[test]
fn r10_answer_after_peer_rename() {
    use r::api::HoldResolution::{KeepMine, Use};
    let mut failures = Vec::new();
    for file in ["removed", "free-move", "still-present", "returned"] {
        for answer in ["use", "mine", "use-accounted"] {
            let (_, mut p, mut h) = bound(&format!("r10-path-{file}-{answer}"));
            let draft = doc("draft words").replace("old", "holder title");
            header_conflict(&mut p, &mut h, &draft);
            let backup = h.dir.join("vault/notes/c.md");
            match file {
                "removed" => fs::remove_file(h.file()).unwrap(),
                "free-move" | "returned" => fs::rename(h.file(), &backup).unwrap(),
                _ => {}
            }
            p.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: DEST.into(),
                if_revision: None,
                update_refs: false,
            }));
            p.drive();
            settle(&mut p, &mut h);
            if file == "returned" {
                fs::rename(&backup, h.file()).unwrap();
            }
            assert_eq!(h.r.store().record(&RID).unwrap().unwrap().path, DEST);
            assert_eq!(h.r.store().hold(&RID).unwrap().unwrap().path, PATH);
            let marked = has_header_marker(&h, RID);
            if file != "still-present" {
                assert!(marked);
            }
            let (choice, expected) = match answer {
                "mine" => (KeepMine, draft.clone()),
                "use" => {
                    let text = doc("fresh body").replace("old", "edited header");
                    (Use(text.clone()), text)
                }
                _ => {
                    let text = doc("base").replace("old", "edited header");
                    (Use(text.clone()), text)
                }
            };
            let receipt = h.r.resolve_hold(h.s, RID, choice).unwrap();
            let pending = h.r.store().pending(None, 100).unwrap();
            let sent = pending
                .iter()
                .find(|p| p.mutation.id == receipt.mutation)
                .and_then(|p| {
                    p.mutation.ops.iter().find_map(|op| match op {
                        w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) => d.new.clone(),
                        _ => None,
                    })
                })
                .unwrap();
            settle(&mut p, &mut h);
            let peer = p.r.store().record(&RID).unwrap().unwrap();
            eprintln!(
                "r10 {file} {answer} marker={marked} queued={} peer={} text={:?}",
                sent.path, peer.path, peer.doc
            );
            // A header-only answer keeps the confirmed name. With the same file
            // returned, a novel Use body is a whole-document answer at the displayed name.
            let destination = match (file, answer) {
                ("still-present", _) | ("returned", "use") => PATH,
                _ => DEST,
            };
            let expected = if file == "returned" && answer == "mine" {
                doc("base").replace("old", "holder title")
            } else {
                expected
            };
            if sent.path != destination || peer.path != destination || peer.doc != expected {
                failures.push(format!(
                    "{file} {answer} marker={marked} queued={} peer={:?}",
                    sent.path,
                    (peer.path, peer.doc)
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

fn queued_choice_path(holder: &Node, mutation: B16) -> String {
    holder
        .r
        .store()
        .pending_get(&mutation)
        .unwrap()
        .unwrap()
        .mutation
        .ops
        .iter()
        .find_map(|op| match op {
            w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) if d.id == RID => {
                Some(d.new.as_ref().unwrap().path.clone())
            }
            _ => None,
        })
        .expect("a document answer on the original note")
}

#[test]
fn r11_compacted_third_occupant_keeps_first_draft_off_second_id() {
    let (svc, mut p, mut h) = bound("r11-third-occupant");
    let draft = doc("private words only for X").replace("old", "holder title");
    header_conflict(&mut p, &mut h, &draft);
    let rename = |id, from: &str, to: &str| {
        Op::Rename(w::intent::Rename {
            id,
            from: from.into(),
            to: to.into(),
            if_revision: None,
            update_refs: false,
        })
    };
    let create = |id, path: &str, body: &str| {
        Op::Create(Create {
            id,
            path: Some(path.into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline(doc(body))),
        })
    };
    let y = B16([72; 16]);
    let z = B16([73; 16]);
    p.op(rename(RID, PATH, DEST));
    p.drive();
    settle(&mut p, &mut h);
    p.op(create(y, PATH, "note Y"));
    p.drive();
    settle(&mut p, &mut h);
    assert_eq!(h.r.store().record(&y).unwrap().unwrap().path, PATH);
    assert!(h.r.store().hold(&y).unwrap().is_none());
    assert_eq!(
        h.r.store().hold(&RID).unwrap().unwrap().mine,
        w::snapshot::TextOrBlob::Text(draft.clone())
    );
    p.op(rename(y, PATH, "notes/y.md"));
    p.drive();
    p.op(create(z, PATH, "note Z"));
    p.drive();
    p.op(Op::Delete(w::intent::Delete {
        id: RID,
        base_revision: None,
        if_revision: None,
    }));
    p.drive();
    p.r.build_snapshot_now().unwrap();
    p.drive();
    svc.compact(&COL, p.r.head().seq);
    let _ = h.log.poll_pushes();
    h.r.on_log_push(LogPush::Reconnected);
    settle(&mut p, &mut h);
    assert_eq!(h.r.stats.snapshots_installed, 1);
    let holds = h.r.store().holds().unwrap();
    eprintln!("snapshot holds {holds:?}");
    if let Some(wrong) = holds
        .iter()
        .find(|hold| hold.id == y && hold.mine == w::snapshot::TextOrBlob::Text(draft.clone()))
    {
        assert_eq!(wrong.path, PATH);
        let result =
            h.r.resolve_hold(h.s, y, r::api::HoldResolution::KeepMine)
                .unwrap();
        settle(&mut p, &mut h);
        eprintln!(
            "wrong answer {:?} confirmed Y {:?}",
            h.r.receipt(h.s, result.mutation),
            p.r.store().record(&y).unwrap()
        );
        panic!("first note's private draft offered on second note's ID");
    }
}

#[test]
fn r11_reused_path_without_existing_header_choice() {
    for shape in ["clean", "unobserved-text", "binary", "absent"] {
        let (_, mut p, mut h) = bound(&format!("r11-no-choice-{shape}"));
        match shape {
            "unobserved-text" => fs::write(h.file(), doc("private typed words")).unwrap(),
            "binary" => fs::write(h.file(), [0xff, 0, 0xaa]).unwrap(),
            "absent" => fs::remove_file(h.file()).unwrap(),
            _ => {}
        }
        let y = B16([78; 16]);
        p.op(Op::Rename(w::intent::Rename {
            id: RID,
            from: PATH.into(),
            to: DEST.into(),
            if_revision: None,
            update_refs: false,
        }));
        p.drive();
        settle(&mut p, &mut h);
        super::sequences::check_room_owners(&h, 1, "peer moves X");
        if shape == "binary" {
            assert!(!h.r.testing_room_deadline(PATH));
            h.advance(ROOM_FILE_RECLAIM_MS + 1);
            settle(&mut p, &mut h);
            assert!(
                !h.r.store()
                    .editor_writes()
                    .unwrap()
                    .iter()
                    .any(|r| r.path == PATH && r.room_file.is_some())
            );
            assert_eq!(fs::read(h.file()).unwrap(), [0xff, 0, 0xaa]);
        }
        p.op(Op::Create(Create {
            id: y,
            path: Some(PATH.into()),
            type_name: None,
            body: None,
            frontmatter: None,
            document: Some(Text::Inline(doc("Y"))),
        }));
        p.drive();
        settle(&mut p, &mut h);
        super::sequences::check_room_owners(&h, 2, "peer creates Y");
        p.op(Op::Delete(w::intent::Delete {
            id: RID,
            base_revision: None,
            if_revision: None,
        }));
        p.drive();
        settle(&mut p, &mut h);
        super::sequences::check_room_owners(&h, 3, "peer deletes X");
        h.r.fence_report(h.s, vec![]).unwrap();
        for _ in 0..3 {
            observe_pair(&mut p, &mut h);
            h.advance(20_000);
            settle(&mut p, &mut h);
        }
        let s = session(&mut h.r);
        h.r.fence_report(s, vec![claim(PATH, true, "Y")]).unwrap();
        let join = h.r.room_join(s, y);
        let choice = h.r.store().hold(&RID).unwrap();
        eprintln!(
            "QUIET {shape} join={join:?} original hold={choice:?} rows={:?}",
            h.r.store().editor_writes().unwrap()
        );
        assert!(
            join.is_ok() || choice.is_some(),
            "refused replacement without an answerable original"
        );
        if shape == "binary" {
            assert!(join.is_ok());
        }
        if join.is_err() {
            h.r.resolve_hold(s, RID, r::api::HoldResolution::TakeTheirs)
                .unwrap();
            settle(&mut p, &mut h);
            h.r.room_join(s, y).unwrap();
        }
    }
}

#[test]
fn optimistic_reuse_before_the_local_rename_confirms() {
    for ending in ["confirmed", "refused", "answered"] {
        let reject = ending == "refused";
        let (_, mut p, mut h) = bound("optimistic-room-reuse");
        let draft = doc("private X").replace("old", "holder");
        header_conflict(&mut p, &mut h, &draft);
        let mv = |id, from: &str, to: &str| {
            Op::Rename(w::intent::Rename {
                id,
                from: from.into(),
                to: to.into(),
                if_revision: None,
                update_refs: false,
            })
        };
        p.op(mv(RID, PATH, DEST));
        p.drive();
        settle(&mut p, &mut h);
        let y = B16([82; 16]);
        let c = "notes/y.md";
        p.op(Op::Create(Create {
            id: y,
            path: Some(c.into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline(doc("Y"))),
        }));
        p.drive();
        settle(&mut p, &mut h);
        h.r.fence_report(h.s, vec![]).unwrap();
        let s = session(&mut h.r);
        h.r.fence_report(s, vec![claim(PATH, true, &draft)])
            .unwrap();
        h.log.faults.offline = true;
        let m = h.op(mv(y, c, PATH));
        assert_eq!(m.state, w::client::ReceiptState::Pending);
        assert_eq!(h.r.store().record_at(PATH).unwrap(), None);
        let original = h.r.store().hold(&RID).unwrap().unwrap();
        let refusal = h.r.room_join(s, y).unwrap_err();
        assert_eq!(
            refusal.0.message,
            "the file still holds an unresolved draft of another note"
        );
        assert_eq!(h.r.store().hold(&RID).unwrap().unwrap(), original);
        if ending == "answered" {
            h.r.resolve_hold(s, RID, r::api::HoldResolution::TakeTheirs)
                .unwrap();
            assert!(h.r.store().hold(&RID).unwrap().is_none());
            h.r.room_join(s, y).unwrap();
            super::sequences::check_room_owners(
                &h,
                1,
                "join after answering X at the optimistic destination",
            );
            continue;
        }
        if reject {
            h.log.faults.item_bytes_limit = Some(1);
        }
        h.log.faults.offline = false;
        h.r.on_log_push(LogPush::Reconnected);
        settle(&mut p, &mut h);
        let receipt = h.r.receipt(h.s, m.mutation).unwrap().state;
        if reject {
            assert_eq!(receipt, w::client::ReceiptState::Rejected);
            assert_eq!(h.r.store().record(&y).unwrap().unwrap().path, c);
            assert_eq!(h.r.store().hold(&RID).unwrap().unwrap(), original);
        } else {
            assert_eq!(receipt, w::client::ReceiptState::Confirmed);
            assert_eq!(h.r.store().record_at(PATH).unwrap(), Some(y));
            assert_eq!(h.r.store().hold(&RID).unwrap().unwrap(), original);
            h.r.fence_report(s, vec![claim(PATH, true, "Y typing")])
                .unwrap();
            assert_eq!(h.r.room_join(s, y).unwrap_err().0.code, "conflict");
            h.r.resolve_hold(s, RID, r::api::HoldResolution::TakeTheirs)
                .unwrap();
            settle(&mut p, &mut h);
            h.r.fence_report(s, vec![claim(PATH, true, "Y typing")])
                .unwrap();
            h.r.room_join(s, y).unwrap();
            assert!(h.r.store().editor_writes().unwrap().iter().any(
                |row| row.path == PATH && row.room_file.as_ref().is_some_and(|r| r.record == y)
            ));
        }
    }
}

#[test]
fn joining_an_optimistic_reuse_with_no_previous_room_row() {
    for reject in [false, true] {
        let (_, mut p, mut h) = open_pair("unconfirmed-name-reuse", OLD);
        let y = B16([83; 16]);
        let src = "notes/y.md";
        p.op(Op::Create(Create {
            id: y,
            path: Some(src.into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline(doc("Y"))),
        }));
        settle(&mut p, &mut h);
        h.log.faults.offline = true;
        for (id, from, to) in [(RID, PATH, DEST), (y, src, PATH)] {
            let m = h.op(Op::Rename(w::intent::Rename {
                id,
                from: from.into(),
                to: to.into(),
                if_revision: None,
                update_refs: false,
            }));
            assert_eq!(m.state, w::client::ReceiptState::Pending);
        }
        assert_eq!(h.r.store().record_at(PATH).unwrap(), Some(RID));
        h.r.fence_report(h.s, vec![claim(PATH, true, OLD)]).unwrap();
        let refusal = h.r.room_join(h.s, y).unwrap_err();
        assert_eq!(refusal.0.code, "conflict");
        super::sequences::check_room_owners(&h, 4, "join after both local renames");
        if reject {
            h.log.faults.item_bytes_limit = Some(1);
        }
        h.log.faults.offline = false;
        h.r.on_log_push(LogPush::Reconnected);
        settle(&mut p, &mut h);
        let path = if reject { src } else { PATH };
        assert_eq!(h.r.store().record_at(path).unwrap(), Some(y));
        h.r.fence_report(h.s, vec![claim(path, true, "Y")]).unwrap();
        h.r.room_join(h.s, y).unwrap();
        super::sequences::check_room_owners(&h, 5, "join after settlement");
    }
}

#[test]
fn a_verified_room_file_move_follows_its_own_receipt() {
    let y = B16([84; 16]);
    let src = "notes/y.md";
    for ending in [
        "confirmed",
        "peer-rename",
        "peer-delete",
        "refused",
        "peer-rename-refused",
    ] {
        let (_, mut p, mut h) = open_pair(&format!("optimistic-files-{ending}"), "X words");
        p.op(Op::Create(Create {
            id: y,
            path: Some(src.into()),
            type_name: None,
            frontmatter: None,
            body: None,
            document: Some(Text::Inline("Y words".into())),
        }));
        settle(&mut p, &mut h);
        h.r.fence_report(h.s, vec![claim(src, false, "Y words")])
            .unwrap();
        h.r.room_join(h.s, y).unwrap();
        let observer = session(&mut h.r);
        h.r.room_join(observer, y).unwrap();
        h.log.faults.offline = true;
        let moved_file = super::sequences::physical_file(&h, src).unwrap();
        let check = |h: &Node, step, event| {
            super::sequences::check_room_owners_after_move(h, step, event, |from, p, id| {
                from == src
                    && p == PATH
                    && id == y
                    && super::sequences::physical_file(h, p) == Some(moved_file)
            })
        };
        check(&h, 0, "bound");
        if ending.starts_with("peer-rename") {
            p.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: "notes/other.md".into(),
                if_revision: None,
                update_refs: false,
            }));
            p.drive();
        } else if ending == "peer-delete" {
            p.op(Op::Delete(w::intent::Delete {
                id: RID,
                base_revision: None,
                if_revision: None,
            }));
            p.drive();
        }
        fs::rename(h.file(), h.dir.join("vault").join(DEST)).unwrap();
        h.observe();
        h.advance(3001);
        h.observe();
        check(&h, 1, "X moved");
        fs::rename(h.dir.join("vault").join(src), h.file()).unwrap();
        h.observe();
        h.advance(3001);
        h.observe();
        check(&h, 2, "Y moved");
        h.r.fence_report(h.s, vec![claim(PATH, false, "Y words")])
            .unwrap();
        check(&h, 3, "reported new editor name");
        let pending = h.r.store().pending(None, 100).unwrap();
        if ending.ends_with("refused") {
            h.log.faults.item_bytes_limit = Some(1);
        }
        h.log.faults.offline = false;
        h.r.on_log_push(LogPush::Reconnected);
        settle(&mut p, &mut h);
        let refused = ending.ends_with("refused");
        let competing = ending.starts_with("peer-rename");
        for (step, event) in ["receipts settled", "first rescan", "second rescan"]
            .into_iter()
            .enumerate()
        {
            if step > 0 {
                h.advance(16_000);
                h.observe();
                settle(&mut p, &mut h);
            }
            check(&h, 4 + step, event);
            assert_eq!(
                h.r.store().editor_writes().unwrap().iter().any(
                    |r| r.path == PATH && r.room_file.as_ref().is_some_and(|rf| rf.record == y)
                ),
                !refused
            );
        }
        assert_eq!(pending.len(), 2);
        for m in &pending {
            assert_eq!(
                h.r.receipt(h.s, m.mutation.id).unwrap().state,
                if refused {
                    w::client::ReceiptState::Rejected
                } else {
                    w::client::ReceiptState::Confirmed
                }
            );
        }
        let x_path = if competing {
            "notes/other.md"
        } else if refused {
            PATH
        } else {
            DEST
        };
        let y_path = if refused { src } else { PATH };
        for n in [&h, &p] {
            let x = n.r.store().record(&RID).unwrap().unwrap();
            let y_record = n.r.store().record(&y).unwrap().unwrap();
            assert_eq!((x.path.as_str(), x.doc.as_str()), (x_path, "X words"));
            assert_eq!(
                (y_record.path.as_str(), y_record.doc.as_str()),
                (y_path, "Y words")
            );
        }
        assert_eq!(fs::read_to_string(h.file()).unwrap(), "Y words");
        assert_eq!(
            fs::read_to_string(h.dir.join("vault").join(DEST)).unwrap(),
            "X words"
        );
        assert_eq!(
            fs::read_to_string(p.dir.join("vault").join(x_path)).unwrap(),
            "X words"
        );
        assert_eq!(
            fs::read_to_string(p.dir.join("vault").join(y_path)).unwrap(),
            "Y words"
        );
        let holds = h.r.store().holds().unwrap();
        assert_eq!(holds.len(), usize::from(competing));
        if let Some(held) = holds.first() {
            assert_eq!((held.id, held.path.as_str()), (RID, DEST));
            assert_eq!(held.mine, w::snapshot::TextOrBlob::Text("X words".into()));
        }
        let ends =
            h.r.take_pushes()
                .into_iter()
                .filter_map(|(s, push)| match push {
                    Push::RoomEnd { record, reason } if record == y => Some((s, reason)),
                    _ => None,
                })
                .collect::<Vec<_>>();
        assert_eq!(
            ends,
            if refused {
                vec![(h.s, "file_released")]
            } else {
                vec![]
            }
        );
        assert_eq!(h.r.room_send(h.s, y, vec![1]).is_err(), refused);
        h.r.room_send(observer, y, vec![2]).unwrap();
        if refused {
            h.r.fence_report(h.s, vec![claim(src, true, "Y words")])
                .unwrap();
            h.r.room_join(h.s, y).unwrap();
            h.r.room_send(h.s, y, vec![3]).unwrap();
            check(&h, 7, "holder rejoins at confirmed name");
        }
    }
}

#[test]
fn the_first_save_at_an_absent_room_file_agrees_with_the_record() {
    absent_room_file("same");
}
#[test]
fn an_editor_creates_an_absent_room_file_with_a_new_body() {
    absent_room_file("different");
}
#[test]
fn leaving_an_absent_room_file_queues_nothing() {
    absent_room_file("leave");
}
#[test]
fn publication_waits_for_the_holder_to_release_an_absent_room_file() {
    absent_room_file("publish");
}

fn absent_room_file(action: &str) {
    for joined_first in [false, true] {
        let (_, mut p, mut h) = open_pair(&format!("absent-join-{joined_first}-{action}"), OLD);
        h.r.fence_report(h.s, vec![]).unwrap();
        h.r.store_mut()
            .commit(r::store::Tx {
                publish: vec![r::store::Publish::Delete {
                    id: Some(RID),
                    path: PATH.into(),
                    expect: r::store::Expect::Revision(revision(OLD.as_bytes())),
                }],
                ..Default::default()
            })
            .unwrap();
        assert!(!h.file().exists());
        assert!(h.r.store().disk_revision(PATH).is_none());
        if joined_first {
            h.r.room_join(h.s, RID).unwrap();
        }
        h.r.fence_report(h.s, vec![claim(PATH, false, OLD)])
            .unwrap();
        if !joined_first {
            h.r.room_join(h.s, RID).unwrap();
        }
        let row =
            |h: &Node| {
                h.r.store().editor_writes().unwrap().into_iter().find(|r| {
                    r.path == PATH && r.room_file.as_ref().is_some_and(|r| r.record == RID)
                })
            };
        super::sequences::check_room_owners(&h, 1, "absent room file");
        assert_eq!(row(&h).unwrap().disk, None);
        let before = h.r.head().seq;
        if action == "same" || action == "different" {
            let expected = if action == "same" {
                OLD.to_owned()
            } else {
                doc("different words")
            };
            fs::write(h.file(), &expected).unwrap();
            h.observe();
            h.r.fence_report(h.s, vec![claim(PATH, false, &expected)])
                .unwrap();
            super::sequences::check_room_owners(&h, 2, "first verified save");
            assert_eq!(h.r.head().seq, before, "{action} save captured before exit");
            assert!(
                h.r.store().holds().unwrap().is_empty(),
                "{action} first save held"
            );
            h.r.room_leave(h.s, RID).unwrap();
            h.r.fence_report(h.s, vec![]).unwrap();
            h.advance(16_000);
            h.observe();
            settle(&mut p, &mut h);
            assert_eq!(h.r.store().record(&RID).unwrap().unwrap().doc, expected);
            assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, expected);
            assert_eq!(
                h.r.head().seq,
                before + u64::from(action == "different"),
                "one capture"
            );
            assert!(row(&h).is_none());
        } else {
            let confirmed = if action == "publish" {
                p.change(Some(OLD), HEADER);
                settle(&mut p, &mut h);
                h.observe();
                assert!(!h.file().exists());
                assert_eq!(row(&h).unwrap().disk, None);
                super::sequences::check_room_owners(&h, 2, "owning editor has not saved");
                HEADER
            } else {
                OLD
            };
            let confirmed_seq = h.r.head().seq;
            h.r.room_leave(h.s, RID).unwrap();
            h.advance(16_000);
            h.observe();
            settle(&mut p, &mut h);
            assert!(row(&h).is_none());
            assert_eq!(h.r.head().seq, confirmed_seq);
            assert!(h.r.store().pending(None, 100).unwrap().is_empty());
            assert_eq!(fs::read_to_string(h.file()).unwrap(), confirmed);
        }
        super::sequences::check_room_owners(&h, 3, action);
    }
}

#[test]
fn a_confirmed_replacement_ends_only_the_room_member_still_claiming_the_source() {
    for exit in ["retired", "released", "left"] {
        let (_, mut p, mut h) = bound(&format!("room-source-released-{exit}"));
        let draft = doc("private X").replace("old", "holder");
        header_conflict(&mut p, &mut h, &draft);
        let observer = session(&mut h.r);
        h.r.room_join(observer, RID).unwrap();
        if exit == "released" {
            h.r.fence_report(h.s, vec![]).unwrap();
        }
        if exit == "left" {
            h.r.room_leave(h.s, RID).unwrap();
        }
        h.r.take_pushes();
        p.op(Op::Rename(w::intent::Rename {
            id: RID,
            from: PATH.into(),
            to: DEST.into(),
            if_revision: None,
            update_refs: false,
        }));
        settle(&mut p, &mut h);
        let ends =
            h.r.take_pushes()
                .into_iter()
                .filter_map(|(s, event)| match event {
                    Push::RoomEnd { record, reason } if record == RID => Some((s, reason)),
                    _ => None,
                })
                .collect::<Vec<_>>();
        assert_eq!(
            ends,
            if exit == "retired" {
                vec![(h.s, "file_released")]
            } else {
                vec![]
            }
        );
        assert_eq!(h.r.room_send(h.s, RID, vec![1]).is_ok(), exit == "released");
        h.r.room_send(observer, RID, vec![2]).unwrap();
        let old = h.r.store().hold(&RID).unwrap().unwrap();
        let y = B16([73; 16]);
        p.op(Op::Create(Create {
            id: y,
            path: Some(PATH.into()),
            type_name: None,
            body: None,
            frontmatter: None,
            document: Some(Text::Inline(doc("Y"))),
        }));
        settle(&mut p, &mut h);
        assert!(
            !h.r.take_pushes()
                .into_iter()
                .any(|(_, event)| matches!(event, Push::RoomEnd { record, .. } if record == RID))
        );
        assert_eq!(h.r.store().hold(&RID).unwrap().unwrap(), old);
        h.r.fence_report(h.s, vec![claim(PATH, true, "Y")]).unwrap();
        assert_eq!(h.r.room_join(h.s, y).unwrap_err().0.code, "conflict");
        h.r.resolve_hold(h.s, RID, r::api::HoldResolution::TakeTheirs)
            .unwrap();
        settle(&mut p, &mut h);
        h.r.fence_report(h.s, vec![claim(PATH, true, "Y")]).unwrap();
        h.r.room_join(h.s, y).unwrap();
        super::sequences::check_room_owners(&h, 1, "join successor");
    }
}

#[test]
fn r12_member_oracle_after_clean_rename() {
    let (_, mut p, mut h) = bound("r12-member-oracle");
    p.op(Op::Rename(w::intent::Rename {
        id: RID,
        from: PATH.into(),
        to: DEST.into(),
        if_revision: None,
        update_refs: false,
    }));
    settle(&mut p, &mut h);
    super::sequences::check_room_owners(&h, 1, "clean remote rename");
    h.r.fence_report(h.s, vec![claim(DEST, false, OLD)])
        .unwrap();
    super::sequences::check_room_owners(&h, 2, "holder now reports new path");
    let seq = h.r.head().seq;
    fs::write(h.dir.join("vault").join(DEST), AHEAD).unwrap();
    h.observe();
    settle(&mut p, &mut h);
    eprintln!(
        "ORACLE passed twice; seq {seq}->{}; peer={:?}; member={:?}",
        h.r.head().seq,
        record_text(&p),
        h.r.room_send(h.s, RID, vec![1])
    );
    assert_eq!(
        h.r.head().seq,
        seq,
        "a save was captured after an ordinary rename"
    );
}
