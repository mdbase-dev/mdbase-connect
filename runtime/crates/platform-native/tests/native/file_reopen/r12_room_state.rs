#[derive(Debug, PartialEq)]
struct SourceState {
    holds: Vec<w::client::Hold>,
    row: Option<r::store::EditorWrite>,
    indexed: Option<(Option<B16>, B32, u64, bool, bool)>,
    physical: Option<(String, bool)>,
    outstanding: Vec<(Option<B32>, Option<B32>, bool)>,
    owner: Option<B16>,
    claimant: bool,
    reserved: bool,
    records: Vec<(B16, String, String)>,
}

fn source_state(h: &Node, original: mdbn_store_file::platform::FileId) -> SourceState {
    let store = h.r.store();
    let file = run_ready(&Timers::default(), store.platform().stat(&rp(PATH)))
        .unwrap()
        .ok();
    SourceState {
        holds: store.holds().unwrap(),
        row: store
            .editor_writes()
            .unwrap()
            .into_iter()
            .find(|row| row.path == PATH),
        indexed: store
            .disk_state(PATH)
            .map(|r| (r.id, r.rev, r.size, r.ours, r.file_id == Some(original))),
        physical: file.map(|f| {
            (
                fs::read_to_string(h.file()).unwrap(),
                f.id == Some(original),
            )
        }),
        outstanding: store.testing_outstanding_at(PATH),
        owner: store.record_at(PATH).unwrap(),
        claimant: h.r.testing_file_claim(h.s, PATH),
        reserved: h.r.testing_room_reservation(PATH),
        records: h
            .r
            .confirmed_records()
            .unwrap()
            .into_iter()
            .map(|r| (r.id, r.path, r.doc))
            .collect(),
    }
}

fn states_after_handoff(
    room: bool,
    claimed: bool,
    mode: &str,
    action: &str,
    trial: &str,
) -> Vec<SourceState> {
    const BASE: &str = "---\nstatus: old\n---\nbase";
    const FIRST: &str = "---\nstatus: old\n---\nfirst unseen text";
    const MINE: &str = "---\nstatus: old\n---\nsecond unseen text";
    const PEER: &str = "---\nstatus: old\n---\nnew peer body";
    let (svc, mut p, mut h) = open_pair(
        &format!("held-room-parity-{trial}-{claimed}-{room}-{mode}-{action}"),
        BASE,
    );
    let original = h.r.store().disk_state(PATH).unwrap().file_id.unwrap();
    if room {
        h.r.room_join(h.s, RID).unwrap();
    } else {
        h.r.fence_report(h.s, vec![]).unwrap();
    }
    h.log.faults.offline = true;
    if room {
        save_file(&mut p, &mut h, FIRST);
    } else {
        h.advance(3000);
    }
    save_file(&mut p, &mut h, MINE);
    p.change(Some(BASE), PEER);
    p.drive();
    h.log.faults.offline = false;
    h.r.on_log_push(LogPush::Reconnected);
    r12_sync(&mut p, &mut h);
    if !room && claimed {
        h.report(h.s, MINE).unwrap();
    }
    if room && !claimed {
        h.r.close(h.s);
        h.s = session(&mut h.r);
    }
    if room {
        assert!(
            h.r.store()
                .editor_writes()
                .unwrap()
                .iter()
                .any(|row| row.path == PATH && row.room_file.is_some())
        );
    }
    let mut states = vec![];
    if mode == "snapshot" {
        h.log.faults.offline = true;
    }
    p.op(r12_mv(RID, PATH, "notes/b.md"));
    p.drive();
    if mode != "snapshot" {
        h.drive();
        states.push(source_state(&h, original));
        if room && claimed {
            assert_eq!(r12_ends(&mut h, RID), ["file_released"]);
            assert!(h.r.room_send(h.s, RID, vec![5]).is_err());
        }
        if mode == "reopen" {
            let dir = h.dir.clone();
            let now = h.now.clone();
            drop(h);
            h = reopen(&svc, dir, 2, now);
            states.push(source_state(&h, original));
        }
        h.r.testing_set_entropy(Box::new(r::crypto::TestEntropy::new(84)));
        match action {
            "rewrite" => fs::write(h.file(), MINE).unwrap(),
            "edit-before" => fs::write(h.file(), format!("{MINE} late X")).unwrap(),
            _ => {}
        }
        h.observe();
        states.push(source_state(&h, original));
    }
    let y = B16([98; 16]);
    p.op(Op::Create(Create {
        id: y,
        path: Some(PATH.into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline("Y".into())),
    }));
    p.drive();
    if mode == "snapshot" {
        p.r.build_snapshot_now().unwrap();
        p.drive();
        svc.compact(&COL, p.r.head().seq);
        h.log.faults.offline = false;
        let _ = h.log.poll_pushes();
        h.r.on_log_push(LogPush::Reconnected);
    }
    r12_sync(&mut p, &mut h);
    assert_eq!(h.r.stats.snapshots_installed, u64::from(mode == "snapshot"));
    states.push(source_state(&h, original));
    if room && claimed && mode == "snapshot" {
        assert!(r12_ends(&mut h, RID).contains(&"file_released"));
        assert!(h.r.room_send(h.s, RID, vec![5]).is_err());
    }
    if action == "edit-after" {
        fs::write(h.file(), format!("{MINE} late save")).unwrap();
    } else if mode == "snapshot" && action == "rewrite" {
        fs::write(h.file(), MINE).unwrap();
    }
    h.advance(16_000);
    h.observe();
    r12_sync(&mut p, &mut h);
    let last = source_state(&h, original);
    if !room && claimed && action == "edit-after" {
        // A genuine later save at Y's confirmed name puts the changed bytes on Y.
        // https://github.com/mdbase-dev/mdbase-connect/issues/2597
        assert!(last.holds.iter().any(|q| q.id == y
            && matches!(&q.mine,w::snapshot::TextOrBlob::Text(t) if t.contains("late save"))));
    }
    states.push(last);
    states
}

#[test]
fn ordinary_handoff_targets_cover_claim_and_delivery_orders() {
    for claimed in [false, true] {
        for mode in ["live", "snapshot", "reopen"] {
            let states = states_after_handoff(false, claimed, mode, "edit-after", "control");
            let at = &states[0];
            let held = at.holds.iter().find(|h| h.id == RID).unwrap();
            let w::snapshot::TextOrBlob::Text(mine) = &held.mine else {
                panic!("text choice")
            };
            assert_eq!(at.physical.as_ref(), Some(&(mine.clone(), true)));
            assert_eq!(
                at.indexed,
                Some((Some(RID), revision(mine.as_bytes()), 38, false, true))
            );
            assert!(at.outstanding.is_empty());
            assert_eq!(at.reserved, false);
            if claimed {
                let row = at.row.as_ref().unwrap();
                assert_eq!(row.disk.as_deref(), Some(mine.as_str()));
                assert!(
                    row.steps.is_empty() && row.acknowledged.is_none() && row.room_file.is_none()
                );
            } else {
                assert!(at.row.is_none());
            }
        }
    }
}
fn assert_handoff_matches_main(claimed: bool) {
    for mode in ["live", "snapshot", "reopen"] {
        for action in ["scan", "rewrite", "edit-before", "edit-after"] {
            // One snapshot installs both moves at once. There is no intervening
            // point where the holder has seen the handoff and can edit before Y.
            if mode == "snapshot" && action == "edit-before" {
                continue;
            }
            let ordinary = states_after_handoff(false, claimed, mode, action, "pair");
            let room = states_after_handoff(true, claimed, mode, action, "pair");
            assert_eq!(room.len(), ordinary.len());
            for (i, (actual, expected)) in room.iter().zip(&ordinary).enumerate() {
                assert_eq!(
                    actual, expected,
                    "claimed={claimed} {mode}/{action} stage {i}"
                );
            }
        }
    }
}

#[test]
fn verified_room_handoff_matches_the_reclaimed_ordinary_editor() {
    assert_handoff_matches_main(true);
}
#[test]
fn verified_room_handoff_matches_the_unclaimed_ordinary_file() {
    assert_handoff_matches_main(false);
}

#[test]
fn r12_source_draft_on_successor_after_handoff() {
    let mut duplicates = Vec::new();
    for conflict in [false, true] {
        for snapshot in [false, true] {
            let base = "---\nstatus: old\n---\nbase";
            let first = "---\nstatus: old\n---\nfirst unseen text";
            let last = if conflict {
                "---\nstatus: holder\n---\nsecond unseen text"
            } else {
                "---\nstatus: old\n---\nsecond unseen text"
            };
            let (svc, mut p, mut h) = open_pair("r12-forced-source", base);
            if R12_ROOM {
                h.r.room_join(h.s, RID).unwrap();
            }
            let observer = session(&mut h.r);
            if R12_ROOM {
                h.r.room_join(observer, RID).unwrap();
            }
            save_file(&mut p, &mut h, first);
            if conflict {
                let their = h.r.store().record(&RID).unwrap().unwrap().doc;
                p.change(Some(&their), "---\nstatus: peer\n---\nbase");
                r12_sync(&mut p, &mut h);
            }
            if conflict {
                let (cb, _) = h.callback();
                h.r.fence_result(h.s, cb, FenceResult::BufferChanged(last.into()))
                    .unwrap();
            }
            save_file(&mut p, &mut h, last);
            let before = h.r.store().holds().unwrap();
            let seq = h.r.head().seq;
            p.op(r12_mv(RID, PATH, "notes/b.md"));
            r12_sync(&mut p, &mut h);
            let moved = h.r.store().holds().unwrap();
            let e1 = r12_ends(&mut h, RID);
            let y = B16([98; 16]);
            p.op(Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("Y".into())),
            }));
            p.drive();
            if snapshot {
                p.r.build_snapshot_now().unwrap();
                p.drive();
                svc.compact(&COL, p.r.head().seq);
                let _ = h.log.poll_pushes();
                h.r.on_log_push(LogPush::Reconnected);
            }
            r12_sync(&mut p, &mut h);
            let e2 = r12_ends(&mut h, RID);
            assert_eq!(h.r.stats.snapshots_installed, u64::from(snapshot));
            let after = h.r.store().holds().unwrap();
            for _ in 0..3 {
                h.advance(16_000);
                h.observe();
                r12_sync(&mut p, &mut h);
            }
            let later = h.r.store().holds().unwrap();
            let e3 = r12_ends(&mut h, RID);
            let member = if R12_ROOM {
                Some(h.r.room_send(h.s, RID, vec![1]).is_ok())
            } else {
                None
            };
            if R12_ROOM {
                h.r.room_send(observer, RID, vec![2]).unwrap();
            }
            let owned = later
                .iter()
                .any(|q| q.id == y && q.mine == w::snapshot::TextOrBlob::Text(last.into()));
            eprintln!(
                "HANDOFF conflict={conflict} snapshot={snapshot} room={R12_ROOM} seq={seq}->{} wrong={owned} ends={e1:?}/{e2:?}/{e3:?} member={member:?} before={before:?} moved={moved:?} after={after:?} later={later:?} X={:?} Y={:?}",
                h.r.head().seq,
                h.r.store().record(&RID).unwrap().map(|r| (r.path, r.doc)),
                h.r.store().record(&y).unwrap().map(|r| (r.path, r.doc))
            );
            if owned {
                duplicates.push((conflict, snapshot));
            }
        }
    }
    assert!(
        duplicates.is_empty(),
        "The successor has an offer containing only the former occupant's verified draft: {duplicates:?}"
    );
}

#[test]
fn r12_answer_successor_after_handoff() {
    let mut duplicates = Vec::new();
    for conflict in [false] {
        for snapshot in [false, true] {
            let base = "---\nstatus: old\n---\nbase";
            let first = "---\nstatus: old\n---\nfirst unseen text";
            let last = if conflict {
                "---\nstatus: holder\n---\nsecond unseen text"
            } else {
                "---\nstatus: old\n---\nsecond unseen text"
            };
            let (svc, mut p, mut h) = open_pair("r12-forced-answer-source", base);
            if R12_ROOM {
                h.r.room_join(h.s, RID).unwrap();
            }
            let observer = session(&mut h.r);
            if R12_ROOM {
                h.r.room_join(observer, RID).unwrap();
            }
            save_file(&mut p, &mut h, first);
            if conflict {
                let their = h.r.store().record(&RID).unwrap().unwrap().doc;
                p.change(Some(&their), "---\nstatus: peer\n---\nbase");
                r12_sync(&mut p, &mut h);
            }
            if conflict {
                let (cb, _) = h.callback();
                h.r.fence_result(h.s, cb, FenceResult::BufferChanged(last.into()))
                    .unwrap();
            }
            save_file(&mut p, &mut h, last);
            let before = h.r.store().holds().unwrap();
            let seq = h.r.head().seq;
            p.op(r12_mv(RID, PATH, "notes/b.md"));
            r12_sync(&mut p, &mut h);
            let moved = h.r.store().holds().unwrap();
            eprintln!(
                "ROWS after rename = {:?}",
                h.r.store().editor_writes().unwrap()
            );
            let e1 = r12_ends(&mut h, RID);
            let y = B16([98; 16]);
            p.op(Op::Create(Create {
                id: y,
                path: Some(PATH.into()),
                type_name: None,
                frontmatter: None,
                body: None,
                document: Some(Text::Inline("Y".into())),
            }));
            p.drive();
            if snapshot {
                p.r.build_snapshot_now().unwrap();
                p.drive();
                svc.compact(&COL, p.r.head().seq);
                let _ = h.log.poll_pushes();
                h.r.on_log_push(LogPush::Reconnected);
            }
            r12_sync(&mut p, &mut h);
            eprintln!(
                "ROWS after replacement = {:?}",
                h.r.store().editor_writes().unwrap()
            );
            let e2 = r12_ends(&mut h, RID);
            assert_eq!(h.r.stats.snapshots_installed, u64::from(snapshot));
            let after = h.r.store().holds().unwrap();
            for _ in 0..3 {
                h.advance(16_000);
                h.observe();
                r12_sync(&mut p, &mut h);
            }
            let later = h.r.store().holds().unwrap();
            let e3 = r12_ends(&mut h, RID);
            let member = if R12_ROOM {
                Some(h.r.room_send(h.s, RID, vec![1]).is_ok())
            } else {
                None
            };
            if R12_ROOM {
                h.r.room_send(observer, RID, vec![2]).unwrap();
            }
            let owned = later
                .iter()
                .any(|q| q.id == y && q.mine == w::snapshot::TextOrBlob::Text(last.into()));
            eprintln!(
                "HANDOFF conflict={conflict} snapshot={snapshot} room={R12_ROOM} seq={seq}->{} wrong={owned} ends={e1:?}/{e2:?}/{e3:?} member={member:?} before={before:?} moved={moved:?} after={after:?} later={later:?} X={:?} Y={:?}",
                h.r.head().seq,
                h.r.store().record(&RID).unwrap().map(|r| (r.path, r.doc)),
                h.r.store().record(&y).unwrap().map(|r| (r.path, r.doc))
            );
            if owned {
                h.r.resolve_hold(h.s, y, r::api::HoldResolution::KeepMine)
                    .unwrap();
                r12_sync(&mut p, &mut h);
            }
            let other = p.r.store().record(&y).unwrap().unwrap().doc;
            eprintln!(
                "ANSWER snapshot={snapshot} room={R12_ROOM} offered={owned} peer_Y={other:?}"
            );
            if other == last {
                duplicates.push((conflict, snapshot));
            }
        }
    }
    assert!(
        duplicates.is_empty(),
        "The successor has an offer containing only the former occupant's verified draft: {duplicates:?}"
    );
}
