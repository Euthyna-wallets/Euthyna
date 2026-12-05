//! EIP-712 signatures an agent asks for under its role: a Permit2 approval (Uniswap and most
//! aggregators) or a CoW Protocol order, on an EVM chain, from the account's EVM address.
//!
//! The agent gives the message's fields, never a hash: the vault writes the EIP-712 message itself
//! (the domain and the struct, from the published type strings), checks it against the role, charges
//! the role's budget for the token, and has NEAR MPC sign the digest with the account's EVM key.
//! Nothing it signs can be another message. A CoW order always pays the account (receiver zero, which
//! CoW reads as the signer); a Permit2 approval goes only to the spenders the role lists, for a
//! bounded amount and time. Nothing on NEAR sees the order filled or the approval used: the budget is
//! spent when the vault signs.
//!
//! Domains: Permit2, `EIP712Domain(string name,uint256 chainId,address verifyingContract)` named
//! "Permit2" at 0x000000000022D473030F116dDEE9F6B43aC78BA3 on every chain (Uniswap/permit2,
//! `EIP712.sol`); CoW, `"Gnosis Protocol"` version `"v2"` at GPv2Settlement
//! 0x9008D19f58AAbD9eD0D60971565AA8510560ab41 (docs.cow.fi, reference/contracts/core).
use crate::*;
use near_sdk::borsh::{BorshDeserialize, BorshSerialize};

const KEY_PERMISSION: &[u8] = b"td:p:";
const KEY_OPERATION: &[u8] = b"td:o:";
const KEY_LIVE: &[u8] = b"td:l:";
/// Operations MPC never signed: their budget was given back, they are never signed later.
const KEY_FAILED: &[u8] = b"td:f:";
/// The CoW `appData` hashes a role's orders may carry (version 14). Absent: any.
const KEY_APP_DATA: &[u8] = b"td:a:";
/// The worst price a role's CoW orders may accept, per pair (version 15). Absent: any.
const KEY_MIN_PRICES: &[u8] = b"td:m:";
/// The latest cancellations the vault signed (newest last, at most 32): the worker sends them to CoW.
const KEY_CANCELLATIONS: &[u8] = b"td:c";
/// Signatures one agent may hold unexpired at once.
pub const MAX_LIVE_SIGNATURES: usize = 64;
/// Chains one `revoke_typed_data` cancels on (one MPC signature each).
pub const MAX_CANCELLATION_CHAINS: usize = 2;
const CANCELLATIONS_TYPE: &str = "OrderCancellations(bytes[] orderUids)";
const MAX_TOKENS: usize = 32;
const MAX_SPENDERS: usize = 8;

pub const PERMIT2: [u8; 20] = [
    0x00, 0x00, 0x00, 0x00, 0x00, 0x22, 0xd4, 0x73, 0x03, 0x0f, 0x11, 0x6d, 0xde, 0xe9, 0xf6, 0xb4,
    0x3a, 0xc7, 0x8b, 0xa3,
];
pub const COW_SETTLEMENT: [u8; 20] = [
    0x90, 0x08, 0xd1, 0x9f, 0x58, 0xaa, 0xbd, 0x9e, 0xd0, 0xd6, 0x09, 0x71, 0x56, 0x5a, 0xa8, 0x51,
    0x05, 0x60, 0xab, 0x41,
];

/// A token the role may approve or sell, and the budget its amounts are charged to.
#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct TypedToken {
    pub token: [u8; 20],
    pub allowance: AllowanceKey,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct TypedDataPermission {
    /// The EVM chains the role may sign on.
    pub chain_ids: Vec<u64>,
    /// Tokens the role may approve through Permit2 or sell on CoW, each with its budget.
    pub tokens: Vec<TypedToken>,
    /// Permit2 approvals: to these spenders only (empty: no approval).
    pub permit2_spenders: Vec<[u8; 20]>,
    /// CoW orders: the tokens the role may buy (empty: no order).
    pub cow_buy_tokens: Vec<[u8; 20]>,
    /// The longest an approval, a signature or an order may run, in seconds.
    pub max_duration_secs: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub enum CowKind {
    Sell,
    Buy,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub enum TypedIntent {
    /// Permit2 `PermitSingle` (AllowanceTransfer): `spender` may move `amount` of `token` until
    /// `expiration`; the signature is good until `sig_deadline`.
    Permit2Single {
        chain_id: u64,
        token: [u8; 20],
        amount: U128,
        expiration: u64,
        nonce: u64,
        spender: [u8; 20],
        sig_deadline: u64,
    },
    /// A CoW Protocol order, paid to the account. `sell_amount` (and the fee) is charged.
    CowOrder {
        chain_id: u64,
        sell_token: [u8; 20],
        buy_token: [u8; 20],
        sell_amount: U128,
        buy_amount: U128,
        valid_to: u32,
        app_data: [u8; 32],
        fee_amount: U128,
        kind: CowKind,
        partially_fillable: bool,
    },
    /// Written by the vault only, never asked by an agent: CoW's off-chain cancellation of the
    /// account's orders (`OrderCancellations(bytes[] orderUids)`, @cowprotocol/contracts
    /// `CANCELLATIONS_TYPE_FIELDS`), each uid the order's digest, the account's address and its
    /// `validTo` (56 bytes).
    CowCancellation {
        chain_id: u64,
        order_uids: Vec<Vec<u8>>,
    },
}

/// An EIP-712 message of a known type the owners ask the account to sign (version 14, audit F4):
/// the vault writes its hashes itself, and the owners' wallets show it in words
/// (`known_typed_data_text`), instead of two hashes.
#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub enum KnownTypedData {
    Permit2Single {
        chain_id: u64,
        token: [u8; 20],
        amount: U128,
        expiration: u64,
        nonce: u64,
        spender: [u8; 20],
        sig_deadline: u64,
    },
    CowOrder {
        chain_id: u64,
        sell_token: [u8; 20],
        buy_token: [u8; 20],
        sell_amount: U128,
        buy_amount: U128,
        valid_to: u32,
        app_data: [u8; 32],
        fee_amount: U128,
        kind: CowKind,
        partially_fillable: bool,
    },
    /// EIP-2612 `Permit` of a token whose domain is (name, version, chainId, verifyingContract).
    Permit {
        chain_id: u64,
        token: [u8; 20],
        name: String,
        version: String,
        spender: [u8; 20],
        value: U128,
        nonce: U128,
        deadline: U128,
    },
}

const EIP2612_DOMAIN_TYPE: &str =
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const EIP2612_PERMIT_TYPE: &str =
    "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)";

fn hex_of(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

/// What an owner reads for a known message: every field that decides what it allows.
pub fn known_typed_data_text(message: &KnownTypedData) -> String {
    match message {
        KnownTypedData::Permit2Single {
            chain_id,
            token,
            amount,
            expiration,
            nonce,
            spender,
            sig_deadline,
        } => format!(
            "Sign a Permit2 approval on chain {chain_id}: {} may move {} of token {} until {expiration}; signature valid until {sig_deadline}; nonce {nonce}",
            hex_of(spender),
            amount.0,
            hex_of(token)
        ),
        KnownTypedData::CowOrder {
            chain_id,
            sell_token,
            buy_token,
            sell_amount,
            buy_amount,
            valid_to,
            app_data,
            fee_amount,
            kind,
            partially_fillable,
        } => format!(
            "Sign a CoW order on chain {chain_id}: {} order, sell {} of {} for {} of {}, fee {}, paid to the account, valid until {valid_to}, appData {}, {}",
            match kind {
                CowKind::Sell => "sell",
                CowKind::Buy => "buy",
            },
            sell_amount.0,
            hex_of(sell_token),
            buy_amount.0,
            hex_of(buy_token),
            fee_amount.0,
            hex_of(app_data),
            if *partially_fillable {
                "partially fillable"
            } else {
                "fill or kill"
            }
        ),
        KnownTypedData::Permit {
            chain_id,
            token,
            name,
            version,
            spender,
            value,
            nonce,
            deadline,
        } => format!(
            "Sign an EIP-2612 permit on chain {chain_id}: {} may spend {} of token {} ({name} version {version}) until {}; nonce {}",
            hex_of(spender),
            value.0,
            hex_of(token),
            deadline.0,
            nonce.0
        ),
    }
}

/// The domain separator and struct hash of a known message, signed by `account`.
pub(crate) fn known_hashes(
    message: &KnownTypedData,
    account: &[u8; 20],
) -> (u64, [u8; 32], [u8; 32]) {
    match message {
        KnownTypedData::Permit2Single {
            chain_id,
            token,
            amount,
            expiration,
            nonce,
            spender,
            sig_deadline,
        } => {
            let (domain, structure) = hashes(&TypedIntent::Permit2Single {
                chain_id: *chain_id,
                token: *token,
                amount: *amount,
                expiration: *expiration,
                nonce: *nonce,
                spender: *spender,
                sig_deadline: *sig_deadline,
            });
            (*chain_id, domain, structure)
        }
        KnownTypedData::CowOrder {
            chain_id,
            sell_token,
            buy_token,
            sell_amount,
            buy_amount,
            valid_to,
            app_data,
            fee_amount,
            kind,
            partially_fillable,
        } => {
            let (domain, structure) = hashes(&TypedIntent::CowOrder {
                chain_id: *chain_id,
                sell_token: *sell_token,
                buy_token: *buy_token,
                sell_amount: *sell_amount,
                buy_amount: *buy_amount,
                valid_to: *valid_to,
                app_data: *app_data,
                fee_amount: *fee_amount,
                kind: kind.clone(),
                partially_fillable: *partially_fillable,
            });
            (*chain_id, domain, structure)
        }
        KnownTypedData::Permit {
            chain_id,
            token,
            name,
            version,
            spender,
            value,
            nonce,
            deadline,
        } => {
            let domain = hash_words(&[
                keccak(EIP2612_DOMAIN_TYPE.as_bytes()),
                keccak(name.as_bytes()),
                keccak(version.as_bytes()),
                word_u64(*chain_id),
                word_address(token),
            ]);
            let structure = hash_words(&[
                keccak(EIP2612_PERMIT_TYPE.as_bytes()),
                word_address(account),
                word_address(spender),
                word_u128(value.0),
                word_u128(nonce.0),
                word_u128(deadline.0),
            ]);
            (*chain_id, domain, structure)
        }
    }
}

type TokenSpender = ([u8; 20], [u8; 20]);

/// The fees of the transactions a hard revocation sends on one chain.
#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct RevocationFee {
    pub chain_id: u64,
    pub max_fee_per_gas: U128,
    pub max_priority_fee_per_gas: U128,
}

const INVALIDATE_GAS: u128 = 80_000;
const LOCKDOWN_BASE_GAS: u128 = 50_000;
const LOCKDOWN_PAIR_GAS: u128 = 30_000;

fn selector(signature: &str) -> [u8; 4] {
    let hash = env::keccak256_array(signature.as_bytes());
    [hash[0], hash[1], hash[2], hash[3]]
}

/// `GPv2Settlement.invalidateOrder(bytes orderUid)`, ABI-encoded.
pub(crate) fn invalidate_order_calldata(uid: &[u8]) -> Vec<u8> {
    let mut data = selector("invalidateOrder(bytes)").to_vec();
    data.extend_from_slice(&word_u64(32));
    data.extend_from_slice(&word_u64(uid.len() as u64));
    let mut padded = uid.to_vec();
    padded.resize(uid.len().div_ceil(32) * 32, 0);
    data.extend_from_slice(&padded);
    data
}

/// `Permit2.lockdown((address token, address spender)[])`, ABI-encoded.
pub(crate) fn lockdown_calldata(pairs: &[([u8; 20], [u8; 20])]) -> Vec<u8> {
    let mut data = selector("lockdown((address,address)[])").to_vec();
    data.extend_from_slice(&word_u64(32));
    data.extend_from_slice(&word_u64(pairs.len() as u64));
    for (token, spender) in pairs {
        data.extend_from_slice(&word_address(token));
        data.extend_from_slice(&word_address(spender));
    }
    data
}

/// A signature an agent obtained that may still be used: kept until it expires, so that the owners
/// can revoke it (audit 2026-12-02, F3), and bounded per agent.
#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct LiveSignature {
    pub op_id: OperationId,
    /// Seconds: an order's `validTo`, an approval's `expiration`.
    pub valid_until: u64,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct TypedDataAgentRequest {
    pub intent: TypedIntent,
    pub reference: String,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct TypedSignature {
    pub r: [u8; 32],
    pub s: [u8; 32],
    pub v: u8,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct TypedDataOperation {
    pub op_id: OperationId,
    pub member: AccountId,
    pub role: String,
    pub intent: TypedIntent,
    pub digest: [u8; 32],
    pub consumptions: Vec<AllowanceConsumption>,
    /// `r ‖ s ‖ v`, s in the lower half, as EVM verifiers take it.
    pub signature: Option<TypedSignature>,
    pub created_at_ns: U64,
}

fn read<T: BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key).map(|bytes| T::try_from_slice(&bytes).expect("ERR_CORRUPT_STATE"))
}
fn write<T: BorshSerialize>(key: &[u8], value: &T) {
    env::storage_write(key, &borsh::to_vec(value).expect("ERR_SERIALIZE"));
}
fn key(prefix: &[u8], suffix: &[u8]) -> Vec<u8> {
    [prefix, suffix].concat()
}
pub(crate) fn permission_of(role: &str) -> Option<TypedDataPermission> {
    read(&key(KEY_PERMISSION, role.as_bytes()))
}
pub(crate) fn set_permission(role: &str, permission: Option<TypedDataPermission>) {
    let k = key(KEY_PERMISSION, role.as_bytes());
    match permission {
        None => {
            env::storage_remove(&k);
        }
        Some(p) => write(&k, &p),
    }
}
/// A CoW order selling `sell_token` for `buy_token` must buy at least `min_buy` for every
/// `per_sell` sold, both in the tokens' base units.
#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct CowMinPrice {
    pub sell_token: [u8; 20],
    pub buy_token: [u8; 20],
    pub min_buy: U128,
    pub per_sell: U128,
}

/// `a * b` as (high, low) 128-bit halves.
fn mul_wide(a: u128, b: u128) -> (u128, u128) {
    const MASK: u128 = u64::MAX as u128;
    let (a1, a0) = (a >> 64, a & MASK);
    let (b1, b0) = (b >> 64, b & MASK);
    let low = a0 * b0;
    let mid1 = a1 * b0;
    let mid2 = a0 * b1;
    let high = a1 * b1;
    let carry = ((low >> 64) + (mid1 & MASK) + (mid2 & MASK)) >> 64;
    (
        high + (mid1 >> 64) + (mid2 >> 64) + carry,
        low.wrapping_add(mid1 << 64).wrapping_add(mid2 << 64),
    )
}

/// Whether an order of `sell` for `buy` is at least as good as the price.
pub(crate) fn price_met(price: &CowMinPrice, sell: u128, buy: u128) -> bool {
    mul_wide(buy, price.per_sell.0) >= mul_wide(sell, price.min_buy.0)
}

pub(crate) fn min_prices_of(role: &str) -> Vec<CowMinPrice> {
    read(&key(KEY_MIN_PRICES, role.as_bytes())).unwrap_or_default()
}
pub(crate) fn set_min_prices(role: &str, prices: Vec<CowMinPrice>) {
    let k = key(KEY_MIN_PRICES, role.as_bytes());
    if prices.is_empty() {
        env::storage_remove(&k);
    } else {
        write(&k, &prices);
    }
}
pub(crate) fn app_data_of(role: &str) -> Vec<[u8; 32]> {
    read(&key(KEY_APP_DATA, role.as_bytes())).unwrap_or_default()
}
pub(crate) fn set_app_data(role: &str, app_data: Vec<[u8; 32]>) {
    let k = key(KEY_APP_DATA, role.as_bytes());
    if app_data.is_empty() {
        env::storage_remove(&k);
    } else {
        write(&k, &app_data);
    }
}
pub(crate) fn validate_permission(permission: &TypedDataPermission) {
    require!(
        !permission.chain_ids.is_empty()
            && permission.chain_ids.len() <= 16
            && permission.tokens.len() <= MAX_TOKENS
            && permission.cow_buy_tokens.len() <= MAX_TOKENS
            && permission.permit2_spenders.len() <= MAX_SPENDERS
            && permission.max_duration_secs > 0
            && permission.max_duration_secs <= 31 * 86_400,
        "ERR_TYPED_PERMISSION"
    );
}

// ---- EIP-712, written by the vault ----

fn word_address(address: &[u8; 20]) -> [u8; 32] {
    let mut word = [0u8; 32];
    word[12..].copy_from_slice(address);
    word
}
fn word_u128(value: u128) -> [u8; 32] {
    let mut word = [0u8; 32];
    word[16..].copy_from_slice(&value.to_be_bytes());
    word
}
fn word_u64(value: u64) -> [u8; 32] {
    word_u128(u128::from(value))
}
fn keccak(bytes: &[u8]) -> [u8; 32] {
    env::keccak256_array(bytes)
}
fn hash_words(words: &[[u8; 32]]) -> [u8; 32] {
    keccak(&words.concat())
}

const PERMIT2_DOMAIN_TYPE: &str =
    "EIP712Domain(string name,uint256 chainId,address verifyingContract)";
const COW_DOMAIN_TYPE: &str =
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const PERMIT_DETAILS_TYPE: &str =
    "PermitDetails(address token,uint160 amount,uint48 expiration,uint48 nonce)";
const PERMIT_SINGLE_TYPE: &str = "PermitSingle(PermitDetails details,address spender,uint256 sigDeadline)PermitDetails(address token,uint160 amount,uint48 expiration,uint48 nonce)";
const COW_ORDER_TYPE: &str = "Order(address sellToken,address buyToken,address receiver,uint256 sellAmount,uint256 buyAmount,uint32 validTo,bytes32 appData,uint256 feeAmount,string kind,bool partiallyFillable,string sellTokenBalance,string buyTokenBalance)";

/// The domain separator and the struct hash the vault writes for an intent.
pub(crate) fn hashes(intent: &TypedIntent) -> ([u8; 32], [u8; 32]) {
    match intent {
        TypedIntent::Permit2Single {
            chain_id,
            token,
            amount,
            expiration,
            nonce,
            spender,
            sig_deadline,
        } => {
            let domain = hash_words(&[
                keccak(PERMIT2_DOMAIN_TYPE.as_bytes()),
                keccak(b"Permit2"),
                word_u64(*chain_id),
                word_address(&PERMIT2),
            ]);
            let details = hash_words(&[
                keccak(PERMIT_DETAILS_TYPE.as_bytes()),
                word_address(token),
                word_u128(amount.0),
                word_u64(*expiration),
                word_u64(*nonce),
            ]);
            let single = hash_words(&[
                keccak(PERMIT_SINGLE_TYPE.as_bytes()),
                details,
                word_address(spender),
                word_u64(*sig_deadline),
            ]);
            (domain, single)
        }
        TypedIntent::CowOrder {
            chain_id,
            sell_token,
            buy_token,
            sell_amount,
            buy_amount,
            valid_to,
            app_data,
            fee_amount,
            kind,
            partially_fillable,
        } => {
            let domain = cow_domain(*chain_id);
            let order = hash_words(&[
                keccak(COW_ORDER_TYPE.as_bytes()),
                word_address(sell_token),
                word_address(buy_token),
                // Receiver zero: CoW pays the order's owner, the account itself.
                [0u8; 32],
                word_u128(sell_amount.0),
                word_u128(buy_amount.0),
                word_u64(u64::from(*valid_to)),
                *app_data,
                word_u128(fee_amount.0),
                keccak(match kind {
                    CowKind::Sell => b"sell".as_slice(),
                    CowKind::Buy => b"buy".as_slice(),
                }),
                word_u64(u64::from(*partially_fillable)),
                keccak(b"erc20"),
                keccak(b"erc20"),
            ]);
            (domain, order)
        }
        TypedIntent::CowCancellation {
            chain_id,
            order_uids,
        } => {
            let domain = cow_domain(*chain_id);
            let uids: Vec<[u8; 32]> = order_uids.iter().map(|uid| keccak(uid)).collect();
            let cancellations =
                hash_words(&[keccak(CANCELLATIONS_TYPE.as_bytes()), hash_words(&uids)]);
            (domain, cancellations)
        }
    }
}

fn cow_domain(chain_id: u64) -> [u8; 32] {
    hash_words(&[
        keccak(COW_DOMAIN_TYPE.as_bytes()),
        keccak(b"Gnosis Protocol"),
        keccak(b"v2"),
        word_u64(chain_id),
        word_address(&COW_SETTLEMENT),
    ])
}

/// When an agent's signature stops being usable, in seconds.
pub(crate) fn valid_until(intent: &TypedIntent) -> u64 {
    match intent {
        TypedIntent::Permit2Single {
            expiration,
            sig_deadline,
            ..
        } => (*expiration).max(*sig_deadline),
        TypedIntent::CowOrder { valid_to, .. } => u64::from(*valid_to),
        TypedIntent::CowCancellation { .. } => 0,
    }
}

/// What the role allows of an intent: the budgets to charge, or why not.
pub(crate) fn admit(
    permission: &TypedDataPermission,
    intent: &TypedIntent,
    now_secs: u64,
) -> Result<Vec<(AllowanceKey, u128)>, &'static str> {
    let horizon = now_secs.saturating_add(permission.max_duration_secs);
    let within = |at: u64| at > now_secs && at <= horizon;
    let budget_of = |token: &[u8; 20]| {
        permission
            .tokens
            .iter()
            .find(|t| &t.token == token)
            .map(|t| t.allowance)
            .ok_or("ERR_TYPED_TOKEN")
    };
    match intent {
        TypedIntent::Permit2Single {
            chain_id,
            token,
            amount,
            expiration,
            spender,
            sig_deadline,
            ..
        } => {
            if !permission.chain_ids.contains(chain_id) {
                return Err("ERR_TYPED_CHAIN");
            }
            if !permission.permit2_spenders.contains(spender) {
                return Err("ERR_TYPED_SPENDER");
            }
            // uint48 fields; an expiration of 0 means "now" for Permit2: refused, it is not bounded.
            if *expiration >= 1 << 48 || !within(*expiration) || !within(*sig_deadline) {
                return Err("ERR_TYPED_DURATION");
            }
            if amount.0 == 0 {
                return Err("ERR_TYPED_AMOUNT");
            }
            Ok(vec![(budget_of(token)?, amount.0)])
        }
        TypedIntent::CowOrder {
            chain_id,
            sell_token,
            buy_token,
            sell_amount,
            fee_amount,
            valid_to,
            ..
        } => {
            if !permission.chain_ids.contains(chain_id) {
                return Err("ERR_TYPED_CHAIN");
            }
            if !permission.cow_buy_tokens.contains(buy_token) || sell_token == buy_token {
                return Err("ERR_TYPED_TOKEN");
            }
            if !within(u64::from(*valid_to)) {
                return Err("ERR_TYPED_DURATION");
            }
            let total = sell_amount
                .0
                .checked_add(fee_amount.0)
                .ok_or("ERR_TYPED_AMOUNT")?;
            if total == 0 {
                return Err("ERR_TYPED_AMOUNT");
            }
            Ok(vec![(budget_of(sell_token)?, total)])
        }
        TypedIntent::CowCancellation { .. } => Err("ERR_TYPED_INTENT"),
    }
}

fn operation(op_id: &OperationId) -> TypedDataOperation {
    read(&key(KEY_OPERATION, op_id)).unwrap_or_else(|| env::panic_str("ERR_OPERATION_NOT_FOUND"))
}
fn store(op: &TypedDataOperation) {
    write(&key(KEY_OPERATION, &op.op_id), op);
}

pub(crate) fn live_of(member: &AccountId) -> Vec<LiveSignature> {
    read(&key(KEY_LIVE, member.as_bytes())).unwrap_or_default()
}
fn add_live(member: &AccountId, op_id: OperationId, valid_until: u64, now_secs: u64) {
    let mut live: Vec<LiveSignature> = live_of(member)
        .into_iter()
        .filter(|signature| signature.valid_until > now_secs)
        .collect();
    require!(
        live.len() < MAX_LIVE_SIGNATURES,
        "ERR_TOO_MANY_LIVE_SIGNATURES"
    );
    live.push(LiveSignature { op_id, valid_until });
    write(&key(KEY_LIVE, member.as_bytes()), &live);
}

fn typed_signature(signature: &MpcSignature) -> TypedSignature {
    let low = crate::hyperliquid_roles::low_s(signature);
    TypedSignature {
        r: low.r,
        s: low.s,
        v: low.v,
    }
}

#[allow(dead_code)]
#[ext_contract(ext_typed_self)]
trait ExtTypedSelf {
    fn on_typed_data_signature(&mut self, op_id: OperationId);
}

// The entry points of this module: built only with `typed` (Cargo.toml, features).
#[cfg(feature = "typed")]
#[near]
impl Vault {
    pub fn get_typed_data_permission(&self, role: String) -> Option<TypedDataPermission> {
        permission_of(&role)
    }

    /// The worst prices the role's CoW orders may accept; empty: any.
    pub fn get_typed_data_min_prices(&self, role: String) -> Vec<CowMinPrice> {
        min_prices_of(&role)
    }

    /// The CoW `appData` hashes the role's orders may carry; empty: any.
    pub fn get_typed_data_app_data(&self, role: String) -> Vec<[u8; 32]> {
        app_data_of(&role)
    }

    pub(crate) fn get_typed_data_operation(
        &self,
        op_id: OperationId,
    ) -> Option<TypedDataOperation> {
        read(&key(KEY_OPERATION, &op_id))
    }

    /// Dry run: would `sign_typed_data` accept this from `member`?
    pub(crate) fn check_typed_data(
        &self,
        role: String,
        member: AccountId,
        request: TypedDataAgentRequest,
    ) -> near_tokens::NearCheck {
        match self.typed_admitted(&role, &member, &request, env::block_timestamp()) {
            Ok(_) => near_tokens::NearCheck {
                allowed: true,
                reason: None,
            },
            Err(reason) => near_tokens::NearCheck {
                allowed: false,
                reason: Some(reason.to_owned()),
            },
        }
    }

    /// Owners: EIP-712 messages of a known type, written by the vault and shown to the owners in
    /// words; signed after the rule delay like any owners' message (`submit_typed_data`).
    pub fn submit_known_typed_data(&mut self, messages: Vec<KnownTypedData>) -> Vec<u64> {
        self.assert_owner();
        let account = self.company_evm_address().expect("ERR_WALLET_NOT_DERIVED");
        let requests = messages
            .iter()
            .map(|message| {
                let (chain_id, domain, structure) = known_hashes(message, &account);
                crate::owner_txs::TypedDataRequest {
                    chain_id,
                    domain_separator: Base64VecU8(domain.to_vec()),
                    struct_hash: Base64VecU8(structure.to_vec()),
                }
            })
            .collect();
        self.submit_typed_data(requests)
    }

    /// The latest CoW cancellations the vault signed, newest last (at most 32).
    pub fn list_typed_cancellations(&self) -> Vec<TypedDataOperation> {
        read::<Vec<OperationId>>(KEY_CANCELLATIONS)
            .unwrap_or_default()
            .iter()
            .filter_map(|op_id| read(&key(KEY_OPERATION, op_id)))
            .collect()
    }

    /// The signatures `member` obtained that have not expired yet.
    pub fn get_live_typed_data(&self, member: AccountId) -> Vec<LiveSignature> {
        let now = env::block_timestamp() / 1_000_000_000;
        live_of(&member)
            .into_iter()
            .filter(|signature| signature.valid_until > now)
            .collect()
    }

    /// Owners (one is enough, as for a suspension): revokes what `member` obtained and may still be
    /// used. Its CoW orders get CoW's off-chain cancellation, signed here (one operation per chain,
    /// `OMNIROLES_TYPED_DATA_CANCELLATION`), for the orderbook; its Permit2 approvals are named
    /// (`OMNIROLES_PERMIT2_TO_LOCK`) for a `lockdown` transaction from the account. Revoked
    /// signatures leave the agent's list.
    pub fn revoke_typed_data(
        &mut self,
        member: AccountId,
        fees: Option<Vec<RevocationFee>>,
    ) -> PromiseOrValue<()> {
        self.assert_owner();
        let fees = fees.unwrap_or_default();
        let mut permits: Vec<(u64, Vec<TokenSpender>)> = Vec::new();
        let now_secs = env::block_timestamp() / 1_000_000_000;
        let address = self.company_evm_address().expect("ERR_WALLET_NOT_DERIVED");
        let mut by_chain: Vec<(u64, Vec<Vec<u8>>)> = Vec::new();
        // At most two chains a call (gas: one MPC signature each); the rest stay listed for the next.
        let mut remaining: Vec<LiveSignature> = Vec::new();
        for signature in live_of(&member) {
            if signature.valid_until <= now_secs {
                continue;
            }
            let op = operation(&signature.op_id);
            match op.intent {
                TypedIntent::CowOrder {
                    chain_id, valid_to, ..
                } => {
                    let mut uid = op.digest.to_vec();
                    uid.extend_from_slice(&address);
                    uid.extend_from_slice(&valid_to.to_be_bytes());
                    if let Some((_, uids)) =
                        by_chain.iter_mut().find(|(chain, _)| *chain == chain_id)
                    {
                        uids.push(uid);
                    } else if by_chain.len() < MAX_CANCELLATION_CHAINS {
                        by_chain.push((chain_id, vec![uid]));
                    } else {
                        remaining.push(signature);
                    }
                }
                TypedIntent::Permit2Single {
                    chain_id,
                    token,
                    spender,
                    ..
                } => {
                    env::log_str(&format!(
                        "OMNIROLES_PERMIT2_TO_LOCK:{}",
                        hex::encode(signature.op_id)
                    ));
                    match permits.iter_mut().find(|(chain, _)| *chain == chain_id) {
                        Some((_, pairs)) => {
                            if !pairs.contains(&(token, spender)) {
                                pairs.push((token, spender));
                            }
                        }
                        None => permits.push((chain_id, vec![(token, spender)])),
                    }
                }
                TypedIntent::CowCancellation { .. } => {}
            }
        }
        if remaining.is_empty() {
            env::storage_remove(&key(KEY_LIVE, member.as_bytes()));
        } else {
            write(&key(KEY_LIVE, member.as_bytes()), &remaining);
        }
        // The hard revocation (version 14): transactions from the account the vault writes itself,
        // started at once on the chains the owners gave fees for: `invalidateOrder` for each order
        // (GPv2Settlement), one `lockdown` of the approvals (Permit2). Ten at most.
        let mut transactions: Vec<DaoTransaction> = Vec::new();
        let fee_of = |chain_id: u64| fees.iter().find(|fee| fee.chain_id == chain_id);
        for (chain_id, uids) in &by_chain {
            if let Some(fee) = fee_of(*chain_id) {
                for uid in uids {
                    transactions.push(DaoTransaction {
                        chain_id: *chain_id,
                        target: COW_SETTLEMENT,
                        value: U128(0),
                        calldata: invalidate_order_calldata(uid),
                        gas_limit: U128(INVALIDATE_GAS),
                        max_fee_per_gas: fee.max_fee_per_gas,
                        max_priority_fee_per_gas: fee.max_priority_fee_per_gas,
                    });
                }
            }
        }
        for (chain_id, pairs) in &permits {
            if let Some(fee) = fee_of(*chain_id) {
                transactions.push(DaoTransaction {
                    chain_id: *chain_id,
                    target: PERMIT2,
                    value: U128(0),
                    calldata: lockdown_calldata(pairs),
                    gas_limit: U128(LOCKDOWN_BASE_GAS + LOCKDOWN_PAIR_GAS * pairs.len() as u128),
                    max_fee_per_gas: fee.max_fee_per_gas,
                    max_priority_fee_per_gas: fee.max_priority_fee_per_gas,
                });
            }
        }
        if transactions.len() > 10 {
            env::log_str(&format!(
                "OMNIROLES_REVOCATION_TRUNCATED:{member}:{}",
                transactions.len()
            ));
            transactions.truncate(10);
        }
        if !transactions.is_empty() {
            for op_id in self.queue_owner_transactions(transactions, 0) {
                env::log_str(&format!(
                    "OMNIROLES_REVOCATION_TRANSACTION:{}:{member}",
                    hex::encode(op_id)
                ));
            }
        }
        let owner = self.owner_id.clone();
        let mut promise: Option<Promise> = None;
        for (chain_id, order_uids) in by_chain {
            let intent = TypedIntent::CowCancellation {
                chain_id,
                order_uids,
            };
            let (domain, structure) = hashes(&intent);
            let op_id = self.next_operation_id(&owner, chain_id);
            store(&TypedDataOperation {
                op_id,
                member: owner.clone(),
                role: String::new(),
                intent,
                digest: crate::owner_txs::typed_data_digest(&domain, &structure),
                consumptions: Vec::new(),
                signature: None,
                created_at_ns: U64(env::block_timestamp()),
            });
            let mut cancellations: Vec<OperationId> = read(KEY_CANCELLATIONS).unwrap_or_default();
            cancellations.push(op_id);
            if cancellations.len() > 32 {
                cancellations.remove(0);
            }
            write(KEY_CANCELLATIONS, &cancellations);
            env::log_str(&format!(
                "OMNIROLES_TYPED_DATA_CANCELLATION:{}:{member}",
                hex::encode(op_id)
            ));
            let next = self.start_typed_data(op_id);
            promise = Some(match promise {
                Some(previous) => previous.and(next),
                None => next,
            });
        }
        env::log_str(&format!("OMNIROLES_TYPED_DATA_REVOKED:{member}"));
        match promise {
            Some(promise) => PromiseOrValue::Promise(promise),
            None => PromiseOrValue::Value(()),
        }
    }

    /// Agent: the vault writes the EIP-712 message, checks and charges the role, then MPC signs it.
    pub(crate) fn sign_typed_data(
        &mut self,
        role: String,
        request: TypedDataAgentRequest,
    ) -> PromiseOrValue<()> {
        self.assert_not_paused();
        let member = env::predecessor_account_id();
        let now = env::block_timestamp();
        let (charges, digest) = self
            .typed_admitted(&role, &member, &request, now)
            .unwrap_or_else(|reason| env::panic_str(&format!("ERR_PERMISSION_DENIED:{reason}")));
        let mut consumptions = Vec::new();
        for (allowance, amount) in charges {
            // Nothing on NEAR sees the order filled or the approval used: spent once signed.
            self.spend_budget(&allowance, amount, now);
            consumptions.push(AllowanceConsumption {
                key: allowance,
                amount: U128(amount),
                calls_only: false,
            });
        }
        let op_id = self.open_spent_operation(&role, &member, &request.reference);
        let chain_id = match &request.intent {
            TypedIntent::Permit2Single { chain_id, .. }
            | TypedIntent::CowOrder { chain_id, .. }
            | TypedIntent::CowCancellation { chain_id, .. } => *chain_id,
        };
        let gate = self.gate(&role, chain_id, crate::holds::value_of(&consumptions), now);
        add_live(
            &member,
            op_id,
            valid_until(&request.intent),
            now / 1_000_000_000,
        );
        store(&TypedDataOperation {
            op_id,
            member: member.clone(),
            role: role.clone(),
            intent: request.intent,
            digest,
            consumptions,
            signature: None,
            created_at_ns: U64(now),
        });
        env::log_str(&format!(
            "OMNIROLES_TYPED_DATA_OPERATION:{}",
            hex::encode(op_id)
        ));
        if self.hold_if_gated(
            crate::holds::HeldKind::TypedData,
            op_id,
            &role,
            &member,
            gate,
            now,
        ) {
            return PromiseOrValue::Value(());
        }
        PromiseOrValue::Promise(self.start_typed_data(op_id))
    }

    #[private]
    pub fn on_typed_data_signature(
        &mut self,
        op_id: OperationId,
        #[callback_result] result: Result<MpcSignatureResponse, PromiseError>,
    ) {
        self.typed_data_signed(op_id, result)
    }

    /// Permissionless: a signature MPC published on NEAR whose callback failed.
    pub fn submit_typed_data_signature(&mut self, op_id: OperationId, signature: MpcSignature) {
        let mut op = operation(&op_id);
        require!(op.signature.is_none(), "ERR_SIGNATURE_ALREADY_SUBMITTED");
        require!(
            !env::storage_has_key(&key(KEY_FAILED, &op_id)),
            "ERR_OPERATION_FAILED"
        );
        let address = self.company_evm_address().expect("ERR_WALLET_NOT_DERIVED");
        require!(
            signature_matches(op.digest, &signature, address),
            "ERR_SIGNATURE_MISMATCH"
        );
        op.signature = Some(typed_signature(&signature));
        store(&op);
    }
}

impl Vault {
    pub(crate) fn drop_held_typed_data(&mut self, op_id: OperationId) {
        let op = operation(&op_id);
        self.refund_spent(&op.consumptions);
        // No longer a signature the agent may use.
        let mut live = live_of(&op.member);
        live.retain(|signature| signature.op_id != op_id);
        write(&key(KEY_LIVE, op.member.as_bytes()), &live);
    }

    pub(crate) fn start_typed_data(&mut self, op_id: OperationId) -> Promise {
        let digest = operation(&op_id).digest;
        self.mpc_sign(
            Self::wallet_path(0),
            MpcPayload::Ecdsa(hex::encode(digest)),
            MPC_DOMAIN_ID,
        )
        .then(
            ext_typed_self::ext(env::current_account_id())
                .with_static_gas(MPC_CALLBACK_GAS)
                .on_typed_data_signature(op_id),
        )
    }

    fn typed_data_signed(
        &mut self,
        op_id: OperationId,
        result: Result<MpcSignatureResponse, PromiseError>,
    ) {
        let mut op = operation(&op_id);
        let Ok(response) = result else {
            // MPC gave no signature (its request timed out): none will come for this one. The
            // budget is given back and the operation can no longer be signed (version 14).
            if op.signature.is_none() && !env::storage_has_key(&key(KEY_FAILED, &op_id)) {
                env::storage_write(&key(KEY_FAILED, &op_id), &[]);
                self.drop_held_typed_data(op_id);
                env::log_str(&format!(
                    "OMNIROLES_TYPED_DATA_FAILED:{}",
                    hex::encode(op_id)
                ));
            }
            return;
        };
        let Some(signature) = Self::parse_mpc_signature(response) else {
            return;
        };
        let Some(address) = self.company_evm_address() else {
            return;
        };
        if !signature_matches(op.digest, &signature, address) {
            return;
        }
        op.signature = Some(typed_signature(&signature));
        store(&op);
        env::log_str(&format!(
            "OMNIROLES_TYPED_DATA_SIGNED:{}",
            hex::encode(op_id)
        ));
    }

    #[allow(clippy::type_complexity)]
    fn typed_admitted(
        &self,
        role: &str,
        member: &AccountId,
        request: &TypedDataAgentRequest,
        now: u64,
    ) -> Result<(Vec<(AllowanceKey, u128)>, [u8; 32]), &'static str> {
        if request.reference.is_empty() {
            return Err("ERR_EMPTY_REFERENCE");
        }
        crate::types::request_size_ok(&request.reference, 0)?;
        self.member_may_act(role, member, now)?;
        let permission = permission_of(role).ok_or("TargetAddressNotAllowed")?;
        self.company_evm_address().ok_or("ERR_WALLET_NOT_DERIVED")?;
        let charges = admit(&permission, &request.intent, now / 1_000_000_000)?;
        if let TypedIntent::CowOrder {
            app_data,
            sell_token,
            buy_token,
            sell_amount,
            fee_amount,
            buy_amount,
            ..
        } = &request.intent
        {
            let allowed = app_data_of(role);
            if !allowed.is_empty() && !allowed.contains(app_data) {
                return Err("ERR_TYPED_APP_DATA");
            }
            let prices = min_prices_of(role);
            if !prices.is_empty() {
                let price = prices
                    .iter()
                    .find(|price| &price.sell_token == sell_token && &price.buy_token == buy_token)
                    .ok_or("ERR_TYPED_PAIR")?;
                // What leaves the account is the amount sold and its fee.
                let sold = sell_amount.0.saturating_add(fee_amount.0);
                if !price_met(price, sold, buy_amount.0) {
                    return Err("ERR_TYPED_PRICE");
                }
            }
        }
        for (allowance, amount) in &charges {
            let mut budget = self
                .allowances
                .get(allowance)
                .ok_or("ERR_ALLOWANCE_NOT_FOUND")?
                .clone();
            Self::refill_allowance(&mut budget, now);
            if *amount > budget.balance.0.saturating_sub(budget.reserved.0) {
                return Err("ERR_ALLOWANCE_EXCEEDED");
            }
        }
        let (domain, structure) = hashes(&request.intent);
        Ok((
            charges,
            crate::owner_txs::typed_data_digest(&domain, &structure),
        ))
    }
}

/// Forgets a signed or failed operation that can no longer be used (purge.rs).
pub(crate) fn purge_one(op_id: &OperationId, now: u64) -> bool {
    let Some(op) = read::<TypedDataOperation>(&key(KEY_OPERATION, op_id)) else {
        return false;
    };
    let ended = op.signature.is_some() || env::storage_has_key(&key(KEY_FAILED, op_id));
    let until_ns = valid_until(&op.intent).saturating_mul(1_000_000_000);
    if !ended
        || crate::holds::held(op_id).is_some()
        || !crate::purge::old_enough(op.created_at_ns.0.max(until_ns), now)
    {
        return false;
    }
    env::storage_remove(&key(KEY_OPERATION, op_id));
    env::storage_remove(&key(KEY_FAILED, op_id));
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(text: &str) -> [u8; 20] {
        hex::decode(text.trim_start_matches("0x"))
            .unwrap()
            .try_into()
            .unwrap()
    }
    const USDC: &str = "833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const WETH: &str = "4200000000000000000000000000000000000006";
    const ROUTER: &str = "3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD";

    fn permit(expiration: u64, spender: &str, amount: u128) -> TypedIntent {
        TypedIntent::Permit2Single {
            chain_id: 8453,
            token: addr(USDC),
            amount: U128(amount),
            expiration,
            nonce: 3,
            spender: addr(spender),
            sig_deadline: 1_796_200_000,
        }
    }
    fn order(buy: &str, valid_to: u32) -> TypedIntent {
        TypedIntent::CowOrder {
            chain_id: 8453,
            sell_token: addr(USDC),
            buy_token: addr(buy),
            sell_amount: U128(1_000_000),
            buy_amount: U128(300_000_000_000_000),
            valid_to,
            app_data: [0x11; 32],
            fee_amount: U128(0),
            kind: CowKind::Sell,
            partially_fillable: false,
        }
    }
    fn digest(intent: &TypedIntent) -> String {
        let (domain, structure) = hashes(intent);
        hex::encode(crate::owner_txs::typed_data_digest(&domain, &structure))
    }

    /// The digests viem 2's `hashTypedData` gives for the same messages (Permit2 `PermitSingle`,
    /// a CoW `Order` with receiver zero): the vault writes the messages the dApps' signers sign.
    #[test]
    fn the_vault_writes_permit2_and_cow_messages_as_their_signers_do() {
        assert_eq!(
            digest(&permit(1_796_300_000, ROUTER, 5_000_000)),
            "1f20abbe3659513353e6b491a057229826bea2c878946ac53fc76a1a5a84b656"
        );
        assert_eq!(
            digest(&order(WETH, 1_796_200_000)),
            "2befe5b5d8e35cb633ab45bc17af3c06e0cd02be993305865fb1a05c2e9240f4"
        );
    }

    fn permission() -> TypedDataPermission {
        TypedDataPermission {
            chain_ids: vec![8453],
            tokens: vec![TypedToken {
                token: addr(USDC),
                allowance: [7; 32],
            }],
            permit2_spenders: vec![addr(ROUTER)],
            cow_buy_tokens: vec![addr(WETH)],
            max_duration_secs: 86_400,
        }
    }

    mod flow {
        use super::*;
        use near_sdk::{test_utils::VMContextBuilder, testing_env};

        const AGENT: &str = "agent.testnet";
        const BUDGET: AllowanceKey = [7; 32];
        const NOW_S: u64 = 1_796_180_000;

        fn context(caller: &str) {
            testing_env!(
                VMContextBuilder::new()
                    .current_account_id("vault.testnet".parse().unwrap())
                    .predecessor_account_id(caller.parse().unwrap())
                    .signer_account_id(caller.parse().unwrap())
                    .block_timestamp(NOW_S * 1_000_000_000)
                    .prepaid_gas(Gas::from_tgas(300))
                    .build()
            );
        }

        fn vault() -> Vault {
            near_sdk::mock::with_mocked_blockchain(|b| {
                b.take_storage();
            });
            context("owner.testnet");
            let mut v = Vault::new(
                "acme".into(),
                "owner.testnet".parse().unwrap(),
                "mpc.testnet".parse().unwrap(),
                1,
                1,
                1_000_000_000,
                10,
                100,
                vec!["council.testnet".parse().unwrap()],
                None,
                None,
            );
            v.wallets.insert(
                8453,
                ChainWallet {
                    chain_id: 8453,
                    mpc_path: "omniroles/evm".into(),
                    derived_public_key: None,
                    address: Some([0xab; 20]),
                    next_nonce: 0,
                    active_operation: None,
                    in_flight: Vec::new(),
                },
            );
            v.apply_rule_change(
                RuleChange::SetRole {
                    role: "swaps".into(),
                    config: Vault::dao_gas_config(),
                },
                1,
            );
            v.apply_rule_change(
                RuleChange::GrantMembership {
                    role: "swaps".into(),
                    member: AGENT.parse().unwrap(),
                    kind: MembershipKind::Agent,
                    starts_at_ns: U64(0),
                    ends_at_ns: None,
                    max_uses: None,
                },
                1,
            );
            v.apply_rule_change(
                RuleChange::SetAllowance {
                    key: BUDGET,
                    balance: U128(1_500_000),
                    refill: U128(0),
                    max_refill: U128(1_500_000),
                    period_ns: 0,
                },
                1,
            );
            v.apply_rule_change(
                RuleChange::SetTypedDataPermission {
                    role: "swaps".into(),
                    permission: Some(permission()),
                },
                1,
            );
            v
        }

        fn request(reference: &str) -> TypedDataAgentRequest {
            TypedDataAgentRequest {
                intent: order(WETH, (NOW_S + 600) as u32),
                reference: reference.into(),
            }
        }

        #[test]
        fn an_agent_has_a_cow_order_signed_within_its_role_and_budget() {
            let mut v = vault();
            context("stranger.testnet");
            assert!(
                !v.check(
                    "swaps".into(),
                    "stranger.testnet".parse().unwrap(),
                    crate::agent::AgentRequest::TypedData(request("a"))
                )
                .allowed
            );
            context(AGENT);
            assert!(
                v.check(
                    "swaps".into(),
                    AGENT.parse().unwrap(),
                    crate::agent::AgentRequest::TypedData(request("a"))
                )
                .allowed
            );
            let _ = v.execute(
                "swaps".into(),
                crate::agent::AgentRequest::TypedData(request("a")),
            );
            // 1,000,000 of 1,500,000 spent: a second order of 1,000,000 is over budget.
            let second = v.check(
                "swaps".into(),
                AGENT.parse().unwrap(),
                crate::agent::AgentRequest::TypedData(request("b")),
            );
            assert_eq!(second.reason.as_deref(), Some("ERR_ALLOWANCE_EXCEEDED"));
            let again = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = v.execute(
                    "swaps".into(),
                    crate::agent::AgentRequest::TypedData(request("a")),
                );
            }));
            assert!(again.is_err(), "a reference is used once");
            // Without the role's permission, nothing is signed.
            context("owner.testnet");
            v.apply_rule_change(
                RuleChange::SetTypedDataPermission {
                    role: "swaps".into(),
                    permission: None,
                },
                1,
            );
            context(AGENT);
            assert_eq!(
                v.check(
                    "swaps".into(),
                    AGENT.parse().unwrap(),
                    crate::agent::AgentRequest::TypedData(request("c"))
                )
                .reason
                .as_deref(),
                Some("TargetAddressNotAllowed")
            );
        }

        /// The role "swaps" with a co-signature above 500,000 (by "approvers") and/or a delay.
        fn gated(v: &mut Vault, cosign: bool, delay_ns: u64, velocity: Option<u128>) {
            let mut config = Vault::dao_gas_config();
            if cosign {
                config.co_sign_threshold = Some(U128(500_000));
                config.co_signer_role = Some("approvers".into());
            }
            if delay_ns > 0 {
                config.operation_delay_threshold = Some(U128(500_000));
                config.operation_delay_ns = delay_ns;
            }
            config.velocity = velocity.map(|limit| VelocityConfig {
                limit: U128(limit),
                window_ns: 3_600 * 1_000_000_000,
            });
            v.apply_rule_change(
                RuleChange::SetRole {
                    role: "approvers".into(),
                    config: Vault::dao_gas_config(),
                },
                1,
            );
            v.apply_rule_change(
                RuleChange::GrantMembership {
                    role: "approvers".into(),
                    member: "alice.testnet".parse().unwrap(),
                    kind: MembershipKind::Human,
                    starts_at_ns: U64(0),
                    ends_at_ns: None,
                    max_uses: None,
                },
                1,
            );
            v.apply_rule_change(
                RuleChange::SetRole {
                    role: "swaps".into(),
                    config,
                },
                1,
            );
            v.apply_rule_change(
                RuleChange::SetAllowance {
                    key: BUDGET,
                    balance: U128(10_000_000),
                    refill: U128(0),
                    max_refill: U128(10_000_000),
                    period_ns: 0,
                },
                1,
            );
        }

        fn last_op(v: &Vault) -> OperationId {
            let _ = v;
            let logs = near_sdk::test_utils::get_logs();
            let line = logs
                .iter()
                .rev()
                .find_map(|l| l.strip_prefix("OMNIROLES_TYPED_DATA_OPERATION:"))
                .expect("an operation");
            hex::decode(line).unwrap().try_into().unwrap()
        }

        #[test]
        fn above_the_co_signature_threshold_an_order_waits_for_a_co_signer() {
            let mut v = vault();
            gated(&mut v, true, 0, None);
            context(AGENT);
            assert!(matches!(
                v.execute(
                    "swaps".into(),
                    crate::agent::AgentRequest::TypedData(request("h"))
                ),
                PromiseOrValue::Value(())
            ));
            let op = last_op(&v);
            assert!(crate::holds::held(&op).is_some_and(|h| h.needs_cosign));
            assert_eq!(v.list_held_operations(None).len(), 1);
            let early = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = v.release_held(op, None);
            }));
            assert!(early.is_err(), "not before the co-signature");
            let own = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                v.co_sign_held(op);
            }));
            assert!(own.is_err(), "the agent does not co-sign itself");
            context("alice.testnet");
            v.co_sign_held(op);
            context("anyone.testnet");
            let _ = v.release_held(op, None);
            assert!(crate::holds::held(&op).is_none());
            assert!(v.list_held_operations(None).is_empty());
        }

        #[test]
        fn above_the_delay_threshold_an_order_starts_only_after_the_delay_and_not_once_suspended() {
            let mut v = vault();
            gated(&mut v, false, 600 * 1_000_000_000, None);
            context(AGENT);
            let _ = v.execute(
                "swaps".into(),
                crate::agent::AgentRequest::TypedData(request("d")),
            );
            let op = last_op(&v);
            context("anyone.testnet");
            let early = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = v.release_held(op, None);
            }));
            assert!(early.is_err(), "not before the delay");
            context("owner.testnet");
            v.suspend_member("swaps".into(), AGENT.parse().unwrap());
            testing_env!(
                VMContextBuilder::new()
                    .current_account_id("vault.testnet".parse().unwrap())
                    .predecessor_account_id("anyone.testnet".parse().unwrap())
                    .block_timestamp((NOW_S + 601) * 1_000_000_000)
                    .prepaid_gas(Gas::from_tgas(300))
                    .build()
            );
            let suspended = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = v.release_held(op, None);
            }));
            assert!(
                suspended.is_err(),
                "a suspended agent's order does not start"
            );
        }

        #[test]
        fn one_owner_revokes_an_agents_orders_with_a_cancellation_signed_by_the_vault() {
            let mut v = vault();
            context(AGENT);
            let _ = v.execute(
                "swaps".into(),
                crate::agent::AgentRequest::TypedData(request("r1")),
            );
            let first = last_op(&v);
            assert_eq!(v.get_live_typed_data(AGENT.parse().unwrap()).len(), 1);
            let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = v.revoke_typed_data(AGENT.parse().unwrap(), None);
            }));
            assert!(refused.is_err(), "the agent does not revoke");
            context("owner.testnet");
            let fee = RevocationFee {
                chain_id: 8453,
                max_fee_per_gas: U128(2_000_000_000),
                max_priority_fee_per_gas: U128(1_000_000),
            };
            let _ = v.revoke_typed_data(AGENT.parse().unwrap(), Some(vec![fee]));
            // The hard revocation: one invalidateOrder from the account, started at once.
            let queued: Vec<String> = near_sdk::test_utils::get_logs()
                .iter()
                .filter_map(|l| l.strip_prefix("OMNIROLES_REVOCATION_TRANSACTION:"))
                .map(str::to_owned)
                .collect();
            assert_eq!(queued.len(), 1);
            assert!(v.get_live_typed_data(AGENT.parse().unwrap()).is_empty());
            assert_eq!(v.list_typed_cancellations().len(), 1);
            let logs = near_sdk::test_utils::get_logs();
            let cancellation: OperationId = logs
                .iter()
                .find_map(|l| l.strip_prefix("OMNIROLES_TYPED_DATA_CANCELLATION:"))
                .and_then(|rest| rest.split(':').next())
                .map(|op| hex::decode(op).unwrap().try_into().unwrap())
                .expect("a cancellation");
            let op = v.get_typed_data_operation(cancellation).unwrap();
            let TypedIntent::CowCancellation {
                chain_id,
                order_uids,
            } = op.intent
            else {
                panic!("not a cancellation");
            };
            assert_eq!(chain_id, 8453);
            let mut uid = v.get_typed_data_operation(first).unwrap().digest.to_vec();
            uid.extend_from_slice(&[0xab; 20]);
            uid.extend_from_slice(&((NOW_S + 600) as u32).to_be_bytes());
            assert_eq!(order_uids, vec![uid]);
        }

        #[test]
        fn the_owners_co_sign_by_an_owner_action_and_an_expired_hold_gives_its_budget_back() {
            let mut v = vault();
            gated(&mut v, true, 0, None);
            // A vault that is its own multisig: the owners act as the vault itself (owner_act).
            v.owner_id = "vault.testnet".parse().unwrap();
            context(AGENT);
            let _ = v.execute(
                "swaps".into(),
                crate::agent::AgentRequest::TypedData(request("o1")),
            );
            let first = last_op(&v);
            context("vault.testnet");
            v.co_sign_held(first);
            assert!(crate::holds::held(&first).is_some_and(|h| h.cosigned_by.is_some()));
            // A second one is never co-signed: past its day it is dropped and its 1,000,000 return.
            context(AGENT);
            let _ = v.execute(
                "swaps".into(),
                crate::agent::AgentRequest::TypedData(request("o2")),
            );
            let second = last_op(&v);
            let before = v.allowances.get(&BUDGET).unwrap().balance.0;
            testing_env!(
                VMContextBuilder::new()
                    .current_account_id("vault.testnet".parse().unwrap())
                    .predecessor_account_id("anyone.testnet".parse().unwrap())
                    .block_timestamp(NOW_S * 1_000_000_000 + crate::holds::HOLD_TTL_NS + 1)
                    .prepaid_gas(Gas::from_tgas(300))
                    .build()
            );
            v.drop_expired_hold(second);
            assert_eq!(
                v.allowances.get(&BUDGET).unwrap().balance.0,
                before + 1_000_000
            );
            assert!(
                v.get_live_typed_data(AGENT.parse().unwrap())
                    .iter()
                    .all(|live| live.op_id != second)
            );
        }

        #[test]
        fn a_role_may_list_the_app_data_its_cow_orders_carry() {
            let mut v = vault();
            context("owner.testnet");
            v.apply_rule_change(
                RuleChange::SetTypedDataAppData {
                    role: "swaps".into(),
                    app_data: vec![[0x22; 32]],
                },
                1,
            );
            context(AGENT);
            let check = v.check(
                "swaps".into(),
                AGENT.parse().unwrap(),
                crate::agent::AgentRequest::TypedData(request("x")),
            );
            assert_eq!(check.reason.as_deref(), Some("ERR_TYPED_APP_DATA"));
            context("owner.testnet");
            v.apply_rule_change(
                RuleChange::SetTypedDataAppData {
                    role: "swaps".into(),
                    app_data: vec![[0x11; 32]],
                },
                1,
            );
            context(AGENT);
            assert!(
                v.check(
                    "swaps".into(),
                    AGENT.parse().unwrap(),
                    crate::agent::AgentRequest::TypedData(request("x"))
                )
                .allowed
            );
        }

        #[test]
        fn a_role_may_set_the_worst_price_its_cow_orders_accept() {
            // 1,000,000 sold for 300,000,000,000,000 bought (the test order).
            let price = |min_buy: u128| CowMinPrice {
                sell_token: addr(USDC),
                buy_token: addr(WETH),
                min_buy: U128(min_buy),
                per_sell: U128(1_000_000),
            };
            assert!(price_met(
                &price(300_000_000_000_000),
                1_000_000,
                300_000_000_000_000
            ));
            assert!(!price_met(
                &price(300_000_000_000_001),
                1_000_000,
                300_000_000_000_000
            ));
            // No overflow at the largest amounts.
            let largest = CowMinPrice {
                per_sell: U128(u128::MAX),
                ..price(u128::MAX)
            };
            assert!(price_met(&largest, u128::MAX, u128::MAX));
            assert!(!price_met(&largest, u128::MAX, u128::MAX - 1));
            assert_eq!(mul_wide(u128::MAX, u128::MAX), (u128::MAX - 1, 1));
            let mut v = vault();
            context("owner.testnet");
            v.apply_rule_change(
                RuleChange::SetTypedDataMinPrices {
                    role: "swaps".into(),
                    prices: vec![price(400_000_000_000_000)],
                },
                1,
            );
            context(AGENT);
            let check = v.check(
                "swaps".into(),
                AGENT.parse().unwrap(),
                crate::agent::AgentRequest::TypedData(request("p")),
            );
            assert_eq!(check.reason.as_deref(), Some("ERR_TYPED_PRICE"));
            context("owner.testnet");
            v.apply_rule_change(
                RuleChange::SetTypedDataMinPrices {
                    role: "swaps".into(),
                    prices: vec![price(300_000_000_000_000)],
                },
                1,
            );
            context(AGENT);
            assert!(
                v.check(
                    "swaps".into(),
                    AGENT.parse().unwrap(),
                    crate::agent::AgentRequest::TypedData(request("p"))
                )
                .allowed
            );
        }

        #[test]
        fn an_ended_operation_is_forgotten_after_thirty_days_and_its_reference_stays_used() {
            let mut v = vault();
            context(AGENT);
            let _ = v.execute(
                "swaps".into(),
                crate::agent::AgentRequest::TypedData(request("old")),
            );
            let op = last_op(&v);
            let mut stored = operation(&op);
            stored.signature = Some(TypedSignature {
                r: [1; 32],
                s: [2; 32],
                v: 27,
            });
            store(&stored);
            let at = |seconds: u64| {
                testing_env!(
                    VMContextBuilder::new()
                        .current_account_id("vault.testnet".parse().unwrap())
                        .predecessor_account_id(AGENT.parse().unwrap())
                        .block_timestamp((NOW_S + seconds) * 1_000_000_000)
                        .prepaid_gas(Gas::from_tgas(300))
                        .build()
                )
            };
            at(29 * 86_400);
            assert_eq!(v.purge(crate::purge::PurgeKind::TypedData, vec![op]), 0);
            // Thirty days after the order's own end (valid 600 s).
            at(600 + 30 * 86_400);
            assert_eq!(v.purge(crate::purge::PurgeKind::TypedData, vec![op]), 1);
            assert!(v.get_typed_data_operation(op).is_none());
            let again = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = v.execute(
                    "swaps".into(),
                    crate::agent::AgentRequest::TypedData(request("old")),
                );
            }));
            assert!(again.is_err(), "the reference stays used");
        }

        #[test]
        fn velocity_bounds_typed_data_like_transactions() {
            let mut v = vault();
            gated(&mut v, false, 0, Some(1_500_000));
            context(AGENT);
            let _ = v.execute(
                "swaps".into(),
                crate::agent::AgentRequest::TypedData(request("v1")),
            );
            let over = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = v.execute(
                    "swaps".into(),
                    crate::agent::AgentRequest::TypedData(request("v2")),
                );
            }));
            assert!(
                over.is_err(),
                "1,000,000 twice passes 1,500,000 within the hour"
            );
        }
    }

    #[test]
    fn an_eip2612_permit_hashes_as_viem_does_and_reads_in_words() {
        let usdc = addr("036CbD53842c5426634e7929541eC2318f3dCF7e");
        let permit = KnownTypedData::Permit {
            chain_id: 84532,
            token: usdc,
            name: "USD Coin".into(),
            version: "2".into(),
            spender: [0x44; 20],
            value: U128(5_000_000),
            nonce: U128(0),
            deadline: U128(1_800_000_000),
        };
        let (chain, domain, structure) = known_hashes(&permit, &[0xab; 20]);
        assert_eq!(chain, 84532);
        assert_eq!(
            hex::encode(crate::owner_txs::typed_data_digest(&domain, &structure)),
            "96df1ef45ae59d386fff00ce403f022983320892e21eb4fc54cf09f60578beec"
        );
        assert_eq!(
            known_typed_data_text(&permit),
            "Sign an EIP-2612 permit on chain 84532: 0x4444444444444444444444444444444444444444 may spend 5000000 of token 0x036cbd53842c5426634e7929541ec2318f3dcf7e (USD Coin version 2) until 1800000000; nonce 0"
        );
    }

    #[test]
    fn revocation_calldata_is_what_viem_encodes() {
        let mut uid = vec![0x11; 32];
        uid.extend_from_slice(&[0xab; 20]);
        uid.extend_from_slice(&[0x6b, 0x0e, 0x7e, 0x88]);
        assert_eq!(
            hex::encode(invalidate_order_calldata(&uid)),
            "15337bc0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000381111111111111111111111111111111111111111111111111111111111111111abababababababababababababababababababab6b0e7e880000000000000000"
        );
        assert_eq!(
            hex::encode(lockdown_calldata(&[([0x33; 20], [0x44; 20])])),
            "cc53287f0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000100000000000000000000000033333333333333333333333333333333333333330000000000000000000000004444444444444444444444444444444444444444"
        );
    }

    #[test]
    fn a_cow_cancellation_hashes_as_viem_does() {
        let uid = |fill: u8, valid_to: [u8; 4]| {
            let mut uid = vec![fill; 32];
            uid.extend_from_slice(&[0xab; 20]);
            uid.extend_from_slice(&valid_to);
            uid
        };
        let intent = TypedIntent::CowCancellation {
            chain_id: 8453,
            order_uids: vec![
                uid(0x11, [0x6b, 0x0e, 0x7e, 0x88]),
                uid(0x22, [0, 0, 0x02, 0x58]),
            ],
        };
        let (domain, structure) = hashes(&intent);
        // viem hashTypedData, types { OrderCancellations: [{ name: "orderUids", type: "bytes[]" }] }.
        assert_eq!(
            hex::encode(crate::owner_txs::typed_data_digest(&domain, &structure)),
            "186c9268caf36b45956ffba34ae4f557aa51bd56e94161741cdb95da4fb94433"
        );
        assert_eq!(admit(&permission(), &intent, 0), Err("ERR_TYPED_INTENT"));
    }

    #[test]
    fn a_role_bounds_chain_spender_token_and_time_and_charges_the_amount() {
        let now = 1_796_180_000;
        let p = permission();
        // sig_deadline 1_796_200_000 is within a day of now.
        assert_eq!(
            admit(&p, &permit(now + 3_600, ROUTER, 5), now),
            Ok(vec![([7; 32], 5)])
        );
        assert_eq!(
            admit(
                &p,
                &permit(now + 3_600, "000000000000000000000000000000000000dEaD", 5),
                now
            ),
            Err("ERR_TYPED_SPENDER")
        );
        assert_eq!(
            admit(&p, &permit(now + 2 * 86_400, ROUTER, 5), now),
            Err("ERR_TYPED_DURATION")
        );
        assert_eq!(
            admit(&p, &permit(0, ROUTER, 5), now),
            Err("ERR_TYPED_DURATION")
        );
        assert_eq!(
            admit(&p, &permit(now + 3_600, ROUTER, 0), now),
            Err("ERR_TYPED_AMOUNT")
        );
        assert_eq!(
            admit(&p, &order(WETH, (now + 600) as u32), now),
            Ok(vec![([7; 32], 1_000_000)])
        );
        assert_eq!(
            admit(&p, &order(USDC, (now + 600) as u32), now),
            Err("ERR_TYPED_TOKEN")
        );
        assert_eq!(
            admit(
                &p,
                &order(
                    "000000000000000000000000000000000000dEaD",
                    (now + 600) as u32
                ),
                now
            ),
            Err("ERR_TYPED_TOKEN")
        );
        assert_eq!(
            admit(&p, &order(WETH, (now - 1) as u32), now),
            Err("ERR_TYPED_DURATION")
        );
        let mut other_chain = order(WETH, (now + 600) as u32);
        if let TypedIntent::CowOrder { chain_id, .. } = &mut other_chain {
            *chain_id = 1;
        }
        assert_eq!(admit(&p, &other_chain, now), Err("ERR_TYPED_CHAIN"));
        // A token without a budget cannot be sold.
        let mut no_budget = p.clone();
        no_budget.tokens.clear();
        assert_eq!(
            admit(&no_budget, &order(WETH, (now + 600) as u32), now),
            Err("ERR_TYPED_TOKEN")
        );
    }
}
