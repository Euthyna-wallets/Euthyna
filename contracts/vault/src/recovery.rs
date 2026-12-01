//! Social recovery of a multisig vault's owners, as Candide's module for Safe: guardians the
//! owners chose (and a threshold of them) may replace the owners, after a delay during which the
//! owners can cancel and the council can veto.
//!
//! A guardian is a key or a wallet, which signs as an owner does (`signers`), or a mailbox, proven with
//! ZK Email by the email-recovery contract, which calls `approve_recovery_by_email` once it has
//! verified the email. Both approve the same thing: the challenge of the new owners at the
//! vault's current recovery nonce. Once a threshold of guardians approved it, the new owners are
//! queued as a rule change behind the recovery delay; the nonce moves on, so approvals never
//! count twice.
//!
//! Stored under raw keys, as the owners are: the vault's state layout is unchanged.
use crate::owners::{Owners, validate_owners};
use crate::signers::{Approval, Signer};
use crate::*;
use near_sdk::borsh::{BorshDeserialize, BorshSerialize};

const DOMAIN: &str = "euthyna:vault-recovery:v1";
const KEY_SETTINGS: &[u8] = b"rec:s";
const KEY_NONCE: &[u8] = b"rec:n";
const KEY_PENDING: &[u8] = b"rec:p";
const KEY_APPROVALS: &[u8] = b"rec:a:";
/// Each approval with the time it was given: `Vec<(guardian index, ns)>` (audit A-06).
const KEY_APPROVALS_AT: &[u8] = b"rec:t:";
/// A guardian's approval counts for 90 days, then it must be given again (audit A-06).
pub const APPROVAL_TTL_NS: u64 = 90 * 86_400 * 1_000_000_000;
const MAX_GUARDIANS: usize = 10;
/// Candide's default is 3 days; at least an hour, at most 90 days.
const MIN_DELAY_SECONDS: u64 = 3_600;
const MAX_DELAY_SECONDS: u64 = 90 * 86_400;

/// Who may approve a recovery.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq)]
pub enum Guardian {
    /// Signs the challenge as an owner would: a NEAR key, an EVM or Solana wallet, a passkey.
    Key { public_key: Signer },
    /// A mailbox, by the salted hash of its address (hex) the email-recovery `contract` proved;
    /// that contract approves for it.
    Email {
        contract: AccountId,
        identity: String,
    },
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq)]
pub struct RecoverySettings {
    pub guardians: Vec<Guardian>,
    pub threshold: u32,
    pub delay_seconds: U64,
}

/// A key guardian's signature over the recovery's challenge.
pub type GuardianApproval = Approval;

/// Where a recovery stands, for the owners and the guardians.
#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct RecoveryState {
    pub nonce: U64,
    /// The queued change of owners a recovery made, until it runs, is vetoed or cancelled.
    pub pending: Option<QueueId>,
}

#[derive(BorshSerialize)]
#[borsh(crate = "near_sdk::borsh")]
struct Challenge<'a> {
    domain: &'a str,
    vault: &'a str,
    nonce: u64,
    owners: &'a Owners,
}

fn read_u64(key: &[u8]) -> u64 {
    env::storage_read(key)
        .map(|bytes| {
            u64::from_le_bytes(
                bytes
                    .try_into()
                    .unwrap_or_else(|_| env::panic_str("ERR_RECOVERY_STATE")),
            )
        })
        .unwrap_or(0)
}

pub(crate) fn current_settings() -> Option<RecoverySettings> {
    settings()
}

/// A guardian is never an owner declared an agent.
pub(crate) fn refuse_agent_guardians(value: &RecoverySettings, agents: &[Signer]) {
    for guardian in &value.guardians {
        if let Guardian::Key { public_key } = guardian {
            require!(!agents.contains(public_key), "ERR_GUARDIAN_IS_AN_AGENT");
        }
    }
}

fn settings() -> Option<RecoverySettings> {
    env::storage_read(KEY_SETTINGS).map(|bytes| {
        borsh::from_slice(&bytes).unwrap_or_else(|_| env::panic_str("ERR_RECOVERY_STATE"))
    })
}

fn approvals_key(challenge: &[u8; 32]) -> Vec<u8> {
    [KEY_APPROVALS, challenge.as_slice()].concat()
}

/// What a key guardian reads and signs: the vault, the recovery's nonce and the new owners.
fn guardian_text(owners: &Owners) -> String {
    format!(
        "Euthyna vault {}\nRecovery {}: {}",
        env::current_account_id(),
        read_u64(KEY_NONCE),
        crate::owners::owners_text(owners, &[])
    )
}

fn approvals_at_key(challenge: &[u8; 32]) -> Vec<u8> {
    [KEY_APPROVALS_AT, challenge.as_slice()].concat()
}

/// The approvals of `challenge` still valid now, with when each was given. Approvals kept before
/// they carried a time (`rec:a:`) count as expired.
fn approvals_at(challenge: &[u8; 32]) -> Vec<(u8, u64)> {
    let now = env::block_timestamp();
    env::storage_read(&approvals_at_key(challenge))
        .and_then(|bytes| Vec::<(u8, u64)>::try_from_slice(&bytes).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|(_, at)| now.saturating_sub(*at) <= APPROVAL_TTL_NS)
        .collect()
}

pub(crate) fn validate_settings(value: &RecoverySettings) {
    require!(
        !value.guardians.is_empty() && value.guardians.len() <= MAX_GUARDIANS,
        "ERR_GUARDIANS"
    );
    for (index, guardian) in value.guardians.iter().enumerate() {
        if let Guardian::Email { identity, .. } = guardian {
            require!(
                identity.len() == 64 && hex::decode(identity).is_ok(),
                "ERR_GUARDIAN_IDENTITY"
            );
        }
        require!(
            !value.guardians[..index].contains(guardian),
            "ERR_DUPLICATE_GUARDIAN"
        );
    }
    require!(
        value.threshold >= 1 && value.threshold as usize <= value.guardians.len(),
        "ERR_THRESHOLD"
    );
    require!(
        (MIN_DELAY_SECONDS..=MAX_DELAY_SECONDS).contains(&value.delay_seconds.0),
        "ERR_RECOVERY_DELAY"
    );
}

pub(crate) fn store_settings(value: Option<RecoverySettings>) {
    match value {
        Some(value) => {
            validate_settings(&value);
            refuse_agent_guardians(&value, &crate::owners::owner_agents().agents);
            env::storage_write(KEY_SETTINGS, &borsh::to_vec(&value).unwrap());
        }
        None => {
            env::storage_remove(KEY_SETTINGS);
        }
    }
    // A change of guardians voids the approvals gathered so far.
    env::storage_write(KEY_NONCE, &(read_u64(KEY_NONCE) + 1).to_le_bytes());
    env::log_str("OMNIROLES_RECOVERY_SET");
}

#[near]
impl Vault {
    pub fn get_recovery(&self) -> Option<RecoverySettings> {
        settings()
    }

    pub fn recovery_state(&self) -> RecoveryState {
        let pending = env::storage_read(KEY_PENDING).map(|bytes| {
            bytes
                .try_into()
                .unwrap_or_else(|_| env::panic_str("ERR_RECOVERY_STATE"))
        });
        RecoveryState {
            nonce: U64(read_u64(KEY_NONCE)),
            pending,
        }
    }

    /// What a guardian approves to make `owners` the vault's owners, now (hex, 32 bytes): a key
    /// signs it as the NEP-413 nonce, an email carries its first 16 characters in its subject.
    pub fn recovery_challenge(&self, owners: Owners) -> String {
        hex::encode(self.recovery_challenge_bytes(&owners))
    }

    /// The text a key guardian reads and signs to make `owners` the owners (audit A-04).
    pub fn recovery_text(&self, owners: Owners) -> String {
        guardian_text(&owners)
    }

    /// How many distinct guardians approved making `owners` the owners, at the current nonce.
    pub fn recovery_approvals(&self, owners: Owners) -> u32 {
        self.approved(&self.recovery_challenge_bytes(&owners)).len() as u32
    }

    /// Anyone relays key guardians' signatures. Queues the new owners once enough approved.
    pub fn approve_recovery(
        &mut self,
        owners: Owners,
        approvals: Vec<GuardianApproval>,
    ) -> Option<QueuedRuleChange> {
        let settings = self.recovering();
        validate_owners(&owners);
        require!(approvals.len() <= MAX_GUARDIANS, "ERR_TOO_MANY_APPROVALS");
        let challenge = self.recovery_challenge_bytes(&owners);
        let vault = env::current_account_id();
        let text = guardian_text(&owners);
        let mut approved = self.approved(&challenge);
        for approval in &approvals {
            let index = settings
                .guardians
                .iter()
                .position(|guardian| matches!(guardian, Guardian::Key { public_key } if *public_key == approval.public_key))
                .unwrap_or_else(|| env::panic_str("ERR_NOT_A_GUARDIAN"));
            approval
                .public_key
                .verify_text(approval, &text, challenge, vault.as_str());
            if !approved.contains(&(index as u8)) {
                approved.push(index as u8);
            }
        }
        self.record(&settings, owners, &challenge, approved)
    }

    /// The email-recovery contract, once it verified an email from the mailbox `identity` whose
    /// subject carries `challenge` (the first 16 hex characters of the challenge of `owners`),
    /// approves for that mailbox.
    pub fn approve_recovery_by_email(
        &mut self,
        identity: String,
        owners: Owners,
        challenge: String,
    ) -> Option<QueuedRuleChange> {
        let settings = self.recovering();
        validate_owners(&owners);
        let caller = env::predecessor_account_id();
        let index = settings
            .guardians
            .iter()
            .position(|guardian| matches!(guardian, Guardian::Email { contract, identity: known } if *contract == caller && *known == identity))
            .unwrap_or_else(|| env::panic_str("ERR_NOT_A_GUARDIAN"));
        let computed = self.recovery_challenge_bytes(&owners);
        require!(
            challenge.len() == 16 && hex::encode(computed).starts_with(&challenge),
            "ERR_WRONG_CHALLENGE"
        );
        let mut approved = self.approved(&computed);
        if !approved.contains(&(index as u8)) {
            approved.push(index as u8);
        }
        self.record(&settings, owners, &computed, approved)
    }
}

impl Vault {
    fn recovering(&self) -> RecoverySettings {
        require!(
            self.owner_id == env::current_account_id(),
            "ERR_NOT_A_MULTISIG"
        );
        let settings = settings().unwrap_or_else(|| env::panic_str("ERR_NO_GUARDIANS"));
        // One recovery at a time: the owners or the council settle the queued one first.
        if let Some(pending) = self.recovery_state().pending {
            let open = self
                .rule_changes
                .get(&pending)
                .is_some_and(|entry| entry.state == RuleChangeState::Queued);
            require!(!open, "ERR_RECOVERY_PENDING");
        }
        settings
    }

    fn recovery_challenge_bytes(&self, owners: &Owners) -> [u8; 32] {
        let vault = env::current_account_id();
        let challenge = Challenge {
            domain: DOMAIN,
            vault: vault.as_str(),
            nonce: read_u64(KEY_NONCE),
            owners,
        };
        env::sha256_array(borsh::to_vec(&challenge).unwrap())
    }

    fn approved(&self, challenge: &[u8; 32]) -> Vec<u8> {
        approvals_at(challenge)
            .into_iter()
            .map(|(index, _)| index)
            .collect()
    }

    /// Keeps the approvals; at the threshold, queues the owners behind the recovery delay and
    /// moves the nonce on (so that these approvals are spent).
    fn record(
        &mut self,
        settings: &RecoverySettings,
        owners: Owners,
        challenge: &[u8; 32],
        approved: Vec<u8>,
    ) -> Option<QueuedRuleChange> {
        if (approved.len() as u32) < settings.threshold {
            let kept = approvals_at(challenge);
            let now = env::block_timestamp();
            let with_times: Vec<(u8, u64)> = approved
                .iter()
                .map(|index| {
                    let at = kept
                        .iter()
                        .find(|(i, _)| i == index)
                        .map_or(now, |(_, at)| *at);
                    (*index, at)
                })
                .collect();
            env::storage_write(
                &approvals_at_key(challenge),
                &borsh::to_vec(&with_times).unwrap(),
            );
            env::storage_remove(&approvals_key(challenge));
            env::log_str(&format!(
                "OMNIROLES_RECOVERY_APPROVED:{}:{}",
                hex::encode(challenge),
                approved.len()
            ));
            return None;
        }
        // The owners it would make: refused now rather than when due.
        crate::owners::validate_members(
            &owners,
            &crate::owners::kept_agents(&owners),
            crate::owners::owner_delay_seconds(),
        );
        env::storage_remove(&approvals_key(challenge));
        env::storage_remove(&approvals_at_key(challenge));
        env::storage_write(KEY_NONCE, &(read_u64(KEY_NONCE) + 1).to_le_bytes());
        let queued = self.enqueue_rule_change_after(
            RuleChange::SetOwners { owners },
            env::current_account_id(),
            settings.delay_seconds.0.saturating_mul(1_000_000_000),
        );
        env::storage_write(KEY_PENDING, &queued.queue_id);
        env::log_str(&format!(
            "OMNIROLES_RECOVERY_QUEUED:{}",
            hex::encode(queued.queue_id)
        ));
        Some(queued)
    }

    /// The owners cancel the recovery waiting for its delay.
    pub(crate) fn cancel_recovery(&mut self) {
        let pending: QueueId = env::storage_read(KEY_PENDING)
            .and_then(|bytes| bytes.try_into().ok())
            .unwrap_or_else(|| env::panic_str("ERR_NO_RECOVERY"));
        let mut entry = self
            .rule_changes
            .get(&pending)
            .cloned()
            .unwrap_or_else(|| env::panic_str("ERR_NO_RECOVERY"));
        require!(entry.state == RuleChangeState::Queued, "ERR_NO_RECOVERY");
        entry.state = RuleChangeState::Vetoed;
        entry.vetoed_by = Some(env::current_account_id());
        self.rule_changes.insert(pending, entry);
        env::log_str(&format!(
            "OMNIROLES_RECOVERY_CANCELLED:{}",
            hex::encode(pending)
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::owners::{OwnerAction, OwnerApproval};
    use crate::signers::nep413_hash;
    use ed25519_dalek::{Signer, SigningKey};
    use near_sdk::{test_utils::VMContextBuilder, testing_env};

    const VAULT: &str = "acme.euthyna-accounts.testnet";
    const EMAIL: &str = "email-recovery.testnet";
    const IDENTITY: &str = "1111111111111111111111111111111111111111111111111111111111111111";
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
    fn key(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }
    fn public(key: &SigningKey) -> crate::signers::Signer {
        crate::signers::Signer::Near(key.verifying_key().to_bytes())
    }
    fn owners(keys: &[&SigningKey], threshold: u32) -> Owners {
        Owners {
            owners: keys.iter().map(|key| public(key)).collect(),
            threshold,
        }
    }
    fn sign(key: &SigningKey, challenge: [u8; 32], message: String) -> (String, Base64VecU8) {
        let signature = key.sign(&nep413_hash(&message, challenge, VAULT));
        (message, Base64VecU8(signature.to_bytes().to_vec()))
    }
    /// A vault of one owner (`owner`), whose guardians are keys 7, 8 and a mailbox, two of them.
    fn vault(owner: &SigningKey) -> Vault {
        near_sdk::mock::with_mocked_blockchain(|b| {
            b.take_storage();
        });
        context("euthyna-accounts.testnet", 1);
        let mut v = Vault::new(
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
            Some(owners(&[owner], 1)),
        );
        let recovery = RecoverySettings {
            guardians: vec![
                Guardian::Key {
                    public_key: public(&key(7)),
                },
                Guardian::Key {
                    public_key: public(&key(8)),
                },
                Guardian::Email {
                    contract: EMAIL.parse().unwrap(),
                    identity: IDENTITY.into(),
                },
            ],
            threshold: 2,
            delay_seconds: U64(3_600),
        };
        act(
            &mut v,
            owner,
            OwnerAction::SetRecovery {
                recovery: Some(recovery),
            },
            1,
        );
        v
    }
    fn act(v: &mut Vault, owner: &SigningKey, action: OwnerAction, seed: u8) {
        let id = hex::encode([seed; 32]);
        let challenge: [u8; 32] =
            hex::decode(v.owner_challenge(id.clone(), U64(u64::MAX), action.clone()))
                .unwrap()
                .try_into()
                .unwrap();
        let text = v.owner_action_text(id.clone(), U64(u64::MAX), action.clone());
        let (message, signature) = sign(owner, challenge, text);
        let approval = OwnerApproval {
            public_key: public(owner),
            message,
            signature,
            authenticator_data: None,
            client_data_json: None,
        };
        context("relayer.testnet", 2);
        drop(v.owner_act(id, U64(u64::MAX), action, vec![approval]));
    }
    fn approval(v: &Vault, guardian: &SigningKey, new: &Owners) -> GuardianApproval {
        let challenge: [u8; 32] = hex::decode(v.recovery_challenge(new.clone()))
            .unwrap()
            .try_into()
            .unwrap();
        let (message, signature) = sign(guardian, challenge, v.recovery_text(new.clone()));
        GuardianApproval {
            public_key: public(guardian),
            message,
            signature,
            authenticator_data: None,
            client_data_json: None,
        }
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

    #[test]
    fn an_approval_older_than_90_days_no_longer_counts() {
        // Audit A-06: a guardian's approval expires; the guardians must approve again.
        let (lost, new) = (key(1), key(2));
        let mut v = vault(&lost);
        let target = owners(&[&new], 1);
        context("anyone.testnet", 10);
        assert!(
            v.approve_recovery(target.clone(), vec![approval(&v, &key(7), &target)])
                .is_none()
        );
        assert_eq!(v.recovery_approvals(target.clone()), 1);
        context("anyone.testnet", 10 + APPROVAL_TTL_NS);
        assert_eq!(
            v.recovery_approvals(target.clone()),
            1,
            "still valid on its last day"
        );
        context("anyone.testnet", 11 + APPROVAL_TTL_NS);
        assert_eq!(v.recovery_approvals(target.clone()), 0, "expired");
        // The email guardian alone is then not enough: nothing is queued.
        context(EMAIL, 12 + APPROVAL_TTL_NS);
        let challenge = v.recovery_challenge(target.clone())[..16].to_string();
        assert!(
            v.approve_recovery_by_email(IDENTITY.into(), target.clone(), challenge)
                .is_none()
        );
        assert_eq!(v.recovery_approvals(target.clone()), 1);
    }

    #[test]
    fn two_guardians_replace_the_owners_after_the_delay() {
        let (lost, new) = (key(1), key(2));
        let mut v = vault(&lost);
        assert_eq!(v.get_recovery().unwrap().threshold, 2);
        let target = owners(&[&new], 1);
        // One guardian is not enough: kept, nothing queued.
        context("anyone.testnet", 10);
        assert!(
            v.approve_recovery(target.clone(), vec![approval(&v, &key(7), &target)])
                .is_none()
        );
        assert_eq!(v.recovery_approvals(target.clone()), 1);
        // The mailbox, through the email-recovery contract, is the second.
        context(EMAIL, 11);
        // The subject must carry these owners' challenge, not another's.
        assert!(
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                drop(v.approve_recovery_by_email(
                    IDENTITY.into(),
                    target.clone(),
                    "0000000000000000".into(),
                ));
            }))
            .is_err()
        );
        context(EMAIL, 11);
        let challenge = v.recovery_challenge(target.clone())[..16].to_string();
        let queued = v
            .approve_recovery_by_email(IDENTITY.into(), target.clone(), challenge)
            .expect("queued");
        assert_eq!(queued.execute_after_ns.0, 11 + HOUR);
        assert_eq!(v.recovery_state().pending, Some(queued.queue_id));
        // Nothing changes before the delay; after it, anyone runs it.
        assert_eq!(v.get_owners(), Some(owners(&[&lost], 1)));
        context("anyone.testnet", 11 + HOUR);
        drop(v.execute_rule_change(queued.queue_id));
        assert_eq!(v.get_owners(), Some(target));
    }

    #[test]
    fn the_owners_cancel_a_recovery_and_approvals_never_count_twice() {
        let (lost, new) = (key(1), key(2));
        let mut v = vault(&lost);
        let target = owners(&[&new], 1);
        let first = approval(&v, &key(7), &target);
        let second = approval(&v, &key(8), &target);
        context("anyone.testnet", 10);
        let queued = v
            .approve_recovery(target.clone(), vec![first.clone(), second.clone()])
            .expect("queued");
        // Another recovery waits for this one to be settled.
        context(EMAIL, 11);
        assert!(
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                drop(v.approve_recovery_by_email(
                    IDENTITY.into(),
                    owners(&[&key(3)], 1),
                    "0000000000000000".into(),
                ));
            }))
            .is_err()
        );
        // The owners (here the one still holding its key) cancel it, at once.
        act(&mut v, &lost, OwnerAction::CancelRecovery, 5);
        assert!(v.recovery_state().pending.is_some());
        context("anyone.testnet", 11 + HOUR);
        assert!(
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                drop(v.execute_rule_change(queued.queue_id));
            }))
            .is_err()
        );
        assert_eq!(v.get_owners(), Some(owners(&[&lost], 1)));
        // The same signatures, after the nonce moved on, approve nothing.
        context("anyone.testnet", 12 + HOUR);
        panics(
            move || {
                // Sent without their text, which names the former nonce.
                let bare = |mut approval: GuardianApproval| {
                    approval.message.clear();
                    approval
                };
                drop(v.approve_recovery(target, vec![bare(first), bare(second)]));
            },
            "ERR_SIGNATURE",
        );
    }

    #[test]
    fn refuses_who_is_not_a_guardian_and_settings_out_of_bounds() {
        let (lost, new) = (key(1), key(2));
        let v = vault(&lost);
        let target = owners(&[&new], 1);
        let stranger = approval(&v, &key(9), &target);
        let mut a = vault(&lost);
        context("anyone.testnet", 10);
        panics(
            move || {
                drop(a.approve_recovery(target.clone(), vec![stranger]));
            },
            "ERR_NOT_A_GUARDIAN",
        );
        let mut b = vault(&lost);
        context("other-email.testnet", 10);
        panics(
            move || {
                drop(b.approve_recovery_by_email(
                    IDENTITY.into(),
                    owners(&[&key(2)], 1),
                    "0000000000000000".into(),
                ));
            },
            "ERR_NOT_A_GUARDIAN",
        );
        panics(
            || {
                validate_settings(&RecoverySettings {
                    guardians: vec![Guardian::Key {
                        public_key: public(&key(7)),
                    }],
                    threshold: 1,
                    delay_seconds: U64(60),
                })
            },
            "ERR_RECOVERY_DELAY",
        );
        panics(
            || {
                validate_settings(&RecoverySettings {
                    guardians: vec![Guardian::Key {
                        public_key: public(&key(7)),
                    }],
                    threshold: 2,
                    delay_seconds: U64(3_600),
                })
            },
            "ERR_THRESHOLD",
        );
    }
}
