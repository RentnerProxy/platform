use base64::Engine as _;
use serde_json::{Value, json};

use super::{
    AES_256_GCM, ASSET_LEASE_MS, FrameAssetLease, FrameGrant, FrameKeys, FrameUse,
    MAX_CIPHERTEXT_BYTES, MAX_GENERATION, MAX_SAFE_INTEGER, URL_SAFE_NO_PAD, valid_uuid,
};

const NOW: u64 = 1_760_000_000_000;
const ASSET_ORIGIN: &str = "https://xn--bcher-kva.example:8443";
const RPC_ORIGIN: &str = "https://[2001:db8::1]:8443";
// Node WebCrypto and Node hkdfSync/createCipheriv independently produced these vectors.
const ASSET_TOKEN: &str = concat!(
    "AAECAwQFBgcICQoL.jDLtv8gpdGjVEm-wS2REdqLNdsGCUpzwHxhTi0xewA1pEZ_8uoJQfQZQPVue8sweobY6r26-BU0L",
    "s6ybJbzIzcWGvX-FDZ-Wie9sp1_7zoFUsqTTHOx2RzGG_GF9SOTxxs9ZMUSQb_RhqbfglMTVqwPjhZ9-rxqfL9KJozhqn",
    "E6mxGjixiP40VFmpQUun-pcxYi2a8XMn-OZ69ZrjIbXjCI2wNww6C_n40Sgbi0D1SsSLvktuWEpqNvjafplggonwD2b",
    "THXCLbAhLevRa1a0a5rhd5BO0OQe8QZ_n5XDZpAndpZSUDbc8fAwA01LKltiOmKYReyQRiBSzei9k5SPBk3O4zzljHDuz",
    "PmLcj7_VcLjYy4FS0MYXgVG8McbnK4pvz83uvZK5oNEr18kbqJXkSxmoF3sV-w",
);
const RPC_TOKEN: &str = concat!(
    "EBESExQVFhcYGRob.oIZP4r9qdqBV3k5t1YxtT3nzH0S0jrH8rAkeux_5T9V9yWsb0mSYV6lqbT2YbYIKMYqEnUcod1S",
    "fsGy9x_1q-Ya5KdoJcFB4dro1kGgKOb-8-YYU5aAxFZY4p-S7Fhc6NuqtuPSjldHnu6OW1VCOEQAj0tEf-CwR2UIKQGjSM",
    "RjcJELZAtZfUbiTu6s14JlszCXDnHoCiqatoDq9J3r7RJou9W4jRy2Sb6u_L1Ms1wY_PnuXxjAgoCFN4dKOQn8SdzaNSE",
    "j3Gdn4Ut5TcHalEEvFeTfst6OX96SbePmJhsYcsdtytEIQf51Y_JlpIN0bOQd1YhWKVFxG08auxHzNQj0uslypCO3casWq",
    "dKM5uPa00SMXRyTtokPj7BcvEEcWsJYZaQLsMy8TNcoQ2RP50j6_FYt5HaU",
);

fn keys() -> FrameKeys {
    let root = std::array::from_fn(|index| u8::try_from(index).expect("index fits the test key"));
    FrameKeys::from_root(&root).expect("derive fixture keys")
}

fn grant() -> FrameGrant {
    FrameGrant {
        app_id: "rentnerproxy.greeting".into(),
        installation_id: "greeting_app-1".into(),
        generation: 7,
        uid: 20_001,
        document: "pages/index.html".into(),
        session_id: "01900000-0000-7000-8000-000000000011".into(),
        expires_at: NOW + 3_600_000,
        asset_lease: Some(FrameAssetLease {
            id: "90d731bb-2651-4bb5-b420-db020a68f703".into(),
            bootstrap_expires_at: NOW + ASSET_LEASE_MS,
        }),
    }
}

#[test]
fn both_uses_match_independent_webcrypto_vectors_in_both_directions() {
    let keys = keys();
    let grant = grant();
    for (use_, origin, token, nonce) in [
        (
            FrameUse::Asset,
            ASSET_ORIGIN,
            ASSET_TOKEN,
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        ),
        (
            FrameUse::Rpc,
            RPC_ORIGIN,
            RPC_TOKEN,
            [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
        ),
    ] {
        assert_eq!(keys.open(token, origin, use_, NOW).as_ref(), Some(&grant));
        let context = use_.context(origin).expect("canonical origin");
        let plaintext = serde_json::to_vec(&grant).expect("serialize fixture grant");
        assert_eq!(
            keys.seal_payload(plaintext, &context, use_, nonce).unwrap(),
            token
        );
    }
}

#[test]
fn generated_tokens_use_fresh_nonces_and_bind_purpose_origin_root_and_expiry() {
    let keys = keys();
    let grant = grant();
    let origin = "http://127.0.0.1:3000";
    let first = keys.seal(&grant, origin, FrameUse::Asset).unwrap();
    let second = keys.seal(&grant, origin, FrameUse::Asset).unwrap();
    assert_ne!(
        first.split_once('.').unwrap().0,
        second.split_once('.').unwrap().0
    );
    assert_eq!(
        keys.open(&first, origin, FrameUse::Asset, NOW).as_ref(),
        Some(&grant)
    );
    for (origin, use_, now) in [
        (origin, FrameUse::Rpc, NOW),
        ("http://127.0.0.1:3001", FrameUse::Asset, NOW),
        (origin, FrameUse::Asset, grant.expires_at),
    ] {
        assert!(keys.open(&first, origin, use_, now).is_none());
    }
    let different = FrameKeys::from_root(&[0x5a; 32]).unwrap();
    assert!(
        different
            .open(&first, origin, FrameUse::Asset, NOW)
            .is_none()
    );
}

#[test]
fn rejects_nonnormalized_origins_and_invalid_wire_encoding() {
    let keys = keys();
    let grant = grant();
    for origin in [
        "https://example.test/",
        "https://example.test:443",
        "https://example.test/main",
        "https://example.test?test",
        "https://example.test#test",
        "https://user@example.test",
        "https://bücher.example:8443",
        "https://[0:0:0:0:0:0:0:1]",
        "file://example.test",
        "null",
    ] {
        assert!(keys.seal(&grant, origin, FrameUse::Asset).is_err());
    }
    let (nonce, text) = ASSET_TOKEN.split_once('.').unwrap();
    let mut ciphertext = URL_SAFE_NO_PAD.decode(text).unwrap();
    ciphertext[0] ^= 1;
    assert!(text.ends_with('w'));
    for token in [
        format!("{nonce}=.{text}"),
        format!("{nonce}.{text}="),
        format!("{nonce}.{}x", &text[..text.len() - 1]),
        format!("{nonce}.{}", URL_SAFE_NO_PAD.encode(ciphertext)),
        format!("{nonce}.{text}."),
        format!("{nonce}.{}", "A".repeat(21)),
    ] {
        assert!(
            keys.open(&token, ASSET_ORIGIN, FrameUse::Asset, NOW)
                .is_none()
        );
    }
}

#[test]
fn ciphertext_read_limit_matches_the_bun_transport() {
    let keys = keys();
    let use_ = FrameUse::Asset;
    let context = use_.context(ASSET_ORIGIN).unwrap();
    let payload_limit = MAX_CIPHERTEXT_BYTES - AES_256_GCM.tag_len();
    let mut candidate = serde_json::to_vec(&grant()).unwrap();
    candidate.resize(payload_limit, b' ');
    let valid = keys
        .seal_payload(candidate.clone(), &context, use_, [4; 12])
        .unwrap();
    assert_eq!(valid.split_once('.').unwrap().1.len(), 1_024);
    assert_eq!(keys.open(&valid, ASSET_ORIGIN, use_, NOW), Some(grant()));
    candidate.push(b' ');
    let too_large = keys
        .seal_payload(candidate, &context, use_, [5; 12])
        .unwrap();
    assert!(keys.open(&too_large, ASSET_ORIGIN, use_, NOW).is_none());
}

#[test]
fn authenticated_grants_still_require_valid_strict_claims() {
    let keys = keys();
    let use_ = FrameUse::Rpc;
    let context = use_.context(RPC_ORIGIN).unwrap();
    let valid = serde_json::to_value(grant()).unwrap();
    let invalid_fields = [
        ("appId", json!("invalid.identifier-")),
        ("installationId", json!("Uppercase")),
        ("generation", json!(0)),
        ("generation", json!(MAX_GENERATION + 1)),
        ("uid", json!(19_999)),
        ("uid", json!(60_000)),
        ("document", json!("../index.html")),
        ("document", json!("a".repeat(241))),
        ("sessionId", json!("01900000-0000-7000-0000-000000000011")),
        ("expiresAt", json!(MAX_SAFE_INTEGER + 1)),
        ("assetLease", Value::Null),
        (
            "assetLease",
            json!({"id": "90d731bb-2651-4bb5-b420-db020a68f703", "bootstrapExpiresAt": NOW + 3_600_001}),
        ),
        ("unknownField", json!(true)),
    ];
    for (index, (field, value)) in invalid_fields.into_iter().enumerate() {
        let mut candidate = valid.clone();
        candidate[field] = value;
        let nonce = [u8::try_from(index).unwrap(); 12];
        let token = keys
            .seal_payload(
                serde_json::to_vec(&candidate).unwrap(),
                &context,
                use_,
                nonce,
            )
            .unwrap();
        assert!(
            keys.open(&token, RPC_ORIGIN, use_, NOW).is_none(),
            "{field}"
        );
    }

    let duplicate = serde_json::to_string(&valid)
        .unwrap()
        .replacen('{', "{\"uid\":20001,", 1);
    let token = keys
        .seal_payload(duplicate.into_bytes(), &context, use_, [0xfe; 12])
        .unwrap();
    assert!(keys.open(&token, RPC_ORIGIN, use_, NOW).is_none());
}

#[test]
fn the_asset_lease_is_required_for_asset_use_and_limited_by_the_session() {
    let keys = keys();
    let mut grant = grant();
    grant.asset_lease = None;
    assert!(keys.seal(&grant, ASSET_ORIGIN, FrameUse::Asset).is_err());
    let token = keys.seal(&grant, RPC_ORIGIN, FrameUse::Rpc).unwrap();
    assert_eq!(
        keys.open(&token, RPC_ORIGIN, FrameUse::Rpc, NOW),
        Some(grant)
    );

    let short = FrameAssetLease::new(NOW, NOW + 100).unwrap();
    let long = FrameAssetLease::new(NOW, NOW + ASSET_LEASE_MS + 1).unwrap();
    assert!(valid_uuid(&short.id) && short.id.as_bytes()[14] == b'4');
    assert!(valid_uuid(&long.id) && long.id.as_bytes()[14] == b'4');
    assert_ne!(short.id, long.id);
    assert_eq!(short.bootstrap_expires_at, NOW + 100);
    assert_eq!(long.bootstrap_expires_at, NOW + ASSET_LEASE_MS);
    assert!(FrameAssetLease::new(NOW, NOW).is_err());
}
