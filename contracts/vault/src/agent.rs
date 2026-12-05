//! An agent's way into the vault for every chain but EVM (which has `prepare` and `authorize`):
//! one `check`, one `execute`, one `release_unconfirmed`, one `settle_solana`. A request names its
//! chain; the vault admits it as every chain does (admission.rs) and signs it with NEAR MPC.
//!
//! An agent's NEAR key lists the methods it may call: since version 22 these few names instead of
//! one family per chain, so an agent paired before version 22 is paired again.
use crate::*;

/// What an agent asks for, by chain.
#[near(serializers = [json])]
#[derive(Clone)]
pub enum AgentRequest {
    /// SOL or an SPL token to a listed recipient. `token_2022_decimals`: the token's decimals when
    /// it is a Token-2022 mint (its transfer names them).
    Solana {
        request: solana::SolanaTransferRequest,
        token_2022_decimals: Option<u8>,
    },
    /// An instruction of a listed Solana program.
    SolanaProgram(solana_programs::SolanaProgramRequest),
    /// NEAR or a NEP-141 token to a listed recipient.
    Near(near_tokens::NearTransferRequest),
    /// A call of a listed NEAR contract.
    NearCall(near_calls::NearCallRequest),
    /// Bitcoin to a listed address.
    Bitcoin(bitcoin_roles::BitcoinPaymentRequest),
    /// A Hyperliquid order, cancellation or transfer.
    Hyperliquid(hyperliquid_roles::HyperliquidRequest),
    /// An EIP-712 message (a Permit2 approval, a CoW order or its cancellation).
    TypedData(typed_roles::TypedDataAgentRequest),
    /// Euros to a voted beneficiary, by bank transfer.
    Bank {
        beneficiary: u32,
        amount: U128,
        reference: String,
    },
}

/// Whether `execute` would take a request now, and why not.
#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq)]
pub struct AgentCheck {
    pub allowed: bool,
    pub reason: Option<String>,
}

/// An agent's operation, by chain: what `execute` (or `prepare`, for EVM) started.
// A view's answer, made once and serialized: its size does not matter.
#[allow(clippy::large_enum_variant)]
#[near(serializers = [json])]
#[derive(Clone)]
pub enum AgentOperation {
    Evm(Operation),
    #[cfg(feature = "near")]
    Near(near_tokens::NearOperation),
    #[cfg(feature = "near")]
    NearCall(near_calls::NearCallOperation),
    #[cfg(feature = "solana")]
    Solana(solana::SolanaOperation),
    #[cfg(feature = "solana")]
    SolanaProgram(solana_programs::SolanaProgramOperation),
    #[cfg(feature = "hyperliquid")]
    Hyperliquid(hyperliquid_roles::HyperliquidOperation),
    #[cfg(feature = "typed")]
    TypedData(typed_roles::TypedDataOperation),
    #[cfg(feature = "bitcoin")]
    Bitcoin(bitcoin_roles::BitcoinOperation),
    #[cfg(feature = "bank")]
    Bank(bank::BankPayout),
}

impl AgentCheck {
    fn of(allowed: bool, reason: Option<String>) -> Self {
        Self { allowed, reason }
    }
}

#[near]
impl Vault {
    /// An agent's operation, whatever its chain.
    pub fn get_agent_operation(&self, op_id: OperationId) -> Option<AgentOperation> {
        if let Some(operation) = self.operations.get(&op_id) {
            return Some(AgentOperation::Evm(operation.clone()));
        }
        #[cfg(feature = "near")]
        if let Some(operation) = self.get_near_operation(op_id) {
            return Some(AgentOperation::Near(operation));
        }
        #[cfg(feature = "near")]
        if let Some(operation) = self.get_near_call(op_id) {
            return Some(AgentOperation::NearCall(operation));
        }
        #[cfg(feature = "solana")]
        if let Some(operation) = self.get_solana_operation(op_id) {
            return Some(AgentOperation::Solana(operation));
        }
        #[cfg(feature = "solana")]
        if let Some(operation) = self.get_solana_program_operation(op_id) {
            return Some(AgentOperation::SolanaProgram(operation));
        }
        #[cfg(feature = "hyperliquid")]
        if let Some(operation) = self.get_hyperliquid_operation(op_id) {
            return Some(AgentOperation::Hyperliquid(operation));
        }
        #[cfg(feature = "typed")]
        if let Some(operation) = self.get_typed_data_operation(op_id) {
            return Some(AgentOperation::TypedData(operation));
        }
        #[cfg(feature = "bitcoin")]
        if let Some(operation) = self.get_bitcoin_operation(op_id) {
            return Some(AgentOperation::Bitcoin(operation));
        }
        #[cfg(feature = "bank")]
        if let Some(payout) = self.get_bank_payout(op_id) {
            return Some(AgentOperation::Bank(payout));
        }
        None
    }

    /// The operation an agent started in `role` with this reference. A euro payout whose transfer
    /// is queued is the payout, not its transfer.
    pub fn get_agent_operation_by_reference(
        &self,
        role: String,
        reference: String,
    ) -> Option<AgentOperation> {
        #[cfg(feature = "bank")]
        if let Some(payout) = self.get_bank_payout_by_reference(role.clone(), reference.clone()) {
            return Some(AgentOperation::Bank(payout));
        }
        let op_id = *self.references.get(&ReferenceKey { role, reference })?;
        self.get_agent_operation(op_id)
    }

    /// Whether `member` may have `request` executed in `role` now. Nothing is reserved.
    pub fn check(&self, role: String, member: AccountId, request: AgentRequest) -> AgentCheck {
        match request {
            #[cfg(feature = "solana")]
            AgentRequest::Solana { request, .. } => {
                let check = self.check_solana(role, member, request);
                AgentCheck::of(check.allowed, check.reason)
            }
            #[cfg(feature = "solana")]
            AgentRequest::SolanaProgram(request) => {
                let check = self.check_solana_program(role, member, request);
                AgentCheck::of(check.allowed, check.reason)
            }
            #[cfg(feature = "near")]
            AgentRequest::Near(request) => {
                let check = self.check_near(role, member, request);
                AgentCheck::of(check.allowed, check.reason)
            }
            #[cfg(feature = "near")]
            AgentRequest::NearCall(request) => {
                let check = self.check_near_call(role, member, request);
                AgentCheck::of(check.allowed, check.reason)
            }
            #[cfg(feature = "bitcoin")]
            AgentRequest::Bitcoin(request) => {
                let check = self.check_bitcoin(role, member, request);
                AgentCheck::of(check.allowed, check.reason)
            }
            #[cfg(feature = "hyperliquid")]
            AgentRequest::Hyperliquid(request) => {
                let check = self.check_hyperliquid(role, member, request);
                AgentCheck::of(check.allowed, check.reason)
            }
            #[cfg(feature = "typed")]
            AgentRequest::TypedData(request) => {
                let check = self.check_typed_data(role, member, request);
                AgentCheck::of(check.allowed, check.reason)
            }
            #[cfg(feature = "bank")]
            AgentRequest::Bank {
                beneficiary,
                amount,
                reference,
            } => {
                let check = self.check_bank_payout(role, member, beneficiary, amount, reference);
                AgentCheck::of(check.allowed, check.reason)
            }
            #[allow(unreachable_patterns)]
            _ => AgentCheck::of(false, Some(NOT_IN_THIS_BUILD.to_owned())),
        }
    }

    /// The calling agent's request, in `role`: admitted, then signed (or held, as its role says).
    #[payable]
    pub fn execute(&mut self, role: String, request: AgentRequest) -> PromiseOrValue<()> {
        match request {
            #[cfg(feature = "solana")]
            AgentRequest::Solana {
                request,
                token_2022_decimals,
            } => self.execute_solana(role, request, token_2022_decimals),
            #[cfg(feature = "solana")]
            AgentRequest::SolanaProgram(request) => self.execute_solana_program(role, request),
            #[cfg(feature = "near")]
            AgentRequest::Near(request) => self.execute_near(role, request),
            #[cfg(feature = "near")]
            AgentRequest::NearCall(request) => self.execute_near_call(role, request),
            #[cfg(feature = "bitcoin")]
            AgentRequest::Bitcoin(request) => self.execute_bitcoin(role, request),
            #[cfg(feature = "hyperliquid")]
            AgentRequest::Hyperliquid(request) => self.execute_hyperliquid(role, request),
            #[cfg(feature = "typed")]
            AgentRequest::TypedData(request) => self.sign_typed_data(role, request),
            #[cfg(feature = "bank")]
            AgentRequest::Bank {
                beneficiary,
                amount,
                reference,
            } => PromiseOrValue::Promise(self.request_bank_payout(
                role,
                beneficiary,
                amount,
                reference,
            )),
            #[allow(unreachable_patterns)]
            _ => env::panic_str(NOT_IN_THIS_BUILD),
        }
    }

    /// An operation signed but never seen on its chain, past the settlement window: it gives back
    /// what it held (budget, use, role, nonce). Open to anyone; whatever its chain.
    pub fn release_unconfirmed(&mut self, op_id: OperationId) {
        if self.operations.contains_key(&op_id) {
            return self.release_evm_unconfirmed(op_id);
        }
        #[cfg(feature = "solana")]
        if solana::has_operation(&op_id) {
            return self.release_solana_unconfirmed(op_id);
        }
        #[cfg(feature = "solana")]
        if solana_programs::has_operation(&op_id) {
            return self.release_solana_program_unconfirmed(op_id);
        }
        #[cfg(feature = "near")]
        if near_tokens::has_operation(&op_id) {
            return self.release_near_unconfirmed(op_id);
        }
        #[cfg(feature = "near")]
        if near_calls::has_operation(&op_id) {
            return self.release_near_call_unconfirmed(op_id);
        }
        env::panic_str("ERR_OPERATION_NOT_FOUND")
    }

    /// A Solana operation the vault signed, settled on NEAR MPC's attestation of its transaction.
    /// Open to anyone; a transfer or a program's instruction alike.
    #[cfg(feature = "solana")]
    pub fn settle_solana(&mut self, op_id: OperationId) -> Promise {
        if solana_programs::has_operation(&op_id) {
            return self.settle_solana_program(op_id);
        }
        self.settle_solana_transfer(op_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::test_utils::VMContextBuilder;
    use near_sdk::testing_env;

    #[test]
    fn a_request_names_its_chain_as_an_externally_tagged_enum() {
        let near: AgentRequest = near_sdk::serde_json::from_str(
            r#"{"Near":{"token":"usdc.testnet","receiver_id":"card.testnet","amount":"5","reference":"r1","memo":null}}"#,
        )
        .unwrap();
        assert!(matches!(near, AgentRequest::Near(_)));
        let bank: AgentRequest = near_sdk::serde_json::from_str(
            r#"{"Bank":{"beneficiary":3,"amount":"100","reference":"rent"}}"#,
        )
        .unwrap();
        assert!(matches!(bank, AgentRequest::Bank { beneficiary: 3, .. }));
        // No chain, or one the vault does not know: not a request.
        assert!(near_sdk::serde_json::from_str::<AgentRequest>(r#"{"Tron":{}}"#).is_err());
        assert!(near_sdk::serde_json::from_str::<AgentRequest>(r#"{}"#).is_err());
    }

    #[test]
    #[should_panic(expected = "ERR_OPERATION_NOT_FOUND")]
    fn releasing_an_operation_of_no_chain_is_refused() {
        testing_env!(VMContextBuilder::new().build());
        let mut vault = Vault::new(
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
        vault.release_unconfirmed([7; 32]);
    }

    #[test]
    fn an_unknown_operation_or_reference_is_nothing() {
        testing_env!(VMContextBuilder::new().build());
        let vault = Vault::new(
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
        assert!(vault.get_agent_operation([7; 32]).is_none());
        assert!(
            vault
                .get_agent_operation_by_reference("ops".into(), "inv-1".into())
                .is_none()
        );
    }
}
