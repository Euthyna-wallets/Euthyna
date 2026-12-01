import { randomBytes } from "node:crypto";

import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { prismaAdapter } from "@better-auth/prisma-adapter";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { organization, siwe } from "better-auth/plugins";
import { verifyMessage } from "viem";
import type { PrismaClient } from "@euthyna/db";

import type { Env } from "./env.js";
import { emailSignUp, passkeySignUp } from "./email-signup.js";
import { inviteLinks } from "./invite-link.js";
import type { Invitations } from "./invitations.js";
import { noMail, type SendMail } from "./email.js";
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
 * solana-auth.ts) or a passkey, made at sign-up with a verified email or added once signed in;
 * agents use API keys.
 * The console is served from its own origin; the API origin only hosts `/api/auth`.
 */
export function buildAuthOptions(
  env: AuthEnvironment,
  database: BetterAuthOptions["database"],
  near?: NearSignInOptions,
  sendMail: SendMail = noMail,
  invitations?: Pick<Invitations, "preview" | "accept">,
): BetterAuthOptions {
  return {
    database,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    basePath: "/api/auth",
    trustedOrigins: [env.CONSOLE_ORIGIN],
    emailAndPassword: { enabled: false },
    // Invitations are links sent by email (invitations.ts, invite-link.ts): the organization
    // plugin's own, accepted by id, would be a second way in.
    disabledPaths: [
      "/organization/invite-member",
      "/organization/accept-invitation",
      "/organization/reject-invitation",
      "/organization/cancel-invitation",
      "/organization/get-invitation",
      "/organization/list-invitations",
      "/organization/list-user-invitations",
    ],
    // Behind Cloudflare: its header is the client's address (the API refuses anything else).
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip", "fly-client-ip", "x-forwarded-for"] } },
    rateLimit: {
      // In PostgreSQL (`rateLimit`), so every API machine counts the same requests and a restart
      // forgets none (audit A-12).
      storage: "database",
      customRules: {
        "/email/send-code": { window: 600, max: 5 },
        "/email/verify-code": { window: 600, max: 20 },
        "/passkey/generate-register-options": { window: 600, max: 20 },
        "/invitation/preview": { window: 600, max: 30 },
        "/invitation/accept-link": { window: 600, max: 10 },
      },
    },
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
      // A passkey is made at sign-up, after the email is verified (email-signup.ts), or added
      // once signed in from a fresh session (Settings, Security).
      ...(invitations ? [inviteLinks(invitations)] : []),
      emailSignUp({ secret: env.BETTER_AUTH_SECRET, send: sendMail, consoleUrl: env.CONSOLE_ORIGIN }),
      passkey({
        rpID: deviceKeyRpId(env.CONSOLE_ORIGIN),
        rpName: "Euthyna",
        origin: env.CONSOLE_ORIGIN,
        registration: passkeySignUp({ secret: env.BETTER_AUTH_SECRET }) as never,
      }),
      apiKey({
        configId: AGENT_API_KEY_CONFIG_ID,
        references: "user",
        storage: "database",
        rateLimit: { enabled: true, timeWindow: 60_000, maxRequests: 60 },
      }),
    ],
  } satisfies BetterAuthOptions;
}

export function createAuth(env: AuthEnvironment, client: PrismaClient, near?: NearSignInOptions, sendMail?: SendMail, invitations?: Pick<Invitations, "preview" | "accept">): MandateAuth {
  return betterAuth(buildAuthOptions(env, prismaAdapter(client, { provider: "postgresql" }), near, sendMail, invitations)) as unknown as MandateAuth;
}
