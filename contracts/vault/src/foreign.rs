//! MPC ForeignTx V1 wire encoding, pinned to near/mpc 6326b7d5062fd4eb99afce8dc63c5cc927c8db44.
use crate::*;
use near_sdk::serde::{Deserialize, Serialize};
#[derive(Serialize)]
#[serde(crate = "near_sdk::serde")]
pub(crate) struct VerifyArgs {
    request: near_sdk::serde_json::Value,
    domain_id: u64,
    payload_version: u8,
    expected_payload_hash: String,
}
/// Testnet only: where the first Nomos (`euthyna-accounts.testnet`, without code for it) is asked
/// in vain, this account names the attester's key. Mainnet's Nomos names it itself.
const TESTNET_ATTESTER_REGISTRY: &str = "euthyna-attester.testnet";
/// What the attester signs: this vault, this operation, this chain, this transaction, and
/// whether it is the operation's cancellation. The first line keeps it from being anything else.
pub(crate) fn attestation_message(
    vault: &str,
    op_id: &OperationId,
    chain_id: u64,
    tx_hash: &[u8; 32],
    cancellation: bool,
) -> Vec<u8> {
    let mut message = b"euthyna-settle/1\n".to_vec();
    message.extend_from_slice(&(vault.len() as u32).to_le_bytes());
    message.extend_from_slice(vault.as_bytes());
    message.extend_from_slice(op_id);
    message.extend_from_slice(&chain_id.to_le_bytes());
    message.extend_from_slice(tx_hash);
    message.push(u8::from(cancellation));
    message
}
impl VerifyArgs {
    pub(crate) fn new(
        request: near_sdk::serde_json::Value,
        domain_id: u64,
        expected_payload_hash: String,
    ) -> Self {
        Self {
            request,
            domain_id,
            payload_version: 1,
            expected_payload_hash,
        }
    }
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(crate = "near_sdk::serde")]
pub struct VerifyResponse {
    pub payload_hash: String,
    pub signature: MpcSignatureResponse,
}
/// How final a block must be before NEAR MPC attests it, as MPC names it and writes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub enum Finality {
    Latest,
    Safe,
    Finalized,
}
impl Finality {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Finality::Latest => "Latest",
            Finality::Safe => "Safe",
            Finality::Finalized => "Finalized",
        }
    }
    pub(crate) fn byte(self) -> u8 {
        match self {
            Finality::Latest => 0,
            Finality::Safe => 1,
            Finality::Finalized => 2,
        }
    }
}

/// How the vault settles on an EVM chain: the chain as NEAR MPC knows it (`ForeignChainRpcRequest`
/// in near/mpc: its name in a request, its number in the signed payload) and the finality asked.
#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct EvmSettlement {
    pub name: String,
    pub tag: u8,
    pub finality: Finality,
}

const KEY_SETTLEMENT: &[u8] = b"evm:s:";
fn settlement_key(chain_id: u64) -> Vec<u8> {
    [KEY_SETTLEMENT, &chain_id.to_le_bytes()].concat()
}

/// The chains every vault knows without being told: those NEAR MPC attests on both of its
/// contracts (`get_available_foreign_chains`, read on 4 December 2026), each attestation checked
/// with this encoding on its test network. `Finalized` on mainnet. On testnet `Safe` (minutes
/// instead of the hour or more a finalized head can trail), but for Polygon, whose test network
/// has no safe block.
fn built_in(chain_id: u64, mainnet: bool) -> Option<EvmSettlement> {
    let (name, tag) = match (mainnet, chain_id) {
        (false, 11124) | (true, 2741) => ("Abstract", 0),
        (false, 97) | (true, 56) => ("Bnb", 5),
        (false, 84532) | (true, 8453) => ("Base", 6),
        (false, 421614) | (true, 42161) => ("Arbitrum", 7),
        (false, 80002) | (true, 137) => ("Polygon", 8),
        (false, 998) | (true, 999) => ("HyperEvm", 9),
        (false, 43113) | (true, 43114) => ("Avalanche", 13),
        _ => return None,
    };
    let finality = if mainnet || chain_id == 80002 {
        Finality::Finalized
    } else {
        Finality::Safe
    };
    Some(EvmSettlement {
        name: name.to_owned(),
        tag,
        finality,
    })
}

/// How this vault settles on `chain_id`: what its owners set for it, else what every vault knows.
/// Nothing: NEAR MPC does not attest the chain for this vault (it settles on the attester's word).
pub(crate) fn settlement(chain_id: u64, mainnet: bool) -> Option<EvmSettlement> {
    env::storage_read(&settlement_key(chain_id))
        .map(|bytes| {
            borsh::from_slice(&bytes).unwrap_or_else(|_| env::panic_str("ERR_SETTLEMENT_STATE"))
        })
        .or_else(|| built_in(chain_id, mainnet))
}

/// Whether NEAR MPC attests `chain_id` for this vault, on either network.
pub(crate) fn attestable(chain_id: u64) -> bool {
    settlement(chain_id, true).is_some() || built_in(chain_id, false).is_some()
}

/// The owners' rule for a chain (`SetEvmSettlement`); none takes it back to what every vault knows.
pub(crate) fn store_settlement(chain_id: u64, settlement: Option<&EvmSettlement>) {
    match settlement {
        Some(settlement) => {
            env::storage_write(
                &settlement_key(chain_id),
                &borsh::to_vec(settlement).unwrap(),
            );
        }
        None => {
            env::storage_remove(&settlement_key(chain_id));
        }
    }
}

pub(crate) fn validate_settlement(chain_id: u64, settlement: Option<&EvmSettlement>) {
    require!(chain_id > 0, "ERR_CHAIN_ID");
    if let Some(settlement) = settlement {
        require!(
            !settlement.name.is_empty()
                && settlement.name.len() <= 32
                && settlement
                    .name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric()),
            "ERR_SETTLEMENT_NAME"
        );
    }
}
pub(crate) fn payload_hash(tag: u8, tx: [u8; 32], block: [u8; 32], finality: u8) -> [u8; 32] {
    // V1=0; chain tag; EvmRpcRequest; [BlockHash=0]; finality (Latest=0, Safe=1, Finalized=2);
    // [ExtractedValue::EvmExtractedValue=1::BlockHash=0]. Vec lengths: u32 LE.
    let mut p = vec![0, tag];
    p.extend(tx);
    p.extend(1u32.to_le_bytes());
    p.extend([0, finality]);
    p.extend(1u32.to_le_bytes());
    p.extend([1, 0]);
    p.extend(block);
    env::sha256_array(&p)
}
#[near]
impl Vault {
    pub fn get_address_list(&self, list: String) -> Vec<ListAddress> {
        self.address_lists.get(&list).cloned().unwrap_or_default()
    }
    pub fn get_settlement_config(&self) -> SettlementConfig {
        self.settlement_config.clone()
    }
    /// How this vault settles on an EVM chain; nothing when NEAR MPC does not attest it here.
    pub fn get_evm_settlement(&self, chain_id: u64) -> Option<EvmSettlement> {
        settlement(chain_id, self.settlement_config.mainnet)
    }
    /// Block hash is an untrusted hint bound into the request verified by MPC.
    pub fn settle(&mut self, op_id: OperationId, block_hash: [u8; 32]) -> Promise {
        self.start_settlement(op_id, block_hash, false)
    }
    pub fn settle_cancellation(&mut self, op_id: OperationId, block_hash: [u8; 32]) -> Promise {
        self.start_settlement(op_id, block_hash, true)
    }
    /// For a chain NEAR MPC does not attest (Ethereum, Bitcoin): settles on the word of Euthyna's
    /// attester that the transaction this vault signed was mined. Anyone may bring the
    /// attestation; only its signature counts, by the key Nomos names at that moment.
    ///
    /// It can only end an operation whose transaction the vault holds, and it never returns a
    /// budget, a use or a velocity (a cancellation too stays spent): a false attestation frees a
    /// wallet too early and nothing else. Without one, `release_unconfirmed` still works.
    pub fn settle_attested(
        &mut self,
        op_id: OperationId,
        signature: Base64VecU8,
        cancellation: bool,
    ) -> Promise {
        let op = self
            .operations
            .get(&op_id)
            .expect("ERR_OPERATION_NOT_FOUND");
        require!(
            op.state == OperationState::PossiblySigned,
            "ERR_NOT_POSSIBLY_SIGNED"
        );
        // Where MPC can attest, its proof is the only way.
        require!(
            settlement(op.request.chain_id, self.settlement_config.mainnet).is_none(),
            "ERR_USE_SETTLE"
        );
        require!(!sponsored::is_sponsored(&op_id), "ERR_USE_SETTLE_SPONSORED");
        require!(signature.0.len() == 64, "ERR_ATTESTATION");
        let raw = if cancellation {
            op.cancellation
                .as_ref()
                .and_then(|c| c.signed_transaction.as_ref())
        } else {
            op.signed_transaction.as_ref()
        }
        .expect("ERR_SIGNED_TRANSACTION_REQUIRED");
        let tx_hash = env::keccak256_array(raw);
        let vault = env::current_account_id();
        let nomos: AccountId = vault
            .as_str()
            .split_once('.')
            .and_then(|(_, parent)| parent.parse().ok())
            .unwrap_or_else(|| env::panic_str("ERR_NO_NOMOS"));
        ext_nomos::ext(nomos)
            .with_static_gas(Gas::from_tgas(5))
            .attester_key()
            .then(
                ext_self::ext(vault)
                    .with_static_gas(Gas::from_tgas(45))
                    .on_attester_key(op_id, cancellation, tx_hash, signature, false),
            )
    }
    #[private]
    pub fn on_attester_key(
        &mut self,
        op_id: OperationId,
        cancellation: bool,
        tx_hash: [u8; 32],
        signature: Base64VecU8,
        asked_testnet_registry: bool,
        #[callback_result] key: Result<Option<String>, PromiseError>,
    ) -> PromiseOrValue<bool> {
        // The first Nomos on testnet has no code to name a key and cannot be changed: there, and
        // only there, a parent that cannot answer sends the question to the testnet registry, once.
        if key.is_err() && !asked_testnet_registry && !self.settlement_config.mainnet {
            return PromiseOrValue::Promise(
                ext_nomos::ext(TESTNET_ATTESTER_REGISTRY.parse().unwrap())
                    .with_static_gas(Gas::from_tgas(5))
                    .attester_key()
                    .then(
                        ext_self::ext(env::current_account_id())
                            .with_static_gas(Gas::from_tgas(25))
                            .on_attester_key(op_id, cancellation, tx_hash, signature, true),
                    ),
            );
        }
        PromiseOrValue::Value(self.settle_on_attestation(
            op_id,
            cancellation,
            tx_hash,
            signature,
            key.ok().flatten(),
        ))
    }
    #[private]
    pub fn on_settle_verified(
        &mut self,
        op_id: OperationId,
        cancellation: bool,
        tx_hash: [u8; 32],
        expected_payload_hash: [u8; 32],
        #[callback_result] result: Result<VerifyResponse, PromiseError>,
    ) {
        let Some(op) = self.operations.get(&op_id) else {
            return;
        };
        if op.state != OperationState::PossiblySigned {
            return;
        }
        let raw = if cancellation {
            op.cancellation
                .as_ref()
                .and_then(|c| c.signed_transaction.as_ref())
        } else {
            op.signed_transaction.as_ref()
        };
        if !raw.is_some_and(|raw| env::keccak256_array(raw) == tx_hash) {
            return;
        }
        if result.is_ok_and(|response| response.payload_hash == hex::encode(expected_payload_hash))
        {
            self.release_operation(
                op_id,
                if cancellation {
                    OperationState::Cancelled
                } else {
                    OperationState::Confirmed
                },
                cancellation,
            );
        }
    }
    pub fn release_unconfirmed(&mut self, op_id: OperationId) {
        let op = self
            .operations
            .get(&op_id)
            .expect("ERR_OPERATION_NOT_FOUND");
        require!(
            op.state == OperationState::PossiblySigned,
            "ERR_NOT_POSSIBLY_SIGNED"
        );
        require!(
            env::block_timestamp()
                >= op
                    .possibly_signed_at_ns
                    .expect("ERR_NOT_POSSIBLY_SIGNED")
                    .0
                    .saturating_add(self.settlement_config.unconfirmed_after_ns.0),
            "ERR_UNCONFIRMED_TOO_EARLY"
        );
        sponsored::assert_releasable(&op_id);
        self.release_operation(op_id, OperationState::Unconfirmed, false);
    }
}
impl Vault {
    /// The attestation checked against the key a registry named; false leaves everything as it was.
    fn settle_on_attestation(
        &mut self,
        op_id: OperationId,
        cancellation: bool,
        tx_hash: [u8; 32],
        signature: Base64VecU8,
        key: Option<String>,
    ) -> bool {
        // No key named: nothing is accepted.
        let Some(key) = key
            .and_then(|hex| hex::decode(hex).ok())
            .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
        else {
            return false;
        };
        let Some(op) = self.operations.get(&op_id) else {
            return false;
        };
        if op.state != OperationState::PossiblySigned {
            return false;
        }
        // The transaction may have been replaced while Nomos answered: the hash is read again.
        let raw = if cancellation {
            op.cancellation
                .as_ref()
                .and_then(|c| c.signed_transaction.as_ref())
        } else {
            op.signed_transaction.as_ref()
        };
        if !raw.is_some_and(|raw| env::keccak256_array(raw) == tx_hash) {
            return false;
        }
        let Ok(signature) = <[u8; 64]>::try_from(signature.0) else {
            return false;
        };
        let message = attestation_message(
            env::current_account_id().as_str(),
            &op_id,
            op.request.chain_id,
            &tx_hash,
            cancellation,
        );
        if !env::ed25519_verify(&signature, &message, &key) {
            return false;
        }
        env::log_str(&format!(
            "SETTLED_ATTESTED:{}:{}",
            hex::encode(op_id),
            hex::encode(tx_hash)
        ));
        // Never a rollback: what the operation reserved stays spent, whatever was attested.
        self.release_operation(
            op_id,
            if cancellation {
                OperationState::Cancelled
            } else {
                OperationState::Confirmed
            },
            false,
        );
        true
    }
    fn start_settlement(
        &mut self,
        op_id: OperationId,
        block: [u8; 32],
        cancellation: bool,
    ) -> Promise {
        let op = self
            .operations
            .get(&op_id)
            .expect("ERR_OPERATION_NOT_FOUND");
        require!(
            op.state == OperationState::PossiblySigned,
            "ERR_NOT_POSSIBLY_SIGNED"
        );
        require!(!sponsored::is_sponsored(&op_id), "ERR_USE_SETTLE_SPONSORED");
        let raw = if cancellation {
            op.cancellation
                .as_ref()
                .and_then(|c| c.signed_transaction.as_ref())
        } else {
            op.signed_transaction.as_ref()
        }
        .expect("ERR_SIGNED_TRANSACTION_REQUIRED");
        let tx_hash = env::keccak256_array(raw);
        let chain = settlement(op.request.chain_id, self.settlement_config.mainnet)
            .unwrap_or_else(|| env::panic_str("ERR_FOREIGN_CHAIN_UNAVAILABLE"));
        let (name, finality) = (chain.name.as_str(), chain.finality.name());
        let expected_payload_hash = payload_hash(chain.tag, tx_hash, block, chain.finality.byte());
        let request = VerifyArgs {
            request: near_sdk::serde_json::json!({name: {"tx_id": hex::encode(tx_hash), "extractors": ["BlockHash"], "finality": finality}}),
            domain_id: self.settlement_config.foreign_tx_domain_id,
            payload_version: 1,
            expected_payload_hash: hex::encode(expected_payload_hash),
        };
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(NearToken::from_yoctonear(1))
            .with_static_gas(Gas::from_tgas(15))
            .verify_foreign_transaction(request)
            .then(
                ext_self::ext(env::current_account_id())
                    .with_static_gas(Gas::from_tgas(25))
                    .on_settle_verified(op_id, cancellation, tx_hash, expected_payload_hash),
            )
    }
    pub(crate) fn validate_list_name(list: &str) {
        require!(
            !list.is_empty()
                && list.len() <= 32
                && list.bytes().all(|b| b.is_ascii_lowercase()
                    || b.is_ascii_digit()
                    || b == b'_'
                    || b == b'-'),
            "ERR_ADDRESS_LIST_NAME"
        );
    }
    pub(crate) fn validate_settlement_config(c: &SettlementConfig) {
        require!(c.cancel_after_ns.0 > 0, "ERR_CANCEL_TIMEOUT");
        require!(
            c.unconfirmed_after_ns.0 >= c.cancel_after_ns.0.saturating_add(3_600_000_000_000),
            "ERR_UNCONFIRMED_TIMEOUT"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::test_utils::VMContextBuilder;
    use near_sdk::testing_env;

    #[test]
    fn every_vault_knows_the_chains_mpc_attests_with_their_wire_numbers() {
        testing_env!(VMContextBuilder::new().build());
        // `ForeignChainRpcRequest` in near/mpc (154e90f): Abstract 0, Bnb 5, Base 6, Arbitrum 7,
        // Polygon 8, HyperEvm 9, Avalanche 13.
        let known = |chain_id, mainnet| {
            settlement(chain_id, mainnet).map(|chain| (chain.name, chain.tag, chain.finality))
        };
        assert_eq!(
            known(84532, false),
            Some(("Base".into(), 6, Finality::Safe))
        );
        assert_eq!(
            known(8453, true),
            Some(("Base".into(), 6, Finality::Finalized))
        );
        assert_eq!(
            known(421614, false),
            Some(("Arbitrum".into(), 7, Finality::Safe))
        );
        assert_eq!(known(97, false), Some(("Bnb".into(), 5, Finality::Safe)));
        assert_eq!(
            known(43113, false),
            Some(("Avalanche".into(), 13, Finality::Safe))
        );
        assert_eq!(
            known(998, false),
            Some(("HyperEvm".into(), 9, Finality::Safe))
        );
        assert_eq!(
            known(11124, false),
            Some(("Abstract".into(), 0, Finality::Safe))
        );
        // Polygon's test network has no safe block.
        assert_eq!(
            known(80002, false),
            Some(("Polygon".into(), 8, Finality::Finalized))
        );
        // A test network's id on mainnet, Ethereum, an unknown chain: not attested.
        assert_eq!(known(84532, true), None);
        assert_eq!(known(11155111, false), None);
        assert_eq!(known(1, true), None);
        assert!(attestable(8453) && attestable(84532) && !attestable(1) && !attestable(12345));
    }

    #[test]
    fn the_owners_rule_for_a_chain_comes_first_and_can_be_taken_back() {
        testing_env!(VMContextBuilder::new().build());
        let adi = EvmSettlement {
            name: "Adi".into(),
            tag: 14,
            finality: Finality::Finalized,
        };
        assert_eq!(settlement(36900, true), None);
        store_settlement(36900, Some(&adi));
        assert_eq!(settlement(36900, true), Some(adi.clone()));
        assert!(attestable(36900));
        // Over a chain every vault knows: the owners' rule is the one read.
        store_settlement(
            84532,
            Some(&EvmSettlement {
                name: "Base".into(),
                tag: 6,
                finality: Finality::Finalized,
            }),
        );
        assert_eq!(
            settlement(84532, false).unwrap().finality,
            Finality::Finalized
        );
        store_settlement(84532, None);
        assert_eq!(settlement(84532, false).unwrap().finality, Finality::Safe);
        store_settlement(36900, None);
        assert_eq!(settlement(36900, true), None);
    }

    #[test]
    #[should_panic(expected = "ERR_SETTLEMENT_NAME")]
    fn a_chain_name_mpc_could_not_have_is_refused() {
        validate_settlement(
            1,
            Some(&EvmSettlement {
                name: "Base\",\"x".into(),
                tag: 6,
                finality: Finality::Safe,
            }),
        );
    }

    #[test]
    fn the_payload_hash_carries_the_chain_and_the_finality() {
        testing_env!(VMContextBuilder::new().build());
        let hash = |tag, finality: Finality| payload_hash(tag, [1; 32], [2; 32], finality.byte());
        assert_ne!(hash(6, Finality::Safe), hash(7, Finality::Safe));
        assert_ne!(hash(6, Finality::Safe), hash(6, Finality::Finalized));
    }
}
