import { createPublicKey, randomBytes, verify } from "node:crypto";

import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as z from "zod";

/**
 * Sign in with a Solana wallet (Phantom and others), as Sign In With Solana words it: the wallet
 * signs a text naming the console's domain, the address, a nonce used once and the times it is
 * valid between. The signature is ed25519 over the text's bytes, checked here.
 */
export const SOLANA_PROVIDER_ID = "solana";
const CHALLENGE_PREFIX = "solana-sign-in:";
const CHALLENGE_TTL_MS = 5 * 60_000;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function decodeBase58(text: string): Buffer {
  let value = 0n;
  for (const char of text) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error("not base58");
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.unshift(Number(value & 0xffn));
    value >>= 8n;
  }
  for (const char of text) {
    if (char !== "1") break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

export function solanaUserEmail(address: string): string {
  return `${address}@solana.euthyna.invalid`;
}

export interface SolanaSignInOptions {
  /** The console's origin: its host is the domain the wallet shows and signs. */
  origin: string;
  now?: () => Date;
}

/** The text the wallet signs (Sign In With Solana's layout). */
export function solanaSignInMessage(input: { domain: string; uri: string; address: string; nonce: string; issuedAt: string; expiresAt: string }): string {
  return [
    `${input.domain} wants you to sign in with your Solana account:`,
    input.address,
    "",
    "Sign in to Euthyna",
    "",
    `URI: ${input.uri}`,
    "Version: 1",
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAt}`,
    `Expiration Time: ${input.expiresAt}`,
  ].join("\n");
}

/** True when `signature` (64 bytes) is the ed25519 signature of `message` by the 32-byte key `address`. */
export function verifySolanaSignature(address: string, message: string, signature: Buffer): boolean {
  const key = decodeBase58(address);
  if (key.length !== 32 || signature.length !== 64) return false;
  // An ed25519 public key as SPKI DER: the fixed 12-byte prefix, then the key.
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key]);
  try {
    return verify(null, Buffer.from(message, "utf8"), createPublicKey({ key: der, format: "der", type: "spki" }), signature);
  } catch {
    return false;
  }
}

export function solanaSignIn(options: SolanaSignInOptions) {
  const now = options.now ?? (() => new Date());
  const origin = new URL(options.origin);
  const domain = origin.host;
  const uri = origin.origin;
  const address = z.string().trim().regex(BASE58, "a Solana address, base58");
  return {
    id: "solana-sign-in",
    endpoints: {
      solanaChallenge: createAuthEndpoint("/solana/challenge", {
        method: "POST",
        body: z.object({ address }).strict(),
      }, async (ctx) => {
        if (decodeBase58(ctx.body.address).length !== 32) throw APIError.fromStatus("BAD_REQUEST", { message: "not a Solana address" });
        const nonce = randomBytes(16).toString("hex");
        const issued = now();
        const expires = new Date(issued.getTime() + CHALLENGE_TTL_MS);
        const message = solanaSignInMessage({ domain, uri, address: ctx.body.address, nonce, issuedAt: issued.toISOString(), expiresAt: expires.toISOString() });
        // The text itself is kept: the sign-in checks the wallet signed exactly it, once.
        await ctx.context.internalAdapter.createVerificationValue({ identifier: `${CHALLENGE_PREFIX}${ctx.body.address}:${nonce}`, value: message, expiresAt: expires });
        return ctx.json({ message, nonce });
      }),
      signInSolana: createAuthEndpoint("/sign-in/solana", {
        method: "POST",
        body: z.object({ address, nonce: z.string().regex(/^[0-9a-f]{32}$/), signature: z.string().min(1).max(200) }).strict(),
        requireRequest: true,
      }, async (ctx) => {
        const { address: wallet, nonce, signature } = ctx.body;
        // Used once: consuming it returns the text it was made with, then nothing.
        const kept = await ctx.context.internalAdapter.consumeVerificationValue(`${CHALLENGE_PREFIX}${wallet}:${nonce}`);
        if (!kept || new Date(kept.expiresAt).getTime() < now().getTime()) {
          throw APIError.fromStatus("UNAUTHORIZED", { message: "sign-in challenge expired or already used" });
        }
        let bytes: Buffer;
        try {
          bytes = signature.startsWith("0x") ? Buffer.from(signature.slice(2), "hex") : /^[A-Za-z0-9+/]+=*$/.test(signature) && signature.length === 88 ? Buffer.from(signature, "base64") : decodeBase58(signature);
        } catch {
          throw APIError.fromStatus("UNAUTHORIZED", { message: "unreadable signature" });
        }
        if (!verifySolanaSignature(wallet, kept.value, bytes)) throw APIError.fromStatus("UNAUTHORIZED", { message: "the signature is not this wallet's over the sign-in text" });

        const linked = await ctx.context.adapter.findOne<{ userId: string }>({
          model: "account",
          where: [{ field: "accountId", value: wallet }, { field: "providerId", value: SOLANA_PROVIDER_ID }],
        });
        let user = linked ? await ctx.context.internalAdapter.findUserById(linked.userId) : null;
        if (!user) {
          user = (await ctx.context.internalAdapter.findUserByEmail(solanaUserEmail(wallet)))?.user ?? null;
          user ??= await ctx.context.internalAdapter.createUser({ name: wallet, email: solanaUserEmail(wallet), emailVerified: true }, { method: "solana" });
          await ctx.context.internalAdapter.createAccount({ userId: user.id, providerId: SOLANA_PROVIDER_ID, accountId: wallet });
        }
        const session = await ctx.context.internalAdapter.createSession(user.id);
        if (!session) throw APIError.fromStatus("INTERNAL_SERVER_ERROR", { message: "could not create a session" });
        await setSessionCookie(ctx, { session, user });
        return ctx.json({ success: true, user: { id: user.id, solanaAddress: wallet } });
      }),
    },
  } satisfies BetterAuthPlugin;
}
