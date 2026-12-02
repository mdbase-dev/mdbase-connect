//! Explicit local-folder recovery from the beta connector. Its registry supplies
//! path hints only; the current account and enrollment come from this daemon.
use super::*;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct FolderHint {
    id: String,
    path: PathBuf,
}

#[derive(Deserialize)]
pub(super) struct Reconnect {
    folder: FolderHint,
    epoch: u64,
}

fn changed() -> ControlError {
    ControlError::invalid(
        "legacy_folder_changed",
        "The old folder registration changed. Refresh the list and try again.",
    )
}

fn local_error(error: impl std::fmt::Display) -> ControlError {
    ControlError::unavailable(
        "legacy_state_unavailable",
        format!("Could not read the old computer's local state: {error}"),
    )
}

// beta.126 sets the profile directory to 0700. Its SQLite and lock files
// inherit the process umask, which may allow group writes inside that directory.
fn legacy_file(dir: &Path, name: &str) -> std::io::Result<PathBuf> {
    fsutil::verify_owner_only(dir)?;
    let meta = std::fs::symlink_metadata(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(std::io::Error::other(
                "the old connector directory must be private",
            ));
        }
    }
    let path = dir.join(name);
    if !meta.is_dir() || !std::fs::symlink_metadata(&path)?.is_file() {
        return Err(std::io::Error::other(
            "expected an ordinary legacy state file",
        ));
    }
    Ok(path)
}

fn hints(dir: &Path) -> Result<Vec<FolderHint>, ControlError> {
    let path = legacy_file(dir, "connector.sqlite").map_err(local_error)?;
    let db =
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(local_error)?;
    let mut stmt = db
        .prepare("SELECT id, path FROM collections ORDER BY path")
        .map_err(local_error)?;
    let rows = stmt
        .query_map([], |row| {
            Ok(FolderHint {
                id: row.get(0)?,
                path: PathBuf::from(row.get::<_, String>(1)?),
            })
        })
        .map_err(local_error)?;
    rows.filter_map(|row| match row {
        Ok(hint) if !hint.path.is_absolute() || crate::attest::uuid_bytes(&hint.id).is_none() => {
            None
        }
        other => Some(other.map_err(local_error)),
    })
    .collect()
}

impl Daemon {
    fn enrolled_epoch(&self) -> Result<Option<u64>, ControlError> {
        let Some(inc) = self.authority.incarnation() else {
            return Ok(None);
        };
        let fence =
            crate::cloud::AccountRecord::load(&self.profile.account_file()).map_err(local_error)?;
        let cfg =
            crate::cloud::CloudConfig::load(&self.profile.cloud_file()).map_err(local_error)?;
        Ok(cfg
            .filter(|cfg| {
                cfg.device_registered
                    && fence.permits(cfg)
                    && fence.active_account() == Some(inc.account)
                    && fence.epoch == inc.epoch
            })
            .map(|_| inc.epoch))
    }

    pub(super) async fn legacy_folders(&self, dir: Option<&Path>) -> Result<Value, ControlError> {
        let Some(dir) =
            dir.filter(|d| d.join("cloud.json").is_file() && d.join("connector.sqlite").is_file())
        else {
            return Ok(serde_json::json!({"phase":"none"}));
        };
        let _gate = self.account_gate.lock().await;
        let Some(epoch) = self.enrolled_epoch()? else {
            return Ok(
                serde_json::json!({"phase": if self.authority.incarnation().is_none() {"sign_in"} else {"waiting"}}),
            );
        };
        let mut folders = hints(dir)?;
        let inner = self.inner.lock().await;
        folders.retain(|h| !inner.registry.collections.iter().any(|e| e.root == h.path));
        Ok(serde_json::json!({"phase":"folders","epoch":epoch,"folders":folders}))
    }

    pub(super) async fn recover_legacy_folder(
        &self,
        dir: Option<&Path>,
        request: Reconnect,
    ) -> Result<Value, ControlError> {
        let _gate = self.account_gate.lock().await;
        if self.enrolled_epoch()? != Some(request.epoch) {
            return Err(ControlError::invalid(
                "account_changed",
                "Sign in and enroll this computer before reconnecting this folder.",
            ));
        }
        let dir = dir.ok_or_else(changed)?;
        // beta.126 takes an exclusive lock on this file for its entire run.
        let stopped = || {
            ControlError::unavailable(
                "legacy_daemon_running",
                "Stop the old mdbase Connect daemon and try again. The folder has not been changed.",
            )
        };
        let lock_path = legacy_file(dir, "daemon.lock").map_err(|_| stopped())?;
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(lock_path)
            .map_err(|_| stopped())?;
        lock.try_lock().map_err(|_| stopped())?;
        let hint = hints(dir)?
            .into_iter()
            .find(|h| h == &request.folder)
            .ok_or_else(changed)?;
        if canonical_dir(&hint.path)? != hint.path || registry::overlaps(&hint.path, dir) {
            return Err(changed());
        }
        if let Some(entry) = self
            .inner
            .lock()
            .await
            .registry
            .collections
            .iter()
            .find(|e| e.root == hint.path)
        {
            return Ok(serde_json::json!({"id":entry.id}));
        }
        let mirror = hint.path.join(".mdbase/connect-role.json");
        match std::fs::symlink_metadata(mirror) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(local_error(e)),
            Ok(_) => {
                return Err(ControlError::invalid(
                    "legacy_mirror",
                    "Choose the original collection folder to reconnect.",
                ));
            }
        }
        self.add_locked(
            AddCollection {
                path: hint.path.clone(),
                initialize: false,
                name: None,
                remove_legacy_identity: true,
            },
            Some(&hint),
        )
        .await
    }
}

impl FolderHint {
    pub(super) fn retire_identity(
        &self,
        profile: &Profile,
        root: &Path,
    ) -> Result<(), ControlError> {
        let receipt = profile
            .state_dir
            .join("legacy-folders")
            .join(format!("{}.json", self.id));
        let saved = fsutil::read_optional(&receipt).map_err(local_error)?;
        let bytes = serde_json::to_vec(self).map_err(local_error)?;
        if saved.as_ref().is_some_and(|value| value != &bytes) {
            return Err(changed());
        }
        let config = root.join("mdbase.yaml");
        if !std::fs::symlink_metadata(&config)
            .map_err(local_error)?
            .is_file()
        {
            return Err(changed());
        }
        let text = std::fs::read_to_string(&config).map_err(local_error)?;
        let map = folder::config_map(&text).map_err(local_error)?;
        let id = map
            .get(LEGACY_IDENTITY_KEY)
            .and_then(|v| v.as_map())
            .and_then(|m| m.get("collection_id"));
        if id.is_none() && saved.is_some() {
            // A previous confirmed operation retired the marker but registry save failed.
            return Ok(());
        }
        if id.and_then(|v| v.as_str()) != Some(self.id.as_str()) {
            return Err(changed());
        }
        let out = folder::without_collection_id(&text).ok_or_else(|| {
            ControlError::invalid(
                "legacy_identity_not_removable",
                "Could not safely remove the old collection ID from mdbase.yaml. The folder has not been changed.",
            )
        })?;
        fsutil::ensure_private_dir(receipt.parent().expect("receipt directory"))
            .map_err(local_error)?;
        fsutil::write_atomic(&receipt, &bytes).map_err(local_error)?;
        folder::write_config(&config, &out)
    }
}
