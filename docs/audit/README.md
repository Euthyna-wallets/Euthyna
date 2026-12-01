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

Out of scope here: the Nia server and nia-edge (their own repositories and reviews), Noah's own
systems, the hackathon market, Rob the Agent. The bank integration's on-chain side (sealed payees,
`bank-payout` budgets, the bank signer enclave) is in scope; Noah is a trusted third party for the
fiat side (row below, `docs/bank.md`).

## Threat model

One actor per row: what it can do, what it aims at, what stops it in the code (with its test when
there is one), what is left, and whether that is in Euthyna's hands. **Outside Euthyna's control**
marks a risk Euthyna can only reduce or tell its clients about.

| Actor | Capability | Aims at | What stops it (where) | Residual risk | In Euthyna's control |
|---|---|---|---|---|---|
| Compromised agent | Holds an agent key; sends any request a role might accept | Move more than its roles allow; change a rule, an owner or the code | Roles checked by the vault (`execute_*`, budgets reserved first); owner changes need owners' signatures (`owner_act`); co-signers never itself (`ERR_SELF_COSIGN`) | Everything its roles allow, within their budgets; swaps at a bad price (A-10) | Yes (roles), the amounts are the client's choice |
| Agents deciding alone (`agents_alone`) | Reach the owners' threshold | Remove the person, its veto, or the code | Owners' delay ≥ 72 h and `human_veto` over owner changes and upgrades (`agents_deciding_alone_cannot_upgrade…`, A-01) | Anything else agents may do as owners (roles, budgets) | Yes |
| External attacker, not signed in (API, console) | HTTP requests from anywhere | Enumerate accounts, brute-force codes, forge a session, use the API as a proxy (SSRF), drive a signed-in browser (CSRF) | Cloudflare only (`cloudflare.ts`); SIWE domain and nonce (checked in production); rate limits counted in PostgreSQL, shared by every machine and kept across deploys (A-12, `quota.integration.test.ts`, `auth-rate-limit.integration.test.ts`); email codes: 5 tries, 5 codes/h, same answer whatever the address (`email-signup.test.ts`); session cookie `__Secure-…; HttpOnly; Secure; SameSite=Lax` (seen in production); the console API refuses another `Origin` (403, seen in production); webhooks only to public https addresses, pinned, no redirect (`assertPublicWebhook`); no ABI or registry URL is fetched from user input | Fixed-window limits: a burst at a window's edge can use two windows' worth (A-12 fixed: the counts are in PostgreSQL) | Yes |
| Phishing site or another `*.euthyna.io` site | Serves content under a subdomain of the passkeys' relying party | Obtain an owner's passkey approval | The vault requires the challenge, user verification and an https origin under `euthyna.io`; better-auth checks the console's exact origin for sign-in | Accepted by design (A-03): any content served under `*.euthyna.io` may obtain an owner approval | Partly: DNS and hosting are Euthyna's, users' browsers are not |
| Console served compromised (modified JS) | Shows anything, asks wallets to sign anything | Get an owner to sign another action than the one shown | The vault derives the text from the action and checks every signature against it (A-04: `owner_action_text`, `owner_veto_text`, `recovery_text` in `contracts/vault/src/owners.rs`, `recovery.rs`; test `the_vault_writes_what_the_owners_read_and_checks_it_audit_a04`). EIP-712, Solana and NEP-413 wallets show that text. A passkey shows nothing readable, so passkey owners sign in the separate window `sign.euthyna.io` (`apps/sign`): a small page served apart from the console, under a strict CSP, that computes the challenge from the action, asks the vault for the same challenge and for its text, checks the signer is an owner, shows that text and only then asks the passkey | What remains is the signing page itself, frozen and published with its hashes (`dist/BUILD.txt`). Vaults older than A-04 keep the former behaviour until they upgrade | Yes |
| Noah, the bank partner (trusted third party for the fiat side) | Verifies holders (KYC, KYB), holds euros between bank and chain, converts, pays bank accounts; its API key opens IBANs; its sandbox and production are its own | Pay the wrong bank account, keep or delay euros, misreport a transfer, refuse a holder | IBANs settle only in the account's own wallet, read from the vault (`destination_mismatch`); a payout leaves the vault only to the deposit address Noah gives for a payee the owners voted, sealed and checked against its commitment in the enclave, within the role's euro budget and ceiling (`bank-payout`, A-05); the payout key is the enclave's, readable only by vaults and one build (`docs/bank.md`) | Everything after the EURC reaches Noah: conversion, the bank transfer, the fiat in transit; Noah's view of a transfer is what the console shows | **Outside Euthyna's control** (contract and regulation are Noah's) |
| Malicious or upgraded protocol, token or counterparty | Changes a protocol's code behind a permitted address (proxies), issues a hostile token, moves prices | Drain what the vault sends to it, or the vault through approvals | Permissions name exact contracts, functions and arguments; recipient is the vault (`EqualToAvatar`); approvals bounded (`maxApproval`); budgets per period | A permitted protocol that upgrades or is exploited; a swap with `amountOutMinimum` 1 and any fee tier can be sandwiched or routed through a pool the attacker made (A-10) | Partly: protocol code and markets are **outside Euthyna's control** |
| NEAR MPC network | Holds the threshold key that signs for the vault's EVM, Solana and Hyperliquid wallets, and attests EVM transactions for settlement | Sign what the vault did not ask; attest a transaction that did not happen | The vault asks MPC to sign only payloads it built; settlement trusts MPC's attestation (`verify_foreign_transaction`) | Explicit trust assumption: fewer than the MPC threshold of NEAR's MPC participants collude. If they do, every wallet derived from it is theirs | **Outside Euthyna's control** |
| DKIM keys, mail provider, keeper | A provider signs mail (or its key leaks); the keeper adds or removes DKIM keys | Pass an email guardian's proof to start a recovery | Proofs checked on chain against keys the keeper added (`contracts/email-recovery`); keeper a DAO (`scripts/dkim-keeper-dao.mjs`); the recovery waits its delay and the owners may cancel it (`CancelRecovery`) | A provider or its leaked key can start a recovery; the owners must notice and cancel within the delay | The keeper yes; the providers **outside Euthyna's control** |
| Lying or inconsistent RPC | Returns false state or drops transactions | Make the API show wrong balances or states; make it relay against a false state | The vault decides from its own state on NEAR; EVM settlement needs MPC's attestation; endpoints fail over (`endpoints.ts`, `docs/rpc.md`) | Wrong displays and refused or delayed relays; reads are not compared across endpoints | Partly: the endpoints are third parties |
| Build chain and dependencies | A malicious npm or crate version, a compromised CI action | Ship code that signs or relays something else | Lockfiles; Actions pinned by commit; wasm rebuilt reproducibly and compared (#301); the vault holds no key Euthyna's code could use | A dependency of the console is the console compromised (see that row); the reproducible build proves what was built, not that the code is safe | Yes, with the upstream registries **outside Euthyna's control** |
| Euthyna insider | Deploys the API and console, holds relayer keys, Fly, Cloudflare, Nomos' owner, a DKIM DAO seat | Move funds, change rules, upgrade vaults | No access key on vaults; owners sign every change; Nomos publishes versions but upgrades are the owners' vote | Serve a modified console (see that row); stop relaying (denial of service); publish a malicious version that owners might vote | Yes (process, keys, reviews) |
| Malicious human member of a client organization | Holds a console account, perhaps a role or an approver seat | Spend, approve its own requests, change rules | Roles and budgets as for agents; never co-signs its own operation; owner changes need owners' signatures | What its roles and seats allow | The client's choice |
| Denial of service, griefing | Many sign-ups, requests, owner actions, queued changes | Spend the relayer's NEAR, fill storage, block queues | Sponsored account creation bounded per organization and per day (A-11, `account-creation.test.ts`); agent relays capped per day; owner actions need owners' signatures before any relay; API rate limits | Queued rule changes are not capped per vault | Yes |
| Owner's device or wallet compromised | Malware, a malicious browser extension, a phished seed phrase or a stolen phone holding an owner's key | Sign an owner action alone, or approve one the owner did not mean | One owner is one signature: the account's threshold of distinct owners signs every change; the wallet shows the vault's own text (A-04); owner changes and guardian changes wait the owners' delay, during which the other owners can see and cancel them | An account with a threshold of 1 is that owner: whoever holds the key decides. Passkeys synced by a platform account (Apple, Google) are as safe as that account | Partly: the threshold is the client's choice, the devices are **outside Euthyna's control** |
| Guardian's mailbox taken over | Sends mail from the guardian's address with its provider's genuine DKIM signature | Approve a recovery to owners of its choice | A guardian is one approval among the threshold the owners chose; the recovery waits its delay and any owner can cancel it (`CancelRecovery`); the console and the recovery page show the waiting recovery; an approval expires after 90 days (A-06) | A recovery whose threshold is 1 mailbox, with every owner unable to cancel in time | Partly: thresholds and delay are the client's, mailboxes **outside Euthyna's control** |
| Invitation link intercepted, console account taken over | Reads a person's mail or session | Join the organization, see its accounts, propose changes | The link is single-use, expires after 7 days, is stored as its SHA-256 only, and gives a console role, never a right on an account; resending kills the previous link; every change to an account still needs its owners' signatures (`invitations.ts`, tests) | What a console member sees (accounts, requests, journal); proposing changes that owners then refuse | Yes |
| Bank signer enclave (OutLayer, Intel TDX) and its operator | Runs the signer that holds Noah's request-signing key; the operator schedules executions | Pay a bank account the owners did not vote, leak IBANs | The secret opens only for one WASM hash and only when the caller is a vault; the code refuses any caller but the vault named in its input; IBANs are sealed and checked against their commitment inside the enclave; the vault bounds the euro amount (`docs/bank.md`) | A break of TDX attestation or of OutLayer's key release; the operator can refuse to run (denial of service) | **Outside Euthyna's control** (hardware and OutLayer), the signer's code yes |
| Cloudflare (DNS, Pages, Email Routing and Sending) | Serves every `euthyna.io` name, the console's front door, the recovery inbox and the outgoing mail | Serve another console or signing page, read or drop recovery mail, send mail as Euthyna | The vault checks what is signed whatever page asked (A-04); the signing page's hashes are published (`dist/BUILD.txt`); recovery mail is proved by its sender's DKIM, not by Cloudflare; Euthyna's mail carries only single-use links | A served page that asks a passkey (A-03 applies); dropped recovery mail delays a recovery | **Outside Euthyna's control** |
| Noah's sandbox verification left on | `NOAH_VERIFICATION=reliance` creates holders with made-up data | Open a real IBAN for an unverified holder | The API refuses to start with `reliance` unless its Noah key is a sandbox key (`server.ts`, `bank.ts`); production keeps Noah's hosted KYC/KYB page | None found | Yes |
| Hyperliquid | Its API is off chain; it orders nonces, holds the books, may reject or delay | Fill at bad prices, refuse a withdrawal, replay | The vault builds and checks each action (asset, side, size, leverage, notional budget, transfers only to the company's address), nonces increasing within ±10 min, `approveAgent` refused, sub-accounts unsupported | Hyperliquid's own solvency, liveness and matching | **Outside Euthyna's control** |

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
| A-01 | High | While agents decided alone, an **upgrade** waited the rule delay only (60 s on testnet) and the person's veto did not cover it: the agents could replace the code, and every guardrail with it. | Fixed in vault version `CRXyDD3FY3ZeknZVCNpvLzJgM4sy6D5iJPkQC5RaUE9E` (published on `euthyna-accounts.testnet`, 2026-12-01, reproducible build): it waits the owners' delay and `human_veto` covers it. Test `agents_deciding_alone_cannot_upgrade_the_code_before_a_person_can_veto`. |
| A-02 | Medium | A NEAR call permission without a budget could attach up to its `max_deposit` to every call: no limit on the NEAR an agent sends that way. | Fixed in vault version `CRXyDD3FY3ZeknZVCNpvLzJgM4sy6D5iJPkQC5RaUE9E` (published on `euthyna-accounts.testnet`, 2026-12-01, reproducible build): above 0.01 NEAR the deposit is charged to a budget (vault and SDK). Tests `a_deposit_above_storage_needs_a_budget`, SDK `near-call deposits`. |
| A-03 | Medium | A passkey's assertion is accepted from **any subdomain** of its relying party (`euthyna.io`). | **Accepted by design** (a future `recovery.euthyna.io` must sign too). Residual risk: any content served under `*.euthyna.io` (an XSS, a taken-over subdomain, a dangling CNAME) can obtain an owner's approval. Measures outside the contract: an inventory of `euthyna.io` DNS records reviewed at each change; no third-party content and no user-hosted pages under `euthyna.io`; a strict CSP on every subdomain; monitoring of CNAMEs that point to services no longer held. |
| A-04 | Medium (High for passkey owners) | **What the owner reads is not checked.** Each kind of approval carries a free text next to the challenge; the vault checks the challenge only. A compromised console could show "Pause the agents" while asking for a change of owners. A passkey shows no text at all. | Fixed in vault version `CRXyDD3FY3ZeknZVCNpvLzJgM4sy6D5iJPkQC5RaUE9E` (published on `euthyna-accounts.testnet`, 2026-12-01, reproducible build). The vault derives the text from the action: the vault, each change in words (a call: its method and its arguments exactly), the action id and expiry. It checks each signature against that text, whatever text the approval carries: the NEP-413 message, the EIP-712 `action`, the Solana text. The challenge covers it too (domain `v2`), for passkeys. Vetoes and key guardians are covered the same way. The views `owner_action_text`, `owner_veto_text` and `recovery_text` return the text; the API gives it as `owner_action.text` in an action's detail and in `creation-request`. The SDK derives it again (`ownerActionText`, pinned against the vault's test `texts_and_challenges_the_sdk_derives_too`) and refuses any text, challenge or request that does not match. The console shows only that text. Tests: vault `the_vault_writes_what_the_owners_read_and_checks_it_audit_a04`; SDK `the vault's own text (audit A-04)`; console `shows the vault's own text`. Residual risks: (1) a passkey still shows no text; (2) arguments are shown as JSON, readable but long, up to 16 KiB; (3) vaults older than this version keep the former message until they upgrade, and the API falls back to it. Deploy order: publish the vault version before the API, because new accounts sign the new challenge. |
| A-05 | Low | Solana program permissions without a budget let an agent repeat an admitted instruction without a total limit. | Fixed: a `near-call`, `solana-program` or `evm-call` block without a budget per period is refused when the role is compiled (`compileRole`, so by the API and the kits), unless it is exactly one of the registry's reviewed actions that pay back to the account (withdraw, redeem, unstake); a Hyperliquid block needs its notional budget. Tests `budgets on every block that moves value (audit A-05)` (SDK) and `refuse a block that can move value without a budget per period` (API). Residual: the vault itself cannot tell a withdrawal from a payment, so rule changes written by hand and signed by the owners bypass the check. |
| A-06 | Low | Guardian approvals have no expiry. | Decided: an approval counts for 90 days, then the guardian must approve again. Fixed in vault version `CRXyDD3FY3ZeknZVCNpvLzJgM4sy6D5iJPkQC5RaUE9E` (published on `euthyna-accounts.testnet`, 2026-12-01, reproducible build); approvals recorded before it count as expired. Test `an_approval_older_than_90_days_no_longer_counts`. |
| A-07 | Info | The email guardian's subject carries 16 hex characters (64 bits) of the recovery challenge. Reusing a real email for another set of owners needs a 64-bit preimage. | Accepted; to widen if the circuit is rebuilt. |
| A-08 | Info | WebAuthn sign counters are not checked: a cloned authenticator is not detected. Replay is prevented by single-use challenges. | Accepted; most synced passkeys report 0. |
| A-09 | Info | `create_vault` names are first come: someone could take a name the API would choose. | Accepted: the API retries with another name. |
| A-10 | High | **Swaps accept any price.** The Uniswap permissions require `amountOutMinimum > 0` only, and V3's fee tier is free. A swap role's budget bounds what leaves the account (the amount sold): it limits the volume exposed, not the quality of the price. At worst, the whole budget of a period can be swapped for almost nothing (a compromised agent, a sandwich). | Accepted on Euthyna's side: price protection (a minimum output, slippage) belongs to the swap provider. The loss is bounded by the role's budget per period. |
| A-11 | Medium | **Sponsored account creation was unbounded.** Anyone may sign up, create an organization and open accounts, each paid by Euthyna's relayer (about 0.04 to 0.3 NEAR). | Fixed: at most 3 accounts per organization and 100 in all per 24 hours (`ACCOUNTS_PER_ORGANIZATION_PER_DAY`, `ACCOUNTS_PER_DAY`); test `sponsored account creation is bounded`. |
| A-12 | Info | The API's rate limits and daily quotas lived in each process's memory: a deploy reset them and two machines doubled them. | Fixed: request limits (`QuotaRateLimiter`), daily quotas (agent relays, gas top-ups, the Base gas tank, owner relays) and Better Auth's own limits (`rateLimit.storage: "database"`) are counted in PostgreSQL (`apiQuota`, `rateLimit`), one statement per step so that two machines never both pass a full window. Not moved: two limiters of the hackathon's Rob game keep their memory defaults (hire top-ups, Rug O'Clock invoices). |

API checks made during the review (no finding):

- Sign-In with Ethereum refuses a message for another domain (401, checked against production with
  throwaway keys, which left users without organization there) and uses each nonce once. The session
  cookie is `__Secure-better-auth.session_token; HttpOnly; Secure; SameSite=Lax` (seen in
  production); the console API answers 403 to another `Origin`.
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

1. Done: A-01, A-02, A-04 and A-06 shipped in vault version `CRXyDD3FY3ZeknZVCNpvLzJgM4sy6D5iJPkQC5RaUE9E` (published on `euthyna-accounts.testnet`, 2026-12-01, reproducible build). Existing vaults get them by upgrading to it. (`7XmyUn9F…`, built from `56ba63b` before the merge with main, carries the same vault source.)
2. A-10 is accepted (price protection belongs to the swap provider) and A-12 is fixed.
3. Freeze a commit, build it reproducibly, and hand this file, the threat model and the tests over.
