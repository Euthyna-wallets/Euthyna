use super::*;
use near_sdk::test_utils::VMContextBuilder;
use near_sdk::testing_env;
use p256::ecdsa::{Signature, SigningKey, signature::Signer};

const RP: &str = "nia.example";
const ORIGIN: &str = "https://nia.example";

fn context(caller: &str) {
    testing_env!(
        VMContextBuilder::new()
            .current_account_id("owner.testnet".parse().unwrap())
            .predecessor_account_id(caller.parse().unwrap())
            .build()
    );
}

fn passkey(seed: u8) -> (SigningKey, Base64VecU8) {
    let key = SigningKey::from_slice(&[seed; 32]).unwrap();
    let public = key
        .verifying_key()
        .to_encoded_point(true)
        .as_bytes()
        .to_vec();
    (key, Base64VecU8(public))
}

fn assert_with(
    key: &SigningKey,
    public: &Base64VecU8,
    challenge: &str,
    origin: &str,
    flags: u8,
) -> Assertion {
    let mut data = env::sha256_array(RP.as_bytes()).to_vec();
    data.push(flags);
    data.extend_from_slice(&[0, 0, 0, 1]);
    let client = format!(r#"{{"type":"webauthn.get","challenge":"{challenge}","origin":"{origin}","crossOrigin":false}}"#).into_bytes();
    let mut signed = data.clone();
    signed.extend_from_slice(&env::sha256_array(&client));
    let signature: Signature = key.sign(&signed);
    let signature = signature.normalize_s().unwrap_or(signature);
    Assertion {
        public_key: public.clone(),
        authenticator_data: Base64VecU8(data),
        client_data_json: Base64VecU8(client),
        signature: Base64VecU8(signature.to_bytes().to_vec()),
    }
}

fn owner(threshold: u32) -> (Owner, Vec<(SigningKey, Base64VecU8)>) {
    // A fresh chain: no storage left from another owner.
    near_sdk::env::set_blockchain_interface(near_sdk::MockedBlockchain::new(
        VMContextBuilder::new()
            .current_account_id("owner.testnet".parse().unwrap())
            .predecessor_account_id("relayer.testnet".parse().unwrap())
            .build(),
        near_sdk::test_vm_config(),
        near_sdk::RuntimeFeesConfig::test(),
        Default::default(),
        Default::default(),
        Default::default(),
        None,
    ));
    let keys = vec![passkey(1), passkey(2)];
    let owner = Owner::new(
        "vault.testnet".parse().unwrap(),
        keys.iter().map(|(_, public)| public.clone()).collect(),
        threshold,
        RP.into(),
        ORIGIN.into(),
    );
    (owner, keys)
}

fn wallet() -> Action {
    Action::Vault {
        calls: vec![Call {
            method: "request_wallet".into(),
            args: Base64VecU8(br#"{"chain_id":84532}"#.to_vec()),
            gas_tgas: 100,
        }],
    }
}

#[test]
fn a_passkey_approves_through_any_relayer_once() {
    let (mut owner, keys) = owner(1);
    let challenge = owner.challenge(0, wallet());
    let assertion = assert_with(
        &keys[0].0,
        &keys[0].1,
        &challenge,
        ORIGIN,
        FLAG_UP | FLAG_UV,
    );
    assert!(owner.act(0, wallet(), vec![assertion.clone()]).is_some());
    assert_eq!(owner.get_owner().nonce, 1);
    // The same assertion is for nonce 0: it never runs again.
    let replay = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        owner.act(1, wallet(), vec![assertion.clone()])
    }));
    assert!(replay.is_err());
}

#[test]
fn the_caller_approves_nothing() {
    let (mut owner, _) = owner(1);
    context("owner.testnet");
    assert!(
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| owner.act(
            0,
            wallet(),
            vec![]
        )))
        .is_err()
    );
}

#[test]
fn two_of_three_needs_two_distinct_members() {
    let (mut owner, keys) = owner(2);
    let challenge = owner.challenge(0, wallet());
    let one = assert_with(
        &keys[0].0,
        &keys[0].1,
        &challenge,
        ORIGIN,
        FLAG_UP | FLAG_UV,
    );
    let mut o = || owner.act(0, wallet(), vec![one.clone(), one.clone()]);
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(&mut o)).is_err());
    let (mut owner, keys) = self::owner(2);
    let challenge = owner.challenge(0, wallet());
    let one = assert_with(
        &keys[0].0,
        &keys[0].1,
        &challenge,
        ORIGIN,
        FLAG_UP | FLAG_UV,
    );
    let two = assert_with(
        &keys[1].0,
        &keys[1].1,
        &challenge,
        ORIGIN,
        FLAG_UP | FLAG_UV,
    );
    assert!(owner.act(0, wallet(), vec![one, two]).is_some());
}

/// One way to tamper with an approval, given the owner and its keys.
type Case<'a> = dyn Fn(&Owner, &[(SigningKey, Base64VecU8)]) -> (Action, Assertion) + 'a;

#[test]
fn refuses_what_the_passkey_did_not_approve() {
    let other = Action::Vault {
        calls: vec![Call {
            method: "unpause".into(),
            args: Base64VecU8(b"{}".to_vec()),
            gas_tgas: 10,
        }],
    };
    let cases: Vec<Box<Case<'_>>> = vec![
        // Another action than the one signed.
        Box::new(|o, k| {
            (
                other.clone(),
                assert_with(
                    &k[0].0,
                    &k[0].1,
                    &o.challenge(0, wallet()),
                    ORIGIN,
                    FLAG_UP | FLAG_UV,
                ),
            )
        }),
        // Another site.
        Box::new(|o, k| {
            (
                wallet(),
                assert_with(
                    &k[0].0,
                    &k[0].1,
                    &o.challenge(0, wallet()),
                    "https://evil.example",
                    FLAG_UP | FLAG_UV,
                ),
            )
        }),
        // No user verification.
        Box::new(|o, k| {
            (
                wallet(),
                assert_with(&k[0].0, &k[0].1, &o.challenge(0, wallet()), ORIGIN, FLAG_UP),
            )
        }),
        // A key that is not a member.
        Box::new(|o, _| {
            let (key, public) = passkey(9);
            (
                wallet(),
                assert_with(
                    &key,
                    &public,
                    &o.challenge(0, wallet()),
                    ORIGIN,
                    FLAG_UP | FLAG_UV,
                ),
            )
        }),
        // Signed by another member's key under this one's name.
        Box::new(|o, k| {
            (
                wallet(),
                assert_with(
                    &k[1].0,
                    &k[0].1,
                    &o.challenge(0, wallet()),
                    ORIGIN,
                    FLAG_UP | FLAG_UV,
                ),
            )
        }),
    ];
    for (index, case) in cases.into_iter().enumerate() {
        let (mut owner, keys) = owner(1);
        let (action, assertion) = case(&owner, &keys);
        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            owner.act(0, action.clone(), vec![assertion.clone()])
        }));
        assert!(ran.is_err(), "case {index} ran");
    }
}

#[test]
fn members_never_fall_below_the_threshold() {
    let (mut owner, keys) = owner(2);
    let remove = Action::RemovePasskey {
        public_key: keys[0].1.clone(),
    };
    let challenge = owner.challenge(0, remove.clone());
    let a = assert_with(
        &keys[0].0,
        &keys[0].1,
        &challenge,
        ORIGIN,
        FLAG_UP | FLAG_UV,
    );
    let b = assert_with(
        &keys[1].0,
        &keys[1].1,
        &challenge,
        ORIGIN,
        FLAG_UP | FLAG_UV,
    );
    assert!(
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| owner.act(
            0,
            remove.clone(),
            vec![a.clone(), b.clone()]
        )))
        .is_err()
    );
}

#[test]
#[should_panic(expected = "ERR_TOO_MANY_APPROVALS")]
fn more_assertions_than_members_are_refused_before_any_check() {
    let (mut owner, keys) = owner(1);
    let challenge = owner.challenge(0, wallet());
    let one = assert_with(&keys[0].0, &keys[0].1, &challenge, ORIGIN, 0x05);
    owner.act(0, wallet(), vec![one; MAX_MEMBERS as usize + 1]);
}

#[test]
#[should_panic(expected = "ERR_RELYING_PARTY")]
fn a_relying_party_has_a_bounded_name() {
    let (_, keys) = owner(1);
    let origin = format!("https://{}", "a".repeat(MAX_NAME_BYTES));
    Owner::new(
        "vault.testnet".parse().unwrap(),
        vec![keys[0].1.clone()],
        1,
        RP.into(),
        origin,
    );
}
