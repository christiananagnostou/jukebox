//! One verified sign-in scopes pairing, queue reads and transfer resolution.
use super::{JellyfinState, MusicItem, Session};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub(crate) struct TransferAccount {
    pub key: String,
    pub server_id: String,
    pub user_id: String,
    pub grant: tokio_util::sync::CancellationToken,
    session: Session,
}

impl TransferAccount {
    pub(crate) fn listening_id(&self) -> String {
        use sha2::{Digest, Sha256};
        let id = Sha256::digest(format!(
            "listening:{}:{}",
            self.session.account_key(),
            self.session.device_id
        ));
        hex::encode(&id[..16])
    }

    pub(crate) fn source_prefix(&self) -> String {
        self.session.source_id("")
    }

    pub async fn send_pair_challenge(&self, id: &str, invite: &str, nonce: &str) -> Option<()> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "PascalCase")]
        struct Peer {
            id: String,
            user_id: Option<String>,
            client: Option<String>,
        }
        let session = &self.session;
        let super::AccountVerification::Verified(owner) = session.verify_account().await.ok()?
        else {
            return None;
        };
        if owner.server_id.replace('-', "").to_ascii_lowercase() != self.server_id {
            return None;
        }
        let sessions: Vec<Peer> = super::bounded_json(
            session
                .request("Sessions")
                .ok()?
                .query(&[("activeWithinSeconds", "120")]),
            2 * 1024 * 1024,
        )
        .await
        .ok()?;
        let peer = sessions.iter().find(|p| p.id.eq_ignore_ascii_case(id))?;
        if peer.client.as_deref() != Some("Jukebox iOS")
            || peer
                .user_id
                .as_ref()
                .is_none_or(|user| user.replace('-', "").to_ascii_lowercase() != self.user_id)
        {
            return None;
        }
        let request = session
            .request_with_method(reqwest::Method::POST, &format!("Sessions/{id}/Command"))
            .ok()?
            .json(&serde_json::json!({
                "Name": "DisplayMessage",
                "Arguments": {"JukeboxInvite": invite, "JukeboxPair": nonce}
            }));
        super::checked(request.send().await).await.ok()?;
        Some(())
    }
    pub fn item_id<'a>(&self, id: &'a str) -> Option<&'a str> {
        self.session.parse_identity(id).ok().map(|(_, item)| item)
    }

    // Resolve raw IDs against this account's actual music roots. Never accept
    // a URL, library, or a desktop identifier supplied by the other device.
    pub async fn resolve(&self, ids: &[&str]) -> Option<(Vec<String>, u64)> {
        let tracks = self.tracks(ids).await?;
        let duration = tracks.first()?.audio.as_ref()?.duration_ms;
        Some((tracks.iter().map(|t| t.id.clone()).collect(), duration))
    }

    pub async fn tracks(&self, ids: &[&str]) -> Option<Vec<Arc<MusicItem>>> {
        let session = &self.session;
        let mut found = HashMap::new();
        for stream in session.desktop_streams.recent() {
            if let Some(item) = self.item_id(&stream.id) {
                found.insert(item.to_owned(), stream.metadata);
            }
        }
        let missing: Vec<_> = ids
            .iter()
            .copied()
            .filter(|id| !found.contains_key(*id))
            .collect();
        if !missing.is_empty() {
            let roots = JellyfinState::music_roots(session).await.ok()?;
            let roots: Vec<_> = roots.iter().map(String::as_str).collect();
            let tracks = JellyfinState::library_items_by_id::<super::Item>(
                session, &roots, missing, "Audio", false,
            )
            .await
            .ok()?;
            for (root, item) in tracks {
                found.insert(
                    item.id.clone(),
                    Arc::new(super::music_item(session, &root, "tracks", item)),
                );
            }
        }
        if self.grant.is_cancelled() {
            return None;
        }
        ids.iter().map(|id| found.get(*id).cloned()).collect()
    }
}

impl Session {
    pub(super) fn transfer_account(&self) -> Option<TransferAccount> {
        let super::AccountIdentity::Verified(account) = &self.identity else {
            return None;
        };
        // Per-device authorization is checked against the binding by Companion.
        let grant = self.cancel.clone();
        if grant.is_cancelled() {
            return None;
        }
        // Restoring this sign-in keeps the grant. Reconnecting, even as the
        // same user, issues a new namespace and requires fresh phone consent.
        use sha2::{Digest, Sha256};
        let binding = Sha256::digest(format!("devices:{}:{}", account.key, self.namespace));
        Some(TransferAccount {
            key: hex::encode(&binding[..16]),
            server_id: account.server_id.replace('-', "").to_ascii_lowercase(),
            user_id: self.user.replace('-', "").to_ascii_lowercase(),
            grant,
            session: self.clone(),
        })
    }
}

impl JellyfinState {
    pub(crate) async fn transfer_account(&self) -> Option<TransferAccount> {
        self.connection
            .read()
            .await
            .session
            .as_ref()?
            .transfer_account()
    }

    pub(crate) async fn shared_track(
        &self,
        id: &str,
        account: &TransferAccount,
    ) -> Option<Arc<MusicItem>> {
        self.shared_tracks(account, [id])
            .await
            .pop()
            .map(|(_, item)| item)
    }

    // Only the contiguous shared prefix can leave the desktop. Preserve occurrences
    // in order, but look up missing metadata once per leased root, never over HTTP.
    pub(crate) async fn shared_tracks<'a>(
        &self,
        account: &TransferAccount,
        ids: impl IntoIterator<Item = &'a str>,
    ) -> Vec<(&'a str, Arc<MusicItem>)> {
        let session = &account.session;
        let mut order = Vec::new();
        let mut found = HashMap::new();
        let mut missing: HashMap<&str, HashSet<&str>> = HashMap::new();
        for id in ids {
            let Ok((library, item)) = session.parse_identity(id) else {
                break;
            };
            let canonical = session.identity(library, item);
            if let Some(stream) = session.desktop_streams.get(id) {
                if stream.metadata.id != canonical {
                    break;
                }
                found.insert(canonical.clone(), stream.metadata);
            } else {
                missing.entry(library).or_default().insert(item);
            }
            order.push((item, canonical));
        }
        if let Some(catalog) = &self.catalog {
            for (library, wanted) in missing {
                if Self::require_catalog_lease(session, library).await.is_err() {
                    continue;
                }
                let source = session.source_id(library);
                let Ok(rows) = catalog.playlist_tracks(&[&source], &wanted, true).await else {
                    continue;
                };
                if Self::require_catalog_lease(session, library).await.is_err() {
                    continue;
                }
                for row in rows.into_values() {
                    if let Some(song) = row.song.filter(|song| song.id == row.id) {
                        found.entry(row.id).or_insert_with(|| Arc::new(song));
                    }
                }
            }
        }
        if account.grant.is_cancelled() {
            return Vec::new();
        }
        order
            .into_iter()
            .map_while(|(item, id)| Some((item, found.get(&id)?.clone())))
            .collect()
    }
}
