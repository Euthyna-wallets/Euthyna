# Euthyna API v1: the contract

`openapi.yaml` is the public API, written before the code (#242) and
reviewed as such. It is a draft (`1.0.0-draft.1`), implemented route by route
(see below). CI checks that it is valid OpenAPI 3.2
(`npx @redocly/cli@2.86.0 lint api/openapi.yaml`).

What it fixes, before any code:

- **Two keys.** An integrator's API key (`Authorization: Bearer eut_…`, rights
  `read`, `operations`, `admin`) and an agent's key (`x-api-key`, as pairing
  gives it, agent endpoints only). Stored hashed.
  No endpoint takes a private key or a seed.
- **The owners sign, never a key.** Everything only owners decide answers `202`
  with an `Action`: one payload per owner in its signer's form (WebAuthn,
  EIP-712, Ed25519, NEP-413), signatures posted to
  `/v1/actions/{id}/signatures`, relayed once the threshold is reached. The
  account's contract checks every signature itself.
- **Rules take effect after the rule delay**, with the council's veto, and the
  API says when (`Action.rule_change`).
- **Nothing waits for a chain.** Long work answers `202` with its resource;
  webhooks (Standard Webhooks, Ed25519) tell what changed.
- **One error shape** with stable codes, and an `Idempotency-Key` on every
  `POST` that moves funds or changes a rule.

Decided:

1. `POST /v1/operations` is open to every agent, with nia-edge or without.
2. A kit is applied as a profile that creates several roles at once.
3. A swap or a bridge takes an optional `via`: without it Euthyna chooses the
   best route the role allows; with it only that route, which the role must
   allow.
4. Networks are CAIP-2 ids (`eip155:8453`, `near:testnet`). A request may name
   a chain (`base`), read as the server's own network; answers always give the
   CAIP-2 id, and a chain the server does not serve is refused.

## Implemented

`apps/api/src/public-api/`, mounted at `/v1`:

| Route | Right |
|---|---|
| `GET /v1/keys`, `POST /v1/keys`, `DELETE /v1/keys/{key_id}` | `admin` |
| `GET /v1/accounts`, `GET /v1/accounts/{account_id}` (wallets read from the vault) | `read` |
| `POST /v1/accounts/creation-challenge`, `POST /v1/accounts` (owners proved by NEP-413), `POST /v1/accounts/{account_id}/wallets` (owner action) | `admin` |
| `GET /v1/accounts/{account_id}/roles`, `GET /v1/accounts/{account_id}/roles/{role}` | `read` |
| `PUT`, `DELETE /v1/accounts/{account_id}/roles/{role}`; `PUT`, `DELETE …/agents/{agent_id}/memberships/{role}` (owner actions) | `admin` |
| `GET /v1/accounts/{account_id}/owners`; `POST …/owners`, `DELETE …/owners/{owner_id}`, `PUT …/threshold` (owner actions) | `read`; `admin` |
| `GET /v1/accounts/{account_id}/agents` / `POST …/agents` (its NEAR account from its own public key, agent key shown once) | `read` / `admin` |
| `PUT /v1/accounts/{account_id}/agents/{agent_id}/suspension` (signed by one member of the vault's council, at once) | `admin` |
| `GET /v1/actions/{action_id}` / `POST /v1/actions/{action_id}/signatures` | `read` / `admin` |
| `GET /v1/operations`, `GET /v1/operations/{operation_id}` (integrators) | `read` |
| `GET /v1/webhooks` (with the `whpk_` key), `POST /v1/webhooks`, `DELETE /v1/webhooks/{id}` | `read` / `admin` |
| `POST /v1/operations/check`, `POST /v1/operations`, `PUT /v1/operations/{id}/authorization`, `PUT …/cancellation`, `GET /v1/operations/{id}` (agents) | agent key |

- The organization's first key is made by a console admin:
  `GET|POST /v1/console/api-keys`, `DELETE /v1/console/api-keys/{id}`.
  Keys are 32 random bytes, kept as SHA-256 (`integrator_key`), shown once.
- Roles are read from the account's vault on NEAR when asked (`roles.ts`):
  the names from its executed rule changes, each role, membership and budget
  from the vault's own views. NEAR out of reach is `503 unavailable`, never
  part of the roles.
- Owner actions (`owner-actions.ts`): the account's owner is its Sputnik DAO.
  Each owner signs a NEP-366 delegate to the DAO (the first proposes with the
  bond and votes, the others vote); Euthyna checks every call, the key and the
  nonce, relays it and pays the gas, and never votes. The action's state is
  the DAO's and the vault's, read from NEAR (`owner_action` keeps only who
  asked, the proposal and its id). Tested end to end on a NEAR sandbox with
  the testnet factory's Sputnik build and the vault
  (`owner-actions.integration.test.ts`): a role, an owner added with its
  NEP-413 proof, the threshold lowered, an owner removed, a role granted,
  then the agent suspended by the vault's council.
- Errors, the `Idempotency-Key` store (`idempotency_record`, 24 hours) and
  CAIP-2 network names (`networks.ts`) are in place for the routes that follow.
- Webhooks (Standard Webhooks, `v1a` Ed25519): each organization's key is
  derived from `WEBHOOK_SIGNING_SEED` (environment only); without it none are
  sent. The worker tells each operation's change of status once
  (`operation.*`), to the endpoints that existed then, and retries a failed
  delivery after 10 s, 1, 5, 15 and 30 min, then gives up. https on a public
  address only, connected to the address checked, no redirect.
- Tables: `integrator_key`, `idempotency_record`, `webhook_endpoint`,
  `webhook_delivery`, `webhook_operation_state`.

On `/v1/operations`, a request with `Authorization: Bearer` goes to the
public API's integrator routes, and one with `x-api-key` to the agent's. The
SDK and euthyna-signer use the contract's routes; `/pay` and the `POST`
authorization and cancellation routes are gone. Planning a swap or a bridge
for the agent (`kind: swap`, `bridge`) comes next.
