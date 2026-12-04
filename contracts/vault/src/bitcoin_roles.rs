//! Bitcoin paid by agents (version 18).
//!
//! A role lists the addresses its agents may pay, the budget the payments and their fees are
//! charged to (in satoshis), and the most one transaction may pay in fee. An agent asks for one
//! payment: the coins to spend, the recipient, the amount, and what comes back to the account as
//! change. The vault builds the transaction itself: one output to the recipient, one to the
//! account's own address. It is kept and signed as the owners' Bitcoin transactions are
//! (`bitcoin.rs`): one MPC signature per input, started by anyone.
//!
//! Nothing here waits for the Bitcoin network. The budget is spent when the vault accepts the
//! payment and never comes back once an input may be signed, so the vault needs no proof that the
//! transaction was mined, and a coin spent twice costs the role's budget, not the account. What
//! the agent says of a coin is not trusted either: BIP-143 commits each signature to its input's
//! amount, so a misstated amount gives a transaction the network refuses.
use near_sdk::borsh::{BorshDeserialize, BorshSerialize};

use crate::bitcoin::{BitcoinInput, BitcoinOutput, BitcoinTransactionRequest, script_of};
use crate::holds::{HOLD_TTL_NS, HeldKind, VELOCITY_BITCOIN};
use crate::solana::SolanaCheck;
use crate::*;

const KEY_PERMISSIONS: &[u8] = b"btc:p:";
const KEY_OPERATION: &[u8] = b"btc:o:";
/// The payment a transaction belongs to, by the transaction's number.
const KEY_BY_SEQUENCE: &[u8] = b"btc:s:";
const MAX_PERMISSIONS: usize = 8;
const MAX_RECIPIENTS: usize = 32;
/// A held payment's transaction cannot start: it has no date yet.
const NOT_YET: u64 = u64::MAX;

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct BitcoinPermission {
    /// Addresses that may be paid, as they are written (any type the vault can pay).
    pub recipients: Vec<String>,
    /// Budget charged with the amount and the fee, in satoshis.
    pub allowance: AllowanceKey,
    /// The most one transaction may pay in fee, in satoshis.
    pub max_fee: U64,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct BitcoinPaymentRequest {
    /// The EVM wallet whose key signs (the same key on every EVM chain).
    pub chain_id: u64,
    /// The account's own native SegWit coins to spend.
    pub inputs: Vec<BitcoinInput>,
    pub to: String,
    pub amount: U64,
    /// What comes back to the account's address; zero for none. The fee is the rest.
    pub change: U64,
    pub reference: String,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct BitcoinOperation {
    pub op_id: OperationId,
    pub member: AccountId,
    pub role: String,
    pub reference: String,
    /// The transaction, among the account's Bitcoin transactions (`get_owner_bitcoin_transaction`).
    pub sequence: u64,
    pub consumption: AllowanceConsumption,
    pub created_at_ns: U64,
    /// Held, then never released: nothing was signed and the budget was given back.
    pub dropped: bool,
}

fn read<T: BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key).map(|bytes| {
        T::try_from_slice(&bytes).unwrap_or_else(|_| env::panic_str("ERR_BITCOIN_STATE"))
    })
}
fn write<T: BorshSerialize>(key: &[u8], value: &T) {
    env::storage_write(
        key,
        &borsh::to_vec(value).unwrap_or_else(|_| env::panic_str("ERR_BITCOIN_STATE")),
    );
}
fn key(prefix: &[u8], suffix: &[u8]) -> Vec<u8> {
    [prefix, suffix].concat()
}
pub(crate) fn permissions_of(role: &str) -> Vec<BitcoinPermission> {
    read(&key(KEY_PERMISSIONS, role.as_bytes())).unwrap_or_default()
}
pub(crate) fn set_permissions(role: &str, permissions: Vec<BitcoinPermission>) {
    let storage_key = key(KEY_PERMISSIONS, role.as_bytes());
    if permissions.is_empty() {
        env::storage_remove(&storage_key);
    } else {
        write(&storage_key, &permissions);
    }
}
/// An address counts when it is one of either network: the vault pays only those of its own.
pub(crate) fn validate_permissions(permissions: &[BitcoinPermission]) {
    require!(
        permissions.len() <= MAX_PERMISSIONS,
        "ERR_BITCOIN_PERMISSIONS"
    );
    for permission in permissions {
        require!(
            !permission.recipients.is_empty() && permission.recipients.len() <= MAX_RECIPIENTS,
            "ERR_BITCOIN_RECIPIENTS"
        );
        require!(
            permission.recipients.iter().all(
                |address| script_of(address, true).is_ok() || script_of(address, false).is_ok()
            ),
            "ERR_BITCOIN_ADDRESS"
        );
        require!(
            permission.max_fee.0 > 0 && permission.max_fee.0 <= crate::bitcoin::MAX_FEE_SATS,
            "ERR_BITCOIN_FEE"
        );
    }
}
fn operation(op_id: &OperationId) -> Option<BitcoinOperation> {
    read(&key(KEY_OPERATION, op_id))
}
fn of_sequence(sequence: u64) -> Option<BitcoinOperation> {
    read::<OperationId>(&key(KEY_BY_SEQUENCE, &sequence.to_be_bytes()))
        .as_ref()
        .and_then(operation)
}

/// What a payment charges and the transaction it becomes.
struct Admitted {
    allowance: AllowanceKey,
    charge: u128,
    transaction: BitcoinTransactionRequest,
}

// The entry points of this module: built only with `bitcoin` (Cargo.toml, features).
#[cfg(feature = "bitcoin")]
#[near]
impl Vault {
    pub fn get_bitcoin_permissions(&self, role: String) -> Vec<BitcoinPermission> {
        permissions_of(&role)
    }

    pub fn get_bitcoin_operation(&self, op_id: OperationId) -> Option<BitcoinOperation> {
        operation(&op_id)
    }

    /// The agent's payment a Bitcoin transaction belongs to; nothing for the owners' own.
    pub fn get_bitcoin_operation_by_sequence(&self, sequence: u64) -> Option<BitcoinOperation> {
        of_sequence(sequence)
    }

    pub fn get_bitcoin_operation_by_reference(
        &self,
        role: String,
        reference: String,
    ) -> Option<BitcoinOperation> {
        self.references
            .get(&ReferenceKey { role, reference })
            .and_then(operation)
    }

    /// Dry run: would `execute_bitcoin` accept this from `member`?
    pub fn check_bitcoin(
        &self,
        role: String,
        member: AccountId,
        request: BitcoinPaymentRequest,
    ) -> SolanaCheck {
        let reason = self
            .bitcoin_admitted(&role, &member, &request, env::block_timestamp())
            .err();
        SolanaCheck {
            allowed: reason.is_none(),
            reason: reason.map(str::to_owned),
        }
    }

    /// Agent: one payment, checked, charged to the role's budget and sent to be signed. The first
    /// input is signed in this call; anyone starts the others (`start_owner_bitcoin_input`).
    pub fn execute_bitcoin(
        &mut self,
        role: String,
        request: BitcoinPaymentRequest,
    ) -> PromiseOrValue<()> {
        self.assert_not_paused();
        let member = env::predecessor_account_id();
        let now = env::block_timestamp();
        let Admitted {
            allowance,
            charge,
            transaction,
        } = self
            .bitcoin_admitted(&role, &member, &request, now)
            .unwrap_or_else(|reason| env::panic_str(&format!("ERR_PERMISSION_DENIED:{reason}")));

        // Spent now: no later step gives it back once an input may be signed.
        let budget = self
            .allowances
            .get_mut(&allowance)
            .expect("ERR_ALLOWANCE_NOT_FOUND");
        Self::refill_allowance(budget, now);
        require!(
            charge <= budget.balance.0.saturating_sub(budget.reserved.0),
            "ERR_ALLOWANCE_EXCEEDED"
        );
        budget.balance = U128(budget.balance.0 - charge);
        let membership = self
            .memberships
            .get_mut(&MembershipKey {
                role: role.clone(),
                member: member.clone(),
            })
            .expect("ERR_MEMBERSHIP_NOT_FOUND");
        membership.used_uses = membership.used_uses.saturating_add(1);
        let reference_key = ReferenceKey {
            role: role.clone(),
            reference: request.reference.clone(),
        };
        require!(
            !self.references.contains_key(&reference_key),
            "ERR_REFERENCE_ALREADY_USED"
        );
        let op_id = self.next_agent_operation_id(&member, 0);
        self.references.insert(reference_key, op_id);

        let gate = self.gate(&role, VELOCITY_BITCOIN, Some(charge), now);
        let held = gate.needs_cosign || gate.release_after_ns.is_some();
        let (execute_after, expires) = if held {
            (NOT_YET, NOT_YET)
        } else {
            (now, now.saturating_add(HOLD_TTL_NS))
        };
        let (sequence, _) = self
            .schedule_bitcoin(transaction, execute_after, expires)
            .unwrap_or_else(|e| env::panic_str(e));
        write(&key(KEY_BY_SEQUENCE, &sequence.to_be_bytes()), &op_id);
        write(
            &key(KEY_OPERATION, &op_id),
            &BitcoinOperation {
                op_id,
                member: member.clone(),
                role: role.clone(),
                reference: request.reference,
                sequence,
                consumption: AllowanceConsumption {
                    key: allowance,
                    amount: U128(charge),
                    calls_only: false,
                },
                created_at_ns: U64(now),
                dropped: false,
            },
        );
        env::log_str(&format!(
            "OMNIROLES_BITCOIN_OPERATION:{}:{sequence}",
            hex::encode(op_id)
        ));
        if self.hold_if_gated(HeldKind::Bitcoin, op_id, &role, &member, gate, now) {
            return PromiseOrValue::Value(());
        }
        PromiseOrValue::Promise(self.start_owner_bitcoin_input(sequence, 0))
    }
}

impl Vault {
    /// The role, the membership, the recipient, the fee and the budget, in that order.
    fn bitcoin_admitted(
        &self,
        role: &str,
        member: &AccountId,
        request: &BitcoinPaymentRequest,
        now: u64,
    ) -> Result<Admitted, &'static str> {
        if self.paused {
            return Err("ERR_PAUSED");
        }
        if request.reference.is_empty() {
            return Err("ERR_EMPTY_REFERENCE");
        }
        crate::types::request_size_ok(&request.reference, 0)?;
        let state = self.roles.get(role).ok_or("ERR_ROLE_NOT_FOUND")?;
        if !state.config.enabled {
            return Err("ERR_ROLE_DISABLED");
        }
        // A role voted with a Guard before #241 waits for a vote without it.
        if state.config.guard_required {
            return Err("ERR_GUARD_RETIRED");
        }
        let membership = self
            .memberships
            .get(&MembershipKey {
                role: role.to_owned(),
                member: member.clone(),
            })
            .ok_or("ERR_MEMBERSHIP_NOT_FOUND")?;
        if !membership.active
            || now < membership.starts_at_ns.0
            || membership.ends_at_ns.is_some_and(|end| now > end.0)
            || membership.max_uses.is_some_and(|max| {
                membership
                    .used_uses
                    .saturating_add(membership.reserved_uses)
                    >= max
            })
        {
            return Err("ERR_MEMBERSHIP_UNAVAILABLE");
        }
        let own = self
            .bitcoin_address(request.chain_id)
            .ok_or("ERR_WALLET_NOT_DERIVED")?;
        if request.to == own {
            return Err("ERR_SELF_TRANSFER");
        }
        // The address as the owners wrote it: another spelling of it is not listed.
        let permission = permissions_of(role)
            .into_iter()
            .find(|permission| permission.recipients.contains(&request.to))
            .ok_or("FunctionNotAllowed")?;
        let mut outputs = vec![BitcoinOutput {
            address: request.to.clone(),
            value: request.amount,
        }];
        if request.change.0 > 0 {
            outputs.push(BitcoinOutput {
                address: own,
                value: request.change,
            });
        }
        let transaction = BitcoinTransactionRequest {
            chain_id: request.chain_id,
            inputs: request.inputs.clone(),
            outputs,
        };
        // Amounts, dust, the recipient's network and the fee's own bounds.
        let (fee, _) = crate::bitcoin::validate(&transaction, self.settlement_config.mainnet)?;
        if fee > permission.max_fee.0 {
            return Err("ERR_BITCOIN_FEE");
        }
        let charge = u128::from(request.amount.0) + u128::from(fee);
        let mut budget = self
            .allowances
            .get(&permission.allowance)
            .ok_or("ERR_ALLOWANCE_NOT_FOUND")?
            .clone();
        Self::refill_allowance(&mut budget, now);
        if charge > budget.balance.0.saturating_sub(budget.reserved.0) {
            return Err("allowanceExceeded");
        }
        Ok(Admitted {
            allowance: permission.allowance,
            charge,
            transaction,
        })
    }

    /// Whether a transaction's coins may still be sent to MPC: always for the owners' own; for an
    /// agent's payment, while the agent holds its role. Suspending an agent stops a payment whose
    /// coins are not all signed yet.
    pub(crate) fn bitcoin_payment_live(&self, sequence: u64) -> bool {
        of_sequence(sequence).is_none_or(|op| {
            self.memberships
                .get(&MembershipKey {
                    role: op.role,
                    member: op.member,
                })
                .is_some_and(|membership| membership.active)
        })
    }

    /// A held payment the role's co-signer or delay released: its transaction may be signed for a
    /// day from now, and its first input is.
    #[cfg(feature = "bitcoin")]
    pub(crate) fn start_bitcoin(&mut self, op_id: OperationId) -> Promise {
        let op = operation(&op_id).unwrap_or_else(|| env::panic_str("ERR_OPERATION_NOT_FOUND"));
        let now = env::block_timestamp();
        crate::bitcoin::reschedule(op.sequence, now, now.saturating_add(HOLD_TTL_NS));
        self.start_owner_bitcoin_input(op.sequence, 0)
    }

    /// A held payment that expired: nothing was signed, so its transaction is forgotten and the
    /// budget comes back.
    pub(crate) fn drop_held_bitcoin(&mut self, op_id: OperationId) {
        let Some(mut op) = operation(&op_id) else {
            return;
        };
        crate::bitcoin::forget(op.sequence);
        self.refund_spent(std::slice::from_ref(&op.consumption));
        op.dropped = true;
        write(&key(KEY_OPERATION, &op_id), &op);
    }
}

/// Forgets a payment whose transaction can no longer be signed (purge.rs).
pub(crate) fn purge_one(op_id: &OperationId, now: u64) -> bool {
    let Some(op) = operation(op_id) else {
        return false;
    };
    // A held payment has no date yet.
    let ended = if op.dropped {
        Some(op.created_at_ns.0)
    } else {
        crate::bitcoin::expiry(op.sequence).filter(|expires| *expires != NOT_YET)
    };
    if !ended.is_some_and(|since| crate::purge::old_enough(since, now)) {
        return false;
    }
    crate::bitcoin::forget(op.sequence);
    env::storage_remove(&key(KEY_BY_SEQUENCE, &op.sequence.to_be_bytes()));
    env::storage_remove(&key(KEY_OPERATION, op_id));
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::onchain_tests::{context, fixture};
    use crate::purge::{PURGE_AFTER_NS, PurgeKind};

    // The key of bitcoin.rs's tests (32 bytes of 7) and its testnet address.
    const UNCOMPRESSED: &str = "989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f631f4d05b3ae518776ee08755a7703e64b2ebc32547504de0b55a142d4ecdf80";
    const OWN: &str = "tb1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j20l03x8";
    const PAYEE: &str = "tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh";
    const OTHER: &str = "mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd";
    const BUDGET: AllowanceKey = [7; 32];
    const AGENT: &str = "agent.testnet";

    /// A role `btc` that pays PAYEE from a budget of 200,000 sats, 3,000 sats of fee at most.
    fn setup(configure: impl FnOnce(&mut RoleConfig)) -> Vault {
        let (mut v, _) = fixture(false, true);
        v.wallets.get_mut(&84532).unwrap().derived_public_key = Some(format!(
            "secp256k1:{}",
            bs58::encode(hex::decode(UNCOMPRESSED).unwrap()).into_string()
        ));
        let mut config = Vault::dao_gas_config();
        configure(&mut config);
        for change in [
            RuleChange::SetRole {
                role: "btc".into(),
                config,
            },
            RuleChange::GrantMembership {
                role: "btc".into(),
                member: AGENT.parse().unwrap(),
                kind: MembershipKind::Agent,
                starts_at_ns: U64(0),
                ends_at_ns: None,
                max_uses: None,
            },
            RuleChange::SetAllowance {
                key: BUDGET,
                balance: U128(200_000),
                refill: U128(0),
                max_refill: U128(200_000),
                period_ns: 0,
            },
            RuleChange::SetBitcoinPermissions {
                role: "btc".into(),
                permissions: vec![BitcoinPermission {
                    recipients: vec![PAYEE.into()],
                    allowance: BUDGET,
                    max_fee: U64(3_000),
                }],
            },
        ] {
            Vault::validate_rule_change(&change);
            v.apply_rule_change(change, 1);
        }
        context(AGENT, 10);
        v
    }
    fn payment(reference: &str) -> BitcoinPaymentRequest {
        BitcoinPaymentRequest {
            chain_id: 84532,
            inputs: vec![BitcoinInput {
                txid: "ab".repeat(32),
                vout: 1,
                value: U64(150_000),
            }],
            to: PAYEE.into(),
            amount: U64(100_000),
            change: U64(48_000),
            reference: reference.into(),
        }
    }
    fn reason(v: &Vault, request: BitcoinPaymentRequest) -> Option<String> {
        v.check_bitcoin("btc".into(), AGENT.parse().unwrap(), request)
            .reason
    }
    fn balance(v: &Vault) -> u128 {
        v.allowances.get(&BUDGET).unwrap().balance.0
    }

    #[test]
    fn an_agent_pays_a_listed_address_and_the_amount_and_fee_leave_the_budget() {
        let mut v = setup(|_| {});
        assert_eq!(reason(&v, payment("inv-1")), None);
        drop(v.execute_bitcoin("btc".into(), payment("inv-1")));
        // The vault wrote the outputs itself: the payee, then the change to the account.
        let tx = v.get_owner_bitcoin_transaction(1).unwrap();
        let outputs: Vec<(&str, u64)> = tx
            .outputs
            .iter()
            .map(|output| (output.address.as_str(), output.value.0))
            .collect();
        assert_eq!(outputs, vec![(PAYEE, 100_000), (OWN, 48_000)]);
        assert_eq!(tx.fee.0, 2_000);
        // Its first input went to MPC in the same call, and it may be signed for a day.
        assert_eq!(tx.asked_at_ns[0].0, 10);
        assert_eq!(tx.expires_at_ns.0, 10 + HOLD_TTL_NS);
        assert_eq!(balance(&v), 200_000 - 102_000);
        let op = v
            .get_bitcoin_operation_by_reference("btc".into(), "inv-1".into())
            .unwrap();
        assert_eq!((op.sequence, op.consumption.amount.0), (1, 102_000));
        assert_eq!(v.get_bitcoin_operation(op.op_id).unwrap().member, AGENT);
        let membership = v
            .get_membership("btc".into(), AGENT.parse().unwrap())
            .unwrap();
        assert_eq!((membership.used_uses, membership.reserved_uses), (1, 0));
        // What is left does not cover a second one.
        assert_eq!(
            reason(&v, payment("inv-2")).as_deref(),
            Some("allowanceExceeded")
        );
    }

    #[test]
    #[should_panic(expected = "ERR_REFERENCE_ALREADY_USED")]
    fn a_reference_pays_once() {
        let mut v = setup(|_| {});
        let small = || BitcoinPaymentRequest {
            amount: U64(10_000),
            change: U64(138_000),
            ..payment("inv-1")
        };
        drop(v.execute_bitcoin("btc".into(), small()));
        drop(v.execute_bitcoin("btc".into(), small()));
    }

    #[test]
    fn what_the_role_does_not_allow_is_refused() {
        let v = setup(|_| {});
        let with = |change: fn(&mut BitcoinPaymentRequest)| {
            let mut request = payment("inv-1");
            change(&mut request);
            reason(&v, request)
        };
        // An address the owners did not list, the account itself, another network's address.
        assert_eq!(
            with(|r| r.to = OTHER.into()).as_deref(),
            Some("FunctionNotAllowed")
        );
        assert_eq!(
            with(|r| r.to = OWN.into()).as_deref(),
            Some("ERR_SELF_TRANSFER")
        );
        assert_eq!(
            with(|r| r.to = PAYEE.to_uppercase()).as_deref(),
            Some("FunctionNotAllowed")
        );
        // A fee above the role's, no fee, change under the network's minimum, more than the coins.
        assert_eq!(
            with(|r| r.change = U64(46_999)).as_deref(),
            Some("ERR_BITCOIN_FEE")
        );
        assert_eq!(
            with(|r| r.change = U64(50_000)).as_deref(),
            Some("ERR_BITCOIN_FEE")
        );
        assert_eq!(
            with(|r| r.change = U64(293)).as_deref(),
            Some("ERR_BITCOIN_AMOUNT")
        );
        assert_eq!(
            with(|r| r.change = U64(50_001)).as_deref(),
            Some("ERR_BITCOIN_OUTPUTS_EXCEED_INPUTS")
        );
        // No change at all is a transaction too, if the fee stays under the role's.
        assert_eq!(
            with(|r| {
                r.amount = U64(148_000);
                r.change = U64(0);
            }),
            None
        );
        // Over the budget, with the fee counted: 199,000 and 2,000 of fee.
        assert_eq!(
            with(|r| {
                r.inputs[0].value = U64(201_000);
                r.amount = U64(199_000);
                r.change = U64(0);
            })
            .as_deref(),
            Some("allowanceExceeded")
        );
        assert_eq!(
            with(|r| r.reference = String::new()).as_deref(),
            Some("ERR_EMPTY_REFERENCE")
        );
        // Not a member.
        let stranger = v.check_bitcoin(
            "btc".into(),
            "stranger.testnet".parse().unwrap(),
            payment("inv-1"),
        );
        assert_eq!(stranger.reason.as_deref(), Some("ERR_MEMBERSHIP_NOT_FOUND"));
    }

    #[test]
    #[should_panic(expected = "ERR_PERMISSION_DENIED:FunctionNotAllowed")]
    fn execute_refuses_what_check_refuses() {
        let mut v = setup(|_| {});
        let mut request = payment("inv-1");
        request.to = OTHER.into();
        drop(v.execute_bitcoin("btc".into(), request));
    }

    #[test]
    fn a_mainnet_address_listed_on_a_testnet_vault_is_never_paid() {
        let mut v = setup(|_| {});
        let mainnet = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
        v.apply_rule_change(
            RuleChange::SetBitcoinPermissions {
                role: "btc".into(),
                permissions: vec![BitcoinPermission {
                    recipients: vec![mainnet.into()],
                    allowance: BUDGET,
                    max_fee: U64(3_000),
                }],
            },
            1,
        );
        let mut request = payment("inv-1");
        request.to = mainnet.into();
        assert_eq!(reason(&v, request).as_deref(), Some("ERR_BITCOIN_ADDRESS"));
    }

    #[test]
    fn a_role_lists_addresses_and_a_fee_the_vault_can_honour() {
        let permission = |recipients: Vec<&str>, max_fee| BitcoinPermission {
            recipients: recipients.into_iter().map(str::to_owned).collect(),
            allowance: BUDGET,
            max_fee: U64(max_fee),
        };
        let refused = |permission: BitcoinPermission| {
            std::panic::catch_unwind(|| validate_permissions(&[permission])).is_err()
        };
        assert!(!refused(permission(vec![PAYEE, OTHER], 1_000_000)));
        assert!(refused(permission(vec![], 1_000)));
        assert!(refused(permission(vec!["tb1qnotanaddress"], 1_000)));
        assert!(refused(permission(vec![PAYEE], 0)));
        assert!(refused(permission(vec![PAYEE], 1_000_001)));
    }

    #[test]
    fn a_payment_above_the_roles_delay_waits_and_is_signed_once_released() {
        let mut v = setup(|config| {
            config.operation_delay_threshold = Some(U128(50_000));
            config.operation_delay_ns = 1_000;
        });
        drop(v.execute_bitcoin("btc".into(), payment("inv-1")));
        let op = v
            .get_bitcoin_operation_by_reference("btc".into(), "inv-1".into())
            .unwrap();
        let hold = v.get_held_operation(op.op_id).unwrap();
        assert_eq!(
            (hold.kind, hold.release_after_ns.0),
            (HeldKind::Bitcoin, 1_010)
        );
        // Nothing went to MPC, and nobody can send an input there.
        let tx = v.get_owner_bitcoin_transaction(1).unwrap();
        assert_eq!((tx.asked_at_ns[0].0, tx.execute_after_ns.0), (0, u64::MAX));
        assert!(
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                context("anyone.testnet", u64::MAX - 1);
                drop(v.start_owner_bitcoin_input(1, 0));
            }))
            .is_err()
        );
        assert_eq!(balance(&v), 98_000);
        context("anyone.testnet", 1_010);
        drop(v.release_held(op.op_id, None));
        let tx = v.get_owner_bitcoin_transaction(1).unwrap();
        assert_eq!(tx.asked_at_ns[0].0, 1_010);
        assert_eq!(tx.expires_at_ns.0, 1_010 + HOLD_TTL_NS);
        assert!(v.get_held_operation(op.op_id).is_none());
    }

    #[test]
    fn a_held_payment_never_released_gives_its_budget_back_and_is_forgotten() {
        let mut v = setup(|config| {
            config.operation_delay_threshold = Some(U128(50_000));
            config.operation_delay_ns = 1_000;
        });
        drop(v.execute_bitcoin("btc".into(), payment("inv-1")));
        let op = v
            .get_bitcoin_operation_by_reference("btc".into(), "inv-1".into())
            .unwrap();
        // Held: it has no end yet, so it is not forgotten however old.
        context("anyone.testnet", 10 + 2 * PURGE_AFTER_NS);
        assert_eq!(v.purge(PurgeKind::Bitcoin, vec![op.op_id]), 0);
        v.drop_expired_hold(op.op_id);
        assert_eq!(balance(&v), 200_000);
        assert!(v.get_owner_bitcoin_transaction(1).is_none());
        assert!(v.get_bitcoin_operation(op.op_id).unwrap().dropped);
        // The reference stays used.
        assert_eq!(v.purge(PurgeKind::Bitcoin, vec![op.op_id]), 1);
        assert!(v.get_bitcoin_operation(op.op_id).is_none());
        context(AGENT, 10 + 2 * PURGE_AFTER_NS);
        assert!(
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                drop(v.execute_bitcoin("btc".into(), payment("inv-1")));
            }))
            .is_err()
        );
    }

    #[test]
    fn a_payment_is_forgotten_thirty_days_after_it_could_last_be_signed() {
        let mut v = setup(|_| {});
        drop(v.execute_bitcoin("btc".into(), payment("inv-1")));
        let op = v
            .get_bitcoin_operation_by_reference("btc".into(), "inv-1".into())
            .unwrap();
        let end = 10 + HOLD_TTL_NS + PURGE_AFTER_NS;
        context("anyone.testnet", end - 1);
        assert_eq!(v.purge(PurgeKind::Bitcoin, vec![op.op_id]), 0);
        context("anyone.testnet", end);
        assert_eq!(v.purge(PurgeKind::Bitcoin, vec![[9; 32], op.op_id]), 1);
        assert!(v.get_owner_bitcoin_transaction(1).is_none());
        assert!(v.get_bitcoin_operation_by_sequence(1).is_none());
        // Spent stays spent.
        assert_eq!(balance(&v), 98_000);
    }

    #[test]
    fn suspending_the_agent_stops_a_payment_whose_coins_are_not_all_signed() {
        let mut v = setup(|_| {});
        let mut request = payment("inv-1");
        request.inputs.push(BitcoinInput {
            txid: "cd".repeat(32),
            vout: 0,
            value: U64(10_000),
        });
        request.change = U64(58_000);
        drop(v.execute_bitcoin("btc".into(), request));
        assert_eq!(
            v.get_bitcoin_operation_by_sequence(1).unwrap().reference,
            "inv-1"
        );
        assert!(v.get_bitcoin_operation_by_sequence(2).is_none());
        // Anyone sends the second coin to MPC while the agent holds its role.
        assert!(v.bitcoin_payment_live(1));
        v.memberships
            .get_mut(&MembershipKey {
                role: "btc".into(),
                member: AGENT.parse().unwrap(),
            })
            .unwrap()
            .active = false;
        assert!(!v.bitcoin_payment_live(1));
        context("anyone.testnet", 20);
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            drop(v.start_owner_bitcoin_input(1, 1));
        }));
        assert!(refused.is_err());
        assert_eq!(
            v.get_owner_bitcoin_transaction(1).unwrap().asked_at_ns[1].0,
            0
        );
        // The owners' own transactions are never an agent's.
        assert!(v.bitcoin_payment_live(7));
    }

    #[test]
    fn removing_the_role_removes_what_it_could_pay() {
        let mut v = setup(|_| {});
        assert_eq!(v.get_bitcoin_permissions("btc".into()).len(), 1);
        v.apply_rule_change(RuleChange::RemoveRole { role: "btc".into() }, 1);
        assert!(v.get_bitcoin_permissions("btc".into()).is_empty());
    }
}
