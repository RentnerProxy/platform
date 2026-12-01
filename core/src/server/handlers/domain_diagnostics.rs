use super::{no_store_json, no_store_status_json};
use crate::{
    runtime::domain_diagnostics::{Error, Request},
    server::{AppState, error::ApiError},
};
use axum::{body::Bytes, extract::rejection::BytesRejection, http::StatusCode, response::Response};

fn invalid_input() -> Response {
    no_store_status_json(
        StatusCode::UNPROCESSABLE_ENTITY,
        serde_json::json!({"error":"invalid_input"}),
    )
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct AppUpstream {
    address: String,
}

pub(in crate::server) async fn validate_app_upstream(
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let Ok(body) = body else {
        return invalid_input();
    };
    let Ok(request) = serde_json::from_slice::<AppUpstream>(&body) else {
        return invalid_input();
    };
    match crate::runtime::domain_diagnostics::validate_app_upstream(&request.address).await {
        Some(allowed) => no_store_json(serde_json::json!({ "allowed": allowed })),
        None => no_store_status_json(
            StatusCode::SERVICE_UNAVAILABLE,
            serde_json::json!({"error":"runtime_unavailable"}),
        ),
    }
}
pub(in crate::server) async fn diagnose(
    state: AppState,
    body: std::result::Result<Bytes, BytesRejection>,
) -> std::result::Result<Response, ApiError> {
    let Ok(body) = body else {
        return Ok(invalid_input());
    };
    if body.len() > 4096 {
        return Ok(invalid_input());
    }
    let request: Request = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Ok(invalid_input()),
    };
    match state.runtime.diagnose_domain(request).await {
        Ok(result) => Ok(no_store_json(result)),
        Err(Error::InvalidInput) => Ok(invalid_input()),
        Err(Error::Busy) => Err(ApiError::busy()),
        Err(Error::RateLimited) => Err(ApiError::rate_limited()),
        Err(Error::Unavailable) => Err(ApiError::runtime_unavailable()),
    }
}
