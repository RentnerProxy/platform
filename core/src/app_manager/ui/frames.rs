use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use hyper::{
    Response, StatusCode,
    body::Incoming,
    header::{self, HeaderMap},
};
use serde::{Deserialize, Serialize};

use super::{
    Registry,
    frame_tokens::{FrameAssetLease, FrameGrant, FrameKeys, FrameUse},
    header_value, json, json_media_type, protected, read_body_limited,
};

const MAX_FRAME_REQUEST_BYTES: usize = 2 * 1024;
const MAX_FRAME_RESPONSE_BYTES: usize = 3 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MintFrame {
    installation_id: String,
    generation: u64,
    session_id: String,
    expires_at: u64,
    origin: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OpenFrame {
    token: String,
    origin: String,
    #[serde(rename = "use")]
    usage: FrameUse,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameSource<'a> {
    document: &'a str,
    asset_token: String,
    frame_token: String,
}

pub(super) fn now_ms() -> Result<u64, StatusCode> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)
}

pub(super) async fn handle(
    registry: &Registry,
    path: &str,
    headers: &HeaderMap,
    incoming: Incoming,
) -> Result<Response<Body>, StatusCode> {
    if !header_value(headers, header::CONTENT_TYPE.as_str()).is_some_and(json_media_type) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let keys = registry
        .frame_keys
        .as_deref()
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let bytes = read_body_limited(incoming, MAX_FRAME_REQUEST_BYTES).await?;
    if path == "/v1/frames/mint" {
        let request = serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
        return mint(registry, keys, request).await;
    }

    let request: OpenFrame = serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
    let grant = keys
        .open(&request.token, &request.origin, request.usage, now_ms()?)
        .ok_or(StatusCode::NOT_FOUND)?;
    json(&grant, MAX_FRAME_RESPONSE_BYTES)
}

async fn mint(
    registry: &Registry,
    keys: &FrameKeys,
    request: MintFrame,
) -> Result<Response<Body>, StatusCode> {
    let now = now_ms()?;
    if request.expires_at <= now {
        return Err(StatusCode::BAD_REQUEST);
    }
    let entry = registry.entry(&request.installation_id, request.generation)?;
    protected(&entry, async {
        let app = &entry.package.metadata;
        let document = app
            .entrypoint
            .strip_prefix("ui/")
            .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
        let lease = FrameAssetLease::new(now, request.expires_at)
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let grant = FrameGrant {
            app_id: app.app_id.clone(),
            installation_id: app.installation_id.clone(),
            generation: app.generation,
            uid: app.uid,
            document: document.to_owned(),
            session_id: request.session_id,
            expires_at: request.expires_at,
            asset_lease: Some(lease),
        };
        let seal = |usage| {
            keys.seal(&grant, &request.origin, usage)
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
        };
        let source = FrameSource {
            document,
            asset_token: seal(FrameUse::Asset)?,
            frame_token: seal(FrameUse::Rpc)?,
        };
        json(&source, MAX_FRAME_RESPONSE_BYTES)
    })
    .await
}
