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
