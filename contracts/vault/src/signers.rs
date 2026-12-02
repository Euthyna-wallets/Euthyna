//! Who may sign for a multisig vault, as an owner or a guardian: a NEAR key, an EVM wallet
//! (MetaMask, Rabby, a Ledger through them), a Solana wallet (Phantom) or a passkey. Every
//! signature is checked here, on chain; the relayer only pays the gas.
//!
//! Each kind signs the same 32-byte challenge, in the form its wallet shows:
//! - NEAR: a NEP-413 message (`signMessage`), recipient this vault, nonce the challenge;
//! - EVM: EIP-712 typed data (`eth_signTypedData_v4`), domain `Euthyna` version `1`, type
//!   `VaultApproval(string vault,string action,bytes32 challenge)`; `v` is 27 or 28 and `s` low;
//! - Solana: a text message (`signMessage`), [`solana_message`];
//! - passkey: a WebAuthn assertion whose challenge is the challenge (base64url), from its
//!   relying party (an https origin on it), the user present and verified, `s` low.
//!
//! The text a wallet shows (`message`) is the vault's own (audit A-04): derived from what is
//! approved (`owner_action_text`, `owner_veto_text`, `recovery_text`), it is what the vault checks
//! the signature against, whatever text the approval carries (none, or that one); an owner's
//! challenge covers it too, for a passkey, which shows no text.
//!
//! No NEAR account is made from an address: the vault keeps the address (or key) only.
//!
//! Stored as a NEAR public key is (a length, then a tag and the key's bytes), and a NEAR key is
//! stored exactly as before (tag 0, the ed25519 curve): owners, guardians and queued changes saved
//! before this read the same.
use crate::*;
use near_sdk::base64::Engine;
use near_sdk::base64::engine::general_purpose::URL_SAFE_NO_PAD;
use near_sdk::borsh::{BorshDeserialize, BorshSerialize};

/// NEP-413: 2^31 + 413, before the payload.
const NEP413_TAG: u32 = 2_147_484_061;
const TAG_NEAR: u8 = 0;
const TAG_EVM: u8 = 0x10;
const TAG_SOLANA: u8 = 0x11;
const TAG_PASSKEY: u8 = 0x12;
const TAG_APP_PASSKEY: u8 = 0x13;
const MAX_MESSAGE_BYTES: usize = 1_024;
const MAX_RP_ID_BYTES: usize = 253;
/// The longest text the vault derives for an approval.
pub const MAX_TEXT_BYTES: usize = 16_384;
/// The first line of what a Solana wallet signs.
pub const SOLANA_HEADER: &str = "euthyna:vault-approval:v1";
pub const EIP712_NAME: &str = "Euthyna";
pub const EIP712_VERSION: &str = "1";
const EIP712_DOMAIN_TYPE: &str = "EIP712Domain(string name,string version)";
const EIP712_APPROVAL_TYPE: &str = "VaultApproval(string vault,string action,bytes32 challenge)";
/// User present and user verified, in the authenticator data's flags.
const FLAG_UP: u8 = 0x01;
const FLAG_UV: u8 = 0x04;

/// One signer. In JSON, a string: `ed25519:<base58>` (NEAR), `evm:0x<40 hex>`,
/// `solana:<base58>`, `passkey:<relying party id>:<base64url, SEC1 compressed P-256 key>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Signer {
    Near([u8; 32]),
    Evm([u8; 20]),
    Solana([u8; 32]),
    Passkey {
        key: [u8; 33],
        rp_id: String,
    },
    /// A passkey that also signs from a native Android app (version 15): Android gives the app's
    /// signing certificate as the origin (`android:apk-key-hash:<base64url sha256>`), not an https
    /// origin. `android` is that sha256; an https origin on the relying party passes as well, so
    /// the same synced passkey signs on iOS and on the web.
    AppPasskey {
        key: [u8; 33],
        rp_id: String,
        android: [u8; 32],
    },
}

/// One signer's signature over a challenge.
#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct Approval {
    pub public_key: Signer,
    /// What the wallet showed with the challenge: the NEP-413 message, the EIP-712 `action`, the
    /// end of the Solana text. Empty for a passkey.
    pub message: String,
    /// ed25519: 64 bytes. EVM: 65, `r || s || v`. Passkey: 64, `r || s`, low-S.
    pub signature: Base64VecU8,
    /// A passkey's assertion: the authenticator data and the exact client data JSON.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authenticator_data: Option<Base64VecU8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_data_json: Option<Base64VecU8>,
}

fn valid_rp_id(rp_id: &str) -> bool {
    !rp_id.is_empty()
        && rp_id.len() <= MAX_RP_ID_BYTES
        && rp_id.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

impl Signer {
    fn to_bytes(&self) -> Vec<u8> {
        match self {
            Signer::Near(key) => [&[TAG_NEAR][..], key].concat(),
            Signer::Evm(address) => [&[TAG_EVM][..], address].concat(),
            Signer::Solana(key) => [&[TAG_SOLANA][..], key].concat(),
            Signer::Passkey { key, rp_id } => [&[TAG_PASSKEY][..], key, rp_id.as_bytes()].concat(),
            Signer::AppPasskey {
                key,
                rp_id,
                android,
            } => [&[TAG_APP_PASSKEY][..], key, android, rp_id.as_bytes()].concat(),
        }
    }

    fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let (tag, rest) = bytes.split_first()?;
        match *tag {
            TAG_NEAR => Some(Signer::Near(rest.try_into().ok()?)),
            TAG_EVM => Some(Signer::Evm(rest.try_into().ok()?)),
            TAG_SOLANA => Some(Signer::Solana(rest.try_into().ok()?)),
            TAG_PASSKEY if rest.len() > 33 => {
                let key: [u8; 33] = rest[..33].try_into().ok()?;
                let rp_id = String::from_utf8(rest[33..].to_vec()).ok()?;
                (matches!(key[0], 2 | 3) && valid_rp_id(&rp_id))
                    .then_some(Signer::Passkey { key, rp_id })
            }
            TAG_APP_PASSKEY if rest.len() > 65 => {
                let key: [u8; 33] = rest[..33].try_into().ok()?;
                let android: [u8; 32] = rest[33..65].try_into().ok()?;
                let rp_id = String::from_utf8(rest[65..].to_vec()).ok()?;
                (matches!(key[0], 2 | 3) && valid_rp_id(&rp_id)).then_some(Signer::AppPasskey {
                    key,
                    rp_id,
                    android,
                })
            }
            _ => None,
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        let (kind, value) = text.split_once(':')?;
        match kind {
            "ed25519" => Some(Signer::Near(base58_32(value)?)),
            "solana" => Some(Signer::Solana(base58_32(value)?)),
            "evm" => {
                let hex_part = value.strip_prefix("0x")?;
                (hex_part.len() == 40)
                    .then(|| hex::decode(hex_part).ok())
                    .flatten()
                    .and_then(|bytes| bytes.try_into().ok())
                    .map(Signer::Evm)
            }
            "passkey" => {
                let (rp_id, key) = value.rsplit_once(':')?;
                let key: [u8; 33] = URL_SAFE_NO_PAD.decode(key).ok()?.try_into().ok()?;
                (matches!(key[0], 2 | 3) && valid_rp_id(rp_id)).then(|| Signer::Passkey {
                    key,
                    rp_id: rp_id.to_owned(),
                })
            }
            // `passkey-android:<relying party id>:<key>:<base64url sha256 of the app's certificate>`
            "passkey-android" => {
                let (rest, android) = value.rsplit_once(':')?;
                let (rp_id, key) = rest.rsplit_once(':')?;
                let key: [u8; 33] = URL_SAFE_NO_PAD.decode(key).ok()?.try_into().ok()?;
                let android: [u8; 32] = URL_SAFE_NO_PAD.decode(android).ok()?.try_into().ok()?;
                (matches!(key[0], 2 | 3) && valid_rp_id(rp_id)).then(|| Signer::AppPasskey {
                    key,
                    rp_id: rp_id.to_owned(),
                    android,
                })
            }
            _ => None,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Signer::Near(_) => "near",
            Signer::Evm(_) => "evm",
            Signer::Solana(_) => "solana",
            Signer::Passkey { .. } | Signer::AppPasskey { .. } => "passkey",
        }
    }

    /// Panics unless `approval` is this signer's valid signature of `challenge` for `vault`, with
    /// the vault's own `text` as what the wallet showed (audit A-04). The approval carries no text
    /// or that one.
    pub(crate) fn verify_text(
        &self,
        approval: &Approval,
        text: &str,
        challenge: [u8; 32],
        vault: &str,
    ) {
        require!(text.len() <= MAX_TEXT_BYTES, "ERR_TEXT_TOO_LONG");
        require!(
            approval.message.is_empty() || approval.message == text,
            "ERR_TEXT"
        );
        let mut signed = approval.clone();
        signed.message = text.to_owned();
        self.check(&signed, challenge, vault);
    }

    fn check(&self, approval: &Approval, challenge: [u8; 32], vault: &str) {
        let signature = &approval.signature.0;
        let ok = match self {
            Signer::Near(key) => {
                let signature: [u8; 64] = fixed(signature);
                env::ed25519_verify(
                    &signature,
                    nep413_hash(&approval.message, challenge, vault),
                    key,
                )
            }
            Signer::Solana(key) => {
                let signature: [u8; 64] = fixed(signature);
                env::ed25519_verify(
                    &signature,
                    solana_message(vault, &challenge, &approval.message).as_bytes(),
                    key,
                )
            }
            Signer::Evm(address) => {
                let signature: [u8; 65] = fixed(signature);
                let v = signature[64];
                require!(v == 27 || v == 28, "ERR_SIGNATURE");
                let digest = eip712_digest(vault, &approval.message, &challenge);
                env::ecrecover(&digest, &signature[..64], v - 27, true)
                    .is_some_and(|public| env::keccak256_array(public)[12..] == address[..])
            }
            Signer::Passkey { key, rp_id } => {
                let signature: [u8; 64] = fixed(signature);
                verify_passkey(approval, &signature, key, rp_id, None, &challenge)
            }
            Signer::AppPasskey {
                key,
                rp_id,
                android,
            } => {
                let signature: [u8; 64] = fixed(signature);
                verify_passkey(approval, &signature, key, rp_id, Some(android), &challenge)
            }
        };
        require!(ok, "ERR_SIGNATURE");
    }
}

fn fixed<const N: usize>(bytes: &[u8]) -> [u8; N] {
    bytes
        .try_into()
        .unwrap_or_else(|_| env::panic_str("ERR_SIGNATURE"))
}

fn base58_32(value: &str) -> Option<[u8; 32]> {
    bs58::decode(value).into_vec().ok()?.try_into().ok()
}

fn verify_passkey(
    approval: &Approval,
    signature: &[u8; 64],
    key: &[u8; 33],
    rp_id: &str,
    android: Option<&[u8; 32]>,
    challenge: &[u8; 32],
) -> bool {
    let (Some(data), Some(client_json)) =
        (&approval.authenticator_data, &approval.client_data_json)
    else {
        env::panic_str("ERR_ASSERTION")
    };
    let (data, client_json) = (&data.0, &client_json.0);
    require!(
        data.len() >= 37
            && data.len() <= MAX_MESSAGE_BYTES
            && client_json.len() <= MAX_MESSAGE_BYTES,
        "ERR_ASSERTION"
    );
    require!(
        data[..32] == env::sha256_array(rp_id.as_bytes()),
        "ERR_RELYING_PARTY"
    );
    require!(
        data[32] & FLAG_UP != 0 && data[32] & FLAG_UV != 0,
        "ERR_USER_NOT_VERIFIED"
    );
    #[derive(near_sdk::serde::Deserialize)]
    #[serde(crate = "near_sdk::serde")]
    struct ClientData {
        #[serde(rename = "type")]
        kind: String,
        challenge: String,
        origin: String,
        #[serde(rename = "crossOrigin", default)]
        cross_origin: bool,
    }
    let client: ClientData = near_sdk::serde_json::from_slice(client_json)
        .unwrap_or_else(|_| env::panic_str("ERR_CLIENT_DATA"));
    require!(client.kind == "webauthn.get", "ERR_CLIENT_DATA");
    require!(
        client.challenge == URL_SAFE_NO_PAD.encode(challenge),
        "ERR_CHALLENGE"
    );
    let from_app = android.is_some_and(|hash| {
        client.origin == format!("android:apk-key-hash:{}", URL_SAFE_NO_PAD.encode(hash))
    });
    require!(
        !client.cross_origin && (from_app || origin_on(&client.origin, rp_id)),
        "ERR_ORIGIN"
    );
    require!(env::p256_signature_is_low_s(signature), "ERR_SIGNATURE");
    let mut signed = data.clone();
    signed.extend_from_slice(&env::sha256_array(client_json));
    env::p256_verify(signature, &env::sha256_array(&signed), key)
}

/// An https origin, without a port, on the relying party or one of its subdomains.
fn origin_on(origin: &str, rp_id: &str) -> bool {
    origin.strip_prefix("https://").is_some_and(|host| {
        host == rp_id
            || (host.len() > rp_id.len() + 1
                && host.ends_with(rp_id)
                && host.as_bytes()[host.len() - rp_id.len() - 1] == b'.'
                && host.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.'
                }))
    })
}

#[derive(BorshSerialize)]
#[borsh(crate = "near_sdk::borsh")]
struct Nep413Payload<'a> {
    message: &'a str,
    nonce: [u8; 32],
    recipient: &'a str,
    callback_url: Option<String>,
}

/// The hash of a NEP-413 message, as a wallet signs it.
pub(crate) fn nep413_hash(message: &str, nonce: [u8; 32], recipient: &str) -> [u8; 32] {
    let payload = Nep413Payload {
        message,
        nonce,
        recipient,
        callback_url: None,
    };
    let mut bytes = NEP413_TAG.to_le_bytes().to_vec();
    bytes.extend(borsh::to_vec(&payload).unwrap());
    env::sha256_array(&bytes)
}

/// What a Solana wallet signs: the header, the vault, the challenge (hex), a blank line, the text.
pub fn solana_message(vault: &str, challenge: &[u8; 32], message: &str) -> String {
    format!(
        "{SOLANA_HEADER}\nvault: {vault}\nchallenge: {}\n\n{message}",
        hex::encode(challenge)
    )
}

/// The EIP-712 digest an EVM wallet signs.
pub(crate) fn eip712_digest(vault: &str, action: &str, challenge: &[u8; 32]) -> [u8; 32] {
    let keccak = env::keccak256_array;
    let domain = [
        keccak(EIP712_DOMAIN_TYPE.as_bytes()),
        keccak(EIP712_NAME.as_bytes()),
        keccak(EIP712_VERSION.as_bytes()),
    ]
    .concat();
    let domain = keccak(&domain);
    let message = [
        keccak(EIP712_APPROVAL_TYPE.as_bytes()),
        keccak(vault.as_bytes()),
        keccak(action.as_bytes()),
        *challenge,
    ]
    .concat();
    let message = keccak(&message);
    keccak(&[&[0x19, 0x01][..], &domain, &message].concat())
}

impl BorshSerialize for Signer {
    fn serialize<W: std::io::Write>(&self, writer: &mut W) -> std::io::Result<()> {
        BorshSerialize::serialize(&self.to_bytes(), writer)
    }
}

impl BorshDeserialize for Signer {
    fn deserialize_reader<R: std::io::Read>(reader: &mut R) -> std::io::Result<Self> {
        let bytes = <Vec<u8> as BorshDeserialize>::deserialize_reader(reader)?;
        Signer::from_bytes(&bytes)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "signer"))
    }
}

impl std::fmt::Display for Signer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Signer::Near(key) => write!(f, "ed25519:{}", bs58::encode(key).into_string()),
            Signer::Solana(key) => write!(f, "solana:{}", bs58::encode(key).into_string()),
            Signer::Evm(address) => write!(f, "evm:0x{}", hex::encode(address)),
            Signer::Passkey { key, rp_id } => {
                write!(f, "passkey:{rp_id}:{}", URL_SAFE_NO_PAD.encode(key))
            }
            Signer::AppPasskey {
                key,
                rp_id,
                android,
            } => write!(
                f,
                "passkey-android:{rp_id}:{}:{}",
                URL_SAFE_NO_PAD.encode(key),
                URL_SAFE_NO_PAD.encode(android)
            ),
        }
    }
}

impl near_sdk::serde::Serialize for Signer {
    fn serialize<S: near_sdk::serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

impl<'de> near_sdk::serde::Deserialize<'de> for Signer {
    fn deserialize<D: near_sdk::serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Self, D::Error> {
        let text = <String as near_sdk::serde::Deserialize>::deserialize(deserializer)?;
        Signer::parse(&text).ok_or_else(|| near_sdk::serde::de::Error::custom("ERR_SIGNER"))
    }
}

/// Its Borsh form is a NEAR public key's: bytes, with their length.
#[cfg(not(target_arch = "wasm32"))]
impl near_sdk::borsh::BorshSchema for Signer {
    fn declaration() -> near_sdk::borsh::schema::Declaration {
        <Vec<u8> as near_sdk::borsh::BorshSchema>::declaration()
    }
    fn add_definitions_recursively(
        definitions: &mut std::collections::BTreeMap<
            near_sdk::borsh::schema::Declaration,
            near_sdk::borsh::schema::Definition,
        >,
    ) {
        <Vec<u8> as near_sdk::borsh::BorshSchema>::add_definitions_recursively(definitions);
    }
}

impl schemars::JsonSchema for Signer {
    fn schema_name() -> String {
        "Signer".to_owned()
    }
    fn json_schema(generator: &mut schemars::r#gen::SchemaGenerator) -> schemars::schema::Schema {
        String::json_schema(generator)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_near_key_is_stored_as_a_near_public_key_was() {
        let key: near_sdk::PublicKey = "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp"
            .parse()
            .unwrap();
        let signer = Signer::parse("ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp").unwrap();
        assert_eq!(
            borsh::to_vec(&signer).unwrap(),
            borsh::to_vec(&key).unwrap()
        );
        assert_eq!(
            borsh::from_slice::<Signer>(&borsh::to_vec(&key).unwrap()).unwrap(),
            signer
        );
    }

    #[test]
    fn each_kind_reads_back_as_written() {
        let pk = format!("passkey:euthyna.xyz:{}", URL_SAFE_NO_PAD.encode([2u8; 33]));
        for text in [
            "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp",
            "solana:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp",
            "evm:0x00000000000000000000000000000000000000ab",
            pk.as_str(),
        ] {
            let signer = Signer::parse(text).unwrap();
            assert_eq!(signer.to_string(), text);
            let bytes = borsh::to_vec(&signer).unwrap();
            assert_eq!(borsh::from_slice::<Signer>(&bytes).unwrap(), signer);
        }
        assert_eq!(
            Signer::parse("evm:0x00000000000000000000000000000000000000AB")
                .unwrap()
                .to_string(),
            "evm:0x00000000000000000000000000000000000000ab"
        );
        for bad in [
            "secp256k1:abc",
            "evm:00000000000000000000000000000000000000ab",
            "evm:0x0000",
            "solana:abc",
            &format!("passkey:Euthyna.xyz:{}", URL_SAFE_NO_PAD.encode([2u8; 33])),
            &format!("passkey:euthyna.xyz:{}", URL_SAFE_NO_PAD.encode([4u8; 33])),
            "passkey::AAAA",
        ] {
            assert!(Signer::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn origins_are_https_on_the_relying_party() {
        assert!(origin_on("https://euthyna.xyz", "euthyna.xyz"));
        assert!(origin_on("https://console.euthyna.xyz", "euthyna.xyz"));
        assert!(!origin_on("http://euthyna.xyz", "euthyna.xyz"));
        assert!(!origin_on("https://euthyna.xyz:8443", "euthyna.xyz"));
        assert!(!origin_on("https://evileuthyna.xyz", "euthyna.xyz"));
        assert!(!origin_on("https://euthyna.xyz.evil.com", "euthyna.xyz"));
    }
}
