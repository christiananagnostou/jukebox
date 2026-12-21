use super::*;
use crate::jellyfin::TransferAccount;

// Older desktops reject new JSON fields but ignore this optional header.
pub(super) fn history_choice(headers: &HeaderMap) -> Result<Option<bool>, StatusCode> {
    let mut values = headers.get_all("x-jukebox-share-rankings").iter();
    match (values.next().map(|v| v.as_bytes()), values.next()) {
        (None, None) => Ok(None),
        (Some(b"true"), None) => Ok(Some(true)),
        (Some(b"false"), None) => Ok(Some(false)),
        _ => Err(StatusCode::BAD_REQUEST),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChallengeRequest {
    server_id: String,
    user_id: String,
    session_id: String,
}

pub(super) struct Challenge {
    session_id: String,
    expected: [u8; 32],
    pub(super) expires: Instant,
}

impl Pending {
    pub(super) fn active(&self, code: &str) -> bool {
        self.expires > Instant::now() && self.digest == digest(code)
    }
    pub(super) fn verify(&mut self, request: &PairRequest, account: &TransferAccount) -> bool {
        let Some(challenge) = self.challenge.take() else {
            return false;
        };
        self.binding == account.key
            && request.controls
            && !account.grant.is_cancelled()
            && request.server_id.as_ref() == Some(&account.server_id)
            && request.user_id.as_ref() == Some(&account.user_id)
            && request.session_id.as_ref() == Some(&challenge.session_id)
            && challenge.expires > Instant::now()
            && request
                .proof
                .as_deref()
                .is_some_and(|proof| proof.len() == 64 && digest(proof) == challenge.expected)
    }
}

pub(super) async fn challenge(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<StatusCode, StatusCode> {
    let code = bearer(&headers)?;
    if !state
        .pending
        .lock()
        .await
        .as_ref()
        .is_some_and(|p| p.active(code))
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let request: ChallengeRequest =
        serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let denied = StatusCode::FORBIDDEN;
    let account = state.jellyfin.transfer_account().await.ok_or(denied)?;
    if request.server_id != account.server_id
        || request.user_id != account.user_id
        || request.session_id.len() != 32
        || !request.session_id.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err(denied);
    }
    let nonce = random_hex::<32>().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let invite = hex::encode(&digest(&format!("jukebox-pair-v1:{code}"))[..16]);
    let expected = digest(&hex::encode(digest(&format!(
        "jukebox-proof-v1:{code}:{nonce}"
    ))));
    {
        let mut pending = state.pending.lock().await;
        let pending = pending
            .as_mut()
            .filter(|p| p.active(code))
            .ok_or(StatusCode::UNAUTHORIZED)?;
        if pending.binding != account.key {
            return Err(denied);
        }
        if pending
            .challenge
            .as_ref()
            .is_some_and(|c| c.expires > Instant::now())
        {
            return Err(StatusCode::CONFLICT);
        }
        pending.challenge = Some(Challenge {
            session_id: request.session_id.clone(),
            expected,
            expires: Instant::now() + Duration::from_secs(20),
        });
    }

    // The nonce goes only to a server-verified session. Possession of the QR
    // link and user IDs alone is never sufficient to claim the grant.
    let delivered = tokio::select! {
        _=account.grant.cancelled()=>false,
        result=tokio::time::timeout(Duration::from_secs(8),account.send_pair_challenge(&request.session_id,&invite,&nonce))=>matches!(result,Ok(Some(()))),
    };
    let mut pending = state.pending.lock().await;
    let pending = pending
        .as_mut()
        .filter(|p| p.active(code))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if pending
        .challenge
        .as_ref()
        .is_none_or(|c| c.expected != expected)
    {
        return Err(denied);
    }
    if !delivered || account.grant.is_cancelled() {
        pending.challenge = None;
        return Err(denied);
    }
    Ok(StatusCode::NO_CONTENT)
}
