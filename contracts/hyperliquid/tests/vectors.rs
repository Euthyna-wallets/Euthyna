//! Replays `vectors/vectors.json`, computed by Hyperliquid's official Python SDK
//! (`vectors/gen.py`), byte for byte: msgpack, action hash, EIP-712 digests, and the signer the
//! SDK's signatures recover to.

use hyperliquid::{
    Action, Address, Chain, Decimal, Error, L1Action, UserAction, action_hash, signing_digest,
};
use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};
use serde_json::Value;
use sha3::{Digest, Keccak256};

const VECTORS: &str = include_str!("../vectors/vectors.json");

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn bytes(hex_text: &str) -> Vec<u8> {
    hex::decode(hex_text.trim_start_matches("0x")).unwrap()
}

fn address(value: &Value) -> Option<Address> {
    value.as_str().map(|text| bytes(text).try_into().unwrap())
}

/// The address an SDK signature `{r, s, v}` recovers to over `digest`.
fn recover(digest: &[u8; 32], signature: &Value) -> String {
    // to_hex writes r and s as integers, without leading zeros: left-pad each to 64 digits.
    let half = |key: &str| {
        format!(
            "{:0>64}",
            signature[key].as_str().unwrap().trim_start_matches("0x")
        )
    };
    let signature_bytes = hex::decode(half("r") + &half("s")).unwrap();
    let signature_value = Signature::from_slice(&signature_bytes).unwrap();
    let v = signature["v"].as_u64().unwrap();
    let id = RecoveryId::from_byte((v - 27) as u8).unwrap();
    let key = VerifyingKey::recover_from_prehash(digest, &signature_value, id).unwrap();
    let point = key.to_encoded_point(false);
    let hash = Keccak256::digest(&point.as_bytes()[1..]);
    format!("0x{}", hex::encode(&hash[12..]))
}

fn l1(action: &Action) -> &L1Action {
    match action {
        Action::L1(l1) => l1,
        Action::User(_) => panic!("not an L1 action"),
    }
}

#[test]
fn l1_actions_hash_and_sign_as_the_sdk() {
    let vectors = vectors();
    let signer = vectors["signer"].as_str().unwrap();
    let entries = vectors["l1"].as_array().unwrap();
    assert_eq!(entries.len(), 36);
    for entry in entries {
        let name = entry["name"].as_str().unwrap();
        let action = Action::parse(&entry["action"].to_string())
            .unwrap_or_else(|error| panic!("{name}: {error:?}"));
        let l1 = l1(&action);
        assert_eq!(
            hex::encode(l1.msgpack()),
            entry["msgpack"].as_str().unwrap(),
            "{name}: msgpack"
        );
        let vault = address(&entry["vault"]);
        let nonce = entry["nonce"].as_u64().unwrap();
        let expires = entry["expires_after"].as_u64();
        let hash = action_hash(l1, vault.as_ref(), nonce, expires);
        assert_eq!(
            format!("0x{}", hex::encode(hash)),
            entry["action_hash"].as_str().unwrap(),
            "{name}: action hash"
        );
        for (key, chain) in [("mainnet", Chain::Mainnet), ("testnet", Chain::Testnet)] {
            let digest = signing_digest(&action, chain, vault.as_ref(), nonce, expires).unwrap();
            assert_eq!(
                format!("0x{}", hex::encode(digest)),
                entry[key]["digest"].as_str().unwrap(),
                "{name}: {key} digest"
            );
            assert_eq!(
                recover(&digest, &entry[key]["signature"]),
                signer,
                "{name}: {key} signer"
            );
        }
        // What the vault posts is the action the SDK posts.
        let posted: Value = serde_json::from_str(&action.to_json(Chain::Mainnet)).unwrap();
        assert_eq!(posted, entry["action"], "{name}: json");
    }
}

#[test]
fn user_signed_actions_sign_as_the_sdk() {
    let vectors = vectors();
    let signer = vectors["signer"].as_str().unwrap();
    let entries = vectors["user"].as_array().unwrap();
    assert_eq!(entries.len(), 8);
    for entry in entries {
        let name = entry["name"].as_str().unwrap();
        let chain = if entry["mainnet"].as_bool().unwrap() {
            Chain::Mainnet
        } else {
            Chain::Testnet
        };
        let mut request = entry["action"].clone();
        let object = request.as_object_mut().unwrap();
        object.remove("hyperliquidChain");
        object.remove("signatureChainId");
        let action =
            Action::parse(&request.to_string()).unwrap_or_else(|error| panic!("{name}: {error:?}"));
        assert!(matches!(action, Action::User(_)), "{name}");
        let digest = signing_digest(&action, chain, None, 0, None).unwrap();
        assert_eq!(
            format!("0x{}", hex::encode(digest)),
            entry["digest"].as_str().unwrap(),
            "{name}: digest"
        );
        assert_eq!(
            recover(&digest, &entry["signature"]),
            signer,
            "{name}: signer"
        );
        let posted: Value = serde_json::from_str(&action.to_json(chain)).unwrap();
        assert_eq!(posted, entry["action"], "{name}: json");
    }
}

#[test]
fn decimals_are_the_sdk_wire_form_only() {
    for case in vectors()["float_to_wire"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        match case["wire"].as_str() {
            // float_to_wire writes "-0" for -0.0 (its `rounded == "-0"` test never matches);
            // a sign is never accepted here.
            Some("-0") => assert_eq!(
                Decimal::parse("-0"),
                Err(Error::Decimal("ERR_HL_DECIMAL_FORM"))
            ),
            Some(wire) => {
                let decimal = Decimal::parse(wire)
                    .unwrap_or_else(|error| panic!("{input} -> {wire}: {error:?}"));
                assert_eq!(decimal.wire(), wire);
                // Python's repr of the float is not the wire form unless they coincide.
                if input != wire {
                    assert!(Decimal::parse(input).is_err(), "{input} must be refused");
                }
            }
            None => {}
        }
    }
    assert_eq!(Decimal::parse("2100.5").unwrap().scaled(), 210_050_000_000);
    assert_eq!(Decimal::parse("0.00000001").unwrap().scaled(), 1);
    assert_eq!(Decimal::parse("0").unwrap().scaled(), 0);
    for bad in [
        "",
        ".5",
        "5.",
        "05",
        "1.10",
        "+1",
        "1e5",
        "0.000000001",
        "1,5",
        " 1",
        "1 ",
        "０",
    ] {
        assert!(Decimal::parse(bad).is_err(), "{bad:?} must be refused");
    }
    assert_eq!(
        Decimal::parse("0.123456789"),
        Err(Error::Decimal("ERR_HL_DECIMAL_PRECISION"))
    );
    assert_eq!(
        Decimal::parse(&"9".repeat(31)),
        Err(Error::Decimal("ERR_HL_DECIMAL_TOO_LARGE"))
    );
    let largest = format!("{}.99999999", "9".repeat(30));
    assert!(Decimal::parse(&largest).is_ok());
}

const ORDER: &str = r#"{"type":"order","orders":[{"a":0,"b":true,"p":"100000","s":"0.001","r":false,"t":{"limit":{"tif":"Gtc"}}}],"grouping":"na"}"#;

fn refused(input: &str) -> Error {
    Action::parse(input).expect_err(input)
}

#[test]
fn refusals() {
    assert!(Action::parse(ORDER).is_ok());
    assert_eq!(
        refused(
            r#"{"type":"approveAgent","agentAddress":"0x5e9ee1089755c3435139848e47e6635505d5a13a","agentName":"bot","nonce":1}"#
        ),
        Error::AgentWallet
    );
    assert_eq!(
        refused(
            r#"{"type":"vaultTransfer","vaultAddress":"0x5e9ee1089755c3435139848e47e6635505d5a13a","isDeposit":true,"usd":1}"#
        ),
        Error::ActionType
    );
    assert_eq!(
        refused(r#"{"type":"order","type":"cancel","cancels":[{"a":0,"o":1}]}"#),
        Error::Json
    );
    assert_eq!(
        refused(&ORDER.replace(r#""a":0"#, r#""a":0.0"#)),
        Error::Json
    );
    assert_eq!(
        refused(&ORDER.replace(r#""a":0"#, r#""a":-1"#)),
        Error::Json
    );
    assert_eq!(
        refused(&ORDER.replace(r#""p":"100000""#, r#""p":"100000.0""#)),
        Error::Decimal("ERR_HL_DECIMAL_FORM")
    );
    assert_eq!(
        refused(&ORDER.replace(r#""grouping":"na""#, r#""grouping":"na","x":1"#)),
        Error::Field("ERR_HL_UNKNOWN_FIELD")
    );
    assert_eq!(
        refused(&ORDER.replace(r#""r":false"#, r#""r":false,"x":1"#)),
        Error::Field("ERR_HL_UNKNOWN_FIELD")
    );
    assert_eq!(refused(&ORDER.replace(r#""orders":[{"a":0,"b":true,"p":"100000","s":"0.001","r":false,"t":{"limit":{"tif":"Gtc"}}}]"#, r#""orders":[]"#)), Error::Field("orders"));
    assert_eq!(
        refused(&ORDER.replace(
            r#"{"limit":{"tif":"Gtc"}}"#,
            r#"{"limit":{"tif":"Gtc"},"trigger":{"isMarket":true,"triggerPx":"1","tpsl":"tp"}}"#
        )),
        Error::Field("ERR_HL_UNKNOWN_FIELD")
    );
    assert_eq!(
        refused(&ORDER.replace(r#""tif":"Gtc""#, r#""tif":"FrontendMarket""#)),
        Error::Field("tif")
    );
    assert_eq!(
        refused(&ORDER.replace(r#""a":0"#, r#""a":4294967296"#)),
        Error::Field("a")
    );
    assert_eq!(
        refused(&ORDER.replace(r#""grouping":"na""#, r#""grouping":"na","builder":{"b":"0x5e9ee1089755c3435139848e47e6635505d5a13a","f":1,"s":[]}"#)),
        Error::Field("ERR_HL_UNKNOWN_FIELD")
    );
    assert_eq!(
        refused(r#"{"type":"cancel","cancels":[{"a":0,"o":1}],"f":true}"#),
        Error::Field("ERR_HL_UNKNOWN_FIELD")
    );
    assert_eq!(
        refused(r#"{"type":"updateLeverage","asset":0,"isCross":true,"leverage":0}"#),
        Error::Field("leverage")
    );
    let send = r#"{"type":"usdSend","destination":"0x5e9ee1089755c3435139848e47e6635505d5a13a","amount":"1","time":1}"#;
    assert!(Action::parse(send).is_ok());
    // The vault sets the chain fields.
    assert_eq!(
        refused(&send.replace(r#""time":1"#, r#""time":1,"hyperliquidChain":"Mainnet""#)),
        Error::Field("ERR_HL_UNKNOWN_FIELD")
    );
    assert_eq!(
        refused(&send.replace(r#""time":1"#, r#""time":1,"signatureChainId":"0xa4b1""#)),
        Error::Field("ERR_HL_UNKNOWN_FIELD")
    );
    // Checksummed or short addresses are not the form the SDK signs.
    assert_eq!(
        refused(&send.replace(
            "0x5e9ee1089755c3435139848e47e6635505d5a13a",
            "0x5E9ee1089755c3435139848e47e6635505d5a13a"
        )),
        Error::Field("destination")
    );
    assert_eq!(
        refused(&send.replace("0x5e9ee1089755c3435139848e47e6635505d5a13a", "0x5e9ee1")),
        Error::Field("destination")
    );
    assert_eq!(
        refused(
            r#"{"type":"usdClassTransfer","amount":"1 subaccount:0x5e9ee1089755c3435139848e47e6635505d5a13a","toPerp":true,"nonce":1}"#
        ),
        Error::Decimal("ERR_HL_DECIMAL_FORM")
    );
    assert_eq!(
        refused(
            r#"{"type":"spotSend","destination":"0x5e9ee1089755c3435139848e47e6635505d5a13a","token":"PURR","amount":"1","time":1}"#
        ),
        Error::Field("token")
    );
    assert_eq!(refused("not json"), Error::Json);
    assert_eq!(refused("[]"), Error::Field("action"));
    // Hyperliquid takes no expiry on a user-signed action.
    let action = Action::parse(send).unwrap();
    assert_eq!(
        signing_digest(&action, Chain::Mainnet, None, 1, Some(2)),
        Err(Error::Expiry)
    );
}

#[test]
fn fields_a_role_checks() {
    let action = Action::parse(
        r#"{"type":"order","orders":[{"a":4,"b":false,"p":"3456.7","s":"1.25","r":true,"t":{"trigger":{"isMarket":true,"triggerPx":"3400","tpsl":"sl"}},"c":"0x00000000000000000000000000000001"}],"grouping":"normalTpsl"}"#,
    )
    .unwrap();
    let Action::L1(L1Action::Order { orders, .. }) = action else {
        panic!()
    };
    let order = &orders[0];
    assert_eq!(order.asset, 4);
    assert!(!order.is_buy && order.reduce_only);
    // 3456.7 * 1.25 = 4320.875
    assert_eq!(order.notional(), Some(432_087_500_000));
    let send = Action::parse(r#"{"type":"withdraw3","destination":"0x5e9ee1089755c3435139848e47e6635505d5a13a","amount":"10","time":1}"#).unwrap();
    let Action::User(UserAction::Withdraw {
        destination,
        amount,
        ..
    }) = send
    else {
        panic!()
    };
    assert_eq!(
        hex::encode(destination),
        "5e9ee1089755c3435139848e47e6635505d5a13a"
    );
    assert_eq!(amount.scaled(), 1_000_000_000);
}
