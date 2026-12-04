//! Owners' transactions on Solana and NEAR, outside any role: what a dApp asks the account to sign
//! (WalletConnect), approved by the owners like an EVM transaction (`submit_transactions`), and
//! signed by MPC once the rule delay has passed.
//!
//! Solana: the owners approve the dApp's exact message (legacy or v0). Its blockhash lasts about a
//! minute, far less than a vote, so the one who starts it gives a fresh one (an untrusted liveness
//! hint: a stale one only makes the transaction expire) and the vault writes it in; nothing else of
//! the message changes. The account's Solana address must be its fee payer and only signer. A
//! message is signed once and never again: two blockhashes would let it land twice.
//!
//! NEAR: the account's NEAR address is an implicit account whose key is derived by MPC (ed25519
//! domain, its own path). The owners approve a receiver and actions, function calls and transfers
//! only (no key, contract or account change). The vault writes the transaction itself: its nonce is
//! chosen once, from the block height (always above the key's nonces, which start at the height of
//! its creation times 10^6), so signing it again with another block hash can never land it twice.
//!
//! EVM typed data (EIP-712, `eth_signTypedData_v4`): the owners approve a domain separator and a
//! struct hash (the API decodes and recomputes them from the dApp's message for the owners to read);
//! the vault computes the digest itself, `keccak256(0x1901 ‖ domainSeparator ‖ structHash)`, so what
//! it signs is always an EIP-712 message, never a transaction's hash. Signed by the account's EVM
//! key (the same address on every EVM chain).
//!
//! Stored under raw keys, so the vault's state layout is unchanged.
use crate::solana::{self, SolanaAddress};
use crate::*;
use near_sdk::borsh::{BorshDeserialize, BorshSerialize};
use near_sdk::json_types::{Base58CryptoHash, Base64VecU8};

const NEAR_PATH: &str = "omniroles/near";
const KEY_NEAR_WALLET: &[u8] = b"own:nw";
const KEY_NEAR_NONCE: &[u8] = b"own:nn";
const KEY_SOLANA_COUNT: &[u8] = b"own:sc";
const KEY_NEAR_COUNT: &[u8] = b"own:nc";
const KEY_SOLANA_TX: &[u8] = b"own:s:";
const KEY_NEAR_TX: &[u8] = b"own:n:";
const KEY_TYPED_COUNT: &[u8] = b"own:tc";
const KEY_TYPED: &[u8] = b"own:t:";
/// A typed data whose signature did not come back is asked again at the soonest after this.
const TYPED_RESIGN_AFTER_NS: u64 = 60 * 1_000_000_000;
pub(crate) const MAX_TRANSACTIONS: usize = 10;
/// 1232 bytes a transaction, less one signature (64) and its count (1).
const MAX_SOLANA_MESSAGE: usize = 1232 - 65;
const MAX_NEAR_ACTIONS: usize = 16;
const MAX_NEAR_ARGS: usize = 16 * 1024;
const MAX_NEAR_GAS: u64 = 300_000_000_000_000;
/// A NEAR transaction is signed again (same nonce, newer block hash) at most this often.
const NEAR_RESIGN_AFTER_NS: u64 = 60 * 1_000_000_000;
/// NEAR caps a nonce at the block height times this.
const NONCE_PER_BLOCK: u64 = 1_000_000;

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub enum OwnerTxState {
    /// Waiting for the rule delay.
    Scheduled,
    /// Sent to MPC.
    Signing,
    /// Signed: ready to send.
    Signed,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct OwnerSolanaTransaction {
    pub sequence: u64,
    /// The message the owners approved; once signed, with the blockhash it was signed with.
    pub message: Base64VecU8,
    pub state: OwnerTxState,
    pub execute_after_ns: U64,
    pub expires_at_ns: U64,
    pub signature: Option<Base64VecU8>,
    pub signed_transaction: Option<Base64VecU8>,
    pub signed_at_ns: Option<U64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub enum NearAction {
    FunctionCall {
        method_name: String,
        args: Base64VecU8,
        gas: U64,
        deposit: U128,
    },
    Transfer {
        deposit: U128,
    },
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct NearTransactionRequest {
    pub receiver_id: AccountId,
    pub actions: Vec<NearAction>,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct OwnerNearTransaction {
    pub sequence: u64,
    pub receiver_id: AccountId,
    pub actions: Vec<NearAction>,
    pub state: OwnerTxState,
    pub execute_after_ns: U64,
    pub expires_at_ns: U64,
    pub nonce: Option<U64>,
    /// The borsh transaction MPC signs the hash of.
    pub transaction: Option<Base64VecU8>,
    /// Its hash, the transaction's id on NEAR (base58 in explorers).
    pub hash: Option<Base64VecU8>,
    pub signed_transaction: Option<Base64VecU8>,
    pub signed_at_ns: Option<U64>,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct TypedDataRequest {
    /// The account's EVM wallet that signs (its address is the same on every EVM chain).
    pub chain_id: u64,
    pub domain_separator: Base64VecU8,
    pub struct_hash: Base64VecU8,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct OwnerTypedData {
    pub sequence: u64,
    pub chain_id: u64,
    pub domain_separator: Base64VecU8,
    pub struct_hash: Base64VecU8,
    /// `keccak256(0x1901 ‖ domain_separator ‖ struct_hash)`.
    pub digest: Base64VecU8,
    pub state: OwnerTxState,
    pub execute_after_ns: U64,
    pub expires_at_ns: U64,
    /// 65 bytes, `r ‖ s ‖ v` with `v` 27 or 28, as `eth_signTypedData_v4` returns it.
    pub signature: Option<Base64VecU8>,
    pub signed_at_ns: Option<U64>,
}

/// A message for `personal_sign`.
#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct PersonalMessage {
    pub chain_id: u64,
    pub message: Base64VecU8,
}

const MAX_PERSONAL_MESSAGE: usize = 4096;
/// What a Bitcoin message carries where an EIP-712 message has its domain separator.
pub const BIP322_MARKER: &[u8] = b"bip322";

/// The EIP-191 digest of a personal message.
pub(crate) fn personal_message_digest(message: &[u8]) -> [u8; 32] {
    let mut bytes = format!("\x19Ethereum Signed Message:\n{}", message.len()).into_bytes();
    bytes.extend_from_slice(message);
    env::keccak256_array(&bytes)
}

/// What an owner reads for a personal message: its text when it is printable, its bytes otherwise.
/// `bitcoin`: signed by the account's Bitcoin address (BIP-322), not its EVM address (EIP-191).
pub fn personal_message_text(chain_id: u64, message: &[u8], bitcoin: bool) -> String {
    let with = if bitcoin {
        "the account's Bitcoin address".to_owned()
    } else {
        format!("the account's address (chain {chain_id})")
    };
    match std::str::from_utf8(message) {
        Ok(text)
            if text
                .chars()
                .all(|c| c == '\n' || (!c.is_control() && c != '\u{feff}')) =>
        {
            // Each line is quoted, so that a message cannot pass for another line of the action.
            let quoted: Vec<String> = text.split('\n').map(|line| format!("| {line}")).collect();
            format!("Sign this message with {with}:\n{}", quoted.join("\n"))
        }
        _ => format!("Sign these bytes with {with}: 0x{}", hex::encode(message)),
    }
}

/// The EIP-712 digest of a domain separator and a struct hash.
pub(crate) fn typed_data_digest(domain_separator: &[u8; 32], struct_hash: &[u8; 32]) -> [u8; 32] {
    let mut bytes = Vec::with_capacity(66);
    bytes.extend_from_slice(&[0x19, 0x01]);
    bytes.extend_from_slice(domain_separator);
    bytes.extend_from_slice(struct_hash);
    env::keccak256_array(&bytes)
}

fn hash32(bytes: &Base64VecU8) -> [u8; 32] {
    bytes
        .0
        .as_slice()
        .try_into()
        .unwrap_or_else(|_| env::panic_str("ERR_HASH_LENGTH"))
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct NearWallet {
    pub mpc_path: String,
    pub public_key: Option<[u8; 32]>,
}

#[derive(Clone, Debug)]
#[near(serializers = [json])]
pub struct NearWalletView {
    pub mpc_path: String,
    /// `ed25519:<base58>`.
    pub public_key: Option<String>,
    /// The implicit account: the key in hex.
    pub account_id: Option<String>,
}

fn read<T: BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key).map(|bytes| T::try_from_slice(&bytes).expect("ERR_CORRUPT_STATE"))
}
fn write<T: BorshSerialize>(key: &[u8], value: &T) {
    env::storage_write(key, &borsh::to_vec(value).expect("ERR_SERIALIZE"));
}
fn tx_key(prefix: &[u8], sequence: u64) -> Vec<u8> {
    [prefix, &sequence.to_le_bytes()].concat()
}
fn near_wallet() -> Option<NearWallet> {
    read(KEY_NEAR_WALLET)
}

/// A compact-u16 (Solana's short vector length): its value and its length in bytes.
fn compact_u16(bytes: &[u8], at: usize) -> Option<(usize, usize)> {
    let mut value = 0usize;
    for i in 0..3 {
        let byte = *bytes.get(at + i)?;
        value |= usize::from(byte & 0x7f) << (7 * i);
        if byte & 0x80 == 0 {
            return Some((value, i + 1));
        }
    }
    None
}

/// Where the account signs in a dApp's message (version 15): how many signatures the message
/// takes, the account's position among its signers, and where its blockhash is. The account may be
/// the only signer (the vault then writes a fresh blockhash) or one of several: the others signed
/// this exact message, so it is signed as it is, and the account's signature goes in its own slot.
pub(crate) struct SolanaSlot {
    pub signers: usize,
    pub index: usize,
    pub blockhash_at: usize,
}

pub(crate) fn solana_slot(
    message: &[u8],
    account: &SolanaAddress,
) -> Result<SolanaSlot, &'static str> {
    if message.len() > MAX_SOLANA_MESSAGE {
        return Err("ERR_SOLANA_TX_TOO_LARGE");
    }
    let mut at = 0;
    match message.first() {
        Some(0x80) => at = 1,
        Some(byte) if byte & 0x80 != 0 => return Err("ERR_SOLANA_VERSION"),
        Some(_) => {}
        None => return Err("ERR_SOLANA_MESSAGE"),
    }
    let signers = usize::from(*message.get(at).ok_or("ERR_SOLANA_MESSAGE")?);
    if signers == 0 || signers > 8 {
        return Err("ERR_SOLANA_SIGNERS");
    }
    // The transaction, each signer's signature included, fits a packet.
    if message.len() + 1 + 64 * signers > 1232 {
        return Err("ERR_SOLANA_TX_TOO_LARGE");
    }
    at += 3;
    let (count, len) = compact_u16(message, at).ok_or("ERR_SOLANA_MESSAGE")?;
    at += len;
    if count < signers || message.len() < at + 32 * count + 32 {
        return Err("ERR_SOLANA_MESSAGE");
    }
    let index = (0..signers)
        .find(|i| message[at + 32 * i..at + 32 * (i + 1)] == account[..])
        .ok_or("ERR_SOLANA_NOT_A_SIGNER")?;
    Ok(SolanaSlot {
        signers,
        index,
        blockhash_at: at + 32 * count,
    })
}

/// Where the blockhash of a message is, once its fee payer and only signer is the account's address.
pub(crate) fn solana_blockhash_at(
    message: &[u8],
    payer: &SolanaAddress,
) -> Result<usize, &'static str> {
    if message.len() > MAX_SOLANA_MESSAGE {
        return Err("ERR_SOLANA_TX_TOO_LARGE");
    }
    let mut at = 0;
    match message.first() {
        Some(0x80) => at = 1,
        Some(byte) if byte & 0x80 != 0 => return Err("ERR_SOLANA_VERSION"),
        Some(_) => {}
        None => return Err("ERR_SOLANA_MESSAGE"),
    }
    if message.get(at) != Some(&1) {
        return Err("ERR_SOLANA_OTHER_SIGNER");
    }
    at += 3;
    let (count, len) = compact_u16(message, at).ok_or("ERR_SOLANA_MESSAGE")?;
    at += len;
    if count == 0 || message.get(at..at + 32) != Some(payer.as_slice()) {
        return Err("ERR_SOLANA_FEE_PAYER");
    }
    at += 32 * count;
    if message.len() < at + 32 {
        return Err("ERR_SOLANA_MESSAGE");
    }
    Ok(at)
}

fn borsh_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

pub(crate) fn validate_near(request: &NearTransactionRequest) -> Result<(), &'static str> {
    if request.actions.is_empty() || request.actions.len() > MAX_NEAR_ACTIONS {
        return Err("ERR_NEAR_ACTIONS");
    }
    let mut gas = 0u64;
    let mut args = 0usize;
    for action in &request.actions {
        if let NearAction::FunctionCall {
            method_name,
            args: a,
            gas: g,
            ..
        } = action
        {
            if method_name.is_empty() || method_name.len() > 256 {
                return Err("ERR_NEAR_METHOD");
            }
            if g.0 == 0 {
                return Err("ERR_NEAR_GAS");
            }
            gas = gas.saturating_add(g.0);
            args = args.saturating_add(a.0.len());
        }
    }
    if gas > MAX_NEAR_GAS {
        return Err("ERR_NEAR_GAS");
    }
    if args > MAX_NEAR_ARGS {
        return Err("ERR_NEAR_ARGS");
    }
    Ok(())
}

/// NEAR's borsh `Transaction` (V0): signer, its ed25519 key, nonce, receiver, block hash, actions.
pub(crate) fn near_transaction(
    public_key: &[u8; 32],
    nonce: u64,
    receiver_id: &str,
    block_hash: &[u8; 32],
    actions: &[NearAction],
) -> Vec<u8> {
    let mut out = Vec::new();
    borsh_bytes(&mut out, hex::encode(public_key).as_bytes());
    out.push(0);
    out.extend_from_slice(public_key);
    out.extend_from_slice(&nonce.to_le_bytes());
    borsh_bytes(&mut out, receiver_id.as_bytes());
    out.extend_from_slice(block_hash);
    out.extend_from_slice(&(actions.len() as u32).to_le_bytes());
    for action in actions {
        match action {
            NearAction::FunctionCall {
                method_name,
                args,
                gas,
                deposit,
            } => {
                out.push(2);
                borsh_bytes(&mut out, method_name.as_bytes());
                borsh_bytes(&mut out, &args.0);
                out.extend_from_slice(&gas.0.to_le_bytes());
                out.extend_from_slice(&deposit.0.to_le_bytes());
            }
            NearAction::Transfer { deposit } => {
                out.push(3);
                out.extend_from_slice(&deposit.0.to_le_bytes());
            }
        }
    }
    out
}

fn solana_tx(sequence: u64) -> OwnerSolanaTransaction {
    read(&tx_key(KEY_SOLANA_TX, sequence)).unwrap_or_else(|| env::panic_str("ERR_NOT_FOUND"))
}
fn typed(sequence: u64) -> OwnerTypedData {
    read(&tx_key(KEY_TYPED, sequence)).unwrap_or_else(|| env::panic_str("ERR_NOT_FOUND"))
}
fn near_tx(sequence: u64) -> OwnerNearTransaction {
    read(&tx_key(KEY_NEAR_TX, sequence)).unwrap_or_else(|| env::panic_str("ERR_NOT_FOUND"))
}
fn list<T: BorshDeserialize>(
    prefix: &[u8],
    count: u64,
    before: Option<u64>,
    limit: Option<u64>,
) -> Vec<T> {
    let limit = limit.unwrap_or(20).min(50) as usize;
    let start = before
        .unwrap_or(count.saturating_add(1))
        .min(count.saturating_add(1));
    (1..start)
        .rev()
        .take(limit)
        .filter_map(|sequence| read(&tx_key(prefix, sequence)))
        .collect()
}

#[allow(dead_code)]
#[ext_contract(ext_owner_txs_self)]
trait ExtOwnerTxsSelf {
    fn on_near_public_key(&mut self);
    fn on_owner_solana_signature(&mut self, sequence: u64);
    fn on_owner_near_signature(&mut self, sequence: u64);
    fn on_owner_typed_data_signature(&mut self, sequence: u64);
}

#[cfg(feature = "near")]
#[near]
impl Vault {
    pub fn get_near_wallet(&self) -> Option<NearWalletView> {
        near_wallet().map(|wallet| NearWalletView {
            mpc_path: wallet.mpc_path,
            public_key: wallet
                .public_key
                .map(|key| format!("ed25519:{}", bs58::encode(key).into_string())),
            account_id: wallet.public_key.map(hex::encode),
        })
    }

    /// Owners only: derive the account's NEAR address (an implicit account, MPC ed25519 domain).
    pub fn request_near_wallet(&mut self) -> Promise {
        self.assert_owner();
        if let Some(existing) = near_wallet() {
            require!(existing.public_key.is_none(), "ERR_WALLET_ALREADY_DERIVED");
        }
        write(
            KEY_NEAR_WALLET,
            &NearWallet {
                mpc_path: NEAR_PATH.to_owned(),
                public_key: None,
            },
        );
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_static_gas(MPC_DERIVE_GAS)
            .derived_public_key(
                NEAR_PATH.to_owned(),
                Some(env::current_account_id()),
                Some(solana::SOLANA_DOMAIN_ID),
            )
            .then(
                ext_owner_txs_self::ext(env::current_account_id())
                    .with_static_gas(MPC_DERIVE_CALLBACK_GAS)
                    .on_near_public_key(),
            )
    }

    #[private]
    pub fn on_near_public_key(&mut self, #[callback_result] result: Result<String, PromiseError>) {
        let encoded = result.unwrap_or_else(|_| env::panic_str("ERR_DERIVE_KEY_FAILED"));
        let key: [u8; 32] = encoded
            .strip_prefix("ed25519:")
            .and_then(|text| bs58::decode(text).into_vec().ok())
            .and_then(|bytes| bytes.try_into().ok())
            .unwrap_or_else(|| env::panic_str("ERR_BAD_ED25519_KEY"));
        write(
            KEY_NEAR_WALLET,
            &NearWallet {
                mpc_path: NEAR_PATH.to_owned(),
                public_key: Some(key),
            },
        );
        env::log_str(&format!("OMNIROLES_NEAR_WALLET:{}", hex::encode(key)));
    }
}

#[cfg(feature = "solana")]
#[near]
impl Vault {
    /// Owners only: Solana messages the account signs once the rule delay has passed.
    pub fn submit_solana_transactions(&mut self, messages: Vec<Base64VecU8>) -> Vec<u64> {
        self.assert_owner();
        require!(
            !messages.is_empty() && messages.len() <= MAX_TRANSACTIONS,
            "ERR_TRANSACTION_COUNT"
        );
        let payer = solana::wallet()
            .and_then(|w| w.address)
            .unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_DERIVED"));
        let now = env::block_timestamp();
        let execute_after = now.saturating_add(self.transaction_delay_ns());
        let mut count: u64 = read(KEY_SOLANA_COUNT).unwrap_or(0);
        let mut sequences = Vec::with_capacity(messages.len());
        for message in messages {
            solana_slot(&message.0, &payer).unwrap_or_else(|e| env::panic_str(e));
            count = count.saturating_add(1);
            write(
                &tx_key(KEY_SOLANA_TX, count),
                &OwnerSolanaTransaction {
                    sequence: count,
                    message,
                    state: OwnerTxState::Scheduled,
                    execute_after_ns: U64(execute_after),
                    expires_at_ns: U64(execute_after.saturating_add(self.rule_expiration_ns)),
                    signature: None,
                    signed_transaction: None,
                    signed_at_ns: None,
                },
            );
            env::log_str(&format!("OMNIROLES_OWNER_SOLANA_SCHEDULED:{count}"));
            sequences.push(count);
        }
        write(KEY_SOLANA_COUNT, &count);
        sequences
    }
}

#[cfg(feature = "near")]
#[near]
impl Vault {
    /// Owners only: NEAR transactions from the account's NEAR address, signed after the rule delay.
    pub fn submit_near_transactions(
        &mut self,
        transactions: Vec<NearTransactionRequest>,
    ) -> Vec<u64> {
        self.assert_owner();
        require!(
            !transactions.is_empty() && transactions.len() <= MAX_TRANSACTIONS,
            "ERR_TRANSACTION_COUNT"
        );
        require!(
            near_wallet().and_then(|w| w.public_key).is_some(),
            "ERR_WALLET_NOT_DERIVED"
        );
        let now = env::block_timestamp();
        let execute_after = now.saturating_add(self.transaction_delay_ns());
        let mut count: u64 = read(KEY_NEAR_COUNT).unwrap_or(0);
        let mut sequences = Vec::with_capacity(transactions.len());
        for request in transactions {
            validate_near(&request).unwrap_or_else(|e| env::panic_str(e));
            count = count.saturating_add(1);
            write(
                &tx_key(KEY_NEAR_TX, count),
                &OwnerNearTransaction {
                    sequence: count,
                    receiver_id: request.receiver_id,
                    actions: request.actions,
                    state: OwnerTxState::Scheduled,
                    execute_after_ns: U64(execute_after),
                    expires_at_ns: U64(execute_after.saturating_add(self.rule_expiration_ns)),
                    nonce: None,
                    transaction: None,
                    hash: None,
                    signed_transaction: None,
                    signed_at_ns: None,
                },
            );
            env::log_str(&format!("OMNIROLES_OWNER_NEAR_SCHEDULED:{count}"));
            sequences.push(count);
        }
        write(KEY_NEAR_COUNT, &count);
        sequences
    }
}

#[near]
impl Vault {
    /// Owners only: EIP-712 messages the account's EVM key signs once the rule delay has passed.
    pub fn submit_typed_data(&mut self, messages: Vec<TypedDataRequest>) -> Vec<u64> {
        self.assert_owner();
        require!(
            !messages.is_empty() && messages.len() <= MAX_TRANSACTIONS,
            "ERR_TRANSACTION_COUNT"
        );
        let now = env::block_timestamp();
        let execute_after = now.saturating_add(self.transaction_delay_ns());
        let mut count: u64 = read(KEY_TYPED_COUNT).unwrap_or(0);
        let mut sequences = Vec::with_capacity(messages.len());
        for request in messages {
            let wallet = self
                .wallets
                .get(&request.chain_id)
                .unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_FOUND"));
            require!(wallet.address.is_some(), "ERR_WALLET_NOT_DERIVED");
            let digest = typed_data_digest(
                &hash32(&request.domain_separator),
                &hash32(&request.struct_hash),
            );
            count = count.saturating_add(1);
            write(
                &tx_key(KEY_TYPED, count),
                &OwnerTypedData {
                    sequence: count,
                    chain_id: request.chain_id,
                    domain_separator: request.domain_separator,
                    struct_hash: request.struct_hash,
                    digest: Base64VecU8(digest.to_vec()),
                    state: OwnerTxState::Scheduled,
                    execute_after_ns: U64(execute_after),
                    expires_at_ns: U64(execute_after.saturating_add(self.rule_expiration_ns)),
                    signature: None,
                    signed_at_ns: None,
                },
            );
            env::log_str(&format!("OMNIROLES_OWNER_TYPED_DATA_SCHEDULED:{count}"));
            sequences.push(count);
        }
        write(KEY_TYPED_COUNT, &count);
        sequences
    }

    /// Owners only: messages the account's EVM key signs as `personal_sign` does (EIP-191,
    /// version 15): `keccak256("\x19Ethereum Signed Message:\n" ‖ length ‖ message)`. What a dApp
    /// asks to sign in with (Sign-In with Ethereum). Kept with the EIP-712 messages: `struct_hash`
    /// holds the message itself and `domain_separator` is empty.
    pub fn submit_personal_messages(&mut self, messages: Vec<PersonalMessage>) -> Vec<u64> {
        self.schedule_messages(messages, false)
    }
}

#[cfg(feature = "bitcoin")]
#[near]
impl Vault {
    /// Owners only (version 18): messages signed by the account's Bitcoin address, as BIP-322
    /// "simple" signatures (a proof of address). Kept and signed as personal messages are; the
    /// `domain_separator` of each reads `bip322`.
    pub fn submit_bitcoin_messages(&mut self, messages: Vec<PersonalMessage>) -> Vec<u64> {
        self.schedule_messages(messages, true)
    }
}

#[near]
impl Vault {
    pub fn get_owner_typed_data(&self, sequence: u64) -> Option<OwnerTypedData> {
        read(&tx_key(KEY_TYPED, sequence))
    }

    /// Newest first.
    pub fn list_owner_typed_data(
        &self,
        before: Option<u64>,
        limit: Option<u64>,
    ) -> Vec<OwnerTypedData> {
        list(KEY_TYPED, read(KEY_TYPED_COUNT).unwrap_or(0), before, limit)
    }

    /// Anyone, once the rule delay has passed: MPC signs the digest with the account's EVM key. The
    /// same digest may be asked again if no signature came back (it means the same thing).
    pub fn start_owner_typed_data(&mut self, sequence: u64) -> Promise {
        self.assert_not_paused();
        let mut message = typed(sequence);
        let now = env::block_timestamp();
        require!(now >= message.execute_after_ns.0, "ERR_VETO_WINDOW_OPEN");
        require!(now <= message.expires_at_ns.0, "ERR_OPERATION_EXPIRED");
        require!(message.state != OwnerTxState::Signed, "ERR_ALREADY_SIGNED");
        if message.state == OwnerTxState::Signing {
            let last = message.signed_at_ns.map(|t| t.0).unwrap_or(0);
            require!(
                now >= last.saturating_add(TYPED_RESIGN_AFTER_NS),
                "ERR_SIGNED_RECENTLY"
            );
        }
        let wallet = self
            .wallets
            .get(&message.chain_id)
            .unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_FOUND"));
        let path = wallet.mpc_path.clone();
        message.state = OwnerTxState::Signing;
        message.signed_at_ns = Some(U64(now));
        let digest = message.digest.0.clone();
        write(&tx_key(KEY_TYPED, sequence), &message);
        env::log_str(&format!("OMNIROLES_OWNER_TYPED_DATA_STARTED:{sequence}"));
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(MPC_SIGN_DEPOSIT)
            .with_static_gas(MPC_SIGN_GAS)
            .sign(MpcSignRequest {
                path,
                payload_v2: MpcPayload::Ecdsa(hex::encode(&digest)),
                domain_id: MPC_DOMAIN_ID,
            })
            .then(
                ext_owner_txs_self::ext(env::current_account_id())
                    .with_static_gas(MPC_CALLBACK_GAS)
                    .on_owner_typed_data_signature(sequence),
            )
    }

    #[private]
    pub fn on_owner_typed_data_signature(
        &mut self,
        sequence: u64,
        #[callback_result] result: Result<MpcSignatureResponse, PromiseError>,
    ) {
        let mut message = typed(sequence);
        let Ok(response) = result else {
            return;
        };
        let Some(signature) = Self::parse_mpc_signature(response) else {
            return;
        };
        let Some(address) = self.wallets.get(&message.chain_id).and_then(|w| w.address) else {
            return;
        };
        if !crate::signature_matches(hash32(&message.digest), &signature, address) {
            return;
        }
        // s in the lower half, as EVM verifiers (OpenZeppelin's ECDSA among them) require.
        let low = crate::hyperliquid_roles::low_s(&signature);
        let mut bytes = Vec::with_capacity(65);
        bytes.extend_from_slice(&low.r);
        bytes.extend_from_slice(&low.s);
        bytes.push(low.v);
        message.signature = Some(Base64VecU8(bytes));
        message.state = OwnerTxState::Signed;
        write(&tx_key(KEY_TYPED, sequence), &message);
        env::log_str(&format!("OMNIROLES_OWNER_TYPED_DATA_SIGNED:{sequence}"));
    }
}

#[cfg(feature = "solana")]
#[near]
impl Vault {
    pub fn get_owner_solana_transaction(&self, sequence: u64) -> Option<OwnerSolanaTransaction> {
        read(&tx_key(KEY_SOLANA_TX, sequence))
    }

    /// Newest first.
    pub fn list_owner_solana_transactions(
        &self,
        before: Option<u64>,
        limit: Option<u64>,
    ) -> Vec<OwnerSolanaTransaction> {
        list(
            KEY_SOLANA_TX,
            read(KEY_SOLANA_COUNT).unwrap_or(0),
            before,
            limit,
        )
    }
}

#[cfg(feature = "near")]
#[near]
impl Vault {
    pub fn get_owner_near_transaction(&self, sequence: u64) -> Option<OwnerNearTransaction> {
        read(&tx_key(KEY_NEAR_TX, sequence))
    }

    /// Newest first.
    pub fn list_owner_near_transactions(
        &self,
        before: Option<u64>,
        limit: Option<u64>,
    ) -> Vec<OwnerNearTransaction> {
        list(
            KEY_NEAR_TX,
            read(KEY_NEAR_COUNT).unwrap_or(0),
            before,
            limit,
        )
    }
}

#[cfg(feature = "solana")]
#[near]
impl Vault {
    /// Anyone, once the rule delay has passed: writes a fresh blockhash in and has MPC sign. Once.
    pub fn start_owner_solana_transaction(
        &mut self,
        sequence: u64,
        recent_blockhash: Base58CryptoHash,
    ) -> Promise {
        self.assert_not_paused();
        let mut tx = solana_tx(sequence);
        require!(tx.state == OwnerTxState::Scheduled, "ERR_NOT_SCHEDULED");
        let now = env::block_timestamp();
        require!(now >= tx.execute_after_ns.0, "ERR_VETO_WINDOW_OPEN");
        require!(now <= tx.expires_at_ns.0, "ERR_OPERATION_EXPIRED");
        let wallet = solana::wallet().unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_DERIVED"));
        let payer = wallet
            .address
            .unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_DERIVED"));
        let slot = solana_slot(&tx.message.0, &payer).unwrap_or_else(|e| env::panic_str(e));
        // The only signer: a fresh blockhash. One of several: the others signed this message, so
        // it is signed as it is (its blockhash is the dApp's; a stale one only makes it expire).
        if slot.signers == 1 {
            let blockhash: [u8; 32] = recent_blockhash.into();
            tx.message.0[slot.blockhash_at..slot.blockhash_at + 32].copy_from_slice(&blockhash);
        }
        tx.state = OwnerTxState::Signing;
        tx.signed_at_ns = Some(U64(now));
        let message = tx.message.0.clone();
        write(&tx_key(KEY_SOLANA_TX, sequence), &tx);
        env::log_str(&format!("OMNIROLES_OWNER_SOLANA_STARTED:{sequence}"));
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(MPC_SIGN_DEPOSIT)
            .with_static_gas(MPC_SIGN_GAS)
            .sign(MpcSignRequest {
                path: wallet.mpc_path,
                payload_v2: MpcPayload::Eddsa(hex::encode(&message)),
                domain_id: solana::SOLANA_DOMAIN_ID,
            })
            .then(
                ext_owner_txs_self::ext(env::current_account_id())
                    .with_static_gas(MPC_CALLBACK_GAS)
                    .on_owner_solana_signature(sequence),
            )
    }

    #[private]
    pub fn on_owner_solana_signature(
        &mut self,
        sequence: u64,
        #[callback_result] result: Result<MpcSignatureResponse, PromiseError>,
    ) {
        let mut tx = solana_tx(sequence);
        let Ok(MpcSignatureResponse::Ed25519 { signature }) = result else {
            return;
        };
        let Some(payer) = solana::wallet().and_then(|w| w.address) else {
            return;
        };
        let Ok(signature) = <[u8; 64]>::try_from(signature.as_slice()) else {
            return;
        };
        if !env::ed25519_verify(&signature, &tx.message.0, &payer) {
            return;
        }
        // The account's signature in its slot; the other signers' slots are left empty for them.
        let slot = match solana_slot(&tx.message.0, &payer) {
            Ok(slot) => slot,
            Err(_) => return,
        };
        let mut wire = vec![slot.signers as u8];
        for index in 0..slot.signers {
            if index == slot.index {
                wire.extend_from_slice(&signature);
            } else {
                wire.extend_from_slice(&[0u8; 64]);
            }
        }
        wire.extend_from_slice(&tx.message.0);
        tx.signature = Some(Base64VecU8(signature.to_vec()));
        tx.signed_transaction = Some(Base64VecU8(wire));
        tx.state = OwnerTxState::Signed;
        write(&tx_key(KEY_SOLANA_TX, sequence), &tx);
        env::log_str(&format!(
            "OMNIROLES_OWNER_SOLANA_SIGNED:{sequence}:{}",
            bs58::encode(signature).into_string()
        ));
    }
}

#[cfg(feature = "near")]
#[near]
impl Vault {
    /// Anyone, once the rule delay has passed: the transaction with a recent block hash, signed by
    /// MPC. Again, a minute later at the soonest, with the same nonce: at most one lands.
    pub fn start_owner_near_transaction(
        &mut self,
        sequence: u64,
        block_hash: Base58CryptoHash,
    ) -> Promise {
        self.assert_not_paused();
        let mut tx = near_tx(sequence);
        let now = env::block_timestamp();
        require!(now >= tx.execute_after_ns.0, "ERR_VETO_WINDOW_OPEN");
        require!(now <= tx.expires_at_ns.0, "ERR_OPERATION_EXPIRED");
        if tx.state != OwnerTxState::Scheduled {
            let last = tx.signed_at_ns.map(|t| t.0).unwrap_or(0);
            require!(
                now >= last.saturating_add(NEAR_RESIGN_AFTER_NS),
                "ERR_SIGNED_RECENTLY"
            );
        }
        let wallet = near_wallet().unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_DERIVED"));
        let public_key = wallet
            .public_key
            .unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_DERIVED"));
        let nonce = match tx.nonce {
            Some(nonce) => nonce.0,
            None => {
                let last: u64 = read(KEY_NEAR_NONCE).unwrap_or(0);
                let nonce = last
                    .saturating_add(1)
                    .max(env::block_height().saturating_mul(NONCE_PER_BLOCK));
                write(KEY_NEAR_NONCE, &nonce);
                nonce
            }
        };
        let block_hash: [u8; 32] = block_hash.into();
        let transaction = near_transaction(
            &public_key,
            nonce,
            tx.receiver_id.as_str(),
            &block_hash,
            &tx.actions,
        );
        let hash = env::sha256_array(&transaction);
        tx.nonce = Some(U64(nonce));
        tx.transaction = Some(Base64VecU8(transaction));
        tx.hash = Some(Base64VecU8(hash.to_vec()));
        tx.signed_transaction = None;
        tx.state = OwnerTxState::Signing;
        tx.signed_at_ns = Some(U64(now));
        write(&tx_key(KEY_NEAR_TX, sequence), &tx);
        env::log_str(&format!("OMNIROLES_OWNER_NEAR_STARTED:{sequence}"));
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(MPC_SIGN_DEPOSIT)
            .with_static_gas(MPC_SIGN_GAS)
            .sign(MpcSignRequest {
                path: wallet.mpc_path,
                payload_v2: MpcPayload::Eddsa(hex::encode(hash)),
                domain_id: solana::SOLANA_DOMAIN_ID,
            })
            .then(
                ext_owner_txs_self::ext(env::current_account_id())
                    .with_static_gas(MPC_CALLBACK_GAS)
                    .on_owner_near_signature(sequence),
            )
    }

    #[private]
    pub fn on_owner_near_signature(
        &mut self,
        sequence: u64,
        #[callback_result] result: Result<MpcSignatureResponse, PromiseError>,
    ) {
        let mut tx = near_tx(sequence);
        let Ok(MpcSignatureResponse::Ed25519 { signature }) = result else {
            return;
        };
        let (Some(public_key), Some(transaction), Some(hash)) = (
            near_wallet().and_then(|w| w.public_key),
            tx.transaction.clone(),
            tx.hash.clone(),
        ) else {
            return;
        };
        let Ok(signature) = <[u8; 64]>::try_from(signature.as_slice()) else {
            return;
        };
        if !env::ed25519_verify(&signature, &hash.0, &public_key) {
            return;
        }
        let mut signed = transaction.0;
        signed.push(0);
        signed.extend_from_slice(&signature);
        tx.signed_transaction = Some(Base64VecU8(signed));
        tx.state = OwnerTxState::Signed;
        write(&tx_key(KEY_NEAR_TX, sequence), &tx);
        env::log_str(&format!(
            "OMNIROLES_OWNER_NEAR_SIGNED:{sequence}:{}",
            bs58::encode(hash.0).into_string()
        ));
    }
}

impl Vault {
    fn schedule_messages(&mut self, messages: Vec<PersonalMessage>, bitcoin: bool) -> Vec<u64> {
        self.assert_owner();
        require!(
            !messages.is_empty() && messages.len() <= MAX_TRANSACTIONS,
            "ERR_TRANSACTION_COUNT"
        );
        let now = env::block_timestamp();
        let execute_after = now.saturating_add(self.transaction_delay_ns());
        let mut count: u64 = read(KEY_TYPED_COUNT).unwrap_or(0);
        let mut sequences = Vec::with_capacity(messages.len());
        for request in messages {
            let wallet = self
                .wallets
                .get(&request.chain_id)
                .unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_FOUND"));
            require!(wallet.address.is_some(), "ERR_WALLET_NOT_DERIVED");
            require!(
                !request.message.0.is_empty() && request.message.0.len() <= MAX_PERSONAL_MESSAGE,
                "ERR_MESSAGE_SIZE"
            );
            let (digest, marker) = if bitcoin {
                let (_, key_hash, _) = self.bitcoin_key(request.chain_id);
                (
                    crate::bitcoin::message_digest(&key_hash, &request.message.0),
                    BIP322_MARKER.to_vec(),
                )
            } else {
                (personal_message_digest(&request.message.0), Vec::new())
            };
            count = count.saturating_add(1);
            write(
                &tx_key(KEY_TYPED, count),
                &OwnerTypedData {
                    sequence: count,
                    chain_id: request.chain_id,
                    domain_separator: Base64VecU8(marker),
                    struct_hash: request.message,
                    digest: Base64VecU8(digest.to_vec()),
                    state: OwnerTxState::Scheduled,
                    execute_after_ns: U64(execute_after),
                    expires_at_ns: U64(execute_after.saturating_add(self.rule_expiration_ns)),
                    signature: None,
                    signed_at_ns: None,
                },
            );
            env::log_str(&format!("OMNIROLES_OWNER_TYPED_DATA_SCHEDULED:{count}"));
            sequences.push(count);
        }
        write(KEY_TYPED_COUNT, &count);
        sequences
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::{test_utils::VMContextBuilder, testing_env};

    const PAYER: SolanaAddress = [7; 32];
    const NEAR_KEY: [u8; 32] = [6; 32];
    const DELAY: u64 = 10;

    fn context(caller: &str, now: u64, height: u64) {
        testing_env!(
            VMContextBuilder::new()
                .current_account_id("vault.testnet".parse().unwrap())
                .predecessor_account_id(caller.parse().unwrap())
                .signer_account_id(caller.parse().unwrap())
                .block_timestamp(now)
                .block_height(height)
                .prepaid_gas(Gas::from_tgas(300))
                .build()
        );
    }

    fn vault() -> Vault {
        near_sdk::mock::with_mocked_blockchain(|b| {
            b.take_storage();
        });
        context("owner.testnet", 1, 1);
        let v = Vault::new(
            "acme".into(),
            "owner.testnet".parse().unwrap(),
            "mpc.testnet".parse().unwrap(),
            1,
            1,
            1_000_000_000,
            DELAY,
            1_000_000_000_000,
            vec!["council.testnet".parse().unwrap()],
            None,
            None,
        );
        env::storage_write(
            b"sol:w",
            &borsh::to_vec(&solana::SolanaWallet {
                mpc_path: "omniroles/solana".into(),
                address: Some(PAYER),
            })
            .unwrap(),
        );
        write(
            KEY_NEAR_WALLET,
            &NearWallet {
                mpc_path: NEAR_PATH.into(),
                public_key: Some(NEAR_KEY),
            },
        );
        v
    }

    fn panics(work: impl FnOnce() + std::panic::UnwindSafe, error: &str) {
        let message = std::panic::catch_unwind(work).expect_err("should panic");
        let text = message
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| message.downcast_ref::<&str>().map(|s| s.to_string()))
            .unwrap_or_default();
        assert!(text.contains(error), "{text} does not contain {error}");
    }

    #[test]
    fn owners_solana_message_is_signed_once_after_the_delay_with_a_fresh_blockhash() {
        let mut v = vault();
        let message = legacy(1, &[PAYER, [8; 32]]);
        panics(
            || {
                let mut v = vault();
                context("someone.testnet", 2, 1);
                v.submit_solana_transactions(vec![Base64VecU8(legacy(1, &[PAYER]))]);
            },
            "ERR_OWNER_ONLY",
        );
        context("owner.testnet", 2, 1);
        assert_eq!(
            v.submit_solana_transactions(vec![Base64VecU8(message.clone())]),
            vec![1]
        );
        context("anyone.testnet", 5, 2);
        let early = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = v.start_owner_solana_transaction(1, [4; 32].into());
        }));
        assert!(early.is_err());
        context("anyone.testnet", 2 + DELAY, 3);
        let _ = v.start_owner_solana_transaction(1, [4; 32].into());
        let tx = v.get_owner_solana_transaction(1).unwrap();
        assert_eq!(tx.state, OwnerTxState::Signing);
        let mut want = message.clone();
        want[68..100].copy_from_slice(&[4; 32]);
        assert_eq!(tx.message.0, want);
        let again = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = v.start_owner_solana_transaction(1, [5; 32].into());
        }));
        assert!(again.is_err(), "a second blockhash could land it twice");
        assert_eq!(v.list_owner_solana_transactions(None, None).len(), 1);
    }

    fn hex32(text: &str) -> Base64VecU8 {
        Base64VecU8(hex::decode(text).unwrap())
    }

    /// EIP-712's own example (the "Ether Mail" message): its domain separator, struct hash and
    /// digest as the specification gives them, recomputed with viem 2.
    #[test]
    fn the_typed_data_digest_is_eip_712() {
        let digest = typed_data_digest(
            &hash32(&hex32(
                "f2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f",
            )),
            &hash32(&hex32(
                "c52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e",
            )),
        );
        assert_eq!(
            hex::encode(digest),
            "be609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2"
        );
    }

    #[test]
    fn owners_typed_data_is_signed_after_the_delay_on_the_vaults_own_digest() {
        let mut v = vault();
        v.wallets.insert(
            84532,
            ChainWallet {
                chain_id: 84532,
                mpc_path: "omniroles/evm".into(),
                derived_public_key: None,
                address: Some([0x11; 20]),
                next_nonce: 0,
                active_operation: None,
                in_flight: vec![],
            },
        );
        let request = TypedDataRequest {
            chain_id: 84532,
            domain_separator: hex32(
                "f2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f",
            ),
            struct_hash: hex32("c52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e"),
        };
        panics(
            || {
                let mut v = vault();
                context("someone.testnet", 2, 1);
                v.submit_typed_data(vec![TypedDataRequest {
                    chain_id: 84532,
                    domain_separator: Base64VecU8(vec![0; 32]),
                    struct_hash: Base64VecU8(vec![0; 32]),
                }]);
            },
            "ERR_OWNER_ONLY",
        );
        context("owner.testnet", 2, 1);
        let unknown = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut v2 = vault();
            v2.submit_typed_data(vec![TypedDataRequest {
                chain_id: 1,
                ..request.clone()
            }]);
        }));
        assert!(unknown.is_err(), "no wallet on that chain");
        let short = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut v2 = vault();
            v2.submit_typed_data(vec![TypedDataRequest {
                struct_hash: Base64VecU8(vec![1; 31]),
                ..request.clone()
            }]);
        }));
        assert!(short.is_err(), "a hash is 32 bytes");
        context("owner.testnet", 2, 1);
        assert_eq!(v.submit_typed_data(vec![request]), vec![1]);
        let kept = v.get_owner_typed_data(1).unwrap();
        assert_eq!(
            hex::encode(&kept.digest.0),
            "be609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2"
        );
        context("anyone.testnet", 5, 2);
        let early = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = v.start_owner_typed_data(1);
        }));
        assert!(early.is_err());
        context("anyone.testnet", 2 + DELAY, 3);
        let _ = v.start_owner_typed_data(1);
        assert_eq!(
            v.get_owner_typed_data(1).unwrap().state,
            OwnerTxState::Signing
        );
        let soon = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = v.start_owner_typed_data(1);
        }));
        assert!(soon.is_err(), "asked again a minute later at the soonest");
        assert_eq!(v.list_owner_typed_data(None, None).len(), 1);
    }

    #[test]
    fn owners_near_transaction_keeps_its_nonce_when_signed_again() {
        let mut v = vault();
        context("owner.testnet", 2, 1);
        let request = NearTransactionRequest {
            receiver_id: "wrap.testnet".parse().unwrap(),
            actions: vec![NearAction::Transfer { deposit: U128(1) }],
        };
        assert_eq!(
            v.submit_near_transactions(vec![request.clone(), request]),
            vec![1, 2]
        );
        context("anyone.testnet", 2 + DELAY, 500);
        let _ = v.start_owner_near_transaction(1, [4; 32].into());
        let first = v.get_owner_near_transaction(1).unwrap();
        assert_eq!(first.nonce, Some(U64(500 * NONCE_PER_BLOCK)));
        assert_eq!(first.state, OwnerTxState::Signing);
        assert_eq!(
            first.hash.as_ref().unwrap().0,
            env::sha256(&first.transaction.as_ref().unwrap().0)
        );
        // The next one, in the same block, still takes a higher nonce.
        let _ = v.start_owner_near_transaction(2, [4; 32].into());
        assert_eq!(
            v.get_owner_near_transaction(2).unwrap().nonce,
            Some(U64(500 * NONCE_PER_BLOCK + 1))
        );
        let soon = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = v.start_owner_near_transaction(1, [5; 32].into());
        }));
        assert!(soon.is_err());
        context("anyone.testnet", 2 + DELAY + NEAR_RESIGN_AFTER_NS, 600);
        let _ = v.start_owner_near_transaction(1, [5; 32].into());
        let again = v.get_owner_near_transaction(1).unwrap();
        assert_eq!(again.nonce, first.nonce);
        assert_ne!(again.hash, first.hash);
    }

    fn legacy(signers: u8, keys: &[SolanaAddress]) -> Vec<u8> {
        let mut m = vec![signers, 0, 1, keys.len() as u8];
        for k in keys {
            m.extend_from_slice(k);
        }
        m.extend_from_slice(&[9; 32]);
        m.extend_from_slice(&[1, 1, 1, 0, 0]);
        m
    }

    #[test]
    fn the_blockhash_follows_the_keys_of_a_legacy_or_v0_message() {
        let m = legacy(1, &[PAYER, [8; 32]]);
        assert_eq!(solana_blockhash_at(&m, &PAYER), Ok(4 + 64));
        let mut v0 = vec![0x80];
        v0.extend_from_slice(&m);
        assert_eq!(solana_blockhash_at(&v0, &PAYER), Ok(5 + 64));
    }

    #[test]
    fn a_message_another_key_pays_or_signs_is_refused() {
        assert_eq!(
            solana_blockhash_at(&legacy(1, &[[8; 32], PAYER]), &PAYER),
            Err("ERR_SOLANA_FEE_PAYER")
        );
        assert_eq!(
            solana_blockhash_at(&legacy(2, &[PAYER, [8; 32]]), &PAYER),
            Err("ERR_SOLANA_OTHER_SIGNER")
        );
        let mut v1 = vec![0x81];
        v1.extend_from_slice(&legacy(1, &[PAYER]));
        assert_eq!(solana_blockhash_at(&v1, &PAYER), Err("ERR_SOLANA_VERSION"));
        assert_eq!(
            solana_blockhash_at(&legacy(1, &[PAYER])[..40], &PAYER),
            Err("ERR_SOLANA_MESSAGE")
        );
    }

    #[test]
    fn compact_lengths_take_up_to_three_bytes() {
        assert_eq!(compact_u16(&[0x05], 0), Some((5, 1)));
        assert_eq!(compact_u16(&[0x80, 0x01], 0), Some((128, 2)));
        assert_eq!(compact_u16(&[0xff, 0xff, 0x03], 0), Some((0xffff, 3)));
        assert_eq!(compact_u16(&[0x80, 0x80, 0x80], 0), None);
    }

    /// The bytes near-api-js 7.5.3's `encodeTransaction` writes for `createTransaction("<hex>",
    /// ed25519:<key>, "wrap.testnet", 5n, [functionCall("near_deposit", {}, 30 TGas, 1 NEAR),
    /// transfer(2n)], <block hash>)`.
    #[test]
    fn a_near_transaction_is_borsh_v0() {
        let key = [1u8; 32];
        let actions = vec![
            NearAction::FunctionCall {
                method_name: "near_deposit".into(),
                args: Base64VecU8(b"{}".to_vec()),
                gas: U64(30_000_000_000_000),
                deposit: U128(10u128.pow(24)),
            },
            NearAction::Transfer { deposit: U128(2) },
        ];
        let tx = near_transaction(&key, 5, "wrap.testnet", &[3; 32], &actions);
        let mut want = Vec::new();
        want.extend_from_slice(&64u32.to_le_bytes());
        want.extend_from_slice(hex::encode(key).as_bytes());
        want.push(0);
        want.extend_from_slice(&key);
        want.extend_from_slice(&5u64.to_le_bytes());
        want.extend_from_slice(&12u32.to_le_bytes());
        want.extend_from_slice(b"wrap.testnet");
        want.extend_from_slice(&[3; 32]);
        want.extend_from_slice(&2u32.to_le_bytes());
        want.push(2);
        want.extend_from_slice(&12u32.to_le_bytes());
        want.extend_from_slice(b"near_deposit");
        want.extend_from_slice(&2u32.to_le_bytes());
        want.extend_from_slice(b"{}");
        want.extend_from_slice(&30_000_000_000_000u64.to_le_bytes());
        want.extend_from_slice(&10u128.pow(24).to_le_bytes());
        want.push(3);
        want.extend_from_slice(&2u128.to_le_bytes());
        assert_eq!(tx, want);
        assert_eq!(hex::encode(&tx), NEAR_API_JS);
    }

    const NEAR_API_JS: &str = "400000003031303130313031303130313031303130313031303130313031303130313031303130313031303130313031303130313031303130313031303130313031303100010101010101010101010101010101010101010101010101010101010101010105000000000000000c000000777261702e746573746e6574030303030303030303030303030303030303030303030303030303030303030302000000020c0000006e6561725f6465706f736974020000007b7d00e057eb481b0000000000a1edccce1bc2d30000000000000302000000000000000000000000000000";

    #[test]
    fn near_requests_stay_within_bounds() {
        let call = |gas: u64, args: usize| NearAction::FunctionCall {
            method_name: "m".into(),
            args: Base64VecU8(vec![0; args]),
            gas: U64(gas),
            deposit: U128(0),
        };
        let req = |actions| NearTransactionRequest {
            receiver_id: "a.testnet".parse().unwrap(),
            actions,
        };
        assert_eq!(validate_near(&req(vec![call(1, 1)])), Ok(()));
        assert_eq!(validate_near(&req(vec![])), Err("ERR_NEAR_ACTIONS"));
        assert_eq!(validate_near(&req(vec![call(0, 1)])), Err("ERR_NEAR_GAS"));
        assert_eq!(
            validate_near(&req(vec![
                call(200_000_000_000_000, 1),
                call(200_000_000_000_000, 1)
            ])),
            Err("ERR_NEAR_GAS")
        );
        assert_eq!(
            validate_near(&req(vec![call(1, 20_000)])),
            Err("ERR_NEAR_ARGS")
        );
    }

    #[test]
    fn the_account_signs_in_its_own_slot_when_a_message_has_several_signers() {
        let other = [8u8; 32];
        let alone = solana_slot(&legacy(1, &[PAYER]), &PAYER).unwrap();
        assert_eq!(
            (alone.signers, alone.index, alone.blockhash_at),
            (1, 0, 4 + 32)
        );
        let second = solana_slot(&legacy(2, &[other, PAYER, [7; 32]]), &PAYER).unwrap();
        assert_eq!(
            (second.signers, second.index, second.blockhash_at),
            (2, 1, 4 + 96)
        );
        // An account that is in the message without signing it has nothing to sign.
        assert!(matches!(
            solana_slot(&legacy(1, &[other, PAYER]), &PAYER),
            Err("ERR_SOLANA_NOT_A_SIGNER")
        ));
        assert!(matches!(
            solana_slot(&legacy(9, &[PAYER; 9]), &PAYER),
            Err("ERR_SOLANA_SIGNERS")
        ));
    }

    #[test]
    fn a_personal_message_hashes_as_viem_does_and_reads_quoted() {
        let message =
            b"example.com wants you to sign in with your Ethereum account:\n0xabc\n\nNonce: 1";
        assert_eq!(
            hex::encode(personal_message_digest(message)),
            "86acfc27e1191c5a8f922becdddccafb4e7639c9c06d7c9c1643b3bb01669cb9"
        );
        assert_eq!(
            personal_message_text(8453, b"hello\nAction 00, valid until 1 ns", false),
            "Sign this message with the account's address (chain 8453):\n| hello\n| Action 00, valid until 1 ns"
        );
        assert_eq!(
            personal_message_text(1, &[0xff, 0x00], false),
            "Sign these bytes with the account's address (chain 1): 0xff00"
        );
    }
}
