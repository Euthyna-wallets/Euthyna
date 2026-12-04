//! One rule, as code: a transfer of the chain's coin or of one token to a listed recipient, under
//! a ceiling. The same function runs in the adapter contract and, for the comparison, inside the
//! kernel built with `inline`.
use near_sdk::json_types::U128;
use near_sdk::{env, near};
use omni_transaction::{EVM, TransactionBuilder, TxBuilder};

pub type Address = [u8; 20];

/// What the owners set for the role.
#[near(serializers = [json])]
#[derive(Clone)]
pub struct Params {
    pub chain_id: u64,
    /// The token moved; none for the chain's coin.
    pub token: Option<Address>,
    pub recipients: Vec<Address>,
    pub max_per_transaction: U128,
    pub gas_limit: U128,
    pub max_fee_per_gas: U128,
}

/// What the agent asks for.
#[near(serializers = [json])]
#[derive(Clone)]
pub struct Request {
    pub to: Address,
    pub amount: U128,
    pub max_fee_per_gas: U128,
    pub max_priority_fee_per_gas: U128,
}

/// What the kernel needs to go on: the digest to sign, what it costs the budget, and the
/// transaction it will be.
#[near(serializers = [json])]
#[derive(Clone)]
pub struct Decision {
    pub digest: [u8; 32],
    pub spend: U128,
    pub unsigned_transaction: Vec<u8>,
}

pub fn evaluate(params: &Params, request: &Request, nonce: u64) -> Result<Decision, String> {
    if !params.recipients.contains(&request.to) {
        return Err("ERR_RECIPIENT".into());
    }
    if request.amount.0 == 0 || request.amount.0 > params.max_per_transaction.0 {
        return Err("ERR_AMOUNT".into());
    }
    if request.max_fee_per_gas.0 > params.max_fee_per_gas.0
        || request.max_priority_fee_per_gas.0 > request.max_fee_per_gas.0
    {
        return Err("ERR_FEES".into());
    }
    let (to, value, input) = match params.token {
        None => (request.to, request.amount.0, Vec::new()),
        Some(token) => {
            // transfer(address,uint256)
            let mut input = vec![0xa9, 0x05, 0x9c, 0xbb];
            input.extend([0u8; 12]);
            input.extend(request.to);
            input.extend([0u8; 16]);
            input.extend(request.amount.0.to_be_bytes());
            (token, 0, input)
        }
    };
    let unsigned_transaction = TransactionBuilder::new::<EVM>()
        .chain_id(params.chain_id)
        .nonce(nonce)
        .to(to)
        .value(value)
        .input(input)
        .gas_limit(params.gas_limit.0)
        .max_fee_per_gas(request.max_fee_per_gas.0)
        .max_priority_fee_per_gas(request.max_priority_fee_per_gas.0)
        .access_list(vec![])
        .build()
        .build_for_signing();
    Ok(Decision {
        digest: env::keccak256_array(&unsigned_transaction),
        spend: request.amount,
        unsigned_transaction,
    })
}
