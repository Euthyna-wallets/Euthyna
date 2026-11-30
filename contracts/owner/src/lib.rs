//! The owner of a company's vault: its people, by their passkeys. No key, no
//! account and no admin of Nia or anyone else has a right here.
//!
//! The account is deployed without access keys and this code has no upgrade:
//! what it is at deployment is what it stays. The vault names it as its owner,
//! so every owner call (queue a rule change, derive a wallet, unpause) goes
//! through `act`, approved by `threshold` distinct passkeys: each with a
//! WebAuthn assertion over the action's challenge, verified here with NEAR's
//! P-256 host function. Anyone may relay the call and pay its gas, Nia
//! included: the relayer cannot change what was approved.
//!
//! The challenge binds this contract, a nonce used once, and the action. The
//! assertion must come from the company's relying party and origin, with the
//! user present and verified.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use near_sdk::json_types::Base64VecU8;
use near_sdk::store::IterableSet;
use near_sdk::{AccountId, Gas, NearToken, PanicOnDefault, Promise, env, near, require};

const DOMAIN: &[u8] = b"nia:owner:v1";
/// User present and user verified, in the authenticator data's flags.
const FLAG_UP: u8 = 0x01;
const FLAG_UV: u8 = 0x04;
const MAX_MEMBERS: u32 = 20;
/// A relying party's id and origin: a DNS name and its https origin.
const MAX_NAME_BYTES: usize = 260;

/// What the members approve.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    /// Calls to the vault, as its owner, with no deposit: one receipt, in
    /// order, all or nothing.
    Vault {
        calls: Vec<Call>,
    },
    AddPasskey {
        public_key: Base64VecU8,
    },
    RemovePasskey {
        public_key: Base64VecU8,
    },
    SetThreshold {
        threshold: u32,
    },
}

/// One call to the vault.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    pub method: String,
    pub args: Base64VecU8,
    pub gas_tgas: u64,
}

/// A WebAuthn assertion, as the browser returns it, with the signature
/// converted from DER to `r || s`.
#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct Assertion {
    /// The passkey's P-256 public key, SEC1 compressed (33 bytes).
    pub public_key: Base64VecU8,
    pub authenticator_data: Base64VecU8,
    /// The exact bytes the browser hashed.
    pub client_data_json: Base64VecU8,
    /// 64 bytes, `r || s`, low-S.
    pub signature: Base64VecU8,
}

#[near(contract_state)]
#[derive(PanicOnDefault)]
pub struct Owner {
    vault: AccountId,
    passkeys: IterableSet<Vec<u8>>,
    threshold: u32,
    nonce: u64,
    rp_id_hash: [u8; 32],
    origin: String,
}

#[near(serializers = [json])]
pub struct OwnerView {
    pub vault: AccountId,
    pub passkeys: Vec<Base64VecU8>,
    pub threshold: u32,
    pub nonce: u64,
    pub rp_id_hash: Base64VecU8,
    pub origin: String,
}

#[near]
impl Owner {
    #[init]
    pub fn new(
        vault: AccountId,
        passkeys: Vec<Base64VecU8>,
        threshold: u32,
        rp_id: String,
        origin: String,
    ) -> Self {
        require!(
            !rp_id.is_empty()
                && rp_id.len() <= MAX_NAME_BYTES
                && origin.starts_with("https://")
                && origin.len() <= MAX_NAME_BYTES,
            "ERR_RELYING_PARTY"
        );
        let mut owner = Self {
            vault,
            passkeys: IterableSet::new(b"p".to_vec()),
            threshold,
            nonce: 0,
            rp_id_hash: env::sha256_array(rp_id.as_bytes()),
            origin,
        };
        for key in passkeys {
            owner.add_passkey(key.0);
        }
        owner.check_members();
        owner
    }

    pub fn get_owner(&self) -> OwnerView {
        OwnerView {
            vault: self.vault.clone(),
            passkeys: self
                .passkeys
                .iter()
                .map(|key| Base64VecU8(key.clone()))
                .collect(),
            threshold: self.threshold,
            nonce: self.nonce,
            rp_id_hash: Base64VecU8(self.rp_id_hash.to_vec()),
            origin: self.origin.clone(),
        }
    }

    /// The challenge a passkey signs to approve `action` at `nonce`.
    pub fn challenge(&self, nonce: u64, action: Action) -> String {
        URL_SAFE_NO_PAD.encode(self.challenge_bytes(nonce, &action))
    }

    /// Runs `action` once `threshold` distinct passkeys approved it. The
    /// caller only relays: who calls changes nothing.
    pub fn act(
        &mut self,
        nonce: u64,
        action: Action,
        assertions: Vec<Assertion>,
    ) -> Option<Promise> {
        require!(nonce == self.nonce, "ERR_NONCE");
        require!(
            assertions.len() <= MAX_MEMBERS as usize,
            "ERR_TOO_MANY_APPROVALS"
        );
        let challenge = URL_SAFE_NO_PAD.encode(self.challenge_bytes(nonce, &action));
        let mut approved: Vec<Vec<u8>> = Vec::new();
        for assertion in &assertions {
            let key = assertion.public_key.0.clone();
            require!(self.passkeys.contains(&key), "ERR_NOT_A_MEMBER");
            require!(!approved.contains(&key), "ERR_DUPLICATE_APPROVAL");
            self.verify(assertion, &challenge);
            approved.push(key);
        }
        require!(
            approved.len() as u32 >= self.threshold,
            "ERR_NOT_ENOUGH_APPROVALS"
        );
        self.nonce += 1;
        env::log_str(&format!("NIA_OWNER_ACTED:{nonce}"));
        self.run(action)
    }

    fn run(&mut self, action: Action) -> Option<Promise> {
        match action {
            Action::Vault { calls } => {
                require!(!calls.is_empty() && calls.len() <= 8, "ERR_CALLS");
                let total: u64 = calls.iter().map(|call| call.gas_tgas).sum();
                require!(
                    calls.iter().all(|call| call.gas_tgas > 0) && total <= 280,
                    "ERR_GAS"
                );
                let mut promise = Promise::new(self.vault.clone());
                for call in calls {
                    promise = promise.function_call(
                        call.method,
                        call.args.0,
                        NearToken::from_yoctonear(0),
                        Gas::from_tgas(call.gas_tgas),
                    );
                }
                Some(promise)
            }
            Action::AddPasskey { public_key } => {
                self.add_passkey(public_key.0);
                self.check_members();
                None
            }
            Action::RemovePasskey { public_key } => {
                require!(self.passkeys.remove(&public_key.0), "ERR_NOT_A_MEMBER");
                self.check_members();
                None
            }
            Action::SetThreshold { threshold } => {
                self.threshold = threshold;
                self.check_members();
                None
            }
        }
    }

    fn add_passkey(&mut self, key: Vec<u8>) {
        require!(
            key.len() == 33 && (key[0] == 2 || key[0] == 3),
            "ERR_PASSKEY_KEY"
        );
        require!(self.passkeys.insert(key), "ERR_DUPLICATE_MEMBER");
    }

    /// Never fewer members than the threshold, never a threshold of zero.
    fn check_members(&self) {
        let members = self.passkeys.len();
        require!(members <= MAX_MEMBERS, "ERR_TOO_MANY_MEMBERS");
        require!(
            self.threshold >= 1 && self.threshold <= members,
            "ERR_THRESHOLD"
        );
    }

    fn challenge_bytes(&self, nonce: u64, action: &Action) -> [u8; 32] {
        let mut message = Vec::new();
        message.extend_from_slice(DOMAIN);
        let account = env::current_account_id();
        message.extend_from_slice(&(account.as_str().len() as u32).to_le_bytes());
        message.extend_from_slice(account.as_bytes());
        message.extend_from_slice(&nonce.to_le_bytes());
        message.extend_from_slice(&borsh::to_vec(action).expect("ERR_ACTION"));
        env::sha256_array(&message)
    }

    fn verify(&self, assertion: &Assertion, challenge: &str) {
        let data = &assertion.authenticator_data.0;
        require!(data.len() >= 37, "ERR_AUTHENTICATOR_DATA");
        require!(data[..32] == self.rp_id_hash, "ERR_RELYING_PARTY");
        require!(
            data[32] & FLAG_UP != 0 && data[32] & FLAG_UV != 0,
            "ERR_USER_NOT_VERIFIED"
        );
        #[derive(serde::Deserialize)]
        #[serde(crate = "near_sdk::serde")]
        struct ClientData {
            #[serde(rename = "type")]
            kind: String,
            challenge: String,
            origin: String,
            #[serde(rename = "crossOrigin", default)]
            cross_origin: bool,
        }
        let client: ClientData = near_sdk::serde_json::from_slice(&assertion.client_data_json.0)
            .unwrap_or_else(|_| env::panic_str("ERR_CLIENT_DATA"));
        require!(client.kind == "webauthn.get", "ERR_CLIENT_DATA");
        require!(client.challenge == challenge, "ERR_CHALLENGE");
        require!(
            client.origin == self.origin && !client.cross_origin,
            "ERR_ORIGIN"
        );
        let signature: [u8; 64] = assertion
            .signature
            .0
            .as_slice()
            .try_into()
            .unwrap_or_else(|_| env::panic_str("ERR_SIGNATURE"));
        let key: [u8; 33] = assertion
            .public_key
            .0
            .as_slice()
            .try_into()
            .unwrap_or_else(|_| env::panic_str("ERR_PASSKEY_KEY"));
        require!(env::p256_signature_is_low_s(&signature), "ERR_SIGNATURE");
        let mut signed = data.clone();
        signed.extend_from_slice(&env::sha256_array(&assertion.client_data_json.0));
        require!(
            env::p256_verify(&signature, &env::sha256_array(&signed), &key),
            "ERR_SIGNATURE"
        );
    }
}

#[cfg(test)]
mod tests;
