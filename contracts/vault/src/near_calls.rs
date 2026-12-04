//! NEAR protocols: agents call contracts on NEAR as the vault itself, within
//! permissions named by contract and method, with conditions on the JSON
//! arguments (by path), a capped deposit and gas, and an optional budget.
//!
//! The vault parses the arguments, checks them, and sends the arguments it
//! parsed, written again (`serde_json`): a duplicate key, which a contract
//! could read otherwise than the vault, never reaches it. A string argument
//! that is itself JSON (the `msg` of `ft_transfer_call`, NEP-141) is read with
//! the path segment `@json` and checked the same way.
//!
//! Stored under raw keys, like `near_tokens`, so the state layout is unchanged.
use crate::*;
use near_sdk::borsh::{BorshDeserialize, BorshSerialize};
use near_sdk::serde_json::{self, Value};

const KEY_PERMISSIONS: &[u8] = b"nearc:p:";
const KEY_OPERATION: &[u8] = b"nearc:o:";
const MAX_PERMISSIONS: usize = 32;
const MAX_CONDITIONS: usize = 32;
const MAX_PATH: usize = 12;
const MAX_ONE_OF: usize = 64;
const MAX_ARGS_BYTES: usize = 8 * 1024;
const MAX_METHOD_CHARS: usize = 64;
/// Path segment that reads a string as JSON (`ft_transfer_call`'s `msg`).
pub const JSON_SEGMENT: &str = "@json";
/// A method the role names but the vault never calls: its own callbacks are
/// on itself, which is refused anyway; these move the account's keys or code.
const REFUSED_METHODS: &[&str] = &["add_key", "delete_key", "deploy_contract", "delete_account"];

pub const CALL_CALLBACK_GAS: Gas = Gas::from_tgas(10);
const EXECUTE_OVERHEAD_GAS: Gas = Gas::from_tgas(15);
pub const MAX_CALL_GAS_TGAS: u64 = 250;
/// The most a permission without a budget may attach to one call: 0.01 NEAR, enough for a
/// storage deposit. Above it the deposit is charged to a budget, or an agent could attach it to
/// every call (audit A-02).
pub const MAX_UNCHARGED_DEPOSIT: u128 = 10_000_000_000_000_000_000_000;

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
#[serde(tag = "op", content = "value", rename_all = "snake_case")]
pub enum ArgCheck {
    /// The value equals this JSON value (written as JSON text).
    Eq(String),
    /// The value is one of these JSON values.
    OneOf(Vec<String>),
    /// An integer (a JSON number, or a string of digits as NEAR amounts are) at most this.
    Lte(U128),
    /// An integer at least this.
    Gte(U128),
    /// The value is the vault's own account id.
    IsVault,
    /// The key is not there.
    Absent,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct ArgCondition {
    /// Object keys, array indexes in decimal, or `@json` to read a string as JSON.
    pub path: Vec<String>,
    pub check: ArgCheck,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
#[serde(tag = "from", content = "path", rename_all = "snake_case")]
pub enum ChargeFrom {
    /// The deposit attached, in yoctoNEAR.
    Deposit,
    /// An integer argument at this path (a token amount).
    Arg(Vec<String>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct Charge {
    pub allowance: AllowanceKey,
    pub from: ChargeFrom,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct NearCallPermission {
    pub contract: AccountId,
    pub method: String,
    pub conditions: Vec<ArgCondition>,
    /// Largest deposit attached, in yoctoNEAR (1 for `ft_transfer_call`).
    pub max_deposit: U128,
    pub max_gas_tgas: u64,
    /// The budget the call is charged to, if any.
    pub charge: Option<Charge>,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct NearCallRequest {
    pub contract: AccountId,
    pub method: String,
    /// The arguments as JSON text.
    pub args: String,
    pub deposit: U128,
    pub gas_tgas: u64,
    pub reference: String,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct NearCallOperation {
    pub op_id: OperationId,
    pub member: AccountId,
    pub role: String,
    pub contract: AccountId,
    pub method: String,
    /// The arguments as sent: the vault's own writing of what it checked.
    pub args: String,
    pub deposit: U128,
    pub consumption: Option<AllowanceConsumption>,
    pub state: near_tokens::NearOperationState,
    pub created_at_ns: U64,
}

fn read<T: BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key).map(|bytes| {
        T::try_from_slice(&bytes).unwrap_or_else(|_| env::panic_str("ERR_NEARC_STATE"))
    })
}
fn write<T: BorshSerialize>(key: &[u8], value: &T) {
    env::storage_write(
        key,
        &borsh::to_vec(value).unwrap_or_else(|_| env::panic_str("ERR_NEARC_STATE")),
    );
}
fn key(prefix: &[u8], suffix: &[u8]) -> Vec<u8> {
    [prefix, suffix].concat()
}

pub(crate) fn permissions_of(role: &str) -> Vec<NearCallPermission> {
    read(&key(KEY_PERMISSIONS, role.as_bytes())).unwrap_or_default()
}
pub(crate) fn set_permissions(role: &str, permissions: Vec<NearCallPermission>) {
    let k = key(KEY_PERMISSIONS, role.as_bytes());
    if permissions.is_empty() {
        env::storage_remove(&k);
    } else {
        write(&k, &permissions);
    }
}

fn valid_json(text: &str) -> bool {
    serde_json::from_slice::<Value>(text.as_bytes()).is_ok()
}

pub(crate) fn validate_permissions(permissions: &[NearCallPermission]) {
    require!(
        permissions.len() <= MAX_PERMISSIONS,
        "ERR_NEARC_PERMISSIONS"
    );
    for p in permissions {
        require!(p.contract != env::current_account_id(), "ERR_NEARC_SELF");
        require!(
            !p.method.is_empty()
                && p.method.len() <= MAX_METHOD_CHARS
                && p.method
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_'),
            "ERR_NEARC_METHOD"
        );
        require!(
            !REFUSED_METHODS.contains(&p.method.as_str()),
            "ERR_NEARC_METHOD"
        );
        require!(
            p.max_gas_tgas > 0 && p.max_gas_tgas <= MAX_CALL_GAS_TGAS,
            "ERR_NEARC_GAS"
        );
        require!(
            p.max_deposit.0 <= MAX_UNCHARGED_DEPOSIT
                || matches!(
                    p.charge,
                    Some(Charge {
                        from: ChargeFrom::Deposit,
                        ..
                    })
                ),
            "ERR_NEARC_UNCHARGED_DEPOSIT"
        );
        require!(p.conditions.len() <= MAX_CONDITIONS, "ERR_NEARC_CONDITIONS");
        for c in &p.conditions {
            require!(
                !c.path.is_empty() && c.path.len() <= MAX_PATH,
                "ERR_NEARC_PATH"
            );
            match &c.check {
                ArgCheck::Eq(value) => require!(valid_json(value), "ERR_NEARC_VALUE"),
                ArgCheck::OneOf(values) => require!(
                    !values.is_empty()
                        && values.len() <= MAX_ONE_OF
                        && values.iter().all(|v| valid_json(v)),
                    "ERR_NEARC_VALUE"
                ),
                _ => {}
            }
        }
        if let Some(Charge {
            from: ChargeFrom::Arg(path),
            ..
        }) = &p.charge
        {
            require!(!path.is_empty() && path.len() <= MAX_PATH, "ERR_NEARC_PATH");
        }
    }
}

/// The value at `path`, reading strings as JSON where the path says `@json`.
/// `Ok(None)`: a key or index that is not there. `Err`: a path that cannot
/// be followed (a `@json` on a value that is not JSON text).
fn at(root: &Value, path: &[String]) -> Result<Option<Value>, &'static str> {
    let mut current = root.clone();
    for segment in path {
        current = if segment == JSON_SEGMENT {
            let text = current.as_str().ok_or("ERR_NEARC_JSON_SEGMENT")?;
            parse(text)?
        } else {
            match &current {
                Value::Object(map) => match map.get(segment) {
                    Some(v) => v.clone(),
                    None => return Ok(None),
                },
                Value::Array(items) => {
                    let index: usize = segment.parse().map_err(|_| "ERR_NEARC_PATH")?;
                    match items.get(index) {
                        Some(v) => v.clone(),
                        None => return Ok(None),
                    }
                }
                _ => return Ok(None),
            }
        };
    }
    Ok(Some(current))
}

/// A JSON integer: a number, or a string of decimal digits (NEAR's U128).
fn integer(value: &Value) -> Option<u128> {
    match value {
        Value::Number(n) => n.as_u64().map(u128::from),
        Value::String(s)
            if !s.is_empty() && s.len() <= 39 && s.bytes().all(|b| b.is_ascii_digit()) =>
        {
            if s.len() > 1 && s.starts_with('0') {
                None
            } else {
                s.parse().ok()
            }
        }
        _ => None,
    }
}

/// Parses JSON text, refusing a duplicate key at any depth: two parsers could
/// keep different values for it.
fn parse(text: &str) -> Result<Value, &'static str> {
    let value: Value = serde_json::from_slice(text.as_bytes()).map_err(|_| "ERR_NEARC_ARGS")?;
    // serde_json keeps the last of duplicate keys: count keys in the text by
    // parsing it again into a structure that keeps them all.
    let mut de = serde_json::Deserializer::from_slice(text.as_bytes());
    no_duplicates(&mut de).map_err(|_| "ERR_NEARC_DUPLICATE_KEY")?;
    Ok(value)
}

fn no_duplicates<'de, D: serde::Deserializer<'de>>(de: D) -> Result<(), D::Error> {
    struct Visitor;
    impl<'de> serde::de::Visitor<'de> for Visitor {
        type Value = ();
        fn expecting(&self, f: &mut core::fmt::Formatter) -> core::fmt::Result {
            f.write_str("JSON")
        }
        fn visit_bool<E>(self, _: bool) -> Result<(), E> {
            Ok(())
        }
        fn visit_i64<E>(self, _: i64) -> Result<(), E> {
            Ok(())
        }
        fn visit_u64<E>(self, _: u64) -> Result<(), E> {
            Ok(())
        }
        fn visit_f64<E>(self, _: f64) -> Result<(), E> {
            Ok(())
        }
        fn visit_str<E>(self, _: &str) -> Result<(), E> {
            Ok(())
        }
        fn visit_unit<E>(self) -> Result<(), E> {
            Ok(())
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            while seq.next_element_seed(Seed)?.is_some() {}
            Ok(())
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            let mut seen = std::collections::BTreeSet::new();
            while let Some(k) = map.next_key::<String>()? {
                if !seen.insert(k) {
                    return Err(serde::de::Error::custom("duplicate key"));
                }
                map.next_value_seed(Seed)?;
            }
            Ok(())
        }
    }
    struct Seed;
    impl<'de> serde::de::DeserializeSeed<'de> for Seed {
        type Value = ();
        fn deserialize<D: serde::Deserializer<'de>>(self, de: D) -> Result<(), D::Error> {
            de.deserialize_any(Visitor)
        }
    }
    de.deserialize_any(Visitor)
}

fn check(root: &Value, condition: &ArgCondition) -> Result<(), &'static str> {
    let found = at(root, &condition.path)?;
    let ok = match (&condition.check, found) {
        (ArgCheck::Absent, found) => found.is_none(),
        (_, None) => false,
        (ArgCheck::Eq(expected), Some(v)) => parse(expected)? == v,
        (ArgCheck::OneOf(values), Some(v)) => {
            let mut any = false;
            for candidate in values {
                if parse(candidate)? == v {
                    any = true;
                    break;
                }
            }
            any
        }
        (ArgCheck::Lte(max), Some(v)) => integer(&v).is_some_and(|n| n <= max.0),
        (ArgCheck::Gte(min), Some(v)) => integer(&v).is_some_and(|n| n >= min.0),
        (ArgCheck::IsVault, Some(v)) => v.as_str() == Some(env::current_account_id().as_str()),
    };
    if ok {
        Ok(())
    } else {
        Err("parameterNotAllowed")
    }
}

/// The permission that admits the request, its charge and the arguments to send.
pub(crate) struct Admitted {
    pub charge: Option<(AllowanceKey, u128)>,
    pub args: String,
}

pub(crate) fn admit(
    permissions: &[NearCallPermission],
    request: &NearCallRequest,
) -> Result<Admitted, &'static str> {
    if request.args.len() > MAX_ARGS_BYTES {
        return Err("ERR_NEARC_ARGS_TOO_LARGE");
    }
    if request.contract == env::current_account_id() {
        return Err("ERR_NEARC_SELF");
    }
    let args = parse(&request.args)?;
    if !args.is_object() {
        return Err("ERR_NEARC_ARGS");
    }
    if !permissions.iter().any(|p| p.contract == request.contract) {
        return Err("TargetAddressNotAllowed");
    }
    let candidates: Vec<&NearCallPermission> = permissions
        .iter()
        .filter(|p| p.contract == request.contract && p.method == request.method)
        .collect();
    if candidates.is_empty() {
        return Err("FunctionNotAllowed");
    }
    let mut last = "parameterNotAllowed";
    for p in candidates {
        if request.deposit.0 > p.max_deposit.0 {
            last = "ERR_NEARC_DEPOSIT";
            continue;
        }
        if request.gas_tgas == 0 || request.gas_tgas > p.max_gas_tgas {
            last = "ERR_NEARC_GAS";
            continue;
        }
        if let Err(reason) = p.conditions.iter().try_for_each(|c| check(&args, c)) {
            last = reason;
            continue;
        }
        let charge = match &p.charge {
            None => None,
            Some(Charge { allowance, from }) => {
                let amount = match from {
                    ChargeFrom::Deposit => request.deposit.0,
                    ChargeFrom::Arg(path) => match at(&args, path)? {
                        Some(v) => match integer(&v) {
                            Some(n) => n,
                            None => {
                                last = "ERR_NEARC_CHARGE";
                                continue;
                            }
                        },
                        None => {
                            last = "ERR_NEARC_CHARGE";
                            continue;
                        }
                    },
                };
                Some((*allowance, amount))
            }
        };
        let written = serde_json::to_string(&args).map_err(|_| "ERR_NEARC_ARGS")?;
        return Ok(Admitted {
            charge,
            args: written,
        });
    }
    Err(last)
}

fn operation(op_id: &OperationId) -> NearCallOperation {
    read(&key(KEY_OPERATION, op_id)).unwrap_or_else(|| env::panic_str("ERR_OPERATION_NOT_FOUND"))
}
fn store(op: &NearCallOperation) {
    write(&key(KEY_OPERATION, &op.op_id), op);
}

#[allow(dead_code)]
#[ext_contract(ext_nearc_self)]
trait ExtNearCallSelf {
    fn on_near_call(&mut self, op_id: OperationId) -> near_tokens::NearOperationState;
}

// The entry points of this module: built only with `near` (Cargo.toml, features).
#[cfg(feature = "near")]
#[near]
impl Vault {
    pub fn get_near_call_permissions(&self, role: String) -> Vec<NearCallPermission> {
        permissions_of(&role)
    }

    /// Whether agents may co-sign the role's operations (`SetAgentCoSigners`).
    pub fn get_agent_cosigners(&self, role: String) -> bool {
        crate::agent_cosigners_allowed(&role)
    }

    pub fn get_near_call(&self, op_id: OperationId) -> Option<NearCallOperation> {
        read(&key(KEY_OPERATION, &op_id))
    }

    /// Dry run: would `execute_near_call` accept this from `member`?
    pub fn check_near_call(
        &self,
        role: String,
        member: AccountId,
        request: NearCallRequest,
    ) -> near_tokens::NearCheck {
        match self.near_call_admitted(&role, &member, &request, env::block_timestamp()) {
            Ok(_) => near_tokens::NearCheck {
                allowed: true,
                reason: None,
            },
            Err(reason) => near_tokens::NearCheck {
                allowed: false,
                reason: Some(reason.to_owned()),
            },
        }
    }

    /// Agent: checked, charged, then the vault calls the contract itself.
    pub fn execute_near_call(
        &mut self,
        role: String,
        request: NearCallRequest,
    ) -> PromiseOrValue<()> {
        self.assert_not_paused();
        let call_gas = Gas::from_tgas(request.gas_tgas);
        require!(
            env::prepaid_gas()
                >= call_gas
                    .saturating_add(CALL_CALLBACK_GAS)
                    .saturating_add(EXECUTE_OVERHEAD_GAS),
            "ERR_NEAR_CALLBACK_GAS"
        );
        let member = env::predecessor_account_id();
        let now = env::block_timestamp();
        let admitted = self
            .near_call_admitted(&role, &member, &request, now)
            .unwrap_or_else(|reason| env::panic_str(&format!("ERR_PERMISSION_DENIED:{reason}")));

        let consumption = admitted.charge.map(|(allowance, amount)| {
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
            AllowanceConsumption {
                key: allowance,
                amount: U128(amount),
                calls_only: false,
            }
        });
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
        let value = consumption.as_ref().map(|consumption| consumption.amount.0);
        let gate = self.gate(&role, crate::holds::VELOCITY_NEAR, value, now);
        store(&NearCallOperation {
            op_id,
            member: member.clone(),
            role: role.clone(),
            contract: request.contract.clone(),
            method: request.method.clone(),
            args: admitted.args.clone(),
            deposit: request.deposit,
            consumption,
            state: near_tokens::NearOperationState::Pending,
            created_at_ns: U64(now),
        });
        env::log_str(&format!("OMNIROLES_NEAR_CALL:{}", hex::encode(op_id)));
        let kind = crate::holds::HeldKind::NearCall {
            gas_tgas: request.gas_tgas,
        };
        if self.hold_if_gated(kind, op_id, &role, &member, gate, now) {
            return PromiseOrValue::Value(());
        }
        PromiseOrValue::Promise(self.start_near_call(op_id, request.gas_tgas))
    }

    /// Success spends the budget; failure releases it. The reference stays used.
    #[private]
    pub fn on_near_call(&mut self, op_id: OperationId) -> near_tokens::NearOperationState {
        let op = operation(&op_id);
        require!(
            op.state == near_tokens::NearOperationState::Pending,
            "ERR_NOT_PENDING"
        );
        let state = if matches!(
            env::promise_result_checked(0, 0),
            Err(near_sdk::PromiseError::Failed)
        ) {
            near_tokens::NearOperationState::Failed
        } else {
            near_tokens::NearOperationState::Confirmed
        };
        self.release_near_call(op, state.clone());
        state
    }

    /// Anyone, after the unconfirmed timeout, for a call whose callback never ran.
    pub fn release_near_call_unconfirmed(&mut self, op_id: OperationId) {
        // A held operation has not started: nothing to release (holds.rs).
        require!(crate::holds::held(&op_id).is_none(), "ERR_OPERATION_HELD");
        let op = operation(&op_id);
        require!(
            op.state == near_tokens::NearOperationState::Pending,
            "ERR_NOT_PENDING"
        );
        require!(
            env::block_timestamp()
                >= op
                    .created_at_ns
                    .0
                    .saturating_add(self.settlement_config.unconfirmed_after_ns.0),
            "ERR_UNCONFIRMED_TOO_EARLY"
        );
        self.release_near_call(op, near_tokens::NearOperationState::Unconfirmed);
    }
}

impl Vault {
    fn near_call_admitted(
        &self,
        role: &str,
        member: &AccountId,
        request: &NearCallRequest,
        now: u64,
    ) -> Result<Admitted, &'static str> {
        if request.reference.is_empty() {
            return Err("ERR_EMPTY_REFERENCE");
        }
        crate::types::request_size_ok(&request.reference, 0)?;
        self.member_may_act(role, member, now)?;
        let admitted = admit(&permissions_of(role), request)?;
        if let Some((allowance, amount)) = admitted.charge {
            let mut budget = self
                .allowances
                .get(&allowance)
                .ok_or("ERR_ALLOWANCE_NOT_FOUND")?
                .clone();
            Self::refill_allowance(&mut budget, now);
            if amount > budget.balance.0.saturating_sub(budget.reserved.0) {
                return Err("ERR_ALLOWANCE_EXCEEDED");
            }
        }
        Ok(admitted)
    }

    /// The role and membership checks every engine shares.
    pub(crate) fn member_may_act(
        &self,
        role: &str,
        member: &AccountId,
        now: u64,
    ) -> Result<(), &'static str> {
        if self.paused {
            return Err("ERR_PAUSED");
        }
        let state = self.roles.get(role).ok_or("ERR_ROLE_NOT_FOUND")?;
        if !state.config.enabled {
            return Err("ERR_ROLE_DISABLED");
        }
        if state.config.guard_required {
            return Err("ERR_GUARD_RETIRED");
        }
        let membership = self
            .memberships
            .get(&MembershipKey {
                role: role.to_owned(),
                member: member.clone(),
            })
            .ok_or("ERR_MEMBERSHIP_NOT_FOUND")?;
        if !membership.active
            || now < membership.starts_at_ns.0
            || membership.ends_at_ns.is_some_and(|end| now > end.0)
            || membership.max_uses.is_some_and(|max| {
                membership
                    .used_uses
                    .saturating_add(membership.reserved_uses)
                    >= max
            })
        {
            return Err("ERR_MEMBERSHIP_UNAVAILABLE");
        }
        Ok(())
    }

    fn release_near_call(
        &mut self,
        mut op: NearCallOperation,
        terminal: near_tokens::NearOperationState,
    ) {
        let confirmed = terminal != near_tokens::NearOperationState::Failed;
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
        if confirmed {
            membership.used_uses = membership.used_uses.saturating_add(1);
        }
        if let Some(consumption) = &op.consumption {
            let budget = self
                .allowances
                .get_mut(&consumption.key)
                .expect("ERR_ALLOWANCE_NOT_FOUND");
            budget.reserved = U128(budget.reserved.0.saturating_sub(consumption.amount.0));
            if confirmed {
                budget.balance = U128(budget.balance.0.saturating_sub(consumption.amount.0));
            }
        }
        let label = match terminal {
            near_tokens::NearOperationState::Confirmed => "CONFIRMED",
            near_tokens::NearOperationState::Unconfirmed => "UNCONFIRMED",
            _ => "FAILED",
        };
        op.state = terminal;
        store(&op);
        env::log_str(&format!(
            "OMNIROLES_NEAR_CALL_{label}:{}",
            hex::encode(op.op_id)
        ));
    }
}

impl Vault {
    pub(crate) fn drop_held_near_call(&mut self, op_id: OperationId) {
        self.release_near_call(
            operation(&op_id),
            near_tokens::NearOperationState::Unconfirmed,
        );
    }

    pub(crate) fn start_near_call(&mut self, op_id: OperationId, gas_tgas: u64) -> Promise {
        let call_gas = Gas::from_tgas(gas_tgas);
        require!(
            env::prepaid_gas()
                >= call_gas
                    .saturating_add(CALL_CALLBACK_GAS)
                    .saturating_add(EXECUTE_OVERHEAD_GAS),
            "ERR_NEAR_CALLBACK_GAS"
        );
        let mut op = operation(&op_id);
        // Counted from its start: a held operation is not "unconfirmed" while it waited.
        op.created_at_ns = U64(env::block_timestamp());
        store(&op);
        Promise::new(op.contract)
            .function_call(
                op.method,
                op.args.into_bytes(),
                NearToken::from_yoctonear(op.deposit.0),
                call_gas,
            )
            .then(
                ext_nearc_self::ext(env::current_account_id())
                    .with_static_gas(CALL_CALLBACK_GAS)
                    .on_near_call(op_id),
            )
    }
}

/// Forgets a call that ended (purge.rs).
pub(crate) fn purge_one(op_id: &OperationId, now: u64) -> bool {
    let Some(op) = read::<NearCallOperation>(&key(KEY_OPERATION, op_id)) else {
        return false;
    };
    if op.state == near_tokens::NearOperationState::Pending
        || !crate::purge::old_enough(op.created_at_ns.0, now)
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

    const USDC: &str = "usdc.testnet";
    const REF: &str = "v2.ref-finance.testnet";
    const AGENT: &str = "agent.testnet";
    const BUDGET: AllowanceKey = [7; 32];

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

    fn path(p: &[&str]) -> Vec<String> {
        p.iter().map(|s| s.to_string()).collect()
    }

    /// Swap USDC on Ref (Rhea) by `ft_transfer_call`: to the exchange only, into wNEAR only,
    /// at most 5 USDC a call, charged to the budget.
    fn swap_permission() -> NearCallPermission {
        NearCallPermission {
            contract: USDC.parse().unwrap(),
            method: "ft_transfer_call".into(),
            conditions: vec![
                ArgCondition {
                    path: path(&["receiver_id"]),
                    check: ArgCheck::Eq(format!("\"{REF}\"")),
                },
                ArgCondition {
                    path: path(&["amount"]),
                    check: ArgCheck::Lte(U128(5_000_000)),
                },
                ArgCondition {
                    path: path(&["msg", JSON_SEGMENT, "actions", "0", "token_out"]),
                    check: ArgCheck::OneOf(vec!["\"wrap.testnet\"".into()]),
                },
                ArgCondition {
                    path: path(&["msg", JSON_SEGMENT, "actions", "1"]),
                    check: ArgCheck::Absent,
                },
                ArgCondition {
                    path: path(&["msg", JSON_SEGMENT, "skip_unwrap_near"]),
                    check: ArgCheck::Absent,
                },
            ],
            max_deposit: U128(1),
            max_gas_tgas: 150,
            charge: Some(Charge {
                allowance: BUDGET,
                from: ChargeFrom::Arg(path(&["amount"])),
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
        v.apply_rule_change(
            RuleChange::SetRole {
                role: "defi".into(),
                config: Vault::dao_gas_config(),
            },
            1,
        );
        v.apply_rule_change(
            RuleChange::GrantMembership {
                role: "defi".into(),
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
        let permissions = vec![swap_permission()];
        validate_permissions(&permissions);
        v.apply_rule_change(
            RuleChange::SetNearCallPermissions {
                role: "defi".into(),
                permissions,
            },
            1,
        );
        v
    }

    fn msg(token_out: &str) -> String {
        let inner = format!(
            r#"{{"actions":[{{"pool_id":1,"token_in":"{USDC}","token_out":"{token_out}","amount_in":"4000000","min_amount_out":"1"}}]}}"#
        );
        near_sdk::serde_json::to_string(&inner).unwrap()
    }

    fn request(args: &str, reference: &str) -> NearCallRequest {
        NearCallRequest {
            contract: USDC.parse().unwrap(),
            method: "ft_transfer_call".into(),
            args: args.into(),
            deposit: U128(1),
            gas_tgas: 100,
            reference: reference.into(),
        }
    }

    fn swap(amount: u128, receiver: &str, token_out: &str) -> String {
        format!(
            r#"{{"receiver_id":"{receiver}","amount":"{amount}","msg":{}}}"#,
            msg(token_out)
        )
    }

    fn reason(v: &Vault, req: NearCallRequest) -> Option<String> {
        v.check_near_call("defi".into(), AGENT.parse().unwrap(), req)
            .reason
    }

    #[test]
    fn a_swap_within_the_role_is_admitted() {
        let v = vault();
        context(AGENT, 2);
        assert_eq!(
            reason(&v, request(&swap(4_000_000, REF, "wrap.testnet"), "a")),
            None
        );
    }

    #[test]
    fn arguments_outside_the_role_are_refused() {
        let v = vault();
        context(AGENT, 2);
        // Another receiver, more than the cap, another token out.
        for args in [
            swap(4_000_000, "evil.testnet", "wrap.testnet"),
            swap(6_000_000, REF, "wrap.testnet"),
            swap(4_000_000, REF, "evil-token.testnet"),
        ] {
            assert_eq!(
                reason(&v, request(&args, "a")).as_deref(),
                Some("parameterNotAllowed")
            );
        }
        // A second action the role does not allow.
        let two = r#"{"actions":[{"token_out":"wrap.testnet"},{"token_out":"evil.testnet"}]}"#;
        let args = format!(
            r#"{{"receiver_id":"{REF}","amount":"1","msg":{}}}"#,
            near_sdk::serde_json::to_string(two).unwrap()
        );
        assert_eq!(
            reason(&v, request(&args, "a")).as_deref(),
            Some("parameterNotAllowed")
        );
    }

    #[test]
    fn another_contract_or_method_is_refused() {
        let v = vault();
        context(AGENT, 2);
        let mut other = request(&swap(1, REF, "wrap.testnet"), "a");
        other.contract = "dai.testnet".parse().unwrap();
        assert_eq!(
            reason(&v, other).as_deref(),
            Some("TargetAddressNotAllowed")
        );
        let mut method = request(&swap(1, REF, "wrap.testnet"), "a");
        method.method = "ft_transfer".into();
        assert_eq!(reason(&v, method).as_deref(), Some("FunctionNotAllowed"));
    }

    #[test]
    fn deposit_and_gas_are_capped() {
        let v = vault();
        context(AGENT, 2);
        let mut deposit = request(&swap(1, REF, "wrap.testnet"), "a");
        deposit.deposit = U128(2);
        assert_eq!(reason(&v, deposit).as_deref(), Some("ERR_NEARC_DEPOSIT"));
        let mut gas = request(&swap(1, REF, "wrap.testnet"), "a");
        gas.gas_tgas = 151;
        assert_eq!(reason(&v, gas).as_deref(), Some("ERR_NEARC_GAS"));
    }

    #[test]
    fn a_duplicate_key_is_refused_even_inside_msg() {
        let v = vault();
        context(AGENT, 2);
        let dup = format!(
            r#"{{"receiver_id":"{REF}","receiver_id":"evil.testnet","amount":"1","msg":{}}}"#,
            msg("wrap.testnet")
        );
        assert_eq!(
            reason(&v, request(&dup, "a")).as_deref(),
            Some("ERR_NEARC_DUPLICATE_KEY")
        );
        let inner = r#"{"actions":[{"token_out":"wrap.testnet","token_out":"evil.testnet"}]}"#;
        let args = format!(
            r#"{{"receiver_id":"{REF}","amount":"1","msg":{}}}"#,
            near_sdk::serde_json::to_string(inner).unwrap()
        );
        assert_eq!(
            reason(&v, request(&args, "a")).as_deref(),
            Some("ERR_NEARC_DUPLICATE_KEY")
        );
    }

    #[test]
    fn budget_is_charged_and_a_reference_runs_once() {
        let mut v = vault();
        context(AGENT, 2);
        let _ = v.execute_near_call(
            "defi".into(),
            request(&swap(5_000_000, REF, "wrap.testnet"), "r1"),
        );
        assert_eq!(v.allowances.get(&BUDGET).unwrap().reserved.0, 5_000_000);
        // 3 left: a second call of 4 is over budget.
        assert_eq!(
            reason(&v, request(&swap(4_000_000, REF, "wrap.testnet"), "r2")).as_deref(),
            Some("ERR_ALLOWANCE_EXCEEDED")
        );
        let op = v.get_near_call(
            v.references
                .get(&ReferenceKey {
                    role: "defi".into(),
                    reference: "r1".into(),
                })
                .copied()
                .unwrap(),
        );
        // What is sent is the vault's own writing of what it checked.
        let sent: Value = near_sdk::serde_json::from_str(&op.unwrap().args).unwrap();
        assert_eq!(sent["receiver_id"], REF);
    }

    #[test]
    #[should_panic(expected = "ERR_REFERENCE_ALREADY_USED")]
    fn a_replayed_reference_is_refused() {
        let mut v = vault();
        context(AGENT, 2);
        let _ = v.execute_near_call(
            "defi".into(),
            request(&swap(1_000_000, REF, "wrap.testnet"), "r1"),
        );
        let _ = v.execute_near_call(
            "defi".into(),
            request(&swap(1_000_000, REF, "wrap.testnet"), "r1"),
        );
    }

    #[test]
    fn a_non_member_is_refused() {
        let v = vault();
        context("other.testnet", 2);
        let check = v.check_near_call(
            "defi".into(),
            "other.testnet".parse().unwrap(),
            request(&swap(1, REF, "wrap.testnet"), "a"),
        );
        assert_eq!(check.reason.as_deref(), Some("ERR_MEMBERSHIP_NOT_FOUND"));
    }

    #[test]
    #[should_panic(expected = "ERR_NEARC_UNCHARGED_DEPOSIT")]
    fn a_deposit_above_storage_needs_a_budget() {
        // Audit A-02: without a budget, an agent could attach up to max_deposit to every call.
        context("owner.testnet", 1);
        let mut p = swap_permission();
        p.max_deposit = U128(MAX_UNCHARGED_DEPOSIT + 1);
        p.charge = None;
        validate_permissions(&[p]);
    }

    #[test]
    fn a_storage_deposit_or_a_charged_deposit_is_accepted() {
        context("owner.testnet", 1);
        let mut p = swap_permission();
        p.max_deposit = U128(MAX_UNCHARGED_DEPOSIT);
        p.charge = None;
        validate_permissions(std::slice::from_ref(&p));
        p.max_deposit = U128(10u128.pow(24));
        p.charge = Some(Charge {
            allowance: BUDGET,
            from: ChargeFrom::Deposit,
        });
        validate_permissions(&[p]);
    }

    #[test]
    #[should_panic(expected = "ERR_NEARC_SELF")]
    fn the_vault_itself_is_never_a_target() {
        context("owner.testnet", 1);
        let mut p = swap_permission();
        p.contract = "vault.testnet".parse().unwrap();
        validate_permissions(&[p]);
    }

    #[test]
    #[should_panic(expected = "ERR_NEARC_METHOD")]
    fn account_methods_are_never_permitted() {
        context("owner.testnet", 1);
        let mut p = swap_permission();
        p.method = "add_key".into();
        validate_permissions(&[p]);
    }

    #[test]
    fn is_vault_and_gte_read_the_arguments() {
        let v = vault();
        context(AGENT, 2);
        let p = NearCallPermission {
            contract: "wrap.testnet".parse().unwrap(),
            method: "storage_deposit".into(),
            conditions: vec![
                ArgCondition {
                    path: path(&["account_id"]),
                    check: ArgCheck::IsVault,
                },
                ArgCondition {
                    path: path(&["n"]),
                    check: ArgCheck::Gte(U128(2)),
                },
            ],
            max_deposit: U128(1_250_000_000_000_000_000_000),
            max_gas_tgas: 10,
            charge: None,
        };
        let mut req = request(r#"{"account_id":"vault.testnet","n":2}"#, "a");
        req.contract = "wrap.testnet".parse().unwrap();
        req.method = "storage_deposit".into();
        req.gas_tgas = 10;
        assert!(admit(std::slice::from_ref(&p), &req).is_ok());
        req.args = r#"{"account_id":"other.testnet","n":2}"#.into();
        assert_eq!(
            admit(std::slice::from_ref(&p), &req).err(),
            Some("parameterNotAllowed")
        );
        req.args = r#"{"account_id":"vault.testnet","n":"01"}"#.into();
        assert_eq!(
            admit(std::slice::from_ref(&p), &req).err(),
            Some("parameterNotAllowed")
        );
        let _ = v;
    }
}
