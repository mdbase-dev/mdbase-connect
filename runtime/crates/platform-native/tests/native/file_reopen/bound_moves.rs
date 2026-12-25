use super::*;

const TO: &str = "notes/b.md";

fn rename_to_b(id: B16) -> Op {
    Op::Rename(w::intent::Rename {
        id,
        from: PATH.into(),
        to: TO.into(),
        update_refs: false,
        if_revision: None,
    })
}

fn document_change(id: B16, path: &str, before: &str, after: &str) -> Op {
    let version = |text: &str| {
        Some(DocVersion {
            path: path.into(),
            doc: Text::Inline(text.into()),
        })
    };
    Op::Document(Document {
        id,
        base: version(before),
        new: version(after),
        if_revision: None,
    })
}

fn bound_at(h: &Node, path: &str, id: B16) -> bool {
    h.r.store()
        .editor_writes()
        .unwrap()
        .iter()
        .any(|row| row.path == path && row.room_file.as_ref().is_some_and(|room| room.record == id))
}

fn snapshot(svc: &FakeLogService, peer: &mut Node) {
    let seq = peer.r.head().seq;
    peer.r.build_snapshot_now().unwrap();
    peer.drive();
    svc.compact(&COL, seq);
}

fn bound_local_origin(tag: &str) -> (FakeLogService, Node, Node, B16) {
    let svc = service();
    let mut p = start(&svc, &format!("peer-{tag}"), 1);
    let mut h = start(&svc, tag, 2);
    fs::write(h.file(), OLD).unwrap();
    observe_pair(&mut p, &mut h);
    let id = h.r.store().record_at(PATH).unwrap().unwrap();
    h.report(h.s, OLD).unwrap();
    h.r.room_join(h.s, id).unwrap();

    // Put the confirmed text behind the editor's own indexed bytes.
    p.op(document_change(
        id,
        PATH,
        OLD,
        OLD.strip_suffix("se").unwrap(),
    ));
    settle(&mut p, &mut h);
    assert_eq!(h.r.store().disk_record_at(PATH), None);
    assert_eq!(
        h.r.store().disk_revision(PATH),
        Some(revision(OLD.as_bytes()))
    );
    assert_eq!(fs::read_to_string(h.file()).unwrap(), OLD);
    (svc, p, h, id)
}

fn local_origin_move(snapshot_install: bool, restart: bool) {
    let (svc, mut p, mut h, id) =
        bound_local_origin(&format!("local-create-move-{snapshot_install}-{restart}"));
    if restart {
        let (dir, now) = (h.dir.clone(), h.now.clone());
        drop(h);
        h = reopen(&svc, dir, 2, now);
    }
    p.op(rename_to_b(id));
    p.drive();
    if snapshot_install {
        snapshot(&svc, &mut p);
        let _ = h.log.poll_pushes();
        h.r.on_log_push(LogPush::Reconnected);
    }
    settle(&mut p, &mut h);
    assert_eq!(h.r.stats.snapshots_installed > 0, snapshot_install);
    assert_eq!(
        fs::read_to_string(h.dir.join("vault").join(TO)).unwrap(),
        OLD
    );
    assert!(!h.file().exists());
    assert!(bound_at(&h, TO, id));
    assert!(h.r.store().holds().unwrap().is_empty());
}

#[test]
fn local_origin_log_move_preserves_the_file() {
    local_origin_move(false, false);
}
#[test]
fn local_origin_snapshot_move_preserves_the_file() {
    local_origin_move(true, false);
}
#[test]
fn local_origin_reopening_into_the_snapshot_preserves_the_file() {
    local_origin_move(true, true);
}

fn pending_move_with_header(install: bool) {
    let (svc, mut p, mut h) = bound(if install {
        "snapshot-during-own-move"
    } else {
        "header-during-own-move"
    });
    save_file(&mut p, &mut h, AHEAD);
    h.log.faults.offline = true;
    fs::rename(h.file(), h.dir.join("vault").join(TO)).unwrap();
    observe_pair(&mut p, &mut h);
    assert_eq!(h.r.store().record(&RID).unwrap().unwrap().path, PATH);
    assert!(bound_at(&h, TO, RID));
    p.change(Some(OLD), HEADER);
    p.drive();
    if install {
        snapshot(&svc, &mut p);
    }
    let _ = h.log.poll_pushes();
    h.log.faults.offline = false;
    h.r.on_log_push(LogPush::Reconnected);
    if install {
        h.r.on_log_push(LogPush::Head {
            collection: COL,
            head: p.r.head().seq,
            head_chain: p.r.head().chain,
        });
        // Install the snapshot before the outstanding local rename can append.
        let mut appends = Vec::new();
        for _ in 0..50 {
            let calls = h.r.take_log_calls();
            for c in calls {
                if matches!(c.request, r::log::LogRequest::Append(_)) {
                    appends.push(c);
                    continue;
                }
                let reply = h.log.call(c.request);
                h.r.on_log_reply(c.id, reply);
            }
            if h.r.stats.snapshots_installed > 0 {
                break;
            }
            h.r.tick();
        }
        for c in appends {
            let reply = h.log.call(c.request);
            h.r.on_log_reply(c.id, reply);
        }
    }
    h.advance(5_000);
    settle(&mut p, &mut h);
    assert_eq!(h.r.stats.snapshots_installed > 0, install);
    let pushes = h.r.take_pushes();
    assert!(!pushes.iter().any(|(_, event)| matches!(
        event,
        Push::RoomEnd {
            record: RID,
            reason: "file_released"
        }
    )));
    let callback = pushes
        .into_iter()
        .find_map(|(_, event)| match event {
            Push::FenceApply { id, apply } if apply.path == TO => Some(id),
            _ => None,
        })
        .expect("deliver the peer's header to the moved editor");
    assert!(h.r.store().hold(&RID).unwrap().is_none());
    assert!(bound_at(&h, TO, RID));
    assert_eq!(p.r.store().record(&RID).unwrap().unwrap().path, TO);
    assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, HEADER);
    assert_eq!(
        fs::read_to_string(h.dir.join("vault").join(TO)).unwrap(),
        AHEAD
    );
    h.r.fence_result(h.s, callback, FenceResult::Applied)
        .unwrap();
    fs::write(h.dir.join("vault").join(TO), BOTH).unwrap();
    observe_pair(&mut p, &mut h);
    assert_eq!(p.r.store().record(&RID).unwrap().unwrap().doc, HEADER);
    assert!(h.r.store().holds().unwrap().is_empty());
}

#[test]
fn peer_header_during_a_pending_local_move_keeps_the_binding() {
    pending_move_with_header(false);
}
#[test]
fn snapshot_header_during_a_pending_local_move_keeps_the_binding() {
    pending_move_with_header(true);
}

#[test]
fn a_local_api_move_publishes_while_the_editor_keeps_its_bound_file() {
    let (_, mut p, mut h) = bound("api-room-file-move");
    // A second API client submits the rename while the first still owns the fence.
    h.s = session(&mut h.r);
    let m = h.op(peer_move(true)).mutation;
    settle(&mut p, &mut h);
    assert_eq!(
        fs::read_to_string(h.dir.join("vault").join(TO)).unwrap(),
        OLD
    );
    assert!(!h.file().exists());
    let row =
        h.r.store()
            .editor_writes()
            .unwrap()
            .into_iter()
            .find(|r| r.path == TO && r.room_file.is_some())
            .unwrap();
    assert!(
        row.steps.iter().all(|s| s.mutation != m),
        "steps={:?}, receipt={:?}",
        row.steps,
        h.publication(m)
    );
    assert_eq!(h.publication(m), Some(PublishState::Published));
}

fn interrupt_move_before_publication(
    p: &mut Node,
    h: &mut Node,
    id: B16,
    interrupt: impl Fn() + 'static,
) {
    // Two inline entries in one apply window. Preparing the second claimed
    // file's publication provides a clock callback between apply and disk.
    let other = B16([36; 16]);
    let other_path = "notes/other.md";
    p.op(Op::Create(Create {
        id: other,
        path: Some(other_path.into()),
        document: Some(Text::Inline(OLD.into())),
        type_name: None,
        frontmatter: None,
        body: None,
    }));
    settle(p, h);
    h.r.fence_report(
        h.s,
        [PATH, other_path]
            .into_iter()
            .map(|path| FenceEditor {
                path: path.into(),
                dirty: true,
                buffer: revision(OLD.as_bytes()),
            })
            .collect(),
    )
    .unwrap();
    let dest = h.dir.join("vault").join(TO);
    let db = SqlStore::open(h.r.store().inner().index()).unwrap();
    // The clock runs inside the same actor turn. Wait for durable apply, so
    // verification has finished, then race the conditional file publication.
    *h.now.1.borrow_mut() = Some(Box::new(move || {
        if db.record(&id).unwrap().is_none_or(|r| r.path != TO) {
            return false;
        }
        assert!(!dest.exists());
        interrupt();
        true
    }));
    p.op(rename_to_b(id));
    p.op(document_change(other, other_path, OLD, HEADER));
    p.drive();
    let _ = h.log.poll_pushes();
    h.r.on_log_push(LogPush::Reconnected);
    settle(p, h);
}

#[test]
fn reopening_after_log_apply_before_publication_moves_the_locally_created_source() {
    let (svc, mut p, mut h, id) = bound_local_origin("local-create-interrupted");
    let interrupted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        interrupt_move_before_publication(&mut p, &mut h, id, || {
            std::panic::panic_any("crash before move")
        });
    }));
    assert_eq!(
        interrupted.unwrap_err().downcast_ref::<&str>(),
        Some(&"crash before move")
    );
    let (dir, now) = (h.dir.clone(), h.now.clone());
    *now.1.borrow_mut() = None;
    drop(h);
    let mut h = reopen(&svc, dir, 2, now);
    let source_moved = !h.file().exists();
    let destination = fs::read_to_string(h.dir.join("vault").join(TO)).unwrap();
    let bound_at_destination = bound_at(&h, TO, id);
    h.advance(ROOM_FILE_RECLAIM_MS + 1);
    observe_pair(&mut p, &mut h);
    let holds = h.r.list_holds(h.s).unwrap();
    assert!(
        source_moved && bound_at_destination,
        "original {id:?}, destination {destination:?}, holds after grace: {holds:?}"
    );
    assert_eq!(destination, OLD);
    assert!(holds.is_empty());
}

#[test]
fn racing_save_at_the_source_is_offered_after_the_peer_move() {
    let (_, mut p, mut h) = bound("room-move-racing-save");
    let source = h.file();
    interrupt_move_before_publication(&mut p, &mut h, RID, move || {
        fs::write(&source, AHEAD).unwrap()
    });
    assert!(h.now.1.borrow().is_none(), "racing save ran");
    observe_pair(&mut p, &mut h);
    let holds = h.r.list_holds(h.s).unwrap();
    assert_eq!(fs::read_to_string(h.file()).unwrap(), AHEAD);
    assert_eq!(
        fs::read_to_string(h.dir.join("vault").join(TO)).unwrap(),
        OLD
    );
    assert_eq!(holds.len(), 1, "{holds:?}");
    assert_eq!(holds[0].mine, w::snapshot::TextOrBlob::Text(AHEAD.into()));
    assert_ne!(holds[0].id, RID);
    assert_eq!(holds[0].reason, w::client::HoldReason::UnknownProvenance);
    assert_eq!(holds[0].path, PATH);
    assert!(holds[0].theirs.is_none());
}

#[test]
fn reporting_the_destination_before_pairing_retires_the_old_alias() {
    let (_, mut p, mut h) = bound("report-new-before-pairing");
    fs::rename(h.file(), h.dir.join("vault").join(TO)).unwrap();
    let new = FenceEditor {
        path: TO.into(),
        dirty: false,
        buffer: revision(OLD.as_bytes()),
    };
    h.r.fence_report(h.s, vec![new.clone()]).unwrap();
    observe_pair(&mut p, &mut h);
    h.report(h.s, OLD).unwrap();
    let other = session(&mut h.r);
    h.r.fence_report(other, vec![new]).unwrap();
}

#[test]
fn reopening_when_the_source_identity_could_not_be_written_retries_the_move() {
    for install in [false, true] {
        let (svc, mut p, mut h, id) =
            bound_local_origin(&format!("local-create-credit-fault-{install}"));
        let index = h.r.store().inner().index();
        let sql = |statement: &str| {
            index
                .borrow_mut()
                .run(&Batch {
                    mode: BatchMode::Transaction,
                    stmts: vec![Stmt::new(statement, vec![])],
                })
                .unwrap();
        };
        // Fail the file-index acknowledgement, independently of the record write.
        sql("CREATE TRIGGER fail_source_credit BEFORE INSERT ON fs_state
             WHEN NEW.kind = 1 AND NEW.k = CAST('notes/a.md' AS BLOB)
             BEGIN SELECT RAISE(ABORT, 'source credit fault'); END");
        p.op(rename_to_b(id));
        p.drive();
        if install {
            snapshot(&svc, &mut p);
            let _ = h.log.poll_pushes();
            h.r.on_log_push(LogPush::Reconnected);
        }
        settle(&mut p, &mut h);
        assert!(h.file().exists());
        assert!(!h.dir.join("vault").join(TO).exists());
        let (dir, now) = (h.dir.clone(), h.now.clone());
        drop(h);
        sql("DROP TRIGGER fail_source_credit");
        drop(index);
        let h = reopen(&svc, dir, 2, now);
        assert_eq!(
            fs::read_to_string(h.dir.join("vault").join(TO)).unwrap(),
            OLD
        );
        assert!(!h.file().exists());
        assert!(bound_at(&h, TO, id));
    }
}
