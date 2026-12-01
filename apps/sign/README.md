# sign.euthyna.io

The window a passkey owner signs in. A passkey shows nothing of what it signs (the system prompt
names the site, never the action), so a console that was served compromised could show one action
and have the passkey sign another. This page closes that gap the way a browser wallet does: it is
served apart from the console, by Cloudflare Pages, as a few static files under a strict CSP (no
inline or third-party script, network to the NEAR RPC only), and it trusts nothing the console
says beyond which action to look at.

## What it does

1. The console opens `https://sign.euthyna.io/` (`apps/console/src/console/sign-window.ts`); the page
   tells its opener it is ready, and takes one message: the owner action in clear, the passkey
   signer and the WebAuthn request. Messages from any other origin or window are ignored; the
   console likewise only listens to this window, at this origin.
2. It computes the challenge from the action itself and refuses a request for any other challenge.
3. It asks the vault, on NEAR, for the same challenge (`owner_challenge`) and refuses if the vault
   computes another; for the text the owner reads (`owner_action_text`, audit A-04), falling back
   to its own reading of the action for a vault older than that view; and for its owners
   (`get_owners`), refusing a passkey that is not one. For an account not created yet (its first
   action, at onboarding), there is no vault to ask: the text is read from the action.
4. It shows the vault's account and that text, then asks the passkey (relying party `euthyna.io`,
   which the vault accepts from any https origin under it, audit A-03), hands the assertion back
   to the console, which relays it, and closes.

Owners who sign with a wallet (Rabby, MetaMask, Phantom, a NEAR wallet) do not use it: their
wallet shows what they sign.

## Build

`pnpm --filter @euthyna/sign build` writes `dist/` and `dist/BUILD.txt`, the sha256 of each file
served. Deploy `dist/` to the Cloudflare Pages project `euthyna-sign`; `public/_headers` sets the
CSP and the other headers. Compare a deployment with a build by its `BUILD.txt`.
