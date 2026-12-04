//! Storage the vault gives back (version 15). Every operation an account ever made used to stay in
//! the vault's storage, which the account pays for in NEAR for ever: at consumer scale that is a
//! cost per user that only grows. Anyone may now ask the vault to forget operations that reached
//! their end more than `PURGE_AFTER_NS` ago. The chain keeps their history (transactions and logs);
//! what stays in the vault is what protects it: the references an agent used (so that a reference
//! never pays twice) and the budgets.
use crate::*;

/// How long an ended operation is kept: 30 days.
pub const PURGE_AFTER_NS: u64 = 30 * 86_400 * 1_000_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[near(serializers = [json])]
pub enum PurgeKind {
    /// EVM operations of agents and of the owners.
    Evm,
    TypedData,
    Hyperliquid,
    NearTransfer,
    NearCall,
    Solana,
    SolanaProgram,
    /// Agents' Bitcoin payments, with their transactions (version 18).
    Bitcoin,
    /// Owner actions the vault ran, once they have expired (their id could not be used again anyway).
    OwnerAction,
}

pub(crate) fn old_enough(since_ns: u64, now: u64) -> bool {
    now >= since_ns.saturating_add(PURGE_AFTER_NS)
}

#[near]
impl Vault {
    /// Anyone: forgets the listed operations of one kind that ended at least 30 days ago. Others are
    /// left alone. Returns how many were forgotten.
    pub fn purge(&mut self, kind: PurgeKind, ids: Vec<OperationId>) -> u32 {
        require!(ids.len() <= 100, "ERR_TOO_MANY_IDS");
        let now = env::block_timestamp();
        let mut purged = 0;
        for id in ids {
            let done = match kind {
                PurgeKind::Evm => self.purge_evm(&id, now),
                #[cfg(feature = "typed")]
                PurgeKind::TypedData => crate::typed_roles::purge_one(&id, now),
                #[cfg(feature = "hyperliquid")]
                PurgeKind::Hyperliquid => crate::hyperliquid_roles::purge_one(&id, now),
                #[cfg(feature = "near")]
                PurgeKind::NearTransfer => crate::near_tokens::purge_one(&id, now),
                #[cfg(feature = "near")]
                PurgeKind::NearCall => crate::near_calls::purge_one(&id, now),
                #[cfg(feature = "solana")]
                PurgeKind::Solana => crate::solana::purge_one(&id, now),
                #[cfg(feature = "solana")]
                PurgeKind::SolanaProgram => crate::solana_programs::purge_one(&id, now),
                #[cfg(feature = "bitcoin")]
                PurgeKind::Bitcoin => crate::bitcoin_roles::purge_one(&id, now),
                PurgeKind::OwnerAction => crate::owners::purge_used(&id, now),
                // A kind this vault was built without: it holds nothing of it.
                #[cfg(not(all(
                    feature = "bitcoin",
                    feature = "solana",
                    feature = "near",
                    feature = "hyperliquid",
                    feature = "bank",
                    feature = "typed",
                    feature = "sponsored"
                )))]
                _ => env::panic_str(crate::NOT_IN_THIS_BUILD),
            };
            if done {
                purged += 1;
            }
        }
        env::log_str(&format!("OMNIROLES_PURGED:{kind:?}:{purged}"));
        purged
    }
}

impl Vault {
    fn purge_evm(&mut self, op_id: &OperationId, now: u64) -> bool {
        let Some(operation) = self.operations.get(op_id) else {
            return false;
        };
        let ended = matches!(
            operation.state,
            OperationState::Confirmed
                | OperationState::Failed
                | OperationState::Cancelled
                | OperationState::Vetoed
                | OperationState::Expired
        );
        // Counted from its expiry: an operation cannot have ended later.
        if !ended || !old_enough(operation.expires_at_ns.0, now) {
            return false;
        }
        self.operations.remove(op_id);
        crate::sponsored::forget(op_id);
        true
    }
}
