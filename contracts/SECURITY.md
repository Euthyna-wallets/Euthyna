# Contracts: security checklist

Each item of NEAR's smart contract security checklist
(https://docs.near.org/smart-contracts/security/checklist), with where it stands
in these contracts. This is a working list for the audit (#249): it replaces
neither the audit nor its threat model.

Status: **done**, **by design** (the reason is given), **open** (an issue or a
next step names it).

## Access control

| Item | Status |
|---|---|
| Every public method is meant to be public | **by design.** These vault methods take no caller check and are public on purpose: `execute_rule_change` (after its delay), `start_dao_transaction` (after its veto window), `settle*`, `release*` and `expire_operation` (on a proof or a deadline), `submit_signature` (only a signature that recovers the vault's wallet for the exact digest), `cancel_nonce` (after `cancel_after_ns`), `follow_bank_signer` and `run_standing_order` (only what was voted). The owner contract's `act` checks the passkeys' signatures, not the caller. Every other state-changing method checks its caller. |
| Callbacks are private | **done.** Every `on_*` callback is `#[private]`. `shares::ft_on_transfer` is public as NEP-141 requires, and accepts only its revenue token (checked against the predecessor). |
| Explicit policy for initialization, ownership and admin changes | **done.** Each contract has one `#[init]`; the vault's `migrate` is `#[private]`, run on its own code after a governed upgrade. The vault's owner is set at init and has no setter; its council changes only by a `SetCouncil` rule, with the rule delay. The owner contract has no admin and no upgrade. |
| The right account in each check (`predecessor` vs `signer`) | **open:** to review method by method in the audit. |
| One yoctoNEAR on sensitive methods | **by design: not used.** Agents call with function-call keys, which cannot attach a deposit. Owner actions come from the owner contract, which checks the passkeys itself. |
| Bounds on inputs and sizes | **done** for references (140 characters) and EVM calldata (16 KiB): `types::request_size_ok`, checked before anything is stored. Bank references, memos, labels and lists already had bounds. **open:** a full pass over every `Vec` and `String` argument. |
| Duplicates refused in lists that must be distinct | **done** in the owner contract (distinct passkeys toward the threshold). **open:** review the vault's list arguments. |

## State and storage

| Item | Status |
|---|---|
| Users pay for the storage they cause | **by design:** the vault pays for its own operations from its balance; what an agent can make it store is bounded per operation (above), and one operation per wallet and chain is active at a time (`MAX_IN_FLIGHT`). **open:** references are kept forever, so a monitor on the vault's storage balance is needed. |
| A unique prefix per collection | **done:** collections use distinct byte prefixes; the newer state lives under raw keys (`bank:`, `spx:`…). |
| Overflow checks in release builds | **done:** `overflow-checks = true` in `[profile.release]`. |
| Invariants true at the end of every receipt | **open:** to write down per contract for the audit. |

## Funds and cross-contract calls

| Item | Status |
|---|---|
| Lock before scheduling, restore only on reported failure | **by design:** budgets are reserved at `prepare` and released only on expiry, cancellation or a proved failure. |
| Callbacks handle success and failure | **open:** 5 sandbox tests about settlement and upgrade fail on main (#251). |
| No spending of funds tied to pending operations | **by design:** reservations, and one active operation per wallet and chain. |

## Testing and operations

| Item | Status |
|---|---|
| Reproducible builds, deployed code hash verified | **done** for the build: `build.sh` in a pinned image; the workflow checks `res/*.wasm` against it. **open:** check deployed code hashes against tagged builds (#240). |
| Known vulnerabilities in dependencies | **done:** `cargo audit` in the workflow; the two ignored advisories are explained in `.cargo/audit.toml` (test tooling only). |
| Monitoring and alerts (failed callbacks, storage, withdrawals) | **open** (#249). |
| Incident plan: who pauses, who communicates | **open** (#249). `pause`, `suspend_member` and the emergency stop exist. |
