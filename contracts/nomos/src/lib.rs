//! Nomos: creates company vaults and keeps the published vault versions.
//!
//! The factory has no power over a vault once it exists. A vault is created
//! without any access key, and only its owners can move it to another
//! published version (by its code hash, through the vault's own rule delay).
//! The owner of Nomos can publish versions, nothing else.
//!
//! A version is published as a NEAR global contract by its hash (NEP-591):
//! its code is stored once on the network and cannot change, and each vault
//! refers to it instead of holding a copy. Publishing pays the code's storage
//! once (burnt); a vault then pays only for its own state.

use near_sdk::json_types::{Base58CryptoHash, Base64VecU8, U64, U128};
use near_sdk::store::{LookupSet, Vector};
use near_sdk::{
    AccountId, CryptoHash, Gas, NearToken, PanicOnDefault, Promise, PromiseError, env,
    ext_contract, near, require,
};

const VAULT_INIT_GAS: Gas = Gas::from_tgas(50);
const CALLBACK_GAS: Gas = Gas::from_tgas(10);
/// Given to a new vault for its own state (about 10 KB); the vault is topped up as it grows.
const VAULT_STATE_RESERVE: NearToken = NearToken::from_millinear(100);
/// A global contract's storage costs ten times a regular one's, and is burnt (NEP-591).
const GLOBAL_STORAGE_FACTOR: u128 = 10;

#[allow(dead_code)]
#[ext_contract(ext_self)]
trait ExtSelf {
    fn on_create(&self, creator: AccountId, amount: U128, vault_id: AccountId) -> bool;
    fn on_published(&mut self, version: Version, payer: AccountId, amount: U128) -> bool;
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Version {
    /// sha256 of the WASM: the same hash NEAR reports as the account's code hash.
    pub code_hash: Base58CryptoHash,
    pub size: u64,
    pub notes: String,
    pub published_at_ns: U64,
}

#[near(contract_state)]
#[derive(PanicOnDefault)]
pub struct Nomos {
    owner_id: AccountId,
    versions: Vector<Version>,
    /// Versions published (their global contract deployed) or being published.
    hashes: LookupSet<CryptoHash>,
    /// The Ed25519 key whose attestations the vaults accept for chains NEAR MPC does not attest
    /// (hex, 32 bytes). None: no attestation is accepted, and those chains wait the vault's
    /// own release delay.
    attester_key: Option<String>,
}

#[near]
impl Nomos {
    #[init]
    pub fn new(owner_id: AccountId) -> Self {
        Self {
            owner_id,
            versions: Vector::new(b"v"),
            hashes: LookupSet::new(b"h"),
            attester_key: None,
        }
    }

    /// The key the vaults read before they accept an attestation that a transaction was mined.
    pub fn attester_key(&self) -> Option<String> {
        self.attester_key.clone()
    }

    /// Owner only: set, replace or withdraw (None) the attester's key, for every vault at once.
    /// An attestation only confirms a transaction a vault signed itself and never returns a
    /// budget: a wrong key can free a wallet too early, nothing more.
    pub fn set_attester_key(&mut self, key: Option<String>) {
        require!(
            env::predecessor_account_id() == self.owner_id,
            "ERR_OWNER_ONLY"
        );
        if let Some(key) = &key {
            require!(
                key.len() == 64
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
                "ERR_ATTESTER_KEY"
            );
        }
        env::log_str(&format!(
            "NOMOS_ATTESTER:{}",
            key.as_deref().unwrap_or("none")
        ));
        self.attester_key = key;
    }

    pub fn owner_id(&self) -> AccountId {
        self.owner_id.clone()
    }

    /// Owner only: hand publishing over (for example to a multisig).
    pub fn set_owner(&mut self, owner_id: AccountId) {
        require!(
            env::predecessor_account_id() == self.owner_id,
            "ERR_OWNER_ONLY"
        );
        env::log_str(&format!("NOMOS_OWNER:{owner_id}"));
        self.owner_id = owner_id;
    }

    /// Published versions, oldest first.
    pub fn versions(&self) -> Vec<Version> {
        self.versions.iter().cloned().collect()
    }

    pub fn latest_version(&self) -> Option<Version> {
        self.versions.iter().last().cloned()
    }

    /// The account a vault named `name` would get.
    pub fn vault_account(&self, name: String) -> AccountId {
        parse_vault_account(&name)
    }

    /// NEAR to attach to `create_vault` for a version: the vault's own state only.
    pub fn vault_deposit(&self, code_hash: Option<Base58CryptoHash>) -> U128 {
        self.version_hash(code_hash.map(Into::into));
        U128(VAULT_STATE_RESERVE.as_yoctonear())
    }

    /// NEAR to attach to `publish_version` for a WASM of `size` bytes (burnt by the network).
    pub fn publish_deposit(&self, size: U64) -> U128 {
        U128(
            env::storage_byte_cost()
                .saturating_mul(GLOBAL_STORAGE_FACTOR * size.0 as u128)
                .as_yoctonear(),
        )
    }

    /// Owner only. The WASM is the raw call input (no JSON). Deploys it as a global contract by
    /// its hash, then lists the version; if the network refuses it, the deposit is returned.
    #[payable]
    pub fn publish_version(&mut self) -> Promise {
        require!(
            env::predecessor_account_id() == self.owner_id,
            "ERR_OWNER_ONLY"
        );
        let code = env::input().unwrap_or_default();
        require!(
            !code.is_empty() && code.starts_with(b"\0asm"),
            "ERR_NOT_WASM"
        );
        let code_hash = env::sha256_array(&code);
        require!(!self.hashes.contains(&code_hash), "ERR_VERSION_EXISTS");
        let amount = env::attached_deposit();
        require!(
            amount.as_yoctonear() >= self.publish_deposit(U64(code.len() as u64)).0,
            "ERR_PUBLISH_DEPOSIT_TOO_LOW"
        );
        self.hashes.insert(code_hash);
        let version = Version {
            code_hash: code_hash.into(),
            size: code.len() as u64,
            notes: String::new(),
            published_at_ns: U64(env::block_timestamp()),
        };
        Promise::new(env::current_account_id())
            .deploy_global_contract(code)
            .then(
                ext_self::ext(env::current_account_id())
                    .with_static_gas(CALLBACK_GAS)
                    .on_published(
                        version,
                        env::predecessor_account_id(),
                        U128(amount.as_yoctonear()),
                    ),
            )
    }

    /// Lists the version once its global contract exists; else frees its hash and refunds.
    #[private]
    pub fn on_published(
        &mut self,
        version: Version,
        payer: AccountId,
        amount: U128,
        #[callback_result] result: Result<(), PromiseError>,
    ) -> bool {
        if result.is_ok() {
            env::log_str(&format!(
                "NOMOS_VERSION_PUBLISHED:{}",
                String::from(&version.code_hash)
            ));
            self.versions.push(version);
            true
        } else {
            let hash: CryptoHash = version.code_hash.into();
            self.hashes.remove(&hash);
            Promise::new(payer)
                .transfer(NearToken::from_yoctonear(amount.0))
                .detach();
            env::log_str(&format!(
                "NOMOS_VERSION_FAILED:{}",
                String::from(&version.code_hash)
            ));
            false
        }
    }

    /// Owner only: a short note on what a version changes.
    pub fn set_version_notes(&mut self, code_hash: Base58CryptoHash, notes: String) {
        require!(
            env::predecessor_account_id() == self.owner_id,
            "ERR_OWNER_ONLY"
        );
        require!(notes.chars().count() <= 280, "ERR_NOTES_LENGTH");
        let index = self
            .versions
            .iter()
            .position(|version| version.code_hash == code_hash)
            .unwrap_or_else(|| env::panic_str("ERR_UNKNOWN_VERSION"));
        self.versions
            .get_mut(index as u32)
            .expect("ERR_UNKNOWN_VERSION")
            .notes = notes;
    }

    /// Anyone, for their company: creates `<name>.<this account>` with no key,
    /// deploys a published version (the latest by default) and calls `new`
    /// with `args` (the vault's JSON init arguments, owner = the company DAO).
    #[payable]
    pub fn create_vault(
        &mut self,
        name: String,
        args: Base64VecU8,
        code_hash: Option<Base58CryptoHash>,
    ) -> Promise {
        let amount = env::attached_deposit();
        let code_hash = self.version_hash(code_hash.map(Into::into));
        require!(amount >= VAULT_STATE_RESERVE, "ERR_VAULT_DEPOSIT_TOO_LOW");
        let creator = env::predecessor_account_id();
        let vault_id = parse_vault_account(&name);
        Promise::new(vault_id.clone())
            .create_account()
            .transfer(amount)
            .use_global_contract(code_hash)
            .function_call(
                "new".to_owned(),
                args.0,
                NearToken::from_yoctonear(0),
                VAULT_INIT_GAS,
            )
            .then(
                ext_self::ext(env::current_account_id())
                    .with_static_gas(CALLBACK_GAS)
                    .on_create(creator, U128(amount.as_yoctonear()), vault_id),
            )
    }

    #[private]
    pub fn on_create(
        &self,
        creator: AccountId,
        amount: U128,
        vault_id: AccountId,
        #[callback_result] result: Result<(), PromiseError>,
    ) -> bool {
        if result.is_ok() {
            env::log_str(&format!("NOMOS_VAULT_CREATED:{vault_id}"));
            true
        } else {
            // The batch failed as a whole: the deposit came back here.
            Promise::new(creator)
                .transfer(NearToken::from_yoctonear(amount.0))
                .detach();
            env::log_str(&format!("NOMOS_VAULT_CREATE_FAILED:{vault_id}"));
            false
        }
    }
}

impl Nomos {
    /// A listed version's hash: the latest by default.
    fn version_hash(&self, code_hash: Option<CryptoHash>) -> CryptoHash {
        match code_hash {
            Some(hash) => {
                require!(
                    self.versions
                        .iter()
                        .any(|version| CryptoHash::from(version.code_hash) == hash),
                    "ERR_UNKNOWN_VERSION"
                );
                hash
            }
            None => self
                .versions
                .iter()
                .last()
                .map(|version| version.code_hash.into())
                .unwrap_or_else(|| env::panic_str("ERR_NO_VERSION")),
        }
    }
}

fn parse_vault_account(name: &str) -> AccountId {
    require!(name.len() >= 2 && name.len() <= 32, "ERR_VAULT_NAME_LENGTH");
    require!(
        !name.starts_with('-')
            && !name.ends_with('-')
            && name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'),
        "ERR_VAULT_NAME"
    );
    format!("{name}.{}", env::current_account_id())
        .parse()
        .unwrap_or_else(|_| env::panic_str("ERR_VAULT_ACCOUNT"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::mock::MockAction;
    use near_sdk::test_utils::{VMContextBuilder, get_created_receipts};
    use near_sdk::testing_env;

    const WASM: &[u8] = b"\0asm\x01\0\0\0vault-code";

    fn account(value: &str) -> AccountId {
        value.parse().unwrap()
    }

    fn context(predecessor: &str, deposit: NearToken, input: &[u8]) {
        let mut context = VMContextBuilder::new()
            .current_account_id(account("nomos.euthyna.testnet"))
            .predecessor_account_id(account(predecessor))
            .attached_deposit(deposit)
            .account_balance(NearToken::from_near(100))
            .build();
        context.input = input.into();
        testing_env!(context);
    }

    const BURN: NearToken = NearToken::from_near(1);

    fn version() -> Version {
        Version {
            code_hash: env::sha256_array(WASM).into(),
            size: WASM.len() as u64,
            notes: String::new(),
            published_at_ns: U64(0),
        }
    }

    /// Published: the global contract deployed, then listed by the callback.
    fn published() -> Nomos {
        context("euthyna.testnet", BURN, WASM);
        let mut nomos = Nomos::new(account("euthyna.testnet"));
        drop(nomos.publish_version());
        context("nomos.euthyna.testnet", NearToken::from_yoctonear(0), &[]);
        nomos.on_published(
            version(),
            account("euthyna.testnet"),
            U128(BURN.as_yoctonear()),
            Ok(()),
        );
        nomos
    }

    #[test]
    fn publishes_a_global_contract_by_code_hash() {
        context("euthyna.testnet", BURN, WASM);
        let mut nomos = Nomos::new(account("euthyna.testnet"));
        drop(nomos.publish_version());
        assert!(get_created_receipts().iter().any(|receipt| receipt.actions.iter().any(|action| matches!(action, MockAction::DeployGlobalContract { code, .. } if code == WASM))));
        // Listed only once the network deployed it.
        assert_eq!(nomos.latest_version(), None);
        context("nomos.euthyna.testnet", NearToken::from_yoctonear(0), &[]);
        nomos.on_published(
            version(),
            account("euthyna.testnet"),
            U128(BURN.as_yoctonear()),
            Ok(()),
        );
        let latest = nomos.latest_version().unwrap();
        assert_eq!(
            latest.code_hash,
            Base58CryptoHash::from(env::sha256_array(WASM))
        );
        assert_eq!(latest.size, WASM.len() as u64);
    }

    #[test]
    fn a_refused_publication_is_refunded_and_can_be_tried_again() {
        context("euthyna.testnet", BURN, WASM);
        let mut nomos = Nomos::new(account("euthyna.testnet"));
        drop(nomos.publish_version());
        context("nomos.euthyna.testnet", NearToken::from_yoctonear(0), &[]);
        assert!(!nomos.on_published(
            version(),
            account("euthyna.testnet"),
            U128(BURN.as_yoctonear()),
            Err(PromiseError::Failed)
        ));
        assert!(
            get_created_receipts()
                .iter()
                .any(|receipt| receipt.receiver_id == account("euthyna.testnet"))
        );
        context("euthyna.testnet", BURN, WASM);
        drop(nomos.publish_version());
    }

    #[test]
    #[should_panic(expected = "ERR_PUBLISH_DEPOSIT_TOO_LOW")]
    fn publishing_pays_for_the_global_storage() {
        context("euthyna.testnet", NearToken::from_yoctonear(1), WASM);
        let mut nomos = Nomos::new(account("euthyna.testnet"));
        drop(nomos.publish_version());
    }

    #[test]
    #[should_panic(expected = "ERR_OWNER_ONLY")]
    fn only_the_owner_publishes() {
        context("euthyna.testnet", BURN, WASM);
        let mut nomos = Nomos::new(account("euthyna.testnet"));
        context("stranger.testnet", BURN, WASM);
        drop(nomos.publish_version());
    }

    #[test]
    #[should_panic(expected = "ERR_VERSION_EXISTS")]
    fn a_version_is_published_once() {
        let mut nomos = published();
        context("euthyna.testnet", BURN, WASM);
        drop(nomos.publish_version());
    }

    #[test]
    fn creates_a_keyless_vault_on_the_published_global_code() {
        let mut nomos = published();
        assert_eq!(
            nomos.vault_deposit(None).0,
            VAULT_STATE_RESERVE.as_yoctonear()
        );
        context("founder.testnet", VAULT_STATE_RESERVE, &[]);
        drop(nomos.create_vault(
            "acme".to_owned(),
            Base64VecU8(br#"{"owner_id":"acme.nomos.euthyna.testnet"}"#.to_vec()),
            None,
        ));
        let receipt = get_created_receipts()
            .into_iter()
            .find(|receipt| receipt.receiver_id == account("acme.nomos.euthyna.testnet"))
            .expect("vault receipt");
        assert!(
            receipt
                .actions
                .iter()
                .any(|action| matches!(action, MockAction::CreateAccount { .. }))
        );
        let uses = receipt
            .actions
            .iter()
            .find(|action| matches!(action, MockAction::UseGlobalContract { .. }))
            .expect("no global contract");
        assert!(
            format!("{uses:?}").contains(&String::from(&Base58CryptoHash::from(
                env::sha256_array(WASM)
            ))),
            "{uses:?}"
        );
        assert!(
            !receipt
                .actions
                .iter()
                .any(|action| matches!(action, MockAction::DeployContract { .. }))
        );
        assert!(receipt.actions.iter().any(|action| matches!(
            action,
            MockAction::FunctionCallWeight { method_name, .. } if method_name == b"new"
        )));
        assert!(!receipt.actions.iter().any(|action| matches!(
            action,
            MockAction::AddKeyWithFullAccess { .. } | MockAction::AddKeyWithFunctionCall { .. }
        )));
    }

    #[test]
    #[should_panic(expected = "ERR_VAULT_DEPOSIT_TOO_LOW")]
    fn refuses_an_underfunded_vault() {
        let mut nomos = published();
        context("founder.testnet", NearToken::from_millinear(99), &[]);
        drop(nomos.create_vault("acme".to_owned(), Base64VecU8(vec![]), None));
    }

    #[test]
    #[should_panic(expected = "ERR_UNKNOWN_VERSION")]
    fn refuses_an_unpublished_version() {
        let mut nomos = published();
        context("founder.testnet", NearToken::from_near(1), &[]);
        drop(nomos.create_vault(
            "acme".to_owned(),
            Base64VecU8(vec![]),
            Some([9u8; 32].into()),
        ));
    }

    #[test]
    #[should_panic(expected = "ERR_VAULT_NAME")]
    fn refuses_an_invalid_name() {
        let mut nomos = published();
        context("founder.testnet", NearToken::from_near(1), &[]);
        drop(nomos.create_vault("Acme".to_owned(), Base64VecU8(vec![]), None));
    }

    #[test]
    fn only_the_owner_sets_the_attester_key_and_only_a_well_formed_one() {
        context("owner.testnet", NearToken::from_near(0), b"");
        let mut nomos = Nomos::new(account("owner.testnet"));
        assert_eq!(nomos.attester_key(), None);
        let key = "ab".repeat(32);
        nomos.set_attester_key(Some(key.clone()));
        assert_eq!(nomos.attester_key(), Some(key.clone()));
        for bad in [
            "ab".repeat(31),
            "AB".repeat(32),
            format!("{}zz", "ab".repeat(31)),
        ] {
            let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let mut other = Nomos::new(account("owner.testnet"));
                other.set_attester_key(Some(bad.clone()));
            }));
            assert!(refused.is_err(), "{bad}");
        }
        nomos.set_attester_key(None);
        assert_eq!(nomos.attester_key(), None);
        context("stranger.testnet", NearToken::from_near(0), b"");
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            nomos.set_attester_key(Some(key.clone()));
        }));
        assert!(refused.is_err());
    }
}
