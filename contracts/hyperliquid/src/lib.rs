//! HyperCore actions as the vault signs them.
//!
//! The vault never signs a hash an agent hands it. It reads the action the agent asks for,
//! field by field ([`Action::parse`]), lets its roles check those fields, then computes what
//! Hyperliquid verifies itself:
//!
//! - an L1 action (trading: `order`, `cancel`, `updateLeverage`) is hashed as the official SDK
//!   hashes it ([`action_hash`]: msgpack of the action, the nonce, the vault marker, the expiry),
//!   and that hash is signed as the EIP-712 "phantom agent" of domain `Exchange`, chain 1337
//!   ([`l1_digest`]);
//! - a user-signed action (moving funds: `usdSend`, `spotSend`, `withdraw3`, `usdClassTransfer`)
//!   is signed as its own EIP-712 struct, domain `HyperliquidSignTransaction`
//!   ([`user_signed_digest`]).
//!
//! The reference is Hyperliquid's official Python SDK (hyperliquid-python-sdk 0.24.1,
//! `hyperliquid/utils/signing.py` and `exchange.py`) and the exchange endpoint documentation
//! (hyperliquid.gitbook.io, for-developers/api/exchange-endpoint). `vectors/vectors.json` is what
//! that SDK computes; the tests replay it byte for byte.
//!
//! What is refused, by design:
//!
//! - `approveAgent`: an API ("agent") wallet trades for the account with no role in between. The
//!   vault signs each action itself instead.
//! - any other action type, any field this crate does not know, a duplicated key, a number that is
//!   not a plain non-negative integer, and a decimal that is not in the SDK's wire form
//!   (`float_to_wire`: no sign, no exponent, no trailing zero, at most 8 decimals). Nothing is
//!   normalised or guessed: the agent sends the exact form or nothing is signed.
//! - `hyperliquidChain` and `signatureChainId` from the agent: the vault sets them.
//! - sub-accounts in `usdClassTransfer` (`"<amount> subaccount:<address>"`), sub-builders in a
//!   builder fee, and the cancel `f` flag: not supported yet.

#![cfg_attr(not(test), no_std)]

extern crate alloc;

mod decimal;
mod eip712;
mod json;
mod msgpack;

use alloc::string::String;
use alloc::vec::Vec;

pub use decimal::Decimal;
pub use eip712::{l1_digest, user_signed_digest};

/// A 20-byte EVM address.
pub type Address = [u8; 20];

/// What the SDK signs user-signed actions with (`"0x66eee"`, Arbitrum Sepolia's id). The
/// environment is `hyperliquidChain`; this id is only the wallet's signing domain.
pub const SIGNATURE_CHAIN_ID: u64 = 0x66eee;

/// The Hyperliquid environment: `source` "a" or "b" in an L1 signature, `hyperliquidChain` in a
/// user-signed one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Chain {
    Mainnet,
    Testnet,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tif {
    Alo,
    Ioc,
    Gtc,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tpsl {
    Tp,
    Sl,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OrderType {
    Limit {
        tif: Tif,
    },
    Trigger {
        trigger_px: Decimal,
        is_market: bool,
        tpsl: Tpsl,
    },
}

/// One order of an `order` action (`OrderWire` in the SDK).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Order {
    /// Perps: the index in `meta.universe`; spot: 10000 + the index in `spotMeta.universe`.
    pub asset: u32,
    pub is_buy: bool,
    pub price: Decimal,
    pub size: Decimal,
    pub reduce_only: bool,
    pub order_type: OrderType,
    /// A client order id, 128 bits.
    pub cloid: Option<[u8; 16]>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Grouping {
    Na,
    NormalTpsl,
    PositionTpsl,
}

/// A builder fee: `b` the recipient, `f` the fee in tenths of a basis point.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Builder {
    pub address: Address,
    pub fee: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cancel {
    pub asset: u32,
    pub oid: u64,
}

/// Trading actions, signed through the phantom agent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum L1Action {
    Order {
        orders: Vec<Order>,
        grouping: Grouping,
        builder: Option<Builder>,
    },
    Cancel {
        cancels: Vec<Cancel>,
    },
    UpdateLeverage {
        asset: u32,
        is_cross: bool,
        leverage: u32,
    },
}

/// Fund movements, each signed as its own EIP-712 struct.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UserAction {
    UsdSend {
        destination: Address,
        amount: Decimal,
        time: u64,
    },
    /// `token` is `NAME:0x<token id>`, as `spotMeta` names it.
    SpotSend {
        destination: Address,
        token: String,
        amount: Decimal,
        time: u64,
    },
    /// `withdraw3`: USDC out of Hyperliquid, to `destination` on Arbitrum.
    Withdraw {
        destination: Address,
        amount: Decimal,
        time: u64,
    },
    /// Between the account's spot and perp balances.
    UsdClassTransfer {
        amount: Decimal,
        to_perp: bool,
        nonce: u64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    L1(L1Action),
    User(UserAction),
}

/// Why an action was refused. Each is a stable code a caller can show or match on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    /// Not JSON, a duplicated key, a float, a negative number or a value of the wrong kind.
    Json,
    /// `approveAgent`: refused by design, the vault signs each action itself.
    AgentWallet,
    /// An action type this crate does not sign.
    ActionType,
    /// A field missing, unknown, or with a value outside what is accepted.
    Field(&'static str),
    /// A decimal not in the SDK's wire form, or too large.
    Decimal(&'static str),
    /// An `expiresAfter` on a user-signed action, which Hyperliquid does not support.
    Expiry,
}

impl Action {
    /// Reads an action as an agent sends it: the JSON of Hyperliquid's exchange endpoint `action`,
    /// without `hyperliquidChain` and `signatureChainId`.
    pub fn parse(input: &str) -> Result<Action, Error> {
        json::parse_action(input)
    }

    /// The action as Hyperliquid's exchange endpoint takes it, with the chain fields set for a
    /// user-signed action. Keys are in the order the SDK writes them.
    pub fn to_json(&self, chain: Chain) -> String {
        json::write_action(self, chain)
    }
}

impl L1Action {
    /// The msgpack bytes the SDK hashes (`msgpack.packb(action)`).
    pub fn msgpack(&self) -> Vec<u8> {
        msgpack::action(self)
    }
}

/// `action_hash` of the SDK: keccak256 of the action's msgpack, the nonce (u64, big-endian), then
/// `0x00`, or `0x01` and the vault or sub-account address, then, with an expiry, `0x00` and the
/// expiry (u64, big-endian).
pub fn action_hash(
    action: &L1Action,
    vault: Option<&Address>,
    nonce: u64,
    expires_after: Option<u64>,
) -> [u8; 32] {
    let mut data = action.msgpack();
    data.extend_from_slice(&nonce.to_be_bytes());
    match vault {
        None => data.push(0),
        Some(address) => {
            data.push(1);
            data.extend_from_slice(address);
        }
    }
    if let Some(expiry) = expires_after {
        data.push(0);
        data.extend_from_slice(&expiry.to_be_bytes());
    }
    eip712::keccak(&data)
}

/// The digest the vault's EVM key signs for `action`, for either kind of action. An expiry on a
/// user-signed action is refused.
pub fn signing_digest(
    action: &Action,
    chain: Chain,
    vault: Option<&Address>,
    nonce: u64,
    expires_after: Option<u64>,
) -> Result<[u8; 32], Error> {
    match action {
        Action::L1(l1) => Ok(l1_digest(
            &action_hash(l1, vault, nonce, expires_after),
            chain,
        )),
        Action::User(user) => {
            if expires_after.is_some() {
                return Err(Error::Expiry);
            }
            Ok(user_signed_digest(user, chain, SIGNATURE_CHAIN_ID))
        }
    }
}

impl Order {
    /// Price times size, in units of 10^-8 of the quote currency, rounded up: what a role's
    /// notional limit compares to. `None` past u128.
    pub fn notional(&self) -> Option<u128> {
        let product = self.price.scaled().checked_mul(self.size.scaled())?;
        Some(product.div_ceil(decimal::SCALE))
    }
}
