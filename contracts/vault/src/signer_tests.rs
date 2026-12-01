//! Owners and guardians of every kind: NEAR keys, EVM and Solana wallets, passkeys.
use crate::owners::{OwnerAction, OwnerApproval, OwnerCall, Owners};
use crate::recovery::{Guardian, RecoverySettings};
use crate::signers::{Signer, nep413_hash, solana_message};
use crate::*;
use near_sdk::base64::Engine;
use near_sdk::base64::engine::general_purpose::URL_SAFE_NO_PAD;
use near_sdk::{test_utils::VMContextBuilder, testing_env};

const VAULT: &str = "acme.euthyna-accounts.testnet";
const RP: &str = "euthyna.xyz";
const ORIGIN: &str = "https://console.euthyna.xyz";
const HOUR: u64 = 3_600 * 1_000_000_000;

fn context(caller: &str, now: u64) {
    testing_env!(
        VMContextBuilder::new()
            .current_account_id(VAULT.parse().unwrap())
            .predecessor_account_id(caller.parse().unwrap())
            .block_timestamp(now)
            .prepaid_gas(Gas::from_tgas(300))
            .build()
    );
}

/// What an owner holds, and what its wallet does with a challenge.
enum Wallet {
    Near(ed25519_dalek::SigningKey),
    Phantom(ed25519_dalek::SigningKey),
    MetaMask(k256::ecdsa::SigningKey),
    Passkey(p256::ecdsa::SigningKey),
}

/// How a test spoils an approval.
#[derive(Clone, Copy, PartialEq)]
enum Spoil {
    None,
    /// Signed for another vault.
    OtherVault,
    /// The signature's last byte (or its length) is wrong.
    Malformed,
}

impl Wallet {
    fn near(seed: u8) -> Self {
        Wallet::Near(ed25519_dalek::SigningKey::from_bytes(&[seed; 32]))
    }
    fn phantom(seed: u8) -> Self {
        Wallet::Phantom(ed25519_dalek::SigningKey::from_bytes(&[seed; 32]))
    }
    fn metamask(seed: u8) -> Self {
        Wallet::MetaMask(k256::ecdsa::SigningKey::from_slice(&[seed; 32]).unwrap())
    }
    fn passkey(seed: u8) -> Self {
        Wallet::Passkey(p256::ecdsa::SigningKey::from_slice(&[seed; 32]).unwrap())
    }

    fn signer(&self) -> Signer {
        match self {
            Wallet::Near(key) => Signer::Near(key.verifying_key().to_bytes()),
            Wallet::Phantom(key) => Signer::Solana(key.verifying_key().to_bytes()),
            Wallet::MetaMask(key) => {
                let point = key.verifying_key().to_encoded_point(false);
                let hash = env::keccak256_array(&point.as_bytes()[1..]);
                Signer::Evm(hash[12..].try_into().unwrap())
            }
            Wallet::Passkey(key) => Signer::Passkey {
                key: key
                    .verifying_key()
                    .to_encoded_point(true)
                    .as_bytes()
                    .try_into()
                    .unwrap(),
                rp_id: RP.into(),
            },
        }
    }

    fn approve(&self, challenge: [u8; 32], spoil: Spoil) -> OwnerApproval {
        use ed25519_dalek::Signer as _;
        let vault = if spoil == Spoil::OtherVault {
            "other.euthyna-accounts.testnet"
        } else {
            VAULT
        };
        let message = "Approve: change acme's owners".to_string();
        let mut approval = OwnerApproval {
            public_key: self.signer(),
            message: message.clone(),
            signature: Base64VecU8(vec![]),
            authenticator_data: None,
            client_data_json: None,
        };
        approval.signature.0 = match self {
            Wallet::Near(key) => key
                .sign(&nep413_hash(&message, challenge, vault))
                .to_bytes()
                .to_vec(),
            Wallet::Phantom(key) => key
                .sign(solana_message(vault, &challenge, &message).as_bytes())
                .to_bytes()
                .to_vec(),
            Wallet::MetaMask(key) => {
                let digest = crate::signers::eip712_digest(vault, &message, &challenge);
                let (signature, recovery) = key.sign_prehash_recoverable(&digest).unwrap();
                let mut bytes = signature.to_bytes().to_vec();
                bytes.push(27 + recovery.to_byte());
                bytes
            }
            Wallet::Passkey(key) => {
                approval.message = String::new();
                let (data, client) = assertion(challenge, ORIGIN, 0x05);
                let (data, client) = if spoil == Spoil::OtherVault {
                    // Another vault's challenge.
                    assertion([9; 32], ORIGIN, 0x05)
                } else {
                    (data, client)
                };
                let signature = passkey_sign(key, &data, &client);
                approval.authenticator_data = Some(Base64VecU8(data));
                approval.client_data_json = Some(Base64VecU8(client));
                signature
            }
        };
        if spoil == Spoil::Malformed {
            approval.signature.0.pop();
        }
        approval
    }
}

fn assertion(challenge: [u8; 32], origin: &str, flags: u8) -> (Vec<u8>, Vec<u8>) {
    let mut data = env::sha256_array(RP.as_bytes()).to_vec();
    data.push(flags);
    data.extend_from_slice(&[0, 0, 0, 7]);
    let client = format!(
        r#"{{"type":"webauthn.get","challenge":"{}","origin":"{origin}","crossOrigin":false}}"#,
        URL_SAFE_NO_PAD.encode(challenge)
    )
    .into_bytes();
    (data, client)
}

fn passkey_sign(key: &p256::ecdsa::SigningKey, data: &[u8], client: &[u8]) -> Vec<u8> {
    use p256::ecdsa::{Signature, signature::Signer as _};
    let mut signed = data.to_vec();
    signed.extend_from_slice(&env::sha256_array(client));
    let signature: Signature = key.sign(&signed);
    signature
        .normalize_s()
        .unwrap_or(signature)
        .to_bytes()
        .to_vec()
}

fn vault(owners: &[&Wallet], threshold: u32) -> Vault {
    near_sdk::mock::with_mocked_blockchain(|b| {
        b.take_storage();
    });
    context("euthyna-accounts.testnet", 1);
    Vault::new(
        "acme".into(),
        VAULT.parse().unwrap(),
        "mpc.testnet".parse().unwrap(),
        1,
        1,
        1_000_000_000,
        10,
        100,
        vec!["council.testnet".parse().unwrap()],
        None,
        Some(Owners {
            owners: owners.iter().map(|w| w.signer()).collect(),
            threshold,
        }),
    )
}

fn unpause() -> OwnerAction {
    OwnerAction::Calls {
        calls: vec![OwnerCall {
            method: "unpause".into(),
            args: Base64VecU8(b"{}".to_vec()),
            gas_tgas: 10,
        }],
    }
}

fn challenge(v: &Vault, id: &str, expires: u64, action: &OwnerAction) -> [u8; 32] {
    hex::decode(v.owner_challenge(id.into(), U64(expires), action.clone()))
        .unwrap()
        .try_into()
        .unwrap()
}

fn panics(work: impl FnOnce() + std::panic::UnwindSafe, error: &str) {
    let message = std::panic::catch_unwind(work).expect_err("did not panic");
    let text = message
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| message.downcast_ref::<&str>().map(|s| s.to_string()))
        .unwrap_or_default();
    assert!(text.contains(error), "{text} does not say {error}");
}

const ID: &str = "0101010101010101010101010101010101010101010101010101010101010101";

#[test]
fn each_kind_approves_once_for_this_vault_before_expiry() {
    for wallet in [
        Wallet::near(1),
        Wallet::phantom(2),
        Wallet::metamask(3),
        Wallet::passkey(4),
    ] {
        let kind = wallet.signer().kind();
        let action = unpause();
        let run = |spoil: Spoil, now: u64, error: &str| {
            let mut v = vault(&[&wallet], 1);
            let approval = wallet.approve(challenge(&v, ID, 50, &action), spoil);
            context("relayer.testnet", now);
            let action = action.clone();
            panics(
                std::panic::AssertUnwindSafe(move || {
                    v.owner_act(ID.into(), U64(50), action, vec![approval]);
                }),
                error,
            );
        };
        run(Spoil::OtherVault, 10, "ERR_");
        run(Spoil::Malformed, 10, "ERR_SIGNATURE");
        run(Spoil::None, 50, "ERR_ACTION_EXPIRED");
        // Valid: runs once, then is a replay.
        let mut v = vault(&[&wallet], 1);
        let approval = wallet.approve(challenge(&v, ID, 50, &action), Spoil::None);
        context("relayer.testnet", 10);
        assert!(
            v.owner_act(ID.into(), U64(50), action.clone(), vec![approval.clone()])
                .is_some(),
            "{kind}"
        );
        panics(
            std::panic::AssertUnwindSafe(move || {
                v.owner_act(ID.into(), U64(50), unpause(), vec![approval]);
            }),
            "ERR_ACTION_USED",
        );
    }
}

#[test]
fn a_signature_in_another_kind_s_form_does_not_pass() {
    // A Phantom key that signs a NEP-413 message, or a NEAR key that signs the Solana text.
    use ed25519_dalek::Signer as _;
    let key = ed25519_dalek::SigningKey::from_bytes(&[2; 32]);
    let phantom = Wallet::Phantom(key.clone());
    let v = vault(&[&phantom], 1);
    let c = challenge(&v, ID, 50, &unpause());
    let message = "Approve".to_string();
    let approval = OwnerApproval {
        public_key: phantom.signer(),
        message: message.clone(),
        signature: Base64VecU8(
            key.sign(&nep413_hash(&message, c, VAULT))
                .to_bytes()
                .to_vec(),
        ),
        authenticator_data: None,
        client_data_json: None,
    };
    let mut v = v;
    context("relayer.testnet", 10);
    panics(
        std::panic::AssertUnwindSafe(move || {
            v.owner_act(ID.into(), U64(50), unpause(), vec![approval]);
        }),
        "ERR_SIGNATURE",
    );
}

#[test]
fn evm_refuses_v_other_than_27_or_28_and_a_high_s() {
    let wallet = Wallet::metamask(3);
    let v = vault(&[&wallet], 1);
    let good = wallet.approve(challenge(&v, ID, 50, &unpause()), Spoil::None);
    let mut zero = good.clone();
    zero.signature.0[64] -= 27;
    // The other `s` of the same signature: (r, n - s, v flipped) recovers the same key.
    let mut high = good.clone();
    let s = <k256::Scalar as k256::elliptic_curve::PrimeField>::from_repr(
        <[u8; 32]>::try_from(&good.signature.0[32..64])
            .unwrap()
            .into(),
    )
    .unwrap();
    high.signature.0[32..64].copy_from_slice(&(-s).to_bytes());
    high.signature.0[64] = if good.signature.0[64] == 27 { 28 } else { 27 };
    for approval in [zero, high] {
        let mut v = vault(&[&wallet], 1);
        context("relayer.testnet", 10);
        panics(
            std::panic::AssertUnwindSafe(move || {
                v.owner_act(ID.into(), U64(50), unpause(), vec![approval]);
            }),
            "ERR_SIGNATURE",
        );
    }
}

#[test]
fn a_passkey_needs_its_assertion_its_origin_a_verified_user_and_a_low_s() {
    let wallet = Wallet::passkey(4);
    let Wallet::Passkey(key) = &wallet else {
        unreachable!()
    };
    let v = vault(&[&wallet], 1);
    let c = challenge(&v, ID, 50, &unpause());
    let good = wallet.approve(c, Spoil::None);
    let with = |origin: &str, flags: u8| {
        let (data, client) = assertion(c, origin, flags);
        let mut approval = good.clone();
        approval.signature.0 = passkey_sign(key, &data, &client);
        approval.authenticator_data = Some(Base64VecU8(data));
        approval.client_data_json = Some(Base64VecU8(client));
        approval
    };
    let mut none = good.clone();
    none.authenticator_data = None;
    let mut high = good.clone();
    let s = <p256::Scalar as p256::elliptic_curve::PrimeField>::from_repr(
        <[u8; 32]>::try_from(&good.signature.0[32..])
            .unwrap()
            .into(),
    )
    .unwrap();
    high.signature.0[32..].copy_from_slice(&(-s).to_bytes());
    for (approval, error) in [
        (none, "ERR_ASSERTION"),
        (with("https://evil.example", 0x05), "ERR_ORIGIN"),
        (with("https://euthyna.xyz.evil.example", 0x05), "ERR_ORIGIN"),
        (with(ORIGIN, 0x01), "ERR_USER_NOT_VERIFIED"),
        (high, "ERR_SIGNATURE"),
    ] {
        let mut v = vault(&[&wallet], 1);
        context("relayer.testnet", 10);
        panics(
            std::panic::AssertUnwindSafe(move || {
                v.owner_act(ID.into(), U64(50), unpause(), vec![approval]);
            }),
            error,
        );
    }
    // The relying party itself is an origin too.
    let mut v = vault(&[&wallet], 1);
    let approval = with("https://euthyna.xyz", 0x05);
    context("relayer.testnet", 10);
    assert!(
        v.owner_act(ID.into(), U64(50), unpause(), vec![approval])
            .is_some()
    );
}

#[test]
fn two_of_three_mixed_kinds_passkey_and_phantom() {
    let (passkey, phantom, metamask) =
        (Wallet::passkey(4), Wallet::phantom(2), Wallet::metamask(3));
    let action = OwnerAction::SetOwners {
        owners: Owners {
            owners: vec![passkey.signer(), metamask.signer()],
            threshold: 1,
        },
    };
    let mut v = vault(&[&passkey, &phantom, &metamask], 2);
    let c = challenge(&v, ID, 50, &action);
    let (a, b) = (
        passkey.approve(c, Spoil::None),
        phantom.approve(c, Spoil::None),
    );
    context("relayer.testnet", 10);
    let mut alone = vault(&[&passkey, &phantom, &metamask], 2);
    let only = vec![a.clone()];
    let one = action.clone();
    context("relayer.testnet", 10);
    panics(
        std::panic::AssertUnwindSafe(move || {
            alone.owner_act(ID.into(), U64(50), one, only);
        }),
        "ERR_NOT_ENOUGH_APPROVALS",
    );
    context("relayer.testnet", 10);
    assert!(
        v.owner_act(ID.into(), U64(50), action, vec![a, b])
            .is_none()
    );
    assert_eq!(
        v.get_owners().unwrap().owners,
        vec![passkey.signer(), metamask.signer()]
    );
    // In JSON, each owner is its string.
    let json = near_sdk::serde_json::to_value(v.get_owners().unwrap()).unwrap();
    assert!(
        json["owners"][0]
            .as_str()
            .unwrap()
            .starts_with("passkey:euthyna.xyz:")
    );
    assert!(json["owners"][1].as_str().unwrap().starts_with("evm:0x"));
}

#[test]
fn wallet_guardians_recover_and_the_owners_veto_it() {
    let owner = Wallet::near(1);
    let (evm, passkey, phantom) = (Wallet::metamask(7), Wallet::passkey(8), Wallet::phantom(9));
    let mut v = vault(&[&owner], 1);
    let settings = OwnerAction::SetRecovery {
        recovery: Some(RecoverySettings {
            guardians: vec![
                Guardian::Key {
                    public_key: evm.signer(),
                },
                Guardian::Key {
                    public_key: passkey.signer(),
                },
                Guardian::Key {
                    public_key: phantom.signer(),
                },
            ],
            threshold: 2,
            delay_seconds: U64(3_600),
        }),
    };
    let act = |v: &mut Vault, action: OwnerAction, seed: u8, now: u64| {
        let id = hex::encode([seed; 32]);
        let approval = owner.approve(challenge(v, &id, u64::MAX, &action), Spoil::None);
        context("relayer.testnet", now);
        drop(v.owner_act(id, U64(u64::MAX), action, vec![approval]));
    };
    act(&mut v, settings, 1, 2);
    let new = Owners {
        owners: vec![Wallet::near(5).signer()],
        threshold: 1,
    };
    let c: [u8; 32] = hex::decode(v.recovery_challenge(new.clone()))
        .unwrap()
        .try_into()
        .unwrap();
    context("relayer.testnet", 3);
    assert!(
        v.approve_recovery(new.clone(), vec![evm.approve(c, Spoil::None)])
            .is_none()
    );
    let queued = v
        .approve_recovery(new.clone(), vec![passkey.approve(c, Spoil::None)])
        .expect("queued at the threshold");
    // The owner vetoes it during the delay: nothing changes, even once it is due.
    act(&mut v, OwnerAction::CancelRecovery, 2, 4);
    context("anyone.testnet", 4 + HOUR);
    let id = queued.queue_id;
    panics(
        std::panic::AssertUnwindSafe(|| {
            drop(v.execute_rule_change(id));
        }),
        "",
    );
    assert_eq!(v.get_owners().unwrap().owners, vec![owner.signer()]);
    assert!(v.recovery_approvals(new) == 0);
}

/// Vectors the SDK checks itself against (packages/sdk/src/signers.test.ts).
#[test]
fn vectors_for_the_sdk() {
    let v = vault(&[&Wallet::near(1)], 1);
    let action = OwnerAction::SetOwners {
        owners: Owners {
            owners: vec![
                Wallet::near(1).signer(),
                Wallet::metamask(3).signer(),
                Wallet::phantom(2).signer(),
                Wallet::passkey(4).signer(),
            ],
            threshold: 2,
        },
    };
    println!(
        "VECTOR owners {}",
        near_sdk::serde_json::to_string(&action).unwrap()
    );
    println!(
        "VECTOR challenge {}",
        v.owner_challenge("ab".repeat(32), U64(1_800_000_000_000_000_000), action)
    );
    println!(
        "VECTOR eip712 {}",
        hex::encode(crate::signers::eip712_digest(VAULT, "Approve", &[7; 32]))
    );
    println!(
        "VECTOR recovery {}",
        v.recovery_challenge(Owners {
            owners: vec![Wallet::metamask(3).signer(), Wallet::passkey(4).signer()],
            threshold: 1
        })
    );
}
