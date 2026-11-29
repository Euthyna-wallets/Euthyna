#![allow(dead_code)]

use anyhow::{Context, Result, bail};
use near_workspaces::network::Sandbox;
use near_workspaces::result::ExecutionFinalResult;
use near_workspaces::types::Gas;
use near_workspaces::{Account, Contract, Worker};
use serde_json::{Value, json};
use sha3::Keccak256;

pub const CLIENT_ID: &str = "acme";
pub const ROLE: &str = "researcher";
pub const CHAIN_ID: u64 = 84_532;
pub const ALLOWANCE_BALANCE: u128 = 1_000;
pub const MAX_PER_OPERATION: u128 = 500;
pub const POLICY_VERSION: u64 = 7;
pub const REGISTRY_VERSION: u64 = 11;
pub const TOKEN: [u8; 20] = [0x83; 20];
pub const RECIPIENT: [u8; 20] = [0x66; 20];
pub const ALLOWANCE_KEY: [u8; 32] = [0x55; 32];
pub const MPC_PUBLIC_KEY: &str = "secp256k1:jCrfJ5wjMBroDh6Mefb1bohaBtzE9me5MaKEhmfmFqK5CudvdSWviXXxfowdtttqh9KWN3zNK9QQu5kq8FfXBK8";
pub const RULE_DELAY_NS: u64 = 1_000_000_000;
pub const RULE_EXPIRATION_NS: u64 = 60_000_000_000;
pub const OPERATION_TTL_NS: u64 = 120_000_000_000;

const VAULT_WASM: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../res/vault.wasm"));
const MOCK_MPC_WASM: &[u8] =
    include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../res/mock_mpc.wasm"));
pub const TEST_FT_WASM: &[u8] =
    include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../res/test_ft.wasm"));

/// NEAR token budget: 5 test USDC (6 decimals), at most 6 per transfer.
pub const NEAR_ALLOWANCE_KEY: [u8; 32] = [0x4e; 32];
pub const NEAR_BUDGET: u128 = 5_000_000;
pub const NEAR_MIN_PER_TRANSFER: u128 = 100_000;
pub const NEAR_MAX_PER_TRANSFER: u128 = 6_000_000;
pub const NEAR_VAULT_FUNDS: u128 = 100_000_000;

/// A test USDC the vault holds, a registered card account the role may pay,
/// a listed receiver that never registered, and a token the role may not send.
pub struct NearFixture {
    pub token: Contract,
    pub other_token: Contract,
    pub card: Account,
    pub unregistered: Account,
}

pub async fn deploy_test_ft(worker: &Worker<Sandbox>) -> Result<Contract> {
    let token = worker.dev_deploy(TEST_FT_WASM).await?;
    token.call("new").transact().await?.into_result()?;
    Ok(token)
}

/// Registers the vault on the token by DAO vote, funds it, and lets the
/// researcher role pay the card (and the unregistered receiver) within budget.
pub async fn near_setup(fixture: &Fixture) -> Result<NearFixture> {
    let token = deploy_test_ft(&fixture.worker).await?;
    let other_token = deploy_test_ft(&fixture.worker).await?;
    let card = fixture.worker.dev_create_account().await?;
    let unregistered = fixture.worker.dev_create_account().await?;

    apply_rule_change(
        &fixture.owner,
        &fixture.outsider,
        &fixture.worker,
        &fixture.vault,
        json!({"NearStorageDeposit": {"token": token.id()}}),
    )
    .await?;
    let registered: Option<Value> = token
        .view("storage_balance_of")
        .args_json(json!({"account_id": fixture.vault.id()}))
        .await?
        .json()?;
    if registered.is_none() {
        bail!("the vote did not register the vault on the token");
    }
    card.call(token.id(), "storage_deposit")
        .args_json(json!({"account_id": null, "registration_only": true}))
        .deposit(near_workspaces::types::NearToken::from_millinear(10))
        .transact()
        .await?
        .into_result()?;
    for (contract, holder) in [
        (&token, fixture.vault.id()),
        (&other_token, fixture.vault.id()),
    ] {
        contract
            .call("mint")
            .args_json(json!({"account_id": holder, "amount": NEAR_VAULT_FUNDS.to_string()}))
            .transact()
            .await?
            .into_result()?;
    }

    apply_rule_change(
        &fixture.owner,
        &fixture.outsider,
        &fixture.worker,
        &fixture.vault,
        json!({
            "SetAllowance": {
                "key": NEAR_ALLOWANCE_KEY,
                "balance": NEAR_BUDGET.to_string(),
                "refill": "1",
                "max_refill": NEAR_BUDGET.to_string(),
                "period_ns": 86_400_000_000_000u64
            }
        }),
    )
    .await?;
    apply_rule_change(
        &fixture.owner,
        &fixture.outsider,
        &fixture.worker,
        &fixture.vault,
        json!({
            "SetNearPermissions": {
                "role": ROLE,
                "permissions": [{
                    "token": token.id(),
                    "receivers": [card.id(), unregistered.id()],
                    "allowance": NEAR_ALLOWANCE_KEY,
                    "min_per_transfer": NEAR_MIN_PER_TRANSFER.to_string(),
                    "max_per_transfer": NEAR_MAX_PER_TRANSFER.to_string()
                }]
            }
        }),
    )
    .await?;
    Ok(NearFixture {
        token,
        other_token,
        card,
        unregistered,
    })
}

pub fn near_request(token: &Contract, receiver: &Account, amount: u128, reference: &str) -> Value {
    json!({
        "token": token.id(),
        "receiver_id": receiver.id(),
        "amount": amount.to_string(),
        "memo": "card refill",
        "reference": reference
    })
}

pub async fn execute_near(
    fixture: &Fixture,
    caller: &Account,
    request: Value,
) -> Result<ExecutionFinalResult> {
    Ok(caller
        .call(fixture.vault.id(), "execute_near")
        .args_json(json!({"role": ROLE, "request": request}))
        .gas(Gas::from_tgas(100))
        .transact()
        .await?)
}

pub async fn ft_balance(token: &Contract, account: &near_workspaces::AccountId) -> Result<u128> {
    let balance: String = token
        .view("ft_balance_of")
        .args_json(json!({"account_id": account}))
        .await?
        .json()?;
    Ok(balance.parse()?)
}

pub async fn near_operation_by_reference(fixture: &Fixture, reference: &str) -> Result<Value> {
    fixture
        .vault
        .view("get_near_operation_by_reference")
        .args_json(json!({"role": ROLE, "reference": reference}))
        .await?
        .json::<Option<Value>>()?
        .context("NEAR operation missing")
}

pub async fn allowance(fixture: &Fixture, key: [u8; 32]) -> Result<Value> {
    fixture
        .vault
        .view("get_allowance")
        .args_json(json!({"key": key}))
        .await?
        .json::<Option<Value>>()?
        .context("allowance missing")
}

pub struct Fixture {
    pub worker: Worker<Sandbox>,
    pub owner: Account,
    pub agent: Account,
    pub cosigner: Account,
    pub council: Account,
    pub outsider: Account,
    pub vault: Contract,
    pub mpc: Contract,
}

pub async fn setup() -> Result<Fixture> {
    let worker = near_workspaces::sandbox().await?;
    let owner = worker.dev_create_account().await?;
    let agent = worker.dev_create_account().await?;
    let cosigner = worker.dev_create_account().await?;
    let council = worker.dev_create_account().await?;
    let outsider = worker.dev_create_account().await?;
    let vault = worker.dev_deploy(VAULT_WASM).await?;
    let mpc = worker.dev_deploy(MOCK_MPC_WASM).await?;

    mpc.call("new")
        .args_json(json!({"public_key": MPC_PUBLIC_KEY}))
        .transact()
        .await?
        .into_result()?;
    vault
        .call("new")
        .args_json(json!({
            "client_id": CLIENT_ID,
            "owner_id": owner.id(),
            "mpc_contract_id": mpc.id(),
            "policy_version": POLICY_VERSION,
            "registry_version": REGISTRY_VERSION,
            "operation_ttl_ns": OPERATION_TTL_NS,
            "rule_delay_ns": RULE_DELAY_NS,
            "rule_expiration_ns": RULE_EXPIRATION_NS,
            "council": [council.id()]
        }))
        .gas(Gas::from_tgas(100))
        .transact()
        .await?
        .into_result()?;

    owner
        .call(vault.id(), "request_wallet")
        .args_json(json!({"chain_id": CHAIN_ID}))
        .gas(Gas::from_tgas(50))
        .transact()
        .await?
        .into_result()?;

    apply_rule_change(
        &owner,
        &outsider,
        &worker,
        &vault,
        json!({
            "SetRole": {"role": ROLE, "config": role_config()}
        }),
    )
    .await?;
    apply_rule_change(
        &owner,
        &outsider,
        &worker,
        &vault,
        json!({
            "SetRole": {"role": "approver", "config": approver_role_config()}
        }),
    )
    .await?;
    apply_rule_change(
        &owner,
        &outsider,
        &worker,
        &vault,
        json!({
            "GrantMembership": {
                "role": ROLE,
                "member": agent.id(),
                "kind": "Agent",
                "starts_at_ns": "0",
                "ends_at_ns": null,
                "max_uses": 10
            }
        }),
    )
    .await?;
    apply_rule_change(
        &owner,
        &outsider,
        &worker,
        &vault,
        json!({
            "GrantMembership": {
                "role": "approver",
                "member": cosigner.id(),
                "kind": "Human",
                "starts_at_ns": "0",
                "ends_at_ns": null,
                "max_uses": null
            }
        }),
    )
    .await?;
    apply_rule_change(
        &owner,
        &outsider,
        &worker,
        &vault,
        json!({
            "SetAllowance": {
                "key": ALLOWANCE_KEY,
                "balance": ALLOWANCE_BALANCE.to_string(),
                "refill": "100",
                "max_refill": ALLOWANCE_BALANCE.to_string(),
                "period_ns": 10_000_000_000u64
            }
        }),
    )
    .await?;

    let vault_public_key = vault.as_account().secret_key().public_key();
    vault
        .as_account()
        .batch(vault.id())
        .delete_key(vault_public_key)
        .transact()
        .await?
        .into_result()?;
    if !vault.view_access_keys().await?.is_empty() {
        bail!("vault still has access keys after setup");
    }

    Ok(Fixture {
        worker,
        owner,
        agent,
        cosigner,
        council,
        outsider,
        vault,
        mpc,
    })
}

/// Roles-format conditions for `transfer(to == recipient, amount within key)`.
pub fn transfer_conditions(recipient: [u8; 20], key: [u8; 32]) -> Value {
    json!([
        {"parent": 0, "paramType": 5, "operator": 5, "compValue": "0x"},
        {"parent": 0, "paramType": 1, "operator": 16, "compValue": format!("0x{}{}", "00".repeat(12), hex::encode(recipient))},
        {"parent": 0, "paramType": 1, "operator": 28, "compValue": format!("0x{}", hex::encode(key))}
    ])
}

pub fn role_config() -> Value {
    json!({
        "enabled": true,
        "permissions": [{
            "chain_id": CHAIN_ID,
            "target": TOKEN,
            "selector": [0xa9, 0x05, 0x9c, 0xbb],
            "conditions": transfer_conditions(RECIPIENT, ALLOWANCE_KEY),
            "allow_value": false
        }],
        "operation_delay_threshold": MAX_PER_OPERATION.to_string(),
        "operation_delay_ns": 5_000_000_000u64,
        "co_sign_threshold": "300",
        "co_signer_role": "approver",
        "velocity": {"limit": "800", "window_ns": 60_000_000_000u64},
        "gas_limit": "300000",
        "max_fee_per_gas": "100000000000",
        "max_priority_fee_per_gas": "10000000000",
        "max_total_fee": "30000000000000000"
    })
}

pub fn approver_role_config() -> Value {
    json!({
        "enabled": true,
        "permissions": [],
        "operation_delay_threshold": null,
        "operation_delay_ns": 0,
        "co_sign_threshold": null,
        "co_signer_role": null,
        "velocity": null,
        "gas_limit": "21000",
        "max_fee_per_gas": "100000000000",
        "max_priority_fee_per_gas": "10000000000",
        "max_total_fee": "2100000000000000"
    })
}

pub fn request(reference: &str, amount: u128) -> Value {
    json!({
        "chain_id": CHAIN_ID,
        "target": TOKEN,
        "value": "0",
        "calldata": erc20_transfer(RECIPIENT, amount),
        "allowance_amount": amount.to_string(),
        "reference": reference,
        "gas_limit": "120000",
        "max_fee_per_gas": "20000000000",
        "max_priority_fee_per_gas": "1000000000"
    })
}

pub fn erc20_transfer(recipient: [u8; 20], amount: u128) -> Vec<u8> {
    let mut calldata = vec![0xa9, 0x05, 0x9c, 0xbb];
    calldata.extend_from_slice(&[0u8; 12]);
    calldata.extend_from_slice(&recipient);
    calldata.extend_from_slice(&[0u8; 16]);
    calldata.extend_from_slice(&amount.to_be_bytes());
    calldata
}

pub async fn prepare(fixture: &Fixture, reference: &str, amount: u128) -> Result<Value> {
    Ok(fixture
        .agent
        .call(fixture.vault.id(), "prepare")
        .args_json(json!({"role": ROLE, "request": request(reference, amount)}))
        .gas(Gas::from_tgas(100))
        .transact()
        .await?
        .into_result()?
        .json()?)
}

pub async fn authorize(fixture: &Fixture, operation: &Value) -> Result<ExecutionFinalResult> {
    Ok(fixture
        .agent
        .call(fixture.vault.id(), "authorize")
        .args_json(json!({"op_id": operation["op_id"]}))
        .gas(Gas::from_tgas(120))
        .transact()
        .await?)
}

pub async fn get_operation(fixture: &Fixture, operation: &Value) -> Result<Value> {
    fixture
        .vault
        .view("get_operation")
        .args_json(json!({"op_id": operation["op_id"]}))
        .await?
        .json::<Option<Value>>()?
        .context("operation missing")
}

pub fn op_id(operation: &Value) -> [u8; 32] {
    array32(&operation["op_id"])
}

pub fn assert_failure_contains(outcome: &ExecutionFinalResult, expected: &str) {
    let failure = outcome
        .clone()
        .into_result()
        .expect_err("transaction should fail");
    assert!(
        format!("{failure:?}").contains(expected),
        "expected {expected}, got {failure:?}"
    );
}

pub async fn apply_rule_change(
    owner: &Account,
    executor: &Account,
    worker: &Worker<Sandbox>,
    vault: &Contract,
    change: Value,
) -> Result<()> {
    let queued: Value = owner
        .call(vault.id(), "queue_rule_change")
        .args_json(json!({"change": change}))
        .gas(Gas::from_tgas(100))
        .transact()
        .await?
        .into_result()?
        .json()?;
    tests::wait_until_timestamp(
        worker,
        queued["execute_after_ns"]
            .as_str()
            .expect("queued timestamp")
            .parse()?,
    )
    .await?;
    executor
        .call(vault.id(), "execute_rule_change")
        .args_json(json!({"queue_id": queued["queue_id"]}))
        .gas(Gas::from_tgas(100))
        .transact()
        .await?
        .into_result()?;
    Ok(())
}

fn array32(value: &Value) -> [u8; 32] {
    value
        .as_array()
        .expect("array")
        .iter()
        .map(|byte| byte.as_u64().expect("byte") as u8)
        .collect::<Vec<_>>()
        .try_into()
        .expect("32 bytes")
}

/// Settles a signed operation as the API does: NEAR MPC attests the foreign
/// transaction (here the mock MPC, primed with the payload the vault expects).
pub async fn prove(f: &Fixture, op: &Value, cancellation: bool) -> Result<ExecutionFinalResult> {
    use sha2::{Digest as _, Sha256};
    let raw: Vec<u8> = serde_json::from_value(if cancellation {
        op["cancellation"]["signed_transaction"].clone()
    } else {
        op["signed_transaction"].clone()
    })?;
    let tx: [u8; 32] = Keccak256::digest(raw).into();
    let block = [9u8; 32];
    let config: Value = f.vault.view("get_settlement_config").await?.json()?;
    // The finality the vault asks for: Finalized on mainnet, Safe on testnet.
    let (finality, finality_byte) = if config["mainnet"].as_bool().unwrap_or(false) {
        ("Finalized", 2u8)
    } else {
        ("Safe", 1u8)
    };
    let mut bytes = vec![0, 6];
    bytes.extend(tx);
    bytes.extend(1u32.to_le_bytes());
    bytes.extend([0, finality_byte]);
    bytes.extend(1u32.to_le_bytes());
    bytes.extend([1, 0]);
    bytes.extend(block);
    let hash = hex::encode(Sha256::digest(bytes));
    let request = json!({"request":{"Base":{"tx_id":hex::encode(tx),"extractors":["BlockHash"],"finality":finality}},"domain_id":config["foreign_tx_domain_id"],"payload_version":1,"expected_payload_hash":hash});
    f.mpc
        .call("set_foreign_fixture")
        .args_json(json!({"request":request,"payload_hash":hash}))
        .transact()
        .await?
        .into_result()?;
    Ok(f.outsider
        .call(
            f.vault.id(),
            if cancellation {
                "settle_cancellation"
            } else {
                "settle"
            },
        )
        .args_json(json!({"op_id":op["op_id"],"block_hash":block}))
        .gas(Gas::from_tgas(100))
        .transact()
        .await?)
}
