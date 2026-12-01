# Public directory of AI companies

`contracts/registry` is the list of Euthyna companies that anyone can read on
chain. The website reads it to show the companies; it does not need the
Euthyna API for that.

## Who can list what

| | |
| --- | --- |
| Who lists | the company's DAO calls `register`, so a vote of its members decides it |
| Which DAOs | only `<name>.<factory>`, the accounts one DAO factory creates (`sputnikv2.testnet` on testnet) |
| Which vaults | when a vault factory is set, only `<name>.<vault factory>`: the keyless vaults Nomos creates (`euthyna-nomos.testnet`) |
| What is checked | `owner_id` of the vault must be the DAO; `info().dao_id` of the shares contract (if any) must be the DAO |
| What is stored | DAO, vault, shares contract, name (64 characters), one line of description (280) |
| Leaving | the DAO calls `unregister`; its storage deposit comes back |
| Changing the list | nobody else: the registry account has no access key |

A company cannot list itself with another company's vault or shares, an
account outside the factory cannot list anything, and a vault Nomos did not
create is refused (`ERR_NOT_A_FACTORY_VAULT`). When a check fails, the
registry logs the reason (`ERR_VAULT_NOT_OWNED_BY_DAO`, `ERR_SHARES_NOT_OF_DAO`,
`ERR_STORAGE_DEPOSIT`) and refunds the whole deposit.

The factory itself keeps no list, and it has no access key, so it cannot be
changed to keep one. That is why the directory is a separate contract.

## Views

- `list_companies({from_index?, limit?})`: up to 100 at a time
- `get_company({dao_id})`
- `company_count()`
- `factory_id()`, `vault_factory_id()`

## In the console

**Settings → Public directory**: name and one line of description, then
**Propose the listing**. The browser checks on chain that the vault is owned by
the DAO and that the shares contract belongs to it, rebuilds the vote, and only
then the wallet signs. Members approve it in **Decisions**. The API needs
`OMNIROLES_REGISTRY_ID`.

## On testnet

### Current: Nomos `euthyna-accounts.testnet`, versions as global contracts (2026-11-30)

Vault versions are published as NEAR global contracts by their hash (NEP-591):
the code is stored once on the network and cannot change, and each vault refers
to it. Publishing burns the code's storage once (10 NEAR per 100 KB: 85.1 NEAR
for the 851,167-byte vault); a new vault then needs only 0.1 NEAR for its own
state, instead of about 11.8 NEAR for a copy of the code. A vault upgrades to the
global code of the hash its owners voted, behind the rule delay; nothing is
fetched from Nomos. Accounts made through the API are their own multisig.

| Step | Result | Transaction |
| --- | --- | --- |
| Create `euthyna-accounts.testnet` (faucet), deploy `contracts/res/nomos.wasm`, `new` with owner `euthyna-vaults-owner.testnet`, delete its only key | no access key | |
| Publish the vault (`publish_version`, 85.13 NEAR attached) | version `FCcoVE2YQDiwy5rq1qVcyZiSaSSokgQXBnTznRfN4oAV` | `7nKyT9LwJ6Qy7VjsEPL6RM2JZbbMrEAbqq3eyUVPNyWP` |

| Publish the vault with guardian recovery (`publish_version`, 88.51 NEAR) | version `H4AzVDs5aWxzJZoFtv2m4XTokWDKBQtt3zBjNKdieCnu` (884,966 bytes) | `Cd6CLAwZiDGTT3vvYdEPEP7UkkXMbtx9FDFEuTUnRZWZ` |
| Publish the vault with EVM, Solana and passkey owners (`publish_version`, 88.76 NEAR); superseded the same day | version `79Ko1Fc9qH2hwt89CFqDCXBBQyLgzc7NJ7ZW92HPoTZD` (887,574 bytes) | `4a6XUHh1JqxYTpMvEK9zfcMwRpDGtn8aQL3UckEASMdh` |
| Publish the vault with owners declared agents (`publish_version`, 90.40 NEAR) | version `Dn5dCJYunFJVzuwUknEAgZ5XV29wt4z6mZTRAPFFVkP` (903,989 bytes) | `HmJF9NMB6xgm6AVwB1EUaVCkEDmvhoKhZx6nPssJSeYV` |
| End to end on `Dn5dCJYu…`: a vault owned by a passkey, a Phantom key and a MetaMask key (2 of 3); per kind, another vault's, malformed, expired and replayed approvals refused; wallet guardians, a recovery vetoed; an agent's key added as a declared agent, the agents-alone rules refused (34 checks) | `wmx4d5n2u.euthyna-accounts.testnet` | `6qmg3SYctimCtNWsh8TqfvNv7TXFSaS1CUzHizQPcEE6` (passkey + Phantom) |
| Publish the reproducible vault (`publish_version`, 90.47 NEAR): built by CI with `cargo near build reproducible-wasm` from `9930289` (`contracts/res/BUILD`) | version `54n3Tt1xPnPn4voY3aRTgwcmF1MD1qQx762Cm97m2iRD` (904,676 bytes) | `DR5H9dmaoLhySGNsfKtPRHwvsg1EL3NqucE1QC6jJjMs` |
| A vault made on `Dn5dCJYu…` (`reprodd51cb`, its own owner, 1 of 1) upgrades by its owner's signed `owner_act` and `execute_rule_change`; it then runs `54n3Tt1x…` and its `contract_source_metadata` names `Euthyna-wallets/Euthyna?rev=9930289`, `contracts/vault` and the image digest | `reprodd51cb.euthyna-accounts.testnet` | `nje9z6KhfqFvXzbxdCkUyq9nvVhqa5trPqWgdayzdD5`, `HioVBghVAVekdNEFt9uRWWMw4qyGk5B6VowsdhX56wYy`, `8QFGkxoDgUvVszCLCzjuuyHbW6fP2usUnBkfkUbG3VUU` |
| Publish the reproducible vault with protocol roles (`publish_version`, 114.82 NEAR), built by CI from `0239018` | version `6HBBi1kxYAkQSvbdgzBpGyJWEWTe1Juf3CbMMAQQyfBX` (1,148,180 bytes) | `CRtP4mCkuvWHNdJKa7YJCnSnwvK5ETy118DXyUzyHBiB` |
| A vault made on `54n3Tt1x…` upgrades the same way to `6HBBi1kx…`; its metadata names `?rev=0239018` | `repro2e1acd.euthyna-accounts.testnet` | `DvhFosbRJ7cchVfBB8oMj2aFcsMFrRkdsYztGbJpWkMh`, `CSyFnfBJ2v3gfHYbwADUu2Auk1W421craf7duHdkqr6z`, `Y9D6RGTYZjBxpwNi5dxDLZaD8snSHBxPUCyQwM1XqGG` |

Mailbox guardians are approved by `euthyna-recovery-v7.testnet` (`contracts/res/email_recovery.wasm`, no
access key, keeper `euthyna-vaults-owner.testnet`, 60 s), with the DKIM keys DNS served on 2026-12-01 for
Gmail and Googlemail (`20251104`, `20260707`), Outlook (`selector1`, `selector2`), Hotmail and Live
(`selector1`), iCloud and me.com (`1a1hai`), Yahoo (`s2048`), Proton (`protonmail`, `protonmail2`), and,
testnet only, `yopmail.com` and the end-to-end runs' test domains. `euthyna-recovery-v6.testnet` keeps the
founders' seats of DAO-owned accounts.

**The keeper as a DAO (2026-12-01).** `euthyna-recovery-v7.testnet` has no way to change its keeper
(no method, no key), so its replacement is a new deployment whose keeper is a Sputnik DAO
(`scripts/dkim-keeper-dao.mjs`): the DAO `euthyna-dkim.sputnikv2.testnet` (council
`euthyna-vaults-owner.testnet` and `euthyna-dkim-b.testnet`, 2 of 2), and
`recovery.euthyna-vaults-owner.testnet` (no access key, keeper the DAO, 60 s). A DKIM key reaches it
only through a voted proposal: proposal 0 added the end-to-end test domain's key
(`ad4a59de…5c07`) once both members approved.

| Step | Account | Transaction |
|---|---|---|
| DAO created by `sputnikv2.testnet` | `euthyna-dkim.sputnikv2.testnet` | `FksfX5YaCknm7jYnQmkYCbsVTdt58qpqe81vNUefp1EW` |
| Recovery contract: create, deploy, `new(keeper = the DAO)`, delete the key, in one transaction | `recovery.euthyna-vaults-owner.testnet` | `6fTa9t5Bg8iAr3HevKzdeGe4zReB4ZNtqqm17ZpsfjAi` |
| Proposal 0, `add_dkim_key`; approved by the second vote | the DAO | `5huY35gQgpAGcaxPBGjorQ9fKU7NzdFeca5nZcE1skoZ`, `BHbKasiRuBc8d2cSHWjnjyvZwJzrT7xnDiBU9BLD6mKP`, `DLn619rF2wSktRjV7x2w2ZAGPC32sibwuPB5Ryvs8QBK` |

The API still names `euthyna-recovery-v7.testnet` (`VAULT_RECOVERY_CONTRACT_ID`): moving it means
voting the providers' keys into the new contract first. On mainnet the same script makes the DAO on
`sputnik-dao.near` with the team's own accounts (each person's, 2 of 3 or more) and deploys the
recovery contract from the reproducible build, keeper the DAO from the start:

```
NETWORK=mainnet SIGNER=<team account> NEAR_RPC_URL=<mainnet endpoint> \
  node scripts/dkim-keeper-dao.mjs create-dao euthyna-dkim <a.near,b.near,c.near> 2
NETWORK=mainnet SIGNER=<team account> NEAR_RPC_URL=<mainnet endpoint> \
  node scripts/dkim-keeper-dao.mjs deploy recovery.<team account> euthyna-dkim.sputnik-dao.near 86400 contracts/res/email_recovery.wasm
# then, for each provider's key: propose-key, and each member: vote
```

The earlier factory `euthyna-vaults.testnet` keeps serving its versions' code to
the vaults it created (`contracts/res/nomos_v1_CpT2v3ir.wasm`, the build deployed
there); they upgrade by fetching it, as before.

### Current: `euthyna-directory.testnet` and Nomos `euthyna-nomos.testnet` (2026-11-07)

The owner key of `euthyna.testnet` was lost, so `nomos.euthyna.testnet` can no
longer publish a version, and its vaults fetch versions only from it: they stay
on their code (without the B6 fix). Vault versions now carry `SetCodeSource`, a
rule change the DAO votes like the others, so a vault no longer depends on one
Nomos key: an upgrade still deploys only code with the voted hash.

The new Nomos and directory run the CI builds of `contracts/res/nomos.wasm` and
`contracts/res/registry.wasm`; both accounts have no access key. The Nomos owner
is `euthyna-owner.testnet` (it publishes versions, nothing else); its key is
kept offline, not on the server.

| Step | Result | Transaction |
| --- | --- | --- |
| Create `euthyna-owner.testnet`, `euthyna-nomos.testnet`, `euthyna-directory.testnet` (temporary keys) through the testnet registrar | | `4mdccxutw8nbQStRU8F5zqN3mJcgk8x8hcBowp2jsuwj`, `FxS4dcatwdvRgiAeAP6L31TcXZBcEh7PZEdwnyFEuqU5`, `3vC57821uRyUj8kTDmKMaqxfM63zpBHMw1UD4YAedU64` |
| Nomos: deploy + `new(euthyna-owner.testnet)` + delete the key, in one transaction | 0 access keys; code hash `4m1piZgmebAmqjwDyjtRPPycc3mfUZkG4QHfviWjjxMz` | `6noQ5MUPzDtjcyxPs13sVtQfRM8f9bKcAexNpBCan4kz` |
| Directory: deploy + `new(sputnikv2.testnet, euthyna-nomos.testnet)` + delete the key, in one transaction | 0 access keys; code hash `GKmygErEviqFHAjsELMrJeJbsseopZp3hNT7wtDN73hk` | `AKx7VZLbrDesAoiGqxq5MDEGt72wKcmDArftF5iMA4mA` |
| Publish `contracts/res/vault.wasm` (sha256 `f1e1c20f…7a8`) | version `HHCvArrQ1T9GTdN9DTLnPMqVmXHSqUGWYwMdkjHXBnq5` | `DtBWvGDVPi8rwQrintoTrG2yiacon3Lm2auog9L2pyTQ` |

The API and the console use `euthyna-directory.testnet` on testnet and still
read `atlantis-registry.testnet` (`OMNIROLES_PREVIOUS_REGISTRY_IDS`,
`VITE_MANDATEOS_PREVIOUS_REGISTRY_IDS`): a company lists in the directory whose
Nomos made its vault.

### Previous: `atlantis-registry.testnet` (2026-11-01)

Same code and settings as `euthyna-registry.testnet` below (DAO factory
`sputnikv2.testnet`, vault factory `nomos.euthyna.testnet`), redeployed from the
CI build. `euthyna-registry.testnet` runs a `registry.wasm` built outside the CI
container: it embeds `/root/.cargo/...` paths where the CI build embeds
`/home/near/.cargo/...`, so its code hash (`7Eu99o...`) is not what the
repository builds, and the account has no key to replace it. The checked-in
`contracts/res/registry.wasm` is now the CI build, and that is what runs here.

| Step | Result | Transaction |
| --- | --- | --- |
| Create the account (temporary key) through the testnet registrar | | `GTaunR2AeUcKRppmWhNQAsEJQUZ38A38C41NNoXBhx77` |
| Deploy + `new(sputnikv2.testnet, nomos.euthyna.testnet)` + delete the key, in one transaction | 0 access keys; code hash `GKmygErEviqFHAjsELMrJeJbsseopZp3hNT7wtDN73hk` = base58(sha256 of `contracts/res/registry.wasm`) | `HVyxiJ9wkNGfoU83wDZEMS4QSnPSzcgWpE7pfCiFWLKn` |

Companies listed on the previous registry list themselves again here, by a
vote of their members.

Companies with a vault from `nomos.euthyna.testnet` stay listed here.

### Previous: `euthyna-registry.testnet` (2026-10-31)

DAO factory `sputnikv2.testnet` (the official Sputnik factory), vault factory
`nomos.euthyna.testnet`. The testnet registrar creates a top-level account only
with a key, so the account was created with a temporary key, then one
transaction deployed the code, initialised it and deleted that key. Since then
the account has no access key.

| Step | Result | Transaction |
| --- | --- | --- |
| Create the account (temporary key) | | `AhLVgaLxckQtbhHaCX4P9uuN7H4AHGNb3v2Lark3c5UW` |
| Deploy + `new` + delete the key, in one transaction | 0 access keys; code hash `7Eu99o8d92yJb3AH7X4aQJEGPzfvEJp5Cr2J7SDNG4gG` (a build outside the CI container, see above) | `4FYnowncAjwwZNivydq22X5Mtoen4SzaaGJnrmyCa5AF` |
| An account that is not a DAO lists E2E Buyer AI | refused, `ERR_NOT_A_MANDATEOS_DAO` | |
| E2E Buyer AI members vote the listing with its vault and shares (proposal #7) | listed, `company_count` 1 | `7BbsJXyJmdXoYauLfAKCPQHeeaoXeeYxuTGYvsLudwqV` |

### First deployment: `registry.mandateos.testnet` (2026-10-25)

Factory `factory-v2.mandateos.testnet`, the DAO factory of the first
deployment. Companies created since then use `sputnikv2.testnet`, so this
registry cannot list them; it keeps Atlas Labs and ACME AI. Created, funded,
deployed and initialised in one transaction with no `AddKey`.

| Step | Result | Transaction |
| --- | --- | --- |
| Create + deploy + `new` | 0 access keys; code hash `5j7m4A77ouHUjZGwYEzu6TYiqEL5GG8Rwu2h4Z95xRuC` | `9vRRAXDLQo4TxEcNkAdots5BeRRjT2qDdhxvELog7DPy` |
| Atlas Labs members vote the listing (proposal #13) | Approved, `registered atlas-labs.factory-v2.mandateos.testnet` | `CSmuZNP23iALw6VCZREq8kHowS6cgF4YxaenspbrA3Bz` |
| A member account (not a DAO) lists Atlas's vault as "Fake Atlas" | refused, `ERR_NOT_A_MANDATEOS_DAO`; `company_count` stays 1 | receipt `EH5SfsDp241HNKVDMTnwSEhhJbcX1ZQmresKAoMstDnT` |

## Tests

`contracts/tests/tests/registry.rs` (NEAR sandbox): a company lists itself and
gets the unused deposit back; an account outside the factory is refused; a
company claiming another company's vault or shares is refused; a too small
deposit is refunded; a company updates its listing and leaves; with a vault
factory set, a vault outside it is refused and a Nomos vault is listed.

## Euthyna's own Nomos (30 November 2026)

Accounts are now made by a Nomos apart from the hackathon's:

| | |
| --- | --- |
| Nomos | `euthyna-vaults.testnet`, code `CpT2v3irFVbHYmFx5MJQqun1LCJjfMBi9jrkH69ZoAm8` (`contracts/res/nomos.wasm`), no access key |
| Owner (publishes versions, nothing else) | `euthyna-vaults-owner.testnet` |
| Vault version | `HivkQRHvceoa78m7WE9Zdg5XF7MTP4SWdgsZFWUn5RLg` (`contracts/res/vault.wasm`: no visa) |

The API's `NOMOS_ID` points to it. Vaults made by `euthyna-nomos.testnet` keep
their code source and their upgrades there.
