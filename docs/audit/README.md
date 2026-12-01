# Security review before mainnet

An internal review of the contracts and of the API's sensitive paths, made on 2026-12-01 on
`main` after #301's predecessors (owners by wallet, protocol roles, Hyperliquid). It prepares an
external audit; it does not replace one. Each finding has a test that reproduces it: a fixed
finding's test failed before its fix.

## Scope

| Part | Where | Why it matters |
|---|---|---|
| Vault | `contracts/vault` | Holds the company's assets on NEAR and signs, through NEAR MPC, for its wallets on EVM chains, Solana and Hyperliquid. Every agent operation is checked here. |
| Owners and recovery | `vault/src/owners.rs`, `recovery.rs`, `signers.rs` | Who may change the rules: ed25519 (NEAR), EIP-712 (EVM), ed25519 text (Solana), WebAuthn P-256 (passkeys); guardians and their delay. |
| Protocol roles | `vault/src/near_calls.rs`, `solana_programs.rs`, `hyperliquid_roles.rs`, `contracts/hyperliquid` | What an agent may call on NEAR, Solana and Hyperliquid. |
| Nomos | `contracts/nomos` | Publishes vault versions (global contracts by hash) and creates vaults with no access key. |
| Email recovery | `contracts/email-recovery` | Verifies ZK Email proofs; its keeper adds DKIM keys. |
| API | `apps/api` | Sign-in, account creation, owner actions and agent relays: it relays and pays gas, the contracts decide. |

Out of scope here: the Nia server and nia-edge (their own repositories and reviews), the Noah bank
integration, the hackathon market, Rob the Agent.

## Threat model

- **A compromised agent** (prompt injection, stolen key): must not move more than its roles allow,
  nor change a rule, an owner or the code.
- **A compromised Euthyna** (API, relayer keys, Fly or Cloudflare account): relays and pays, but
  holds no right on an account. It can withhold service; it must not move funds or forge an
  owner's approval.
- **A phishing page or a compromised site near the console**: must not obtain an owner's approval
  for something the owner did not mean.
- **Some owners or guardians compromised**, below their threshold: change nothing alone; above it,
  the owners' delay leaves time to cancel.
- **Agents as owners** (`agents_alone`): a person among the owners keeps a veto over anything that
  would remove it.

## Invariants the code holds

1. A vault has no access key; it acts by its own methods only.
2. An owner action runs once, before its expiry, signed by its threshold of distinct owners, over a
   challenge that binds the domain, the vault, the action id, the expiry and the action itself.
3. A change of owners, their delay, the guardians, and (while agents decide alone) an upgrade, wait
   the owners' delay; while agents decide alone a person among the owners can veto them alone.
4. An agent's operation is admitted only if a role of its membership permits it exactly, within
   its budgets; budgets are reserved before the call and released or spent after.
5. The vault builds what MPC signs from fields it checked: never a hash the caller gave.
6. Recovery by guardians replaces the owners only after its delay, and the owners may cancel it.

## Where money goes

- NEAR: `execute_near_call` and NEP-141 transfers, from the vault account, charged to budgets.
- EVM: operations prepared, co-signed above thresholds, signed by MPC, relayed by Euthyna, settled
  against the receipt.
- Solana: legacy messages built by the vault (fee payer and only signer), signed by MPC.
- Hyperliquid: L1 and user-signed actions built and checked by the vault, signed by MPC.
- Euthyna's relayers pay NEAR gas and top up EVM and Solana fees: they hold no vault right.

## Findings

| Id | Severity | Finding | State |
|---|---|---|---|
| A-01 | High | While agents decided alone, an **upgrade** waited the rule delay only (60 s on testnet) and the person's veto did not cover it: the agents could replace the code, and every guardrail with it. | Fixed on branch `vault-audit-fixes` (next vault version): it waits the owners' delay and `human_veto` covers it. Test `agents_deciding_alone_cannot_upgrade_the_code_before_a_person_can_veto`. |
| A-02 | Medium | A NEAR call permission without a budget could attach up to its `max_deposit` to every call: no limit on the NEAR an agent sends that way. | Fixed on branch `vault-audit-fixes`: above 0.01 NEAR the deposit is charged to a budget (vault and SDK). Tests `a_deposit_above_storage_needs_a_budget`, SDK `near-call deposits`. |
| A-03 | Medium | A passkey's assertion was accepted from **any subdomain** of its relying party; console keys were made for `euthyna.io`, so any other `*.euthyna.io` site (docs, Nia, a Pages preview) could obtain an owner's approval. | Fixed on branch `vault-audit-fixes`: the relying party's own origin only, keys made for the console's host. Keys made for `euthyna.io` before must be added again. Test `a_passkey_needs_its_assertion_its_origin…` (case `https://docs.euthyna.xyz`). |
| A-04 | Medium | **What the owner reads is not checked.** Each kind of approval carries a free text (NEP-413 message, EIP-712 `action`, Solana text) next to the challenge; the vault checks the challenge, not that the text describes the action. A compromised console could show "Pause the agents" while asking for a change of owners. | Open. The console checks `checkOwnerPayload` before asking for a signature, but that is the code under attack. Fix proposed: the vault derives the text from the action (`describe(action)`) and requires it, so a wallet shows what it signs. Needs a design and a new version. |
| A-05 | Low | Solana program permissions without a budget let an agent repeat an admitted instruction without a total limit (only each instruction's own data checks). | Open, by design for read-only or self-directed instructions. Recommendation: the console requires a budget on any block that moves value; a per-role rate is a later option. |
| A-06 | Low | Guardian approvals have no expiry: an approval given long ago for a set of owners stays counted until that recovery completes, the guardians change, or the nonce moves. | Open. Recommendation: expire approvals after the recovery delay doubled. |
| A-07 | Info | The email guardian's subject carries 16 hex characters (64 bits) of the recovery challenge. Reusing a real email for another set of owners needs a 64-bit preimage. | Accepted; to widen if the circuit is rebuilt. |
| A-08 | Info | WebAuthn sign counters are not checked: a cloned authenticator is not detected. Replay is prevented by single-use challenges. | Accepted; most synced passkeys report 0. |
| A-09 | Info | `create_vault` names are first come: someone could take a name the API would choose. | Accepted: the API retries with another name. |

API checks made during the review (no finding):

- Sign-In with Ethereum refuses a message for another domain (401, checked against production with
  a throwaway key, which left one user without organization there) and uses each nonce once.
- Sign-in with Solana: the server writes the text (domain, address, nonce, times), the nonce is
  consumed once, the signature is checked with ed25519.
- Email codes: 6 digits, 10 minutes, 5 tries, 5 codes an hour per address, limits per IP; the
  same answer whether an account exists.
- Account creation: each owner's proof is bound to the creation challenge (one use, 10 minutes)
  and to this account; the setup action's id derives from that challenge.
- Owner actions: the API relays approvals; the vault verifies each one.

## Tests

- Vault: 163 unit tests (`cargo test -p vault --lib`), sandbox suites in `contracts/tests`.
- SDK, API and console: Vitest suites; `npm run verify`-like steps in CI.
- Each finding above names its test.

## Wasm

The contracts are built reproducibly (`cargo near build reproducible-wasm`, #301); the hashes of
the version an auditor reviews are those in `deployments/` for that commit.

## Before the external audit

1. Close A-04 (the vault derives what the owner reads).
2. Decide A-05 and A-06.
3. Freeze a commit, build it reproducibly, and hand this file, the threat model and the tests over.
