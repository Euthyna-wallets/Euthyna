//! Calls to NEAR contracts from the vault: an agent calls a token's `ft_transfer` through the
//! generic engine (contract, method, conditions on the arguments, budget from an argument).

mod vault_common;

use anyhow::Result;
use near_workspaces::types::{Gas, NearToken};
use serde_json::{Value, json};
use serial_test::serial;
use vault_common::{
    NEAR_ALLOWANCE_KEY, NEAR_BUDGET, NEAR_VAULT_FUNDS, ROLE, allowance, apply_rule_change,
    ft_balance, near_setup, setup,
};

const THREE: u128 = 3_000_000;

#[tokio::test]
#[serial]
async fn an_agent_calls_a_contract_within_its_role() -> Result<()> {
    let fixture = setup().await?;
    let near = near_setup(&fixture).await?;
    apply_rule_change(
        &fixture.owner,
        &fixture.outsider,
        &fixture.worker,
        &fixture.vault,
        json!({"SetNearCallPermissions": {"role": ROLE, "permissions": [{
            "contract": near.token.id(),
            "method": "ft_transfer",
            "conditions": [
                {"path": ["receiver_id"], "check": {"op": "one_of", "value": [
                    format!("\"{}\"", near.card.id()),
                    format!("\"{}\"", near.unregistered.id())
                ]}},
                {"path": ["amount"], "check": {"op": "lte", "value": THREE.to_string()}},
                {"path": ["memo"], "check": {"op": "absent"}}
            ],
            "max_deposit": "1",
            "max_gas_tgas": 30,
            "charge": {"allowance": NEAR_ALLOWANCE_KEY, "from": {"from": "arg", "path": ["amount"]}}
        }]}}),
    )
    .await?;

    let call = |receiver: String, amount: u128, reference: &str| {
        json!({"role": ROLE, "request": {
            "contract": near.token.id(),
            "method": "ft_transfer",
            "args": json!({"receiver_id": receiver, "amount": amount.to_string()}).to_string(),
            "deposit": "1",
            "gas_tgas": 30,
            "reference": reference
        }})
    };
    let outcome = fixture
        .agent
        .call(fixture.vault.id(), "execute_near_call")
        .args_json(call(near.card.id().to_string(), THREE, "CALL-1"))
        .gas(Gas::from_tgas(200))
        .transact()
        .await?;
    let logs = outcome.logs().join("\n");
    outcome.into_result()?;
    assert!(logs.contains("OMNIROLES_NEAR_CALL:"), "{logs}");
    assert_eq!(ft_balance(&near.token, near.card.id()).await?, THREE);
    assert_eq!(
        ft_balance(&near.token, fixture.vault.id()).await?,
        NEAR_VAULT_FUNDS - THREE
    );
    let budget = allowance(&fixture, NEAR_ALLOWANCE_KEY).await?;
    assert_eq!(budget["balance"], (NEAR_BUDGET - THREE).to_string());
    assert_eq!(budget["reserved"], "0");

    // More than the role allows, a memo, a duplicate key: refused before anything is called.
    for (args, why) in [
        (
            json!({"receiver_id": near.card.id(), "amount": (THREE + 1).to_string()}).to_string(),
            "parameterNotAllowed",
        ),
        (
            json!({"receiver_id": near.card.id(), "amount": "1", "memo": "x"}).to_string(),
            "parameterNotAllowed",
        ),
        (
            format!(
                r#"{{"receiver_id":"{}","receiver_id":"{}","amount":"1"}}"#,
                near.card.id(),
                fixture.outsider.id()
            ),
            "ERR_NEARC_DUPLICATE_KEY",
        ),
    ] {
        let mut request = call(near.card.id().to_string(), 1, "CALL-REFUSED");
        request["request"]["args"] = Value::String(args);
        let refused = fixture
            .agent
            .call(fixture.vault.id(), "execute_near_call")
            .args_json(request)
            .gas(Gas::from_tgas(200))
            .transact()
            .await?;
        assert!(format!("{:?}", refused.into_result()).contains(why));
    }

    // The receiver was never registered on the token: the call fails and the budget comes back.
    fixture
        .agent
        .call(fixture.vault.id(), "execute_near_call")
        .args_json(call(
            near.unregistered.id().to_string(),
            1_000_000,
            "CALL-FAILS",
        ))
        .gas(Gas::from_tgas(200))
        .transact()
        .await?
        .into_result()?;
    let budget = allowance(&fixture, NEAR_ALLOWANCE_KEY).await?;
    assert_eq!(budget["balance"], (NEAR_BUDGET - THREE).to_string());
    assert_eq!(budget["reserved"], "0");

    // Someone outside the role is refused.
    let outsider = fixture
        .outsider
        .call(fixture.vault.id(), "execute_near_call")
        .args_json(call(near.card.id().to_string(), 1, "CALL-OUTSIDER"))
        .deposit(NearToken::from_yoctonear(0))
        .gas(Gas::from_tgas(200))
        .transact()
        .await?;
    assert!(format!("{:?}", outsider.into_result()).contains("ERR_MEMBERSHIP_NOT_FOUND"));
    Ok(())
}
