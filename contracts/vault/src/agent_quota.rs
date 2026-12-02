//! How many operations an agent may open per hour, across every path (EVM, NEAR, Solana,
//! Hyperliquid, EIP-712, bank). Each operation is stored on the vault and its storage is paid from
//! the vault's NEAR balance, not by the agent: without a bound, an agent could fill the vault until
//! nothing more can be written (audit 2026-12-02, F1). The count lives in one small entry per agent.
use crate::*;
use near_sdk::borsh::BorshDeserialize;

const KEY_QUOTA: &[u8] = b"aq:";
/// Operations one agent may open in one clock hour.
pub const AGENT_OPERATIONS_PER_HOUR: u32 = 60;
const HOUR_NS: u64 = 3_600 * 1_000_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct AgentQuota {
    /// The clock hour (block time / 1 h) the count is for.
    pub hour: u64,
    pub count: u32,
}

fn quota_key(member: &AccountId) -> Vec<u8> {
    [KEY_QUOTA, member.as_bytes()].concat()
}

pub(crate) fn quota_of(member: &AccountId, now_ns: u64) -> AgentQuota {
    let hour = now_ns / HOUR_NS;
    env::storage_read(&quota_key(member))
        .map(|bytes| {
            AgentQuota::try_from_slice(&bytes).unwrap_or_else(|_| env::panic_str("ERR_QUOTA_STATE"))
        })
        .filter(|quota| quota.hour == hour)
        .unwrap_or(AgentQuota { hour, count: 0 })
}

/// Counts one operation for `member`, or panics once the hour's count is reached.
pub(crate) fn take(member: &AccountId, now_ns: u64) {
    let mut quota = quota_of(member, now_ns);
    require!(
        quota.count < AGENT_OPERATIONS_PER_HOUR,
        "ERR_AGENT_HOURLY_LIMIT"
    );
    quota.count += 1;
    env::storage_write(
        &quota_key(member),
        &borsh::to_vec(&quota).unwrap_or_else(|_| env::panic_str("ERR_QUOTA_STATE")),
    );
}

#[near]
impl Vault {
    /// How many operations `member` opened this hour, and the limit.
    pub fn get_agent_quota(&self, member: AccountId) -> (AgentQuota, u32) {
        (
            quota_of(&member, env::block_timestamp()),
            AGENT_OPERATIONS_PER_HOUR,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::{test_utils::VMContextBuilder, testing_env};

    fn at(ns: u64) {
        testing_env!(VMContextBuilder::new().block_timestamp(ns).build());
    }
    const START: u64 = 1_796_180_000 * 1_000_000_000;

    #[test]
    fn the_count_starts_again_each_hour_and_is_per_agent() {
        let agent: AccountId = "agent.testnet".parse().unwrap();
        let other: AccountId = "other.testnet".parse().unwrap();
        at(START);
        for _ in 0..AGENT_OPERATIONS_PER_HOUR {
            take(&agent, START);
        }
        take(&other, START);
        at(START + HOUR_NS);
        take(&agent, START + HOUR_NS);
        assert_eq!(quota_of(&agent, START + HOUR_NS).count, 1);
        assert_eq!(quota_of(&other, START + HOUR_NS).count, 0);
    }

    #[test]
    #[should_panic(expected = "ERR_AGENT_HOURLY_LIMIT")]
    fn one_more_in_the_same_hour_is_refused() {
        let agent: AccountId = "agent.testnet".parse().unwrap();
        at(START);
        for _ in 0..=AGENT_OPERATIONS_PER_HOUR {
            take(&agent, START);
        }
    }
}
