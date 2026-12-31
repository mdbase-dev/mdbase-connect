//! Whole-file advisory locks.

use std::fs::{File, TryLockError};

/// [`File::try_lock`], also on Android, where std refuses every lock. Same
/// `flock` as on Linux: held until the file is closed or its process ends.
pub fn try_lock(file: &File) -> Result<(), TryLockError> {
    #[cfg(target_os = "android")]
    {
        use rustix::fs::{FlockOperation, flock};
        flock(file, FlockOperation::NonBlockingLockExclusive).map_err(|e| {
            if e == rustix::io::Errno::WOULDBLOCK {
                TryLockError::WouldBlock
            } else {
                TryLockError::Error(e.into())
            }
        })
    }
    #[cfg(not(target_os = "android"))]
    file.try_lock()
}
