import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";

import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as z from "zod";

import { codeMail, existingAccountMail, MailNotConfiguredError, MailRecipientRefusedError, type SendMail } from "./email.js";

/**
 * Sign-up with an email and a passkey, and adding a verified email to a signed-in account.
 *
 * 1. `POST /email/send-code` sends a six-digit code. Signed out, an address that already has an
 *    account gets a note instead of a code; the answer is the same either way (no enumeration).
 * 2. `POST /email/verify-code` checks it: five tries, ten minutes, once. Signed out it returns a
 *    short signed token naming the address; signed in it adds the address to the account.
 * 3. The token is the `context` of the passkey registration (`registration.requireSession: false`):
 *    `resolveUser` accepts nothing else, and the user is created in `afterVerification`, once the
 *    WebAuthn ceremony succeeded, in the same transaction as the passkey and the session.
 */
export const CODE_TTL_MS = 10 * 60_000;
export const TOKEN_TTL_MS = 10 * 60_000;
export const MAX_TRIES = 5;
export const MAX_SENDS_PER_HOUR = 5;
const CODE_PREFIX = "email-code:";
const SENDS_PREFIX = "email-code-sends:";
const USED_PREFIX = "email-signup-used:";
const TOKEN_DOMAIN = "euthyna:email-signup:v1";

export interface EmailSignUpOptions {
  secret: string;
  send: SendMail;
  /** Where the console is, named in the emails. */
  consoleUrl: string;
  now?: () => Date;
}

type CodeRecord = { hash: string; tries: number; userId: string | null };
type TokenPayload = { email: string; jti: string; exp: number };

const email = z.string().trim().toLowerCase().max(254).email();

const b64u = (bytes: Buffer) => bytes.toString("base64url");

function key(secret: string, label: string): Buffer {
  return createHmac("sha256", secret).update(`${TOKEN_DOMAIN}:${label}`).digest();
}

function codeHash(secret: string, address: string, code: string): string {
  return createHmac("sha256", key(secret, "code")).update(`${address}\n${code}`).digest("hex");
}

export function signUpToken(secret: string, payload: TokenPayload): string {
  const body = b64u(Buffer.from(JSON.stringify(payload)));
  return `${body}.${b64u(createHmac("sha256", key(secret, "token")).update(body).digest())}`;
}

/** The address a sign-up token names, if its signature holds and it has not expired. */
export function readSignUpToken(secret: string, token: string | null | undefined, now: Date): TokenPayload | null {
  if (!token || token.length > 1_000) return null;
  const [body, signature, extra] = token.split(".");
  if (!body || !signature || extra !== undefined) return null;
  const expected = createHmac("sha256", key(secret, "token")).update(body).digest();
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
    if (typeof payload.email !== "string" || typeof payload.jti !== "string" || typeof payload.exp !== "number") return null;
    if (payload.exp < now.getTime()) return null;
    return payload;
  } catch {
    return null;
  }
}

const sameCode = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const INVALID = "That code is wrong or has expired. Ask for a new one.";

export function emailSignUp(options: EmailSignUpOptions) {
  const now = options.now ?? (() => new Date());
  return {
    id: "email-signup",
    endpoints: {
      sendEmailCode: createAuthEndpoint("/email/send-code", {
        method: "POST",
        body: z.object({ email }).strict(),
      }, async (ctx) => {
        const address = ctx.body.email;
        const session = await getSessionFromCtx(ctx);
        // At most a few emails an hour to one address, whoever asks.
        const sendsId = `${SENDS_PREFIX}${address}`;
        const sends = await ctx.context.internalAdapter.findVerificationValue(sendsId);
        const count = sends && new Date(sends.expiresAt).getTime() > now().getTime() ? Number(sends.value) || 0 : 0;
        if (count >= MAX_SENDS_PER_HOUR) throw APIError.fromStatus("TOO_MANY_REQUESTS", { message: "Too many codes for this address. Try again in an hour." });
        if (sends) await ctx.context.internalAdapter.deleteVerificationByIdentifier(sendsId);
        await ctx.context.internalAdapter.createVerificationValue({
          identifier: sendsId,
          value: String(count + 1),
          expiresAt: count > 0 && sends ? new Date(sends.expiresAt) : new Date(now().getTime() + 60 * 60_000),
        });

        const owner = (await ctx.context.internalAdapter.findUserByEmail(address))?.user ?? null;
        const taken = owner !== null && owner.id !== session?.user.id;
        try {
          if (taken && !session) {
            await options.send(existingAccountMail({ to: address, consoleUrl: options.consoleUrl }));
          } else if (!taken) {
            await ctx.context.internalAdapter.deleteVerificationByIdentifier(`${CODE_PREFIX}${address}`);
            const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
            const record: CodeRecord = { hash: codeHash(options.secret, address, code), tries: 0, userId: session?.user.id ?? null };
            await ctx.context.internalAdapter.createVerificationValue({
              identifier: `${CODE_PREFIX}${address}`,
              value: JSON.stringify(record),
              expiresAt: new Date(now().getTime() + CODE_TTL_MS),
            });
            await options.send(codeMail({ to: address, code, purpose: session ? "link" : "sign-up", consoleUrl: options.consoleUrl, minutes: CODE_TTL_MS / 60_000 }));
          }
          // Signed in and the address is another person's: no email, and the code check fails as any wrong code does.
        } catch (cause) {
          if (cause instanceof MailNotConfiguredError) throw APIError.fromStatus("SERVICE_UNAVAILABLE", { message: "Email is not available on this server." });
          if (cause instanceof MailRecipientRefusedError) throw APIError.fromStatus("BAD_REQUEST", { message: "This address does not receive our email: check it, or use another one." });
          ctx.context.logger.error("email not sent", cause instanceof Error ? cause.message : cause);
          // Not 502: Cloudflare would answer in its own words instead of ours.
          throw APIError.fromStatus("SERVICE_UNAVAILABLE", { message: "The email could not be sent. Try again." });
        }
        return ctx.json({ sent: true });
      }),
      verifyEmailCode: createAuthEndpoint("/email/verify-code", {
        method: "POST",
        body: z.object({ email, code: z.string().trim().regex(/^\d{6}$/, "six digits") }).strict(),
      }, async (ctx) => {
        const address = ctx.body.email;
        const session = await getSessionFromCtx(ctx);
        const identifier = `${CODE_PREFIX}${address}`;
        // Consumed first: two guesses at once never both read the same record.
        const kept = await ctx.context.internalAdapter.consumeVerificationValue(identifier);
        if (!kept) throw APIError.fromStatus("BAD_REQUEST", { message: INVALID });
        const record = JSON.parse(kept.value) as CodeRecord;
        const forThisCaller = (record.userId ?? null) === (session?.user.id ?? null);
        if (!forThisCaller || !sameCode(record.hash, codeHash(options.secret, address, ctx.body.code))) {
          if (forThisCaller && record.tries + 1 < MAX_TRIES) {
            await ctx.context.internalAdapter.createVerificationValue({ identifier, value: JSON.stringify({ ...record, tries: record.tries + 1 }), expiresAt: new Date(kept.expiresAt) });
          } else if (!forThisCaller) {
            // Someone else's code: put it back as it was.
            await ctx.context.internalAdapter.createVerificationValue({ identifier, value: kept.value, expiresAt: new Date(kept.expiresAt) });
          }
          throw APIError.fromStatus("BAD_REQUEST", { message: INVALID });
        }
        if (session) {
          const owner = (await ctx.context.internalAdapter.findUserByEmail(address))?.user ?? null;
          if (owner && owner.id !== session.user.id) throw APIError.fromStatus("BAD_REQUEST", { message: INVALID });
          const updated = await ctx.context.internalAdapter.updateUser(session.user.id, { email: address, emailVerified: true });
          // The session's copy of the user (and its cookie cache) shows the new address at once.
          await ctx.context.internalAdapter.refreshUserSessions(updated);
          await setSessionCookie(ctx, { session: session.session, user: updated });
          return ctx.json({ linked: true, email: address });
        }
        const token = signUpToken(options.secret, { email: address, jti: randomUUID(), exp: now().getTime() + TOKEN_TTL_MS });
        return ctx.json({ token, expiresInSeconds: TOKEN_TTL_MS / 1000 });
      }),
    },
    hooks: {
      before: [
        {
          // Passkey registration no longer requires a session (sign-up has none): one started
          // from a session still needs a fresh one, as the plugin's own middleware asked.
          matcher: (ctx) => ctx.path === "/passkey/generate-register-options" || ctx.path === "/passkey/verify-registration",
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getSessionFromCtx(ctx);
            if (!session) return;
            const freshAge = ctx.context.sessionConfig.freshAge;
            const created = new Date(session.session.createdAt).getTime();
            if (freshAge > 0 && now().getTime() - created > freshAge * 1000) {
              throw APIError.fromStatus("FORBIDDEN", { message: "Sign in again to add a passkey." });
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

/** The `registration` options of the passkey plugin for email sign-up. */
export function passkeySignUp(options: { secret: string; now?: () => Date }) {
  const now = options.now ?? (() => new Date());
  return {
    requireSession: false,
    resolveUser: async ({ ctx, context }: { ctx: { context: { internalAdapter: { findUserByEmail(email: string): Promise<{ user: { id: string } } | null> } } }; context?: string | null }) => {
      const payload = readSignUpToken(options.secret, context, now());
      if (!payload) throw APIError.fromStatus("UNAUTHORIZED", { message: "Verify your email first." });
      if (await ctx.context.internalAdapter.findUserByEmail(payload.email)) throw APIError.fromStatus("UNAUTHORIZED", { message: "Verify your email first." });
      // A handle for the authenticator only: the user is created once the key is made.
      return { id: randomUUID(), name: payload.email, displayName: payload.email };
    },
    afterVerification: async ({ ctx, context }: {
      ctx: {
        context: {
          internalAdapter: {
            findUserByEmail(email: string): Promise<{ user: { id: string } } | null>;
            reserveVerificationValue(data: { identifier: string; value: string; expiresAt: Date }): Promise<boolean>;
            createUser(user: { email: string; name: string; emailVerified: boolean }): Promise<{ id: string }>;
          };
        };
      };
      context?: string | null;
    }) => {
      // A passkey added from a session: the plugin attributes it to that session's user.
      if (!context) return;
      const session = await getSessionFromCtx(ctx as never).catch(() => null);
      if (session) throw APIError.fromStatus("BAD_REQUEST", { message: "Already signed in." });
      const payload = readSignUpToken(options.secret, context, now());
      if (!payload) throw APIError.fromStatus("UNAUTHORIZED", { message: "Verify your email first." });
      const first = await ctx.context.internalAdapter.reserveVerificationValue({ identifier: `${USED_PREFIX}${payload.jti}`, value: payload.email, expiresAt: new Date(payload.exp + 60_000) });
      if (!first) throw APIError.fromStatus("UNAUTHORIZED", { message: "This sign-up was already used." });
      if (await ctx.context.internalAdapter.findUserByEmail(payload.email)) throw APIError.fromStatus("UNAUTHORIZED", { message: "Verify your email first." });
      const user = await ctx.context.internalAdapter.createUser({ email: payload.email, name: payload.email, emailVerified: true });
      return { userId: user.id, name: "Passkey" };
    },
  };
}
