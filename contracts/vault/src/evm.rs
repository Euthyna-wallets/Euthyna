use near_sdk::{env, json_types::U128, require};
use omni_transaction::evm::types::Signature;
use omni_transaction::{EVM, TransactionBuilder, TxBuilder};

use crate::types::{
    Digest, Eip1559Transaction, EvmAddress, MpcSignature, OperationRequest, RoleConfig,
};

pub(crate) fn build_transaction(
    role: &RoleConfig,
    nonce: u64,
    request: &OperationRequest,
) -> (Eip1559Transaction, Digest) {
    validate_gas(
        role,
        request.gas_limit,
        request.max_fee_per_gas,
        request.max_priority_fee_per_gas,
    );
    let transaction = Eip1559Transaction {
        chain_id: request.chain_id,
        nonce,
        to: request.target,
        value: request.value,
        input: request.calldata.clone(),
        gas_limit: request.gas_limit,
        max_fee_per_gas: request.max_fee_per_gas,
        max_priority_fee_per_gas: request.max_priority_fee_per_gas,
    };
    let digest = signing_digest(&transaction);
    (transaction, digest)
}

/// Deterministic replacement fees: double both original fee fields, bounded by policy.
/// If policy cannot accommodate at least a 12.5% bump of both fields, fail before signing.
pub(crate) fn build_cancellation_transaction(
    role: &RoleConfig,
    original: &Eip1559Transaction,
    sender: EvmAddress,
) -> (Eip1559Transaction, Digest) {
    let gas_limit = U128(21_000);
    let cap = role
        .max_fee_per_gas
        .0
        .min(role.max_total_fee.0 / gas_limit.0);
    let bump = |value: u128, limit: u128| {
        let minimum = value
            .checked_add(value.div_ceil(8).max(1))
            .expect("ERR_CANCEL_FEE_OVERFLOW");
        let chosen = value.saturating_mul(2).max(1).min(limit);
        require!(chosen >= minimum, "ERR_CANCEL_FEE_CAP");
        chosen
    };
    let max_fee_per_gas = U128(bump(original.max_fee_per_gas.0, cap));
    let max_priority_fee_per_gas = U128(bump(
        original.max_priority_fee_per_gas.0,
        role.max_priority_fee_per_gas.0.min(max_fee_per_gas.0),
    ));
    validate_gas(role, gas_limit, max_fee_per_gas, max_priority_fee_per_gas);
    let transaction = Eip1559Transaction {
        chain_id: original.chain_id,
        nonce: original.nonce,
        to: sender,
        value: U128(0),
        input: Vec::new(),
        gas_limit,
        max_fee_per_gas,
        max_priority_fee_per_gas,
    };
    let digest = signing_digest(&transaction);
    (transaction, digest)
}

pub(crate) fn signing_digest(transaction: &Eip1559Transaction) -> Digest {
    env::keccak256_array(unsigned_transaction(transaction).build_for_signing())
}

pub(crate) fn signed_transaction(
    transaction: &Eip1559Transaction,
    signature: &MpcSignature,
) -> Vec<u8> {
    // r and s are integers: RLP writes them without leading zero bytes, or nodes refuse to decode the
    // transaction (1 signature in 128 has r or s starting with a zero byte).
    unsigned_transaction(transaction).build_with_signature(&Signature {
        v: u64::from(signature.recovery_id),
        r: scalar(&signature.big_r[1..]),
        s: scalar(&signature.s),
    })
}

/// A big-endian integer as RLP takes it: no leading zero byte.
fn scalar(bytes: &[u8]) -> Vec<u8> {
    let start = bytes
        .iter()
        .position(|byte| *byte != 0)
        .unwrap_or(bytes.len());
    bytes[start..].to_vec()
}

pub(crate) fn validate_gas(
    role: &RoleConfig,
    gas_limit: U128,
    max_fee_per_gas: U128,
    max_priority_fee_per_gas: U128,
) {
    require!(gas_limit.0 <= role.gas_limit.0, "ERR_GAS_LIMIT");
    require!(
        max_fee_per_gas.0 <= role.max_fee_per_gas.0,
        "ERR_MAX_FEE_PER_GAS"
    );
    require!(
        max_priority_fee_per_gas.0 <= role.max_priority_fee_per_gas.0,
        "ERR_MAX_PRIORITY_FEE"
    );
    require!(
        max_priority_fee_per_gas.0 <= max_fee_per_gas.0,
        "ERR_PRIORITY_ABOVE_MAX_FEE"
    );
    let maximum_cost = max_fee_per_gas
        .0
        .checked_mul(gas_limit.0)
        .unwrap_or_else(|| env::panic_str("ERR_FEE_OVERFLOW"));
    require!(maximum_cost <= role.max_total_fee.0, "ERR_MAX_TOTAL_FEE");
}

fn unsigned_transaction(transaction: &Eip1559Transaction) -> omni_transaction::evm::EVMTransaction {
    TransactionBuilder::new::<EVM>()
        .chain_id(transaction.chain_id)
        .nonce(transaction.nonce)
        .to(transaction.to)
        .value(transaction.value.0)
        .input(transaction.input.clone())
        .gas_limit(transaction.gas_limit.0)
        .max_fee_per_gas(transaction.max_fee_per_gas.0)
        .max_priority_fee_per_gas(transaction.max_priority_fee_per_gas.0)
        .access_list(vec![])
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::json_types::U128;

    fn approve() -> Eip1559Transaction {
        // The approval a dApp asked of an account on Base Sepolia, whose MPC `s` started with 0x00.
        let mut to = [0u8; 20];
        to.copy_from_slice(&hex_bytes("036cbd53842c5426634e7929541ec2318f3dcf7e"));
        Eip1559Transaction {
            chain_id: 84532,
            nonce: 0,
            to,
            value: U128(0),
            input: hex_bytes(
                "095ea7b300000000000000000000000094cc0aac535ccdb3c01d6787d6413c739ae12bc400000000000000000000000000000000000000000000000000000000000f4240",
            ),
            gas_limit: U128(73_112),
            max_fee_per_gas: U128(50_000_000),
            max_priority_fee_per_gas: U128(1_000_000),
        }
    }

    fn hex_bytes(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).unwrap())
            .collect()
    }

    fn signature(r: &str, s: &str) -> MpcSignature {
        let mut big_r = vec![0x03];
        big_r.extend(hex_bytes(r));
        let mut scalar = [0u8; 32];
        scalar.copy_from_slice(&hex_bytes(s));
        MpcSignature {
            big_r,
            s: scalar,
            recovery_id: 1,
        }
    }

    #[test]
    fn signature_scalars_are_written_without_leading_zero_bytes() {
        let tx = approve();
        let r = "59598e9348f70f445df3a8418950884572f95d31251f9bdb89d1651067e5a95a";
        let s = "00903813a30226bccc224628b8b13ffe65b26835a81dc7af76fe7fc61a09fcc5";
        let raw = signed_transaction(&tx, &signature(r, s));
        // ... v = 0x01, r = 0xa0 + 32 bytes, s = 0x9f + 31 bytes (its zero byte dropped), end of list.
        let mut tail = vec![0x01, 0xa0];
        tail.extend(hex_bytes(r));
        tail.push(0x9f);
        tail.extend(hex_bytes(&s[2..]));
        assert!(raw.ends_with(&tail), "s must lose its leading zero byte");
        // The list's length counts the shorter s: 181 bytes became 180.
        assert_eq!(raw.len(), 180);

        // A signature with no leading zero is written as before, byte for byte.
        let full = "10903813a30226bccc224628b8b13ffe65b26835a81dc7af76fe7fc61a09fcc5";
        let unchanged = signed_transaction(&tx, &signature(r, full));
        let mut expected = vec![0x01, 0xa0];
        expected.extend(hex_bytes(r));
        expected.push(0xa0);
        expected.extend(hex_bytes(full));
        assert!(unchanged.ends_with(&expected));
        assert_eq!(unchanged.len(), 181);
    }

    #[test]
    fn scalar_drops_leading_zeros_only() {
        assert_eq!(scalar(&[0, 0, 1, 0]), vec![1, 0]);
        assert_eq!(scalar(&[5, 0]), vec![5, 0]);
        assert_eq!(scalar(&[0, 0]), Vec::<u8>::new());
    }
}
