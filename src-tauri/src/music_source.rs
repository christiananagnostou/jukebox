use reqwest::Url;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum JellyfinBinding<'a> {
    LegacySession(&'a str),
    VerifiedAccount(&'a str),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct JellyfinItemRef<'a> {
    pub(crate) binding: JellyfinBinding<'a>,
    pub(crate) library: &'a str,
    pub(crate) item: &'a str,
}

impl<'a> JellyfinItemRef<'a> {
    pub(crate) fn parse(id: &'a str) -> Option<Self> {
        let (key, tail) = id.strip_prefix("jf_")?.split_once('_')?;
        let (library, item) = tail.split_once('_')?;
        if !valid_provider_id(library) || !valid_provider_id(item) || !lower_hex(key) {
            return None;
        }
        let binding = match key.len() {
            16 => JellyfinBinding::LegacySession(key),
            32 => JellyfinBinding::VerifiedAccount(key),
            _ => return None,
        };
        Some(Self {
            binding,
            library,
            item,
        })
    }
}

pub(crate) fn valid_legacy_session_key(key: &str) -> bool {
    key.len() == 16 && lower_hex(key)
}

pub(crate) fn valid_provider_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn lower_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(crate) fn jellyfin_account_key(base: &Url, server_id: &str, user_id: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"jukebox:jellyfin:account:v1\0");
    digest.update(base.as_str());
    digest.update(b"\0");
    digest.update(server_id.to_ascii_lowercase());
    digest.update(b"\0");
    digest.update(user_id.to_ascii_lowercase());
    format!("{:x}", digest.finalize())[..32].to_owned()
}
