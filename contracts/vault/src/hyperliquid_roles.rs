//! Hyperliquid (HyperCore): agents trade and move funds on Hyperliquid from the
//! company's EVM address, within roles checked field by field.
//!
//! The vault reads the action (`hyperliquid::Action::parse`, strict), checks it
//! against the role, charges its budgets and has NEAR MPC sign the digest the
//! official SDK signs, with the vault's own EVM key: the same address as its
//! EVM wallets (`omniroles/evm`). It never approves an agent ("API") wallet:
//! that wallet would trade with no role in between, so `approveAgent` is
//! refused by the parser itself.
//!
//! The agent posts the action, its nonce and the signature to Hyperliquid's
//! exchange endpoint. Nothing on NEAR attests what Hyperliquid did, so the
//! budget is spent when the vault signs.
//!
//! Nonces: Hyperliquid keeps the highest nonces of each signer and refuses one
//! used before. The vault refuses a nonce not above the last it signed, and one
//! more than ten minutes from its own clock, so a signature it gives cannot be
//! asked for twice or long after.
use crate::*;
use near_sdk::borsh::{BorshDeserialize, BorshSerialize};

const KEY_PERMISSION: &[u8] = b"hl:p:";
const KEY_OPERATION: &[u8] = b"hl:o:";
const KEY_FAILED: &[u8] = b"hl:f:";
const KEY_LAST_NONCE: &[u8] = b"hl:n";
const MAX_ASSETS: usize = 64;
const MAX_ACTION_BYTES: usize = 8 * 1024;
const NONCE_WINDOW_MS: u64 = 10 * 60 * 1000;
/// The order of secp256k1, to give the low-s form Ethereum signers expect.
const SECP256K1_N: [u8; 32] = [
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
    0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x41,
];

#[derive(Clone, Debug, PartialEq, Eq)]
#[near(serializers = [borsh, json])]
pub struct HyperliquidPermission {
    /// Asset indexes the role may trade (perps: index in `meta.universe`; spot: 10000 + index).
    pub assets: Vec<u32>,
    /// `Some(true)`: buy only; `Some(false)`: sell only; `None`: both.
    pub is_buy: Option<bool>,
    /// Every order must be reduce-only (closing or reducing a position).
    pub reduce_only: bool,
    /// Largest size of one order, in 10^-8 units of the asset.
    pub max_size: U128,
    /// Largest notional of one order (price × size), in 10^-8 USD.
    pub max_notional: U128,
    /// Budget charged with each order's notional, in 10^-8 USD.
    pub notional_allowance: Option<AllowanceKey>,
    /// Highest leverage `updateLeverage` may set (0: the role may not change leverage).
    pub max_leverage: u32,
    pub allow_cross: bool,
    pub allow_cancel: bool,
    /// Builder fees: refused unless the builder is listed.
    pub builders: Vec<[u8; 20]>,
    /// Fund movements (`usdSend`, `spotSend`, `withdraw3`), only to the company's own EVM
    /// address, and `usdClassTransfer`; charged here in 10^-8 units. None: refused.
    pub transfer_allowance: Option<AllowanceKey>,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct HyperliquidRequest {
    /// The exchange endpoint's `action`, as JSON, without `hyperliquidChain` and `signatureChainId`.
    pub action: String,
    /// The L1 nonce; for a user-signed action, its `time` (or `nonce`) field, the same number.
    pub nonce: U64,
    pub reference: String,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct HyperliquidSignature {
    pub r: [u8; 32],
    pub s: [u8; 32],
    /// 27 or 28.
    pub v: u8,
}

#[derive(Clone, Debug)]
#[near(serializers = [borsh, json])]
pub struct HyperliquidOperation {
    pub op_id: OperationId,
    pub member: AccountId,
    pub role: String,
    /// The action as the exchange endpoint takes it (chain fields set by the vault).
    pub action: String,
    pub nonce: U64,
    pub digest: [u8; 32],
    pub consumptions: Vec<AllowanceConsumption>,
    pub signature: Option<HyperliquidSignature>,
    pub created_at_ns: U64,
}

fn read<T: BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key)
        .map(|bytes| T::try_from_slice(&bytes).unwrap_or_else(|_| env::panic_str("ERR_HL_STATE")))
}
fn write<T: BorshSerialize>(key: &[u8], value: &T) {
    env::storage_write(
        key,
        &borsh::to_vec(value).unwrap_or_else(|_| env::panic_str("ERR_HL_STATE")),
    );
}
fn key(prefix: &[u8], suffix: &[u8]) -> Vec<u8> {
    [prefix, suffix].concat()
}
pub(crate) fn permission_of(role: &str) -> Option<HyperliquidPermission> {
    read(&key(KEY_PERMISSION, role.as_bytes()))
}
pub(crate) fn set_permission(role: &str, permission: Option<HyperliquidPermission>) {
    let k = key(KEY_PERMISSION, role.as_bytes());
    match permission {
        None => {
            env::storage_remove(&k);
        }
        Some(p) => write(&k, &p),
    }
}
pub(crate) fn validate_permission(permission: &HyperliquidPermission) {
    require!(
        permission.assets.len() <= MAX_ASSETS && permission.builders.len() <= 8,
        "ERR_HL_PERMISSION"
    );
}
fn last_nonce() -> u64 {
    read(KEY_LAST_NONCE).unwrap_or(0)
}

fn chain(mainnet: bool) -> hyperliquid::Chain {
    if mainnet {
        hyperliquid::Chain::Mainnet
    } else {
        hyperliquid::Chain::Testnet
    }
}

/// The nonce a user-signed action carries in itself.
fn inner_nonce(action: &hyperliquid::UserAction) -> u64 {
    match action {
        hyperliquid::UserAction::UsdSend { time, .. }
        | hyperliquid::UserAction::SpotSend { time, .. }
        | hyperliquid::UserAction::Withdraw { time, .. } => *time,
        hyperliquid::UserAction::UsdClassTransfer { nonce, .. } => *nonce,
    }
}

/// The action admitted by the role, with what it charges to which budget.
pub(crate) fn admit(
    permission: &HyperliquidPermission,
    action: &hyperliquid::Action,
    company: &[u8; 20],
) -> Result<Vec<(AllowanceKey, u128)>, &'static str> {
    use hyperliquid::{Action, L1Action, UserAction};
    let mut charges: Vec<(AllowanceKey, u128)> = Vec::new();
    let mut charge =
        |key: AllowanceKey, amount: u128| match charges.iter_mut().find(|(k, _)| *k == key) {
            Some((_, total)) => *total = total.saturating_add(amount),
            None => charges.push((key, amount)),
        };
    match action {
        Action::L1(L1Action::Order {
            orders, builder, ..
        }) => {
            if let Some(b) = builder
                && !permission.builders.contains(&b.address)
            {
                return Err("ERR_HL_BUILDER");
            }
            if orders.is_empty() {
                return Err("parameterNotAllowed");
            }
            for order in orders {
                if !permission.assets.contains(&order.asset) {
                    return Err("ERR_HL_ASSET");
                }
                if permission.is_buy.is_some_and(|side| side != order.is_buy) {
                    return Err("ERR_HL_SIDE");
                }
                if permission.reduce_only && !order.reduce_only {
                    return Err("ERR_HL_REDUCE_ONLY");
                }
                if order.size.scaled() > permission.max_size.0 {
                    return Err("ERR_HL_SIZE");
                }
                let notional = order.notional().ok_or("ERR_HL_NOTIONAL")?;
                if notional > permission.max_notional.0 {
                    return Err("ERR_HL_NOTIONAL");
                }
                if let Some(budget) = permission.notional_allowance {
                    charge(budget, notional);
                }
            }
        }
        Action::L1(L1Action::Cancel { cancels }) => {
            if !permission.allow_cancel {
                return Err("FunctionNotAllowed");
            }
            if cancels
                .iter()
                .any(|c| !permission.assets.contains(&c.asset))
            {
                return Err("ERR_HL_ASSET");
            }
        }
        Action::L1(L1Action::UpdateLeverage {
            asset,
            is_cross,
            leverage,
        }) => {
            if !permission.assets.contains(asset) {
                return Err("ERR_HL_ASSET");
            }
            if *leverage == 0 || *leverage > permission.max_leverage {
                return Err("ERR_HL_LEVERAGE");
            }
            if *is_cross && !permission.allow_cross {
                return Err("ERR_HL_CROSS");
            }
        }
        Action::User(user) => {
            let budget = permission.transfer_allowance.ok_or("FunctionNotAllowed")?;
            let (destination, amount) = match user {
                UserAction::UsdSend {
                    destination,
                    amount,
                    ..
                }
                | UserAction::SpotSend {
                    destination,
                    amount,
                    ..
                }
                | UserAction::Withdraw {
                    destination,
                    amount,
                    ..
                } => (Some(destination), amount),
                UserAction::UsdClassTransfer { amount, .. } => (None, amount),
            };
            if destination.is_some_and(|d| d != company) {
                return Err("ERR_HL_DESTINATION");
            }
            charge(budget, amount.scaled());
        }
    }
    Ok(charges)
}

/// `n - s` on 32 big-endian bytes.
fn negate(s: &[u8; 32]) -> [u8; 32] {
    let mut out = [0u8; 32];
    let mut borrow = 0i16;
    for i in (0..32).rev() {
        let mut d = i16::from(SECP256K1_N[i]) - i16::from(s[i]) - borrow;
        borrow = 0;
        if d < 0 {
            d += 256;
            borrow = 1;
        }
        out[i] = d as u8;
    }
    out
}

/// r, s and v as Ethereum signers give them: s in the lower half of the order.
pub(crate) fn low_s(signature: &MpcSignature) -> HyperliquidSignature {
    ethereum_signature(signature)
}

fn ethereum_signature(signature: &MpcSignature) -> HyperliquidSignature {
    let mut r = [0u8; 32];
    r.copy_from_slice(&signature.big_r[1..33]);
    let mut half = SECP256K1_N;
    // n / 2, by a right shift of the big-endian bytes.
    let mut carry = 0u8;
    for byte in half.iter_mut() {
        let next = *byte & 1;
        *byte = (*byte >> 1) | (carry << 7);
        carry = next;
    }
    let (s, recovery_id) = if signature.s > half {
        (negate(&signature.s), signature.recovery_id ^ 1)
    } else {
        (signature.s, signature.recovery_id)
    };
    HyperliquidSignature {
        r,
        s,
        v: 27 + recovery_id,
    }
}

fn operation(op_id: &OperationId) -> HyperliquidOperation {
    read(&key(KEY_OPERATION, op_id)).unwrap_or_else(|| env::panic_str("ERR_OPERATION_NOT_FOUND"))
}
fn store(op: &HyperliquidOperation) {
    write(&key(KEY_OPERATION, &op.op_id), op);
}

#[allow(dead_code)]
#[ext_contract(ext_hl_self)]
trait ExtHyperliquidSelf {
    fn on_hyperliquid_signature(&mut self, op_id: OperationId);
}

// The entry points of this module: built only with `hyperliquid` (Cargo.toml, features).
#[cfg(feature = "hyperliquid")]
#[near]
impl Vault {
    pub fn get_hyperliquid_permission(&self, role: String) -> Option<HyperliquidPermission> {
        permission_of(&role)
    }

    pub fn get_hyperliquid_operation(&self, op_id: OperationId) -> Option<HyperliquidOperation> {
        read(&key(KEY_OPERATION, &op_id))
    }

    /// Dry run: would `execute_hyperliquid` accept this from `member`?
    pub fn check_hyperliquid(
        &self,
        role: String,
        member: AccountId,
        request: HyperliquidRequest,
    ) -> near_tokens::NearCheck {
        match self.hyperliquid_admitted(&role, &member, &request, env::block_timestamp()) {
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

    /// Agent: checked, charged, then signed by MPC with the company's EVM key.
    pub fn execute_hyperliquid(
        &mut self,
        role: String,
        request: HyperliquidRequest,
    ) -> PromiseOrValue<()> {
        self.assert_not_paused();
        let member = env::predecessor_account_id();
        let now = env::block_timestamp();
        let (charges, action, digest, _path) = self
            .hyperliquid_admitted(&role, &member, &request, now)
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
            // Nothing on NEAR settles a Hyperliquid action: spent once signed.
            budget.balance = U128(budget.balance.0.saturating_sub(amount));
            consumptions.push(AllowanceConsumption {
                key: allowance,
                amount: U128(amount),
                calls_only: false,
            });
        }
        let reference_key = ReferenceKey {
            role: role.clone(),
            reference: request.reference.clone(),
        };
        require!(
            !self.references.contains_key(&reference_key),
            "ERR_REFERENCE_ALREADY_USED"
        );
        let membership = self
            .memberships
            .get_mut(&MembershipKey {
                role: role.clone(),
                member: member.clone(),
            })
            .expect("ERR_MEMBERSHIP_NOT_FOUND");
        membership.used_uses = membership.used_uses.saturating_add(1);
        write(KEY_LAST_NONCE, &request.nonce.0);
        let op_id = self.next_agent_operation_id(&member, 0);
        self.references.insert(reference_key, op_id);
        let gate = self.gate(
            &role,
            crate::holds::VELOCITY_HYPERLIQUID,
            crate::holds::value_of(&consumptions),
            now,
        );
        store(&HyperliquidOperation {
            op_id,
            member: member.clone(),
            role: role.clone(),
            action,
            nonce: request.nonce,
            digest,
            consumptions,
            signature: None,
            created_at_ns: U64(now),
        });
        env::log_str(&format!(
            "OMNIROLES_HYPERLIQUID_OPERATION:{}",
            hex::encode(op_id)
        ));
        if self.hold_if_gated(
            crate::holds::HeldKind::Hyperliquid,
            op_id,
            &role,
            &member,
            gate,
            now,
        ) {
            return PromiseOrValue::Value(());
        }
        PromiseOrValue::Promise(self.start_hyperliquid(op_id))
    }

    #[private]
    pub fn on_hyperliquid_signature(
        &mut self,
        op_id: OperationId,
        #[callback_result] result: Result<MpcSignatureResponse, PromiseError>,
    ) {
        let mut op = operation(&op_id);
        let Ok(response) = result else {
            // MPC gave no signature: the budget is given back, never signed later (version 14).
            if op.signature.is_none() && !env::storage_has_key(&key(KEY_FAILED, &op_id)) {
                env::storage_write(&key(KEY_FAILED, &op_id), &[]);
                self.refund_spent(&op.consumptions);
                env::log_str(&format!(
                    "OMNIROLES_HYPERLIQUID_FAILED:{}",
                    hex::encode(op_id)
                ));
            }
            return;
        };
        let Some(signature) = Self::parse_mpc_signature(response) else {
            return;
        };
        let Some(address) = self.company_evm_address() else {
            return;
        };
        // Only a signature by the company key over this exact digest is kept.
        if !signature_matches(op.digest, &signature, address) {
            return;
        }
        op.signature = Some(ethereum_signature(&signature));
        store(&op);
        env::log_str(&format!(
            "OMNIROLES_HYPERLIQUID_SIGNED:{}",
            hex::encode(op_id)
        ));
    }

    /// Permissionless: a signature MPC published on NEAR whose callback failed.
    pub fn submit_hyperliquid_signature(&mut self, op_id: OperationId, signature: MpcSignature) {
        let mut op = operation(&op_id);
        require!(op.signature.is_none(), "ERR_SIGNATURE_ALREADY_SUBMITTED");
        require!(
            !env::storage_has_key(&key(KEY_FAILED, &op_id)),
            "ERR_OPERATION_FAILED"
        );
        let address = self.company_evm_address().expect("ERR_WALLET_NOT_DERIVED");
        require!(
            signature_matches(op.digest, &signature, address),
            "ERR_SIGNATURE_MISMATCH"
        );
        op.signature = Some(ethereum_signature(&signature));
        store(&op);
    }
}

impl Vault {
    /// The company's EVM address: one MPC path for every EVM chain.
    pub(crate) fn company_evm_address(&self) -> Option<[u8; 20]> {
        [1u64, 42161, 8453, 999, 84532, 421614, 11155111, 998]
            .iter()
            .find_map(|chain_id| self.wallets.get(chain_id).and_then(|w| w.address))
    }

    #[allow(clippy::type_complexity)]
    fn hyperliquid_admitted(
        &self,
        role: &str,
        member: &AccountId,
        request: &HyperliquidRequest,
        now: u64,
    ) -> Result<(Vec<(AllowanceKey, u128)>, String, [u8; 32], String), &'static str> {
        if request.reference.is_empty() {
            return Err("ERR_EMPTY_REFERENCE");
        }
        crate::types::request_size_ok(&request.reference, 0)?;
        if request.action.len() > MAX_ACTION_BYTES {
            return Err("ERR_HL_ACTION_TOO_LARGE");
        }
        self.member_may_act(role, member, now)?;
        let permission = permission_of(role).ok_or("TargetAddressNotAllowed")?;
        let company = self.company_evm_address().ok_or("ERR_WALLET_NOT_DERIVED")?;
        let action = hyperliquid::Action::parse(&request.action).map_err(|e| match e {
            hyperliquid::Error::AgentWallet => "ERR_HL_AGENT_WALLET",
            hyperliquid::Error::ActionType => "FunctionNotAllowed",
            _ => "ERR_HL_ACTION",
        })?;
        let nonce = request.nonce.0;
        if let hyperliquid::Action::User(user) = &action
            && inner_nonce(user) != nonce
        {
            return Err("ERR_HL_NONCE");
        }
        let now_ms = now / 1_000_000;
        if nonce <= last_nonce() || nonce.abs_diff(now_ms) > NONCE_WINDOW_MS {
            return Err("ERR_HL_NONCE");
        }
        let charges = admit(&permission, &action, &company)?;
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
        let chain = chain(self.settlement_config.mainnet);
        let digest = hyperliquid::signing_digest(&action, chain, None, nonce, None)
            .map_err(|_| "ERR_HL_ACTION")?;
        Ok((charges, action.to_json(chain), digest, Self::wallet_path(0)))
    }
}

impl Vault {
    pub(crate) fn drop_held_hyperliquid(&mut self, op_id: OperationId) {
        let op = operation(&op_id);
        self.refund_spent(&op.consumptions);
    }

    pub(crate) fn start_hyperliquid(&mut self, op_id: OperationId) -> Promise {
        let digest = read::<HyperliquidOperation>(&key(KEY_OPERATION, &op_id))
            .unwrap_or_else(|| env::panic_str("ERR_OPERATION_NOT_FOUND"))
            .digest;
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(MPC_SIGN_DEPOSIT)
            .with_static_gas(MPC_SIGN_GAS)
            .sign(MpcSignRequest {
                path: Self::wallet_path(0),
                payload_v2: MpcPayload::Ecdsa(hex::encode(digest)),
                domain_id: MPC_DOMAIN_ID,
            })
            .then(
                ext_hl_self::ext(env::current_account_id())
                    .with_static_gas(MPC_CALLBACK_GAS)
                    .on_hyperliquid_signature(op_id),
            )
    }
}

/// Forgets a signed or failed action (purge.rs).
pub(crate) fn purge_one(op_id: &OperationId, now: u64) -> bool {
    let Some(op) = read::<HyperliquidOperation>(&key(KEY_OPERATION, op_id)) else {
        return false;
    };
    let ended = op.signature.is_some() || env::storage_has_key(&key(KEY_FAILED, op_id));
    if !ended
        || crate::holds::held(op_id).is_some()
        || !crate::purge::old_enough(op.created_at_ns.0, now)
    {
        return false;
    }
    env::storage_remove(&key(KEY_OPERATION, op_id));
    env::storage_remove(&key(KEY_FAILED, op_id));
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::{test_utils::VMContextBuilder, testing_env};

    const AGENT: &str = "agent.testnet";
    const NOTIONAL: AllowanceKey = [3; 32];
    const MOVES: AllowanceKey = [4; 32];
    const COMPANY: [u8; 20] = [0xab; 20];
    /// 2026-12-01 in ms; the block time in ns follows.
    const NOW_MS: u64 = 1_796_000_000_000;

    fn context(caller: &str) {
        testing_env!(
            VMContextBuilder::new()
                .current_account_id("vault.testnet".parse().unwrap())
                .predecessor_account_id(caller.parse().unwrap())
                .signer_account_id(caller.parse().unwrap())
                .block_timestamp(NOW_MS * 1_000_000)
                .prepaid_gas(Gas::from_tgas(300))
                .build()
        );
    }

    fn permission() -> HyperliquidPermission {
        HyperliquidPermission {
            assets: vec![0, 1],
            is_buy: None,
            reduce_only: false,
            max_size: U128(10 * 100_000_000),
            // 5,000 USD.
            max_notional: U128(5_000 * 100_000_000),
            notional_allowance: Some(NOTIONAL),
            max_leverage: 3,
            allow_cross: false,
            allow_cancel: true,
            builders: vec![],
            transfer_allowance: Some(MOVES),
        }
    }

    fn vault() -> Vault {
        near_sdk::mock::with_mocked_blockchain(|b| {
            b.take_storage();
        });
        context("owner.testnet");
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
            421614,
            ChainWallet {
                chain_id: 421614,
                mpc_path: "omniroles/evm".into(),
                derived_public_key: None,
                address: Some(COMPANY),
                next_nonce: 0,
                active_operation: None,
                in_flight: Vec::new(),
            },
        );
        v.apply_rule_change(
            RuleChange::SetRole {
                role: "perps".into(),
                config: Vault::dao_gas_config(),
            },
            1,
        );
        v.apply_rule_change(
            RuleChange::GrantMembership {
                role: "perps".into(),
                member: AGENT.parse().unwrap(),
                kind: MembershipKind::Agent,
                starts_at_ns: U64(0),
                ends_at_ns: None,
                max_uses: None,
            },
            1,
        );
        for (key, balance) in [(NOTIONAL, 8_000u128), (MOVES, 100u128)] {
            v.apply_rule_change(
                RuleChange::SetAllowance {
                    key,
                    balance: U128(balance * 100_000_000),
                    refill: U128(0),
                    max_refill: U128(balance * 100_000_000),
                    period_ns: 0,
                },
                1,
            );
        }
        v.apply_rule_change(
            RuleChange::SetHyperliquidPermission {
                role: "perps".into(),
                permission: Some(permission()),
            },
            1,
        );
        v
    }

    fn order(asset: u32, is_buy: bool, px: &str, sz: &str, reduce_only: bool) -> String {
        format!(
            r#"{{"type":"order","orders":[{{"a":{asset},"b":{is_buy},"p":"{px}","s":"{sz}","r":{reduce_only},"t":{{"limit":{{"tif":"Gtc"}}}}}}],"grouping":"na"}}"#
        )
    }

    fn request(action: String, nonce: u64, reference: &str) -> HyperliquidRequest {
        HyperliquidRequest {
            action,
            nonce: U64(nonce),
            reference: reference.into(),
        }
    }

    fn reason(v: &Vault, req: HyperliquidRequest) -> Option<String> {
        v.check_hyperliquid("perps".into(), AGENT.parse().unwrap(), req)
            .reason
    }

    #[test]
    fn an_order_within_the_role_is_admitted() {
        let v = vault();
        context(AGENT);
        // 0.05 at 60,000: 3,000 USD.
        assert_eq!(
            reason(
                &v,
                request(order(0, true, "60000", "0.05", false), NOW_MS, "a")
            ),
            None
        );
    }

    #[test]
    fn orders_outside_the_role_are_refused() {
        let v = vault();
        context(AGENT);
        let cases = [
            (order(5, true, "1", "1", false), "ERR_HL_ASSET"),
            (order(0, true, "60000", "0.1", false), "ERR_HL_NOTIONAL"),
            (order(1, true, "0.1", "11", false), "ERR_HL_SIZE"),
        ];
        for (action, expected) in cases {
            assert_eq!(
                reason(&v, request(action, NOW_MS, "a")).as_deref(),
                Some(expected)
            );
        }
    }

    #[test]
    fn side_and_reduce_only_are_enforced() {
        let mut v = vault();
        context("owner.testnet");
        let mut p = permission();
        p.is_buy = Some(false);
        p.reduce_only = true;
        v.apply_rule_change(
            RuleChange::SetHyperliquidPermission {
                role: "perps".into(),
                permission: Some(p),
            },
            1,
        );
        context(AGENT);
        assert_eq!(
            reason(&v, request(order(0, true, "1", "1", true), NOW_MS, "a")).as_deref(),
            Some("ERR_HL_SIDE")
        );
        assert_eq!(
            reason(&v, request(order(0, false, "1", "1", false), NOW_MS, "a")).as_deref(),
            Some("ERR_HL_REDUCE_ONLY")
        );
        assert_eq!(
            reason(&v, request(order(0, false, "1", "1", true), NOW_MS, "a")),
            None
        );
    }

    #[test]
    fn leverage_is_capped_and_cross_refused() {
        let v = vault();
        context(AGENT);
        let lev = |l: u32, cross: bool| {
            format!(r#"{{"type":"updateLeverage","asset":0,"isCross":{cross},"leverage":{l}}}"#)
        };
        assert_eq!(reason(&v, request(lev(3, false), NOW_MS, "a")), None);
        assert_eq!(
            reason(&v, request(lev(4, false), NOW_MS, "a")).as_deref(),
            Some("ERR_HL_LEVERAGE")
        );
        assert_eq!(
            reason(&v, request(lev(2, true), NOW_MS, "a")).as_deref(),
            Some("ERR_HL_CROSS")
        );
    }

    #[test]
    fn funds_move_only_to_the_company_and_within_budget() {
        let v = vault();
        context(AGENT);
        let send = |to: &str, amount: &str| {
            format!(
                r#"{{"type":"usdSend","destination":"{to}","amount":"{amount}","time":{NOW_MS}}}"#
            )
        };
        let company = format!("0x{}", hex::encode(COMPANY));
        assert_eq!(reason(&v, request(send(&company, "10"), NOW_MS, "a")), None);
        assert_eq!(
            reason(
                &v,
                request(
                    send("0x000000000000000000000000000000000000dead", "10"),
                    NOW_MS,
                    "a"
                )
            )
            .as_deref(),
            Some("ERR_HL_DESTINATION")
        );
        assert_eq!(
            reason(&v, request(send(&company, "101"), NOW_MS, "a")).as_deref(),
            Some("ERR_ALLOWANCE_EXCEEDED")
        );
        // The nonce given must be the action's own time.
        assert_eq!(
            reason(&v, request(send(&company, "10"), NOW_MS + 1, "a")).as_deref(),
            Some("ERR_HL_NONCE")
        );
    }

    #[test]
    fn agent_wallets_are_refused() {
        let v = vault();
        context(AGENT);
        let approve = format!(
            r#"{{"type":"approveAgent","agentAddress":"0x{}","agentName":"bot","nonce":{NOW_MS}}}"#,
            hex::encode([1u8; 20])
        );
        assert_eq!(
            reason(&v, request(approve, NOW_MS, "a")).as_deref(),
            Some("ERR_HL_AGENT_WALLET")
        );
    }

    #[test]
    fn nonces_must_be_fresh_and_increasing() {
        let mut v = vault();
        context(AGENT);
        assert_eq!(
            reason(
                &v,
                request(
                    order(0, true, "1", "1", false),
                    NOW_MS - NONCE_WINDOW_MS - 1,
                    "a"
                )
            )
            .as_deref(),
            Some("ERR_HL_NONCE")
        );
        let _ = v.execute_hyperliquid(
            "perps".into(),
            request(order(0, true, "1", "1", false), NOW_MS, "a"),
        );
        assert_eq!(
            reason(&v, request(order(0, true, "1", "1", false), NOW_MS, "b")).as_deref(),
            Some("ERR_HL_NONCE")
        );
        assert_eq!(
            reason(
                &v,
                request(order(0, true, "1", "1", false), NOW_MS + 1, "b")
            ),
            None
        );
    }

    #[test]
    #[should_panic(expected = "ERR_REFERENCE_ALREADY_USED")]
    fn a_replayed_reference_is_refused() {
        let mut v = vault();
        context(AGENT);
        let _ = v.execute_hyperliquid(
            "perps".into(),
            request(order(0, true, "1", "1", false), NOW_MS, "a"),
        );
        let _ = v.execute_hyperliquid(
            "perps".into(),
            request(order(0, true, "1", "1", false), NOW_MS + 1, "a"),
        );
    }

    #[test]
    fn execution_spends_the_notional_and_signs_the_sdk_digest() {
        let mut v = vault();
        context(AGENT);
        let action = order(0, true, "60000", "0.05", false);
        let _ = v.execute_hyperliquid("perps".into(), request(action.clone(), NOW_MS, "a"));
        assert_eq!(
            v.allowances.get(&NOTIONAL).unwrap().balance.0,
            5_000 * 100_000_000
        );
        let op_id = *v
            .references
            .get(&ReferenceKey {
                role: "perps".into(),
                reference: "a".into(),
            })
            .unwrap();
        let op = v.get_hyperliquid_operation(op_id).unwrap();
        let parsed = hyperliquid::Action::parse(&action).unwrap();
        let expected =
            hyperliquid::signing_digest(&parsed, hyperliquid::Chain::Testnet, None, NOW_MS, None)
                .unwrap();
        assert_eq!(op.digest, expected);
    }

    #[test]
    fn signatures_are_given_in_low_s_form() {
        let high = MpcSignature {
            big_r: [&[2u8][..], &[7u8; 32][..]].concat(),
            s: SECP256K1_N.map(|b| b.saturating_sub(1)),
            recovery_id: 0,
        };
        let sig = ethereum_signature(&high);
        assert_eq!(sig.v, 28);
        assert!(sig.s < SECP256K1_N);
        assert_eq!(&sig.r, &[7u8; 32]);
    }
}
