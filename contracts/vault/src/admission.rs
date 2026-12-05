//! What every agent operation goes through before it is signed, whatever its chain: the role and
//! the membership may act, the budget is reserved, the membership's use and the role are held,
//! and the reference is claimed. One place, so that a rule changed here holds on every chain.
use crate::*;

impl Vault {
    /// The role and the membership: not paused, the role enabled and without a retired Guard, the
    /// membership active, started, not ended and with a use left.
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
        // A role voted with a Guard before #241 waits for a vote without it.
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
        // The same test as EVM operations, under one name for every other chain.
        match Self::membership_unavailable(membership, now) {
            Some(_) => Err("ERR_MEMBERSHIP_UNAVAILABLE"),
            None => Ok(()),
        }
    }

    /// Reserves `amount` of a budget, refilled to `now`; panics past what is left.
    pub(crate) fn reserve_budget(&mut self, key: &AllowanceKey, amount: u128, now: u64) {
        let budget = self
            .allowances
            .get_mut(key)
            .expect("ERR_ALLOWANCE_NOT_FOUND");
        Self::refill_allowance(budget, now);
        require!(
            amount <= budget.balance.0.saturating_sub(budget.reserved.0),
            "ERR_ALLOWANCE_EXCEEDED"
        );
        budget.reserved = U128(budget.reserved.0.saturating_add(amount));
    }

    /// Holds a use of the membership and the role, claims the reference (once per role, ever)
    /// and gives the operation its id.
    pub(crate) fn open_agent_operation(
        &mut self,
        role: &str,
        member: &AccountId,
        reference: &str,
    ) -> OperationId {
        self.open_agent_operation_on(role, member, reference, 0)
    }

    /// `open_agent_operation` for an operation whose id names its EVM chain (a bank payout).
    pub(crate) fn open_agent_operation_on(
        &mut self,
        role: &str,
        member: &AccountId,
        reference: &str,
        chain_id: u64,
    ) -> OperationId {
        self.reserve_membership_use(&MembershipKey {
            role: role.to_owned(),
            member: member.clone(),
        });
        let reservations = self.role_reservations.entry(role.to_owned()).or_insert(0);
        *reservations = reservations.saturating_add(1);
        let reference_key = ReferenceKey {
            role: role.to_owned(),
            reference: reference.to_owned(),
        };
        require!(
            !self.references.contains_key(&reference_key),
            "ERR_REFERENCE_ALREADY_USED"
        );
        let op_id = self.next_agent_operation_id(member, chain_id);
        self.references.insert(reference_key, op_id);
        op_id
    }

    /// Ends an agent operation whose role and membership use were held: lets the role go, and
    /// counts the use when `spent` (the operation may have run), gives it back otherwise.
    pub(crate) fn close_agent_operation(&mut self, role: &str, member: &AccountId, spent: bool) {
        let reservations = self
            .role_reservations
            .get_mut(role)
            .expect("ERR_ROLE_RESERVATION_MISSING");
        *reservations = reservations.saturating_sub(1);
        let membership = self
            .memberships
            .get_mut(&MembershipKey {
                role: role.to_owned(),
                member: member.clone(),
            })
            .expect("ERR_MEMBERSHIP_NOT_FOUND");
        membership.reserved_uses = membership.reserved_uses.saturating_sub(1);
        if spent {
            membership.used_uses = membership.used_uses.saturating_add(1);
        }
    }

    /// Ends a budget reservation: spends it when `spent`, gives it back otherwise.
    pub(crate) fn settle_budget(&mut self, consumption: &AllowanceConsumption, spent: bool) {
        let budget = self
            .allowances
            .get_mut(&consumption.key)
            .expect("ERR_ALLOWANCE_NOT_FOUND");
        budget.reserved = U128(budget.reserved.0.saturating_sub(consumption.amount.0));
        if spent {
            budget.balance = U128(budget.balance.0.saturating_sub(consumption.amount.0));
        }
    }

    /// Spends `amount` of a budget at once, refilled to `now`: for what nothing on NEAR settles
    /// later (a signature, a Bitcoin input). Panics past what is left.
    pub(crate) fn spend_budget(&mut self, key: &AllowanceKey, amount: u128, now: u64) {
        let budget = self
            .allowances
            .get_mut(key)
            .expect("ERR_ALLOWANCE_NOT_FOUND");
        Self::refill_allowance(budget, now);
        require!(
            amount <= budget.balance.0.saturating_sub(budget.reserved.0),
            "ERR_ALLOWANCE_EXCEEDED"
        );
        budget.balance = U128(budget.balance.0 - amount);
    }

    /// For an operation spent at once: counts the membership's use, claims the reference (once per
    /// role, ever) and gives the operation its id. The role is not held: nothing settles later.
    pub(crate) fn open_spent_operation(
        &mut self,
        role: &str,
        member: &AccountId,
        reference: &str,
    ) -> OperationId {
        let reference_key = ReferenceKey {
            role: role.to_owned(),
            reference: reference.to_owned(),
        };
        require!(
            !self.references.contains_key(&reference_key),
            "ERR_REFERENCE_ALREADY_USED"
        );
        let membership = self
            .memberships
            .get_mut(&MembershipKey {
                role: role.to_owned(),
                member: member.clone(),
            })
            .expect("ERR_MEMBERSHIP_NOT_FOUND");
        membership.used_uses = membership.used_uses.saturating_add(1);
        let op_id = self.next_agent_operation_id(member, 0);
        self.references.insert(reference_key, op_id);
        op_id
    }

    /// Asks NEAR MPC to sign `payload` with the key derived for this vault at `path`.
    pub(crate) fn mpc_sign(&self, path: String, payload_v2: MpcPayload, domain_id: u64) -> Promise {
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(MPC_SIGN_DEPOSIT)
            .with_static_gas(MPC_SIGN_GAS)
            .sign(MpcSignRequest {
                path,
                payload_v2,
                domain_id,
            })
    }

    /// Asks NEAR MPC to attest a transaction on another chain (`verify_foreign_transaction`).
    pub(crate) fn mpc_verify(&self, request: foreign::VerifyArgs) -> Promise {
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_attached_deposit(NearToken::from_yoctonear(1))
            .with_static_gas(Gas::from_tgas(15))
            .verify_foreign_transaction(request)
    }

    /// The public key NEAR MPC derives for this vault at `path`, in `domain_id`.
    pub(crate) fn mpc_derive(&self, path: String, domain_id: u64) -> Promise {
        ext_mpc::ext(self.mpc_contract_id.clone())
            .with_static_gas(MPC_DERIVE_GAS)
            .derived_public_key(path, Some(env::current_account_id()), Some(domain_id))
    }
}
