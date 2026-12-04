use std::{fmt::Write, io};

use aws_lc_rs::{
    aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey},
    hkdf::{HKDF_SHA256, Prk, Salt},
    hmac::{self, HMAC_SHA256},
    rand::{SecureRandom, SystemRandom},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Url;
use serde::{Deserialize, Deserializer, Serialize};
use zeroize::Zeroizing;

use super::{MAX_GENERATION, package::valid_relative_path, valid_id};

const KEY_SALT: &[u8] = b"rentnerproxy:app-encryption:v1";
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const NONCE_TEXT_LEN: usize = 16;
const MAX_CIPHERTEXT_TEXT_LEN: usize = 1_024;
const MAX_CIPHERTEXT_BYTES: usize = MAX_CIPHERTEXT_TEXT_LEN / 4 * 3;
const MAX_CONTEXT_BYTES: usize = 512;
const ASSET_LEASE_MS: u64 = 5 * 60_000;

#[cfg(test)]
#[path = "../../../tests/private/app_ui_frame_tokens.rs"]
mod tests;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum FrameUse {
    Asset,
    Rpc,
}

impl FrameUse {
    fn purpose(self) -> &'static [u8] {
        match self {
            Self::Asset => b"frame-asset",
            Self::Rpc => b"frame-rpc",
        }
    }

    fn context(self, origin: &str) -> Option<String> {
        let prefix = match self {
            Self::Asset => "app-ui-frame:v2:asset:",
            Self::Rpc => "app-ui-frame:v1:rpc:",
        };
        if origin.len() > MAX_CONTEXT_BYTES - prefix.len() {
            return None;
        }
        let url = Url::parse(origin).ok()?;
        if !matches!(url.scheme(), "http" | "https") || url.origin().ascii_serialization() != origin
        {
            return None;
        }
        Some(format!("{prefix}{origin}"))
    }
}

#[derive(Deserialize, Serialize)]
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct FrameGrant {
    pub(super) app_id: String,
    pub(super) installation_id: String,
    pub(super) generation: u64,
    pub(super) uid: u32,
    pub(super) document: String,
    pub(super) session_id: String,
    pub(super) expires_at: u64,
    #[serde(
        default,
        deserialize_with = "deserialize_asset_lease",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) asset_lease: Option<FrameAssetLease>,
}

impl FrameGrant {
    fn valid_for(&self, use_: FrameUse) -> bool {
        valid_app_id(&self.app_id)
            && valid_id(&self.installation_id)
            && (1..=MAX_GENERATION).contains(&self.generation)
            && (20_000..=59_999).contains(&self.uid)
            && valid_relative_path(&self.document)
            && valid_uuid(&self.session_id)
            && (1..=MAX_SAFE_INTEGER).contains(&self.expires_at)
            && match &self.asset_lease {
                Some(lease) => {
                    valid_uuid(&lease.id) && lease.bootstrap_expires_at <= self.expires_at
                }
                None => matches!(use_, FrameUse::Rpc),
            }
    }
}

#[derive(Deserialize, Serialize)]
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct FrameAssetLease {
    pub(super) id: String,
    pub(super) bootstrap_expires_at: u64,
}

impl FrameAssetLease {
    pub(super) fn new(now_ms: u64, expires_at: u64) -> io::Result<Self> {
        if expires_at <= now_ms || expires_at > MAX_SAFE_INTEGER {
            return Err(invalid_grant());
        }
        let mut bytes = random_bytes::<16>()?;
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        let hex = format!("{:032x}", u128::from_be_bytes(bytes));
        Ok(Self {
            id: format!(
                "{}-{}-{}-{}-{}",
                &hex[..8],
                &hex[8..12],
                &hex[12..16],
                &hex[16..20],
                &hex[20..]
            ),
            bootstrap_expires_at: expires_at.min(now_ms.saturating_add(ASSET_LEASE_MS)),
        })
    }
}

fn deserialize_asset_lease<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<FrameAssetLease>, D::Error> {
    // Omission is allowed for RPC grants; an explicit null is outside the wire schema.
    FrameAssetLease::deserialize(deserializer).map(Some)
}

fn valid_app_id(value: &str) -> bool {
    fn segment(value: &str, max_len: usize) -> bool {
        let bytes = value.as_bytes();
        bytes.len() <= max_len
            && bytes.first().is_some_and(u8::is_ascii_lowercase)
            && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
            && bytes
                .iter()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    }
    value
        .split_once('.')
        .is_some_and(|(namespace, name)| segment(namespace, 32) && segment(name, 64))
}

fn valid_uuid(value: &str) -> bool {
    if matches!(
        value,
        "00000000-0000-0000-0000-000000000000" | "ffffffff-ffff-ffff-ffff-ffffffffffff"
    ) {
        return true;
    }
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => matches!(byte, b'1'..=b'8'),
            19 => matches!(byte, b'8' | b'9' | b'a' | b'b' | b'A' | b'B'),
            _ => byte.is_ascii_hexdigit(),
        })
}

fn random_bytes<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| crypto_unavailable())?;
    Ok(bytes)
}

fn derive_key(root: &Prk, use_: FrameUse) -> io::Result<LessSafeKey> {
    let info = [use_.purpose()];
    let mut bytes = Zeroizing::new([0; 32]);
    root.expand(&info, &AES_256_GCM)
        .and_then(|output| output.fill(bytes.as_mut()))
        .map_err(|_| crypto_unavailable())?;
    UnboundKey::new(&AES_256_GCM, bytes.as_ref())
        .map(LessSafeKey::new)
        .map_err(|_| crypto_unavailable())
}

fn crypto_unavailable() -> io::Error {
    io::Error::other("App UI frame encryption is unavailable")
}

fn invalid_grant() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "Invalid app UI frame grant")
}

pub(super) struct FrameKeys {
    asset: LessSafeKey,
    rpc: LessSafeKey,
    call_idempotency: hmac::Key,
}

impl FrameKeys {
    pub(super) fn from_root(root: &[u8; 32]) -> io::Result<Self> {
        let call_idempotency = hmac::Key::new(HMAC_SHA256, root);
        let root = Salt::new(HKDF_SHA256, KEY_SALT).extract(root);
        Ok(Self {
            asset: derive_key(&root, FrameUse::Asset)?,
            rpc: derive_key(&root, FrameUse::Rpc)?,
            call_idempotency,
        })
    }

    pub(super) fn scope_call_idempotency(&self, scope: &[u8]) -> String {
        let tag = hmac::sign(&self.call_idempotency, scope);
        let mut encoded = String::with_capacity(2 * tag.as_ref().len());
        for byte in tag.as_ref() {
            write!(encoded, "{byte:02x}").expect("writing to String cannot fail");
        }
        encoded
    }

    fn key(&self, use_: FrameUse) -> &LessSafeKey {
        match use_ {
            FrameUse::Asset => &self.asset,
            FrameUse::Rpc => &self.rpc,
        }
    }

    pub(super) fn seal(
        &self,
        grant: &FrameGrant,
        origin: &str,
        use_: FrameUse,
    ) -> io::Result<String> {
        if !grant.valid_for(use_) {
            return Err(invalid_grant());
        }
        let context = use_.context(origin).ok_or_else(invalid_grant)?;
        let ciphertext = serde_json::to_vec(grant).map_err(|_| invalid_grant())?;
        if ciphertext.len() > MAX_CIPHERTEXT_BYTES - AES_256_GCM.tag_len() {
            return Err(invalid_grant());
        }

        self.seal_payload(ciphertext, &context, use_, random_bytes::<NONCE_LEN>()?)
    }

    fn seal_payload(
        &self,
        mut ciphertext: Vec<u8>,
        context: &str,
        use_: FrameUse,
        nonce: [u8; NONCE_LEN],
    ) -> io::Result<String> {
        self.key(use_)
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(context.as_bytes()),
                &mut ciphertext,
            )
            .map_err(|_| crypto_unavailable())?;
        Ok(format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(nonce),
            URL_SAFE_NO_PAD.encode(ciphertext)
        ))
    }

    pub(super) fn open(
        &self,
        token: &str,
        origin: &str,
        use_: FrameUse,
        now_ms: u64,
    ) -> Option<FrameGrant> {
        if token.len() > NONCE_TEXT_LEN + 1 + MAX_CIPHERTEXT_TEXT_LEN {
            return None;
        }
        let (nonce, ciphertext) = token.split_once('.')?;
        if nonce.len() != NONCE_TEXT_LEN
            || !(22..=MAX_CIPHERTEXT_TEXT_LEN).contains(&ciphertext.len())
        {
            return None;
        }
        let nonce = URL_SAFE_NO_PAD.decode(nonce).ok()?.try_into().ok()?;
        let mut ciphertext = URL_SAFE_NO_PAD.decode(ciphertext).ok()?;
        if ciphertext.len() <= AES_256_GCM.tag_len() {
            return None;
        }
        let context = use_.context(origin)?;
        let plaintext = self
            .key(use_)
            .open_in_place(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(context.as_bytes()),
                &mut ciphertext,
            )
            .ok()?;
        let grant = serde_json::from_slice::<FrameGrant>(plaintext).ok()?;
        (grant.expires_at > now_ms && grant.valid_for(use_)).then_some(grant)
    }
}
