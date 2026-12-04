//! A vault reduced to what only it can do: know who the owner and the agents are, keep each
//! role's budget and each chain's nonce, and ask NEAR MPC for a signature. What a request means
//! (which bytes to sign, what it costs) is asked of the role's adapter, a contract the owner chose.
//!
//! Prototype: one owner, named by its NEAR account; no delays, holds or recovery. Built with
//! `inline`, the same rule runs inside the kernel (`execute_inline`), which is the vault as it is
//! built today and the baseline of the measure.
use near_sdk::json_types::U128;
use near_sdk::serde::Serialize;
use near_sdk::store::{IterableMap, LookupMap};
use near_sdk::{
    AccountId, Gas, NearToken, PanicOnDefault, Promise, PromiseError, env, near, require,
    serde_json,
};

const MPC_SIGN_GAS: Gas = Gas::from_tgas(15);
const MPC_SIGN_DEPOSIT: NearToken = NearToken::from_yoctonear(1);
const ADAPTER_GAS: Gas = Gas::from_tgas(10);
const CALLBACK_GAS: Gas = Gas::from_tgas(40);
const SIGNED_GAS: Gas = Gas::from_tgas(10);
const MPC_PATH: &str = "kernel/evm";

#[near(serializers = [borsh, json])]
#[derive(Clone)]
pub struct Role {
    pub agent: AccountId,
    /// The contract that reads this role's requests.
    pub adapter: AccountId,
    /// The adapter's own parameters, as JSON the kernel does not read.
    pub params: String,
    pub chain_id: u64,
    pub budget: U128,
    pub spent: U128,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, PartialEq, Debug)]
pub enum State {
    Evaluating,
    Signing,
    Signed,
    Refused,
    Failed,
}

#[near(serializers = [borsh, json])]
#[derive(Clone)]
pub struct Operation {
    pub role: String,
    pub nonce: u64,
    pub state: State,
    pub spend: U128,
    pub digest: Option<[u8; 32]>,
    pub unsigned_transaction: Option<Vec<u8>>,
    pub signature: Option<String>,
    pub refusal: Option<String>,
}

/// What an adapter answers, whatever its rule.
#[near(serializers = [json])]
pub struct Decision {
    pub digest: [u8; 32],
    pub spend: U128,
    pub unsigned_transaction: Vec<u8>,
}

#[derive(Serialize)]
#[serde(crate = "near_sdk::serde")]
struct SignArgs {
    request: SignRequest,
}
#[derive(Serialize)]
#[serde(crate = "near_sdk::serde")]
struct SignRequest {
    path: String,
    payload_v2: Payload,
    domain_id: u64,
}
#[derive(Serialize)]
#[serde(crate = "near_sdk::serde")]
enum Payload {
    Ecdsa(String),
}

#[near(contract_state)]
#[derive(PanicOnDefault)]
pub struct Kernel {
    owner: AccountId,
    mpc: AccountId,
    roles: IterableMap<String, Role>,
    nonces: LookupMap<u64, u64>,
    operations: IterableMap<u64, Operation>,
    next_operation: u64,
}

#[near]
impl Kernel {
    #[init]
    pub fn new(owner: AccountId, mpc: AccountId) -> Self {
        Self {
            owner,
            mpc,
            roles: IterableMap::new(b"r"),
            nonces: LookupMap::new(b"n"),
            operations: IterableMap::new(b"o"),
            next_operation: 0,
        }
    }

    /// The owner gives an agent a role: an adapter, its parameters, a budget.
    pub fn put_role(&mut self, name: String, role: Role) {
        require!(env::predecessor_account_id() == self.owner, "ERR_OWNER");
        require!(role.spent.0 == 0, "ERR_SPENT");
        self.roles.insert(name, role);
    }

    pub fn get_role(&self, name: String) -> Option<Role> {
        self.roles.get(&name).cloned()
    }

    pub fn get_operation(&self, id: u64) -> Option<Operation> {
        self.operations.get(&id).cloned()
    }

    /// An agent's request, read by its role's adapter: one more contract call than `execute_inline`.
    pub fn execute(&mut self, role: String, request: String) -> Promise {
        let (id, held) = self.open(&role);
        // The adapter's arguments, written here so that the kernel reads neither JSON.
        let args = format!(
            "{{\"params\":{},\"request\":{},\"nonce\":{}}}",
            held.params,
            request,
            self.operations.get(&id).unwrap().nonce
        );
        Promise::new(held.adapter)
            .function_call(
                "evaluate".to_string(),
                args.into_bytes(),
                NearToken::from_yoctonear(0),
                ADAPTER_GAS,
            )
            .then(Promise::new(env::current_account_id()).function_call(
                "on_evaluated".to_string(),
                serde_json::to_vec(&serde_json::json!({ "id": id })).unwrap(),
                NearToken::from_yoctonear(0),
                CALLBACK_GAS,
            ))
    }

    /// The same request with the rule compiled into the kernel, as the vault is built today.
    #[cfg(feature = "inline")]
    pub fn execute_inline(&mut self, role: String, request: String) -> Promise {
        let (id, held) = self.open(&role);
        let nonce = self.operations.get(&id).unwrap().nonce;
        let params: rule::Params =
            serde_json::from_str(&held.params).unwrap_or_else(|_| env::panic_str("ERR_PARAMS"));
        let request: rule::Request =
            serde_json::from_str(&request).unwrap_or_else(|_| env::panic_str("ERR_REQUEST"));
        let decision =
            rule::evaluate(&params, &request, nonce).unwrap_or_else(|error| env::panic_str(&error));
        self.sign(
            id,
            Decision {
                digest: decision.digest,
                spend: decision.spend,
                unsigned_transaction: decision.unsigned_transaction,
            },
        )
        .unwrap_or_else(|error| env::panic_str(&error))
    }

    #[private]
    pub fn on_evaluated(
        &mut self,
        id: u64,
        #[callback_result] decision: Result<Decision, PromiseError>,
    ) -> Option<Promise> {
        let refused = match decision {
            Ok(decision) => match self.sign(id, decision) {
                Ok(promise) => return Some(promise),
                Err(error) => error,
            },
            // The adapter refused the request, or is not there.
            Err(_) => "ERR_ADAPTER_REFUSED".to_string(),
        };
        self.close(id, State::Refused, Some(refused), false);
        None
    }

    #[private]
    pub fn on_signed(
        &mut self,
        id: u64,
        #[callback_result] signature: Result<serde_json::Value, PromiseError>,
    ) -> bool {
        match signature {
            Ok(signature) => {
                let operation = self.operations.get_mut(&id).expect("ERR_OPERATION");
                operation.state = State::Signed;
                operation.signature = Some(signature.to_string());
                true
            }
            Err(_) => {
                self.close(id, State::Failed, Some("ERR_MPC".into()), true);
                false
            }
        }
    }
}

impl Kernel {
    /// Checks the caller against the role and takes the chain's next nonce for a new operation.
    fn open(&mut self, role: &str) -> (u64, Role) {
        let held = self
            .roles
            .get(role)
            .cloned()
            .unwrap_or_else(|| env::panic_str("ERR_ROLE"));
        require!(env::predecessor_account_id() == held.agent, "ERR_AGENT");
        let nonce = self.nonces.get(&held.chain_id).copied().unwrap_or(0);
        self.nonces.insert(held.chain_id, nonce + 1);
        let id = self.next_operation;
        self.next_operation += 1;
        self.operations.insert(
            id,
            Operation {
                role: role.to_string(),
                nonce,
                state: State::Evaluating,
                spend: U128(0),
                digest: None,
                unsigned_transaction: None,
                signature: None,
                refusal: None,
            },
        );
        (id, held)
    }

    /// The kernel's own part of every rule: the budget, then the signature. Whatever the adapter
    /// answered, no more than the role's budget is ever spent.
    fn sign(&mut self, id: u64, decision: Decision) -> Result<Promise, String> {
        let name = self
            .operations
            .get(&id)
            .expect("ERR_OPERATION")
            .role
            .clone();
        let role = self.roles.get_mut(&name).expect("ERR_ROLE");
        let spent = role
            .spent
            .0
            .checked_add(decision.spend.0)
            .ok_or("ERR_BUDGET")?;
        if spent > role.budget.0 {
            return Err("ERR_BUDGET".into());
        }
        role.spent = U128(spent);
        let operation = self.operations.get_mut(&id).expect("ERR_OPERATION");
        operation.state = State::Signing;
        operation.spend = decision.spend;
        operation.digest = Some(decision.digest);
        operation.unsigned_transaction = Some(decision.unsigned_transaction);
        let args = SignArgs {
            request: SignRequest {
                path: MPC_PATH.into(),
                payload_v2: Payload::Ecdsa(hex::encode(decision.digest)),
                domain_id: 0,
            },
        };
        Ok(Promise::new(self.mpc.clone())
            .function_call(
                "sign".to_string(),
                serde_json::to_vec(&args).unwrap(),
                MPC_SIGN_DEPOSIT,
                MPC_SIGN_GAS,
            )
            .then(Promise::new(env::current_account_id()).function_call(
                "on_signed".to_string(),
                serde_json::to_vec(&serde_json::json!({ "id": id })).unwrap(),
                NearToken::from_yoctonear(0),
                SIGNED_GAS,
            )))
    }

    /// Ends an operation that signed nothing: its nonce goes back when it was the last taken, and
    /// what it had taken from the budget is returned.
    fn close(&mut self, id: u64, state: State, refusal: Option<String>, spent: bool) {
        let operation = self.operations.get_mut(&id).expect("ERR_OPERATION");
        operation.state = state;
        operation.refusal = refusal;
        let (name, nonce, spend) = (operation.role.clone(), operation.nonce, operation.spend.0);
        let role = self.roles.get_mut(&name).expect("ERR_ROLE");
        if spent {
            role.spent = U128(role.spent.0 - spend);
        }
        let chain = role.chain_id;
        if self.nonces.get(&chain).copied() == Some(nonce + 1) {
            self.nonces.insert(chain, nonce);
        }
    }
}
