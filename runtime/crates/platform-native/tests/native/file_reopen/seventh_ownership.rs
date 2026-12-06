// Public actions and the two observable projections. These controls can run
// on main without the candidate's explorer or room-history storage.
use super::*;
use std::collections::BTreeMap;
const DOC: &str = "---\ntitle: initial\n---\nparagraph";
const B: &str = "notes/b.md";
const C: &str = "new/folder/c.md";
const EXTRA: &str = "notes/a1.md";

fn pumps(p: &mut Node, h: &mut Node) {
    for _ in 0..3 {
        h.drive();
        p.drive();
    }
}
fn create(p: &mut Node, id: u8, path: &str) {
    p.op(Op::Create(Create {
        id: B16([id; 16]),
        path: Some(path.into()),
        type_name: None,
        frontmatter: None,
        body: None,
        document: Some(Text::Inline(DOC.into())),
    }));
    p.drive();
}
fn setup(tag: &str, room: bool) -> (FakeLogService, Node, Node) {
    let svc = service();
    let mut p = start(&svc, &format!("{tag}-p"), 1);
    let mut h = start(&svc, &format!("{tag}-h"), 2);
    p.change(None, DOC);
    create(&mut p, 32, EXTRA);
    pumps(&mut p, &mut h);
    h.r.fence_report(
        h.s,
        vec![FenceEditor {
            path: PATH.into(),
            dirty: false,
            buffer: revision(DOC.as_bytes()),
        }],
    )
    .unwrap();
    if room {
        h.r.room_join(h.s, RID).unwrap();
    }
    pumps(&mut p, &mut h);
    (svc, p, h)
}
fn scan(h: &mut Node, ms: u64) {
    h.advance(ms);
    h.observe();
}
fn move_file(h: &mut Node, from: &str, to: &str) {
    let root = h.dir.join("vault");
    let dst = root.join(to);
    fs::create_dir_all(dst.parent().unwrap()).unwrap();
    fs::rename(root.join(from), dst).unwrap();
    h.observe();
}
fn quiet(p: &mut Node, h: &mut Node) {
    scan(h, 310_000);
    pumps(p, h);
    for _ in 0..2 {
        h.observe();
        h.advance(3001);
        p.drive();
    }
    h.observe();
    pumps(p, h);
}
fn projection(n: &Node) -> BTreeMap<String, (B16, String)> {
    n.r.confirmed_records()
        .unwrap()
        .into_iter()
        .map(|r| (r.path, (r.id, r.doc)))
        .collect()
}
fn tree(n: &Node) -> BTreeMap<String, String> {
    let root = n.dir.join("vault");
    let mut out = BTreeMap::new();
    let mut todo = vec![root.clone()];
    while let Some(dir) = todo.pop() {
        for ent in fs::read_dir(dir).unwrap() {
            let path = ent.unwrap().path();
            if path.is_dir() {
                todo.push(path);
            } else if path.extension().is_some_and(|x| x == "md") {
                out.insert(
                    path.strip_prefix(&root)
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .to_owned(),
                    fs::read_to_string(path).unwrap(),
                );
            }
        }
    }
    out
}
fn finish(p: &mut Node, h: &mut Node, room: bool) -> Vec<String> {
    h.log.faults.offline = false;
    h.r.on_log_push(LogPush::Reconnected);
    pumps(p, h);
    if room {
        let _ = h.r.room_leave(h.s, RID);
        pumps(p, h);
    }
    h.r.fence_report(h.s, vec![]).unwrap();
    pumps(p, h);
    quiet(p, h);
    for _ in 0..12 {
        let mut any = false;
        for n in [&mut *h, &mut *p] {
            if let Some(hold) = n.r.list_holds(n.s).unwrap().first() {
                eprintln!("choice dev{} {} {:?}", n.n, hold.path, hold);
                let receipt =
                    n.r.resolve_hold(n.s, hold.id, r::api::HoldResolution::TakeTheirs)
                        .unwrap();
                assert_ne!(receipt.state, w::client::ReceiptState::Rejected);
                any = true;
                break;
            }
        }
        if !any {
            break;
        }
        pumps(p, h);
        quiet(p, h);
    }
    let mut bad = vec![];
    for phase in ["answered", "subsequent edit"] {
        if phase == "subsequent edit" {
            for (path, (id, doc)) in projection(p) {
                let v = |s| DocVersion {
                    path: path.clone(),
                    doc: Text::Inline(s),
                };
                p.op(Op::Document(Document {
                    id,
                    base: Some(v(doc.clone())),
                    new: Some(v(format!("{doc} peer later"))),
                    if_revision: None,
                }));
                p.drive();
            }
            pumps(p, h);
            quiet(p, h);
        }
        let records = projection(p);
        let expected: BTreeMap<_, _> = records
            .iter()
            .map(|(path, (_, doc))| (path.clone(), doc.clone()))
            .collect();
        for n in [&mut *p, &mut *h] {
            let actual = tree(n);
            let holds = n.r.list_holds(n.s).unwrap();
            if !holds.is_empty() || projection(n) != records || actual != expected {
                bad.push(format!(
                    "{phase} device {} expected {records:?}, disk {actual:?}, choices {holds:?}",
                    n.n
                ));
            }
        }
    }
    bad
}
#[test]
#[ignore = "comparative review probe; also fails on unmodified main"]
fn seventh_return_move_after_offline_save() {
    let mut failures = vec![];
    for room in [false, true] {
        let (_, mut p, mut h) = setup("seventh-return", room);
        move_file(&mut h, PATH, B);
        pumps(&mut p, &mut h);
        h.log.faults.offline = true;
        pumps(&mut p, &mut h);
        scan(&mut h, 310_000);
        pumps(&mut p, &mut h);
        move_file(&mut h, B, PATH);
        pumps(&mut p, &mut h);
        fs::write(h.file(), DOC.replace("initial", "local title")).unwrap();
        h.observe();
        pumps(&mut p, &mut h);
        scan(&mut h, 15_000);
        pumps(&mut p, &mut h);
        create(&mut p, 33, B);
        pumps(&mut p, &mut h);
        let bad = finish(&mut p, &mut h, room);
        eprintln!("RETURN room={room} {bad:?}");
        failures.extend(bad);
    }
    assert!(failures.is_empty(), "{failures:?}");
}

#[test]
#[ignore = "comparative review probe; also fails on unmodified main"]
fn seventh_offline_draft_moves_to_a_new_peers_note() {
    let mut failures = vec![];
    for room in [false, true] {
        let (svc, mut p, mut h) = setup("seventh-new-occupant", room);
        let latest = DOC.replace("initial", "peer title");
        p.change(Some(DOC), &latest);
        pumps(&mut p, &mut h);
        scan(&mut h, 15_000);
        pumps(&mut p, &mut h);
        p.op(Op::Delete(w::intent::Delete {
            id: B16([32; 16]),
            base_revision: None,
            if_revision: None,
        }));
        pumps(&mut p, &mut h);
        h.log.faults.offline = true;
        pumps(&mut p, &mut h);
        p.r.build_snapshot_now().unwrap();
        p.drive();
        svc.compact(&COL, p.r.head().seq);
        let _ = h.log.poll_pushes();
        pumps(&mut p, &mut h);
        create(&mut p, 33, C);
        pumps(&mut p, &mut h);
        p.op(Op::Delete(w::intent::Delete {
            id: RID,
            base_revision: None,
            if_revision: None,
        }));
        pumps(&mut p, &mut h);
        let draft = fs::read_to_string(h.file())
            .unwrap()
            .replace("title: ", "title: local ");
        fs::write(h.file(), &draft).unwrap();
        h.observe();
        pumps(&mut p, &mut h);
        fs::write(h.file(), draft.replace("paragraph", "my own paragraph")).unwrap();
        h.observe();
        pumps(&mut p, &mut h);
        move_file(&mut h, PATH, C);
        pumps(&mut p, &mut h);
        let bad = finish(&mut p, &mut h, room);
        eprintln!("OCCUPANT room={room} {bad:?}");
        failures.extend(bad);
    }
    assert!(failures.is_empty(), "{failures:?}");
}

#[test]
#[ignore = "comparative review probe; also fails on unmodified main"]
fn seventh_one_dialog_and_a_later_autosave() {
    let mut failures = vec![];
    for observe_first in [false, true] {
        let svc = service();
        let mut p = start(&svc, "seventh-one-view-p", 1);
        let mut h = start(&svc, "seventh-one-view-h", 2);
        p.change(None, "base");
        pumps(&mut p, &mut h);
        h.log.faults.offline = true;
        fs::write(h.file(), "first draft").unwrap();
        h.observe();
        p.change(Some("base"), "remote");
        p.drive();
        h.log.faults.offline = false;
        h.r.on_log_push(LogPush::Reconnected);
        quiet(&mut p, &mut h);
        let shown = h.r.list_holds(h.s).unwrap();
        assert_eq!(shown.len(), 1);
        assert_eq!(
            shown[0].mine,
            w::snapshot::TextOrBlob::Text("first draft".into())
        );
        // While the sole dialog is still displaying first draft, the editor
        // saves a word that the person has never seen in that dialog.
        fs::write(h.file(), "first draft handwritten").unwrap();
        if observe_first {
            h.observe();
        }
        let result =
            h.r.resolve_hold(h.s, shown[0].id, r::api::HoldResolution::TakeTheirs);
        pumps(&mut p, &mut h);
        quiet(&mut p, &mut h);
        let mut witnesses = Vec::new();
        for n in [&mut p, &mut h] {
            witnesses.extend(tree(n).into_values());
            witnesses.extend(projection(n).into_values().map(|(_, txt)| txt));
            for hold in n.r.list_holds(n.s).unwrap() {
                for side in [Some(hold.mine), hold.theirs].into_iter().flatten() {
                    if let w::snapshot::TextOrBlob::Text(txt) = side {
                        witnesses.push(txt);
                    }
                }
            }
        }
        let survived = witnesses.iter().any(|text| text.contains("handwritten"));
        eprintln!("ONE_DIALOG observed={observe_first} result={result:?} reachable={witnesses:?}");
        if !survived {
            failures.push(observe_first);
        }
    }
    assert!(
        failures.is_empty(),
        "unoffered autosave disappeared, observer-first={failures:?}"
    );
}

#[test]
#[ignore = "comparative review probe; also fails on unmodified main"]
fn seventh_ordinary_scan_reports_an_unreadable_choice_table() {
    let svc = service();
    let mut h = start(&svc, "seventh-unavailable-table", 2);
    let idx = h.r.store().inner().index();
    let rename = |sql| {
        idx.borrow_mut()
            .run(&Batch {
                mode: BatchMode::Transaction,
                stmts: vec![Stmt::new(sql, vec![])],
            })
            .unwrap();
    };
    fs::write(h.file(), "new note").unwrap();
    h.r.store_mut().request_rescan();
    rename("ALTER TABLE st_hold RENAME TO temporarily_unavailable");
    let result = h.r.observe_changes();
    rename("ALTER TABLE temporarily_unavailable RENAME TO st_hold");
    eprintln!(
        "SCAN_RESULT {:?} reopen={}",
        result.as_ref().map(Vec::len),
        h.r.requires_reopen()
    );
    assert!(
        result.is_err(),
        "unreadable conflict choices must surface to the scanning caller"
    );
}

#[test]
#[ignore = "comparative review probe; also fails on unmodified main"]
fn seventh_both_move_the_same_file_and_one_moves_it_back() {
    let mut failures = vec![];
    for crash in [false, true] {
        let (svc, mut p, mut h) = setup("seventh-same-move", false);
        h.r.fence_report(h.s, vec![]).unwrap();
        move_file(&mut h, EXTRA, C);
        pumps(&mut p, &mut h);
        if crash {
            let (dir, now) = (h.dir.clone(), h.now.clone());
            now.0.set(now.0.get() + 1);
            drop(h);
            h = reopen(&svc, dir, 2, now);
            p.drive();
        }
        let peer_path = p.r.store().record(&B16([32; 16])).unwrap().unwrap().path;
        if peer_path == EXTRA {
            p.op(Op::Rename(w::intent::Rename {
                id: B16([32; 16]),
                from: EXTRA.into(),
                to: C.into(),
                if_revision: None,
                update_refs: false,
            }));
            pumps(&mut p, &mut h);
        } else {
            assert_eq!(peer_path, C);
        }
        move_file(&mut h, C, EXTRA);
        pumps(&mut p, &mut h);
        let bad = finish(&mut p, &mut h, false);
        eprintln!("SAME_MOVE crash={crash} {bad:?}");
        failures.extend(bad);
    }
    assert!(failures.is_empty(), "{failures:?}");
}

#[test]
#[ignore = "comparative review probe; also fails on unmodified main"]
fn seventh_fresh_rename_orders_on_both_revisions() {
    #[derive(Clone, Copy)]
    enum Action {
        Claim(&'static str),
        Join,
        Restart,
        Offline,
        PeerDelete(B16),
        Dismiss(B16),
        LocalEdit(&'static str, bool),
        PeerEdit(&'static str, bool),
        LocalMove(&'static str, &'static str),
        PeerMove(&'static str, &'static str),
    }
    use Action::*;
    let a = &[
        Claim(PATH),
        Join,
        LocalEdit(PATH, true),
        LocalMove(PATH, B),
        Restart,
        LocalMove(EXTRA, C),
        LocalEdit(B, false),
        Restart,
        PeerEdit(PATH, true),
        PeerEdit(PATH, true),
        PeerMove(EXTRA, C),
        LocalMove(C, EXTRA),
    ];
    let b = &[
        Claim(PATH),
        Join,
        PeerEdit(EXTRA, false),
        Restart,
        Claim(PATH),
        LocalMove(PATH, B),
        PeerMove(EXTRA, B),
        Claim(B),
        PeerEdit(B, true),
        Restart,
        PeerMove(PATH, C),
        LocalMove(B, PATH),
    ];
    let c = &[
        Claim(PATH),
        Join,
        PeerDelete(B16([32; 16])),
        PeerEdit(PATH, false),
        PeerEdit(PATH, true),
        LocalEdit(PATH, true),
        Offline,
        PeerDelete(RID),
        LocalMove(PATH, B),
        Dismiss(RID),
        LocalEdit(B, true),
        LocalMove(B, C),
    ];
    let mut failures = vec![];
    for (seed, actions) in [(102257, a), (102285, b), (100725, c)] {
        for bind in [true, false] {
            let svc = service();
            let mut p = start(&svc, "seventh-cross-p", 1);
            let mut h = start(&svc, "seventh-cross-h", 2);
            p.change(None, DOC);
            create(&mut p, 32, EXTRA);
            pumps(&mut p, &mut h);
            let mut claimed = false;
            let mut snapshots = vec![];
            let mut unavailable = None;
            for (i, action) in actions.iter().enumerate() {
                let edited = |doc: &str, header: bool| {
                    let tag = format!("token{i:02}z");
                    if header {
                        doc.replacen("title: ", &format!("title: {tag} "), 1)
                    } else {
                        doc.replacen("paragraph", &format!("{tag} paragraph"), 1)
                    }
                };
                match *action {
                    Claim(path) => {
                        let Some(doc) = tree(&h).remove(path) else {
                            unavailable = Some((i, path));
                            break;
                        };
                        h.r.fence_report(
                            h.s,
                            vec![FenceEditor {
                                path: path.into(),
                                dirty: false,
                                buffer: revision(doc.as_bytes()),
                            }],
                        )
                        .unwrap();
                        claimed = true;
                    }
                    Join if bind => {
                        h.r.room_join(h.s, RID).unwrap();
                    }
                    Join => {}
                    Restart => {
                        let (dir, now) = (h.dir.clone(), h.now.clone());
                        now.0.set(now.0.get() + 1);
                        drop(h);
                        h = reopen(&svc, dir, 2, now);
                        p.drive();
                        claimed = false;
                    }
                    Offline => h.log.faults.offline = true,
                    PeerDelete(id) => {
                        p.op(Op::Delete(w::intent::Delete {
                            id,
                            base_revision: None,
                            if_revision: None,
                        }));
                    }
                    Dismiss(id) => {
                        let conflicts = p.r.store().conflicts(Some(&id)).unwrap();
                        let Some(row) = conflicts.first() else {
                            unavailable = Some((i, "logged conflict"));
                            break;
                        };
                        p.op(Op::ConflictDismiss(w::intent::ConflictDismiss {
                            mutation: row.mutation,
                            record: id,
                        }));
                    }
                    LocalMove(from, to) => {
                        if !tree(&h).contains_key(from) {
                            unavailable = Some((i, from));
                            break;
                        }
                        move_file(&mut h, from, to);
                    }
                    PeerMove(from, to) => {
                        let Some((id, _)) = projection(&p).remove(from) else {
                            unavailable = Some((i, from));
                            break;
                        };
                        p.op(Op::Rename(w::intent::Rename {
                            id,
                            from: from.into(),
                            to: to.into(),
                            if_revision: None,
                            update_refs: false,
                        }));
                    }
                    LocalEdit(path, header) => {
                        let Some(doc) = tree(&h).remove(path) else {
                            unavailable = Some((i, path));
                            break;
                        };
                        fs::write(h.dir.join("vault").join(path), edited(&doc, header)).unwrap();
                        h.observe();
                    }
                    PeerEdit(path, header) => {
                        let Some((id, doc)) = projection(&p).remove(path) else {
                            unavailable = Some((i, path));
                            break;
                        };
                        let v = |s| DocVersion {
                            path: path.into(),
                            doc: Text::Inline(s),
                        };
                        p.op(Op::Document(Document {
                            id,
                            base: Some(v(doc.clone())),
                            new: Some(v(edited(&doc, header))),
                            if_revision: None,
                        }));
                        p.drive();
                    }
                }
                if !matches!(action, Restart) {
                    pumps(&mut p, &mut h);
                }
                if !claimed
                    && h.r.store().pending_count().unwrap() == 0
                    && h.r.store().editor_writes().unwrap().is_empty()
                {
                    for _ in 0..2 {
                        h.observe();
                        h.advance(3001);
                        p.drive();
                    }
                    h.observe();
                    pumps(&mut p, &mut h);
                    let on_disk = tree(&h);
                    let holds = h.r.list_holds(h.s).unwrap();
                    let recs = projection(&h);
                    for path in on_disk.keys() {
                        if !recs.contains_key(path) && !holds.iter().any(|hold| hold.path == *path)
                        {
                            snapshots.push((i, path.clone()));
                        }
                    }
                }
            }
            if let Some((i, path)) = unavailable {
                eprintln!(
                    "CROSS {seed} room={bind} unavailable at {i}, {path}, earlier orphans={snapshots:?}"
                );
                continue;
            }
            let bad = finish(&mut p, &mut h, seed == 100725 && bind);
            eprintln!("CROSS {seed} room={bind} intermediate={snapshots:?} end={bad:?}");
            if !snapshots.is_empty() || !bad.is_empty() {
                failures.push((seed, bind));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:?}");
}

#[test]
fn seventh_one_note_return_move_preserves_the_confirmed_identity() {
    let svc = service();
    let mut p = start(&svc, "seventh-single-move-p", 1);
    let mut h = start(&svc, "seventh-single-move-h", 2);
    p.change(None, "unique handwritten minutes");
    pumps(&mut p, &mut h);
    let show = |stage: &str, p: &Node, h: &mut Node| {
        eprintln!(
            "SINGLE_MOVE {stage} records={:?} peer_files={:?} holder_files={:?} offers={:?}",
            projection(p),
            tree(p),
            tree(h),
            h.r.list_holds(h.s).unwrap()
        );
    };
    move_file(&mut h, PATH, C);
    pumps(&mut p, &mut h);
    show("first move", &p, &mut h);
    let (dir, now) = (h.dir.clone(), h.now.clone());
    now.0.set(now.0.get() + 1);
    drop(h);
    h = reopen(&svc, dir, 2, now);
    p.drive();
    show("restart", &p, &mut h);
    assert_eq!(p.r.store().record(&RID).unwrap().unwrap().path, PATH);
    p.op(Op::Rename(w::intent::Rename {
        id: RID,
        from: PATH.into(),
        to: C.into(),
        if_revision: None,
        update_refs: false,
    }));
    pumps(&mut p, &mut h);
    show("peer move", &p, &mut h);
    move_file(&mut h, C, PATH);
    pumps(&mut p, &mut h);
    show("return move", &p, &mut h);
    quiet(&mut p, &mut h);
    show("quiet before any choice", &p, &mut h);
    let _ = finish(&mut p, &mut h, false);
    show("answered", &p, &mut h);
    assert!(
        p.r.store().record(&RID).unwrap().is_some(),
        "the original confirmed identity disappeared"
    );
    assert_eq!(projection(&p), projection(&h));
    assert_eq!(
        tree(&p).get(C).map(String::as_str),
        Some("unique handwritten minutes peer later")
    );
}

#[test]
#[ignore = "#2590: a rejected offline Keep mine after a peer rename can discard the selected file text."]
fn a_rejected_offline_keep_mine_preserves_the_selected_text() {
    let (_, mut peer, mut holder) = open_pair("offline-keep", "pear");
    holder.r.fence_report(holder.s, vec![]).unwrap();
    holder.log.faults.offline = true;
    save_file(&mut peer, &mut holder, "lemon");
    peer.change(Some("pear"), "apple");
    peer.drive();
    holder.log.faults.offline = false;
    holder.r.on_log_push(LogPush::Reconnected);
    observe_pair(&mut peer, &mut holder);
    peer.op(Op::Rename(w::intent::Rename {
        id: RID,
        from: PATH.into(),
        to: B.into(),
        update_refs: false,
        if_revision: None,
    }));
    pumps(&mut peer, &mut holder);
    let offered = holder.r.store().hold(&RID).unwrap().unwrap();
    assert_eq!(offered.mine, w::snapshot::TextOrBlob::Text("lemon".into()));
    assert_eq!(
        offered.theirs,
        Some(w::snapshot::TextOrBlob::Text("apple".into()))
    );
    holder.log.faults.offline = true;
    let receipt = holder
        .r
        .resolve_hold(holder.s, RID, r::api::HoldResolution::KeepMine)
        .unwrap();
    let version = |text: &str| DocVersion {
        path: B.into(),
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
    quiet(&mut peer, &mut holder);
    let outcome = holder.r.receipt(holder.s, receipt.mutation).unwrap();
    let survived = [&mut peer, &mut holder].into_iter().any(|node| {
        let holds = node.r.list_holds(node.s).unwrap();
        tree(node).values().any(|text| text.contains("lemon"))
            || holds.iter().flat_map(|h| [&h.mine].into_iter().chain(h.theirs.as_ref()))
                .any(|side| matches!(side, w::snapshot::TextOrBlob::Text(text) if text.contains("lemon")))
    });
    assert!(survived, "selected text vanished after {outcome:?}");
}

#[test]
fn ordinary_use_or_keep_mine_returns_a_renamed_note_to_the_displayed_path() {
    for custom in [false, true] {
        let (_, mut peer, mut holder) = open_pair(&format!("r10-ordinary-use-{custom}"), "pear");
        holder.r.fence_report(holder.s, vec![]).unwrap();
        holder.log.faults.offline = true;
        save_file(&mut peer, &mut holder, "lemon");
        peer.change(Some("pear"), "apple");
        peer.drive();
        holder.log.faults.offline = false;
        holder.r.on_log_push(LogPush::Reconnected);
        observe_pair(&mut peer, &mut holder);
        let before = holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(before.path, PATH);
        peer.op(Op::Rename(w::intent::Rename {
            id: RID,
            from: PATH.into(),
            to: "notes/b.md".into(),
            update_refs: false,
            if_revision: None,
        }));
        for _ in 0..3 {
            observe_pair(&mut peer, &mut holder);
        }
        assert_eq!(
            holder.r.store().record(&RID).unwrap().unwrap().path,
            "notes/b.md"
        );
        let shown = holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(
            (shown.path.as_str(), &shown.mine, &shown.theirs),
            (PATH, &before.mine, &before.theirs)
        );
        assert_eq!(fs::read_to_string(holder.file()).unwrap(), "lemon");
        let (how, text) = if custom {
            let doc = "---\nstatus: edited header\n---\nfresh body";
            (r::api::HoldResolution::Use(doc.into()), doc)
        } else {
            (r::api::HoldResolution::KeepMine, "lemon")
        };
        let receipt = holder.r.resolve_hold(holder.s, RID, how).unwrap();
        let pending = holder.r.store().pending(None, 100).unwrap();
        assert!(pending.iter().any(|p| p.mutation.id == receipt.mutation && p.mutation.ops.iter().any(|op| matches!(op, w::attachment_runtime_v1::Op::Legacy(Op::Document(d)) if d.id == RID && d.new.as_ref().is_some_and(|v| v.path == PATH && v.doc == Text::Inline(text.into()))))));
        for _ in 0..3 {
            observe_pair(&mut peer, &mut holder);
        }
        for node in [&peer, &holder] {
            let record = node.r.store().record(&RID).unwrap().unwrap();
            assert_eq!((record.path.as_str(), record.doc.as_str()), (PATH, text));
        }
    }
}
