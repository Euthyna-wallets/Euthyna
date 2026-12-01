import { randomBytes } from "node:crypto";

import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { prismaAdapter } from "@better-auth/prisma-adapter";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { organization, siwe } from "better-auth/plugins";
import { verifyMessage } from "viem";
import type { PrismaClient } from "@euthyna/db";

import type { Env } from "./env.js";
import { nearSignIn, type NearSignInOptions } from "./near-auth.js";
import { solanaSignIn } from "./solana-auth.js";

export const AGENT_API_KEY_CONFIG_ID = "agent";

/**
 * The subset of the Better Auth server API Euthyna relies on. Named here so
 * the HTTP layer and tests do not depend on inferred plugin generics.
 */
export interface MandateAuth {
  handler(request: Request): Promise<Response>;
  api: {
    getSession(input: { headers: Headers }): Promise<{
      user: { id: string; email: string; emailVerified: boolean };
      session: Record<string, unknown>;
    } | null>;
    verifyApiKey(input: {
      body: { key: string; configId: string };
    }): Promise<{
      valid: boolean;
      key: { referenceId: string; enabled?: boolean | null } | null;
    }>;
    createApiKey(input: {
      body: { configId: string; userId: string; name: string };
    }): Promise<{ key: string }>;
  };
}

export type AuthEnvironment = Pick<Env, "BETTER_AUTH_SECRET" | "BETTER_AUTH_URL" | "CONSOLE_ORIGIN">;

/** An ERC-4361 nonce: 24 alphanumeric characters from 16 random bytes. */
export function siweNonce(): string {
  return randomBytes(16).toString("hex").slice(0, 24);
}

/**
 * The relying party of keys made on a person's device: the parent domain of the console
 * (app.euthyna.io gives euthyna.io), so the same key works on every Euthyna name; localhost as is.
 */
export function deviceKeyRpId(consoleOrigin: string): string {
  const host = new URL(consoleOrigin).hostname;
  const labels = host.split(".");
  return labels.length > 2 ? labels.slice(-2).join(".") : host;
}

/**
 * People sign in with their wallet (NEAR, NEP-413 in near-auth.ts; EVM, EIP-4361; Solana in
 * solana-auth.ts) or a key on their device they added once signed in; agents use API keys.
 * The console is served from its own origin; the API origin only hosts `/api/auth`.
 */
export function buildAuthOptions(
  env: AuthEnvironment,
  database: BetterAuthOptions["database"],
  near?: NearSignInOptions,
): BetterAuthOptions {
  return {
    database,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    basePath: "/api/auth",
    trustedOrigins: [env.CONSOLE_ORIGIN],
    emailAndPassword: { enabled: false },
    plugins: [
      organization(),
      ...(near ? [nearSignIn(near)] : []),
      siwe({
        domain: new URL(env.CONSOLE_ORIGIN).host,
        anonymous: true,
        getNonce: async () => siweNonce(),
        verifyMessage: async ({ message, signature, address }) =>
          verifyMessage({ address: address as `0x${string}`, message, signature: signature as `0x${string}` }).catch(() => false),
      }),
      solanaSignIn({ origin: env.CONSOLE_ORIGIN }),
      // Added once signed in (Settings, Security): a key never opens a first session by itself.
      passkey({ rpID: deviceKeyRpId(env.CONSOLE_ORIGIN), rpName: "Euthyna", origin: env.CONSOLE_ORIGIN }),
      apiKey({
        configId: AGENT_API_KEY_CONFIG_ID,
        references: "user",
        storage: "database",
        rateLimit: { enabled: true, timeWindow: 60_000, maxRequests: 60 },
      }),
    ],
  } satisfies BetterAuthOptions;
}

export function createAuth(env: AuthEnvironment, client: PrismaClient, near?: NearSignInOptions): MandateAuth {
  return betterAuth(buildAuthOptions(env, prismaAdapter(client, { provider: "postgresql" }), near)) as unknown as MandateAuth;
}
