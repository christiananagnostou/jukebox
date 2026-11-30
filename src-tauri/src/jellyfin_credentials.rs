//! A private token boundary; no plaintext fallback or credential logging.
use super::JellyfinError;
use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;

pub(super) trait CredentialStore: Send + Sync {
    fn load(&self) -> Result<Option<String>, ()>;
    fn save(&self, value: &str) -> Result<(), ()>;
    fn clear(&self) -> Result<(), ()>;
}

#[derive(Default)]
#[cfg(test)]
pub(super) struct MemoryCredentials(pub Mutex<Option<String>>);
#[cfg(test)]
impl CredentialStore for MemoryCredentials {
    fn load(&self) -> Result<Option<String>, ()> {
        Ok(self.0.lock().map_err(|_| ())?.clone())
    }
    fn save(&self, value: &str) -> Result<(), ()> {
        *self.0.lock().map_err(|_| ())? = Some(value.into());
        Ok(())
    }
    fn clear(&self) -> Result<(), ()> {
        *self.0.lock().map_err(|_| ())? = None;
        Ok(())
    }
}

pub(super) struct OsCredentials(pub String);
impl OsCredentials {
    fn entry(&self) -> Result<keyring::Entry, ()> {
        keyring::Entry::new(&self.0, "jellyfin-session").map_err(|_| ())
    }
}
impl CredentialStore for OsCredentials {
    fn load(&self) -> Result<Option<String>, ()> {
        match self.entry()?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(()),
        }
    }
    fn save(&self, value: &str) -> Result<(), ()> {
        self.entry()?.set_password(value).map_err(|_| ())
    }
    fn clear(&self) -> Result<(), ()> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(()),
        }
    }
}

pub(super) async fn access<T: Send + 'static>(
    store: Arc<dyn CredentialStore>,
    action: impl FnOnce(&dyn CredentialStore) -> Result<T, ()> + Send + 'static,
) -> Result<T, JellyfinError> {
    tokio::task::spawn_blocking(move || action(store.as_ref()))
        .await
        .map_err(|_| storage_error())?
        .map_err(|_| storage_error())
}
pub(super) fn storage_error() -> JellyfinError {
    JellyfinError::new(
        "credential_store",
        "Could not access the system credential store. Unlock it and try again.",
    )
}
