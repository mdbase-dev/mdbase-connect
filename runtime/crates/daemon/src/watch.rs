//! The native folder watcher of one collection runtime (`notify`: inotify on Linux,
//! FSEvents on macOS, ReadDirectoryChangesW on Windows).
//!
//! Events only queue paths; the file store re-reads after its quiescence window, so
//! a missed or merged event costs latency, never correctness. The periodic rescan
//! stays as the safety net.
//!
//! - **Confinement.** Only paths lexically under the collection root are queued, as
//!   root-relative paths with `/` separators; event paths are never canonicalized.
//!   The root itself is made absolute first (lexically; a relative root never
//!   matches the absolute paths `notify` reports), and its canonical form is
//!   accepted too (FSEvents reports resolved paths, e.g. `/private/var`).
//!   Anything else is dropped. Directory, unknown, lost-event and error notifications
//!   become one full rescan (with a wake). Renames mark both paths dirty. A folder
//!   renamed, or moved into or out of the root, is reported once for the folder's
//!   path (inotify) and queued as that path: the file store expands it to the files
//!   beneath it.
//! - **Bounded.** At most [`MAX_QUEUED`] distinct paths wait for the runtime;
//!   beyond that the batch collapses into one rescan request.
//! - **Coalesced wake.** The runtime is woken once per batch (empty -> non-empty), not
//!   per event; the callback never blocks.
//! - **Stop.** Dropping the [`Watcher`] stops `notify`'s thread before returning.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use mdbn_store_file::platform::{FileEvent, FileEventKind, RelPath};
use notify::{EventKind, RecursiveMode, Watcher as _};

/// Distinct paths queued before the batch collapses into a rescan.
pub const MAX_QUEUED: usize = 4096;

#[derive(Default)]
struct Queue {
    paths: BTreeSet<(RelPath, u8)>,
    overflow: bool,
}

/// A running watcher. Drop to stop.
pub struct Watcher {
    _inner: notify::RecommendedWatcher,
    queue: Arc<Mutex<Queue>>,
}

fn kind_code(k: FileEventKind) -> u8 {
    match k {
        FileEventKind::Changed => 0,
        FileEventKind::Created => 1,
        FileEventKind::Removed => 2,
        FileEventKind::RenamedFrom => 3,
        FileEventKind::RenamedTo => 4,
        FileEventKind::Rescan => 5,
    }
}

fn kind_of(code: u8) -> FileEventKind {
    match code {
        1 => FileEventKind::Created,
        2 => FileEventKind::Removed,
        3 => FileEventKind::RenamedFrom,
        4 => FileEventKind::RenamedTo,
        5 => FileEventKind::Rescan,
        _ => FileEventKind::Changed,
    }
}

enum RelativePath<'a> {
    Ignored,
    Visible(Cow<'a, str>),
}

fn ignored_segment(part: &str) -> bool {
    part.starts_with('.') || part == "Icon\r"
}

/// The root-relative path of `p`, or `None` if it has no usable relative spelling.
fn relative<'a>(root: &Path, p: &'a Path) -> Option<RelativePath<'a>> {
    let rel = p.strip_prefix(root).ok()?;
    #[cfg(unix)]
    {
        let path = rel.to_str()?;
        // Ordinary notification paths already use the spelling we need. Leave
        // repeated separators and dot components to Path's normalization.
        let ignored = path.split('/').try_fold(false, |ignored, part| match part {
            "" | "." | ".." => None,
            _ => Some(ignored || ignored_segment(part)),
        });
        if let Some(ignored) = ignored {
            return Some(if ignored {
                RelativePath::Ignored
            } else {
                RelativePath::Visible(Cow::Borrowed(path))
            });
        }
    }
    let mut path = String::with_capacity(rel.as_os_str().len());
    let mut ignored = false;
    for component in rel.components() {
        let std::path::Component::Normal(part) = component else {
            return None;
        };
        let part = part.to_str()?;
        ignored |= ignored_segment(part);
        if !path.is_empty() {
            path.push('/');
        }
        path.push_str(part);
    }
    if ignored {
        return Some(RelativePath::Ignored);
    }
    (!path.is_empty()).then_some(RelativePath::Visible(Cow::Owned(path)))
}

impl Queue {
    fn record(&mut self, bases: &[PathBuf], res: &notify::Result<notify::Event>) -> bool {
        if self.overflow {
            return false; // Already queued a root rescan for this batch.
        }
        let was_empty = self.paths.is_empty();
        match res {
            Err(_) => self.overflow = true,
            Ok(ev) if ev.need_rescan() => self.overflow = true,
            Ok(ev) => {
                use notify::event::{CreateKind, RemoveKind};
                let kind = match ev.kind {
                    EventKind::Access(_) => return false,
                    // Directories, unknown and catch-all kinds: one full rescan.
                    EventKind::Create(CreateKind::Folder)
                    | EventKind::Remove(RemoveKind::Folder)
                    | EventKind::Any
                    | EventKind::Other => {
                        self.overflow = true;
                        FileEventKind::Rescan
                    }
                    EventKind::Create(_) => FileEventKind::Created,
                    EventKind::Remove(_) => FileEventKind::Removed,
                    // Renames carry both the old and the new path: both dirty.
                    _ => FileEventKind::Changed,
                };
                let paths = if kind == FileEventKind::Rescan {
                    &[][..]
                } else {
                    &ev.paths[..]
                };
                for p in paths {
                    let Some(rel) = bases.iter().find_map(|b| relative(b, p)) else {
                        if bases.iter().any(|base| p != base && p.starts_with(base)) {
                            self.overflow = true;
                            break;
                        }
                        continue;
                    };
                    let RelativePath::Visible(rel) = rel else {
                        continue;
                    };
                    if self.paths.len() >= MAX_QUEUED {
                        self.overflow = true;
                        break;
                    }
                    let Ok(rel) = RelPath::new(rel.into_owned()) else {
                        self.overflow = true;
                        break;
                    };
                    self.paths.insert((rel, kind_code(kind)));
                }
            }
        }
        was_empty && (self.overflow || !self.paths.is_empty())
    }

    fn into_events(self) -> Vec<FileEvent> {
        if self.overflow {
            return vec![FileEvent {
                kind: FileEventKind::Rescan,
                path: RelPath::ROOT,
                id: None,
                cookie: None,
            }];
        }
        self.paths
            .into_iter()
            .map(|(path, k)| FileEvent {
                kind: kind_of(k),
                path,
                id: None,
                cookie: None,
            })
            .collect()
    }
}

impl Watcher {
    /// Watch `root` recursively. `wake` is called (from `notify`'s thread) when a
    /// batch becomes available; it must not block.
    pub fn start(root: &Path, wake: Box<dyn Fn() + Send>) -> notify::Result<Watcher> {
        // Event paths are matched lexically, never canonicalized. `notify` reports
        // absolute paths, so the root is made absolute (lexically) first; its
        // canonical form is the same directory, so it may match too.
        let root: PathBuf = std::path::absolute(root).map_err(notify::Error::io)?;
        let queue: Arc<Mutex<Queue>> = Arc::default();
        let q = queue.clone();
        let mut bases = vec![root.clone()];
        if let Ok(canonical) = std::fs::canonicalize(&root)
            && canonical != root
        {
            bases.push(canonical);
        }
        // Never descend into a symlinked folder. A link inside the
        // collection is not collection content (the platform refuses paths
        // through it too); following it would watch, and report, files
        // outside the root.
        let config = notify::Config::default().with_follow_symlinks(false);
        let mut inner = notify::RecommendedWatcher::new(
            move |res: notify::Result<notify::Event>| {
                let Ok(mut q) = q.lock() else { return };
                let wake_needed = q.record(&bases, &res);
                drop(q);
                if wake_needed {
                    wake();
                }
            },
            config,
        )?;
        inner.watch(&root, RecursiveMode::Recursive)?;
        Ok(Watcher {
            _inner: inner,
            queue,
        })
    }

    /// Take the queued events. A collapsed batch is one root `Rescan`.
    pub fn take(&self) -> Vec<FileEvent> {
        let Ok(mut q) = self.queue.lock() else {
            return Vec::new();
        };
        let batch = std::mem::take(&mut *q);
        drop(q);
        batch.into_events()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mdbn-watch-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn wait_for(w: &Watcher, want: &str) -> Vec<FileEvent> {
        let t = Instant::now();
        let mut seen = Vec::new();
        while t.elapsed() < Duration::from_secs(5) {
            seen.extend(w.take());
            if seen.iter().any(|e| e.path.as_str() == want) {
                return seen;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("never saw {want}: {seen:?}");
    }

    #[test]
    fn queues_root_relative_paths_and_wakes_once_per_batch() {
        let root = scratch("basic");
        // A directory created after the watch starts can race the recursive watch on
        // some platforms (the periodic rescan covers it); create it first here.
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let wakes = Arc::new(AtomicUsize::new(0));
        let w2 = wakes.clone();
        let w = Watcher::start(
            &root,
            Box::new(move || {
                w2.fetch_add(1, Ordering::SeqCst);
            }),
        )
        .unwrap();
        std::fs::write(root.join("sub/note.md"), "x").unwrap();
        let seen = wait_for(&w, "sub/note.md");
        assert!(seen.iter().all(|e| !e.path.as_str().starts_with('/')));
        assert!(wakes.load(Ordering::SeqCst) >= 1);
        drop(w);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// sync_pair --dir with a relative path: events used to be dropped (only the
    /// 60 s rescan saw changes) because `notify` reports absolute paths.
    #[test]
    fn a_relative_root_still_queues_events() {
        let root = scratch("relative");
        let cwd = std::env::current_dir().unwrap();
        // `root` relative to the working directory, by `..` up to the common prefix.
        let common = cwd
            .ancestors()
            .find(|a| root.starts_with(a))
            .unwrap()
            .to_path_buf();
        let mut rel = PathBuf::new();
        for _ in cwd.strip_prefix(&common).unwrap().components() {
            rel.push("..");
        }
        rel.push(root.strip_prefix(&common).unwrap());
        assert!(rel.is_relative());
        let w = Watcher::start(&rel, Box::new(|| {})).unwrap();
        std::fs::write(root.join("note.md"), "x").unwrap();
        wait_for(&w, "note.md");
        drop(w);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn overflow_wakes_once_and_the_next_batch_accepts_paths() {
        let base = PathBuf::from("vault");
        let bases = std::slice::from_ref(&base);
        let mut queue = Queue::default();
        let change = |name: &str| {
            Ok(
                notify::Event::new(EventKind::Modify(notify::event::ModifyKind::Any))
                    .add_path(base.join(name)),
            )
        };
        for i in 0..MAX_QUEUED {
            assert_eq!(queue.record(bases, &change(&format!("{i}.md"))), i == 0);
        }
        assert!(!queue.record(bases, &change(".state/cache")));
        assert!(!queue.overflow);
        // Any visible event at capacity requests a rescan, even a duplicate.
        assert!(!queue.record(bases, &change("0.md")));
        assert!(!queue.record(bases, &change("later.md")));
        let events = std::mem::take(&mut queue).into_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, FileEventKind::Rescan);
        assert!(events[0].path.is_root());
        assert!(queue.record(bases, &change("next.md")));
        assert!(!queue.record(bases, &change("next.md")));
        let events = queue.into_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].path.as_str(), "next.md");
        assert_eq!(events[0].kind, FileEventKind::Changed);
    }

    #[test]
    fn a_flood_collapses_into_one_rescan() {
        let root = scratch("flood");
        let w = Watcher::start(&root, Box::new(|| {})).unwrap();
        for i in 0..(MAX_QUEUED + 100) {
            std::fs::write(root.join(format!("f{i}.md")), "x").unwrap();
        }
        std::thread::sleep(Duration::from_millis(500));
        let got = w.take();
        assert!(
            got.len() == 1 && got[0].kind == FileEventKind::Rescan || got.len() <= MAX_QUEUED,
            "{} events",
            got.len()
        );
        drop(w);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A symlinked folder inside the root (to outside it, or to inside
    /// it) is never descended into: writes behind it queue no event.
    #[cfg(unix)]
    #[test]
    fn symlinked_folders_are_not_followed() {
        let root = scratch("links");
        let outside = scratch("links-outside");
        std::fs::create_dir_all(root.join("inside")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("shared")).unwrap();
        std::os::unix::fs::symlink(root.join("inside"), root.join("alias")).unwrap();
        let w = Watcher::start(&root, Box::new(|| {})).unwrap();
        std::fs::write(outside.join("secret.md"), "x").unwrap();
        std::fs::write(root.join("inside/real.md"), "x").unwrap();
        let mut seen = wait_for(&w, "inside/real.md");
        std::fs::write(root.join("control.md"), "x").unwrap();
        seen.extend(wait_for(&w, "control.md"));
        assert!(
            seen.iter().all(|e| !e.path.as_str().starts_with("shared/")
                && !e.path.as_str().starts_with("alias/")
                && e.kind != FileEventKind::Rescan),
            "followed a symlink: {seen:?}"
        );
        drop(w);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn unsupported_filenames_request_a_scan_on_create_and_remove() {
        use std::os::unix::ffi::OsStrExt;
        let root = scratch("invalid-names");
        let w = Watcher::start(&root, Box::new(|| {})).unwrap();
        for name in [
            std::ffi::OsStr::from_bytes(b"bad-\xff.md"),
            std::ffi::OsStr::new("bad:name.md"),
        ] {
            std::fs::write(root.join(name), "x").unwrap();
            let events = wait_for(&w, "");
            assert!(events.iter().any(|e| e.kind == FileEventKind::Rescan));
            std::fs::remove_file(root.join(name)).unwrap();
            let events = wait_for(&w, "");
            assert!(events.iter().any(|e| e.kind == FileEventKind::Rescan));
        }
        drop(w);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// What #1530 depends on: inotify reports a folder moved out of the root
    /// once, as a rename of the folder's path, and nothing for its files. The
    /// watcher queues that path (not a rescan); the store expands it.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_folder_moved_out_is_queued_as_its_path() {
        let root = scratch("folder-out");
        let outside = scratch("folder-out-dest");
        std::fs::create_dir_all(root.join("_schemas/tasknotes")).unwrap();
        std::fs::write(root.join("_schemas/tasknotes/a.schema.json"), "{}").unwrap();
        let w = Watcher::start(&root, Box::new(|| {})).unwrap();
        std::fs::rename(root.join("_schemas/tasknotes"), outside.join("tasknotes")).unwrap();
        let mut seen = wait_for(&w, "_schemas/tasknotes");
        std::thread::sleep(Duration::from_millis(200));
        seen.extend(w.take());
        assert!(
            seen.iter().all(
                |e| e.path.as_str() == "_schemas/tasknotes" && e.kind == FileEventKind::Changed
            ),
            "{seen:?}"
        );
        drop(w);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn paths_outside_the_root_are_dropped() {
        let root = PathBuf::from("/srv/notes");
        let Some(RelativePath::Visible(path)) = relative(&root, Path::new("/srv/notes/a/b.md"))
        else {
            panic!("expected a relative path");
        };
        assert_eq!(path, "a/b.md");
        assert!(relative(&root, Path::new("/srv/other/b.md")).is_none());
        assert!(relative(&root, Path::new("/srv/notes")).is_none());
        assert!(relative(&root, Path::new("/srv/notes/../x")).is_none());
    }

    #[test]
    fn aliases_normalize_to_the_same_sorted_paths_and_kinds() {
        use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};

        let bases = [PathBuf::from("vault"), PathBuf::from("resolved/vault")];
        let mut queue = Queue::default();
        let note = "notes/é-🦀.md";
        let created = EventKind::Create(CreateKind::File);
        let removed = EventKind::Remove(RemoveKind::File);
        let rename = EventKind::Modify(ModifyKind::Name(RenameMode::Both));
        assert!(queue.record(
            &bases,
            &Ok(notify::Event::new(created).add_path(bases[1].join("notes//./é-🦀.md")))
        ));
        assert!(!queue.record(
            &bases,
            &Ok(notify::Event::new(created).add_path(bases[0].join(note)))
        ));
        assert!(!queue.record(
            &bases,
            &Ok(notify::Event::new(removed).add_path(bases[0].join(note)))
        ));
        assert!(
            !queue.record(
                &bases,
                &Ok(notify::Event::new(rename)
                    .add_path(bases[0].join(note))
                    .add_path(bases[1].join("a.md")))
            )
        );
        assert_eq!(
            queue
                .into_events()
                .iter()
                .map(|e| (e.path.as_str(), e.kind))
                .collect::<Vec<_>>(),
            [
                ("a.md", FileEventKind::Changed),
                (note, FileEventKind::Changed),
                (note, FileEventKind::Created),
                (note, FileEventKind::Removed)
            ]
        );
    }

    #[test]
    fn hidden_paths_are_filtered_after_lexical_checks() {
        let base = PathBuf::from("vault");
        let bases = std::slice::from_ref(&base);
        let mut queue = Queue::default();
        let event = |path: &str| {
            Ok(
                notify::Event::new(EventKind::Modify(notify::event::ModifyKind::Any))
                    .add_path(base.join(path)),
            )
        };
        for path in [
            ".mdbase/cache",
            "notes//./Icon\r/cache",
            ".hidden/bad:name.md",
            "",
        ] {
            assert!(!queue.record(bases, &event(path)), "{path:?}");
        }
        assert!(queue.record(bases, &event(".hidden/../note.md")));
        assert_eq!(queue.into_events()[0].kind, FileEventKind::Rescan);
    }

    #[cfg(unix)]
    #[test]
    fn a_non_utf8_path_in_a_hidden_folder_still_requests_rescan() {
        use std::os::unix::ffi::OsStrExt;

        let base = PathBuf::from("vault");
        let event = Ok(
            notify::Event::new(EventKind::Create(notify::event::CreateKind::File))
                .add_path(base.join(std::ffi::OsStr::from_bytes(b".hidden/\xff.md"))),
        );
        let mut queue = Queue::default();
        assert!(queue.record(&[base], &event));
        assert_eq!(queue.into_events()[0].kind, FileEventKind::Rescan);
    }
}

#[cfg(test)]
mod bench;
