//! Secrets on Android, which has no credential store a program of its own can reach.
//!
//! Android's Keystore answers only an app's Java side, and the daemon is a program the
//! app starts. So the app keeps a random key wrapped by the Keystore, and hands it to
//! the programs it starts in [`KEY_VAR`]. Each secret is a file of its own, sealed with
//! that key (AES-256-GCM) and bound to its name. What is on disk is of no use without
//! the Keystore, and an app's environment and files are its own user's: no other app can
//! read them. Without the key nothing is stored: there is no plaintext fallback.

use std::path::{Path, PathBuf};

use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use zeroize::Zeroizing;

use crate::fsutil;
use crate::secrets::{SecretError, SecretStore, hex, hex_decode};

/// 32 bytes in hex, from the app.
pub const KEY_VAR: &str = "MDBASE_SECRET_KEY";

/// One sealed file for each secret.
pub struct SealedStore {
    dir: PathBuf,
    namespace: String,
    key: Option<LessSafeKey>,
}

impl SealedStore {
    /// The store in `state_dir`. Without a usable `key` every use of it fails.
    pub fn new(namespace: String, state_dir: &Path, key: Option<&str>) -> Self {
        let key = key
            .and_then(|k| hex_decode(k).ok())
            .map(Zeroizing::new)
            .and_then(|k| UnboundKey::new(&AES_256_GCM, &k).ok())
            .map(LessSafeKey::new);
        SealedStore {
            dir: state_dir.join("secrets"),
            namespace,
            key,
        }
    }

    fn key(&self) -> Result<&LessSafeKey, SecretError> {
        self.key
            .as_ref()
            .ok_or_else(|| SecretError::Unavailable(format!("{KEY_VAR} is not a key")))
    }

    fn label(&self, name: &str) -> String {
        format!("{}:{name}", self.namespace)
    }

    /// Named by a digest: a secret's own name can be longer than a file's.
    fn path(&self, name: &str) -> PathBuf {
        let digest = ring::digest::digest(&ring::digest::SHA256, self.label(name).as_bytes());
        self.dir.join(hex(digest.as_ref()))
    }
}

impl SecretStore for SealedStore {
    fn get(&self, name: &str) -> Result<Option<Zeroizing<Vec<u8>>>, SecretError> {
        let key = self.key()?;
        let Some(file) = fsutil::read_optional(&self.path(name))? else {
            return Ok(None);
        };
        let unsealed = || SecretError::Invalid("a stored secret does not open".into());
        let (nonce, sealed) = file.split_at_checked(NONCE_LEN).ok_or_else(unsealed)?;
        let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| unsealed())?;
        let mut value = Zeroizing::new(sealed.to_vec());
        let len = key
            .open_in_place(nonce, Aad::from(self.label(name)), &mut value)
            .map_err(|_| unsealed())?
            .len();
        value.truncate(len);
        Ok(Some(value))
    }

    fn set(&self, name: &str, value: &[u8]) -> Result<(), SecretError> {
        let key = self.key()?;
        let failed = |_| SecretError::Unavailable("sealing failed".into());
        let mut nonce = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce)
            .map_err(|_| SecretError::Unavailable("no random numbers".into()))?;
        let mut sealed = Zeroizing::new(value.to_vec());
        let tag = key
            .seal_in_place_separate_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(self.label(name)),
                &mut sealed,
            )
            .map_err(failed)?;
        fsutil::ensure_private_dir(&self.dir)?;
        let file = [&nonce[..], &sealed[..], tag.as_ref()].concat();
        Ok(fsutil::write_atomic(&self.path(name), &file)?)
    }

    fn delete(&self, name: &str) -> Result<(), SecretError> {
        self.key()?;
        match std::fs::remove_file(self.path(name)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    fn backend(&self) -> &'static str {
        "android-keystore"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    #[test]
    fn a_secret_opens_only_with_its_key_and_under_its_name() {
        let dir = crate::testutil::TestDir::new("sealed");
        let store = |key| SealedStore::new("default".into(), dir.path(), key);
        let s = store(Some(KEY));
        assert!(s.get("a").unwrap().is_none());
        s.set("a", b"one").unwrap();
        s.set("a", b"a secret").unwrap();
        assert_eq!(s.get("a").unwrap().unwrap().as_slice(), b"a secret");
        let file = std::fs::read(s.path("a")).unwrap();
        assert!(!file.windows(8).any(|w| w == b"a secret"));

        let other = KEY.replace("00", "ff");
        assert!(matches!(
            store(Some(&other)).get("a"),
            Err(SecretError::Invalid(_))
        ));
        std::fs::copy(s.path("a"), s.path("b")).unwrap();
        assert!(matches!(s.get("b"), Err(SecretError::Invalid(_))));
        std::fs::write(s.path("b"), b"short").unwrap();
        assert!(matches!(s.get("b"), Err(SecretError::Invalid(_))));

        let long = "a".repeat(400);
        s.set(&long, b"long").unwrap();
        assert_eq!(s.get(&long).unwrap().unwrap().as_slice(), b"long");

        s.delete("a").unwrap();
        s.delete("a").unwrap();
        assert!(s.get("a").unwrap().is_none());
    }

    /// It may hold what a private collection's enrolment needs; test stores may not.
    #[test]
    fn it_keeps_the_state_of_a_private_enrolment() {
        let dir = crate::testutil::TestDir::new("sealed-private");
        let journal = |s: std::sync::Arc<dyn SecretStore>| {
            crate::approval_journal::RequesterJournal::new(s, [1; 16], [2; 16], [3; 16], 1)
        };
        let store =
            || std::sync::Arc::new(SealedStore::new("default".into(), dir.path(), Some(KEY)));
        journal(store()).unwrap().save(b"synthetic state").unwrap();
        let mut again = journal(store()).unwrap();
        assert_eq!(
            again.load().unwrap().unwrap().as_slice(),
            b"synthetic state"
        );
        assert!(journal(std::sync::Arc::new(crate::secrets::MemoryStore::default())).is_err());
    }

    #[test]
    fn without_a_key_nothing_is_stored() {
        let dir = crate::testutil::TestDir::new("sealed-no-key");
        for key in [None, Some(""), Some("0011"), Some("not hex")] {
            let s = SealedStore::new("default".into(), dir.path(), key);
            assert!(matches!(s.set("a", b"x"), Err(SecretError::Unavailable(_))));
            assert!(matches!(s.get("a"), Err(SecretError::Unavailable(_))));
        }
        assert!(!dir.path().join("secrets").exists());
    }
}
