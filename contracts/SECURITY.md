# Contracts: security checklist

The 39 items of NEAR's smart contract security checklist
(https://docs.near.org/smart-contracts/security/checklist, read 2026-11-30),
in its order, with where each stands for the contracts that hold or move
money: the vault (OmniRoles) and the owner contract (passkeys). The other
contracts (nomos, dao-factory, leash, shares, registry, email-recovery,
sealed-orders) are named only where an item concerns them. This is a working
list for the audit (#249): it replaces neither the audit nor its threat model.

Status: **done**, **by design** (the reason is given), **n/a** (nothing in
these contracts does it), **open** (what is left, and where).

## Access control

| # | Item | Status |
|---|---|---|
| 1 | Every public method is intentionally public | **by design.** These vault methods take no caller check, on purpose: `execute_rule_change` (after its delay), `start_dao_transaction` (after its veto window), `settle*`, `release*` and `expire_operation` (on a proof or a deadline), `submit_signature` (only a signature that recovers the vault's wallet for the exact digest), `cancel_nonce` (after `cancel_after_ns`), `follow_bank_signer` and `run_standing_order` (only what was voted). The owner contract's `act` and the vault's `owner_act` check the owners' signatures, not the caller. Every other state-changing method checks its caller. |
| 2 | Internal methods and callbacks are `#[private]` | **done.** Every `on_*` method of the vault and the owner is `#[private]` (checked by script on 2026-11-30). `shares::ft_on_transfer` is public as NEP-141 requires (item 27). `ft_resolve_transfer` of `leash` and `test-ft` is now `#[private]` too: called directly it already failed (NEAR refuses a promise result that does not exist: the `leash` sandbox test shows it), so this is defence in depth. |
| 3 | Init, ownership and admin changes follow an explicit policy | **done.** One `#[init]` per contract; the vault's `migrate` is `#[private]`, run on its own code after a governed `Upgrade`. The vault's owner is set at init; its only change is `adopt_owners`, by that owner, once, which makes the vault its own multisig (owners and threshold under a raw key, changed only by `owner_act` with a threshold of owners, behind the owners' optional delay as a rule the council may veto; `queue_rule_change` refuses an owner change); its council changes only by a `SetCouncil` rule, after the rule delay. The owner contract has no admin and no upgrade. |
| 4 | Each check deliberately uses `predecessor` or `signer` | **done.** Every authorization uses `predecessor_account_id`; `signer_account_id` appears only in a unit test's context. |
| 5 | One yoctoNEAR on sensitive methods | **by design: not used.** Agents call with function-call keys, which cannot attach a deposit; owner actions come from the owner contract, which checks the passkeys itself. A stolen function-call key is bounded by the role, not by a deposit. |
| 6 | Bounds on inputs, amounts, collections, strings | **done.** References 140 characters and EVM calldata 16 KiB (`types::request_size_ok`, before anything is stored); role names 64 characters, 32 permissions a role, 64 conditions a permission, 1 KiB a condition value, 16 council members (`validate_rule_change`); address lists 256 entries a batch and 64-character labels; NEAR and Solana permissions 16 a role, 32 receivers each; bank lists, memos and labels bounded in `bank.rs`. Owner: 20 passkeys, 20 assertions a call (refused before any check), 8 calls and 280 Tgas an action, relying party names 260 bytes. Vault multisig (`owners.rs`, `signers.rs`): 20 owners (NEAR keys by NEP-413, EVM wallets by EIP-712 with `ecrecover`, `v` 27/28 and low `s` only, Solana wallets by an ed25519-signed text, passkeys by WebAuthn: relying party hash, an https origin on it, user present and verified, low-S P-256; each kind under its own message form, so one kind's signature never passes as another's), 20 approvals a call; owners declared agents (`OwnerAgents`, a declaration the owners approve, not a proof) reach the threshold alone only with `agents_alone`, at least one owner not declared an agent and an owner delay of 72 h or more, checked when the change is proposed and again when it applies, and then any one such person owner vetoes a queued owner change alone (`human_veto`, signed over its own domain); a plain `SetOwners` keeps who is an agent; a guardian is never an owner declared an agent; 16 calls and 250 Tgas an action, 1 KiB a signed message; an action id is used when its calls start and freed by `on_owner_act` if they fail, only the vault's owner-only methods (never a callback or `migrate`, which a call from the vault itself would pass). Recovery (`recovery.rs`): 10 guardians (signers of any kind above, or mailboxes the email-recovery contract approves for, only as the account it names), a threshold of distinct guardians over a challenge bound to the vault, a nonce and the new owners; the new owners are queued behind 1 h to 90 days, the owners cancel at once and the council may veto; one recovery at a time; the nonce moves on at each queue and at each change of guardians, so approvals never count twice. |
| 7 | Lists that must be distinct refuse duplicates | **done.** Council members, address-list entries, bank beneficiaries (by commitment), passkeys and the approvals of one action. Receiver and recipient lists are only membership tests: a duplicate changes nothing. |

## State and storage

| # | Item | Status |
|---|---|---|
| 8 | Users cover the state growth they cause | **by design, with one open point.** The vault pays for its own state from its balance; an agent can make it store one bounded operation at a time per wallet and chain (`MAX_IN_FLIGHT`). **open:** references are kept forever (they make a retry never pay twice), so the vault's storage balance needs a monitor (item 37). |
| 9 | A unique prefix per collection | **done.** Collections use distinct byte prefixes; the newer state lives under raw keys (`bank:`, `spx:`…). |
| 10 | Deleting data releases storage, with a refund policy | **by design.** Nothing a user funded is deleted: the vault pays its own storage, and what is removed (a role, a list entry, a beneficiary) frees the vault's own balance. |
| 11 | Overflow checks in release, or checked arithmetic | **done.** `overflow-checks = true` in `[profile.release]`; amounts use `checked_*` or `saturating_*` where an overflow must not panic. |
| 12 | Invariants hold at the end of every receipt | **open.** To write down per contract for the audit (an operation's reservation equals its allowance's `reserved`; one active operation per wallet and chain). |

## Funds

| # | Item | Status |
|---|---|---|
| 13 | Balances debited or locked before a transfer is scheduled | **done.** `prepare` reserves the allowance before anything leaves; NEAR token transfers reserve before `ft_transfer`. |
| 14 | Enough liquid balance for storage and refunds | **open.** No refund is owed to users (item 10), but the vault's balance must cover its storage and MPC deposits: monitor (item 37). |
| 15 | Deposits, fees, rounding, refunds, failed transfers explicit | **done.** Fees are fixed by the role (`gas_limit`, `max_fee_per_gas`, `max_total_fee`); a failed or expired operation releases its reservation; amounts are integers in the token's units, no rounding. |
| 16 | No spending of funds tied to a pending operation | **done.** Reservations, and one active operation per wallet and chain. |

## Cross-contract calls

| # | Item | Status |
|---|---|---|
| 17 | A callback where a result must be read, settled or refunded | **done.** MPC signature, wallet key, settlement proof, upgrade code, NEAR transfer, Solana signature and settlement each have their callback. |
| 18 | Callbacks private, both outcomes handled, gas from the measured worst case | **done** for private and both outcomes (`#[callback_result]` everywhere). **open:** static gas (15 and 25 Tgas) is not yet derived from a measured worst case: to measure in the sandbox for the audit. |
| 19 | Safe if the callback itself fails | **done.** A callback that panics leaves the operation `PossiblySigned` or `Prepared`, which a proof, a deadline (`expire_operation`, `release_unconfirmed`) or `cancel_nonce` settles later. Its inputs are bounded (item 6). |
| 20 | A pending operation records what settles it once | **done.** The operation keeps its member, role, request, reservation and state; settling checks the state first and moves it once. |
| 21 | Expected callback failures clean up without panicking | **done.** A failed MPC answer or a proof that does not match returns and leaves the operation for a deadline; settlement sandbox tests cover a bogus proof, a timeout and a failed cancellation. |
| 22 | NEAR returned by a failed call is refunded to the user | **n/a.** Only the vault's own NEAR is attached (MPC deposits); it returns to the vault. |
| 23 | Withdrawals lock first, restore only on reported failure | **done.** Same path as item 13; a NEAR transfer's reservation is released only by `on_near_transfer` reporting the failure, or by its deadline. |
| 24 | Deposits credited only after the callback reports success | **n/a.** The vault credits no user balance. |
| 25 | Safe if another public method runs before the callback | **done.** Every callback re-reads the operation and acts only from the state it expects (`PossiblySigned`, …); a second `settle` before the first callback cannot settle twice. |
| 26 | The initiating method returns its `Promise` | **done.** `authorize`, `settle*`, `request_wallet`, `execute_near` and the owner's `act` return their promise. |

## Fungible-token transfer calls

| # | Item | Status |
|---|---|---|
| 27 | `ft_on_transfer` accepts only expected tokens, returns the unused amount | **n/a** for the vault and the owner (they receive no `ft_transfer_call`). `shares` and `leash` accept only their configured token, checked against the predecessor. |
| 28 | `ft_resolve_transfer` private and bounded | **n/a.** None of these contracts is a token. |

## Economic design

| # | Item | Status |
|---|---|---|
| 29 | No first-come secrets that can be front-run | **n/a.** No reward. Sealed orders commit before they reveal. |
| 30 | Per-account limits do not assume one account per person | **by design.** Limits are per role and allowance, not per account; members are granted by the owner, so new accounts get nothing. |
| 31 | Randomness fit for the value at risk | **n/a.** No randomness. |
| 32 | No profit from repeating, aborting, splitting or reordering | **done** for repeating (one reference pays once), aborting (the reservation comes back, never more) and splitting (an allowance is charged per transfer, a velocity limit per window). **open:** reordering across chains, for the audit. |

## Testing and operations

| # | Item | Status |
|---|---|---|
| 33 | Unit tests: authorization, bounds, arithmetic, invariants | **done** for authorization, bounds (`rule_bound_tests`, `request_size_tests`, the owner's) and allowances. Invariants follow item 12. |
| 34 | Sandbox tests: failed promises, low gas, callbacks, refunds, repeats, concurrency | **done** except low gas: `settlement`, `attacks` and `vault_operations` cover failed and pending proofs, cancellations, repeated references and in-flight operations. **open:** callbacks run with too little gas (item 18). |
| 35 | Upgrades preserve state and stay access-controlled | **done.** `Upgrade` is a governed rule with the rule delay; the sandbox upgrade test reads state from before; retired fields stay in the layout (#241). The owner contract cannot be upgraded. |
| 36 | Reproducible artifacts, deployed code hash verified | **done.** Each contract is built with `cargo near build reproducible-wasm` (NEP-330) in the image its `Cargo.toml` pins by digest, and names this repository and its commit in `contract_source_metadata`. `res/BUILD` records that commit; `contracts-wasm.yml` rebuilds it on every change and requires the same bytes and no contract source changed since (`build-reproducible.sh --verify`). A deployed contract is checked from its own metadata: rebuild the commit it names, compare its code hash. |
| 37 | Monitoring: withdrawals, storage growth, repeated failures | **open** (#249). |
| 38 | Alerts on every failed callback receipt | **open** (#249). |
| 39 | A response plan: who pauses, upgrades, communicates | **open** (#249). The means exist: `pause` (owner or council), `suspend_member`, Nia's emergency stop, a governed `Upgrade`. |

## Beyond the list

- Known vulnerabilities in dependencies: `cargo audit` in the workflow; the two
  advisories ignored are explained in `.cargo/audit.toml` (test tooling only).
