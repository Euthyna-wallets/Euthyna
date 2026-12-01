//! Who may change the DKIM keys, and how.
//!
//! The keepers are EVM wallets (EIP-712, for instance Rabby or MetaMask) with a threshold. A change
//! is a list of edits signed off chain by enough keepers and sent by anyone (Euthyna's relayer pays
//! the gas): it names this contract, a nonce that moves on with each change, and an expiry. What a
//! keeper's wallet shows is written by this contract from the edits (`keeper_request`), never by
//! whoever asks for the signature.
//!
//! A key that is added becomes usable 7 days later: the wait is public (`pending_dkim_keys`), so
//! anyone can see a key coming before a proof can use it, and the keepers can cancel it. Removing
//! a key takes effect at once.

use crate::*;

/// How long an added key waits before a proof may use it.
pub const KEY_DELAY_NS: u64 = 7 * 24 * 3600 * 1_000_000_000;
/// The longest a signed change stays valid.
const MAX_EXPIRY_NS: u64 = 30 * 24 * 3600 * 1_000_000_000;
const MAX_CHANGES: usize = 20;
const MAX_KEEPERS: usize = 10;
const DOMAIN_SEPARATOR: &str = "euthyna:dkim-keeper:v1";

pub const EIP712_NAME: &str = "Euthyna";
pub const EIP712_VERSION: &str = "1";
const EIP712_DOMAIN_TYPE: &str = "EIP712Domain(string name,string version)";
const EIP712_CHANGE_TYPE: &str = "DkimKeeperChange(string contract,string action,uint64 nonce,uint64 expiresAt,bytes32 challenge)";

/// One edit of the keys or of the keepers.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub enum KeeperChange {
    /// A 2048-bit RSA DKIM key, as its hex modulus. Usable 7 days after the change.
    AddKey { domain: String, modulus_hex: String },
    /// A key (sha256 as `dkim_keys` lists it), usable or waiting, removed at once.
    RemoveKey { domain: String, key_hash: String },
    /// New keepers (`evm:0x…`) and threshold.
    SetKeepers { keepers: Vec<String>, threshold: u8 },
}

/// One keeper's EIP-712 signature (65 bytes, `r || s || v`, v 27 or 28).
#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct KeeperApproval {
    pub signer: String,
    pub signature: Base64VecU8,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct PendingKey {
    pub domain: String,
    pub key_hash: String,
    pub usable_at_ns: U64,
}

/// What a keeper signs, as `keeper_request` gives it.
#[near(serializers = [json])]
pub struct KeeperRequest {
    pub contract: AccountId,
    /// The text the wallet shows: one line per edit, written by this contract.
    pub action: String,
    pub nonce: U64,
    pub expires_at: U64,
    /// sha256 over the edits themselves (hex): the signature covers them, not only the text.
    pub challenge: String,
    /// The EIP-712 digest a keeper's wallet signs (hex), for clients that check before signing.
    pub digest: String,
}

#[near(serializers = [json])]
pub struct KeepersView {
    pub keepers: Vec<String>,
    pub threshold: u8,
    pub nonce: U64,
}

pub(crate) fn parse_keeper(text: &str) -> [u8; 20] {
    let hex_part = text
        .strip_prefix("evm:0x")
        .unwrap_or_else(|| env::panic_str("ERR_KEEPER_KIND"));
    require!(hex_part.len() == 40, "ERR_KEEPER");
    hex::decode(hex_part.to_ascii_lowercase())
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .unwrap_or_else(|| env::panic_str("ERR_KEEPER"))
}

pub(crate) fn keeper_text(address: &[u8; 20]) -> String {
    format!("evm:0x{}", hex::encode(address))
}

pub(crate) fn checked_keepers(keepers: &[String], threshold: u8) -> Vec<[u8; 20]> {
    require!(
        !keepers.is_empty() && keepers.len() <= MAX_KEEPERS,
        "ERR_KEEPERS"
    );
    let parsed: Vec<[u8; 20]> = keepers.iter().map(|text| parse_keeper(text)).collect();
    for (i, a) in parsed.iter().enumerate() {
        require!(!parsed[..i].contains(a), "ERR_KEEPER_TWICE");
    }
    require!(
        threshold >= 1 && usize::from(threshold) <= parsed.len(),
        "ERR_THRESHOLD"
    );
    parsed
}

/// The line a wallet shows for an edit.
fn line(change: &KeeperChange) -> String {
    match change {
        KeeperChange::AddKey {
            domain,
            modulus_hex,
        } => format!(
            "Add a DKIM key for {}: {}, usable 7 days after this change",
            domain.to_ascii_lowercase(),
            hex::encode(key_hash_of_modulus(modulus_hex))
        ),
        KeeperChange::RemoveKey { domain, key_hash } => format!(
            "Remove the DKIM key {} of {}",
            key_hash.to_ascii_lowercase(),
            domain.to_ascii_lowercase()
        ),
        KeeperChange::SetKeepers { keepers, threshold } => format!(
            "Set the keepers to {} with threshold {}",
            keepers
                .iter()
                .map(|text| keeper_text(&parse_keeper(text)))
                .collect::<Vec<_>>()
                .join(", "),
            threshold
        ),
    }
}

pub(crate) fn action_text(changes: &[KeeperChange]) -> String {
    changes.iter().map(line).collect::<Vec<_>>().join("\n")
}

pub(crate) fn challenge(
    contract: &AccountId,
    nonce: u64,
    expires_at_ns: u64,
    changes: &[KeeperChange],
) -> [u8; 32] {
    let bytes =
        near_sdk::borsh::to_vec(&(DOMAIN_SEPARATOR, contract, nonce, expires_at_ns, changes))
            .unwrap_or_else(|_| env::panic_str("ERR_SERIALIZE"));
    env::sha256_array(&bytes)
}

fn uint64_word(value: u64) -> [u8; 32] {
    let mut word = [0u8; 32];
    word[24..].copy_from_slice(&value.to_be_bytes());
    word
}

/// The EIP-712 digest of a change, as `eth_signTypedData_v4` signs it.
pub(crate) fn digest(
    contract: &AccountId,
    action: &str,
    nonce: u64,
    expires_at_ns: u64,
    challenge: &[u8; 32],
) -> [u8; 32] {
    let keccak = env::keccak256_array;
    let domain_fields = [
        keccak(EIP712_DOMAIN_TYPE.as_bytes()),
        keccak(EIP712_NAME.as_bytes()),
        keccak(EIP712_VERSION.as_bytes()),
    ]
    .concat();
    let domain = keccak(&domain_fields);
    let message_fields = [
        keccak(EIP712_CHANGE_TYPE.as_bytes()),
        keccak(contract.as_str().as_bytes()),
        keccak(action.as_bytes()),
        uint64_word(nonce),
        uint64_word(expires_at_ns),
        *challenge,
    ]
    .concat();
    let message = keccak(&message_fields);
    let whole = [&[0x19, 0x01][..], &domain, &message].concat();
    keccak(&whole)
}

pub(crate) fn recover(digest: &[u8; 32], signature: &[u8]) -> [u8; 20] {
    require!(signature.len() == 65, "ERR_SIGNATURE");
    let v = signature[64];
    require!(v == 27 || v == 28, "ERR_SIGNATURE");
    let public = env::ecrecover(digest, &signature[..64], v - 27, true)
        .unwrap_or_else(|| env::panic_str("ERR_SIGNATURE"));
    env::keccak256_array(public)[12..].try_into().unwrap()
}

#[near]
impl EmailRecovery {
    /// What the keepers sign to make `changes` at `nonce`, valid until `expires_at` (ns).
    pub fn keeper_request(
        &self,
        changes: Vec<KeeperChange>,
        nonce: U64,
        expires_at: U64,
    ) -> KeeperRequest {
        let contract = env::current_account_id();
        let action = action_text(&changes);
        let challenge = challenge(&contract, nonce.0, expires_at.0, &changes);
        let digest = digest(&contract, &action, nonce.0, expires_at.0, &challenge);
        KeeperRequest {
            contract,
            action,
            nonce,
            expires_at,
            challenge: hex::encode(challenge),
            digest: hex::encode(digest),
        }
    }

    /// Makes `changes` with enough keepers' signatures. Anyone may send it.
    pub fn keeper_act(
        &mut self,
        changes: Vec<KeeperChange>,
        nonce: U64,
        expires_at: U64,
        approvals: Vec<KeeperApproval>,
    ) {
        let now = env::block_timestamp();
        require!(
            !changes.is_empty() && changes.len() <= MAX_CHANGES,
            "ERR_CHANGES"
        );
        require!(nonce.0 == self.keeper_nonce, "ERR_NONCE");
        require!(now <= expires_at.0, "ERR_EXPIRED");
        require!(
            expires_at.0 <= now.saturating_add(MAX_EXPIRY_NS),
            "ERR_EXPIRY_TOO_FAR"
        );
        let contract = env::current_account_id();
        let action = action_text(&changes);
        let challenge = challenge(&contract, nonce.0, expires_at.0, &changes);
        let digest = digest(&contract, &action, nonce.0, expires_at.0, &challenge);
        let mut signed: Vec<[u8; 20]> = Vec::new();
        for approval in &approvals {
            let claimed = parse_keeper(&approval.signer);
            require!(self.keepers.contains(&claimed), "ERR_NOT_KEEPER");
            require!(
                recover(&digest, &approval.signature.0) == claimed,
                "ERR_SIGNATURE"
            );
            require!(!signed.contains(&claimed), "ERR_KEEPER_TWICE");
            signed.push(claimed);
        }
        require!(
            signed.len() >= usize::from(self.keeper_threshold),
            "ERR_BELOW_THRESHOLD"
        );
        self.keeper_nonce += 1;
        for change in changes {
            self.apply(change, now);
        }
        event(
            "keeper_change",
            &serde_json::json!({ "nonce": nonce, "challenge": hex::encode(challenge), "keepers": signed.iter().map(keeper_text).collect::<Vec<_>>() }),
        );
    }

    pub fn keepers(&self) -> KeepersView {
        KeepersView {
            keepers: self.keepers.iter().map(keeper_text).collect(),
            threshold: self.keeper_threshold,
            nonce: U64(self.keeper_nonce),
        }
    }

    /// Keys added and still waiting (those whose wait is over are usable, and listed by
    /// `dkim_keys` too).
    pub fn pending_dkim_keys(&self) -> Vec<PendingKey> {
        self.pending.clone()
    }
}

impl EmailRecovery {
    fn apply(&mut self, change: KeeperChange, now: u64) {
        match change {
            KeeperChange::AddKey {
                domain,
                modulus_hex,
            } => {
                let domain = checked_domain(&domain);
                let hash = key_hash_of_modulus(&modulus_hex);
                let hex_hash = hex::encode(hash);
                let known = self
                    .dkim
                    .get(&domain)
                    .is_some_and(|keys| keys.contains(&hash))
                    || self
                        .pending
                        .iter()
                        .any(|key| key.domain == domain && key.key_hash == hex_hash);
                require!(!known, "ERR_KEY_KNOWN");
                let usable_at = now.saturating_add(KEY_DELAY_NS);
                self.pending.push(PendingKey {
                    domain: domain.clone(),
                    key_hash: hex_hash.clone(),
                    usable_at_ns: U64(usable_at),
                });
                event(
                    "dkim_key_added",
                    &serde_json::json!({ "domain": domain, "key_hash": hex_hash, "usable_at_ns": U64(usable_at) }),
                );
            }
            KeeperChange::RemoveKey { domain, key_hash } => {
                let domain = domain.to_ascii_lowercase();
                let key_hash = key_hash.to_ascii_lowercase();
                let mut removed = false;
                if let Some(keys) = self.dkim.get_mut(&domain) {
                    let before = keys.len();
                    keys.retain(|key| hex::encode(key) != key_hash);
                    removed |= keys.len() != before;
                }
                let before = self.pending.len();
                self.pending
                    .retain(|key| !(key.domain == domain && key.key_hash == key_hash));
                removed |= self.pending.len() != before;
                require!(removed, "ERR_KEY_UNKNOWN");
                event(
                    "dkim_key_removed",
                    &serde_json::json!({ "domain": domain, "key_hash": key_hash }),
                );
            }
            KeeperChange::SetKeepers { keepers, threshold } => {
                self.keepers = checked_keepers(&keepers, threshold);
                self.keeper_threshold = threshold;
                event(
                    "keepers_set",
                    &serde_json::json!({ "keepers": self.keepers.iter().map(keeper_text).collect::<Vec<_>>(), "threshold": threshold }),
                );
            }
        }
    }

    /// Whether a proof may use `key_hash` for `domain` now: a key set at init, or an added key
    /// whose wait is over.
    pub(crate) fn key_usable(&self, domain: &str, key_hash: &[u8; 32]) -> bool {
        if self
            .dkim
            .get(domain)
            .is_some_and(|keys| keys.contains(key_hash))
        {
            return true;
        }
        let hex_hash = hex::encode(key_hash);
        let now = env::block_timestamp();
        self.pending.iter().any(|key| {
            key.domain == domain && key.key_hash == hex_hash && now >= key.usable_at_ns.0
        })
    }
}

pub(crate) fn checked_domain(domain: &str) -> String {
    let domain = domain.to_ascii_lowercase();
    require!(
        !domain.is_empty() && domain.len() <= MAX_DOMAIN,
        "ERR_DOMAIN"
    );
    domain
}

#[cfg(test)]
mod tests {
    use super::*;
    use k256::ecdsa::SigningKey;
    use near_sdk::test_utils::VMContextBuilder;
    use near_sdk::testing_env;

    const DAY_NS: u64 = 24 * 3600 * 1_000_000_000;

    fn modulus(n: u8) -> String {
        format!("8{}{:02x}", "0".repeat(509), n | 1)
    }

    fn key(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32].into()).unwrap()
    }

    fn address(key: &SigningKey) -> String {
        let point = key.verifying_key().to_encoded_point(false);
        let hash = env::keccak256_array(&point.as_bytes()[1..]);
        format!("evm:0x{}", hex::encode(&hash[12..]))
    }

    fn at(now: u64) {
        testing_env!(
            VMContextBuilder::new()
                .current_account_id("recovery.testnet".parse().unwrap())
                .predecessor_account_id("relayer.testnet".parse().unwrap())
                .block_timestamp(now)
                .build()
        );
    }

    fn contract(keepers: &[&SigningKey], threshold: u8) -> EmailRecovery {
        at(1_000);
        EmailRecovery::new(
            keepers.iter().map(|key| address(key)).collect(),
            threshold,
            U64(3600),
            vec![InitialKey {
                domain: "Gmail.com".into(),
                modulus_hex: modulus(1),
            }],
        )
    }

    fn sign(
        recovery: &EmailRecovery,
        by: &SigningKey,
        changes: &[KeeperChange],
        nonce: u64,
        expires: u64,
    ) -> KeeperApproval {
        let request = recovery.keeper_request(changes.to_vec(), U64(nonce), U64(expires));
        let digest: [u8; 32] = hex::decode(request.digest).unwrap().try_into().unwrap();
        let (signature, recovery_id) = by.sign_prehash_recoverable(&digest).unwrap();
        let mut bytes = signature.to_bytes().to_vec();
        bytes.push(recovery_id.to_byte() + 27);
        KeeperApproval {
            signer: address(by),
            signature: Base64VecU8(bytes),
        }
    }

    fn add(n: u8) -> Vec<KeeperChange> {
        vec![KeeperChange::AddKey {
            domain: "outlook.com".into(),
            modulus_hex: modulus(n),
        }]
    }

    #[test]
    fn initial_keys_are_usable_at_once() {
        let recovery = contract(&[&key(1)], 1);
        assert_eq!(
            recovery.dkim_keys("gmail.com".into()),
            vec![hex::encode(key_hash_of_modulus(&modulus(1)))]
        );
        assert_eq!(recovery.keepers().keepers, vec![address(&key(1))]);
    }

    #[test]
    fn an_added_key_waits_seven_days() {
        let keeper = key(1);
        let mut recovery = contract(&[&keeper], 1);
        let changes = add(3);
        let approval = sign(&recovery, &keeper, &changes, 0, DAY_NS);
        recovery.keeper_act(changes, U64(0), U64(DAY_NS), vec![approval]);
        let hash = key_hash_of_modulus(&modulus(3));
        assert!(recovery.dkim_keys("outlook.com".into()).is_empty());
        assert!(!recovery.key_usable("outlook.com", &hash));
        assert_eq!(recovery.pending_dkim_keys().len(), 1);
        at(1_000 + KEY_DELAY_NS - 1);
        assert!(!recovery.key_usable("outlook.com", &hash));
        at(1_000 + KEY_DELAY_NS);
        assert!(recovery.key_usable("outlook.com", &hash));
        assert_eq!(
            recovery.dkim_keys("outlook.com".into()),
            vec![hex::encode(hash)]
        );
        assert_eq!(recovery.keepers().nonce, U64(1));
    }

    #[test]
    fn the_wallet_shows_what_the_contract_writes() {
        let recovery = contract(&[&key(1)], 1);
        let request = recovery.keeper_request(add(3), U64(0), U64(DAY_NS));
        assert_eq!(
            request.action,
            format!(
                "Add a DKIM key for outlook.com: {}, usable 7 days after this change",
                hex::encode(key_hash_of_modulus(&modulus(3)))
            )
        );
    }

    #[test]
    fn a_removed_key_goes_at_once_waiting_or_not() {
        let keeper = key(1);
        let mut recovery = contract(&[&keeper], 1);
        let changes = add(3);
        let approval = sign(&recovery, &keeper, &changes, 0, DAY_NS);
        recovery.keeper_act(changes, U64(0), U64(DAY_NS), vec![approval]);
        let remove = vec![
            KeeperChange::RemoveKey {
                domain: "outlook.com".into(),
                key_hash: hex::encode(key_hash_of_modulus(&modulus(3))),
            },
            KeeperChange::RemoveKey {
                domain: "gmail.com".into(),
                key_hash: hex::encode(key_hash_of_modulus(&modulus(1))),
            },
        ];
        let approval = sign(&recovery, &keeper, &remove, 1, DAY_NS);
        recovery.keeper_act(remove, U64(1), U64(DAY_NS), vec![approval]);
        assert!(recovery.pending_dkim_keys().is_empty());
        assert!(recovery.dkim_keys("gmail.com".into()).is_empty());
    }

    #[test]
    #[should_panic(expected = "ERR_NOT_KEEPER")]
    fn someone_else_cannot_add_a_key() {
        let mut recovery = contract(&[&key(1)], 1);
        let changes = add(3);
        let approval = sign(&recovery, &key(9), &changes, 0, DAY_NS);
        recovery.keeper_act(changes, U64(0), U64(DAY_NS), vec![approval]);
    }

    #[test]
    #[should_panic(expected = "ERR_SIGNATURE")]
    fn a_signature_of_other_changes_does_not_count() {
        let keeper = key(1);
        let mut recovery = contract(&[&keeper], 1);
        let approval = sign(&recovery, &keeper, &add(5), 0, DAY_NS);
        recovery.keeper_act(add(3), U64(0), U64(DAY_NS), vec![approval]);
    }

    #[test]
    #[should_panic(expected = "ERR_NONCE")]
    fn a_change_is_not_replayed() {
        let keeper = key(1);
        let mut recovery = contract(&[&keeper], 1);
        let changes = add(3);
        let approval = sign(&recovery, &keeper, &changes, 0, DAY_NS);
        recovery.keeper_act(changes.clone(), U64(0), U64(DAY_NS), vec![approval.clone()]);
        recovery.keeper_act(changes, U64(0), U64(DAY_NS), vec![approval]);
    }

    #[test]
    #[should_panic(expected = "ERR_EXPIRED")]
    fn an_expired_change_is_refused() {
        let keeper = key(1);
        let mut recovery = contract(&[&keeper], 1);
        let changes = add(3);
        let approval = sign(&recovery, &keeper, &changes, 0, 2_000);
        at(2_001);
        recovery.keeper_act(changes, U64(0), U64(2_000), vec![approval]);
    }

    #[test]
    #[should_panic(expected = "ERR_BELOW_THRESHOLD")]
    fn two_of_two_needs_both() {
        let (a, b) = (key(1), key(2));
        let mut recovery = contract(&[&a, &b], 2);
        let changes = add(3);
        let approval = sign(&recovery, &a, &changes, 0, DAY_NS);
        recovery.keeper_act(changes, U64(0), U64(DAY_NS), vec![approval]);
    }

    #[test]
    #[should_panic(expected = "ERR_KEEPER_TWICE")]
    fn one_keeper_counts_once() {
        let (a, b) = (key(1), key(2));
        let mut recovery = contract(&[&a, &b], 2);
        let changes = add(3);
        let approval = sign(&recovery, &a, &changes, 0, DAY_NS);
        recovery.keeper_act(
            changes,
            U64(0),
            U64(DAY_NS),
            vec![approval.clone(), approval],
        );
    }

    #[test]
    fn two_of_two_with_both_and_new_keepers() {
        let (a, b, c) = (key(1), key(2), key(3));
        let mut recovery = contract(&[&a, &b], 2);
        let changes = vec![KeeperChange::SetKeepers {
            keepers: vec![address(&c)],
            threshold: 1,
        }];
        let approvals = vec![
            sign(&recovery, &a, &changes, 0, DAY_NS),
            sign(&recovery, &b, &changes, 0, DAY_NS),
        ];
        recovery.keeper_act(changes, U64(0), U64(DAY_NS), approvals);
        assert_eq!(recovery.keepers().keepers, vec![address(&c)]);
        assert_eq!(recovery.keepers().threshold, 1);
    }

    #[test]
    #[should_panic(expected = "ERR_KEY_KNOWN")]
    fn a_known_key_is_not_added_twice() {
        let keeper = key(1);
        let mut recovery = contract(&[&keeper], 1);
        let changes = vec![KeeperChange::AddKey {
            domain: "gmail.com".into(),
            modulus_hex: modulus(1),
        }];
        let approval = sign(&recovery, &keeper, &changes, 0, DAY_NS);
        recovery.keeper_act(changes, U64(0), U64(DAY_NS), vec![approval]);
    }

    /// The vector packages/sdk checks viem's `hashTypedData` against.
    #[test]
    fn eip712_vector() {
        at(1_000);
        let contract: AccountId = "recovery.testnet".parse().unwrap();
        let value = digest(
            &contract,
            "Remove the DKIM key 00 of gmail.com",
            1,
            2,
            &[7u8; 32],
        );
        println!("VECTOR {}", hex::encode(value));
        assert_eq!(hex::encode(value), VECTOR);
    }

    const VECTOR: &str = "6c61654baf1f47225c01d83e2622298565f17fe69a35f7c3c73f6e3f87fa53d9";
}
