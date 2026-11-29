//! Adopt: turn sync on for a local collection whose folder already holds files
//! The replica seals generation 0 from the folder
//! ([`mdbn_replica::AdoptSource`]); this module keeps the daemon's resumable state.
//!
//! `<state>/collections/<id>.adopt.json` is written once the local-only runtime is
//! stopped and the inventory (record IDs and paths, resource paths) is taken. It
//! lives beside, not inside, the collection's state directory, which is moved
//! aside when the collection is linked. Its presence means:
//! - registry mode local, no `created`: stopped, nothing remote happened yet
//!   (resume abandons the adopt);
//! - registry mode local, `created`: Connect created the log; `sync enable` links it;
//! - registry mode synced: the synced runtime adopts the folder on every open until
//!   its base is applied, then the journal is removed.

use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

use serde::{Deserialize, Serialize};

use mdbn_replica::{AdoptRecords, AdoptSource};
use mdbn_store_file::platform::{FilePlatform, FsErrorKind, RelPath};
use mdbn_wire::common::B16;

/// The current journal schema.
pub const SCHEMA_VERSION: u32 = 1;

/// Larger files are left to ordinary ingest after the base (the replica's own
/// record-size admission is far below this).
const MAX_READ: u32 = 16 * 1024 * 1024;
const FIRST_READ: u32 = 16 * 1024;

/// The mode adopt creates the log in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// End-to-end encrypted; only the user's own devices are keyed.
    Private,
    /// With the hosted replica (hosted and escrow wraps).
    CloudCopy,
}

/// What Connect returned when it created the log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Created {
    /// Log service origin.
    pub log_url: String,
    /// The candidate genesis item (hex), verified before it was journaled.
    pub genesis: String,
}

/// `<state>/collections/<id>.adopt.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Journal {
    /// Always [`SCHEMA_VERSION`].
    pub schema_version: u32,
    /// The chosen mode (a re-run must ask for the same one).
    pub mode: Mode,
    /// `(record ID, path)` as the local-only store had them.
    pub records: Vec<(String, String)>,
    /// Resource paths.
    pub resources: Vec<String>,
    /// Set once Connect created the log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<Created>,
}

impl Journal {
    /// Prepare a new journal from the inventory captured when the runtime froze.
    pub(crate) fn from_inventory(
        mode: Mode,
        (records, resources): crate::runtime::Inventory,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            mode,
            records: records
                .into_iter()
                .map(|(id, path)| (B16(id).to_uuid_string(), path))
                .collect(),
            resources,
            created: None,
        }
    }

    /// The journal's path for a collection.
    pub fn path(collections_dir: &Path, id: &str) -> PathBuf {
        collections_dir.join(format!("{id}.adopt.json"))
    }

    /// Load; only a missing file is `None`.
    pub fn load(path: &Path) -> io::Result<Option<Journal>> {
        let Some(bytes) = crate::fsutil::read_optional(path)? else {
            return Ok(None);
        };
        let j: Journal = serde_json::from_slice(&bytes)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "malformed adopt journal"))?;
        if j.schema_version != SCHEMA_VERSION {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unsupported adopt journal",
            ));
        }
        Ok(Some(j))
    }

    /// Save atomically and durably.
    pub fn save(&self, path: &Path) -> io::Result<()> {
        let bytes = serde_json::to_vec(self).map_err(io::Error::other)?;
        crate::fsutil::write_atomic(path, &bytes)
    }

    /// Remove (a missing file is fine).
    pub fn remove(path: &Path) -> io::Result<()> {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => {
                if let Some(dir) = path.parent() {
                    crate::fsutil::sync_dir(dir)?;
                }
                Ok(())
            }
        }
    }

    /// What generation 0 adopts. Malformed IDs are dropped (those files are then
    /// ingested after the base with fresh IDs).
    pub fn plan(&self) -> AdoptRecords {
        AdoptRecords {
            records: self
                .records
                .iter()
                .filter_map(|(id, path)| Some((B16(crate::attest::uuid_bytes(id)?), path.clone())))
                .collect(),
            resources: self.resources.clone(),
            settings: None,
        }
    }

    /// The created log's genesis bytes.
    pub fn genesis(&self) -> Option<Vec<u8>> {
        unhex(&self.created.as_ref()?.genesis)
    }
}

/// The live folder, read for generation 0 through the collection's own file
/// platform: on the desktop that is the native platform, which resolves every
/// path from the held collection root and opens each component without
/// following a symlink or reparse point, so the file read is the file checked.
pub struct FolderSource<P: FilePlatform> {
    platform: Rc<P>,
    plan: AdoptRecords,
}

impl<P: FilePlatform> FolderSource<P> {
    /// A source over `platform`'s folder adopting `plan`.
    pub fn new(platform: Rc<P>, plan: AdoptRecords) -> FolderSource<P> {
        FolderSource { platform, plan }
    }
}

impl<P: FilePlatform> AdoptSource for FolderSource<P> {
    fn records(&mut self) -> Result<AdoptRecords, String> {
        Ok(self.plan.clone())
    }

    fn read(&mut self, path: &str) -> Result<Option<String>, String> {
        let Ok(rel) = RelPath::new(path) else {
            return Ok(None);
        };
        if rel.is_root() {
            return Ok(None);
        }
        // A range reader can reserve the entire requested length. Start small;
        // a short read proves EOF on that one confined file handle. Each retry
        // rereads from zero so replacements cannot splice two files together.
        // 16 KiB, 256 KiB, 4 MiB, then the admission limit plus its EOF probe.
        let mut limit = FIRST_READ;
        loop {
            match now(self.platform.read_range(&rel, 0, limit)) {
                Ok(mut bytes) if bytes.len() < limit as usize => {
                    // The sealer retains a bucket of documents at once.
                    bytes.shrink_to_fit();
                    return Ok(String::from_utf8(bytes).ok());
                }
                Ok(_) if limit < MAX_READ + 1 => limit = (limit * 16).min(MAX_READ + 1),
                Ok(_) => return Ok(None),
                Err(e) if e.kind == FsErrorKind::Other || e.kind == FsErrorKind::Busy => {
                    return Err(format!("read: {:?}", e.kind));
                }
                // Gone, a link or unreadable: left to ordinary ingest after the base.
                Err(_) => return Ok(None),
            }
        }
    }
}

/// The platform's synchronous IO, which completes on first poll.
fn now<F: Future>(f: F) -> F::Output {
    let mut f = std::pin::pin!(f);
    match f.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(v) => v,
        Poll::Pending => unreachable!("platform IO is synchronous"),
    }
}

/// Lower-case hex.
pub fn hex(b: &[u8]) -> String {
    crate::secrets::hex(b)
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_source_reads_through_the_confined_platform_with_a_bounded_read() {
        use mdbn_store_file::platform::{CaseSensitivity, ReplaceStrategy};
        use mdbn_store_file::testing::MemPlatform;
        let p = Rc::new(MemPlatform::new(
            ReplaceStrategy::Exchange,
            CaseSensitivity::Sensitive,
        ));
        p.fs.write_in_place("n/a.md", b"a").unwrap();
        p.fs.write_in_place("bin.md", &[0xff]).unwrap();
        // Larger than the cap: refused by a bounded read, never read whole.
        p.fs.write_synthetic("big.md", u64::from(MAX_READ) + 1);
        let mut s = FolderSource::new(p.clone(), AdoptRecords::default());
        assert_eq!(s.read("n/a.md").unwrap().as_deref(), Some("a"));
        assert_eq!(s.read("big.md").unwrap(), None);
        assert_eq!(p.fs.synthetic_whole_reads(), 0);
        assert_eq!(s.read("bin.md").unwrap(), None);
        assert_eq!(s.read("../a.md").unwrap(), None);
        assert_eq!(s.read("gone.md").unwrap(), None);
        assert_eq!(s.read("n").unwrap(), None);
        assert!(p.fs.log().iter().any(|l| l.contains("read_range n/a.md")));
    }

    #[test]
    fn filled_ranges_reread_the_current_file_from_zero_and_enforce_the_cap() {
        use mdbn_store_file::platform::{CaseSensitivity, ReplaceStrategy};
        use mdbn_store_file::testing::MemPlatform;
        for size in [1, FIRST_READ, FIRST_READ + 1, MAX_READ, MAX_READ + 1] {
            let p = Rc::new(MemPlatform::new(
                ReplaceStrategy::Exchange,
                CaseSensitivity::Sensitive,
            ));
            p.fs.write_in_place("note.md", &vec![b'x'; FIRST_READ as usize])
                .unwrap();
            p.fs.before_op(1, move |fs| {
                fs.write_in_place("note.md", &vec![b'y'; size as usize])
                    .unwrap();
            });
            let mut source = FolderSource::new(p, AdoptRecords::default());
            let doc = source.read("note.md").unwrap();
            if size <= MAX_READ {
                let doc = doc.unwrap();
                assert_eq!(doc.len(), size as usize);
                assert!(doc.bytes().all(|b| b == b'y'));
            } else {
                assert_eq!(doc, None);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn folder_source_never_follows_a_link_out_of_the_folder() {
        use mdbn_platform_native::{NativePlatform, OpenOptions};
        let base = std::env::temp_dir().join(format!("mdbn-adopt-src-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (dir, outside) = (base.join("folder"), base.join("outside"));
        std::fs::create_dir_all(dir.join("n")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.md"), "s").unwrap();
        std::fs::write(dir.join("n/a.md"), "a").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret.md"), dir.join("s.md")).unwrap();
        let p = Rc::new(NativePlatform::open(&dir, &OpenOptions::default()).unwrap());
        let mut s = FolderSource::new(p, AdoptRecords::default());
        assert_eq!(s.read("n/a.md").unwrap().as_deref(), Some("a"));
        assert_eq!(s.read("link/secret.md").unwrap(), None);
        assert_eq!(s.read("s.md").unwrap(), None);
        let _ = std::fs::remove_dir_all(&base);
    }
}
