//! The vault as its own multisig: owners (NEAR keys, EVM or Solana wallets, passkeys: see
//! `signers`) and a threshold.
//!
//! A vault created with `owners` is its own owner (`owner_id` is its account):
//! what only the owner may do (queue a rule change, derive a wallet, unpause,
//! submit DAO transactions, change the owners) runs through `owner_act`, once
//! `threshold` distinct owners signed it. Anyone may relay the call and pay
//! its gas, Euthyna included: the relayer cannot change what was approved.
//!
//! Each owner signs the action's challenge in its wallet's own form (`signers`).
//! The challenge binds the vault, an action id used once, an expiry, the
//! action itself and its text: what the owner's wallet shows, which the vault
//! derives from the action (`owner_action_text`, audit A-04) and checks every
//! signature against, so a console cannot show one action and have another
//! signed.
//!
//! Stored under raw keys (not new struct fields), so the vault's state layout
//! is unchanged: an existing vault moves here by an upgrade, then its owner
//! hands over with `adopt_owners`.
pub use crate::signers::{Approval as OwnerApproval, Signer};
use crate::*;
use near_sdk::borsh::{BorshDeserialize, BorshSerialize};

const DOMAIN: &str = "euthyna:vault-owners:v2";
const KEY_OWNERS: &[u8] = b"own:s";
const KEY_USED: &[u8] = b"own:u:";
const KEY_DELAY: &[u8] = b"own:d";
const KEY_AGENTS: &[u8] = b"own:a";
const VETO_DOMAIN: &str = "euthyna:vault-owner-veto:v2";
/// When agents alone reach the threshold, owner changes wait at least this long, so that a human
/// owner can veto them (`human_veto`).
pub const AGENTS_ALONE_MIN_DELAY_SECONDS: u64 = 72 * 3_600;
/// The longest an owner change may wait.
const MAX_DELAY_SECONDS: u64 = 90 * 86_400;
const MAX_OWNERS: usize = 20;
const MAX_CALLS: usize = 16;
const MAX_CALLS_TGAS: u64 = 250;
/// The callback that frees the action id when its calls failed.
const OWNER_ACT_CALLBACK_GAS: Gas = Gas::from_tgas(10);
/// What owners may run through `owner_act`: the vault's owner-only methods.
/// Never a callback or `migrate`, though a call from the vault itself passes `#[private]`.
const OWNER_METHODS: [&str; 20] = [
    "submit_bitcoin_built_transactions",
    "submit_personal_messages",
    "submit_bitcoin_messages",
    "submit_bitcoin_transactions",
    "submit_known_typed_data",
    "suspend_member",
    "revoke_typed_data",
    "co_sign_held",
    "co_sign",
    "veto_rule_change",
    "submit_typed_data",
    "queue_rule_change",
    "request_wallet",
    "request_solana_wallet",
    "request_near_wallet",
    "pause",
    "unpause",
    "submit_transactions",
    "submit_solana_transactions",
    "submit_near_transactions",
];

/// The owners and how many of them must sign.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq)]
pub struct Owners {
    pub owners: Vec<Signer>,
    pub threshold: u32,
}

/// Which owners are agents (AI agents' keys), as declared by whoever proposed the owners: the vault
/// cannot tell a person's key from an agent's, so this is a declaration the owners approve, not a
/// proof. When the agents alone reach the threshold, the owners must have said so (`agents_alone`),
/// at least one owner is a person, and owner changes wait at least 72 hours.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Default)]
pub struct OwnerAgents {
    pub agents: Vec<Signer>,
    pub agents_alone: bool,
}

/// A call to this vault, as its owner, with no deposit.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq)]
pub struct OwnerCall {
    pub method: String,
    pub args: Base64VecU8,
    pub gas_tgas: u64,
}

/// What the owners approve.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq)]
pub enum OwnerAction {
    /// One receipt, in order, all or nothing.
    Calls { calls: Vec<OwnerCall> },
    /// Replaces the owners and the threshold; behind the owners' delay when there is one.
    SetOwners { owners: Owners },
    /// How long owner changes wait from now on (0: at once), during which the council may veto;
    /// itself behind the current delay.
    SetOwnerDelay { seconds: U64 },
    /// Sets (or, with none, removes) the guardians who may recover the owners; behind the
    /// owners' delay, as any owner change.
    SetRecovery {
        recovery: Option<crate::recovery::RecoverySettings>,
    },
    /// Cancels the recovery waiting for its delay, at once.
    CancelRecovery,
    /// Replaces the owners, the threshold and which owners are agents; behind the owners' delay.
    SetOwnersWithAgents { owners: Owners, agents: OwnerAgents },
}

#[derive(BorshSerialize)]
#[borsh(crate = "near_sdk::borsh")]
struct Challenge<'a> {
    domain: &'a str,
    vault: &'a str,
    action_id: [u8; 32],
    expires_at_ns: u64,
    action: &'a OwnerAction,
    text: &'a str,
}

fn read<T: BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key).map(|bytes| {
        T::try_from_slice(&bytes).unwrap_or_else(|_| env::panic_str("ERR_OWNERS_STATE"))
    })
}

/// Forgets a used action id whose action has expired (purge.rs). Ids used before version 15 carry
/// no expiry and stay.
pub(crate) fn purge_used(action_id: &[u8; 32], now: u64) -> bool {
    let Some(value) = env::storage_read(&used_key(action_id)) else {
        return false;
    };
    let Ok(expiry) = <[u8; 8]>::try_from(value.as_slice()) else {
        return false;
    };
    if now <= u64::from_le_bytes(expiry) {
        return false;
    }
    env::storage_remove(&used_key(action_id));
    true
}

fn used_key(action_id: &[u8; 32]) -> Vec<u8> {
    [KEY_USED, action_id.as_slice()].concat()
}

fn action_id_bytes(action_id: &str) -> [u8; 32] {
    let bytes = hex::decode(action_id).unwrap_or_else(|_| env::panic_str("ERR_ACTION_ID"));
    bytes
        .try_into()
        .unwrap_or_else(|_| env::panic_str("ERR_ACTION_ID"))
}

/// A list of signers as the vault writes them (`ed25519:…`, `evm:0x…`, `solana:…`, `passkey:…`).
fn signer_list(signers: &[Signer], agents: &[Signer]) -> String {
    signers
        .iter()
        .map(|signer| {
            if agents.contains(signer) {
                format!("{signer} (agent)")
            } else {
                signer.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// The owners as one line of text.
pub(crate) fn owners_text(owners: &Owners, agents: &[Signer]) -> String {
    format!(
        "Owners become {}; {} of {} decide",
        signer_list(&owners.owners, agents),
        owners.threshold,
        owners.owners.len()
    )
}

/// What an owner reads and signs for `action` (audit A-04), derived from the action alone: the
/// vault, each change in words (a call: its method and its arguments exactly), the action's id and
/// expiry. Panics when a call's arguments are not text.
pub(crate) fn action_text(
    vault: &str,
    action_id: &[u8; 32],
    expires_at_ns: u64,
    action: &OwnerAction,
) -> String {
    let mut lines = vec![format!("Euthyna vault {vault}")];
    match action {
        OwnerAction::Calls { calls } => {
            for call in calls {
                let args = std::str::from_utf8(&call.args.0)
                    .unwrap_or_else(|_| env::panic_str("ERR_ARGS_NOT_TEXT"));
                // A known EIP-712 message is shown in words, one line each (audit F4).
                if call.method == "submit_known_typed_data" {
                    #[derive(near_sdk::serde::Deserialize)]
                    #[serde(crate = "near_sdk::serde")]
                    struct Known {
                        messages: Vec<crate::typed_roles::KnownTypedData>,
                    }
                    let known: Known = near_sdk::serde_json::from_slice(args.as_bytes())
                        .unwrap_or_else(|_| env::panic_str("ERR_ARGS"));
                    for message in &known.messages {
                        lines.push(crate::typed_roles::known_typed_data_text(message));
                    }
                    continue;
                }
                // A message is shown as its text (EIP-191: version 15; Bitcoin, BIP-322: version 18).
                let bitcoin_message = call.method == "submit_bitcoin_messages";
                if bitcoin_message || call.method == "submit_personal_messages" {
                    #[derive(near_sdk::serde::Deserialize)]
                    #[serde(crate = "near_sdk::serde")]
                    struct Personal {
                        messages: Vec<crate::owner_txs::PersonalMessage>,
                    }
                    let personal: Personal = near_sdk::serde_json::from_slice(args.as_bytes())
                        .unwrap_or_else(|_| env::panic_str("ERR_ARGS"));
                    for message in &personal.messages {
                        lines.push(crate::owner_txs::personal_message_text(
                            message.chain_id,
                            &message.message.0,
                            bitcoin_message,
                        ));
                    }
                    continue;
                }
                // A Bitcoin transaction reads as where each amount goes (version 17).
                if call.method == "submit_bitcoin_transactions" {
                    #[derive(near_sdk::serde::Deserialize)]
                    #[serde(crate = "near_sdk::serde")]
                    struct Bitcoin {
                        transactions: Vec<crate::bitcoin::BitcoinTransactionRequest>,
                    }
                    let bitcoin: Bitcoin = near_sdk::serde_json::from_slice(args.as_bytes())
                        .unwrap_or_else(|_| env::panic_str("ERR_ARGS"));
                    for transaction in &bitcoin.transactions {
                        lines.push(crate::bitcoin::bitcoin_transaction_text(transaction));
                    }
                    continue;
                }
                // One built elsewhere reads as its outputs and what it spends of the account (version 19).
                if call.method == "submit_bitcoin_built_transactions" {
                    #[derive(near_sdk::serde::Deserialize)]
                    #[serde(crate = "near_sdk::serde")]
                    struct Built {
                        transactions: Vec<crate::bitcoin_built::BitcoinBuiltTransaction>,
                    }
                    let built: Built = near_sdk::serde_json::from_slice(args.as_bytes())
                        .unwrap_or_else(|_| env::panic_str("ERR_ARGS"));
                    for transaction in &built.transactions {
                        lines.push(
                            crate::bitcoin_built::built_transaction_text(transaction)
                                .unwrap_or_else(|e| env::panic_str(e)),
                        );
                    }
                    continue;
                }
                lines.push(format!("{} {args}", call.method));
            }
        }
        OwnerAction::SetOwners { owners } => lines.push(owners_text(owners, &[])),
        OwnerAction::SetOwnersWithAgents { owners, agents } => {
            let mut line = owners_text(owners, &agents.agents);
            if agents.agents_alone {
                line.push_str(
                    "; the agents may decide alone (owner changes wait 72 h, a person may veto)",
                );
            }
            lines.push(line);
        }
        OwnerAction::SetOwnerDelay { seconds } => lines.push(if seconds.0 == 0 {
            "Owner changes apply at once".to_owned()
        } else {
            format!("Owner changes wait {} s", seconds.0)
        }),
        OwnerAction::SetRecovery { recovery: None } => {
            lines.push("Remove the guardians: no recovery".to_owned())
        }
        OwnerAction::SetRecovery {
            recovery: Some(recovery),
        } => {
            let names = recovery
                .guardians
                .iter()
                .map(|guardian| match guardian {
                    crate::recovery::Guardian::Key { public_key } => public_key.to_string(),
                    crate::recovery::Guardian::Email { contract, identity } => {
                        format!("the mailbox {identity} (ZK Email, {contract})")
                    }
                })
                .collect::<Vec<_>>();
            lines.push(format!(
                "Guardians: {}; {} of {} may replace the owners after {} s",
                names.join(", "),
                recovery.threshold,
                names.len(),
                recovery.delay_seconds.0
            ));
        }
        OwnerAction::CancelRecovery => {
            lines.push("Cancel the recovery waiting for its delay".to_owned())
        }
    }
    lines.push(format!(
        "Action {}, valid until {expires_at_ns} ns",
        hex::encode(action_id)
    ));
    lines.join("\n")
}

/// What a person owner reads and signs to veto a queued owner change alone.
pub(crate) fn veto_text(vault: &str, queue_id: &QueueId, expires_at_ns: u64) -> String {
    format!(
        "Euthyna vault {vault}\nVeto the queued owner change {}\nValid until {expires_at_ns} ns",
        hex::encode(queue_id)
    )
}

pub(crate) fn validate_owners(owners: &Owners) {
    require!(!owners.owners.is_empty(), "ERR_NO_OWNERS");
    require!(owners.owners.len() <= MAX_OWNERS, "ERR_TOO_MANY_OWNERS");
    for (index, key) in owners.owners.iter().enumerate() {
        require!(!owners.owners[..index].contains(key), "ERR_DUPLICATE_OWNER");
    }
    require!(
        owners.threshold >= 1 && owners.threshold as usize <= owners.owners.len(),
        "ERR_THRESHOLD"
    );
}

pub(crate) fn owner_agents() -> OwnerAgents {
    read(KEY_AGENTS).unwrap_or_default()
}

/// The agents a plain change of owners keeps: those still owners, with the same opt-in.
pub(crate) fn kept_agents(owners: &Owners) -> OwnerAgents {
    let current = owner_agents();
    OwnerAgents {
        agents: current
            .agents
            .into_iter()
            .filter(|agent| owners.owners.contains(agent))
            .collect(),
        agents_alone: current.agents_alone,
    }
}

fn agents_decide_alone(owners: &Owners, agents: &OwnerAgents) -> bool {
    !agents.agents.is_empty() && agents.agents.len() as u32 >= owners.threshold
}

/// Refuses owners whose agents could decide alone without the owners' opt-in, without a person
/// among the owners or without 72 hours for that person to veto; and an agent as a guardian.
pub(crate) fn validate_members(owners: &Owners, agents: &OwnerAgents, delay_seconds: u64) {
    for (index, agent) in agents.agents.iter().enumerate() {
        require!(owners.owners.contains(agent), "ERR_AGENT_NOT_AN_OWNER");
        require!(
            !agents.agents[..index].contains(agent),
            "ERR_DUPLICATE_AGENT"
        );
    }
    if agents_decide_alone(owners, agents) {
        require!(agents.agents_alone, "ERR_AGENTS_ALONE_NOT_ALLOWED");
        require!(
            owners.owners.len() > agents.agents.len(),
            "ERR_NO_HUMAN_OWNER"
        );
        require!(
            delay_seconds >= AGENTS_ALONE_MIN_DELAY_SECONDS,
            "ERR_AGENTS_ALONE_DELAY"
        );
    }
    if let Some(recovery) = crate::recovery::current_settings() {
        crate::recovery::refuse_agent_guardians(&recovery, &agents.agents);
    }
}

pub(crate) fn store_owners(owners: &Owners) {
    store_owners_with_agents(owners, &kept_agents(owners));
}

pub(crate) fn store_owners_with_agents(owners: &Owners, agents: &OwnerAgents) {
    validate_owners(owners);
    validate_members(owners, agents, owner_delay_seconds());
    env::storage_write(KEY_OWNERS, &borsh::to_vec(owners).unwrap());
    if agents.agents.is_empty() && !agents.agents_alone {
        env::storage_remove(KEY_AGENTS);
    } else {
        env::storage_write(KEY_AGENTS, &borsh::to_vec(agents).unwrap());
    }
}

/// Whether the owners' agents alone reach the threshold now.
pub(crate) fn agents_alone_now() -> bool {
    read::<Owners>(KEY_OWNERS).is_some_and(|owners| agents_decide_alone(&owners, &owner_agents()))
}

pub(crate) fn store_delay(seconds: u64) {
    check_delay(seconds);
    env::storage_write(KEY_DELAY, &seconds.to_le_bytes());
    env::log_str(&format!("OMNIROLES_OWNER_DELAY:{seconds}"));
}

fn check_delay(seconds: u64) {
    require!(seconds <= MAX_DELAY_SECONDS, "ERR_OWNER_DELAY");
    require!(
        !agents_alone_now() || seconds >= AGENTS_ALONE_MIN_DELAY_SECONDS,
        "ERR_AGENTS_ALONE_DELAY"
    );
}

pub(crate) fn owner_delay_seconds() -> u64 {
    env::storage_read(KEY_DELAY)
        .map(|bytes| {
            u64::from_le_bytes(
                bytes
                    .try_into()
                    .unwrap_or_else(|_| env::panic_str("ERR_OWNERS_STATE")),
            )
        })
        .unwrap_or(0)
}

#[near]
impl Vault {
    /// The owners, when the vault is its own multisig.
    pub fn get_owners(&self) -> Option<Owners> {
        read(KEY_OWNERS)
    }

    /// What each owner signs to approve `action` (hex): the NEP-413 nonce, the EIP-712 `challenge`,
    /// the Solana text's challenge or the passkey's challenge (as base64url).
    pub fn owner_challenge(
        &self,
        action_id: String,
        expires_at_ns: U64,
        action: OwnerAction,
    ) -> String {
        let id = action_id_bytes(&action_id);
        let vault = env::current_account_id();
        let text = action_text(vault.as_str(), &id, expires_at_ns.0, &action);
        hex::encode(self.challenge(&id, expires_at_ns.0, &action, &text))
    }

    /// The text each owner reads and signs for `action` (audit A-04): the NEP-413 message, the
    /// EIP-712 `action`, the end of the Solana text; a passkey's challenge covers it.
    pub fn owner_action_text(
        &self,
        action_id: String,
        expires_at_ns: U64,
        action: OwnerAction,
    ) -> String {
        action_text(
            env::current_account_id().as_str(),
            &action_id_bytes(&action_id),
            expires_at_ns.0,
            &action,
        )
    }

    /// Whether an owner action id was used.
    pub fn is_owner_action_used(&self, action_id: String) -> bool {
        env::storage_has_key(&used_key(&action_id_bytes(&action_id)))
    }

    /// Runs `action` once `threshold` distinct owners signed it, before it expires, once.
    pub fn owner_act(
        &mut self,
        action_id: String,
        expires_at_ns: U64,
        action: OwnerAction,
        approvals: Vec<OwnerApproval>,
    ) -> Option<Promise> {
        let owners: Owners =
            read(KEY_OWNERS).unwrap_or_else(|| env::panic_str("ERR_NOT_A_MULTISIG"));
        require!(
            self.owner_id == env::current_account_id(),
            "ERR_NOT_A_MULTISIG"
        );
        require!(
            env::block_timestamp() < expires_at_ns.0,
            "ERR_ACTION_EXPIRED"
        );
        let id = action_id_bytes(&action_id);
        require!(!env::storage_has_key(&used_key(&id)), "ERR_ACTION_USED");
        require!(approvals.len() <= MAX_OWNERS, "ERR_TOO_MANY_APPROVALS");
        let vault = env::current_account_id();
        let text = action_text(vault.as_str(), &id, expires_at_ns.0, &action);
        let challenge = self.challenge(&id, expires_at_ns.0, &action, &text);
        let mut approved: Vec<&Signer> = Vec::new();
        for approval in &approvals {
            require!(
                owners.owners.contains(&approval.public_key),
                "ERR_NOT_AN_OWNER"
            );
            require!(
                !approved.contains(&&approval.public_key),
                "ERR_DUPLICATE_APPROVAL"
            );
            approval
                .public_key
                .verify_text(approval, &text, challenge, vault.as_str());
            approved.push(&approval.public_key);
        }
        require!(
            approved.len() as u32 >= required_approvals(&action, owners.threshold),
            "ERR_NOT_ENOUGH_APPROVALS"
        );
        if let OwnerAction::Calls { calls } = &action
            && calls
                .iter()
                .any(|call| COSIGN_METHODS.contains(&call.method.as_str()))
        {
            let agents = owner_agents().agents;
            require!(
                approved.iter().any(|key| !agents.contains(key)),
                "ERR_COSIGN_BY_A_PERSON"
            );
        }
        // With its expiry, so that the id can be forgotten once it could not be used anyway.
        env::storage_write(&used_key(&id), &expires_at_ns.0.to_le_bytes());
        env::log_str(&format!("OMNIROLES_OWNERS_ACTED:{action_id}"));
        match action {
            OwnerAction::Calls { calls } => {
                require!(!calls.is_empty() && calls.len() <= MAX_CALLS, "ERR_CALLS");
                let total: u64 = calls.iter().map(|call| call.gas_tgas).sum();
                require!(
                    calls.iter().all(|call| call.gas_tgas > 0) && total <= MAX_CALLS_TGAS,
                    "ERR_GAS"
                );
                let mut promise = Promise::new(env::current_account_id());
                for call in calls {
                    require!(
                        OWNER_METHODS.contains(&call.method.as_str()),
                        "ERR_OWNER_METHOD"
                    );
                    promise = promise.function_call(
                        call.method,
                        call.args.0,
                        NearToken::from_yoctonear(0),
                        Gas::from_tgas(call.gas_tgas),
                    );
                }
                // The id is used now, so the same approvals cannot run twice while the calls are in
                // flight; it is freed if they fail, so that the owners' approvals can be sent again.
                Some(
                    promise.then(
                        Promise::new(env::current_account_id()).function_call(
                            "on_owner_act".to_owned(),
                            near_sdk::serde_json::to_vec(
                                &near_sdk::serde_json::json!({ "action_id": action_id }),
                            )
                            .unwrap(),
                            NearToken::from_yoctonear(0),
                            OWNER_ACT_CALLBACK_GAS,
                        ),
                    ),
                )
            }
            OwnerAction::SetOwners { owners } => {
                validate_owners(&owners);
                validate_members(&owners, &kept_agents(&owners), owner_delay_seconds());
                self.owner_change(RuleChange::SetOwners { owners });
                None
            }
            OwnerAction::SetOwnersWithAgents { owners, agents } => {
                validate_owners(&owners);
                validate_members(&owners, &agents, owner_delay_seconds());
                self.owner_change(RuleChange::SetOwnersWithAgents { owners, agents });
                None
            }
            OwnerAction::SetOwnerDelay { seconds } => {
                check_delay(seconds.0);
                self.owner_change(RuleChange::SetOwnerDelay { seconds });
                None
            }
            OwnerAction::SetRecovery { recovery } => {
                if let Some(recovery) = &recovery {
                    crate::recovery::validate_settings(recovery);
                    crate::recovery::refuse_agent_guardians(recovery, &owner_agents().agents);
                }
                self.owner_change(RuleChange::SetRecovery { recovery });
                None
            }
            OwnerAction::CancelRecovery => {
                self.cancel_recovery();
                None
            }
        }
    }

    /// Which owners are agents (declared), and whether the owners let them decide alone.
    pub fn get_owner_agents(&self) -> OwnerAgents {
        owner_agents()
    }

    /// What a person owner signs to veto a queued owner change (hex): see `human_veto`.
    pub fn owner_veto_challenge(&self, queue_id: QueueId, expires_at_ns: U64) -> String {
        hex::encode(veto_challenge(&queue_id, expires_at_ns.0))
    }

    /// The text a person owner reads and signs to veto a queued owner change (audit A-04).
    pub fn owner_veto_text(&self, queue_id: QueueId, expires_at_ns: U64) -> String {
        veto_text(
            env::current_account_id().as_str(),
            &queue_id,
            expires_at_ns.0,
        )
    }

    /// While the agents alone reach the threshold, any one owner who is a person vetoes a change
    /// of the owners, their delay, the guardians or the code (an upgrade) waiting for its delay,
    /// by its own signature.
    pub fn human_veto(&mut self, queue_id: QueueId, expires_at_ns: U64, approval: OwnerApproval) {
        let owners: Owners =
            read(KEY_OWNERS).unwrap_or_else(|| env::panic_str("ERR_NOT_A_MULTISIG"));
        require!(
            self.owner_id == env::current_account_id(),
            "ERR_NOT_A_MULTISIG"
        );
        require!(agents_alone_now(), "ERR_AGENTS_NOT_ALONE");
        require!(
            env::block_timestamp() < expires_at_ns.0,
            "ERR_ACTION_EXPIRED"
        );
        require!(
            owners.owners.contains(&approval.public_key),
            "ERR_NOT_AN_OWNER"
        );
        require!(
            !owner_agents().agents.contains(&approval.public_key),
            "ERR_AGENT_CANNOT_VETO"
        );
        let vault = env::current_account_id();
        approval.public_key.verify_text(
            &approval,
            &veto_text(vault.as_str(), &queue_id, expires_at_ns.0),
            veto_challenge(&queue_id, expires_at_ns.0),
            vault.as_str(),
        );
        let mut entry = self
            .rule_changes
            .get(&queue_id)
            .cloned()
            .unwrap_or_else(|| env::panic_str("ERR_RULE_CHANGE_NOT_FOUND"));
        require!(
            entry.state == RuleChangeState::Queued,
            "ERR_RULE_NOT_QUEUED"
        );
        require!(
            entry.proposed_by == vault
                && matches!(
                    entry.change,
                    RuleChange::SetOwners { .. }
                        | RuleChange::SetOwnersWithAgents { .. }
                        | RuleChange::SetOwnerDelay { .. }
                        | RuleChange::SetRecovery { .. }
                        | RuleChange::Upgrade { .. }
                ),
            "ERR_NOT_AN_OWNER_CHANGE"
        );
        entry.state = RuleChangeState::Vetoed;
        entry.vetoed_by = Some(vault);
        self.rule_changes.insert(queue_id, entry);
        env::log_str(&format!(
            "OMNIROLES_OWNER_VETO:{}:{}",
            hex::encode(queue_id),
            approval.public_key
        ));
    }

    /// How long a change to the owners waits, in seconds (0: at once).
    pub fn get_owner_delay(&self) -> U64 {
        U64(owner_delay_seconds())
    }

    /// After an action's calls: frees its id when they failed (nothing of them was kept).
    #[private]
    pub fn on_owner_act(&mut self, action_id: String) -> bool {
        // The result itself is not read: only whether the calls succeeded.
        let ok = !matches!(env::promise_result_checked(0, 0), Err(PromiseError::Failed));
        if !ok {
            env::storage_remove(&used_key(&action_id_bytes(&action_id)));
            env::log_str(&format!("OMNIROLES_OWNERS_ACT_FAILED:{action_id}"));
        }
        ok
    }

    /// The current owner (a DAO) hands the vault over to `owners`: the vault becomes its own multisig.
    pub fn adopt_owners(&mut self, owners: Owners) {
        self.assert_owner();
        require!(
            self.owner_id != env::current_account_id(),
            "ERR_ALREADY_A_MULTISIG"
        );
        store_owners(&owners);
        self.owner_id = env::current_account_id();
        env::log_str("OMNIROLES_OWNERS_SET");
    }
}

impl Vault {
    /// At once without a delay; else queued like a rule, behind the owners' delay, under the
    /// council's veto, and run by `execute_rule_change` once due.
    fn owner_change(&mut self, change: RuleChange) {
        let delay = owner_delay_seconds();
        if delay == 0 {
            self.apply_rule_change(change, env::block_timestamp());
        } else {
            self.enqueue_rule_change_after(
                change,
                env::current_account_id(),
                delay.saturating_mul(1_000_000_000),
            );
        }
    }

    fn challenge(
        &self,
        action_id: &[u8; 32],
        expires_at_ns: u64,
        action: &OwnerAction,
        text: &str,
    ) -> [u8; 32] {
        let vault = env::current_account_id();
        env::sha256_array(
            borsh::to_vec(&Challenge {
                domain: DOMAIN,
                vault: vault.as_str(),
                action_id: *action_id,
                expires_at_ns,
                action,
                text,
            })
            .unwrap(),
        )
    }
}

#[derive(BorshSerialize)]
#[borsh(crate = "near_sdk::borsh")]
struct VetoChallenge<'a> {
    domain: &'a str,
    vault: &'a str,
    queue_id: QueueId,
    expires_at_ns: u64,
    text: &'a str,
}

fn veto_challenge(queue_id: &QueueId, expires_at_ns: u64) -> [u8; 32] {
    let vault = env::current_account_id();
    env::sha256_array(
        borsh::to_vec(&VetoChallenge {
            domain: VETO_DOMAIN,
            vault: vault.as_str(),
            queue_id: *queue_id,
            expires_at_ns,
            text: &veto_text(vault.as_str(), queue_id, expires_at_ns),
        })
        .unwrap(),
    )
}

/// What one owner may do alone: take powers away (suspend an agent, revoke its signatures), or
/// co-sign an agent's operation held for a co-signature.
/// A co-signature is one person's second look (as a member of a co-signer role): one owner who is a
/// person, never an agent owner.
const ONE_OWNER_METHODS: [&str; 4] = [
    "suspend_member",
    "revoke_typed_data",
    "co_sign_held",
    "co_sign",
];
const COSIGN_METHODS: [&str; 2] = ["co_sign_held", "co_sign"];

/// How many owners an action needs: one owner suspends a member at once (a suspension only takes
/// powers away; giving them back needs the threshold and the rule delay), the threshold otherwise.
pub(crate) fn required_approvals(action: &OwnerAction, threshold: u32) -> u32 {
    match action {
        OwnerAction::Calls { calls }
            if !calls.is_empty()
                && calls
                    .iter()
                    .all(|call| ONE_OWNER_METHODS.contains(&call.method.as_str())) =>
        {
            1
        }
        _ => threshold,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_owner_suspends_a_member_the_threshold_does_the_rest() {
        let call = |method: &str| OwnerCall {
            method: method.into(),
            args: Base64VecU8(vec![]),
            gas_tgas: 10,
        };
        let suspend = OwnerAction::Calls {
            calls: vec![call("suspend_member"), call("suspend_member")],
        };
        let mixed = OwnerAction::Calls {
            calls: vec![call("suspend_member"), call("unpause")],
        };
        assert_eq!(required_approvals(&suspend, 3), 1);
        assert_eq!(required_approvals(&mixed, 3), 3);
        let revoke = OwnerAction::Calls {
            calls: vec![call("suspend_member"), call("revoke_typed_data")],
        };
        assert_eq!(required_approvals(&revoke, 3), 1);
        assert_eq!(
            required_approvals(&OwnerAction::Calls { calls: vec![] }, 2),
            2
        );
    }
    use crate::signers::nep413_hash;
    use ed25519_dalek::{Signer, SigningKey};
    use near_sdk::{test_utils::VMContextBuilder, testing_env};

    const VAULT: &str = "acme.euthyna-vaults.testnet";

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
    fn vault(owner_id: &str, owners: Option<Owners>) -> Vault {
        near_sdk::mock::with_mocked_blockchain(|b| {
            b.take_storage();
        });
        context("euthyna-vaults.testnet", 1);
        Vault::new(
            "acme".into(),
            owner_id.parse().unwrap(),
            "mpc.testnet".parse().unwrap(),
            1,
            1,
            1_000_000_000,
            10,
            100,
            vec!["council.testnet".parse().unwrap()],
            None,
            owners,
        )
    }
    fn owners(keys: &[&SigningKey], threshold: u32) -> Owners {
        Owners {
            owners: keys.iter().map(|key| public(key)).collect(),
            threshold,
        }
    }
    const ID: &str = "0101010101010101010101010101010101010101010101010101010101010101";
    /// What an owner's wallet does: sign the NEP-413 message whose nonce is the challenge.
    fn approve(
        v: &Vault,
        key: &SigningKey,
        id: &str,
        expires: u64,
        action: &OwnerAction,
        recipient: &str,
    ) -> OwnerApproval {
        let challenge: [u8; 32] =
            hex::decode(v.owner_challenge(id.into(), U64(expires), action.clone()))
                .unwrap()
                .try_into()
                .unwrap();
        let message = v.owner_action_text(id.into(), U64(expires), action.clone());
        let signature = key.sign(&nep413_hash(&message, challenge, recipient));
        OwnerApproval {
            public_key: public(key),
            message,
            signature: Base64VecU8(signature.to_bytes().to_vec()),
            authenticator_data: None,
            client_data_json: None,
        }
    }
    fn queue() -> OwnerAction {
        OwnerAction::Calls {
            calls: vec![OwnerCall {
                method: "queue_rule_change".into(),
                args: Base64VecU8(br#"{"change":{"RemoveRole":{"role":"x"}}}"#.to_vec()),
                gas_tgas: 20,
            }],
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
    fn a_threshold_of_owners_runs_an_action_once() {
        let (a, b, c) = (key(1), key(2), key(3));
        let mut v = vault(VAULT, Some(owners(&[&a, &b, &c], 2)));
        assert_eq!(v.owner_id(), VAULT.parse::<AccountId>().unwrap());
        let action = queue();
        let approvals = vec![
            approve(&v, &a, ID, 50, &action, VAULT),
            approve(&v, &c, ID, 50, &action, VAULT),
        ];
        // Anyone relays: the relayer is no owner.
        context("relayer.testnet", 10);
        assert!(
            v.owner_act(ID.into(), U64(50), action.clone(), approvals.clone())
                .is_some()
        );
        assert!(v.is_owner_action_used(ID.into()));
        let mut again = v;
        panics(
            move || {
                again.owner_act(ID.into(), U64(50), queue(), approvals);
            },
            "ERR_ACTION_USED",
        );
    }

    #[test]
    fn the_vault_writes_what_the_owners_read_and_checks_it_audit_a04() {
        let (a, b, attacker) = (key(1), key(2), key(9));
        let v = vault(VAULT, Some(owners(&[&a, &b], 1)));
        // The text names the vault, each change from the action itself, its id and expiry.
        let take = OwnerAction::SetOwners {
            owners: owners(&[&attacker], 1),
        };
        let text = v.owner_action_text(ID.into(), U64(50), take.clone());
        assert_eq!(
            text,
            format!(
                "Euthyna vault {VAULT}\nOwners become {}; 1 of 1 decide\nAction {ID}, valid until 50 ns",
                public(&attacker)
            )
        );
        assert_eq!(
            v.owner_action_text(ID.into(), U64(50), queue()),
            format!(
                "Euthyna vault {VAULT}\nqueue_rule_change {{\"change\":{{\"RemoveRole\":{{\"role\":\"x\"}}}}}}\nAction {ID}, valid until 50 ns"
            )
        );
        // A console shows "Pause the agents" and has the owner sign that text for a change of owners:
        // with the text it is refused as such, without it the signature does not match.
        let challenge: [u8; 32] = hex::decode(v.owner_challenge(ID.into(), U64(50), take.clone()))
            .unwrap()
            .try_into()
            .unwrap();
        let shown = "Pause the agents".to_string();
        let lying = OwnerApproval {
            public_key: public(&a),
            message: shown.clone(),
            signature: Base64VecU8(
                a.sign(&nep413_hash(&shown, challenge, VAULT))
                    .to_bytes()
                    .to_vec(),
            ),
            authenticator_data: None,
            client_data_json: None,
        };
        let run = |approval: OwnerApproval, error: &str| {
            let mut v = vault(VAULT, Some(owners(&[&a, &b], 1)));
            context("relayer.testnet", 10);
            let take = take.clone();
            panics(
                move || {
                    v.owner_act(ID.into(), U64(50), take, vec![approval]);
                },
                error,
            );
        };
        run(lying.clone(), "ERR_TEXT");
        let mut bare = lying;
        bare.message.clear();
        run(bare, "ERR_SIGNATURE");
        // Arguments that are not text cannot be read, so they are not signed.
        let opaque = OwnerAction::Calls {
            calls: vec![OwnerCall {
                method: "unpause".into(),
                args: Base64VecU8(vec![0xff, 0xfe]),
                gas_tgas: 10,
            }],
        };
        panics(
            move || {
                v.owner_action_text(ID.into(), U64(50), opaque);
            },
            "ERR_ARGS_NOT_TEXT",
        );
    }

    /// The SDK derives the same texts and challenges (packages/sdk/src/owner-actions.test.ts).
    #[test]
    fn texts_and_challenges_the_sdk_derives_too() {
        let v = vault(VAULT, Some(owners(&[&key(1)], 1)));
        let fixture = "acmemsmx3xnz4a.euthyna-accounts.testnet";
        testing_env!(
            VMContextBuilder::new()
                .current_account_id(fixture.parse().unwrap())
                .build()
        );
        let id = "ab".repeat(32);
        let expires = U64(1_800_000_000_000_000_000);
        let set_owners = OwnerAction::SetOwners {
            owners: Owners {
                owners: vec![
                    crate::signers::Signer::parse(
                        "ed25519:BKLYnvXBWDBGzN3mQu9c5sw8EnepES7hMPsehSTSKArR",
                    )
                    .unwrap(),
                    crate::signers::Signer::parse("evm:0x00000000000000000000000000000000000000aa")
                        .unwrap(),
                ],
                threshold: 2,
            },
        };
        let calls = OwnerAction::Calls {
            calls: vec![OwnerCall {
                method: "request_wallet".into(),
                args: Base64VecU8(br#"{"chain_id":84532}"#.to_vec()),
                gas_tgas: 60,
            }],
        };
        let mut seen = Vec::new();
        for action in [set_owners, calls] {
            seen.push(v.owner_action_text(id.clone(), expires, action.clone()));
            seen.push(v.owner_challenge(id.clone(), expires, action));
        }
        seen.push(v.owner_veto_text([7; 32], expires));
        seen.push(v.owner_veto_challenge([7; 32], expires));
        let head = format!("Euthyna vault {fixture}\n");
        let tail = format!("\nAction {id}, valid until 1800000000000000000 ns");
        assert_eq!(
            seen,
            vec![
                format!(
                    "{head}Owners become ed25519:BKLYnvXBWDBGzN3mQu9c5sw8EnepES7hMPsehSTSKArR, evm:0x00000000000000000000000000000000000000aa; 2 of 2 decide{tail}"
                ),
                "1c5039336ef8b1c897decf50df1e89b316f48d9782ff820a10d3bdd1a09cfea2".to_owned(),
                format!("{head}request_wallet {{\"chain_id\":84532}}{tail}"),
                "9d567527a75a0c7faa405265d756589dbf0af1c59e2fd0df431d925624fd79d2".to_owned(),
                format!(
                    "{head}Veto the queued owner change {}\nValid until 1800000000000000000 ns",
                    "07".repeat(32)
                ),
                "91b89bd3d0dd90ba7b843c540ab984d3623946a7a3cf49390f0f7919d71123ac".to_owned(),
            ]
        );
    }

    #[test]
    fn refuses_what_the_owners_did_not_sign() {
        let (a, b, outsider) = (key(1), key(2), key(9));
        let v = vault(VAULT, Some(owners(&[&a, &b], 2)));
        let action = queue();
        // Sent without their text (the vault's own is what they signed): an approval for another
        // action then fails on its signature.
        let bare = |mut approval: OwnerApproval| {
            approval.message.clear();
            approval
        };
        let ok_a = bare(approve(&v, &a, ID, 50, &action, VAULT));
        let ok_b = bare(approve(&v, &b, ID, 50, &action, VAULT));
        let run = |approvals: Vec<OwnerApproval>,
                   action: OwnerAction,
                   expires: u64,
                   now: u64,
                   error: &str| {
            let mut v = vault(VAULT, Some(owners(&[&a, &b], 2)));
            context("relayer.testnet", now);
            panics(
                move || {
                    v.owner_act(ID.into(), U64(expires), action, approvals);
                },
                error,
            );
        };
        run(
            vec![ok_a.clone()],
            action.clone(),
            50,
            10,
            "ERR_NOT_ENOUGH_APPROVALS",
        );
        run(
            vec![ok_a.clone(), ok_a.clone()],
            action.clone(),
            50,
            10,
            "ERR_DUPLICATE_APPROVAL",
        );
        run(
            vec![ok_a.clone(), approve(&v, &outsider, ID, 50, &action, VAULT)],
            action.clone(),
            50,
            10,
            "ERR_NOT_AN_OWNER",
        );
        // Another action, another expiry or another vault as recipient: the signatures no longer match.
        let other = OwnerAction::Calls {
            calls: vec![OwnerCall {
                method: "unpause".into(),
                args: Base64VecU8(b"{}".to_vec()),
                gas_tgas: 10,
            }],
        };
        run(
            vec![ok_a.clone(), ok_b.clone()],
            other,
            50,
            10,
            "ERR_SIGNATURE",
        );
        run(
            vec![ok_a.clone(), ok_b.clone()],
            action.clone(),
            60,
            10,
            "ERR_SIGNATURE",
        );
        run(
            vec![
                ok_a.clone(),
                bare(approve(&v, &b, ID, 50, &action, "other.testnet")),
            ],
            action.clone(),
            50,
            10,
            "ERR_SIGNATURE",
        );
        let mut changed = ok_b.clone();
        changed.message = "Approve something else".into();
        run(
            vec![ok_a.clone(), changed],
            action.clone(),
            50,
            10,
            "ERR_TEXT",
        );
        run(
            vec![ok_a.clone(), ok_b.clone()],
            action.clone(),
            50,
            50,
            "ERR_ACTION_EXPIRED",
        );
        // Never a callback or `migrate`, though the vault calling itself passes #[private].
        let migrate = OwnerAction::Calls {
            calls: vec![OwnerCall {
                method: "migrate".into(),
                args: Base64VecU8(b"{}".to_vec()),
                gas_tgas: 10,
            }],
        };
        run(
            vec![
                approve(&v, &a, ID, 50, &migrate, VAULT),
                approve(&v, &b, ID, 50, &migrate, VAULT),
            ],
            migrate,
            50,
            10,
            "ERR_OWNER_METHOD",
        );
    }

    #[test]
    fn owners_change_the_owners_never_below_one_or_their_threshold() {
        let (a, b, c) = (key(1), key(2), key(3));
        let mut v = vault(VAULT, Some(owners(&[&a, &b], 2)));
        let set = OwnerAction::SetOwners {
            owners: owners(&[&a, &c], 1),
        };
        let approvals = vec![
            approve(&v, &a, ID, 50, &set, VAULT),
            approve(&v, &b, ID, 50, &set, VAULT),
        ];
        context("relayer.testnet", 10);
        assert!(v.owner_act(ID.into(), U64(50), set, approvals).is_none());
        assert_eq!(v.get_owners(), Some(owners(&[&a, &c], 1)));
        let id2 = "0202020202020202020202020202020202020202020202020202020202020202";
        let bad = OwnerAction::SetOwners {
            owners: owners(&[&a], 2),
        };
        let approvals = vec![approve(&v, &a, id2, 50, &bad, VAULT)];
        panics(
            move || {
                v.owner_act(id2.into(), U64(50), bad, approvals);
            },
            "ERR_THRESHOLD",
        );
    }

    #[test]
    fn a_dao_owned_vault_hands_over_to_owners_and_init_refuses_another_owner() {
        let a = key(1);
        let mut v = vault("dao.sputnikv2.testnet", None);
        assert_eq!(v.get_owners(), None);
        context("stranger.testnet", 1);
        let mut stranger = vault("dao.sputnikv2.testnet", None);
        context("stranger.testnet", 1);
        panics(
            move || stranger.adopt_owners(owners(&[&a], 1)),
            "ERR_OWNER_ONLY",
        );
        context("dao.sputnikv2.testnet", 1);
        v.adopt_owners(owners(&[&key(1)], 1));
        assert_eq!(v.owner_id(), VAULT.parse::<AccountId>().unwrap());
        // The DAO is no longer the owner.
        context("dao.sputnikv2.testnet", 1);
        panics(
            move || {
                let _ = v.request_wallet(84532);
            },
            "ERR_OWNER_ONLY",
        );
        panics(
            || {
                vault("dao.sputnikv2.testnet", Some(owners(&[&key(1)], 1)));
            },
            "ERR_OWNER_IS_THE_VAULT",
        );
    }

    #[test]
    fn with_a_delay_owner_changes_wait_and_the_council_may_veto() {
        let (a, b, c) = (key(1), key(2), key(3));
        let mut v = vault(VAULT, Some(owners(&[&a, &b], 1)));
        assert_eq!(v.get_owner_delay(), U64(0));
        // Setting the delay waits for the current one: none, so at once.
        let delay = OwnerAction::SetOwnerDelay {
            seconds: U64(3_600),
        };
        let approvals = vec![approve(&v, &a, ID, 50, &delay, VAULT)];
        context("relayer.testnet", 10);
        v.owner_act(ID.into(), U64(50), delay, approvals);
        assert_eq!(v.get_owner_delay(), U64(3_600));
        // Now a change of owners is queued, not applied.
        let id2 = "0202020202020202020202020202020202020202020202020202020202020202";
        let set = OwnerAction::SetOwners {
            owners: owners(&[&c], 1),
        };
        let approvals = vec![approve(&v, &a, id2, 50, &set, VAULT)];
        context("relayer.testnet", 20);
        v.owner_act(id2.into(), U64(50), set, approvals);
        assert_eq!(v.get_owners(), Some(owners(&[&a, &b], 1)));
        let queued = v.list_rule_changes(None, Some(1))[0].clone();
        assert!(matches!(queued.change, RuleChange::SetOwners { .. }));
        assert_eq!(queued.execute_after_ns.0, 20 + 3_600 * 1_000_000_000);
        assert_eq!(queued.proposed_by, VAULT.parse::<AccountId>().unwrap());
        // On time, anyone runs it.
        let id = queued.queue_id;
        context("anyone.testnet", 20 + 3_600 * 1_000_000_000);
        let _ = v.execute_rule_change(id);
        assert_eq!(v.get_owners(), Some(owners(&[&c], 1)));
    }

    #[test]
    fn the_council_vetoes_a_queued_owner_change_and_no_one_queues_one_directly() {
        let (a, c) = (key(1), key(3));
        let mut v = vault(VAULT, Some(owners(&[&a], 1)));
        let delay = OwnerAction::SetOwnerDelay {
            seconds: U64(3_600),
        };
        let approvals = vec![approve(&v, &a, ID, 50, &delay, VAULT)];
        context("relayer.testnet", 10);
        v.owner_act(ID.into(), U64(50), delay, approvals);
        let id2 = "0202020202020202020202020202020202020202020202020202020202020202";
        let set = OwnerAction::SetOwners {
            owners: owners(&[&c], 1),
        };
        let approvals = vec![approve(&v, &a, id2, 50, &set, VAULT)];
        v.owner_act(id2.into(), U64(50), set, approvals);
        let queued = v.list_rule_changes(None, Some(1))[0].clone();
        context("council.testnet", 11);
        v.veto_rule_change(queued.queue_id);
        context("anyone.testnet", 10 + 3_600 * 1_000_000_000);
        let id = queued.queue_id;
        let mut vetoed = v;
        panics(
            move || {
                let _ = vetoed.execute_rule_change(id);
            },
            "",
        );
        // queue_rule_change never takes an owner change, even from the vault's owner.
        let mut direct = vault(VAULT, Some(owners(&[&a], 1)));
        context(VAULT, 1);
        panics(
            move || {
                direct.queue_rule_change(RuleChange::SetOwners {
                    owners: owners(&[&c], 1),
                });
            },
            "ERR_OWNER_CHANGE_BY_OWNER_ACT",
        );
    }
}
