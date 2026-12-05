use super::*;
use near_sdk::serde_json::{from_value, json};
use near_sdk::{test_utils::VMContextBuilder, testing_env};
pub(crate) fn context(caller: &str, now: u64) {
    testing_env!(
        VMContextBuilder::new()
            .current_account_id("vault.testnet".parse().unwrap())
            .predecessor_account_id(caller.parse().unwrap())
            .signer_account_id(caller.parse().unwrap())
            .block_timestamp(now)
            .prepaid_gas(Gas::from_tgas(300))
            .build()
    );
}
pub(crate) fn fixture(guard_required: bool, unlimited: bool) -> (Vault, OperationId) {
    near_sdk::mock::with_mocked_blockchain(|b| {
        b.take_storage();
    });
    context("owner.testnet", 1);
    let mut v = Vault::new(
        "acme".into(),
        "owner.testnet".parse().unwrap(),
        "mpc.testnet".parse().unwrap(),
        1,
        1,
        1_000_000_000,
        10,
        100,
        vec!["council.testnet".parse().unwrap()],
        None,
        None,
    );
    v.wallets.insert(
        84532,
        ChainWallet {
            chain_id: 84532,
            mpc_path: "wallet".into(),
            derived_public_key: None,
            address: Some([3; 20]),
            next_nonce: 0,
            active_operation: None,
            in_flight: Vec::new(),
        },
    );
    let conditions = if unlimited {
        vec![]
    } else {
        omniroles_conditions::presets::erc20_transfer_in_list([1; 20], "suppliers", [5; 32])
            .conditions
    };
    let mut config = Vault::dao_gas_config();
    config.guard_required = guard_required;
    config.permissions = vec![Permission {
        chain_id: 84532,
        target: [1; 20],
        selector: Some([0xa9, 5, 0x9c, 0xbb]),
        conditions,
        allow_value: false,
    }];
    v.apply_rule_change(
        RuleChange::SetRole {
            role: "payments".into(),
            config,
        },
        1,
    );
    v.apply_rule_change(
        RuleChange::AddListAddress {
            list: "suppliers".into(),
            address: [2; 20],
            label: "Vendor".into(),
        },
        1,
    );
    v.apply_rule_change(
        RuleChange::GrantMembership {
            role: "payments".into(),
            member: "agent.testnet".parse().unwrap(),
            kind: MembershipKind::Agent,
            starts_at_ns: U64(0),
            ends_at_ns: None,
            max_uses: Some(1),
        },
        1,
    );
    v.apply_rule_change(
        RuleChange::SetAllowance {
            key: [5; 32],
            balance: U128(100),
            refill: U128(0),
            max_refill: U128(100),
            period_ns: 0,
        },
        1,
    );
    context("agent.testnet", 2);
    let request = payment_request("invoice", unlimited);
    let op = v.prepare("payments".into(), request);
    (v, op.op_id)
}
#[test]
fn an_ended_operation_is_forgotten_thirty_days_after_its_expiry_and_no_sooner() {
    use crate::purge::{PURGE_AFTER_NS, PurgeKind};
    let (mut v, op) = fixture(false, true);
    let expiry = v.get_operation(op).unwrap().expires_at_ns.0;
    // Not ended: it stays, however old.
    context("anyone.testnet", expiry + PURGE_AFTER_NS);
    assert_eq!(v.purge(PurgeKind::Evm, vec![op]), 0);
    context("agent.testnet", 3);
    v.cancel_prepared(op);
    // Ended, too soon: it stays.
    context("anyone.testnet", expiry + PURGE_AFTER_NS - 1);
    assert_eq!(v.purge(PurgeKind::Evm, vec![op]), 0);
    assert!(v.get_operation(op).is_some());
    // Thirty days after its expiry, by anyone; an id that names nothing is passed over.
    context("anyone.testnet", expiry + PURGE_AFTER_NS);
    assert_eq!(v.purge(PurgeKind::Evm, vec![[9; 32], op]), 1);
    assert!(v.get_operation(op).is_none());
    assert_eq!(v.purge(PurgeKind::Evm, vec![op]), 0);
}
fn payment_request(reference: &str, unlimited: bool) -> OperationRequest {
    let mut calldata = vec![0xa9, 5, 0x9c, 0xbb];
    calldata.extend([0; 12]);
    calldata.extend([2; 20]);
    calldata.extend([0; 16]);
    calldata.extend(10u128.to_be_bytes());
    from_value(json!({"chain_id":84532,"target":vec![1;20],"value":"0","calldata":calldata,"allowance_amount":if unlimited {"0"} else {"10"},"reference":reference,"gas_limit":"21000","max_fee_per_gas":"2","max_priority_fee_per_gas":"1"})).unwrap()
}
fn signed(v: &mut Vault, id: OperationId) {
    let _ = v.authorize(id);
    v.operations.get_mut(&id).unwrap().signed_transaction = Some(vec![2, 4, 6]);
}
fn response(payload_hash: [u8; 32]) -> foreign::VerifyResponse {
    from_value(json!({"payload_hash":hex::encode(payload_hash),"signature":{"scheme":"Secp256k1","big_r":{"affine_point":"00"},"s":{"scalar":"00"},"recovery_id":0}})).unwrap()
}
fn proof_args(v: &Vault, id: OperationId, cancel: bool) -> ([u8; 32], [u8; 32]) {
    let op = v.operations.get(&id).unwrap();
    let raw = if cancel {
        op.cancellation
            .as_ref()
            .unwrap()
            .signed_transaction
            .as_ref()
            .unwrap()
    } else {
        op.signed_transaction.as_ref().unwrap()
    };
    let tx_hash = env::keccak256_array(raw);
    (
        tx_hash,
        foreign::payload_hash(6, tx_hash, [9; 32], foreign::Finality::Safe.byte()),
    )
}
fn verify(v: &mut Vault, id: OperationId, cancel: bool, valid: bool) {
    let _ = if cancel {
        v.settle_cancellation(id, [9; 32])
    } else {
        v.settle(id, [9; 32])
    };
    let (tx_hash, expected) = proof_args(v, id, cancel);
    context("vault.testnet", 3);
    v.on_settle_verified(
        id,
        cancel,
        tx_hash,
        expected,
        Ok(response(if valid { expected } else { [0; 32] })),
    );
}

#[test]
fn unguarded_success_spends_and_frees() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    verify(&mut v, id, false, true);
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::Confirmed
    );
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().balance.0, 90);
    assert!(v.wallets.get(&84532).unwrap().active_operation.is_none());
}
#[test]
/// A role voted with a Guard before #241 stays stopped until a vote without it.
#[should_panic(expected = "ERR_GUARD_RETIRED")]
fn a_role_voted_with_a_guard_waits_for_a_new_vote() {
    let (mut v, id) = fixture(true, false);
    let _ = v.authorize(id);
}
#[test]
fn wrong_proof_cannot_refund() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    verify(&mut v, id, false, false);
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::PossiblySigned
    );
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().reserved.0, 10);
}
#[test]
fn cancellation_proof_refunds() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    context("stranger.testnet", 3_600_000_000_003);
    let _ = v.cancel_nonce(id);
    v.operations
        .get_mut(&id)
        .unwrap()
        .cancellation
        .as_mut()
        .unwrap()
        .signed_transaction = Some(vec![8, 9]);
    verify(&mut v, id, true, true);
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::Cancelled
    );
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().balance.0, 100);
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().reserved.0, 0);
}
#[test]
fn timeout_spends_and_unlimited_frees() {
    for unlimited in [false, true] {
        let (mut v, id) = fixture(false, unlimited);
        signed(&mut v, id);
        context("stranger.testnet", 21_600_000_000_003);
        v.release_unconfirmed(id);
        assert_eq!(
            v.operations.get(&id).unwrap().state,
            OperationState::Unconfirmed
        );
        assert!(v.wallets.get(&84532).unwrap().active_operation.is_none());
        assert_eq!(v.wallets.get(&84532).unwrap().next_nonce, 1);
        assert_eq!(
            v.allowances.get(&[5; 32]).unwrap().balance.0,
            if unlimited { 100 } else { 90 }
        );
    }
}
mod attested {
    use super::*;
    use ed25519_dalek::{Signer as _, SigningKey};

    const ETHEREUM: u64 = 11155111;

    /// The fixture's signed operation, as if it were on a chain MPC does not attest.
    fn on_ethereum() -> (Vault, OperationId, [u8; 32]) {
        let (mut v, id) = fixture(false, false);
        signed(&mut v, id);
        v.operations.get_mut(&id).unwrap().request.chain_id = ETHEREUM;
        let wallet = v.wallets.get(&84532).unwrap().clone();
        v.wallets.insert(ETHEREUM, wallet);
        let raw = v.operations.get(&id).unwrap().signed_transaction.clone();
        let hash = env::keccak256_array(&raw.unwrap());
        (v, id, hash)
    }
    fn attest(
        key: &SigningKey,
        vault: &str,
        id: &OperationId,
        chain: u64,
        hash: &[u8; 32],
    ) -> Base64VecU8 {
        let message = crate::foreign::attestation_message(vault, id, chain, hash, false);
        Base64VecU8(key.sign(&message).to_bytes().to_vec())
    }
    fn accepted(outcome: PromiseOrValue<bool>) -> bool {
        matches!(outcome, PromiseOrValue::Value(true))
    }
    fn hex_key(key: &SigningKey) -> Result<Option<String>, PromiseError> {
        Ok(Some(hex::encode(key.verifying_key().to_bytes())))
    }

    #[test]
    fn the_attester_s_word_confirms_what_the_vault_signed_and_keeps_the_budget_spent() {
        let (mut v, id, hash) = on_ethereum();
        let key = SigningKey::from_bytes(&[7; 32]);
        let vault = env::current_account_id().to_string();
        let good = attest(&key, &vault, &id, ETHEREUM, &hash);
        // Nomos names no key, or cannot be read: nothing is accepted.
        assert!(!accepted(v.on_attester_key(
            id,
            false,
            hash,
            good.clone(),
            true,
            Ok(None)
        )));
        assert!(!accepted(v.on_attester_key(
            id,
            false,
            hash,
            good.clone(),
            true,
            Err(PromiseError::Failed)
        )));
        // Another key, vault, chain, transaction, or the cancellation in place of the transaction.
        let other = SigningKey::from_bytes(&[8; 32]);
        for bad in [
            attest(&other, &vault, &id, ETHEREUM, &hash),
            attest(&key, "other.testnet", &id, ETHEREUM, &hash),
            attest(&key, &vault, &id, 1, &hash),
            attest(&key, &vault, &id, ETHEREUM, &[9; 32]),
            attest(&key, &vault, &[9; 32], ETHEREUM, &hash),
        ] {
            assert!(!accepted(v.on_attester_key(
                id,
                false,
                hash,
                bad,
                true,
                hex_key(&key)
            )));
        }
        assert!(!accepted(v.on_attester_key(
            id,
            false,
            [9; 32],
            good.clone(),
            true,
            hex_key(&key)
        )));
        assert!(!accepted(v.on_attester_key(
            id,
            true,
            hash,
            good.clone(),
            true,
            hex_key(&key)
        )));
        assert_eq!(
            v.operations.get(&id).unwrap().state,
            OperationState::PossiblySigned
        );
        // The attestation itself: confirmed, the wallet is free, the budget is spent.
        assert!(accepted(v.on_attester_key(
            id,
            false,
            hash,
            good.clone(),
            true,
            hex_key(&key)
        )));
        assert_eq!(
            v.operations.get(&id).unwrap().state,
            OperationState::Confirmed
        );
        assert_eq!(v.allowances.get(&[5; 32]).unwrap().balance.0, 90);
        assert!(v.wallets.get(&ETHEREUM).unwrap().active_operation.is_none());
        // Once more: nothing.
        assert!(!accepted(v.on_attester_key(
            id,
            false,
            hash,
            good,
            true,
            hex_key(&key)
        )));
    }

    /// The same bytes as apps/api/src/attestation.test.ts.
    #[test]
    fn the_message_is_the_one_the_server_signs() {
        let message = crate::foreign::attestation_message(
            "acme.euthyna-accounts.testnet",
            &[7; 32],
            ETHEREUM,
            &[9; 32],
            true,
        );
        assert_eq!(
            hex::encode(message),
            "65757468796e612d736574746c652f310a1d00000061636d652e65757468796e612d6163636f756e74732e746573746e65740707070707070707070707070707070707070707070707070707070707070707a736aa0000000000090909090909090909090909090909090909090909090909090909090909090901"
        );
    }

    #[test]
    #[should_panic(expected = "ERR_USE_SETTLE")]
    fn a_chain_mpc_attests_is_settled_by_its_proof_only() {
        let (mut v, id) = fixture(false, false);
        signed(&mut v, id);
        let _ = v.settle_attested(id, Base64VecU8(vec![0; 64]), false);
    }

    #[test]
    fn a_parent_that_cannot_answer_sends_testnet_to_its_registry_once_and_mainnet_nowhere() {
        let (mut v, id, hash) = on_ethereum();
        let signature = Base64VecU8(vec![0; 64]);
        let asked = |outcome: PromiseOrValue<bool>| matches!(outcome, PromiseOrValue::Promise(_));
        // Testnet, first answer missing: the registry is asked.
        assert!(asked(v.on_attester_key(
            id,
            false,
            hash,
            signature.clone(),
            false,
            Err(PromiseError::Failed)
        )));
        assert!(
            near_sdk::test_utils::get_created_receipts()
                .iter()
                .any(|receipt| receipt.receiver_id.as_str() == "euthyna-attester.testnet")
        );
        // Its answer missing too: nothing more.
        assert!(!asked(v.on_attester_key(
            id,
            false,
            hash,
            signature.clone(),
            true,
            Err(PromiseError::Failed)
        )));
        // A parent that answers "no key" is believed.
        assert!(!asked(v.on_attester_key(
            id,
            false,
            hash,
            signature.clone(),
            false,
            Ok(None)
        )));
        // Mainnet's Nomos names the key itself: no other account is ever asked.
        v.settlement_config.mainnet = true;
        assert!(!asked(v.on_attester_key(
            id,
            false,
            hash,
            signature,
            false,
            Err(PromiseError::Failed)
        )));
    }

    #[test]
    fn the_attestation_goes_to_the_vault_s_parent_for_the_key() {
        let (mut v, id, _) = on_ethereum();
        let _ = v.settle_attested(id, Base64VecU8(vec![0; 64]), false);
        let receipts = near_sdk::test_utils::get_created_receipts();
        let parent = env::current_account_id()
            .as_str()
            .split_once('.')
            .unwrap()
            .1
            .to_string();
        assert!(
            receipts
                .iter()
                .any(|receipt| receipt.receiver_id.as_str() == parent)
        );
    }
}
#[test]
#[should_panic(expected = "ERR_UNCONFIRMED_TOO_EARLY")]
fn early_release_fails() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    v.release_unconfirmed(id);
}
#[test]
#[should_panic(expected = "ERR_CANCEL_TOO_EARLY")]
fn early_cancel_fails() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    let _ = v.cancel_nonce(id);
}
#[test]
fn bogus_proofs_do_not_block_valid_proof_and_success_is_idempotent() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    for i in 0..20 {
        context("attacker.testnet", 10 + i);
        let _ = v.settle(id, [i as u8; 32]);
    }
    let (hash, expected) = proof_args(&v, id, false);
    verify(&mut v, id, false, true);
    v.on_settle_verified(id, false, hash, expected, Ok(response(expected)));
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::Confirmed
    );
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().balance.0, 90);
    assert_eq!(
        v.memberships
            .get(&MembershipKey {
                role: "payments".into(),
                member: "agent.testnet".parse().unwrap()
            })
            .unwrap()
            .used_uses,
        1
    );
}

#[test]
fn lists_go_through_delay_and_veto() {
    let (mut v, _) = fixture(false, true);
    context("owner.testnet", 5);
    let entry = v.queue_rule_change(RuleChange::AddListAddress {
        list: "suppliers".into(),
        address: [4; 20],
        label: "New".into(),
    });
    context("council.testnet", 6);
    v.veto_rule_change(entry.queue_id);
    context("stranger.testnet", 20);
    assert_eq!(v.get_address_list("suppliers".into()).len(), 1);
    context("owner.testnet", 21);
    let entry = v.queue_rule_change(RuleChange::AddListAddress {
        list: "suppliers".into(),
        address: [4; 20],
        label: "New".into(),
    });
    context("stranger.testnet", 32);
    drop(v.execute_rule_change(entry.queue_id));
    assert_eq!(v.get_address_list("suppliers".into()).len(), 2);
}
#[test]
#[should_panic(expected = "ERR_CANCELLATION_ALREADY_SIGNED")]
fn signed_cancellation_cannot_be_requested_again() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    context("stranger.testnet", 3_600_000_000_003);
    let _ = v.cancel_nonce(id);
    v.operations
        .get_mut(&id)
        .unwrap()
        .cancellation
        .as_mut()
        .unwrap()
        .signed_transaction = Some(vec![8, 9]);
    let _ = v.cancel_nonce(id);
}
#[test]
fn bogus_proofs_do_not_block_timeout() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    for i in 0..20 {
        context("attacker.testnet", 10 + i);
        let _ = v.settle(id, [i as u8; 32]);
    }
    context("stranger.testnet", 21_600_000_000_003);
    v.release_unconfirmed(id);
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::Unconfirmed
    );
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().balance.0, 90);
}

#[test]
#[should_panic(expected = "ERR_CANCELLATION_PROOF_REQUIRED")]
fn trusted_cancellation_cannot_refund() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    context("owner.testnet", 3);
    v.confirm_cancellation(id, [0; 32]);
}
#[test]
#[should_panic(expected = "ERR_ADDRESS_LIST_FULL")]
fn list_limit() {
    let (mut v, _) = fixture(false, true);
    for i in 0..256u16 {
        let mut address = [0; 20];
        address[18..].copy_from_slice(&i.to_be_bytes());
        v.apply_rule_change(
            RuleChange::AddListAddress {
                list: "suppliers".into(),
                address,
                label: "Vendor".into(),
            },
            1,
        );
    }
}
#[test]
#[should_panic(expected = "ERR_ADDRESS_LABEL_LENGTH")]
fn label_limit() {
    Vault::validate_rule_change(&RuleChange::AddListAddress {
        list: "suppliers".into(),
        address: [1; 20],
        label: "x".repeat(65),
    });
}
#[test]
#[should_panic(expected = "ERR_ADDRESS_LIST_NAME")]
fn list_name_limit() {
    Vault::validate_rule_change(&RuleChange::RemoveListAddress {
        list: "bad name".into(),
        address: [1; 20],
    });
}
#[test]
fn wrong_hash_and_response_do_not_change_state() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    let (hash, expected) = proof_args(&v, id, false);
    context("vault.testnet", 4);
    v.on_settle_verified(id, false, [0; 32], expected, Ok(response(expected)));
    v.on_settle_verified(id, false, hash, expected, Ok(response([0; 32])));
    v.on_settle_verified(id, false, hash, expected, Err(PromiseError::Failed));
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::PossiblySigned
    );
    verify(&mut v, id, false, true);
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::Confirmed
    );
}

#[test]
fn bogus_proofs_do_not_block_cancellation_and_late_success_does_nothing() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    for i in 0..20 {
        context("attacker.testnet", 10 + i);
        let _ = v.settle(id, [i as u8; 32]);
    }
    context("stranger.testnet", 3_600_000_000_003);
    let _ = v.cancel_nonce(id);
    let op = v.operations.get_mut(&id).unwrap();
    let cancel = op.cancellation.as_mut().unwrap();
    assert_eq!(cancel.transaction.max_fee_per_gas.0, 4);
    assert_eq!(cancel.transaction.max_priority_fee_per_gas.0, 2);
    assert_eq!(cancel.transaction.nonce, op.transaction.nonce);
    cancel.signed_transaction = Some(vec![8, 9]);
    let (hash, expected) = proof_args(&v, id, true);
    context("stranger.testnet", 21_600_000_000_003);
    v.release_unconfirmed(id);
    context("vault.testnet", 21_600_000_000_004);
    v.on_settle_verified(id, true, hash, expected, Ok(response(expected)));
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::Unconfirmed
    );
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().balance.0, 90);
}

#[test]
#[should_panic(expected = "ERR_CONDITIONS_CHANGED")]
fn removed_supplier_is_rechecked_before_signature() {
    let (mut v, id) = fixture(false, false);
    v.apply_rule_change(
        RuleChange::RemoveListAddress {
            list: "suppliers".into(),
            address: [2; 20],
        },
        2,
    );
    let _ = v.authorize(id);
}

#[test]
#[should_panic(expected = "ERR_SIGNED_TRANSACTION_REQUIRED")]
fn cancellation_requires_a_stored_signed_transaction() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    let _ = v.settle_cancellation(id, [9; 32]);
}
#[test]
#[should_panic(expected = "ERR_FOREIGN_CHAIN_UNAVAILABLE")]
fn unsupported_chain_cannot_settle() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    v.operations.get_mut(&id).unwrap().request.chain_id = 11155111;
    let _ = v.settle(id, [9; 32]);
}
#[test]
#[should_panic(expected = "ERR_NOT_POSSIBLY_SIGNED")]
fn terminal_operation_cannot_settle_twice() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    verify(&mut v, id, false, true);
    let _ = v.settle(id, [9; 32]);
}

#[test]
fn migration_batch_is_one_queued_rule() {
    let (mut v, _) = fixture(false, true);
    context("owner.testnet", 5);
    let rule = v.queue_rule_change(RuleChange::AddListAddresses {
        list: "suppliers".into(),
        entries: vec![
            ListAddress {
                address: [4; 20],
                label: "A".into(),
            },
            ListAddress {
                address: [6; 20],
                label: "B".into(),
            },
        ],
    });
    assert_eq!(v.get_address_list("suppliers".into()).len(), 1);
    context("stranger.testnet", 16);
    drop(v.execute_rule_change(rule.queue_id));
    assert_eq!(v.get_address_list("suppliers".into()).len(), 3);
}

#[test]
fn zero_original_tip_still_produces_a_replaceable_cancellation() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    v.operations
        .get_mut(&id)
        .unwrap()
        .transaction
        .max_priority_fee_per_gas = U128(0);
    context("attacker.testnet", 3_600_000_000_003);
    let _ = v.cancel_nonce(id);
    let cancellation = v
        .operations
        .get_mut(&id)
        .unwrap()
        .cancellation
        .as_mut()
        .unwrap();
    assert_eq!(cancellation.transaction.max_priority_fee_per_gas.0, 1);
    cancellation.signed_transaction = Some(vec![8, 9]);
    verify(&mut v, id, true, true);
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().balance.0, 100);
}

#[test]
fn failed_cancellation_signature_can_retry_the_same_transaction() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    context("stranger.testnet", 3_600_000_000_003);
    let _ = v.cancel_nonce(id);
    let attempt = v.operations.get(&id).unwrap().cancellation.clone().unwrap();
    context("vault.testnet", 3_600_000_000_004);
    v.on_cancel_signature(id, attempt.tx_digest, Err(PromiseError::Failed));
    assert!(
        v.operations
            .get(&id)
            .unwrap()
            .cancellation
            .as_ref()
            .unwrap()
            .signature
            .is_none()
    );
    v.roles.get_mut("payments").unwrap().config.max_fee_per_gas = U128(0);
    context("stranger.testnet", 3_600_000_000_005);
    let _ = v.cancel_nonce(id);
    let retried = v
        .operations
        .get(&id)
        .unwrap()
        .cancellation
        .as_ref()
        .unwrap();
    assert_eq!(retried.tx_digest, attempt.tx_digest);
    assert_eq!(
        near_sdk::serde_json::to_value(&retried.transaction).unwrap(),
        near_sdk::serde_json::to_value(&attempt.transaction).unwrap()
    );
    assert_eq!(retried.request_count, 2);
    assert_eq!(retried.requested_at_ns, 3_600_000_000_005);
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::PossiblySigned
    );
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().reserved.0, 10);
}

#[test]
fn concurrent_cancellation_retries_keep_the_first_signed_transaction() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    for i in 0..3 {
        context("stranger.testnet", 3_600_000_000_003 + i);
        let _ = v.cancel_nonce(id);
    }
    let digest = v
        .operations
        .get(&id)
        .unwrap()
        .cancellation
        .as_ref()
        .unwrap()
        .tx_digest;
    let signature = |scalar: &str| {
        from_value(json!({"scheme":"Secp256k1","big_r":{"affine_point":format!("02{}", "11".repeat(32))},"s":{"scalar":scalar.repeat(32)},"recovery_id":0})).unwrap()
    };
    context("vault.testnet", 3_600_000_000_006);
    v.on_cancel_signature(id, digest, Ok(signature("22")));
    let raw = v
        .operations
        .get(&id)
        .unwrap()
        .cancellation
        .as_ref()
        .unwrap()
        .signed_transaction
        .clone();
    assert!(raw.is_some());
    v.on_cancel_signature(id, digest, Ok(signature("33")));
    v.on_cancel_signature(id, digest, Err(PromiseError::Failed));
    let attempt = v
        .operations
        .get(&id)
        .unwrap()
        .cancellation
        .as_ref()
        .unwrap();
    assert_eq!(attempt.signed_transaction, raw);
    assert_eq!(attempt.request_count, 3);
}

/// Lets the agent prepare more than one operation.
fn unlimited_uses(v: &mut Vault) {
    v.memberships
        .get_mut(&MembershipKey {
            role: "payments".into(),
            member: "agent.testnet".parse().unwrap(),
        })
        .unwrap()
        .max_uses = None;
}
fn next_operation(v: &mut Vault, reference: &str) -> OperationId {
    context("agent.testnet", 2);
    let id = v
        .prepare("payments".into(), payment_request(reference, false))
        .op_id;
    signed(v, id);
    id
}
fn wallet(v: &Vault) -> &ChainWallet {
    v.wallets.get(&84532).unwrap()
}

#[test]
fn signed_operation_frees_the_next_nonce() {
    let (mut v, first) = fixture(false, false);
    unlimited_uses(&mut v);
    signed(&mut v, first);
    let second = next_operation(&mut v, "invoice-2");
    assert_eq!(v.operations.get(&second).unwrap().evm_nonce, 1);
    assert_eq!(wallet(&v).in_flight, vec![first, second]);
    assert_eq!(wallet(&v).next_nonce, 2);
    // Settlement order does not matter.
    verify(&mut v, second, false, true);
    verify(&mut v, first, false, true);
    for id in [first, second] {
        assert_eq!(
            v.operations.get(&id).unwrap().state,
            OperationState::Confirmed
        );
    }
    assert!(wallet(&v).in_flight.is_empty());
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().balance.0, 80);
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().reserved.0, 0);
}
#[test]
#[should_panic(expected = "ERR_WALLET_QUEUE_BUSY")]
fn unsigned_operation_still_holds_the_nonce() {
    let (mut v, _first) = fixture(false, false);
    unlimited_uses(&mut v);
    context("agent.testnet", 2);
    v.prepare("payments".into(), payment_request("invoice-2", false));
}
#[test]
fn in_flight_queue_is_capped() {
    let (mut v, first) = fixture(false, false);
    unlimited_uses(&mut v);
    signed(&mut v, first);
    for n in 1..types::MAX_IN_FLIGHT {
        next_operation(&mut v, &format!("invoice-{n}"));
    }
    assert_eq!(wallet(&v).in_flight.len(), types::MAX_IN_FLIGHT);
    assert!(!wallet(&v).accepts_operation());
    context("agent.testnet", 2);
    let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        v.prepare("payments".into(), payment_request("one-too-many", false))
    }));
    assert!(refused.is_err());
    // Settling any of them makes room again.
    verify(&mut v, first, false, true);
    let next = next_operation(&mut v, "after-settle");
    assert_eq!(
        v.operations.get(&next).unwrap().evm_nonce,
        types::MAX_IN_FLIGHT as u64
    );
}
#[test]
fn cancelled_nonce_does_not_touch_later_operations() {
    let (mut v, first) = fixture(false, false);
    unlimited_uses(&mut v);
    signed(&mut v, first);
    let second = next_operation(&mut v, "invoice-2");
    context("stranger.testnet", 3_600_000_000_003);
    let _ = v.cancel_nonce(first);
    v.operations
        .get_mut(&first)
        .unwrap()
        .cancellation
        .as_mut()
        .unwrap()
        .signed_transaction = Some(vec![8, 9]);
    verify(&mut v, first, true, true);
    assert_eq!(
        v.operations.get(&first).unwrap().state,
        OperationState::Cancelled
    );
    assert_eq!(
        v.operations.get(&second).unwrap().state,
        OperationState::PossiblySigned
    );
    assert_eq!(wallet(&v).in_flight, vec![second]);
    // Only the cancelled operation is refunded.
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().balance.0, 100);
    assert_eq!(v.allowances.get(&[5; 32]).unwrap().reserved.0, 10);
}

#[test]
fn an_upgrade_moves_to_the_voted_global_code_and_migrates() {
    let (mut v, _) = fixture(false, false);
    context("owner.testnet", 3);
    let queued = v.queue_rule_change(RuleChange::Upgrade {
        code_hash: [7; 32].into(),
    });
    // After the rule delay, with the gas an upgrade needs.
    context("anyone.testnet", 3 + 10);
    drop(v.execute_rule_change(queued.queue_id));
    let receipts = near_sdk::test_utils::get_created_receipts();
    let upgrade = receipts
        .iter()
        .find(|receipt| receipt.receiver_id.as_str() == "vault.testnet")
        .expect("no receipt to the vault");
    assert!(upgrade.actions.iter().any(|action| matches!(action, near_sdk::mock::MockAction::FunctionCallWeight { method_name, .. } if method_name == b"migrate")));
}
#[test]
#[should_panic(expected = "ERR_OWNER_ONLY")]
fn only_the_dao_queues_an_upgrade() {
    let (mut v, _) = fixture(false, false);
    context("factory.testnet", 3);
    v.queue_rule_change(RuleChange::Upgrade {
        code_hash: [1; 32].into(),
    });
}

mod solana_flow {
    use super::*;
    use crate::solana::*;
    use ed25519_dalek::{Signer as _, SigningKey};

    const AGENT: &str = "agent.testnet";
    const OK_TO: [u8; 32] = [9; 32];
    const BUDGET_KEY: [u8; 32] = [0x50; 32];

    fn result_with(value: Vec<u8>) {
        testing_env!(
            VMContextBuilder::new()
                .current_account_id("vault.testnet".parse().unwrap())
                .predecessor_account_id("vault.testnet".parse().unwrap())
                .prepaid_gas(Gas::from_tgas(300))
                .block_timestamp(3)
                .build(),
            near_sdk::test_vm_config(),
            near_sdk::RuntimeFeesConfig::test(),
            Default::default(),
            vec![near_sdk::PromiseResult::Successful(value)],
        );
    }

    /// A vault whose role "payments" may send up to 1 SOL a day to OK_TO.
    fn setup() -> (Vault, SigningKey) {
        let (mut v, _) = fixture(false, false);
        let key = SigningKey::from_bytes(&[42; 32]);
        let public = key.verifying_key().to_bytes();
        context("owner.testnet", 3);
        drop(v.request_solana_wallet());
        result_with(format!("\"ed25519:{}\"", bs58::encode(public).into_string()).into_bytes());
        v.on_solana_public_key(Ok(format!(
            "ed25519:{}",
            bs58::encode(public).into_string()
        )));
        v.memberships
            .get_mut(&MembershipKey {
                role: "payments".into(),
                member: AGENT.parse().unwrap(),
            })
            .unwrap()
            .max_uses = None;
        v.apply_rule_change(
            RuleChange::SetAllowance {
                key: BUDGET_KEY,
                balance: U128(1_000_000_000),
                refill: U128(1_000_000_000),
                max_refill: U128(1_000_000_000),
                period_ns: 86_400_000_000_000,
            },
            3,
        );
        v.apply_rule_change(
            RuleChange::SetSolanaPermissions {
                role: "payments".into(),
                permissions: vec![SolanaPermission {
                    asset: SolanaAsset::Sol,
                    recipients: vec![OK_TO],
                    allowance: BUDGET_KEY,
                }],
            },
            3,
        );
        (v, key)
    }

    fn request(to: [u8; 32], lamports: u64, reference: &str) -> SolanaTransferRequest {
        SolanaTransferRequest {
            asset: SolanaAsset::Sol,
            to,
            amount: U64(lamports),
            recent_blockhash: [3; 32],
            reference: reference.into(),
        }
    }

    fn last_op(v: &Vault, reference: &str) -> SolanaOperation {
        let op_id = *v
            .references
            .get(&ReferenceKey {
                role: "payments".into(),
                reference: reference.into(),
            })
            .unwrap();
        v.get_solana_operation(op_id).unwrap()
    }

    #[test]
    fn derives_the_wallet_from_the_mpc_key() {
        let (v, key) = setup();
        assert_eq!(
            v.get_solana_wallet().unwrap().address,
            Some(key.verifying_key().to_bytes())
        );
    }

    #[test]
    fn signs_settles_and_spends_the_budget() {
        let (mut v, key) = setup();
        context(AGENT, 3);
        drop(v.execute(
            "payments".into(),
            crate::agent::AgentRequest::Solana {
                request: request(OK_TO, 400_000_000, "pay-1"),
                token_2022_decimals: None,
            },
        ));
        let op = last_op(&v, "pay-1");
        assert_eq!(
            v.allowances.get(&BUDGET_KEY).unwrap().reserved.0,
            400_000_000
        );

        // A signature by any other key, or over another message, is dropped.
        let wrong = SigningKey::from_bytes(&[1; 32])
            .sign(&op.message)
            .to_bytes();
        result_with(vec![]);
        v.on_solana_signature(
            op.op_id,
            Ok(MpcSignatureResponse::Ed25519 {
                signature: wrong.to_vec(),
            }),
        );
        assert!(
            v.get_solana_operation(op.op_id)
                .unwrap()
                .signed_transaction
                .is_none()
        );

        let good = key.sign(&op.message).to_bytes();
        v.on_solana_signature(
            op.op_id,
            Ok(MpcSignatureResponse::Ed25519 {
                signature: good.to_vec(),
            }),
        );
        let signed = v.get_solana_operation(op.op_id).unwrap();
        let wire = signed.signed_transaction.unwrap();
        assert_eq!(&wire[1..65], &good);
        assert_eq!(&wire[65..], op.message.as_slice());

        // A wrong attestation does nothing; the right one confirms and spends.
        let expected = crate::solana::payload_hash(&good);
        let response = |hash: [u8; 32]| -> foreign::VerifyResponse {
            from_value(json!({"payload_hash":hex::encode(hash),"signature":{"scheme":"Ed25519","signature":[0]}})).unwrap()
        };
        v.on_solana_settled(op.op_id, expected, Ok(response([0; 32])));
        assert_eq!(
            v.get_solana_operation(op.op_id).unwrap().state,
            OperationState::PossiblySigned
        );
        v.on_solana_settled(op.op_id, expected, Ok(response(expected)));
        assert_eq!(
            v.get_solana_operation(op.op_id).unwrap().state,
            OperationState::Confirmed
        );
        let budget = v.allowances.get(&BUDGET_KEY).unwrap();
        assert_eq!((budget.balance.0, budget.reserved.0), (600_000_000, 0));
    }

    #[test]
    fn refuses_what_the_role_does_not_allow() {
        let (v, key) = setup();
        let agent: AccountId = AGENT.parse().unwrap();
        let check = |request| {
            v.check(
                "payments".into(),
                agent.clone(),
                crate::agent::AgentRequest::Solana {
                    request: request,
                    token_2022_decimals: None,
                },
            )
            .reason
        };
        assert_eq!(check(request(OK_TO, 1, "a")), None);
        assert_eq!(
            check(request([8; 32], 1, "a")).as_deref(),
            Some("FunctionNotAllowed")
        );
        assert_eq!(
            check(request(OK_TO, 1_000_000_001, "a")).as_deref(),
            Some("allowanceExceeded")
        );
        assert_eq!(
            check(request(key.verifying_key().to_bytes(), 1, "a")).as_deref(),
            Some("ERR_SELF_TRANSFER")
        );
        let spl = SolanaTransferRequest {
            asset: SolanaAsset::Spl { mint: [5; 32] },
            ..request(OK_TO, 1, "a")
        };
        assert_eq!(check(spl).as_deref(), Some("FunctionNotAllowed"));
        assert_eq!(
            v.check(
                "payments".into(),
                "stranger.testnet".parse().unwrap(),
                crate::agent::AgentRequest::Solana {
                    request: request(OK_TO, 1, "a"),
                    token_2022_decimals: None
                }
            )
            .reason
            .as_deref(),
            Some("ERR_MEMBERSHIP_NOT_FOUND")
        );
    }

    #[test]
    #[should_panic(expected = "ERR_REFERENCE_ALREADY_USED")]
    fn a_reference_is_used_once() {
        let (mut v, _) = setup();
        context(AGENT, 3);
        drop(v.execute(
            "payments".into(),
            crate::agent::AgentRequest::Solana {
                request: request(OK_TO, 1, "same"),
                token_2022_decimals: None,
            },
        ));
        drop(v.execute(
            "payments".into(),
            crate::agent::AgentRequest::Solana {
                request: request(OK_TO, 1, "same"),
                token_2022_decimals: None,
            },
        ));
    }

    /// A transfer signed at t=3 that never lands: its op id, from the vault's log.
    fn unlanded(v: &mut Vault) -> [u8; 32] {
        context(AGENT, 3);
        drop(v.execute(
            "payments".into(),
            crate::agent::AgentRequest::Solana {
                request: request(OK_TO, 1, "lost"),
                token_2022_decimals: None,
            },
        ));
        let log = near_sdk::test_utils::get_logs()
            .into_iter()
            .find_map(|line| {
                line.strip_prefix("OMNIROLES_SOLANA_OPERATION:")
                    .map(str::to_owned)
            })
            .expect("operation logged");
        hex::decode(log).unwrap().try_into().unwrap()
    }

    /// A Solana transaction that has not landed is released once its blockhash has expired
    /// (15 minutes), not after the settlement timeout (6 hours on testnet).
    #[test]
    fn an_unlanded_solana_transfer_frees_the_role_after_fifteen_minutes() {
        let (mut v, _) = setup();
        assert!(
            v.settlement_config.unconfirmed_after_ns.0 > crate::solana::SOLANA_EXPIRED_AFTER_NS
        );
        let op_id = unlanded(&mut v);
        context("anyone.testnet", 3 + crate::solana::SOLANA_EXPIRED_AFTER_NS);
        v.release_unconfirmed(op_id);
    }

    #[test]
    #[should_panic(expected = "ERR_UNCONFIRMED_TOO_EARLY")]
    fn not_before_its_blockhash_has_expired() {
        let (mut v, _) = setup();
        let op_id = unlanded(&mut v);
        context("anyone.testnet", 2 + crate::solana::SOLANA_EXPIRED_AFTER_NS);
        v.release_unconfirmed(op_id);
    }

    #[test]
    #[should_panic(expected = "ERR_OWNER_ONLY")]
    fn only_the_dao_opens_the_solana_wallet() {
        let (mut v, _) = fixture(false, false);
        context(AGENT, 3);
        drop(v.request_solana_wallet());
    }
}

#[test]
#[should_panic(expected = "ERR_UPGRADE_NEEDS_MORE_GAS")]
fn an_upgrade_cannot_be_burned_with_little_gas() {
    let (mut v, _) = fixture(false, false);
    context("owner.testnet", 3);
    let queued = v.queue_rule_change(RuleChange::Upgrade {
        code_hash: [1; 32].into(),
    });
    testing_env!(
        VMContextBuilder::new()
            .current_account_id("vault.testnet".parse().unwrap())
            .predecessor_account_id("stranger.testnet".parse().unwrap())
            .block_timestamp(50)
            .prepaid_gas(Gas::from_tgas(100))
            .build()
    );
    drop(v.execute_rule_change(queued.queue_id));
}

fn execute_as_stranger(v: &mut Vault, queue_id: QueueId) {
    testing_env!(
        VMContextBuilder::new()
            .current_account_id("vault.testnet".parse().unwrap())
            .predecessor_account_id("stranger.testnet".parse().unwrap())
            .block_timestamp(50)
            .prepaid_gas(Gas::from_tgas(300))
            .build()
    );
    drop(v.execute_rule_change(queue_id));
}

#[test]
fn the_dao_moves_the_code_source_and_upgrades_fetch_nothing_from_it() {
    let (mut v, _) = fixture(false, false);
    context("owner.testnet", 3);
    let moved = v.queue_rule_change(RuleChange::SetCodeSource {
        account_id: "nomos-v2.testnet".parse().unwrap(),
    });
    execute_as_stranger(&mut v, moved.queue_id);
    assert_eq!(v.code_source().as_str(), "nomos-v2.testnet");
    context("owner.testnet", 4);
    let upgrade = v.queue_rule_change(RuleChange::Upgrade {
        code_hash: [1; 32].into(),
    });
    execute_as_stranger(&mut v, upgrade.queue_id);
    // The code is NEAR's global contract of that hash: no factory is asked for it.
    let receivers = near_sdk::test_utils::get_created_receipts()
        .into_iter()
        .map(|receipt| receipt.receiver_id.to_string())
        .collect::<Vec<_>>();
    assert!(!receivers.contains(&"nomos-v2.testnet".to_string()));
}
#[test]
#[should_panic(expected = "ERR_RULE_DELAY")]
fn the_code_source_moves_only_after_the_rule_delay() {
    let (mut v, _) = fixture(false, false);
    context("owner.testnet", 3);
    let moved = v.queue_rule_change(RuleChange::SetCodeSource {
        account_id: "nomos-v2.testnet".parse().unwrap(),
    });
    context("stranger.testnet", 4);
    drop(v.execute_rule_change(moved.queue_id));
}
#[test]
#[should_panic(expected = "ERR_OWNER_ONLY")]
fn only_the_dao_moves_the_code_source() {
    let (mut v, _) = fixture(false, false);
    context("factory.testnet", 3);
    v.queue_rule_change(RuleChange::SetCodeSource {
        account_id: "evil.testnet".parse().unwrap(),
    });
}
#[test]
#[should_panic(expected = "ERR_CODE_SOURCE_SELF")]
fn the_vault_is_not_its_own_code_source() {
    let (mut v, _) = fixture(false, false);
    context("owner.testnet", 3);
    v.queue_rule_change(RuleChange::SetCodeSource {
        account_id: "vault.testnet".parse().unwrap(),
    });
}

fn revoke_agent(v: &mut Vault) {
    v.apply_rule_change(
        RuleChange::RevokeMembership {
            role: "payments".into(),
            member: "agent.testnet".parse().unwrap(),
        },
        3,
    );
}
fn agent_membership(v: &Vault) -> &Membership {
    v.memberships
        .get(&MembershipKey {
            role: "payments".into(),
            member: "agent.testnet".parse().unwrap(),
        })
        .unwrap()
}

#[test]
fn agent_with_a_signed_operation_in_flight_is_revoked_at_once() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    assert_eq!(agent_membership(&v).reserved_uses, 1);
    revoke_agent(&mut v);
    assert!(!agent_membership(&v).active);
    // The signed transaction still settles and frees its reservation.
    verify(&mut v, id, false, true);
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::Confirmed
    );
    assert_eq!(agent_membership(&v).reserved_uses, 0);
    assert!(!agent_membership(&v).active);
}

#[test]
fn unconfirmed_operation_of_a_revoked_agent_still_times_out() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    revoke_agent(&mut v);
    let after = 2 + v.settlement_config.unconfirmed_after_ns.0;
    context("stranger.testnet", after);
    v.release_unconfirmed(id);
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::Unconfirmed
    );
    assert_eq!(agent_membership(&v).reserved_uses, 0);
}

#[test]
#[should_panic(expected = "ERR_MEMBERSHIP_REVOKED")]
fn prepared_operation_of_a_revoked_agent_is_never_signed() {
    let (mut v, id) = fixture(false, false);
    revoke_agent(&mut v);
    context("agent.testnet", 3);
    let _ = v.authorize(id);
}

#[test]
fn council_cancels_what_a_revoked_agent_left_prepared() {
    let (mut v, id) = fixture(false, false);
    revoke_agent(&mut v);
    context("council.testnet", 3);
    v.cancel_prepared(id);
    assert_eq!(
        v.operations.get(&id).unwrap().state,
        OperationState::Cancelled
    );
    assert_eq!(agent_membership(&v).reserved_uses, 0);
}

#[test]
#[should_panic(expected = "ERR_MEMBERSHIP_IN_USE")]
fn re_granting_waits_for_the_operations_in_flight() {
    let (mut v, id) = fixture(false, false);
    signed(&mut v, id);
    revoke_agent(&mut v);
    v.apply_rule_change(
        RuleChange::GrantMembership {
            role: "payments".into(),
            member: "agent.testnet".parse().unwrap(),
            kind: MembershipKind::Agent,
            starts_at_ns: U64(0),
            ends_at_ns: None,
            max_uses: Some(1),
        },
        3,
    );
}

/// Sponsored execution (EIP-7702): the same role checks, a different thing signed.
mod sponsored_flow {
    use super::*;

    const EXECUTOR: [u8; 20] = [0xee; 20];

    /// The fixture's payment is cancelled, the chain turns sponsored, and the agent pays again.
    fn sponsored() -> (Vault, OperationId) {
        let (mut v, first) = fixture(false, true);
        context("owner.testnet", 2);
        v.cancel_prepared(first);
        v.memberships
            .get_mut(&MembershipKey {
                role: "payments".into(),
                member: "agent.testnet".parse().unwrap(),
            })
            .unwrap()
            .max_uses = None;
        v.apply_rule_change(
            RuleChange::SetEvmExecutor {
                chain_id: 84532,
                executor: Some(EXECUTOR),
            },
            2,
        );
        // A short unconfirmed window, so the executor's deadline is what holds a release back.
        v.settlement_config.unconfirmed_after_ns = U64(10 * 60 * 1_000_000_000);
        // The wallet's authorization is signed: from here on, its calls are sponsored.
        drop(v.delegate_wallet(84532));
        let digest = v.get_wallet_delegation(84532).unwrap().digest;
        v.on_delegation_signature(84532, digest, mpc_signature());
        context("agent.testnet", 3);
        let op = v.prepare("payments".into(), payment_request("invoice-2", true));
        (v, op.op_id)
    }

    fn mpc_signature() -> Result<MpcSignatureResponse, near_sdk::PromiseError> {
        Ok(from_value(json!({"scheme": "Secp256k1", "big_r": {"affine_point": format!("02{}", "11".repeat(32))}, "s": {"scalar": "22".repeat(32)}, "recovery_id": 1})).unwrap())
    }

    #[test]
    fn the_vault_signs_the_wallets_execute_of_the_same_call() {
        let (v, id) = sponsored();
        let op = v.operations.get(&id).unwrap();
        let deadline = v.get_sponsored_operation(id).unwrap().deadline;
        assert_eq!(
            deadline,
            (op.expires_at_ns.0 + v.settlement_config.unconfirmed_after_ns.0 / 2) / 1_000_000_000
        );
        let expected = sponsored::execute_digest(
            84532,
            [3; 20],
            op.request.target,
            0,
            &op.request.calldata,
            &id,
            deadline,
        );
        assert_eq!(op.tx_digest, expected);
        assert_ne!(op.tx_digest, evm::signing_digest(&op.transaction));
    }

    #[test]
    fn signing_does_not_take_the_wallets_nonce_and_yields_the_execute_call() {
        let (mut v, id) = sponsored();
        // The authorization took nonce 0; the call takes none.
        assert_eq!(v.wallets.get(&84532).unwrap().next_nonce, 1);
        let _ = v.authorize(id);
        assert_eq!(v.wallets.get(&84532).unwrap().next_nonce, 1);
        v.on_mpc_signature(id, mpc_signature());
        let op = v.operations.get(&id).unwrap();
        let calldata = op.signed_transaction.clone().unwrap();
        assert_eq!(
            &calldata[..4],
            &env::keccak256_array(
                b"execute(address,uint256,bytes,bytes32,uint256,uint8,bytes32,bytes32)"
            )[..4]
        );
        assert_eq!(&calldata[4 + 3 * 32..4 + 4 * 32], &id[..]);
    }

    #[test]
    fn a_plain_chain_is_untouched() {
        let (v, id) = fixture(false, true);
        let op = v.operations.get(&id).unwrap();
        assert!(v.get_sponsored_operation(id).is_none());
        assert_eq!(op.tx_digest, evm::signing_digest(&op.transaction));
    }

    #[test]
    #[should_panic(expected = "ERR_USE_SETTLE_SPONSORED")]
    fn the_plain_settlement_does_not_apply() {
        let (mut v, id) = sponsored();
        let _ = v.authorize(id);
        v.on_mpc_signature(id, mpc_signature());
        drop(v.settle(id, [1; 32]));
    }

    #[test]
    #[should_panic(expected = "ERR_SPONSORED_NO_CANCEL")]
    fn there_is_no_nonce_to_cancel() {
        let (mut v, id) = sponsored();
        let _ = v.authorize(id);
        context("agent.testnet", 3 + v.settlement_config.cancel_after_ns.0);
        drop(v.cancel_nonce(id));
    }

    fn release_time(v: &Vault, id: OperationId) -> u64 {
        let deadline_ns = v.get_sponsored_operation(id).unwrap().deadline * 1_000_000_000;
        (3 + v.settlement_config.unconfirmed_after_ns.0).max(deadline_ns + 10 * 60 * 1_000_000_000)
    }

    #[test]
    #[should_panic(expected = "ERR_SPONSORED_DEADLINE_OPEN")]
    fn the_budget_does_not_come_back_while_execute_could_still_run() {
        let (mut v, id) = sponsored();
        let _ = v.authorize(id);
        let at = release_time(&v, id) - 1;
        assert!(
            at >= 3 + v.settlement_config.unconfirmed_after_ns.0,
            "the deadline, not the window, is what binds here"
        );
        context("stranger.testnet", at);
        v.release_unconfirmed(id);
    }

    #[test]
    fn the_budget_comes_back_once_execute_refuses_the_call() {
        let (mut v, id) = sponsored();
        let _ = v.authorize(id);
        context("stranger.testnet", release_time(&v, id));
        v.release_unconfirmed(id);
        assert_eq!(
            v.operations.get(&id).unwrap().state,
            OperationState::Unconfirmed
        );
    }

    #[test]
    fn settles_on_the_attested_executed_log_only() {
        let (mut v, id) = sponsored();
        let _ = v.authorize(id);
        v.on_mpc_signature(id, mpc_signature());
        let (tx, block) = ([7; 32], [8; 32]);
        drop(v.settle_sponsored(id, tx, block, U64(100), U64(2), U64(5)));
        let expected = sponsored::log_payload_hash(6, tx, block, 100, 2, 5, [3; 20], &id, 1);
        // A proof of something else does not settle.
        v.on_settle_sponsored_verified(id, expected, Ok(response([9; 32])));
        assert_eq!(
            v.operations.get(&id).unwrap().state,
            OperationState::PossiblySigned
        );
        v.on_settle_sponsored_verified(id, expected, Ok(response(expected)));
        assert_eq!(
            v.operations.get(&id).unwrap().state,
            OperationState::Confirmed
        );
    }

    const ROUTER: [u8; 20] = [9; 20];

    /// The payments role may also call a router and approve it on the token: a swap.
    fn with_swap_permissions(v: &mut Vault, approve: bool) {
        let role = v.roles.get_mut("payments").unwrap();
        role.config.permissions.push(Permission {
            chain_id: 84532,
            target: ROUTER,
            selector: None,
            conditions: vec![],
            allow_value: false,
        });
        if approve {
            role.config.permissions.push(Permission {
                chain_id: 84532,
                target: [1; 20],
                selector: Some([0x09, 0x5e, 0xa7, 0xb3]),
                conditions: vec![],
                allow_value: false,
            });
        }
    }

    fn swap_request(reference: &str) -> OperationRequest {
        from_value(json!({"chain_id":84532,"target":ROUTER.to_vec(),"value":"0","calldata":[4, 0xe4, 0x5a, 0xaf, 7],"allowance_amount":"0","reference":reference,"gas_limit":"300000","max_fee_per_gas":"2","max_priority_fee_per_gas":"1"})).unwrap()
    }

    fn swap_with_approval(approve_permission: bool) -> (Vault, OperationId) {
        let (mut v, id) = sponsored();
        context("owner.testnet", 4);
        v.cancel_prepared(id);
        with_swap_permissions(&mut v, approve_permission);
        context("agent.testnet", 5);
        let op = v.prepare_with_approval(
            "payments".into(),
            swap_request("swap-1"),
            sponsored::SponsoredApproval {
                token: [1; 20],
                amount: U128(4_000_000),
            },
        );
        (v, op.op_id)
    }

    #[test]
    fn a_swap_is_signed_as_approve_swap_revoke() {
        let (v, id) = swap_with_approval(true);
        let op = v.operations.get(&id).unwrap();
        let sp = v.get_sponsored_operation(id).unwrap();
        let calls = sponsored::batch_calls(&op.request, sp.approval.as_ref().unwrap());
        // The spender is the swap's own target; the last call takes the approval back.
        assert_eq!(calls[0].2, sponsored::approve_calldata(&ROUTER, 4_000_000));
        assert_eq!(calls[1].0, ROUTER);
        assert_eq!(calls[2].2, sponsored::approve_calldata(&ROUTER, 0));
        assert_eq!(
            op.tx_digest,
            sponsored::batch_digest(84532, [3; 20], &calls, &id, sp.deadline)
        );
    }

    #[test]
    fn the_relayer_gets_execute_batch() {
        let (mut v, id) = swap_with_approval(true);
        let _ = v.authorize(id);
        v.on_mpc_signature(id, mpc_signature());
        let calldata = v
            .operations
            .get(&id)
            .unwrap()
            .signed_transaction
            .clone()
            .unwrap();
        assert_eq!(
            &calldata[..4],
            &env::keccak256_array(
                b"executeBatch((address,uint256,bytes)[],bytes32,uint256,uint8,bytes32,bytes32)"
            )[..4]
        );
        assert_eq!(&calldata[4 + 32..4 + 64], &id[..]);
    }

    #[test]
    #[should_panic(expected = "ERR_APPROVAL_DENIED")]
    fn the_role_must_allow_the_approve() {
        swap_with_approval(false);
    }

    #[test]
    #[should_panic(expected = "ERR_APPROVAL_NEEDS_SPONSORED")]
    fn a_plain_chain_has_no_bundled_approval() {
        let (mut v, id) = fixture(false, true);
        context("owner.testnet", 2);
        v.cancel_prepared(id);
        with_swap_permissions(&mut v, true);
        context("agent.testnet", 3);
        v.prepare_with_approval(
            "payments".into(),
            swap_request("swap-1"),
            sponsored::SponsoredApproval {
                token: [1; 20],
                amount: U128(1),
            },
        );
    }

    #[test]
    fn calls_stay_plain_until_the_wallets_authorization_is_signed() {
        let (mut v, first) = fixture(false, true);
        context("owner.testnet", 2);
        v.cancel_prepared(first);
        v.apply_rule_change(
            RuleChange::SetEvmExecutor {
                chain_id: 84532,
                executor: Some(EXECUTOR),
            },
            2,
        );
        context("agent.testnet", 3);
        let op = v.prepare("payments".into(), payment_request("invoice-early", true));
        // No code at the wallet yet: a sponsored call would run nothing. It is a plain transaction.
        assert!(v.get_sponsored_operation(op.op_id).is_none());
        assert_eq!(op.tx_digest, evm::signing_digest(&op.transaction));
    }

    #[test]
    fn a_sponsored_call_in_flight_does_not_block_a_new_authorization() {
        let (mut v, id) = sponsored();
        let _ = v.authorize(id);
        v.on_mpc_signature(id, mpc_signature());
        assert!(!v.wallets.get(&84532).unwrap().in_flight.is_empty());
        // The members move to another executor: the wallet signs a new authorization at once.
        context("owner.testnet", 4);
        v.apply_rule_change(
            RuleChange::SetEvmExecutor {
                chain_id: 84532,
                executor: Some([0xdd; 20]),
            },
            4,
        );
        drop(v.delegate_wallet(84532));
        assert_eq!(v.get_wallet_delegation(84532).unwrap().executor, [0xdd; 20]);
    }

    #[test]
    fn a_vote_shortens_the_veto_window_to_one_minute_on_testnet() {
        let (mut v, _) = fixture(false, true);
        v.rule_expiration_ns = 86_400_000_000_000;
        context("owner.testnet", 2);
        v.apply_rule_change(RuleChange::SetRuleDelay { seconds: U64(60) }, 2);
        assert_eq!(v.get_rule_delay(), U64(60));
    }

    #[test]
    #[should_panic(expected = "ERR_RULE_DELAY_TOO_SHORT")]
    fn the_rule_delay_is_the_owners_choice_a_minute_at_least() {
        let (mut v, _) = fixture(false, true);
        v.settlement_config.mainnet = true;
        context("owner.testnet", 2);
        v.apply_rule_change(RuleChange::SetRuleDelay { seconds: U64(59) }, 2);
    }

    #[test]
    fn turning_sponsored_execution_off_clears_the_wallet_s_code() {
        let (mut v, _) = fixture(false, true);
        context("owner.testnet", 2);
        let first = *v
            .wallets
            .get(&84532)
            .unwrap()
            .active_operation
            .as_ref()
            .unwrap();
        v.cancel_prepared(first);
        let set = |v: &mut Vault, executor| {
            v.apply_rule_change(
                RuleChange::SetEvmExecutor {
                    chain_id: 84532,
                    executor,
                },
                2,
            )
        };
        set(&mut v, Some(EXECUTOR));
        drop(v.delegate_wallet(84532));
        // Never signed: nothing to clear.
        set(&mut v, None);
        assert!(!v.is_clearing_delegation(84532));
        set(&mut v, Some(EXECUTOR));
        drop(v.delegate_wallet(84532));
        let mut delegation = v.get_wallet_delegation(84532).unwrap();
        delegation.signature = Some(MpcSignature {
            big_r: vec![2; 33],
            s: [1; 32],
            recovery_id: 0,
        });
        crate::sponsored::store_delegation_for_tests(&delegation);
        set(&mut v, None);
        assert!(v.is_clearing_delegation(84532));
        drop(v.delegate_wallet(84532));
        let clearing = v.get_wallet_delegation(84532).unwrap();
        assert_eq!(clearing.executor, [0; 20]);
        assert_eq!(clearing.nonce, delegation.nonce + 1);
        assert_eq!(
            clearing.digest,
            crate::sponsored::authorization_digest(84532, [0; 20], clearing.nonce)
        );
        // Turned on again: no more clearing.
        set(&mut v, Some(EXECUTOR));
        assert!(!v.is_clearing_delegation(84532));
    }

    #[test]
    fn the_wallet_delegates_once_to_the_voted_executor() {
        let (mut v, _) = fixture(false, true);
        context("owner.testnet", 2);
        let first = *v
            .wallets
            .get(&84532)
            .unwrap()
            .active_operation
            .as_ref()
            .unwrap();
        v.cancel_prepared(first);
        v.apply_rule_change(
            RuleChange::SetEvmExecutor {
                chain_id: 84532,
                executor: Some(EXECUTOR),
            },
            2,
        );
        drop(v.delegate_wallet(84532));
        let delegation = v.get_wallet_delegation(84532).unwrap();
        assert_eq!(delegation.nonce, 0);
        assert_eq!(
            delegation.digest,
            sponsored::authorization_digest(84532, EXECUTOR, 0)
        );
        assert_eq!(v.wallets.get(&84532).unwrap().next_nonce, 1);
        // A retry before MPC answered keeps the same nonce.
        drop(v.delegate_wallet(84532));
        assert_eq!(v.wallets.get(&84532).unwrap().next_nonce, 1);
        v.on_delegation_signature(84532, delegation.digest, mpc_signature());
        assert!(v.get_wallet_delegation(84532).unwrap().signature.is_some());
        // Back to plain transactions: the delegation is no longer the one to submit.
        v.apply_rule_change(
            RuleChange::SetEvmExecutor {
                chain_id: 84532,
                executor: None,
            },
            3,
        );
        assert!(v.get_wallet_delegation(84532).is_none());
        assert!(v.get_evm_executor(84532).is_none());
    }

    #[test]
    #[should_panic(expected = "ERR_FOREIGN_CHAIN_UNAVAILABLE")]
    fn only_a_chain_mpc_can_attest() {
        Vault::validate_rule_change(&RuleChange::SetEvmExecutor {
            chain_id: 1,
            executor: Some(EXECUTOR),
        });
    }
}

#[cfg(test)]
mod suspension_tests {
    use super::*;

    #[test]
    fn council_suspends_a_member_at_once_and_its_prepared_operation_stops() {
        let (mut v, id) = fixture(false, true);
        context("council.testnet", 3);
        v.suspend_member("payments".into(), "agent.testnet".parse().unwrap());
        context("agent.testnet", 4);
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = v.authorize(id);
        }));
        assert!(refused.is_err());
        assert_eq!(
            v.operations.get(&id).unwrap().state,
            OperationState::Prepared
        );
    }

    #[test]
    fn a_member_cannot_suspend_another() {
        let (mut v, _) = fixture(false, true);
        context("agent.testnet", 3);
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            v.suspend_member("payments".into(), "agent.testnet".parse().unwrap());
        }));
        assert!(refused.is_err());
        let key = MembershipKey {
            role: "payments".into(),
            member: "agent.testnet".parse().unwrap(),
        };
        assert!(v.memberships.get(&key).unwrap().active);
    }
}

#[cfg(test)]
mod request_size_tests {
    use super::*;

    #[test]
    fn a_reference_or_calldata_past_its_bound_is_refused_before_anything_is_stored() {
        let (mut v, _) = fixture(false, true);
        context("agent.testnet", 5);
        let long = "r".repeat(crate::types::MAX_REFERENCE_CHARS + 1);
        let check = v.check_operation(
            "payments".into(),
            "agent.testnet".parse().unwrap(),
            payment_request(&long, true),
        );
        assert!(!check.allowed);
        assert_eq!(check.reason.as_deref(), Some("ERR_REFERENCE_TOO_LONG"));
        let mut big = payment_request("ok-ref", true);
        big.calldata = vec![0; crate::types::MAX_CALLDATA_BYTES + 1];
        let check = v.check_operation(
            "payments".into(),
            "agent.testnet".parse().unwrap(),
            big.clone(),
        );
        assert_eq!(check.reason.as_deref(), Some("ERR_CALLDATA_TOO_LONG"));
        let mut big = payment_request("ok-ref", true);
        big.calldata = vec![0; crate::types::MAX_CALLDATA_BYTES + 1];
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = v.prepare("payments".into(), big.clone());
        }));
        assert!(refused.is_err());
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = v.prepare("payments".into(), payment_request(&long, true));
        }));
        assert!(refused.is_err());
    }
}

#[cfg(test)]
mod retired_guard_tests {
    use super::*;

    #[test]
    #[should_panic(expected = "ERR_GUARD_RETIRED")]
    fn a_role_cannot_be_voted_with_a_guard() {
        let (v, _) = fixture(false, true);
        let mut config = v.roles.get("payments").unwrap().config.clone();
        config.guard_required = true;
        Vault::validate_rule_change(&RuleChange::SetRole {
            role: "payments".into(),
            config,
        });
    }

    #[test]
    #[should_panic(expected = "ERR_RETIRED_RULE")]
    fn the_visa_key_cannot_be_set_any_more() {
        Vault::validate_rule_change(&RuleChange::SetVisaPublicKey {
            visa_public_key: vec![7; 32],
        });
    }
}

#[cfg(test)]
mod rule_bound_tests {
    use super::*;

    fn refused(change: RuleChange) -> String {
        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            Vault::validate_rule_change(&change)
        }))
        .expect_err("accepted");
        panic
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| panic.downcast_ref::<&str>().map(|s| s.to_string()))
            .unwrap_or_default()
    }

    #[test]
    fn a_rule_stores_nothing_past_its_bounds() {
        let (v, _) = fixture(false, true);
        let config = v.roles.get("payments").unwrap().config.clone();
        let long = "r".repeat(MAX_ROLE_CHARS + 1);
        assert!(
            refused(RuleChange::SetRole {
                role: long.clone(),
                config: config.clone()
            })
            .contains("ERR_ROLE_NAME_LENGTH")
        );
        assert!(
            refused(RuleChange::RevokeMembership {
                role: long.clone(),
                member: "a.testnet".parse().unwrap()
            })
            .contains("ERR_ROLE_NAME_LENGTH")
        );
        assert!(
            refused(RuleChange::RemoveRole {
                role: String::new()
            })
            .contains("ERR_EMPTY_ROLE")
        );
        let mut many = config.clone();
        many.permissions = vec![config.permissions[0].clone(); MAX_ROLE_PERMISSIONS + 1];
        assert!(
            refused(RuleChange::SetRole {
                role: "payments".into(),
                config: many
            })
            .contains("ERR_TOO_MANY_PERMISSIONS")
        );
        let condition: omniroles_conditions::ConditionFlat = from_value(json!({"parent": 0, "paramType": 1, "operator": 16, "compValue": format!("0x{}", "00".repeat(32))})).unwrap();
        let mut deep = config.clone();
        deep.permissions[0].conditions = vec![condition.clone(); MAX_CONDITIONS + 1];
        assert!(
            refused(RuleChange::SetRole {
                role: "payments".into(),
                config: deep
            })
            .contains("ERR_TOO_MANY_CONDITIONS")
        );
        let mut wide = config.clone();
        let mut big = condition.clone();
        big.comp_value = vec![0; MAX_COMP_VALUE_BYTES + 1];
        wide.permissions[0].conditions = vec![big];
        assert!(
            refused(RuleChange::SetRole {
                role: "payments".into(),
                config: wide
            })
            .contains("ERR_COMP_VALUE_LENGTH")
        );
        let council: Vec<AccountId> = (0..=MAX_COUNCIL)
            .map(|i| format!("c{i}.testnet").parse().unwrap())
            .collect();
        assert!(refused(RuleChange::SetCouncil { members: council }).contains("ERR_COUNCIL_SIZE"));
        // Within the bounds, the same role is accepted.
        Vault::validate_rule_change(&RuleChange::SetRole {
            role: "r".repeat(MAX_ROLE_CHARS),
            config,
        });
    }
}
