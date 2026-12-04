//! The role's velocity, co-signature and delay for every operation that is not an EVM transaction:
//! EIP-712 signatures, NEAR transfers and calls, Solana transfers and programs, Hyperliquid actions
//! (audit 2026-12-02, F2). Before, only EVM operations honoured them.
//!
//! The same value as EVM operations is compared: the largest budget amount the operation charges,
//! in the token's units; an operation that charges no budget counts as above every threshold.
//! Velocity is spent at once. Above a threshold, the operation is stored and held: nothing is signed
//! or called until a member of the co-signer role co-signs it (`co_sign_held`) and/or the role's
//! delay has passed, then anyone starts it (`release_held`) while its member is still active and
//! the vault not paused. A held operation not released within a day is dropped, and what it
//! reserved or spent is given back (version 14).
//!
//! A Solana message carries a blockhash that lasts about a minute: one held longer is given a fresh
//! blockhash when it is released, as the owners' Solana transactions are.
use crate::*;
use near_sdk::borsh::BorshDeserialize;
use near_sdk::json_types::Base58CryptoHash;

const KEY_HOLD: &[u8] = b"hold:";
/// The ids of the held operations, oldest first: what the worker reads to release them.
const KEY_HOLD_INDEX: &[u8] = b"holds";
/// How long a held operation may wait for its co-signature after its delay.
pub const HOLD_TTL_NS: u64 = 24 * 3_600 * 1_000_000_000;
/// Velocity windows of the paths that are not EVM chains.
pub const VELOCITY_NEAR: u64 = u64::MAX - 1;
pub const VELOCITY_SOLANA: u64 = u64::MAX - 2;
pub const VELOCITY_HYPERLIQUID: u64 = u64::MAX - 3;
pub const VELOCITY_BITCOIN: u64 = u64::MAX - 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub enum HeldKind {
    TypedData,
    Hyperliquid,
    NearTransfer,
    NearCall {
        gas_tgas: u64,
    },
    Solana,
    SolanaProgram,
    /// A payment in bitcoin (version 18).
    Bitcoin,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct HeldOperation {
    pub op_id: OperationId,
    pub kind: HeldKind,
    pub role: String,
    pub member: AccountId,
    pub needs_cosign: bool,
    pub cosigned_by: Option<AccountId>,
    /// Not started before (the role's delay).
    pub release_after_ns: U64,
    /// Dropped after.
    pub expires_at_ns: U64,
}

/// What the role asks of an operation before it starts.
pub(crate) struct Gate {
    pub needs_cosign: bool,
    pub release_after_ns: Option<u64>,
}

fn hold_key(op_id: &OperationId) -> Vec<u8> {
    [KEY_HOLD, op_id.as_slice()].concat()
}
pub(crate) fn held(op_id: &OperationId) -> Option<HeldOperation> {
    env::storage_read(&hold_key(op_id)).map(|bytes| {
        HeldOperation::try_from_slice(&bytes).unwrap_or_else(|_| env::panic_str("ERR_HOLD_STATE"))
    })
}
fn index() -> Vec<OperationId> {
    env::storage_read(KEY_HOLD_INDEX)
        .map(|bytes| {
            Vec::<OperationId>::try_from_slice(&bytes)
                .unwrap_or_else(|_| env::panic_str("ERR_HOLD_STATE"))
        })
        .unwrap_or_default()
}
fn write_index(ids: &[OperationId]) {
    if ids.is_empty() {
        env::storage_remove(KEY_HOLD_INDEX);
    } else {
        env::storage_write(
            KEY_HOLD_INDEX,
            &borsh::to_vec(ids).unwrap_or_else(|_| env::panic_str("ERR_HOLD_STATE")),
        );
    }
}
fn remove_hold(op_id: &OperationId) {
    env::storage_remove(&hold_key(op_id));
    let mut ids = index();
    ids.retain(|id| id != op_id);
    write_index(&ids);
}
fn write_hold(hold: &HeldOperation) {
    env::storage_write(
        &hold_key(&hold.op_id),
        &borsh::to_vec(hold).unwrap_or_else(|_| env::panic_str("ERR_HOLD_STATE")),
    );
}

/// The value thresholds compare: the largest amount charged; none charged counts as above all.
pub(crate) fn value_of(consumptions: &[AllowanceConsumption]) -> Option<u128> {
    consumptions
        .iter()
        .filter(|consumption| !consumption.calls_only)
        .map(|consumption| consumption.amount.0)
        .max()
}

#[near]
impl Vault {
    pub fn get_held_operation(&self, op_id: OperationId) -> Option<HeldOperation> {
        held(&op_id)
    }

    /// The held operations, oldest first, at most `limit` (50 at most).
    pub fn list_held_operations(&self, limit: Option<u32>) -> Vec<HeldOperation> {
        index()
            .iter()
            .take(limit.unwrap_or(50).min(50) as usize)
            .filter_map(held)
            .collect()
    }

    /// A member of the role's co-signer role co-signs a held operation (as `co_sign` for EVM).
    pub fn co_sign_held(&mut self, op_id: OperationId) {
        let mut hold = held(&op_id).unwrap_or_else(|| env::panic_str("ERR_HOLD_NOT_FOUND"));
        let now = env::block_timestamp();
        require!(now <= hold.expires_at_ns.0, "ERR_OPERATION_EXPIRED");
        require!(hold.needs_cosign, "ERR_OPERATION_NOT_COSIGNABLE");
        require!(hold.cosigned_by.is_none(), "ERR_ALREADY_COSIGNED");
        let cosigner = env::predecessor_account_id();
        require!(cosigner != hold.member, "ERR_SELF_COSIGN");
        // The owners of a vault that is its own multisig co-sign by an owner action (`owner_act`
        // asks one owner who is a person): EVM, Solana or passkey owners have no NEAR account.
        if self.is_owners_call(&cosigner) {
            hold.cosigned_by = Some(cosigner.clone());
            write_hold(&hold);
            env::log_str(&format!(
                "OMNIROLES_HELD_COSIGNED:{}:{cosigner}",
                hex::encode(op_id)
            ));
            return;
        }
        if let Some(own) = self.memberships.get(&MembershipKey {
            role: hold.role.clone(),
            member: cosigner.clone(),
        }) {
            let active = own.active
                && now >= own.starts_at_ns.0
                && own.ends_at_ns.is_none_or(|end| now <= end.0);
            require!(!active, "ERR_COSIGNER_IN_OPERATION_ROLE");
        }
        let co_signer_role = self
            .roles
            .get(&hold.role)
            .and_then(|role| role.config.co_signer_role.clone())
            .expect("ERR_COSIGNER_ROLE_NOT_CONFIGURED");
        require!(co_signer_role != hold.role, "ERR_COSIGNER_ROLE_SAME");
        let membership = self
            .memberships
            .get(&MembershipKey {
                role: co_signer_role,
                member: cosigner.clone(),
            })
            .expect("ERR_COSIGNER_MEMBERSHIP");
        require!(
            membership.kind == MembershipKind::Human || agent_cosigners_allowed(&hold.role),
            "ERR_COSIGNER_NOT_HUMAN"
        );
        Self::assert_membership_available(membership, now);
        hold.cosigned_by = Some(cosigner.clone());
        write_hold(&hold);
        env::log_str(&format!(
            "OMNIROLES_HELD_COSIGNED:{}:{cosigner}",
            hex::encode(op_id)
        ));
    }

    /// Anyone: starts a held operation once co-signed (if asked) and past its delay. A Solana
    /// message gets `recent_blockhash` written in (required for Solana, refused otherwise).
    pub fn release_held(
        &mut self,
        op_id: OperationId,
        recent_blockhash: Option<Base58CryptoHash>,
    ) -> Promise {
        self.assert_not_paused();
        let hold = held(&op_id).unwrap_or_else(|| env::panic_str("ERR_HOLD_NOT_FOUND"));
        let now = env::block_timestamp();
        require!(now <= hold.expires_at_ns.0, "ERR_OPERATION_EXPIRED");
        require!(now >= hold.release_after_ns.0, "ERR_OPERATION_DELAY");
        require!(
            !hold.needs_cosign || hold.cosigned_by.is_some(),
            "ERR_COSIGN_REQUIRED"
        );
        let active = self
            .memberships
            .get(&MembershipKey {
                role: hold.role.clone(),
                member: hold.member.clone(),
            })
            .is_some_and(|membership| membership.active);
        require!(active, "ERR_MEMBERSHIP_REVOKED");
        let solana = matches!(hold.kind, HeldKind::Solana | HeldKind::SolanaProgram);
        require!(
            solana == recent_blockhash.is_some(),
            "ERR_BLOCKHASH_FOR_SOLANA_ONLY"
        );
        remove_hold(&op_id);
        env::log_str(&format!("OMNIROLES_HELD_RELEASED:{}", hex::encode(op_id)));
        let blockhash = recent_blockhash.map(<[u8; 32]>::from);
        match hold.kind {
            #[cfg(feature = "typed")]
            HeldKind::TypedData => self.start_typed_data(op_id),
            #[cfg(feature = "hyperliquid")]
            HeldKind::Hyperliquid => self.start_hyperliquid(op_id),
            #[cfg(feature = "near")]
            HeldKind::NearTransfer => self.start_near_transfer(op_id),
            #[cfg(feature = "near")]
            HeldKind::NearCall { gas_tgas } => self.start_near_call(op_id, gas_tgas),
            #[cfg(feature = "solana")]
            HeldKind::Solana => self.start_solana(op_id, blockhash),
            #[cfg(feature = "solana")]
            HeldKind::SolanaProgram => self.start_solana_program(op_id, blockhash),
            #[cfg(feature = "bitcoin")]
            HeldKind::Bitcoin => self.start_bitcoin(op_id),
            // A kind this build has no entry point for: nothing of it was ever held here.
            #[cfg(not(all(
                feature = "bitcoin",
                feature = "solana",
                feature = "near",
                feature = "hyperliquid",
                feature = "bank",
                feature = "typed",
                feature = "sponsored"
            )))]
            _ => env::panic_str(NOT_IN_THIS_BUILD),
        }
    }

    /// Anyone, once a held operation expired: removes it (its budget stays spent).
    pub fn drop_expired_hold(&mut self, op_id: OperationId) {
        let hold = held(&op_id).unwrap_or_else(|| env::panic_str("ERR_HOLD_NOT_FOUND"));
        require!(
            env::block_timestamp() > hold.expires_at_ns.0,
            "ERR_HOLD_NOT_EXPIRED"
        );
        remove_hold(&op_id);
        // What the operation reserved or spent is given back: it never started.
        match hold.kind {
            HeldKind::TypedData => self.drop_held_typed_data(op_id),
            HeldKind::Hyperliquid => self.drop_held_hyperliquid(op_id),
            HeldKind::NearTransfer => self.drop_held_near_transfer(op_id),
            HeldKind::NearCall { .. } => self.drop_held_near_call(op_id),
            HeldKind::Solana => self.drop_held_solana(op_id),
            HeldKind::SolanaProgram => self.drop_held_solana_program(op_id),
            HeldKind::Bitcoin => self.drop_held_bitcoin(op_id),
        }
        env::log_str(&format!("OMNIROLES_HELD_EXPIRED:{}", hex::encode(op_id)));
    }
}

impl Vault {
    /// The owners of a vault that is its own multisig, acting through `owner_act`.
    pub(crate) fn is_owners_call(&self, caller: &AccountId) -> bool {
        *caller == self.owner_id && self.owner_id == env::current_account_id()
    }

    /// Gives back budgets an operation spent (EIP-712, Hyperliquid: spent when signed).
    pub(crate) fn refund_spent(&mut self, consumptions: &[AllowanceConsumption]) {
        for consumption in consumptions {
            if let Some(budget) = self.allowances.get_mut(&consumption.key) {
                budget.balance = U128(budget.balance.0.saturating_add(consumption.amount.0));
            }
        }
    }

    /// Velocity (spent at once), then whether the operation must wait for a co-signature or a delay.
    pub(crate) fn gate(
        &mut self,
        role: &str,
        velocity_window: u64,
        value: Option<u128>,
        now: u64,
    ) -> Gate {
        let config = self
            .roles
            .get(role)
            .expect("ERR_ROLE_NOT_FOUND")
            .config
            .clone();
        if let Some(limit) = &config.velocity {
            require!(limit.window_ns > 0, "ERR_ZERO_VELOCITY_WINDOW");
            let state = self
                .velocities
                .entry(VelocityKey {
                    role: role.to_owned(),
                    chain_id: velocity_window,
                })
                .or_insert(VelocityState {
                    window_started_at_ns: U64(now),
                    spent: U128(0),
                    reserved: U128(0),
                });
            if now >= state.window_started_at_ns.0.saturating_add(limit.window_ns)
                && state.reserved.0 == 0
            {
                state.window_started_at_ns = U64(now);
                state.spent = U128(0);
            }
            let used = state
                .spent
                .0
                .checked_add(state.reserved.0)
                .and_then(|used| used.checked_add(value.unwrap_or(0)))
                .unwrap_or_else(|| env::panic_str("ERR_VELOCITY_OVERFLOW"));
            require!(used <= limit.limit.0, "ERR_VELOCITY_EXCEEDED");
            state.spent = U128(state.spent.0 + value.unwrap_or(0));
        }
        let risk = Self::threshold_value(value);
        let needs_cosign = config.co_sign_threshold.is_some_and(|t| risk > t.0);
        let release_after_ns = config
            .operation_delay_threshold
            .filter(|t| risk > t.0)
            .map(|_| {
                require!(config.operation_delay_ns > 0, "ERR_ZERO_OPERATION_DELAY");
                now.saturating_add(config.operation_delay_ns)
            });
        Gate {
            needs_cosign,
            release_after_ns,
        }
    }

    /// Holds the operation when the gate asks for it; true when held (nothing to start now).
    pub(crate) fn hold_if_gated(
        &mut self,
        kind: HeldKind,
        op_id: OperationId,
        role: &str,
        member: &AccountId,
        gate: Gate,
        now: u64,
    ) -> bool {
        if !gate.needs_cosign && gate.release_after_ns.is_none() {
            return false;
        }
        let release_after = gate.release_after_ns.unwrap_or(now);
        let mut ids = index();
        ids.push(op_id);
        write_index(&ids);
        write_hold(&HeldOperation {
            op_id,
            kind,
            role: role.to_owned(),
            member: member.clone(),
            needs_cosign: gate.needs_cosign,
            cosigned_by: None,
            release_after_ns: U64(release_after),
            expires_at_ns: U64(release_after.saturating_add(HOLD_TTL_NS)),
        });
        env::log_str(&format!(
            "OMNIROLES_OPERATION_HELD:{}:{}:{}",
            hex::encode(op_id),
            gate.needs_cosign,
            release_after
        ));
        true
    }
}
