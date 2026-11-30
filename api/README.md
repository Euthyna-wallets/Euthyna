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

Decided:

1. `POST /v1/operations` is open to every agent, with nia-edge or without.
2. A kit is applied as a profile that creates several roles at once.
3. A swap or a bridge takes an optional `via`: without it Euthyna chooses the
   best route the role allows; with it only that route, which the role must
   allow.
4. Networks are CAIP-2 ids (`eip155:8453`, `near:testnet`). A request may name
   a chain (`base`), read as the server's own network; answers always give the
   CAIP-2 id, and a chain the server does not serve is refused.
