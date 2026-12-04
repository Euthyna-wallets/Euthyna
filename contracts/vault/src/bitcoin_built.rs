//! Bitcoin transactions built elsewhere (version 19): what a PSBT carries.
//!
//! An application hands the owners a transaction to sign instead of asking for a payment: a sale,
//! a swap, a transaction with data, or one that other parties fund too. The owners approve the
//! transaction itself, as the vault reads it: every output, the account's coins it spends, and how
//! many inputs are someone else's. The vault signs the account's inputs only (native SegWit,
//! SIGHASH_ALL), one MPC signature each, and keeps the signatures. It does not assemble or send
//! the transaction: the other inputs are not its to sign.
//!
//! What the owners can rely on. A signature covers every input's outpoint and sequence, every
//! output, the version and the lock time, and the amount of the coin it spends (BIP-143). So the
//! outputs shown are the outputs paid, and the account's coins are worth what is shown, or the
//! network refuses the transaction. The amounts of other parties' inputs are not covered by the
//! account's signatures and the vault cannot see Bitcoin: with such inputs the fee is unknown, and
//! the vault shows the most the account can lose instead, its coins less what comes back to it.
use crate::bitcoin::{
    DUST_SATS, KEY_COUNT, MAX_FEE_SATS, MAX_MONEY, OwnerBitcoinTransaction, btc, outpoint, read,
    script_of, segwit_digest, sha256d, tx_key, var_bytes, write,
};
use crate::owner_txs::OwnerTxState;
use crate::*;

const KEY_BUILT: &[u8] = b"own:bb:";
const MAX_INPUTS: usize = 16;
/// Each of the account's inputs is one MPC signature.
const MAX_OWN_INPUTS: usize = 8;
const MAX_OUTPUTS: usize = 16;
/// The longest script shown as it is: a data output of 80 bytes and its two opcodes.
const MAX_SCRIPT: usize = 83;
const OP_RETURN: u8 = 0x6a;

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct BitcoinBuiltInput {
    pub txid: String,
    pub vout: u32,
    pub sequence: u32,
    /// The coin's amount when it is the account's own (native SegWit): the vault signs it.
    /// Nothing for another party's input.
    pub value: Option<U64>,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct BitcoinBuiltOutput {
    /// An address of the vault's network, or
    pub address: Option<String>,
    /// a script that has none (hex), shown to the owners as it is.
    pub script: Option<String>,
    pub value: U64,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct BitcoinBuiltTransaction {
    /// The EVM wallet whose key signs (the same key on every EVM chain).
    pub chain_id: u64,
    /// The account's Bitcoin address. The owners' text says which outputs come back to it; the
    /// vault refuses a transaction that names another address here.
    pub account: String,
    pub version: u32,
    pub locktime: u32,
    pub inputs: Vec<BitcoinBuiltInput>,
    pub outputs: Vec<BitcoinBuiltOutput>,
}

fn built_key(sequence: u64) -> Vec<u8> {
    [KEY_BUILT, &sequence.to_be_bytes()].concat()
}
pub(crate) fn is_built(sequence: u64) -> bool {
    env::storage_has_key(&built_key(sequence))
}

/// What a transaction comes to, once checked.
pub(crate) struct Read {
    own_script: Vec<u8>,
    /// One script per output.
    scripts: Vec<Vec<u8>>,
    /// What the account's coins are worth, and how many of the inputs they are.
    own_value: u64,
    own_inputs: usize,
    /// What the outputs to the account's own address hold.
    back: u64,
    total_out: u64,
}

pub(crate) fn check(
    transaction: &BitcoinBuiltTransaction,
    mainnet: Option<bool>,
) -> Result<Read, &'static str> {
    // The owners' text is written from the action alone, before the vault's network is known.
    let script = |address: &str| match mainnet {
        Some(mainnet) => script_of(address, mainnet),
        None => script_of(address, true).or_else(|_| script_of(address, false)),
    };
    let own_script = script(&transaction.account)?;
    if transaction.version != 1 && transaction.version != 2 {
        return Err("ERR_BITCOIN_VERSION");
    }
    if transaction.inputs.is_empty() || transaction.inputs.len() > MAX_INPUTS {
        return Err("ERR_BITCOIN_INPUTS");
    }
    if transaction.outputs.is_empty() || transaction.outputs.len() > MAX_OUTPUTS {
        return Err("ERR_BITCOIN_OUTPUTS");
    }
    let mut seen = Vec::with_capacity(transaction.inputs.len());
    let (mut own_value, mut own_inputs) = (0u64, 0usize);
    for input in &transaction.inputs {
        let point = outpoint(&input.txid, input.vout)?;
        if seen.contains(&point) {
            return Err("ERR_BITCOIN_INPUT_TWICE");
        }
        seen.push(point);
        if let Some(value) = input.value {
            if value.0 == 0 || value.0 > MAX_MONEY {
                return Err("ERR_BITCOIN_AMOUNT");
            }
            own_value = own_value.checked_add(value.0).ok_or("ERR_BITCOIN_AMOUNT")?;
            own_inputs += 1;
        }
    }
    if own_inputs == 0 || own_inputs > MAX_OWN_INPUTS {
        return Err("ERR_BITCOIN_OWN_INPUTS");
    }
    let mut scripts = Vec::with_capacity(transaction.outputs.len());
    let (mut total_out, mut back) = (0u64, 0u64);
    for output in &transaction.outputs {
        let script = match (&output.address, &output.script) {
            (Some(address), None) => script(address)?,
            (None, Some(script)) => hex::decode(script)
                .ok()
                .filter(|bytes| !bytes.is_empty() && bytes.len() <= MAX_SCRIPT)
                .ok_or("ERR_BITCOIN_SCRIPT")?,
            _ => return Err("ERR_BITCOIN_OUTPUT"),
        };
        // Data carries no value; anything else holds at least what the network relays.
        let data = script[0] == OP_RETURN;
        if output.value.0 > MAX_MONEY || (!data && output.value.0 < DUST_SATS) {
            return Err("ERR_BITCOIN_AMOUNT");
        }
        total_out = total_out
            .checked_add(output.value.0)
            .ok_or("ERR_BITCOIN_AMOUNT")?;
        if script == own_script {
            back += output.value.0;
        }
        scripts.push(script);
    }
    // Every input is the account's: the fee is known, and bounded as for its own sends.
    if own_inputs == transaction.inputs.len() {
        let fee = own_value
            .checked_sub(total_out)
            .ok_or("ERR_BITCOIN_OUTPUTS_EXCEED_INPUTS")?;
        if fee == 0 || fee > MAX_FEE_SATS {
            return Err("ERR_BITCOIN_FEE");
        }
    }
    Ok(Read {
        own_script,
        scripts,
        own_value,
        own_inputs,
        back,
        total_out,
    })
}

/// One digest per input of the account, in the inputs' order.
pub(crate) fn digests(
    transaction: &BitcoinBuiltTransaction,
    scripts: &[Vec<u8>],
    key_hash: &[u8; 20],
) -> Result<Vec<[u8; 32]>, &'static str> {
    let points: Vec<[u8; 36]> = transaction
        .inputs
        .iter()
        .map(|input| outpoint(&input.txid, input.vout))
        .collect::<Result<_, _>>()?;
    let hash_prevouts = sha256d(&points.concat());
    let sequences: Vec<u8> = transaction
        .inputs
        .iter()
        .flat_map(|input| input.sequence.to_le_bytes())
        .collect();
    let hash_sequence = sha256d(&sequences);
    let mut outputs = Vec::new();
    for (script, output) in scripts.iter().zip(&transaction.outputs) {
        outputs.extend_from_slice(&output.value.0.to_le_bytes());
        var_bytes(&mut outputs, script);
    }
    let hash_outputs = sha256d(&outputs);
    Ok(transaction
        .inputs
        .iter()
        .zip(&points)
        .filter_map(|(input, point)| {
            input.value.map(|value| {
                segwit_digest(
                    transaction.version,
                    &hash_prevouts,
                    &hash_sequence,
                    point,
                    key_hash,
                    value.0,
                    input.sequence,
                    &hash_outputs,
                    transaction.locktime,
                )
            })
        })
        .collect())
}

/// What an owner reads before approving it, from the action alone. "The account" is the address
/// the transaction names as such: the vault runs the action only if it is its own.
pub fn built_transaction_text(
    transaction: &BitcoinBuiltTransaction,
) -> Result<String, &'static str> {
    let read = check(transaction, None)?;
    let own_script = &read.own_script;
    let mut lines =
        vec!["Sign a Bitcoin transaction built elsewhere, with the account's coins:".to_owned()];
    for (output, script) in transaction.outputs.iter().zip(&read.scripts) {
        let to = if script == own_script {
            "back to the account".to_owned()
        } else if let Some(address) = &output.address {
            format!("to {address}")
        } else if script[0] == OP_RETURN {
            format!("as data 0x{}", hex::encode(script))
        } else {
            format!("to script 0x{}", hex::encode(script))
        };
        lines.push(format!("- {} {to}", btc(output.value.0)));
    }
    let coins = |count: usize| if count == 1 { "" } else { "s" };
    lines.push(format!(
        "Spends {} coin{} of the account worth {}",
        read.own_inputs,
        coins(read.own_inputs),
        btc(read.own_value)
    ));
    let others = transaction.inputs.len() - read.own_inputs;
    if others == 0 {
        lines.push(format!(
            "Network fee {}",
            btc(read.own_value.saturating_sub(read.total_out))
        ));
    } else {
        lines.push(format!(
            "and {others} input{} of others, whose amounts the account cannot check: the fee is unknown, the account pays {} at most",
            coins(others),
            btc(read.own_value.saturating_sub(read.back))
        ));
    }
    if transaction.locktime != 0 {
        // Below 500,000,000 a lock time is a block height, above it a Unix time (Bitcoin's rule).
        lines.push(if transaction.locktime < 500_000_000 {
            format!("Not valid before block {}", transaction.locktime)
        } else {
            format!("Not valid before Unix time {}", transaction.locktime)
        });
    }
    Ok(lines.join("\n"))
}

// The entry points of this module: built only with `bitcoin` (Cargo.toml, features).
#[cfg(feature = "bitcoin")]
#[near]
impl Vault {
    /// Owners only: Bitcoin transactions built elsewhere, to sign with the account's coins. The
    /// same vote and delay as the account's own sends. Each is kept among the account's Bitcoin
    /// transactions (`get_owner_bitcoin_transaction`: its inputs there are the account's own, one
    /// signature each) and, as it was given, under `get_owner_bitcoin_built`.
    pub fn submit_bitcoin_built_transactions(
        &mut self,
        transactions: Vec<BitcoinBuiltTransaction>,
    ) -> Vec<u64> {
        self.assert_owner();
        self.assert_not_paused();
        require!(
            !transactions.is_empty() && transactions.len() <= 4,
            "ERR_INVALID_BATCH"
        );
        let mainnet = self.settlement_config.mainnet;
        let execute_after = env::block_timestamp().saturating_add(self.transaction_delay_ns());
        let expires = execute_after.saturating_add(self.rule_expiration_ns);
        transactions
            .into_iter()
            .map(|transaction| {
                let (_, key_hash, _) = self.bitcoin_key(transaction.chain_id);
                require!(
                    self.bitcoin_address(transaction.chain_id).as_deref()
                        == Some(transaction.account.as_str()),
                    "ERR_BITCOIN_ACCOUNT"
                );
                let read = check(&transaction, Some(mainnet)).unwrap_or_else(|e| env::panic_str(e));
                let hashes = digests(&transaction, &read.scripts, &key_hash)
                    .unwrap_or_else(|e| env::panic_str(e));
                let sequence = crate::bitcoin::read::<u64>(KEY_COUNT)
                    .unwrap_or(0)
                    .saturating_add(1);
                write(
                    &tx_key(sequence),
                    &OwnerBitcoinTransaction {
                        sequence,
                        chain_id: transaction.chain_id,
                        // The account's own inputs: the ones it signs.
                        inputs: transaction
                            .inputs
                            .iter()
                            .filter_map(|input| {
                                input.value.map(|value| crate::bitcoin::BitcoinInput {
                                    txid: input.txid.clone(),
                                    vout: input.vout,
                                    value,
                                })
                            })
                            .collect(),
                        outputs: Vec::new(),
                        fee: U64(0),
                        sighashes: hashes
                            .into_iter()
                            .map(|hash| Base64VecU8(hash.to_vec()))
                            .collect(),
                        signatures: vec![None; read.own_inputs],
                        asked_at_ns: vec![U64(0); read.own_inputs],
                        state: OwnerTxState::Scheduled,
                        execute_after_ns: U64(execute_after),
                        expires_at_ns: U64(expires),
                        signed_transaction: None,
                        txid: None,
                    },
                );
                write(&built_key(sequence), &transaction);
                write(KEY_COUNT, &sequence);
                env::log_str(&format!(
                    "OMNIROLES_OWNER_BITCOIN_SCHEDULED:{sequence}:built"
                ));
                sequence
            })
            .collect()
    }

    /// Dry run: why the vault would refuse this transaction, or nothing (an empty text).
    pub fn check_bitcoin_built(&self, transaction: BitcoinBuiltTransaction) -> String {
        if self.bitcoin_address(transaction.chain_id).as_deref()
            != Some(transaction.account.as_str())
        {
            return "ERR_BITCOIN_ACCOUNT".to_owned();
        }
        check(&transaction, Some(self.settlement_config.mainnet))
            .err()
            .unwrap_or_default()
            .to_owned()
    }

    /// A transaction built elsewhere, as the owners approved it; nothing for the account's own sends.
    pub fn get_owner_bitcoin_built(&self, sequence: u64) -> Option<BitcoinBuiltTransaction> {
        read(&built_key(sequence))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bitcoin::{compressed_key, hash160};
    use crate::onchain_tests::{context, fixture};
    use crate::types::{MpcBigR, MpcScalar};
    use k256::ecdsa::signature::hazmat::PrehashVerifier;
    use k256::ecdsa::{Signature, VerifyingKey};

    // The key of bitcoin.rs's tests (32 bytes of 7), its testnet address, and a Taproot address.
    const UNCOMPRESSED: &str = "989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f631f4d05b3ae518776ee08755a7703e64b2ebc32547504de0b55a142d4ecdf80";
    const OWN: &str = "tb1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j20l03x8";
    const TAPROOT: &str = "tb1pngylwuvf9ud79em6cvp0lzx48t7ujn36670kdfsxt08ngvmc59xsuh0yev";

    fn key() -> String {
        format!(
            "secp256k1:{}",
            bs58::encode(hex::decode(UNCOMPRESSED).unwrap()).into_string()
        )
    }
    fn own(txid: &str, vout: u32, sequence: u32, value: u64) -> BitcoinBuiltInput {
        BitcoinBuiltInput {
            txid: txid.into(),
            vout,
            sequence,
            value: Some(U64(value)),
        }
    }
    fn to(address: &str, value: u64) -> BitcoinBuiltOutput {
        BitcoinBuiltOutput {
            address: Some(address.into()),
            script: None,
            value: U64(value),
        }
    }
    fn data() -> BitcoinBuiltOutput {
        BitcoinBuiltOutput {
            address: None,
            script: Some("6a0b68656c6c6f20776f726c64".into()),
            value: U64(0),
        }
    }
    /// The transactions @scure/btc-signer 2.4.1 built and signed (version 2, lock time 500):
    /// with another party's input between the account's two, and without.
    fn transaction(mixed: bool) -> BitcoinBuiltTransaction {
        let first = own(&format!("{}01", "aa".repeat(31)), 0, 0xffff_fffe, 150_000);
        let last = own(&format!("{}02", "bb".repeat(31)), 3, 0xffff_fffd, 50_000);
        let other = BitcoinBuiltInput {
            txid: format!("{}03", "cc".repeat(31)),
            vout: 7,
            sequence: 0xffff_ffff,
            value: None,
        };
        BitcoinBuiltTransaction {
            chain_id: 84532,
            account: OWN.into(),
            version: 2,
            locktime: 500,
            inputs: if mixed {
                vec![first, other, last]
            } else {
                vec![first, last]
            },
            outputs: vec![
                to(TAPROOT, 120_000),
                data(),
                to(OWN, if mixed { 140_000 } else { 79_000 }),
            ],
        }
    }
    fn verifies(transaction: &BitcoinBuiltTransaction, signatures: [&str; 2]) {
        let public_key = compressed_key(&key()).unwrap();
        let read = check(transaction, Some(false)).unwrap();
        let hashes = digests(transaction, &read.scripts, &hash160(&public_key)).unwrap();
        assert_eq!(hashes.len(), 2);
        for (hash, signature) in hashes.iter().zip(signatures) {
            let der = hex::decode(signature).unwrap();
            VerifyingKey::from_sec1_bytes(&public_key)
                .unwrap()
                .verify_prehash(hash, &Signature::from_der(&der[..der.len() - 1]).unwrap())
                .unwrap();
        }
    }

    #[test]
    fn the_accounts_inputs_sign_what_scure_signs_with_and_without_another_partys_input() {
        verifies(
            &transaction(true),
            [
                "304402203781d5a139e27d37aa24d20713ef6ec3fb6408a636d070687b0c2261dea1e3890220035dbec3ff43943bad3a1e7ad02a2d84deb9f41ab9150a20f9b8cf032a93bbd901",
                "304402203c441b8f6d4270bce218917ee91a89f8bd06a1cbae784219216a7af35296bbbb0220169bc9a8348c77153bf563e99725430c523baac72fe3b41c2edd16394379337201",
            ],
        );
        verifies(
            &transaction(false),
            [
                "304402202347751305364e200b07c3f009c7a73e2fe26ee860edee1e85546aac166001fe022060feefcad933941d4cd1a055c6a328aa6c92c2ede1b8bfabdf281e6accdaa09001",
                "3044022043f47753bd4163916a3509e8f9e15affef6eec2c676562e0c0ef0405e6bacca202200e5f0c375374ce350f771df56eb81e05f85ee1e08d0ac10485df8ff5fcb1c48601",
            ],
        );
        // A signature commits to everything shown: another lock time, sequence or output is another digest.
        let public_key = compressed_key(&key()).unwrap();
        let digest = |transaction: &BitcoinBuiltTransaction| {
            let read = check(transaction, Some(false)).unwrap();
            digests(transaction, &read.scripts, &hash160(&public_key)).unwrap()[0]
        };
        let base = digest(&transaction(true));
        for change in [
            (|t: &mut BitcoinBuiltTransaction| t.locktime = 501)
                as fn(&mut BitcoinBuiltTransaction),
            |t| t.inputs[1].sequence = 0,
            |t| t.inputs[1].vout = 8,
            |t| t.outputs[0].value = U64(120_001),
            |t| t.outputs[1].script = Some("6a0b68656c6c6f20776f726c65".into()),
            |t| t.version = 1,
        ] {
            let mut other = transaction(true);
            change(&mut other);
            assert_ne!(digest(&other), base);
        }
    }

    #[test]
    fn the_owners_read_every_output_and_what_the_account_can_lose() {
        assert_eq!(
            built_transaction_text(&transaction(false)).unwrap(),
            format!(
                "Sign a Bitcoin transaction built elsewhere, with the account's coins:\n- 0.00120000 BTC to {TAPROOT}\n- 0.00000000 BTC as data 0x6a0b68656c6c6f20776f726c64\n- 0.00079000 BTC back to the account\nSpends 2 coins of the account worth 0.00200000 BTC\nNetwork fee 0.00001000 BTC\nNot valid before block 500"
            )
        );
        // With another party's input the fee cannot be known: the most the account pays is shown.
        assert_eq!(
            built_transaction_text(&transaction(true)).unwrap(),
            format!(
                "Sign a Bitcoin transaction built elsewhere, with the account's coins:\n- 0.00120000 BTC to {TAPROOT}\n- 0.00000000 BTC as data 0x6a0b68656c6c6f20776f726c64\n- 0.00140000 BTC back to the account\nSpends 2 coins of the account worth 0.00200000 BTC\nand 1 input of others, whose amounts the account cannot check: the fee is unknown, the account pays 0.00060000 BTC at most\nNot valid before block 500"
            )
        );
        let mut timed = transaction(false);
        timed.locktime = 1_800_000_000;
        assert!(
            built_transaction_text(&timed)
                .unwrap()
                .ends_with("Not valid before Unix time 1800000000")
        );
        // A script that is neither an address nor data is shown as it is.
        let mut bare = transaction(false);
        bare.outputs[1] = BitcoinBuiltOutput {
            address: None,
            script: Some("51".into()),
            value: U64(1_000),
        };
        bare.outputs[2].value = U64(78_000);
        assert!(
            built_transaction_text(&bare)
                .unwrap()
                .contains("- 0.00001000 BTC to script 0x51\n")
        );
    }

    #[test]
    fn what_cannot_be_shown_or_signed_is_refused() {
        let refused = |change: fn(&mut BitcoinBuiltTransaction)| {
            let mut t = transaction(true);
            change(&mut t);
            check(&t, Some(false)).err()
        };
        assert_eq!(refused(|_| {}), None);
        assert_eq!(refused(|t| t.version = 3), Some("ERR_BITCOIN_VERSION"));
        // None of the account's coins, the same coin twice, a coin without an amount of its own.
        assert_eq!(
            refused(|t| t.inputs.retain(|input| input.value.is_none())),
            Some("ERR_BITCOIN_OWN_INPUTS")
        );
        assert_eq!(
            refused(|t| t.inputs[2] = t.inputs[0].clone()),
            Some("ERR_BITCOIN_INPUT_TWICE")
        );
        assert_eq!(
            refused(|t| t.inputs[0].value = Some(U64(0))),
            Some("ERR_BITCOIN_AMOUNT")
        );
        // An output that is both an address and a script, or neither; a script too long; an
        // address of the other network; value on nothing; dust.
        assert_eq!(
            refused(|t| t.outputs[0].script = Some("51".into())),
            Some("ERR_BITCOIN_OUTPUT")
        );
        assert_eq!(
            refused(|t| t.outputs[1].script = None),
            Some("ERR_BITCOIN_OUTPUT")
        );
        assert_eq!(
            refused(|t| t.outputs[1].script = Some(format!("6a{}", "00".repeat(83)))),
            Some("ERR_BITCOIN_SCRIPT")
        );
        assert_eq!(
            refused(|t| t.outputs[0].address =
                Some("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4".into())),
            Some("ERR_BITCOIN_ADDRESS")
        );
        assert_eq!(
            refused(|t| t.outputs[0].value = U64(293)),
            Some("ERR_BITCOIN_AMOUNT")
        );
        // Every input the account's: the fee is known, and bounded like its own sends.
        let alone = |change: fn(&mut BitcoinBuiltTransaction)| {
            let mut t = transaction(false);
            change(&mut t);
            check(&t, Some(false)).err()
        };
        assert_eq!(alone(|_| {}), None);
        assert_eq!(
            alone(|t| t.outputs[2].value = U64(80_000)),
            Some("ERR_BITCOIN_FEE")
        );
        assert_eq!(
            alone(|t| t.outputs[2].value = U64(80_001)),
            Some("ERR_BITCOIN_OUTPUTS_EXCEED_INPUTS")
        );
        assert_eq!(
            alone(|t| t.inputs[0].value = Some(U64(2_000_000))),
            Some("ERR_BITCOIN_FEE")
        );
    }

    fn vault() -> Vault {
        let (mut v, _) = fixture(false, true);
        v.wallets.get_mut(&84532).unwrap().derived_public_key = Some(key());
        context("owner.testnet", 5);
        v
    }

    #[test]
    fn the_vault_keeps_it_signs_the_accounts_inputs_and_assembles_nothing() {
        let mut v = vault();
        let sequences = v.submit_bitcoin_built_transactions(vec![transaction(true)]);
        let kept = v.get_owner_bitcoin_transaction(sequences[0]).unwrap();
        // Among the account's Bitcoin transactions, with the inputs it signs: its own two.
        assert_eq!(kept.inputs.len(), 2);
        assert_eq!(kept.inputs[1].txid, format!("{}02", "bb".repeat(31)));
        assert!(kept.outputs.is_empty());
        assert_eq!(kept.sighashes.len(), 2);
        assert_eq!(v.check_bitcoin_built(transaction(true)), "");
        let mut dust = transaction(true);
        dust.outputs[0].value = U64(1);
        assert_eq!(v.check_bitcoin_built(dust), "ERR_BITCOIN_AMOUNT");
        let mut elsewhere = transaction(true);
        elsewhere.account = TAPROOT.into();
        assert_eq!(v.check_bitcoin_built(elsewhere), "ERR_BITCOIN_ACCOUNT");
        let given = v.get_owner_bitcoin_built(sequences[0]).unwrap();
        assert_eq!((given.inputs.len(), given.locktime), (3, 500));
        // The account's own sends are not "built".
        assert!(v.get_owner_bitcoin_built(sequences[0] + 1).is_none());
        // MPC answers for each of the account's inputs (r and s of scure's signatures above).
        let mut address = [0u8; 20];
        address.copy_from_slice(&env::keccak256_array(hex::decode(UNCOMPRESSED).unwrap())[12..]);
        v.wallets.get_mut(&84532).unwrap().address = Some(address);
        let signatures = [
            (
                "3781d5a139e27d37aa24d20713ef6ec3fb6408a636d070687b0c2261dea1e389",
                "035dbec3ff43943bad3a1e7ad02a2d84deb9f41ab9150a20f9b8cf032a93bbd9",
            ),
            (
                "3c441b8f6d4270bce218917ee91a89f8bd06a1cbae784219216a7af35296bbbb",
                "169bc9a8348c77153bf563e99725430c523baac72fe3b41c2edd163943793372",
            ),
        ];
        context("anyone.testnet", 5 + v.rule_delay_ns);
        for (index, (r, s)) in signatures.into_iter().enumerate() {
            drop(v.start_owner_bitcoin_input(sequences[0], index as u32));
            // The parity of R is not in a Bitcoin signature: one of the two recovers the key.
            for recovery_id in [0, 1] {
                v.on_owner_bitcoin_signature(
                    sequences[0],
                    index as u32,
                    Ok(MpcSignatureResponse::Secp256k1 {
                        big_r: MpcBigR {
                            affine_point: format!("02{r}"),
                        },
                        s: MpcScalar {
                            scalar: s.to_owned(),
                        },
                        recovery_id,
                    }),
                );
            }
        }
        // Done once both are kept: nothing is assembled, the other input is not the vault's to sign.
        let tx = v.get_owner_bitcoin_transaction(sequences[0]).unwrap();
        assert_eq!(tx.state, OwnerTxState::Signed);
        assert!(tx.signed_transaction.is_none() && tx.txid.is_none());
        assert_eq!(
            hex::encode(&tx.signatures[1].as_ref().unwrap().0),
            "304402203c441b8f6d4270bce218917ee91a89f8bd06a1cbae784219216a7af35296bbbb0220169bc9a8348c77153bf563e99725430c523baac72fe3b41c2edd16394379337201"
        );
    }

    #[test]
    #[should_panic(expected = "ERR_BITCOIN_ACCOUNT")]
    fn a_transaction_that_names_another_address_as_the_account_is_refused() {
        let mut v = vault();
        let mut t = transaction(true);
        // The text would say "back to the account" of an address that is not: never run.
        t.account = TAPROOT.into();
        v.submit_bitcoin_built_transactions(vec![t]);
    }

    #[test]
    #[should_panic(expected = "ERR_OWNER_ONLY")]
    fn only_the_owners_submit_one() {
        let mut v = vault();
        context("agent.testnet", 5);
        v.submit_bitcoin_built_transactions(vec![transaction(true)]);
    }
}
