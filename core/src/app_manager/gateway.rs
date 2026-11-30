use super::{bad, journal::Slot};
use crate::app_ipc::{filesystem::bridge_authorization, gateway::send_to_peer};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Request, StatusCode,
    header::{self, HeaderValue},
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{
    io,
    path::{Path, PathBuf},
    time::Duration,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::time::{Instant, timeout};

#[derive(Clone)]
pub(super) struct Gateway {
    authorization: HeaderValue,
    socket: PathBuf,
    uid: u32,
}

pub(super) fn identity(id: &str, slot: &Slot) -> Value {
    json!({"appId":slot.app_id,"installationId":id,"generation":slot.generation,"uid":slot.uid})
}

pub(super) fn lease(identity: &Value) -> io::Result<(Value, Instant)> {
    let issued = Instant::now();
    let now = OffsetDateTime::now_utc();
    let expiry = (now + time::Duration::seconds(90))
        .replace_nanosecond(0)
        .map_err(io::Error::other)?;
    let timestamp = expiry.format(&Rfc3339).map_err(io::Error::other)?;
    let prefix = timestamp
        .strip_suffix('Z')
        .ok_or_else(|| bad("Invalid lease clock"))?;
    Ok((
        json!({"identity":identity,"leaseExpiresAt":format!("{prefix}.000Z")}),
        issued + (expiry - now).unsigned_abs(),
    ))
}

impl Gateway {
    pub fn open() -> io::Result<Self> {
        let token = std::env::var_os(crate::config::CONTROLLER_TOKEN_FILE_ENV)
            .ok_or_else(|| bad("Missing controller token file"))?;
        Ok(Self {
            authorization: bridge_authorization(Path::new(&token))?,
            socket: "/run/rentnerproxy/app-api/web.sock".into(),
            uid: 10002,
        })
    }
    #[cfg(test)]
    pub(super) fn fixture(socket: PathBuf, uid: u32) -> Self {
        Self {
            authorization: HeaderValue::from_static("Bearer fixture"),
            socket,
            uid,
        }
    }
    pub async fn post(&self, action: &'static str, body: Value) -> io::Result<()> {
        self.request(action, body, StatusCode::NO_CONTENT)
            .await
            .map(drop)
    }

    pub(super) async fn query<T: DeserializeOwned>(
        &self,
        action: &'static str,
        body: Value,
    ) -> io::Result<T> {
        let bytes = self.request(action, body, StatusCode::OK).await?;
        serde_json::from_slice(&bytes).map_err(io::Error::from)
    }

    async fn request(
        &self,
        action: &'static str,
        body: Value,
        expected: StatusCode,
    ) -> io::Result<Bytes> {
        timeout(Duration::from_secs(6), async {
            let request = Request::post(format!("/internal/v1/app-generations/{action}"))
                .header(header::HOST, "localhost")
                .header(header::CONNECTION, "close")
                .header(header::AUTHORIZATION, &self.authorization)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from(serde_json::to_vec(&body)?)))
                .map_err(io::Error::other)?;
            let (response, _connection) = send_to_peer(&self.socket, self.uid, request).await?;
            if response.status() != expected {
                let status = response.status();
                let kind = if status.is_server_error()
                    || matches!(
                        status,
                        StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS
                    ) {
                    io::ErrorKind::WouldBlock
                } else if status == StatusCode::CONFLICT
                    && matches!(
                        action,
                        "workers-stopped" | "removable" | "abort-handoffs" | "purge-data"
                    )
                {
                    io::ErrorKind::ResourceBusy
                } else {
                    io::ErrorKind::PermissionDenied
                };
                return Err(io::Error::new(
                    kind,
                    format!(
                        "Generation {action} rejected ({})",
                        response.status().as_u16()
                    ),
                ));
            }
            if expected == StatusCode::NO_CONTENT {
                return Ok(Bytes::new());
            }
            Limited::new(response.into_body(), 4096)
                .collect()
                .await
                .map(|body| body.to_bytes())
                .map_err(io::Error::other)
        })
        .await?
    }
}
