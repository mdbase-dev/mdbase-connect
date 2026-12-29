// Public actions and the two observable projections. These controls can run
// on main without the candidate's explorer or room-history storage.
use super::*;
use std::collections::BTreeMap;
const B: &str = "notes/b.md";
const C: &str = "new/folder/c.md";

fn pumps(p: &mut Node, h: &mut Node) {
    for _ in 0..3 {
        h.drive();
        p.drive();
    }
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
pub(super) fn quiet(p: &mut Node, h: &mut Node) {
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
pub(super) fn projection(n: &Node) -> BTreeMap<String, (B16, String)> {
    n.r.confirmed_records()
        .unwrap()
        .into_iter()
        .map(|r| (r.path, (r.id, r.doc)))
        .collect()
}
pub(super) fn tree(n: &Node) -> BTreeMap<String, String> {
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

// A client submission has the same document shape as Keep mine. Its draft
// belongs to the client and must not become a file conflict on rejection.
#[test]
fn a_rejected_offline_app_document_reverts_without_a_hold() {
    let (_, mut peer, mut holder) = open_pair("offline-app-document", "pear");
    holder.r.fence_report(holder.s, vec![]).unwrap();
    holder.log.faults.offline = true;
    let receipt = holder.change(Some("pear"), "lemon");
    peer.change(Some("pear"), "apple");
    peer.drive();
    holder.log.faults.offline = false;
    holder.r.on_log_push(LogPush::Reconnected);
    quiet(&mut peer, &mut holder);
    let outcome = holder.r.receipt(holder.s, receipt.mutation).unwrap();
    assert_eq!(outcome.state, w::client::ReceiptState::Rejected);
    assert_eq!(outcome.problem.unwrap().code, "conflict");
    assert!(holder.r.list_holds(holder.s).unwrap().is_empty());
    assert_eq!(
        tree(&holder),
        BTreeMap::from([(PATH.into(), "apple".into())])
    );
}

#[test]
fn a_rejected_offline_keep_mine_preserves_the_selected_text() {
    use r::api::HoldResolution::{KeepMine, TakeTheirs, Use};
    for (rename, custom, retry) in [
        (true, false, KeepMine),
        (false, false, KeepMine),
        (true, true, KeepMine),
        (true, false, TakeTheirs),
    ] {
        let (svc, mut peer, mut holder) =
            open_pair(&format!("offline-keep-{rename}-{custom}-{retry:?}"), "pear");
        holder.r.fence_report(holder.s, vec![]).unwrap();
        holder.log.faults.offline = true;
        save_file(&mut peer, &mut holder, "lemon");
        peer.change(Some("pear"), "apple");
        peer.drive();
        holder.log.faults.offline = false;
        holder.r.on_log_push(LogPush::Reconnected);
        observe_pair(&mut peer, &mut holder);
        if rename {
            peer.op(Op::Rename(w::intent::Rename {
                id: RID,
                from: PATH.into(),
                to: B.into(),
                update_refs: false,
                if_revision: None,
            }));
            pumps(&mut peer, &mut holder);
        }
        let offered = holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(offered.mine, w::snapshot::TextOrBlob::Text("lemon".into()));
        assert_eq!(
            offered.theirs,
            Some(w::snapshot::TextOrBlob::Text("apple".into()))
        );
        holder.log.faults.offline = true;
        let (answer, selected) = if custom {
            (Use("lime".into()), "lime")
        } else {
            (KeepMine, "lemon")
        };
        let receipt = holder.r.resolve_hold(holder.s, RID, answer).unwrap();
        let version = |text: &str| DocVersion {
            path: if rename { B } else { PATH }.into(),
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
        assert_eq!(outcome.state, w::client::ReceiptState::Rejected);
        assert_eq!(outcome.problem.unwrap().code, "conflict");
        let choices = holder.r.list_holds(holder.s).unwrap();
        assert_eq!(choices.len(), 1);
        let (dir, now) = (holder.dir.clone(), holder.now.clone());
        drop(holder);
        let mut holder = reopen(&svc, dir, 2, now);
        quiet(&mut peer, &mut holder);
        let reopened = holder.r.store().hold(&RID).unwrap().unwrap();
        assert_eq!(choices[0], reopened);
        assert_eq!(reopened.path, PATH);
        assert_eq!(
            reopened.mine,
            w::snapshot::TextOrBlob::Text(selected.into())
        );
        assert_eq!(
            reopened.theirs,
            Some(w::snapshot::TextOrBlob::Text("apple later".into()))
        );
        assert_eq!(fs::read_to_string(holder.file()).unwrap(), selected);
        let (path, expected) = if matches!(retry, TakeTheirs) {
            (B, "apple later")
        } else {
            (PATH, selected)
        };
        holder.r.resolve_hold(holder.s, RID, retry).unwrap();
        quiet(&mut peer, &mut holder);
        for node in [&peer, &holder] {
            assert!(node.r.store().hold(&RID).unwrap().is_none());
            assert_eq!(
                projection(node),
                BTreeMap::from([(path.into(), (RID, expected.into()))])
            );
            assert_eq!(tree(node), BTreeMap::from([(path.into(), expected.into())]));
        }
    }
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
