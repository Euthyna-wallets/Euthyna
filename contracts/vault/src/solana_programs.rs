//! Solana protocols: agents call Solana programs from the company wallet,
//! within permissions named by program and instruction, with rules on the
//! accounts each instruction names (by index) and on fields of its data.
//!
//! The vault builds the whole message itself (legacy format): the company
//! wallet is the fee payer and the only signer, every instruction must match a
//! permission of the role, and nothing else is in it. Address lookup tables
//! (v0 messages) are not supported: every account is in the message, so the
//! vault sees and checks each one. A route too large for a legacy message is
//! refused (`ERR_SOLANA_TX_TOO_LARGE`).
//!
//! Signing and settlement are those of Solana transfers: MPC signs the exact
//! message, and an MPC attestation that it succeeded at `Finalized` settles it.
use crate::solana::{self, SolanaAddress};
use crate::*;
use near_sdk::borsh::{BorshDeserialize, BorshSerialize};

const KEY_PERMISSIONS: &[u8] = b"solp:p:";
const KEY_OPERATION: &[u8] = b"solp:o:";
const MAX_PERMISSIONS: usize = 32;
const MAX_INSTRUCTIONS: usize = 8;
const MAX_ACCOUNTS_PER_INSTRUCTION: usize = 32;
const MAX_DATA: usize = 1024;
const MAX_RULES: usize = 32;
const MAX_ONE_OF: usize = 32;
/// Legacy message keys are indexed by one byte, and a transaction is at most 1232 bytes.
const MAX_KEYS: usize = 64;
/// 1232 bytes a transaction, less one signature (64) and its count (1).
const MAX_MESSAGE: usize = 1232 - 65;

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct SolAccountMeta {
    pub pubkey: SolanaAddress,
    pub is_signer: bool,
    pub is_writable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct SolInstruction {
    pub program: SolanaAddress,
    pub accounts: Vec<SolAccountMeta>,
    pub data: Base64VecU8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
#[serde(tag = "is", content = "value", rename_all = "snake_case")]
pub enum AccountIs {
    /// This address.
    Address(SolanaAddress),
    /// One of these addresses.
    OneOf(Vec<SolanaAddress>),
    /// The company wallet itself.
    Vault,
    /// The company wallet's associated token account for this mint (classic SPL program).
    VaultTokenAccount(SolanaAddress),
    /// The company wallet's associated token account for this mint under Token-2022.
    VaultToken2022Account(SolanaAddress),
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct AccountRule {
    /// The position in the instruction's account list.
    pub index: u8,
    pub is: AccountIs,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
#[serde(rename_all = "snake_case")]
pub enum Field {
    U8,
    U16Le,
    U32Le,
    U64Le,
    /// 32 bytes: an address in the data.
    Address,
}

impl Field {
    fn len(self) -> usize {
        match self {
            Field::U8 => 1,
            Field::U16Le => 2,
            Field::U32Le => 4,
            Field::U64Le => 8,
            Field::Address => 32,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
#[serde(tag = "op", content = "value", rename_all = "snake_case")]
pub enum DataCheck {
    /// The field's bytes are exactly these (for an integer: its little-endian bytes).
    Eq(Base64VecU8),
    Lte(U64),
    Gte(U64),
    /// An address field that is the company wallet.
    IsVault,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct DataRule {
    pub offset: u16,
    pub field: Field,
    pub check: DataCheck,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct SolanaCharge {
    pub allowance: AllowanceKey,
    /// The offset of a little-endian u64 in the data: the amount charged.
    pub offset: u16,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct SolanaProgramPermission {
    pub program: SolanaAddress,
    /// The first bytes of the data: the instruction (Anchor: 8 bytes, SPL programs: 1).
    pub discriminator: Base64VecU8,
    /// Exact data length, when the instruction has one.
    pub data_len: Option<u16>,
    /// Exact number of accounts, when the instruction has one.
    pub account_count: Option<u8>,
    pub accounts: Vec<AccountRule>,
    /// Account positions that may be writable; others must be read-only. None: any.
    pub writable: Option<Vec<u8>>,
    pub data: Vec<DataRule>,
    pub charge: Option<SolanaCharge>,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct SolanaProgramRequest {
    pub instructions: Vec<SolInstruction>,
    /// Untrusted liveness hint: a stale one only makes the transaction expire.
    pub recent_blockhash: [u8; 32],
    pub reference: String,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct SolanaProgramOperation {
    pub op_id: OperationId,
    pub member: AccountId,
    pub role: String,
    pub consumptions: Vec<AllowanceConsumption>,
    /// The exact message MPC signs.
    pub message: Vec<u8>,
    pub signature: Option<Vec<u8>>,
    pub signed_transaction: Option<Vec<u8>>,
    pub state: OperationState,
    pub signed_at_ns: U64,
}

fn read<T: BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key)
        .map(|bytes| T::try_from_slice(&bytes).unwrap_or_else(|_| env::panic_str("ERR_SOLP_STATE")))
}
fn write<T: BorshSerialize>(key: &[u8], value: &T) {
    env::storage_write(
        key,
        &borsh::to_vec(value).unwrap_or_else(|_| env::panic_str("ERR_SOLP_STATE")),
    );
}
fn key(prefix: &[u8], suffix: &[u8]) -> Vec<u8> {
    [prefix, suffix].concat()
}
pub(crate) fn permissions_of(role: &str) -> Vec<SolanaProgramPermission> {
    read(&key(KEY_PERMISSIONS, role.as_bytes())).unwrap_or_default()
}
pub(crate) fn set_permissions(role: &str, permissions: Vec<SolanaProgramPermission>) {
    let k = key(KEY_PERMISSIONS, role.as_bytes());
    if permissions.is_empty() {
        env::storage_remove(&k);
    } else {
        write(&k, &permissions);
    }
}

pub(crate) fn validate_permissions(permissions: &[SolanaProgramPermission]) {
    require!(permissions.len() <= MAX_PERMISSIONS, "ERR_SOLP_PERMISSIONS");
    for p in permissions {
        require!(
            !p.discriminator.0.is_empty() && p.discriminator.0.len() <= 32,
            "ERR_SOLP_DISCRIMINATOR"
        );
        require!(
            p.accounts.len() <= MAX_RULES && p.data.len() <= MAX_RULES,
            "ERR_SOLP_RULES"
        );
        for rule in &p.accounts {
            if let AccountIs::OneOf(list) = &rule.is {
                require!(
                    !list.is_empty() && list.len() <= MAX_ONE_OF,
                    "ERR_SOLP_ONE_OF"
                );
            }
        }
        for rule in &p.data {
            let end = usize::from(rule.offset) + rule.field.len();
            require!(end <= MAX_DATA, "ERR_SOLP_OFFSET");
            match &rule.check {
                DataCheck::Eq(bytes) => {
                    require!(bytes.0.len() == rule.field.len(), "ERR_SOLP_EQ_LENGTH")
                }
                DataCheck::IsVault => {
                    require!(rule.field == Field::Address, "ERR_SOLP_IS_VAULT")
                }
                DataCheck::Lte(_) | DataCheck::Gte(_) => {
                    require!(rule.field != Field::Address, "ERR_SOLP_INTEGER")
                }
            }
        }
        if let Some(charge) = &p.charge {
            require!(
                usize::from(charge.offset) + 8 <= MAX_DATA,
                "ERR_SOLP_OFFSET"
            );
        }
    }
}

fn integer(bytes: &[u8]) -> u64 {
    let mut le = [0u8; 8];
    le[..bytes.len()].copy_from_slice(bytes);
    u64::from_le_bytes(le)
}

fn account_matches(is: &AccountIs, account: &SolanaAddress, vault: &SolanaAddress) -> bool {
    match is {
        AccountIs::Address(a) => a == account,
        AccountIs::OneOf(list) => list.contains(account),
        AccountIs::Vault => account == vault,
        AccountIs::VaultTokenAccount(mint) => {
            &solana::associated_token_account_of(vault, mint, solana::TOKEN_PROGRAM) == account
        }
        AccountIs::VaultToken2022Account(mint) => {
            &solana::associated_token_account_of(vault, mint, solana::TOKEN_2022_PROGRAM) == account
        }
    }
}

fn instruction_matches(
    p: &SolanaProgramPermission,
    ix: &SolInstruction,
    vault: &SolanaAddress,
) -> Result<Option<(AllowanceKey, u64)>, &'static str> {
    let data = &ix.data.0;
    if !data.starts_with(&p.discriminator.0) {
        return Err("FunctionNotAllowed");
    }
    if p.data_len.is_some_and(|len| usize::from(len) != data.len()) {
        return Err("parameterNotAllowed");
    }
    if p.account_count
        .is_some_and(|n| usize::from(n) != ix.accounts.len())
    {
        return Err("parameterNotAllowed");
    }
    for rule in &p.accounts {
        let account = ix
            .accounts
            .get(usize::from(rule.index))
            .ok_or("parameterNotAllowed")?;
        if !account_matches(&rule.is, &account.pubkey, vault) {
            return Err("parameterNotAllowed");
        }
    }
    if let Some(writable) = &p.writable {
        for (i, meta) in ix.accounts.iter().enumerate() {
            if meta.is_writable && !writable.iter().any(|w| usize::from(*w) == i) {
                return Err("parameterNotAllowed");
            }
        }
    }
    for rule in &p.data {
        let start = usize::from(rule.offset);
        let field = data
            .get(start..start + rule.field.len())
            .ok_or("parameterNotAllowed")?;
        let ok = match &rule.check {
            DataCheck::Eq(bytes) => field == bytes.0.as_slice(),
            DataCheck::Lte(max) => integer(field) <= max.0,
            DataCheck::Gte(min) => integer(field) >= min.0,
            DataCheck::IsVault => field == vault.as_slice(),
        };
        if !ok {
            return Err("parameterNotAllowed");
        }
    }
    match &p.charge {
        None => Ok(None),
        Some(charge) => {
            let start = usize::from(charge.offset);
            let field = data.get(start..start + 8).ok_or("parameterNotAllowed")?;
            Ok(Some((charge.allowance, integer(field))))
        }
    }
}

/// Every instruction matches a permission of the role: the charges, summed by budget.
pub(crate) fn admit(
    permissions: &[SolanaProgramPermission],
    request: &SolanaProgramRequest,
    vault: &SolanaAddress,
) -> Result<Vec<(AllowanceKey, u128)>, &'static str> {
    if request.instructions.is_empty() || request.instructions.len() > MAX_INSTRUCTIONS {
        return Err("ERR_SOLP_INSTRUCTIONS");
    }
    let mut charges: Vec<(AllowanceKey, u128)> = Vec::new();
    for ix in &request.instructions {
        if ix.accounts.len() > MAX_ACCOUNTS_PER_INSTRUCTION || ix.data.0.len() > MAX_DATA {
            return Err("ERR_SOLP_INSTRUCTION_SIZE");
        }
        // The company wallet is the only signer: MPC signs as nothing else.
        if ix
            .accounts
            .iter()
            .any(|meta| meta.is_signer && meta.pubkey != *vault)
        {
            return Err("ERR_SOLP_OTHER_SIGNER");
        }
        if ix.program == *vault {
            return Err("ERR_SOLP_PROGRAM");
        }
        let candidates: Vec<&SolanaProgramPermission> = permissions
            .iter()
            .filter(|p| p.program == ix.program)
            .collect();
        if candidates.is_empty() {
            return Err("TargetAddressNotAllowed");
        }
        let mut last = "FunctionNotAllowed";
        let mut matched = None;
        for p in candidates {
            match instruction_matches(p, ix, vault) {
                Ok(charge) => {
                    matched = Some(charge);
                    break;
                }
                Err(reason) => {
                    if reason != "FunctionNotAllowed" {
                        last = reason;
                    }
                }
            }
        }
        match matched {
            None => return Err(last),
            Some(None) => {}
            Some(Some((allowance, amount))) => {
                match charges.iter_mut().find(|(k, _)| *k == allowance) {
                    Some((_, total)) => *total = total.saturating_add(u128::from(amount)),
                    None => charges.push((allowance, u128::from(amount))),
                }
            }
        }
    }
    Ok(charges)
}

/// The legacy message: [the wallet (fee payer, signer, writable), writable accounts, read-only
/// accounts and programs]. An account named twice takes the widest access it was given.
pub(crate) fn build_message(
    vault: SolanaAddress,
    request: &SolanaProgramRequest,
) -> Result<Vec<u8>, &'static str> {
    let mut writable: Vec<SolanaAddress> = Vec::new();
    let mut readonly: Vec<SolanaAddress> = Vec::new();
    let mut note = |key: SolanaAddress, w: bool| {
        if key == vault {
            return;
        }
        if w {
            readonly.retain(|k| *k != key);
            if !writable.contains(&key) {
                writable.push(key);
            }
        } else if !writable.contains(&key) && !readonly.contains(&key) {
            readonly.push(key);
        }
    };
    for ix in &request.instructions {
        for meta in &ix.accounts {
            note(meta.pubkey, meta.is_writable);
        }
    }
    for ix in &request.instructions {
        note(ix.program, false);
    }
    let mut keys = vec![vault];
    keys.extend(writable);
    let readonly_count = readonly.len();
    keys.extend(readonly);
    if keys.len() > MAX_KEYS {
        return Err("ERR_SOLANA_TX_TOO_LARGE");
    }
    let index = |key: &SolanaAddress| keys.iter().position(|k| k == key).unwrap() as u8;
    let instructions: Vec<solana::Instruction> = request
        .instructions
        .iter()
        .map(|ix| solana::Instruction {
            program: usize::from(index(&ix.program)),
            accounts: ix.accounts.iter().map(|m| index(&m.pubkey)).collect(),
            data: ix.data.0.clone(),
        })
        .collect();
    let message = solana::message(
        &keys,
        readonly_count,
        request.recent_blockhash,
        &instructions,
    );
    if message.len() > MAX_MESSAGE {
        return Err("ERR_SOLANA_TX_TOO_LARGE");
    }
    Ok(message)
}

fn operation(op_id: &OperationId) -> SolanaProgramOperation {
    read(&key(KEY_OPERATION, op_id)).unwrap_or_else(|| env::panic_str("ERR_OPERATION_NOT_FOUND"))
}
fn store(op: &SolanaProgramOperation) {
    write(&key(KEY_OPERATION, &op.op_id), op);
}

#[allow(dead_code)]
#[ext_contract(ext_solp_self)]
trait ExtSolanaProgramSelf {
    fn on_solana_program_signature(&mut self, op_id: OperationId);
    fn on_solana_program_settled(&mut self, op_id: OperationId, expected_payload_hash: [u8; 32]);
}

// The entry points of this module: built only with `solana` (Cargo.toml, features).
#[cfg(feature = "solana")]
#[near]
impl Vault {
    pub fn get_solana_program_permissions(&self, role: String) -> Vec<SolanaProgramPermission> {
        permissions_of(&role)
    }

    pub fn get_solana_program_operation(
        &self,
        op_id: OperationId,
    ) -> Option<SolanaProgramOperation> {
        read(&key(KEY_OPERATION, &op_id))
    }

    /// Dry run: would `execute_solana_program` accept this from `member`?
    pub fn check_solana_program(
        &self,
        role: String,
        member: AccountId,
        request: SolanaProgramRequest,
    ) -> solana::SolanaCheck {
        match self.solana_program_admitted(&role, &member, &request, env::block_timestamp()) {
            Ok(_) => solana::SolanaCheck {
                allowed: true,
                reason: None,
            },
            Err(reason) => solana::SolanaCheck {
                allowed: false,
                reason: Some(reason.to_owned()),
            },
        }
    }

    /// Agent: checked, charged and signed in one call, like Solana transfers.
    pub fn execute_solana_program(
        &mut self,
        role: String,
        request: SolanaProgramRequest,
    ) -> PromiseOrValue<()> {
        self.assert_not_paused();
        let member = env::predecessor_account_id();
        let now = env::block_timestamp();
        let (charges, message) = self
            .solana_program_admitted(&role, &member, &request, now)
            .unwrap_or_else(|reason| env::panic_str(&format!("ERR_PERMISSION_DENIED:{reason}")));
        let mut consumptions = Vec::new();
        for (allowance, amount) in charges {
            let budget = self
                .allowances
                .get_mut(&allowance)
                .expect("ERR_ALLOWANCE_NOT_FOUND");
            Self::refill_allowance(budget, now);
            require!(
                amount <= budget.balance.0.saturating_sub(budget.reserved.0),
                "ERR_ALLOWANCE_EXCEEDED"
            );
            budget.reserved = U128(budget.reserved.0.saturating_add(amount));
            consumptions.push(AllowanceConsumption {
                key: allowance,
                amount: U128(amount),
                calls_only: false,
            });
        }
        self.reserve_membership_use(&MembershipKey {
            role: role.clone(),
            member: member.clone(),
        });
        let reservations = self.role_reservations.entry(role.clone()).or_insert(0);
        *reservations = reservations.saturating_add(1);
        let reference_key = ReferenceKey {
            role: role.clone(),
            reference: request.reference.clone(),
        };
        require!(
            !self.references.contains_key(&reference_key),
            "ERR_REFERENCE_ALREADY_USED"
        );
        let op_id = self.next_agent_operation_id(&member, 0);
        self.references.insert(reference_key, op_id);
        let gate = self.gate(
            &role,
            crate::holds::VELOCITY_SOLANA,
            crate::holds::value_of(&consumptions),
            now,
        );
        store(&SolanaProgramOperation {
            op_id,
            member: member.clone(),
            role: role.clone(),
            consumptions,
            message: message.clone(),
            signature: None,
            signed_transaction: None,
            state: OperationState::PossiblySigned,
            signed_at_ns: U64(now),
        });
        env::log_str(&format!(
            "OMNIROLES_SOLANA_PROGRAM_OPERATION:{}",
            hex::encode(op_id)
        ));
        if self.hold_if_gated(
            crate::holds::HeldKind::SolanaProgram,
            op_id,
            &role,
            &member,
            gate,
            now,
        ) {
            return PromiseOrValue::Value(());
        }
        PromiseOrValue::Promise(self.start_solana_program(op_id, None))
    }

    #[private]
    pub fn on_solana_program_signature(
        &mut self,
        op_id: OperationId,
        #[callback_result] result: Result<MpcSignatureResponse, PromiseError>,
    ) {
        let mut op = operation(&op_id);
        let Ok(MpcSignatureResponse::Ed25519 { signature }) = result else {
            return;
        };
        let Some(from) = solana::wallet().and_then(|w| w.address) else {
            return;
        };
        let Ok(signature64) = <[u8; 64]>::try_from(signature.as_slice()) else {
            return;
        };
        if !env::ed25519_verify(&signature64, &op.message, &from) {
            return;
        }
        let mut wire = vec![1];
        wire.extend_from_slice(&signature64);
        wire.extend_from_slice(&op.message);
        op.signature = Some(signature64.to_vec());
        op.signed_transaction = Some(wire);
        store(&op);
    }

    /// Anyone: ask MPC to attest the transaction succeeded at `Finalized`.
    pub fn settle_solana_program(&mut self, op_id: OperationId) -> Promise {
        let op = operation(&op_id);
        require!(
            op.state == OperationState::PossiblySigned,
            "ERR_NOT_POSSIBLY_SIGNED"
        );
        let signature = op.signature.expect("ERR_SIGNATURE_MISSING");
        let expected = solana::payload_hash(&signature);
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(NearToken::from_yoctonear(1))
            .with_static_gas(Gas::from_tgas(15))
            .verify_foreign_transaction(foreign::VerifyArgs::new(
                near_sdk::serde_json::json!({"Solana": {"tx_id": hex::encode(&signature), "finality": "Finalized", "extractors": []}}),
                self.settlement_config.foreign_tx_domain_id,
                hex::encode(expected),
            ))
            .then(
                ext_solp_self::ext(env::current_account_id())
                    .with_static_gas(Gas::from_tgas(25))
                    .on_solana_program_settled(op_id, expected),
            )
    }

    #[private]
    pub fn on_solana_program_settled(
        &mut self,
        op_id: OperationId,
        expected_payload_hash: [u8; 32],
        #[callback_result] result: Result<foreign::VerifyResponse, PromiseError>,
    ) {
        let op = operation(&op_id);
        if op.state != OperationState::PossiblySigned {
            return;
        }
        if result.is_ok_and(|response| response.payload_hash == hex::encode(expected_payload_hash))
        {
            self.release_solana_program(op, OperationState::Confirmed);
        }
    }

    /// Anyone, once the transaction can no longer land: the budgets stay spent.
    pub fn release_solana_program_unconfirmed(&mut self, op_id: OperationId) {
        // A held operation has not started: nothing to release (holds.rs).
        require!(crate::holds::held(&op_id).is_none(), "ERR_OPERATION_HELD");
        let op = operation(&op_id);
        require!(
            op.state == OperationState::PossiblySigned,
            "ERR_NOT_POSSIBLY_SIGNED"
        );
        let after = self
            .settlement_config
            .unconfirmed_after_ns
            .0
            .min(solana::SOLANA_EXPIRED_AFTER_NS);
        require!(
            env::block_timestamp() >= op.signed_at_ns.0.saturating_add(after),
            "ERR_UNCONFIRMED_TOO_EARLY"
        );
        self.release_solana_program(op, OperationState::Unconfirmed);
    }
}

impl Vault {
    #[allow(clippy::type_complexity)]
    fn solana_program_admitted(
        &self,
        role: &str,
        member: &AccountId,
        request: &SolanaProgramRequest,
        now: u64,
    ) -> Result<(Vec<(AllowanceKey, u128)>, Vec<u8>), &'static str> {
        if request.reference.is_empty() {
            return Err("ERR_EMPTY_REFERENCE");
        }
        crate::types::request_size_ok(&request.reference, 0)?;
        self.member_may_act(role, member, now)?;
        let vault = solana::wallet()
            .and_then(|w| w.address)
            .ok_or("ERR_WALLET_NOT_DERIVED")?;
        let charges = admit(&permissions_of(role), request, &vault)?;
        for (allowance, amount) in &charges {
            let mut budget = self
                .allowances
                .get(allowance)
                .ok_or("ERR_ALLOWANCE_NOT_FOUND")?
                .clone();
            Self::refill_allowance(&mut budget, now);
            if *amount > budget.balance.0.saturating_sub(budget.reserved.0) {
                return Err("ERR_ALLOWANCE_EXCEEDED");
            }
        }
        let message = build_message(vault, request)?;
        Ok((charges, message))
    }

    fn release_solana_program(&mut self, mut op: SolanaProgramOperation, terminal: OperationState) {
        let reservations = self
            .role_reservations
            .get_mut(&op.role)
            .expect("ERR_ROLE_RESERVATION_MISSING");
        *reservations = reservations.saturating_sub(1);
        let membership = self
            .memberships
            .get_mut(&MembershipKey {
                role: op.role.clone(),
                member: op.member.clone(),
            })
            .expect("ERR_MEMBERSHIP_NOT_FOUND");
        membership.reserved_uses = membership.reserved_uses.saturating_sub(1);
        membership.used_uses = membership.used_uses.saturating_add(1);
        for consumption in &op.consumptions {
            let budget = self
                .allowances
                .get_mut(&consumption.key)
                .expect("ERR_ALLOWANCE_NOT_FOUND");
            budget.reserved = U128(budget.reserved.0.saturating_sub(consumption.amount.0));
            budget.balance = U128(budget.balance.0.saturating_sub(consumption.amount.0));
        }
        op.state = terminal;
        store(&op);
    }
}

impl Vault {
    pub(crate) fn drop_held_solana_program(&mut self, op_id: OperationId) {
        self.release_solana_program(operation(&op_id), OperationState::Unconfirmed);
    }

    /// MPC signs the operation's message; a held one first gets a fresh `blockhash`.
    pub(crate) fn start_solana_program(
        &mut self,
        op_id: OperationId,
        blockhash: Option<[u8; 32]>,
    ) -> Promise {
        let mut op = operation(&op_id);
        if let Some(blockhash) = blockhash {
            let from = solana::wallet()
                .and_then(|w| w.address)
                .expect("ERR_WALLET_NOT_DERIVED");
            let at = crate::owner_txs::solana_blockhash_at(&op.message, &from)
                .unwrap_or_else(|e| env::panic_str(e));
            op.message[at..at + 32].copy_from_slice(&blockhash);
            // Counted from its start: a held operation is not "unconfirmed" while it waited.
            op.signed_at_ns = U64(env::block_timestamp());
            store(&op);
        }
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(MPC_SIGN_DEPOSIT)
            .with_static_gas(MPC_SIGN_GAS)
            .sign(MpcSignRequest {
                path: solana::wallet()
                    .map(|w| w.mpc_path)
                    .expect("ERR_WALLET_NOT_DERIVED"),
                payload_v2: MpcPayload::Eddsa(hex::encode(&op.message)),
                domain_id: solana::SOLANA_DOMAIN_ID,
            })
            .then(
                ext_solp_self::ext(env::current_account_id())
                    .with_static_gas(MPC_CALLBACK_GAS)
                    .on_solana_program_signature(op_id),
            )
    }
}

/// Forgets a program call that ended (purge.rs).
pub(crate) fn purge_one(op_id: &OperationId, now: u64) -> bool {
    let Some(op) = read::<SolanaProgramOperation>(&key(KEY_OPERATION, op_id)) else {
        return false;
    };
    if op.state == OperationState::PossiblySigned
        || !crate::purge::old_enough(op.signed_at_ns.0, now)
    {
        return false;
    }
    env::storage_remove(&key(KEY_OPERATION, op_id));
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::{test_utils::VMContextBuilder, testing_env};

    const AGENT: &str = "agent.testnet";
    const BUDGET: AllowanceKey = [5; 32];
    const VAULT: SolanaAddress = [11; 32];
    const MINT: SolanaAddress = [22; 32];
    const PAYEE_ATA: SolanaAddress = [33; 32];
    const OTHER: SolanaAddress = [44; 32];

    fn context(caller: &str, now: u64) {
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

    fn vault_ata() -> SolanaAddress {
        solana::associated_token_account_of(&VAULT, &MINT, solana::TOKEN_PROGRAM)
    }

    /// SPL Token `Transfer` (3): source = the wallet's account for MINT, destination = the
    /// payee's account, authority = the wallet; at most 5 tokens, charged to the budget.
    fn spl_transfer() -> SolanaProgramPermission {
        SolanaProgramPermission {
            program: solana::TOKEN_PROGRAM,
            discriminator: Base64VecU8(vec![3]),
            data_len: Some(9),
            account_count: Some(3),
            accounts: vec![
                AccountRule {
                    index: 0,
                    is: AccountIs::VaultTokenAccount(MINT),
                },
                AccountRule {
                    index: 1,
                    is: AccountIs::OneOf(vec![PAYEE_ATA]),
                },
                AccountRule {
                    index: 2,
                    is: AccountIs::Vault,
                },
            ],
            writable: Some(vec![0, 1]),
            data: vec![DataRule {
                offset: 1,
                field: Field::U64Le,
                check: DataCheck::Lte(U64(5_000_000)),
            }],
            charge: Some(SolanaCharge {
                allowance: BUDGET,
                offset: 1,
            }),
        }
    }

    fn vault() -> Vault {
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
        env::storage_write(
            b"sol:w",
            &borsh::to_vec(&solana::SolanaWallet {
                mpc_path: "omniroles/solana".into(),
                address: Some(VAULT),
            })
            .unwrap(),
        );
        v.apply_rule_change(
            RuleChange::SetRole {
                role: "sol".into(),
                config: Vault::dao_gas_config(),
            },
            1,
        );
        v.apply_rule_change(
            RuleChange::GrantMembership {
                role: "sol".into(),
                member: AGENT.parse().unwrap(),
                kind: MembershipKind::Agent,
                starts_at_ns: U64(0),
                ends_at_ns: None,
                max_uses: None,
            },
            1,
        );
        v.apply_rule_change(
            RuleChange::SetAllowance {
                key: BUDGET,
                balance: U128(8_000_000),
                refill: U128(0),
                max_refill: U128(8_000_000),
                period_ns: 0,
            },
            1,
        );
        let permissions = vec![spl_transfer()];
        validate_permissions(&permissions);
        v.apply_rule_change(
            RuleChange::SetSolanaProgramPermissions {
                role: "sol".into(),
                permissions,
            },
            1,
        );
        v
    }

    fn transfer(amount: u64) -> SolInstruction {
        let mut data = vec![3];
        data.extend_from_slice(&amount.to_le_bytes());
        SolInstruction {
            program: solana::TOKEN_PROGRAM,
            accounts: vec![
                SolAccountMeta {
                    pubkey: vault_ata(),
                    is_signer: false,
                    is_writable: true,
                },
                SolAccountMeta {
                    pubkey: PAYEE_ATA,
                    is_signer: false,
                    is_writable: true,
                },
                SolAccountMeta {
                    pubkey: VAULT,
                    is_signer: true,
                    is_writable: false,
                },
            ],
            data: Base64VecU8(data),
        }
    }

    fn request(instructions: Vec<SolInstruction>, reference: &str) -> SolanaProgramRequest {
        SolanaProgramRequest {
            instructions,
            recent_blockhash: [9; 32],
            reference: reference.into(),
        }
    }

    fn reason(v: &Vault, req: SolanaProgramRequest) -> Option<String> {
        v.check_solana_program("sol".into(), AGENT.parse().unwrap(), req)
            .reason
    }

    #[test]
    fn an_instruction_within_the_role_is_admitted() {
        let v = vault();
        context(AGENT, 2);
        assert_eq!(reason(&v, request(vec![transfer(4_000_000)], "a")), None);
    }

    #[test]
    fn the_message_is_legacy_with_the_wallet_paying_and_signing_alone() {
        context("owner.testnet", 1);
        let message = build_message(VAULT, &request(vec![transfer(1)], "a")).unwrap();
        // Header: one signature, no read-only signer, read-only unsigned: the token program.
        assert_eq!(&message[..3], &[1, 0, 1]);
        assert_eq!(message[3], 4);
        assert_eq!(&message[4..36], &VAULT);
        assert_eq!(&message[36..68], &vault_ata());
        assert_eq!(&message[68..100], &PAYEE_ATA);
        assert_eq!(&message[100..132], &solana::TOKEN_PROGRAM);
        assert_eq!(&message[132..164], &[9; 32]);
        // One instruction: program 3, accounts [1, 2, 0], 9 bytes of data.
        assert_eq!(&message[164..170], &[1, 3, 3, 1, 2, 0]);
        assert_eq!(message[170], 9);
    }

    #[test]
    fn budgets_add_up_across_instructions() {
        let v = vault();
        context(AGENT, 2);
        assert_eq!(
            reason(
                &v,
                request(vec![transfer(4_000_000), transfer(4_000_001)], "a")
            )
            .as_deref(),
            Some("ERR_ALLOWANCE_EXCEEDED")
        );
        assert_eq!(
            reason(&v, request(vec![transfer(6_000_000)], "a")).as_deref(),
            Some("parameterNotAllowed")
        );
    }

    #[test]
    fn another_program_or_instruction_is_refused() {
        let v = vault();
        context(AGENT, 2);
        let mut other = transfer(1);
        other.program = OTHER;
        assert_eq!(
            reason(&v, request(vec![transfer(1), other], "a")).as_deref(),
            Some("TargetAddressNotAllowed")
        );
        let mut approve = transfer(1);
        approve.data.0[0] = 4;
        assert_eq!(
            reason(&v, request(vec![approve], "a")).as_deref(),
            Some("FunctionNotAllowed")
        );
    }

    #[test]
    fn accounts_must_be_those_the_role_names() {
        let v = vault();
        context(AGENT, 2);
        let mut elsewhere = transfer(1);
        elsewhere.accounts[1].pubkey = OTHER;
        assert_eq!(
            reason(&v, request(vec![elsewhere], "a")).as_deref(),
            Some("parameterNotAllowed")
        );
        let mut writable = transfer(1);
        writable.accounts[2].is_writable = true;
        assert_eq!(
            reason(&v, request(vec![writable], "a")).as_deref(),
            Some("parameterNotAllowed")
        );
        let mut signer = transfer(1);
        signer.accounts[1].is_signer = true;
        assert_eq!(
            reason(&v, request(vec![signer], "a")).as_deref(),
            Some("ERR_SOLP_OTHER_SIGNER")
        );
    }

    #[test]
    fn too_many_instructions_are_refused() {
        let v = vault();
        context(AGENT, 2);
        assert_eq!(
            reason(&v, request(vec![transfer(1); 9], "a")).as_deref(),
            Some("ERR_SOLP_INSTRUCTIONS")
        );
    }

    #[test]
    #[should_panic(expected = "ERR_REFERENCE_ALREADY_USED")]
    fn a_replayed_reference_is_refused() {
        let mut v = vault();
        context(AGENT, 2);
        let _ = v.execute_solana_program("sol".into(), request(vec![transfer(1)], "r"));
        let _ = v.execute_solana_program("sol".into(), request(vec![transfer(1)], "r"));
    }

    #[test]
    fn execution_reserves_the_budget_and_keeps_the_message() {
        let mut v = vault();
        context(AGENT, 2);
        let _ = v.execute_solana_program("sol".into(), request(vec![transfer(3_000_000)], "r"));
        assert_eq!(v.allowances.get(&BUDGET).unwrap().reserved.0, 3_000_000);
    }
}
