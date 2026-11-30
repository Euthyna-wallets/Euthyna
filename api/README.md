# Euthyna API v1: the contract

`openapi.yaml` is the public API, written before the code (#242) and
reviewed as such. It is a draft (`1.0.0-draft.1`): nothing in it is
implemented yet. CI checks that it is valid OpenAPI 3.2
(`npx @redocly/cli@2.84.0 lint api/openapi.yaml`).

What it fixes, before any code:

- **Two keys.** An integrator's API key (`eut_…`, rights `read`, `operations`,
  `admin`) and an agent's key (`eua_…`, agent endpoints only). Stored hashed.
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

Open questions for review:

1. Agents with nia-edge prepare and authorize on chain with their own key; is
   `POST /v1/operations` (Euthyna plans and relays) for agents without
   nia-edge only, or for both?
2. `OperationRequest` covers transfer, swap and bridge with Euthyna choosing
   the route. Should a caller be able to pin a route (`via`), or never?
3. `Network` names one list for testnet and mainnet (the server decides
   which); or explicit chain ids?
4. Are kits applied as one role (as drafted) or as several?
