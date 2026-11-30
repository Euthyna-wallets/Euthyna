//! Leash: the trophy token's callback is not a method anyone may call.

use anyhow::Result;
use near_workspaces::types::Gas;
use serde_json::json;
use serial_test::serial;

const LEASH_WASM: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../res/leash.wasm"));

#[tokio::test]
#[serial]
async fn nobody_calls_the_transfer_callback_to_take_a_balance() -> Result<()> {
    let worker = near_workspaces::sandbox().await?;
    let minter = worker.dev_create_account().await?;
    let victim = worker.dev_create_account().await?;
    let thief = worker.dev_create_account().await?;
    let leash = worker.dev_deploy(LEASH_WASM).await?;
    leash
        .call("new")
        .args_json(json!({"minter": minter.id()}))
        .transact()
        .await?
        .into_result()?;
    for account in [victim.id(), thief.id()] {
        minter
            .call(leash.id(), "mint")
            .args_json(json!({"account_id": account, "amount": "1"}))
            .gas(Gas::from_tgas(30))
            .transact()
            .await?
            .into_result()?;
    }
    minter
        .call(leash.id(), "mint")
        .args_json(json!({"account_id": victim.id(), "amount": "99"}))
        .gas(Gas::from_tgas(30))
        .transact()
        .await?
        .into_result()?;
    let taken = thief
        .call(leash.id(), "ft_resolve_transfer")
        .args_json(json!({"sender_id": thief.id(), "receiver_id": victim.id(), "amount": "100"}))
        .gas(Gas::from_tgas(30))
        .transact()
        .await?;
    assert!(taken.is_failure(), "the callback ran for an outside caller");
    let balance: String = leash
        .view("ft_balance_of")
        .args_json(json!({"account_id": victim.id()}))
        .await?
        .json()?;
    assert_eq!(balance, "100");
    Ok(())
}
