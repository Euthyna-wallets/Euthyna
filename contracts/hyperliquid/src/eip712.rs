//! The EIP-712 digests eth_account signs for the SDK (`l1_payload`, `user_signed_payload`):
//! keccak256(0x19 0x01 || domainSeparator || hashStruct(message)).

use alloc::string::String;
use alloc::vec::Vec;
use sha3::{Digest, Keccak256};

use crate::{Chain, UserAction};

pub(crate) fn keccak(data: &[u8]) -> [u8; 32] {
    Keccak256::digest(data).into()
}

const DOMAIN_TYPE: &str =
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";

fn domain_separator(name: &str, chain_id: u64) -> [u8; 32] {
    let mut data = Vec::with_capacity(5 * 32);
    data.extend_from_slice(&keccak(DOMAIN_TYPE.as_bytes()));
    data.extend_from_slice(&keccak(name.as_bytes()));
    data.extend_from_slice(&keccak(b"1"));
    data.extend_from_slice(&word(chain_id));
    // verifyingContract: the zero address.
    data.extend_from_slice(&[0u8; 32]);
    keccak(&data)
}

fn word(value: u64) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[24..].copy_from_slice(&value.to_be_bytes());
    out
}

fn digest(domain: [u8; 32], struct_hash: [u8; 32]) -> [u8; 32] {
    let mut data = Vec::with_capacity(66);
    data.extend_from_slice(&[0x19, 0x01]);
    data.extend_from_slice(&domain);
    data.extend_from_slice(&struct_hash);
    keccak(&data)
}

/// The phantom agent of an L1 action: `Agent(string source,bytes32 connectionId)`, `source` "a" on
/// mainnet and "b" on testnet, `connectionId` the action hash; domain `Exchange`, version 1,
/// chain 1337, zero verifying contract.
pub fn l1_digest(action_hash: &[u8; 32], chain: Chain) -> [u8; 32] {
    let source: &[u8] = match chain {
        Chain::Mainnet => b"a",
        Chain::Testnet => b"b",
    };
    let mut data = Vec::with_capacity(3 * 32);
    data.extend_from_slice(&keccak(b"Agent(string source,bytes32 connectionId)"));
    data.extend_from_slice(&keccak(source));
    data.extend_from_slice(action_hash);
    digest(domain_separator("Exchange", 1337), keccak(&data))
}

pub(crate) fn chain_name(chain: Chain) -> &'static str {
    match chain {
        Chain::Mainnet => "Mainnet",
        Chain::Testnet => "Testnet",
    }
}

/// A user-signed action as its own struct, `HyperliquidTransaction:<Name>`, with the field lists
/// of the SDK (`USD_SEND_SIGN_TYPES`, `SPOT_TRANSFER_SIGN_TYPES`, `WITHDRAW_SIGN_TYPES`,
/// `USD_CLASS_TRANSFER_SIGN_TYPES`); domain `HyperliquidSignTransaction`, version 1,
/// `signature_chain_id`, zero verifying contract. Destinations are strings in these structs,
/// written as lowercase hex.
pub fn user_signed_digest(action: &UserAction, chain: Chain, signature_chain_id: u64) -> [u8; 32] {
    let chain = keccak(chain_name(chain).as_bytes());
    let mut data = Vec::with_capacity(6 * 32);
    let type_string: &str = match action {
        UserAction::UsdSend {
            destination,
            amount,
            time,
        } => {
            data.extend_from_slice(&chain);
            data.extend_from_slice(&keccak(address_string(destination).as_bytes()));
            data.extend_from_slice(&keccak(amount.wire().as_bytes()));
            data.extend_from_slice(&word(*time));
            "HyperliquidTransaction:UsdSend(string hyperliquidChain,string destination,string amount,uint64 time)"
        }
        UserAction::SpotSend {
            destination,
            token,
            amount,
            time,
        } => {
            data.extend_from_slice(&chain);
            data.extend_from_slice(&keccak(address_string(destination).as_bytes()));
            data.extend_from_slice(&keccak(token.as_bytes()));
            data.extend_from_slice(&keccak(amount.wire().as_bytes()));
            data.extend_from_slice(&word(*time));
            "HyperliquidTransaction:SpotSend(string hyperliquidChain,string destination,string token,string amount,uint64 time)"
        }
        UserAction::Withdraw {
            destination,
            amount,
            time,
        } => {
            data.extend_from_slice(&chain);
            data.extend_from_slice(&keccak(address_string(destination).as_bytes()));
            data.extend_from_slice(&keccak(amount.wire().as_bytes()));
            data.extend_from_slice(&word(*time));
            "HyperliquidTransaction:Withdraw(string hyperliquidChain,string destination,string amount,uint64 time)"
        }
        UserAction::UsdClassTransfer {
            amount,
            to_perp,
            nonce,
        } => {
            data.extend_from_slice(&chain);
            data.extend_from_slice(&keccak(amount.wire().as_bytes()));
            data.extend_from_slice(&word(u64::from(*to_perp)));
            data.extend_from_slice(&word(*nonce));
            "HyperliquidTransaction:UsdClassTransfer(string hyperliquidChain,string amount,bool toPerp,uint64 nonce)"
        }
    };
    let mut hashed = Vec::with_capacity(32 + data.len());
    hashed.extend_from_slice(&keccak(type_string.as_bytes()));
    hashed.extend_from_slice(&data);
    digest(
        domain_separator("HyperliquidSignTransaction", signature_chain_id),
        keccak(&hashed),
    )
}

fn address_string(address: &[u8; 20]) -> String {
    crate::json::address_hex(address)
}
