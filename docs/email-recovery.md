# Recovery by email

An account whose owners lost every key is handed to new owners by its **guardians**. A guardian
can be a key, a wallet, or a **mailbox**. This page is about mailboxes: someone who has no wallet
(a co-founder, a lawyer, a relative) guards an account by sending an email, and approves a recovery
by sending another. Nobody installs anything, and Euthyna never keeps the address.

## How it works, step by step

### Naming a mailbox as a guardian

1. An owner opens **Owners & recovery › Add a mailbox guardian** in the console. It shows an
   address and a subject:
   - to: `proof@recover.euthyna.io`
   - subject: `euthyna guardian vault:<the account's vault>`
2. The guardian sends that email, with any text, from the mailbox that will guard the account.
3. Cloudflare Email Routing receives it for `recover.euthyna.io` (a subdomain of its own; the
   company's own mail at `euthyna.io` is untouched). A Worker (`workers/recovery-inbound`) passes
   the raw message to the API, authenticated by a shared secret, and drops it.
4. The API checks the vault is one it opened, reads the email's DKIM signature, and computes a
   ZK Email proof (`circuits/email-recovery`, UltraHonk) that a message signed by the provider's
   key (Gmail, Outlook, iCloud…) came from a mailbox with this subject. The proof's public output
   is the mailbox's **identity**: a hash of the address salted for this account. The address itself
   stays in memory for the few seconds of proving, then is gone.
5. The API asks the recovery contract (`contracts/email-recovery`) to check the proof on chain
   (`vault_guardian` view). The console shows "Proved" with the provider's domain.
6. An owner proposes the guardians (the existing ones plus this mailbox) and the account's
   owners sign the change, as for any change of the account. The vault now lists the identity.

### Recovering an account

1. Whoever lost the keys opens `app.euthyna.io/recover`, enters the account's address and connects
   the wallet that will own it (only its public key is sent).
2. The page gives a subject: `euthyna recovery vault:<vault> <code>`. The code binds the email to
   these new owners: it approves nothing else.
3. Each guardian mailbox sends that email to `proof@recover.euthyna.io`.
4. The API proves it as above and relays `approve_vault_recovery` to the recovery contract, which
   verifies the proof on chain and records the approval for that identity at the vault.
5. Once the account's number of guardians approved, the recovery is queued for the account's own
   delay (chosen by its owners, e.g. 7 days). Any remaining owner can cancel it during the delay,
   and the security council can veto it. After the delay, the new owners take over.
6. The page polls and shows each step: waiting for an email, proving, approved, or refused.

## Who does what

| Who | Does | Cannot |
|---|---|---|
| The account's owners | choose the guardians, the number needed and the delay; sign each change; cancel a recovery during its delay | — |
| A guardian mailbox | sends one email to become a guardian, one per recovery to approve it | approve anything but the new owners named in the subject |
| Euthyna | receives the email, proves it, relays the proof, pays the gas | approve without a guardian's email; change guardians or owners; skip the delay; read anything after the proof |
| The keepers | add or remove the mail providers' DKIM keys in the recovery contract, by signing | approve a recovery, name a guardian, touch a vault; use a new key before 7 days |
| The chain | verifies every proof and every keeper signature | — |

## What Euthyna sees and does not see

- **Sees, for a few seconds, in memory:** the whole email, including the sender's address. It is
  needed to compute the proof. It is not written to disk, logged or put in a database.
- **Keeps, for at most 6 hours (enrollment) or 3 days (recovery), in memory:** the vault, the
  identity (salted hash), the provider's domain, the request's state. A restart forgets them.
- **Never keeps:** the address, the email's text, its headers. The vault keeps only the salted
  identity, so an observer of the chain cannot tell which address guards which account.
- **Public on chain:** that an account has a mailbox guardian, its identity, the provider's domain
  in the proof, and each approval's time.

## The DKIM keys and their keepers

A proof is only as good as the key it is checked with: whoever controls the list of accepted DKIM
keys could add a key of their own and forge a "Gmail" email. So:

- The contract has **no access key**: nobody can change its code.
- Its **keepers** are EVM addresses (today one: `0x1D693a4425bf7eD10FE7775E2b65b072019FFceb`,
  threshold 1). Adding or removing keys, or changing the keepers, needs their EIP-712 signatures
  (`DkimKeeperChange`), with a sequential nonce, an expiry of at most 30 days and the contract's
  own domain (`Euthyna`, version `1`); Euthyna only relays them. The text the keeper reads in their
  wallet (`action`) is written by the contract, and the signature covers it.
- **A new key waits 7 days** before any proof may use it. It is visible meanwhile
  (`pending_dkim_keys`, and the public page `app.euthyna.io/recovery/keys`), and the keepers can
  cancel it (`RemoveKey`). Removing a key takes effect at once.
- The starting keys were read from DNS at deployment (Gmail and Googlemail `20251104`, `20260707`;
  Outlook `selector1`, `selector2`; Hotmail and Live `selector1`; iCloud and me.com `1a1hai`;
  Yahoo `s2048`; Proton `protonmail`, `protonmail2`; testnet only, YOPmail `dkim`): 14 keys.

What a keeper signs in Rabby (or any wallet that signs EIP-712 typed data):

```
Domain:      Euthyna, version 1
Type:        DkimKeeperChange
contract:    <the recovery contract>
action:      Add a DKIM key for gmail.com: <hash>, usable 7 days after this change
nonce:       <current nonce>
expiresAt:   <nanoseconds>
challenge:   0x<sha256 of the exact changes>
```

## Trust model

- **Guardians** are trusted together, never alone: the account's threshold decides how many.
- **The delay and the veto** bound every recovery: a remaining owner cancels; the security council
  vetoes. An account with no owner left relies on the delay alone.
- **The keepers** are trusted not to add a forged key; the 7-day wait gives everyone time to see
  and contest an addition before it counts, and an account's own recovery delay comes on top.
- **Euthyna** is trusted only to forward emails: if it stops, no recovery by email happens, but
  it can neither approve one nor see the addresses after proving.
- **The mail provider** is trusted to sign only its users' mail (DKIM). A mailbox whose password
  is stolen can approve; so can the provider.

## Limits

- A mailbox that is lost (closed account, forgotten password) is a lost guardian: name several.
- Providers rotate their DKIM keys. A key no longer published still verifies older emails, but a
  provider's new key needs a keeper's addition and 7 days before its emails are accepted.
- Only 2048-bit RSA DKIM keys, and providers whose key is in the contract. A company's own domain
  is possible once a keeper adds its key.
- Euthyna proves emails only for accounts it opened (proving costs seconds of CPU).
- Testnet accepts `yopmail.com`, a public inbox: never on mainnet.
- Requests live in the API's memory: after a restart, ask again (the approvals already on chain
  stay).

## Code and endpoints

- Contract: `contracts/email-recovery` (`keeper_request`, `keeper_act`, `keepers`,
  `pending_dkim_keys`, `dkim_keys`, `dkim_domains`); deployed with
  `scripts/deploy-email-recovery.mjs` (create, deploy, `new`, delete key, in one transaction).
- Inbound: `workers/recovery-inbound` → `POST /v1/inbound/recovery`.
- API: `GET /accounts/{id}/recovery/email-guardian` (console), `POST
  /v1/recovery/vaults/{vault}/requests`, `GET /v1/recovery/vaults/{vault}/requests/{code}`,
  `GET /v1/recovery/dkim`, `GET /v1/recovery/dkim/dns`, `POST /v1/recovery/dkim/request`,
  `POST /v1/recovery/dkim/act`.
- Console: `src/console/pages/RecoveryPages.tsx`.

## References

- DKIM signatures: [RFC 6376](https://www.rfc-editor.org/rfc/rfc6376).
- EIP-712 typed data: [EIP-712](https://eips.ethereum.org/EIPS/eip-712).
- Cloudflare Email Routing and Email Workers: [developers.cloudflare.com/email-routing](https://developers.cloudflare.com/email-routing/).
