use super::*;
use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
use sha2::{Digest, Sha256};
use std::hint::black_box;
use std::time::Instant;

const SCALES: [usize; 3] = [32, 1024, 10_000];

type Notification = notify::Result<notify::Event>;
type Batch = (Vec<Notification>, Vec<(String, u8)>);

fn notification(kind: EventKind, path: PathBuf) -> Notification {
    Ok(notify::Event::new(kind).add_path(path))
}

fn fixture(base: &Path, files: usize, name: &str) -> Vec<Batch> {
    let changed = EventKind::Modify(ModifyKind::Any);
    let batch_size = if name == "overflow" { files } else { 1000 };
    (0..files)
        .step_by(batch_size)
        .map(|start| {
            let mut notifications = Vec::new();
            let mut expected = Vec::new();
            for index in start..(start + batch_size).min(files) {
                // Visit each file once in reverse order, then expect lexical order.
                let i = files - index - 1;
                let path = format!("notes/é-🦀/folder-{}/note-{i:05}.md", i % 16);
                if name == "mixed" {
                    for hidden in [format!(".mdbase/state-{i}"), format!("notes/.temp/{i}")] {
                        notifications.push(notification(changed, base.join(hidden)));
                    }
                    let created = EventKind::Create(CreateKind::File);
                    let removed = EventKind::Remove(RemoveKind::File);
                    let rename = EventKind::Modify(ModifyKind::Name(RenameMode::Both));
                    let old_path = format!("archive/{i:05}.md");
                    notifications.push(notification(created, base.join(&path)));
                    notifications.push(notification(removed, base.join(&path)));
                    notifications.push(Ok(notify::Event::new(rename)
                        .add_path(base.join(&old_path))
                        .add_path(base.join(&path))));
                    expected.extend([(path.clone(), 1), (path.clone(), 2), (old_path, 0)]);
                }
                let repeat = if name == "mixed" { 4 } else { 1 };
                for _ in 0..repeat {
                    notifications.push(notification(changed, base.join(&path)));
                }
                expected.push((path, 0));
            }
            if name == "overflow" && files > MAX_QUEUED {
                expected = vec![(String::new(), 5)];
            }
            expected.sort_unstable();
            (notifications, expected)
        })
        .collect()
}

fn run(bases: &[PathBuf], batches: &[Batch]) -> (Vec<Vec<FileEvent>>, usize) {
    let mut wakes = 0;
    let events = batches
        .iter()
        .map(|(notifications, _)| {
            let mut queue = Queue::default();
            for event in notifications {
                wakes += usize::from(queue.record(bases, event));
            }
            queue.into_events()
        })
        .collect();
    (events, wakes)
}

#[test]
#[ignore = "paired release benchmark for the native watcher queue"]
fn bench_watch_queue() {
    let files = std::env::var("WATCH_FILES").unwrap().parse().unwrap();
    assert!(SCALES.contains(&files));
    let name = std::env::var("WATCH_FIXTURE").unwrap();
    assert!(["edits", "mixed", "overflow"].contains(&name.as_str()));
    let bases = [PathBuf::from("vault"), PathBuf::from("resolved/vault")];
    let batches = fixture(&bases[0], files, &name);
    let expected: Vec<_> = batches
        .iter()
        .map(|(_, entries)| {
            entries
                .iter()
                .map(|(path, kind)| (path.as_str(), kind, None::<u128>, None::<u64>))
                .collect::<Vec<_>>()
        })
        .collect();
    let expected = serde_json::to_vec(&(expected, batches.len())).unwrap();
    if let Ok(iterations) = std::env::var("WATCH_PROFILE_ITERATIONS") {
        for _ in 0..iterations.parse::<usize>().unwrap() {
            black_box(run(black_box(&bases), black_box(&batches)));
        }
        return;
    }
    let iterations = (60_000 / files).max(12);
    let mut elapsed = 0;
    for _ in 0..iterations {
        let start = Instant::now();
        let (events, wakes) = run(black_box(&bases), black_box(&batches));
        elapsed += start.elapsed().as_nanos();
        let rows: Vec<_> = events
            .iter()
            .map(|batch| {
                batch
                    .iter()
                    .map(|event| {
                        (
                            event.path.as_str(),
                            kind_code(event.kind),
                            event.id.map(|id| id.0),
                            event.cookie,
                        )
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
        let actual = serde_json::to_vec(&(rows, wakes)).unwrap();
        assert_eq!(actual, expected);
    }
    println!(
        "WATCH {} {:x}",
        elapsed / iterations as u128,
        Sha256::digest(expected)
    );
}
