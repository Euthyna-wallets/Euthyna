//! Bitcoin sent by the owners (version 17).
//!
//! The account's Bitcoin address is the native SegWit address (P2WPKH, BIP-173) of the key its
//! EVM address comes from: one secp256k1 key, signed for by NEAR MPC's ECDSA domain. The owners
//! approve a transaction as its inputs and outputs; the vault computes each input's BIP-143
//! signature hash itself, has MPC sign it, and assembles the transaction. Taproot is not signed
//! (MPC has no Schnorr signature on secp256k1); paying *to* a Taproot address is fine.
//!
//! What the owners read is exact for any transaction that can be mined: BIP-143 commits each
//! signature to its input's amount, so an input whose amount was misstated gives a signature the
//! network refuses, and the fee shown (inputs less outputs) is the fee paid.

use near_sdk::json_types::{Base64VecU8, U64};
use near_sdk::{PromiseError, env, ext_contract, near, require};

use crate::owner_txs::{MAX_TRANSACTIONS, OwnerTxState};
use crate::*;

pub(crate) const KEY_COUNT: &[u8] = b"own:bc";
const KEY_TX: &[u8] = b"own:b:";
const MAX_INPUTS: usize = 8;
const MAX_OUTPUTS: usize = 8;
/// The most a transaction may pay in fee: 0.01 BTC. A fee above it is a mistake.
pub(crate) const MAX_FEE_SATS: u64 = 1_000_000;
/// The least an output may hold (below it the network does not relay it).
pub(crate) const DUST_SATS: u64 = 294;
/// 21 million bitcoin, in satoshis.
pub(crate) const MAX_MONEY: u64 = 2_100_000_000_000_000;
const RESIGN_AFTER_NS: u64 = 60 * 1_000_000_000;
/// Replaceable (BIP-125) and without lock time.
const DEFAULT_SEQUENCE: u32 = 0xffff_fffd;
const BECH32: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32M_CONST: u32 = 0x2bc8_30a3;

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct BitcoinInput {
    /// The transaction that holds the coin, as explorers write it (hex, 64 characters).
    pub txid: String,
    pub vout: u32,
    /// The coin's amount in satoshis. It is part of what is signed.
    pub value: U64,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct BitcoinOutput {
    pub address: String,
    pub value: U64,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct BitcoinTransactionRequest {
    /// The EVM wallet whose key signs (the same key on every EVM chain).
    pub chain_id: u64,
    pub inputs: Vec<BitcoinInput>,
    pub outputs: Vec<BitcoinOutput>,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct OwnerBitcoinTransaction {
    pub sequence: u64,
    pub chain_id: u64,
    pub inputs: Vec<BitcoinInput>,
    pub outputs: Vec<BitcoinOutput>,
    pub fee: U64,
    /// One BIP-143 signature hash per input.
    pub sighashes: Vec<Base64VecU8>,
    /// One signature per input once MPC answered: DER, then the SIGHASH_ALL byte.
    pub signatures: Vec<Option<Base64VecU8>>,
    /// When each input was last sent to MPC.
    pub asked_at_ns: Vec<U64>,
    pub state: OwnerTxState,
    pub execute_after_ns: U64,
    pub expires_at_ns: U64,
    /// The transaction with its witnesses, ready to broadcast, once every input is signed.
    pub signed_transaction: Option<Base64VecU8>,
    pub txid: Option<String>,
}

pub(crate) fn read<T: near_sdk::borsh::BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key).and_then(|bytes| near_sdk::borsh::from_slice(&bytes).ok())
}
pub(crate) fn write<T: near_sdk::borsh::BorshSerialize>(key: &[u8], value: &T) {
    env::storage_write(key, &near_sdk::borsh::to_vec(value).unwrap());
}
pub(crate) fn tx_key(sequence: u64) -> Vec<u8> {
    [KEY_TX, &sequence.to_be_bytes()[..]].concat()
}
pub(crate) fn sha256d(bytes: &[u8]) -> [u8; 32] {
    env::sha256_array(env::sha256_array(bytes))
}

fn polymod(values: impl Iterator<Item = u8>) -> u32 {
    const GEN: [u32; 5] = [
        0x3b6a_57b2,
        0x2650_8e6d,
        0x1ea1_19fa,
        0x3d42_33dd,
        0x2a14_62b3,
    ];
    let mut chk: u32 = 1;
    for value in values {
        let top = chk >> 25;
        chk = ((chk & 0x01ff_ffff) << 5) ^ u32::from(value);
        for (bit, generator) in GEN.iter().enumerate() {
            if (top >> bit) & 1 == 1 {
                chk ^= generator;
            }
        }
    }
    chk
}
fn hrp_expand(hrp: &str) -> Vec<u8> {
    let mut out: Vec<u8> = hrp.bytes().map(|b| b >> 5).collect();
    out.push(0);
    out.extend(hrp.bytes().map(|b| b & 31));
    out
}
/// Groups of `from` bits as groups of `to` bits; padded when encoding, strict when decoding.
fn convert_bits(data: &[u8], from: u32, to: u32, pad: bool) -> Option<Vec<u8>> {
    let (mut acc, mut bits, max) = (0u32, 0u32, (1u32 << to) - 1);
    let mut out = Vec::new();
    for &value in data {
        if u32::from(value) >> from != 0 {
            return None;
        }
        acc = (acc << from) | u32::from(value);
        bits += from;
        while bits >= to {
            bits -= to;
            out.push(((acc >> bits) & max) as u8);
        }
    }
    if pad {
        if bits > 0 {
            out.push(((acc << (to - bits)) & max) as u8);
        }
    } else if bits >= from || ((acc << (to - bits)) & max) != 0 {
        return None;
    }
    Some(out)
}

pub(crate) fn hrp(mainnet: bool) -> &'static str {
    if mainnet { "bc" } else { "tb" }
}

/// The native SegWit (v0) address of a public key hash.
pub(crate) fn p2wpkh_address(hash: &[u8; 20], mainnet: bool) -> String {
    let hrp = hrp(mainnet);
    let mut data = vec![0u8];
    data.extend(convert_bits(hash, 8, 5, true).unwrap());
    let mut values = hrp_expand(hrp);
    values.extend(&data);
    values.extend([0u8; 6]);
    let checksum = polymod(values.into_iter()) ^ 1;
    let mut out = format!("{hrp}1");
    for value in data {
        out.push(BECH32[value as usize] as char);
    }
    for i in 0..6 {
        out.push(BECH32[((checksum >> (5 * (5 - i))) & 31) as usize] as char);
    }
    out
}

/// The script an address pays to, on this vault's network: native SegWit (BIP-173), Taproot and
/// later versions (BIP-350), and the two legacy forms. Anything else, and any address of the other
/// network, is refused.
pub(crate) fn script_of(address: &str, mainnet: bool) -> Result<Vec<u8>, &'static str> {
    let prefix = format!("{}1", hrp(mainnet));
    if let Some(rest) = address.strip_prefix(&prefix) {
        require_len(rest.len() >= 8 && address.len() <= 90)?;
        let mut data = Vec::with_capacity(rest.len());
        for byte in rest.bytes() {
            let value = BECH32
                .iter()
                .position(|c| *c == byte)
                .ok_or("ERR_BITCOIN_ADDRESS")?;
            data.push(value as u8);
        }
        let mut values = hrp_expand(hrp(mainnet));
        values.extend(&data);
        let checksum = polymod(values.into_iter());
        let version = data[0];
        // BIP-350: version 0 keeps Bech32, every later version uses Bech32m.
        let expected = if version == 0 { 1 } else { BECH32M_CONST };
        if checksum != expected || version > 16 {
            return Err("ERR_BITCOIN_ADDRESS");
        }
        let program =
            convert_bits(&data[1..data.len() - 6], 5, 8, false).ok_or("ERR_BITCOIN_ADDRESS")?;
        let valid = match version {
            0 => program.len() == 20 || program.len() == 32,
            1 => program.len() == 32,
            _ => (2..=40).contains(&program.len()),
        };
        if !valid {
            return Err("ERR_BITCOIN_ADDRESS");
        }
        let mut script = vec![if version == 0 { 0 } else { 0x50 + version }];
        script.push(program.len() as u8);
        script.extend(program);
        return Ok(script);
    }
    let decoded = bs58::decode(address)
        .into_vec()
        .map_err(|_| "ERR_BITCOIN_ADDRESS")?;
    if decoded.len() != 25 || sha256d(&decoded[..21])[..4] != decoded[21..] {
        return Err("ERR_BITCOIN_ADDRESS");
    }
    let hash = &decoded[1..21];
    let (p2pkh, p2sh) = if mainnet { (0x00, 0x05) } else { (0x6f, 0xc4) };
    if decoded[0] == p2pkh {
        Ok([&[0x76, 0xa9, 0x14][..], hash, &[0x88, 0xac]].concat())
    } else if decoded[0] == p2sh {
        Ok([&[0xa9, 0x14][..], hash, &[0x87]].concat())
    } else {
        Err("ERR_BITCOIN_NETWORK")
    }
}
fn require_len(ok: bool) -> Result<(), &'static str> {
    if ok {
        Ok(())
    } else {
        Err("ERR_BITCOIN_ADDRESS")
    }
}

/// The compressed form (33 bytes) of an MPC key as NEAR writes it (`secp256k1:` and 64 bytes).
pub(crate) fn compressed_key(public_key: &str) -> Result<[u8; 33], &'static str> {
    let decoded = public_key
        .strip_prefix("secp256k1:")
        .and_then(|text| bs58::decode(text).into_vec().ok())
        .filter(|bytes| bytes.len() == 64)
        .ok_or("ERR_BAD_PUBLIC_KEY")?;
    let mut out = [0u8; 33];
    out[0] = 2 + (decoded[63] & 1);
    out[1..].copy_from_slice(&decoded[..32]);
    Ok(out)
}
pub(crate) fn hash160(bytes: &[u8]) -> [u8; 20] {
    env::ripemd160_array(env::sha256_array(bytes))
}

pub(crate) fn outpoint(txid: &str, vout: u32) -> Result<[u8; 36], &'static str> {
    let mut txid: [u8; 32] = hex::decode(txid)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or("ERR_BITCOIN_TXID")?;
    // Explorers show a transaction id reversed.
    txid.reverse();
    let mut out = [0u8; 36];
    out[..32].copy_from_slice(&txid);
    out[32..].copy_from_slice(&vout.to_le_bytes());
    Ok(out)
}
pub(crate) fn var_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    // Every script and count here is under 253.
    out.push(bytes.len() as u8);
    out.extend_from_slice(bytes);
}

/// Inputs, outputs and amounts as the vault takes them; the fee is what the inputs hold beyond
/// the outputs.
pub(crate) fn validate(
    request: &BitcoinTransactionRequest,
    mainnet: bool,
) -> Result<(u64, Vec<Vec<u8>>), &'static str> {
    if request.inputs.is_empty() || request.inputs.len() > MAX_INPUTS {
        return Err("ERR_BITCOIN_INPUTS");
    }
    if request.outputs.is_empty() || request.outputs.len() > MAX_OUTPUTS {
        return Err("ERR_BITCOIN_OUTPUTS");
    }
    let mut seen = Vec::with_capacity(request.inputs.len());
    let mut total_in: u64 = 0;
    for input in &request.inputs {
        let point = outpoint(&input.txid, input.vout)?;
        if seen.contains(&point) {
            return Err("ERR_BITCOIN_INPUT_TWICE");
        }
        seen.push(point);
        if input.value.0 == 0 || input.value.0 > MAX_MONEY {
            return Err("ERR_BITCOIN_AMOUNT");
        }
        total_in = total_in
            .checked_add(input.value.0)
            .ok_or("ERR_BITCOIN_AMOUNT")?;
    }
    let mut scripts = Vec::with_capacity(request.outputs.len());
    let mut total_out: u64 = 0;
    for output in &request.outputs {
        scripts.push(script_of(&output.address, mainnet)?);
        if output.value.0 < DUST_SATS || output.value.0 > MAX_MONEY {
            return Err("ERR_BITCOIN_AMOUNT");
        }
        total_out = total_out
            .checked_add(output.value.0)
            .ok_or("ERR_BITCOIN_AMOUNT")?;
    }
    let fee = total_in
        .checked_sub(total_out)
        .ok_or("ERR_BITCOIN_OUTPUTS_EXCEED_INPUTS")?;
    if fee == 0 || fee > MAX_FEE_SATS {
        return Err("ERR_BITCOIN_FEE");
    }
    Ok((fee, scripts))
}

/// The BIP-143 signature hash of each input (version 2, SIGHASH_ALL), every input being a P2WPKH
/// coin of `key_hash`.
pub(crate) fn sighashes(
    inputs: &[BitcoinInput],
    output_scripts: &[Vec<u8>],
    outputs: &[BitcoinOutput],
    key_hash: &[u8; 20],
) -> Result<Vec<[u8; 32]>, &'static str> {
    let points: Vec<[u8; 36]> = inputs
        .iter()
        .map(|input| outpoint(&input.txid, input.vout))
        .collect::<Result<_, _>>()?;
    let hash_prevouts = sha256d(&points.concat());
    let hash_sequence = sha256d(&DEFAULT_SEQUENCE.to_le_bytes().repeat(inputs.len()));
    let hash_outputs = sha256d(&serialized_outputs(output_scripts, outputs));
    Ok(inputs
        .iter()
        .zip(&points)
        .map(|(input, point)| {
            segwit_digest(
                2,
                &hash_prevouts,
                &hash_sequence,
                point,
                key_hash,
                input.value.0,
                DEFAULT_SEQUENCE,
                &hash_outputs,
                0,
            )
        })
        .collect())
}
/// BIP-143: what one native SegWit input of the account signs (SIGHASH_ALL).
#[allow(clippy::too_many_arguments)]
pub(crate) fn segwit_digest(
    version: u32,
    hash_prevouts: &[u8; 32],
    hash_sequence: &[u8; 32],
    point: &[u8; 36],
    key_hash: &[u8; 20],
    value: u64,
    sequence: u32,
    hash_outputs: &[u8; 32],
    locktime: u32,
) -> [u8; 32] {
    let mut preimage = Vec::with_capacity(182);
    preimage.extend_from_slice(&version.to_le_bytes());
    preimage.extend_from_slice(hash_prevouts);
    preimage.extend_from_slice(hash_sequence);
    preimage.extend_from_slice(point);
    preimage.extend_from_slice(&[0x19, 0x76, 0xa9, 0x14]);
    preimage.extend_from_slice(key_hash);
    preimage.extend_from_slice(&[0x88, 0xac]);
    preimage.extend_from_slice(&value.to_le_bytes());
    preimage.extend_from_slice(&sequence.to_le_bytes());
    preimage.extend_from_slice(hash_outputs);
    preimage.extend_from_slice(&locktime.to_le_bytes());
    preimage.extend_from_slice(&1u32.to_le_bytes());
    sha256d(&preimage)
}
/// What MPC signs for a message by the account's address: the BIP-322 "simple" signature hash for
/// a native SegWit address. BIP-322 has the key sign a transaction that cannot be mined
/// (`to_sign`), spending another (`to_spend`) that commits to the message and the address.
pub(crate) fn message_digest(key_hash: &[u8; 20], message: &[u8]) -> [u8; 32] {
    let (to_spend, _) = message_transactions(key_hash, message);
    let zero = [0u8; 4];
    let mut preimage = Vec::with_capacity(182);
    preimage.extend_from_slice(&zero);
    preimage.extend_from_slice(&sha256d(&[&to_spend[..], &zero].concat()));
    preimage.extend_from_slice(&sha256d(&zero));
    preimage.extend_from_slice(&to_spend);
    preimage.extend_from_slice(&zero);
    preimage.extend_from_slice(&[0x19, 0x76, 0xa9, 0x14]);
    preimage.extend_from_slice(key_hash);
    preimage.extend_from_slice(&[0x88, 0xac]);
    preimage.extend_from_slice(&[0u8; 8]);
    preimage.extend_from_slice(&zero);
    // `to_sign` has one output: no value, OP_RETURN.
    preimage.extend_from_slice(&sha256d(&[0, 0, 0, 0, 0, 0, 0, 0, 1, 0x6a]));
    preimage.extend_from_slice(&zero);
    preimage.extend_from_slice(&1u32.to_le_bytes());
    sha256d(&preimage)
}
/// The ids of BIP-322's `to_spend` and `to_sign` transactions, in the order they are hashed.
pub(crate) fn message_transactions(key_hash: &[u8; 20], message: &[u8]) -> ([u8; 32], [u8; 32]) {
    let tag = env::sha256_array(b"BIP0322-signed-message");
    let message_hash = env::sha256_array([&tag[..], &tag, message].concat());
    let to_spend = sha256d(
        &[
            // Version 0, one input: no coin (32 zeros, index 0xffffffff), script `0 <message hash>`.
            &[0u8; 4][..],
            &[1],
            &[0u8; 32],
            &[0xff; 4],
            &[0x22, 0x00, 0x20],
            &message_hash,
            &[0u8; 4],
            // One output: no value, to the address.
            &[1],
            &[0u8; 8],
            &[0x16, 0x00, 0x14],
            key_hash,
            &[0u8; 4],
        ]
        .concat(),
    );
    let to_sign = sha256d(
        &[
            &[0u8; 4][..],
            &[1],
            &to_spend,
            &[0u8; 4],
            &[0],
            &[0u8; 4],
            &[1],
            &[0u8; 8],
            &[1, 0x6a],
            &[0u8; 4],
        ]
        .concat(),
    );
    (to_spend, to_sign)
}
fn serialized_outputs(scripts: &[Vec<u8>], outputs: &[BitcoinOutput]) -> Vec<u8> {
    let mut out = Vec::new();
    for (script, output) in scripts.iter().zip(outputs) {
        out.extend_from_slice(&output.value.0.to_le_bytes());
        var_bytes(&mut out, script);
    }
    out
}

/// A signature as Bitcoin takes it: DER of (r, s), then SIGHASH_ALL.
pub(crate) fn der_signature(r: &[u8; 32], s: &[u8; 32]) -> Vec<u8> {
    fn integer(out: &mut Vec<u8>, value: &[u8; 32]) {
        let start = value.iter().position(|b| *b != 0).unwrap_or(31);
        let bytes = &value[start..];
        let pad = bytes[0] & 0x80 != 0;
        out.push(0x02);
        out.push(bytes.len() as u8 + u8::from(pad));
        if pad {
            out.push(0);
        }
        out.extend_from_slice(bytes);
    }
    let mut body = Vec::with_capacity(70);
    integer(&mut body, r);
    integer(&mut body, s);
    let mut out = vec![0x30, body.len() as u8];
    out.extend(body);
    out.push(0x01);
    out
}

/// The transaction with its witnesses, and its id (of the form without witnesses, reversed).
pub(crate) fn assemble(
    inputs: &[BitcoinInput],
    output_scripts: &[Vec<u8>],
    outputs: &[BitcoinOutput],
    signatures: &[Vec<u8>],
    key: &[u8; 33],
) -> Result<(Vec<u8>, String), &'static str> {
    let mut ins = vec![inputs.len() as u8];
    for input in inputs {
        ins.extend_from_slice(&outpoint(&input.txid, input.vout)?);
        ins.push(0);
        ins.extend_from_slice(&DEFAULT_SEQUENCE.to_le_bytes());
    }
    let mut outs = vec![outputs.len() as u8];
    outs.extend(serialized_outputs(output_scripts, outputs));
    let version = 2u32.to_le_bytes();
    let lock_time = 0u32.to_le_bytes();
    let mut txid = sha256d(&[&version[..], &ins, &outs, &lock_time].concat());
    txid.reverse();
    let mut raw = [&version[..], &[0x00, 0x01], &ins, &outs].concat();
    for signature in signatures {
        raw.push(2);
        var_bytes(&mut raw, signature);
        var_bytes(&mut raw, key);
    }
    raw.extend_from_slice(&lock_time);
    Ok((raw, hex::encode(txid)))
}

/// An amount in bitcoin, to the satoshi.
pub(crate) fn btc(sats: u64) -> String {
    format!("{}.{:08} BTC", sats / 100_000_000, sats % 100_000_000)
}

/// What an owner reads for a Bitcoin transaction: where each amount goes, and the fee.
pub fn bitcoin_transaction_text(request: &BitcoinTransactionRequest) -> String {
    let total_in: u64 = request
        .inputs
        .iter()
        .fold(0u64, |sum, input| sum.saturating_add(input.value.0));
    let total_out: u64 = request
        .outputs
        .iter()
        .fold(0u64, |sum, output| sum.saturating_add(output.value.0));
    let mut lines = vec!["Send bitcoin from the account:".to_owned()];
    for output in &request.outputs {
        lines.push(format!("- {} to {}", btc(output.value.0), output.address));
    }
    lines.push(format!(
        "Network fee {}, from {} coin{} worth {}",
        btc(total_in.saturating_sub(total_out)),
        request.inputs.len(),
        if request.inputs.len() == 1 { "" } else { "s" },
        btc(total_in)
    ));
    lines.join("\n")
}

fn stored(sequence: u64) -> OwnerBitcoinTransaction {
    read(&tx_key(sequence)).unwrap_or_else(|| env::panic_str("ERR_TRANSACTION_NOT_FOUND"))
}

/// Gives a kept transaction its dates (an agent's held payment, once released).
pub(crate) fn reschedule(sequence: u64, execute_after: u64, expires: u64) {
    let mut tx = stored(sequence);
    tx.execute_after_ns = U64(execute_after);
    tx.expires_at_ns = U64(expires);
    write(&tx_key(sequence), &tx);
}
pub(crate) fn forget(sequence: u64) {
    env::storage_remove(&tx_key(sequence));
}
pub(crate) fn expiry(sequence: u64) -> Option<u64> {
    read::<OwnerBitcoinTransaction>(&tx_key(sequence)).map(|tx| tx.expires_at_ns.0)
}

#[allow(dead_code)]
#[ext_contract(ext_bitcoin_self)]
trait ExtBitcoinSelf {
    fn on_owner_bitcoin_signature(&mut self, sequence: u64, index: u32);
}

impl Vault {
    /// The key Bitcoin is signed with: the EVM wallet's, compressed, with its hash and MPC path.
    pub(crate) fn bitcoin_key(&self, chain_id: u64) -> ([u8; 33], [u8; 20], String) {
        let wallet = self
            .wallets
            .get(&chain_id)
            .unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_FOUND"));
        let public_key = wallet
            .derived_public_key
            .as_deref()
            .unwrap_or_else(|| env::panic_str("ERR_WALLET_NOT_DERIVED"));
        let key = compressed_key(public_key).unwrap_or_else(|e| env::panic_str(e));
        (key, hash160(&key), wallet.mpc_path.clone())
    }
}

impl Vault {
    /// Keeps a transaction to sign, for the owners or for an agent: its number and its fee.
    pub(crate) fn schedule_bitcoin(
        &self,
        request: BitcoinTransactionRequest,
        execute_after: u64,
        expires: u64,
    ) -> Result<(u64, u64), &'static str> {
        let (_, key_hash, _) = self.bitcoin_key(request.chain_id);
        let (fee, scripts) = validate(&request, self.settlement_config.mainnet)?;
        let hashes = sighashes(&request.inputs, &scripts, &request.outputs, &key_hash)?;
        let sequence = read::<u64>(KEY_COUNT).unwrap_or(0).saturating_add(1);
        let inputs = request.inputs.len();
        write(
            &tx_key(sequence),
            &OwnerBitcoinTransaction {
                sequence,
                chain_id: request.chain_id,
                inputs: request.inputs,
                outputs: request.outputs,
                fee: U64(fee),
                sighashes: hashes
                    .into_iter()
                    .map(|hash| Base64VecU8(hash.to_vec()))
                    .collect(),
                signatures: vec![None; inputs],
                asked_at_ns: vec![U64(0); inputs],
                state: OwnerTxState::Scheduled,
                execute_after_ns: U64(execute_after),
                expires_at_ns: U64(expires),
                signed_transaction: None,
                txid: None,
            },
        );
        write(KEY_COUNT, &sequence);
        env::log_str(&format!("OMNIROLES_OWNER_BITCOIN_SCHEDULED:{sequence}"));
        Ok((sequence, fee))
    }

    /// The account's own address on `chain_id`'s key, or nothing before the wallet is derived.
    pub(crate) fn bitcoin_address(&self, chain_id: u64) -> Option<String> {
        let public_key = self.wallets.get(&chain_id)?.derived_public_key.as_deref()?;
        let key = compressed_key(public_key).ok()?;
        Some(p2wpkh_address(
            &hash160(&key),
            self.settlement_config.mainnet,
        ))
    }
}

// The entry points of this module: built only with `bitcoin` (Cargo.toml, features).
#[cfg(feature = "bitcoin")]
#[near]
impl Vault {
    /// The account's Bitcoin address (native SegWit), from the key of its EVM wallet on `chain_id`.
    pub fn get_bitcoin_address(&self, chain_id: u64) -> Option<String> {
        self.bitcoin_address(chain_id)
    }

    /// The script an address pays to on this vault's network (hex), or nothing when the vault
    /// would refuse the address.
    pub fn bitcoin_script(&self, address: String) -> Option<String> {
        script_of(&address, self.settlement_config.mainnet)
            .ok()
            .map(hex::encode)
    }

    /// Owners only: Bitcoin transactions spending the account's coins. Each input is one of the
    /// account's own native SegWit coins; the fee is what the inputs hold beyond the outputs.
    pub fn submit_bitcoin_transactions(
        &mut self,
        transactions: Vec<BitcoinTransactionRequest>,
    ) -> Vec<u64> {
        self.assert_owner();
        require!(
            !transactions.is_empty() && transactions.len() <= MAX_TRANSACTIONS,
            "ERR_TRANSACTION_COUNT"
        );
        let execute_after = env::block_timestamp().saturating_add(self.transaction_delay_ns());
        let expires = execute_after.saturating_add(self.rule_expiration_ns);
        transactions
            .into_iter()
            .map(|request| {
                self.schedule_bitcoin(request, execute_after, expires)
                    .unwrap_or_else(|e| env::panic_str(e))
                    .0
            })
            .collect()
    }

    pub fn get_owner_bitcoin_transaction(&self, sequence: u64) -> Option<OwnerBitcoinTransaction> {
        read(&tx_key(sequence))
    }

    /// Newest first.
    pub fn list_owner_bitcoin_transactions(
        &self,
        before: Option<u64>,
        limit: Option<u64>,
    ) -> Vec<OwnerBitcoinTransaction> {
        let count: u64 = read(KEY_COUNT).unwrap_or(0);
        let limit = limit.unwrap_or(20).min(50) as usize;
        let start = before
            .unwrap_or(count.saturating_add(1))
            .min(count.saturating_add(1));
        (1..start)
            .rev()
            .take(limit)
            .filter_map(|sequence| read(&tx_key(sequence)))
            .collect()
    }

    /// Anyone, once the owners' transaction may start: MPC signs one input's signature hash. An
    /// input may be asked again after a minute if no signature came back.
    pub fn start_owner_bitcoin_input(&mut self, sequence: u64, index: u32) -> Promise {
        self.assert_not_paused();
        let mut tx = stored(sequence);
        let now = env::block_timestamp();
        require!(now >= tx.execute_after_ns.0, "ERR_VETO_WINDOW_OPEN");
        require!(now <= tx.expires_at_ns.0, "ERR_OPERATION_EXPIRED");
        let at = index as usize;
        require!(at < tx.inputs.len(), "ERR_BITCOIN_INPUT");
        require!(tx.signatures[at].is_none(), "ERR_ALREADY_SIGNED");
        // An agent's payment goes on only while the agent holds its role (bitcoin_roles.rs).
        require!(
            self.bitcoin_payment_live(sequence),
            "ERR_MEMBERSHIP_REVOKED"
        );
        require!(
            tx.asked_at_ns[at].0 == 0
                || now >= tx.asked_at_ns[at].0.saturating_add(RESIGN_AFTER_NS),
            "ERR_SIGNED_RECENTLY"
        );
        let (_, _, path) = self.bitcoin_key(tx.chain_id);
        tx.asked_at_ns[at] = U64(now);
        tx.state = OwnerTxState::Signing;
        let digest = hex::encode(&tx.sighashes[at].0);
        write(&tx_key(sequence), &tx);
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(MPC_SIGN_DEPOSIT)
            .with_static_gas(MPC_SIGN_GAS)
            .sign(MpcSignRequest {
                path,
                payload_v2: MpcPayload::Ecdsa(digest),
                domain_id: MPC_DOMAIN_ID,
            })
            .then(
                ext_bitcoin_self::ext(env::current_account_id())
                    .with_static_gas(MPC_CALLBACK_GAS)
                    .on_owner_bitcoin_signature(sequence, index),
            )
    }

    #[private]
    pub fn on_owner_bitcoin_signature(
        &mut self,
        sequence: u64,
        index: u32,
        #[callback_result] result: Result<MpcSignatureResponse, PromiseError>,
    ) {
        let mut tx = stored(sequence);
        let at = index as usize;
        let Ok(response) = result else {
            return;
        };
        let Some(signature) = Self::parse_mpc_signature(response) else {
            return;
        };
        if at >= tx.inputs.len() || tx.signatures[at].is_some() {
            return;
        }
        let Some(address) = self.wallets.get(&tx.chain_id).and_then(|w| w.address) else {
            return;
        };
        let Ok(digest) = <[u8; 32]>::try_from(tx.sighashes[at].0.as_slice()) else {
            return;
        };
        // The same key as the EVM address: the signature recovers to it.
        if !crate::signature_matches(digest, &signature, address) {
            return;
        }
        // s in the lower half, as the network's relay policy requires (BIP-146).
        let low = crate::hyperliquid_roles::low_s(&signature);
        tx.signatures[at] = Some(Base64VecU8(der_signature(&low.r, &low.s)));
        if tx.signatures.iter().all(Option::is_some) && crate::bitcoin_built::is_built(sequence) {
            // Built elsewhere: its other inputs are not the account's to sign, so the vault keeps
            // the signatures and whoever built it assembles it (bitcoin_built.rs).
            tx.state = OwnerTxState::Signed;
            env::log_str(&format!("OMNIROLES_OWNER_BITCOIN_SIGNED:{sequence}:built"));
        } else if tx.signatures.iter().all(Option::is_some) {
            let (key, _, _) = self.bitcoin_key(tx.chain_id);
            let mainnet = self.settlement_config.mainnet;
            let scripts: Vec<Vec<u8>> = tx
                .outputs
                .iter()
                .filter_map(|output| script_of(&output.address, mainnet).ok())
                .collect();
            let signatures: Vec<Vec<u8>> = tx
                .signatures
                .iter()
                .flatten()
                .map(|signature| signature.0.clone())
                .collect();
            if let Ok((raw, txid)) = assemble(&tx.inputs, &scripts, &tx.outputs, &signatures, &key)
            {
                tx.signed_transaction = Some(Base64VecU8(raw));
                env::log_str(&format!("OMNIROLES_OWNER_BITCOIN_SIGNED:{sequence}:{txid}"));
                tx.txid = Some(txid);
                tx.state = OwnerTxState::Signed;
            }
        }
        write(&tx_key(sequence), &tx);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{MpcBigR, MpcScalar};
    use k256::ecdsa::signature::hazmat::PrehashVerifier;
    use k256::ecdsa::{Signature, VerifyingKey};

    // A transaction built and signed by @scure/btc-signer 2.4.1 on testnet (key: 32 bytes of 7):
    // two native SegWit coins of the key, paid to a native SegWit, a Taproot, a legacy and a
    // script-hash address, with change back to the key.
    const UNCOMPRESSED: &str = "989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f631f4d05b3ae518776ee08755a7703e64b2ebc32547504de0b55a142d4ecdf80";
    const OWN: &str = "tb1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j20l03x8";
    const OWN_MAINNET: &str = "bc1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j29e5za5";
    const RAW: &str = "0200000000010201aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000fdffffff02bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0300000000fdffffff05a086010000000000160014670caa79e51d78ed0c583b89ff39d9c49b7199e730750000000000002251209a09f771892f1be2e77ac302ff88d53afdc94e3ad79f66a6065bcf343378a14d204e0000000000001976a914417d4be90d35363267b8f2afafc9531111c41ae488ac102700000000000017a9144a1ab6864f225ba09c30d77f7aa5d9f5505801fb877094000000000000160014a3c6b1ee4a49d9f2af3b3802974744fba924164a0247304402201ed9bd04ca6dc12df044d00ba2f6f91f4e65df274b8db9a7a9bb87c4764f863c0220602e1d367f3a0059fea8ec8be85d95a2280048e6decdbece55b5f8b77f72c9ee012102989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f0247304402203ab1b2b9e307bbba8daf3c5bfaf5c0a486baa3786a6a6c0fb7ff3ae03675d4ae02207017b0989c04b4a04b1a80f938ec531b4ba6fe8a9c32c580fc7824d3f67506f5012102989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f00000000";
    const TXID: &str = "1ea8de518de1298d5bd0705ec9ac5f80129ce29886cdfcc8b7654f6e5080803a";
    const SIGNATURES: [(&str, &str); 2] = [
        (
            "1ed9bd04ca6dc12df044d00ba2f6f91f4e65df274b8db9a7a9bb87c4764f863c",
            "602e1d367f3a0059fea8ec8be85d95a2280048e6decdbece55b5f8b77f72c9ee",
        ),
        (
            "3ab1b2b9e307bbba8daf3c5bfaf5c0a486baa3786a6a6c0fb7ff3ae03675d4ae",
            "7017b0989c04b4a04b1a80f938ec531b4ba6fe8a9c32c580fc7824d3f67506f5",
        ),
    ];

    fn key() -> String {
        format!(
            "secp256k1:{}",
            bs58::encode(hex::decode(UNCOMPRESSED).unwrap()).into_string()
        )
    }
    fn request() -> BitcoinTransactionRequest {
        let input = |txid: &str, vout, value| BitcoinInput {
            txid: txid.to_owned(),
            vout,
            value: U64(value),
        };
        let output = |address: &str, value| BitcoinOutput {
            address: address.to_owned(),
            value: U64(value),
        };
        BitcoinTransactionRequest {
            chain_id: 84532,
            inputs: vec![
                input(&format!("{}01", "aa".repeat(31)), 0, 150_000),
                input(&format!("{}02", "bb".repeat(31)), 3, 50_000),
            ],
            outputs: vec![
                output("tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh", 100_000),
                output(
                    "tb1pngylwuvf9ud79em6cvp0lzx48t7ujn36670kdfsxt08ngvmc59xsuh0yev",
                    30_000,
                ),
                output("mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd", 20_000),
                output("2Mz13zXi614NdVTDQctKzDi2Bezm6ip3x74", 10_000),
                output(OWN, 38_000),
            ],
        }
    }
    fn bytes32(text: &str) -> [u8; 32] {
        hex::decode(text).unwrap().try_into().unwrap()
    }

    #[test]
    fn the_address_is_the_native_segwit_address_of_the_evm_key() {
        let key = compressed_key(&key()).unwrap();
        assert_eq!(
            hex::encode(key),
            "02989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f"
        );
        assert_eq!(p2wpkh_address(&hash160(&key), false), OWN);
        assert_eq!(p2wpkh_address(&hash160(&key), true), OWN_MAINNET);
        // An address pays to its own script, and to no script on the other network.
        assert_eq!(
            hex::encode(script_of(OWN, false).unwrap()),
            format!("0014{}", hex::encode(hash160(&key)))
        );
        assert!(script_of(OWN, true).is_err());
        assert!(script_of(OWN_MAINNET, false).is_err());
        assert!(script_of("mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd", true).is_err());
    }

    #[test]
    fn the_signature_hashes_and_the_transaction_are_the_ones_a_bitcoin_library_makes() {
        let request = request();
        let (fee, scripts) = validate(&request, false).unwrap();
        assert_eq!(fee, 2_000);
        let key = compressed_key(&key()).unwrap();
        let hashes =
            sighashes(&request.inputs, &scripts, &request.outputs, &hash160(&key)).unwrap();
        // The library's signatures verify against the hashes computed here.
        let verifying = VerifyingKey::from_sec1_bytes(&key).unwrap();
        let mut signatures = Vec::new();
        for (hash, (r, s)) in hashes.iter().zip(SIGNATURES) {
            let signature = Signature::from_scalars(bytes32(r), bytes32(s)).unwrap();
            verifying.verify_prehash(hash, &signature).unwrap();
            signatures.push(der_signature(&bytes32(r), &bytes32(s)));
        }
        // And the transaction assembled here is the library's, byte for byte.
        let (raw, txid) = assemble(
            &request.inputs,
            &scripts,
            &request.outputs,
            &signatures,
            &key,
        )
        .unwrap();
        assert_eq!(hex::encode(raw), RAW);
        assert_eq!(txid, TXID);
    }

    #[test]
    fn a_signature_is_minimal_der() {
        let mut r = [0u8; 32];
        r[31] = 1;
        let mut s = [0xffu8; 32];
        s[0] = 0x80;
        let der = der_signature(&r, &s);
        // r: one byte; s: a leading zero keeps it positive.
        assert_eq!(&der[..5], &[0x30, 38, 0x02, 0x01, 0x01]);
        assert_eq!(&der[5..8], &[0x02, 33, 0x00]);
        assert_eq!(*der.last().unwrap(), 0x01);
    }

    #[test]
    fn what_cannot_be_a_transaction_is_refused() {
        let refused = |change: &dyn Fn(&mut BitcoinTransactionRequest)| {
            let mut request = request();
            change(&mut request);
            validate(&request, false).unwrap_err()
        };
        assert_eq!(refused(&|r| r.inputs.clear()), "ERR_BITCOIN_INPUTS");
        assert_eq!(refused(&|r| r.outputs.clear()), "ERR_BITCOIN_OUTPUTS");
        assert_eq!(
            refused(&|r| r.inputs[1] = r.inputs[0].clone()),
            "ERR_BITCOIN_INPUT_TWICE"
        );
        assert_eq!(
            refused(&|r| r.inputs[0].txid = "zz".into()),
            "ERR_BITCOIN_TXID"
        );
        assert_eq!(
            refused(&|r| r.outputs[0].value = U64(293)),
            "ERR_BITCOIN_AMOUNT"
        );
        assert_eq!(
            refused(&|r| r.outputs[0].value = U64(200_000)),
            "ERR_BITCOIN_OUTPUTS_EXCEED_INPUTS"
        );
        // No fee, or a fee above 0.01 BTC, is a mistake.
        assert_eq!(
            refused(&|r| r.outputs[4].value = U64(40_000)),
            "ERR_BITCOIN_FEE"
        );
        assert_eq!(
            refused(&|r| r.inputs[0].value = U64(2_000_000)),
            "ERR_BITCOIN_FEE"
        );
        // A character changed, the other network, a mixed-case or unknown form.
        for address in [
            "tb1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j20l03x9",
            OWN_MAINNET,
            "TB1Q50RTRMJ2F8VL9TEM8QPFW36YLW5JG9J20L03X8",
            "mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPe",
            "0x000000000000000000000000000000000000dEaD",
            "",
        ] {
            assert!(
                refused(&|r| r.outputs[0].address = address.to_owned()).starts_with("ERR_BITCOIN_"),
                "{address}"
            );
        }
    }

    #[test]
    fn the_owners_read_where_each_amount_goes_and_the_fee() {
        assert_eq!(
            bitcoin_transaction_text(&request()),
            "Send bitcoin from the account:\n\
             - 0.00100000 BTC to tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh\n\
             - 0.00030000 BTC to tb1pngylwuvf9ud79em6cvp0lzx48t7ujn36670kdfsxt08ngvmc59xsuh0yev\n\
             - 0.00020000 BTC to mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd\n\
             - 0.00010000 BTC to 2Mz13zXi614NdVTDQctKzDi2Bezm6ip3x74\n\
             - 0.00038000 BTC to tb1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j20l03x8\n\
             Network fee 0.00002000 BTC, from 2 coins worth 0.00200000 BTC"
        );
    }

    /// The vault's own path: the owners submit, anyone starts each input, MPC's answers are
    /// checked against the account's key, and the transaction is the library's.
    #[test]
    fn the_vault_signs_each_input_and_keeps_the_transaction() {
        use crate::onchain_tests::{context, fixture};
        let (mut v, _) = fixture(false, true);
        let wallet = v.wallets.get_mut(&84532).unwrap();
        wallet.derived_public_key = Some(key());
        let mut address = [0u8; 20];
        address.copy_from_slice(&env::keccak256_array(hex::decode(UNCOMPRESSED).unwrap())[12..]);
        wallet.address = Some(address);
        assert_eq!(v.get_bitcoin_address(84532).as_deref(), Some(OWN));
        context("owner.testnet", 5);
        assert_eq!(v.submit_bitcoin_transactions(vec![request()]), vec![1]);
        let answer = |index: usize, recovery_id| {
            let (r, s) = SIGNATURES[index];
            Ok(MpcSignatureResponse::Secp256k1 {
                big_r: MpcBigR {
                    affine_point: format!("02{r}"),
                },
                s: MpcScalar {
                    scalar: s.to_owned(),
                },
                recovery_id,
            })
        };
        // A vault owned by a DAO waits its rule delay; the owners' own multisig would not.
        context("anyone.testnet", 5 + v.rule_delay_ns);
        drop(v.start_owner_bitcoin_input(1, 0));
        // An answer for another digest is not kept.
        for recovery_id in [0, 1] {
            v.on_owner_bitcoin_signature(1, 0, answer(1, recovery_id));
        }
        assert!(v.get_owner_bitcoin_transaction(1).unwrap().signatures[0].is_none());
        for index in [0usize, 1] {
            if index == 1 {
                drop(v.start_owner_bitcoin_input(1, 1));
            }
            // The parity of R is not in a Bitcoin signature: one of the two recovers the key.
            for recovery_id in [0, 1] {
                v.on_owner_bitcoin_signature(1, index as u32, answer(index, recovery_id));
            }
        }
        let tx = v.get_owner_bitcoin_transaction(1).unwrap();
        assert_eq!(tx.state, OwnerTxState::Signed);
        assert_eq!(tx.fee.0, 2_000);
        assert_eq!(hex::encode(tx.signed_transaction.unwrap().0), RAW);
        assert_eq!(tx.txid.as_deref(), Some(TXID));
    }

    /// BIP-322's own vectors (bip-0322/basic-test-vectors.json, version 2.0.0): the message hash
    /// is inside `to_spend`, so its id and `to_sign`'s cover it; the "simple" signatures it gives
    /// for a native SegWit address are over the digest the vault has MPC sign.
    #[test]
    fn a_message_is_signed_as_bip_322_says() {
        use near_sdk::base64::{Engine, engine::general_purpose::STANDARD};
        let script = script_of("bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l", true).unwrap();
        let key_hash: [u8; 20] = script[2..].try_into().unwrap();
        let shown = |mut id: [u8; 32]| {
            id.reverse();
            hex::encode(id)
        };
        for (message, to_spend, to_sign, signatures) in [
            (
                "",
                "c5680aa69bb8d860bf82d4e9cd3504b55dde018de765a91bb566283c545a99a7",
                "1e9654e951a5ba44c8604c4de6c67fd78a27e81dcadcfe1edf638ba3aaebaed6",
                vec![
                    "smpAkcwRAIgM2gBAQqvZX15ZiysmKmQpDrG83avLIT492QBzLnQIxYCIBaTpOaD20qRlEylyxFSeEA2ba9YOixpX8z46TSDtS40ASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI=",
                    "smpAkgwRQIhAPkJ1Q4oYS0htvyuSFHLxRQpFAY56b70UvE7Dxazen0ZAiAtZfFz1S6T6I23MWI2lK/pcNTWncuyL8UL+oMdydVgzAEhAsfxIAMZZEKUPYWI4BruhAQjzFT8FSFSajuFwrDL1Yhy",
                ],
            ),
            (
                "Hello World",
                "b79d196740ad5217771c1098fc4a4b51e0535c32236c71f1ea4d61a2d603352b",
                "88737ae86f2077145f93cc4b153ae9a1cb8d56afa511988c149c5c8c9d93bddf",
                vec![
                    "smpAkcwRAIgZRfIY3p7/DoVTty6YZbWS71bc5Vct9p9Fia83eRmw2QCICK/ENGfwLtptFluMGs2KsqoNSk89pO7F29zJLUx9a/sASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI=",
                    "smpAkgwRQIhAOzyynlqt93lOKJr+wmmxIens//zPzl9tqIOua93wO6MAiBi5n5EyAcPScOjf1lAqIUIQtr3zKNeavYabHyR8eGhowEhAsfxIAMZZEKUPYWI4BruhAQjzFT8FSFSajuFwrDL1Yhy",
                ],
            ),
            (
                "UTF-8 support: öäüéàè 测试文本 \u{1F604}",
                "c8f4f525fe8afb1bc09b44175bd2096f079c98425e8a1be676b712add1fb62f0",
                "8f488e06b89eafd019ec528109eafaf7f1d1811fd617aa1eeb9658f1c1be6586",
                vec![],
            ),
        ] {
            let ids = message_transactions(&key_hash, message.as_bytes());
            assert_eq!(shown(ids.0), to_spend, "{message}");
            assert_eq!(shown(ids.1), to_sign, "{message}");
            let digest = message_digest(&key_hash, message.as_bytes());
            for signature in signatures {
                // A witness of two items: the signature (DER, then SIGHASH_ALL) and the key.
                let witness = STANDARD.decode(&signature[3..]).unwrap();
                assert_eq!(witness[0], 2);
                let der = &witness[2..1 + witness[1] as usize];
                assert_eq!(witness[1 + witness[1] as usize], 1);
                let public_key = &witness[witness.len() - 33..];
                assert_eq!(hash160(public_key), key_hash);
                VerifyingKey::from_sec1_bytes(public_key)
                    .unwrap()
                    .verify_prehash(&digest, &Signature::from_der(der).unwrap())
                    .unwrap();
            }
        }
    }

    #[test]
    fn the_owners_have_a_message_signed_by_the_bitcoin_address() {
        use crate::onchain_tests::{context, fixture};
        use crate::owner_txs::{BIP322_MARKER, PersonalMessage, personal_message_text};
        let (mut v, _) = fixture(false, true);
        v.wallets.get_mut(&84532).unwrap().derived_public_key = Some(key());
        context("owner.testnet", 5);
        let message = b"Address ownership, 3 December 2026".to_vec();
        let sequences = v.submit_bitcoin_messages(vec![PersonalMessage {
            chain_id: 84532,
            message: Base64VecU8(message.clone()),
        }]);
        let kept = v.get_owner_typed_data(sequences[0]).unwrap();
        let key_hash = hash160(&compressed_key(&key()).unwrap());
        assert_eq!(kept.digest.0, message_digest(&key_hash, &message));
        assert_eq!(kept.domain_separator.0, BIP322_MARKER);
        assert_eq!(kept.struct_hash.0, message);
        // Not the digest `personal_sign` would give the same bytes.
        assert_ne!(
            kept.digest.0,
            crate::owner_txs::personal_message_digest(&message)
        );
        assert_eq!(
            personal_message_text(84532, &message, true),
            "Sign this message with the account's Bitcoin address:\n| Address ownership, 3 December 2026"
        );
    }

    #[test]
    #[should_panic(expected = "ERR_OWNER_ONLY")]
    fn only_the_owners_submit_one() {
        use crate::onchain_tests::{context, fixture};
        let (mut v, _) = fixture(false, true);
        context("agent.testnet", 5);
        v.submit_bitcoin_transactions(vec![request()]);
    }
}
