import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";

import { getTestInstance } from "better-auth/test";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { describe, expect, it } from "vitest";

import { buildAuthOptions, type AuthEnvironment } from "./auth.js";
import { cloudflareMail, codeMail, existingAccountMail, MailRecipientRefusedError, type Mail } from "./email.js";
import { MAX_SENDS_PER_HOUR, MAX_TRIES, readSignUpToken, signUpToken } from "./email-signup.js";

const authEnv: AuthEnvironment = {
  BETTER_AUTH_SECRET: "0123456789012345678901234567890123456789",
  BETTER_AUTH_URL: "http://api.example.com",
  CONSOLE_ORIGIN: "https://app.example.com",
};
const near = { recipient: "app.example.com", isFullAccessKey: async () => true };
const RP_ID = "example.com";

/** A browser with a cookie jar, talking to the auth handler. */
async function instance() {
  const outbox: Mail[] = [];
  const { auth } = await getTestInstance(
    // The test instance signs a user up by password first; Euthyna itself has none.
    { ...buildAuthOptions(authEnv, undefined, near, async (mail) => {
      outbox.push(mail);
    }), emailAndPassword: { enabled: true } },
    { port: 3001 },
  );
  const browser = () => {
    const jar = new Map<string, string>();
    const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
      const headers: Record<string, string> = { origin: authEnv.CONSOLE_ORIGIN };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (jar.size) headers.cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
      const response = await auth.handler(new Request(`${authEnv.BETTER_AUTH_URL}/api/auth${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) }));
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(";");
        const index = pair!.indexOf("=");
        jar.set(pair!.slice(0, index), pair!.slice(index + 1));
      }
      return response;
    };
    return { post: (path: string, body: unknown) => call("POST", path, body), get: (path: string) => call("GET", path), jar };
  };
  return { auth, outbox, browser };
}

const codeIn = (mail: Mail | undefined) => mail?.text.match(/\b(\d{6})\b/)?.[1];

/** A software authenticator: a P-256 key and the "none" attestation a passkey manager sends. */
function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  void privateKey;
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const credentialId = randomBytes(16);
  const bytes = (data: Buffer) => (data.length < 24 ? Buffer.from([0x40 + data.length]) : data.length < 256 ? Buffer.from([0x58, data.length]) : Buffer.from([0x59, data.length >> 8, data.length & 0xff]));
  const text = (value: string) => Buffer.concat([Buffer.from([0x60 + value.length]), Buffer.from(value)]);
  const cose = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from([0x22, 0x58, 0x20]),
    Buffer.from(jwk.y, "base64url"),
  ]);
  const register = (options: { challenge: string }, origin = authEnv.CONSOLE_ORIGIN) => {
    const authData = Buffer.concat([
      createHash("sha256").update(RP_ID).digest(),
      Buffer.from([0x45]),
      Buffer.alloc(4),
      Buffer.alloc(16),
      Buffer.from([0, credentialId.length]),
      credentialId,
      cose,
    ]);
    const attestationObject = Buffer.concat([Buffer.from([0xa3]), text("fmt"), text("none"), text("attStmt"), Buffer.from([0xa0]), text("authData"), bytes(authData), authData]);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }));
    return {
      id: credentialId.toString("base64url"),
      rawId: credentialId.toString("base64url"),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: { clientDataJSON: clientDataJSON.toString("base64url"), attestationObject: attestationObject.toString("base64url"), transports: ["internal"] },
    };
  };
  return { register };
}

async function verifiedToken(post: (path: string, body: unknown) => Promise<Response>, outbox: Mail[], address: string) {
  expect((await post("/email/send-code", { email: address })).status).toBe(200);
  const response = await post("/email/verify-code", { email: address, code: codeIn(outbox.at(-1)) });
  expect(response.status).toBe(200);
  return ((await response.json()) as { token: string }).token;
}

async function signUp(browser: ReturnType<Awaited<ReturnType<typeof instance>>["browser"]>, token: string) {
  const options = await browser.get(`/passkey/generate-register-options?context=${encodeURIComponent(token)}`);
  if (options.status !== 200) return options;
  const json = (await options.json()) as { challenge: string };
  return browser.post("/passkey/verify-registration", { response: authenticator().register(json), createSession: true });
}

describe("email codes", () => {
  it("sends a six-digit code that verifies once into a short sign-up token", async () => {
    const { outbox, browser } = await instance();
    const { post } = browser();
    const response = await post("/email/send-code", { email: " Ana@Example.org " });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: true });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.to).toBe("ana@example.org");
    expect(outbox[0]!.subject).toBe("Your Euthyna sign-up code");
    const code = codeIn(outbox[0]);
    expect(code).toMatch(/^\d{6}$/);
    expect(outbox[0]!.html).toContain(code);

    const verified = await post("/email/verify-code", { email: "ana@example.org", code });
    expect(verified.status).toBe(200);
    const { token } = (await verified.json()) as { token: string };
    expect(readSignUpToken(authEnv.BETTER_AUTH_SECRET, token, new Date())?.email).toBe("ana@example.org");

    expect((await post("/email/verify-code", { email: "ana@example.org", code })).status).toBe(400);
  });

  it("burns the code after five wrong tries", async () => {
    const { outbox, browser } = await instance();
    const { post } = browser();
    await post("/email/send-code", { email: "bo@example.org" });
    const code = codeIn(outbox[0])!;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < MAX_TRIES; i += 1) expect((await post("/email/verify-code", { email: "bo@example.org", code: wrong })).status).toBe(400);
    expect((await post("/email/verify-code", { email: "bo@example.org", code })).status).toBe(400);
  });

  it("answers the same for an address that has an account, and sends it a note without a code", async () => {
    const { outbox, browser } = await instance();
    const first = browser();
    await signUp(first, await verifiedToken(first.post, outbox, "cy@example.org"));
    const other = browser();
    const response = await other.post("/email/send-code", { email: "cy@example.org" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: true });
    expect(outbox.at(-1)!.subject).toBe("Your Euthyna account");
    expect(codeIn(outbox.at(-1))).toBeUndefined();
    expect((await other.post("/email/verify-code", { email: "cy@example.org", code: "123456" })).status).toBe(400);
  });

  it("sends at most a few codes an hour to one address", async () => {
    const { browser } = await instance();
    const { post } = browser();
    for (let i = 0; i < MAX_SENDS_PER_HOUR; i += 1) expect((await post("/email/send-code", { email: "dee@example.org" })).status).toBe(200);
    expect((await post("/email/send-code", { email: "dee@example.org" })).status).toBe(429);
  });

  it("refuses what is not an email", async () => {
    const { browser } = await instance();
    expect((await browser().post("/email/send-code", { email: "not an email" })).status).toBe(400);
  });

  it("says email is unavailable when the server has none", async () => {
    const { auth } = await getTestInstance({ ...buildAuthOptions(authEnv, undefined, near), emailAndPassword: { enabled: true } }, { port: 3001 });
    const response = await auth.handler(new Request(`${authEnv.BETTER_AUTH_URL}/api/auth/email/send-code`, { method: "POST", headers: { "content-type": "application/json", origin: authEnv.CONSOLE_ORIGIN }, body: JSON.stringify({ email: "eve@example.org" }) }));
    expect(response.status).toBe(503);
  });
});

describe("sign up with an email and a passkey", () => {
  it("creates the account only once the passkey is made, verified email and session included", async () => {
    const { auth, outbox, browser } = await instance();
    const person = browser();
    const token = await verifiedToken(person.post, outbox, "fay@example.org");
    const done = await signUp(person, token);
    expect(done.status).toBe(200);
    const body = (await done.json()) as { user: { email: string; emailVerified: boolean } };
    expect(body.user).toMatchObject({ email: "fay@example.org", emailVerified: true });
    const session = await auth.api.getSession({ headers: new Headers({ cookie: [...person.jar].map(([k, v]) => `${k}=${v}`).join("; ") }) });
    expect(session?.user.email).toBe("fay@example.org");
  });

  it("uses a sign-up token once", async () => {
    const { outbox, browser } = await instance();
    const token = await verifiedToken(browser().post, outbox, "gus@example.org");
    expect((await signUp(browser(), token)).status).toBe(200);
    expect((await signUp(browser(), token)).status).not.toBe(200);
  });

  it("refuses a registration with no token, a forged token or an expired one", async () => {
    const { browser } = await instance();
    expect((await browser().get("/passkey/generate-register-options")).status).not.toBe(200);
    const forged = signUpToken("another secret that is long enough to sign", { email: "hal@example.org", jti: "x", exp: Date.now() + 60_000 });
    expect((await browser().get(`/passkey/generate-register-options?context=${encodeURIComponent(forged)}`)).status).toBe(401);
    const expired = signUpToken(authEnv.BETTER_AUTH_SECRET, { email: "hal@example.org", jti: "y", exp: Date.now() - 1 });
    expect((await browser().get(`/passkey/generate-register-options?context=${encodeURIComponent(expired)}`)).status).toBe(401);
  });

  it("refuses a key made for another origin", async () => {
    const { outbox, browser } = await instance();
    const person = browser();
    const token = await verifiedToken(person.post, outbox, "ivy@example.org");
    const options = (await (await person.get(`/passkey/generate-register-options?context=${encodeURIComponent(token)}`)).json()) as { challenge: string };
    const response = await person.post("/passkey/verify-registration", { response: authenticator().register(options, "https://evil.example.net"), createSession: true });
    expect(response.status).toBe(400);
  });
});

describe("adding an email to a wallet account", () => {
  async function walletSession(browser: ReturnType<Awaited<ReturnType<typeof instance>>["browser"]>) {
    const account = privateKeyToAccount(generatePrivateKey());
    const { nonce } = (await (await browser.post("/siwe/nonce", {})).json()) as { nonce: string };
    const message = createSiweMessage({ domain: "app.example.com", address: account.address, uri: authEnv.CONSOLE_ORIGIN, version: "1", chainId: 1, nonce, statement: "Sign in to Euthyna" });
    expect((await browser.post("/siwe/verify", { message, signature: await account.signMessage({ message }) })).status).toBe(200);
  }

  it("links a verified address to the signed-in account", async () => {
    const { auth, outbox, browser } = await instance();
    const person = browser();
    await walletSession(person);
    await person.post("/email/send-code", { email: "jo@example.org" });
    expect(outbox.at(-1)!.subject).toBe("Your Euthyna code");
    const response = await person.post("/email/verify-code", { email: "jo@example.org", code: codeIn(outbox.at(-1)) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ linked: true, email: "jo@example.org" });
    const session = await auth.api.getSession({ headers: new Headers({ cookie: [...person.jar].map(([k, v]) => `${k}=${v}`).join("; ") }) });
    expect(session?.user).toMatchObject({ email: "jo@example.org", emailVerified: true });
  });

  it("never links an address another account holds, and sends it nothing", async () => {
    const { outbox, browser } = await instance();
    const owner = browser();
    await signUp(owner, await verifiedToken(owner.post, outbox, "kim@example.org"));
    const sent = outbox.length;
    const other = browser();
    await walletSession(other);
    expect((await other.post("/email/send-code", { email: "kim@example.org" })).status).toBe(200);
    expect(outbox).toHaveLength(sent);
    expect((await other.post("/email/verify-code", { email: "kim@example.org", code: "123456" })).status).toBe(400);
  });

  it("still lets a signed-in person add a passkey to their own account", async () => {
    const { auth, browser } = await instance();
    const person = browser();
    await walletSession(person);
    const options = (await (await person.get("/passkey/generate-register-options")).json()) as { challenge: string };
    const response = await person.post("/passkey/verify-registration", { response: authenticator().register(options) });
    expect(response.status).toBe(200);
    const session = await auth.api.getSession({ headers: new Headers({ cookie: [...person.jar].map(([k, v]) => `${k}=${v}`).join("; ") }) });
    const added = (await response.json()) as { userId: string };
    expect(added.userId).toBe(session?.user.id);
  });

  it("does not accept a sign-up code from a signed-out browser for a link started signed in", async () => {
    const { outbox, browser } = await instance();
    const person = browser();
    await walletSession(person);
    await person.post("/email/send-code", { email: "lee@example.org" });
    const code = codeIn(outbox.at(-1));
    expect((await browser().post("/email/verify-code", { email: "lee@example.org", code })).status).toBe(400);
    // Still there for the person who asked.
    expect((await person.post("/email/verify-code", { email: "lee@example.org", code })).status).toBe(200);
  });
});

describe("emails", () => {
  it("are plain, in English, and name the console", () => {
    const mail = codeMail({ to: "a@example.org", code: "042917", purpose: "sign-up", consoleUrl: "https://app.euthyna.io", minutes: 10 });
    expect(mail.text).toContain("042917");
    expect(mail.text).toContain("app.euthyna.io");
    expect(mail.html).not.toMatch(/<img|<script/);
    expect(existingAccountMail({ to: "a@example.org", consoleUrl: "https://app.euthyna.io" }).text).not.toMatch(/\d{6}/);
  });

  it("go through Cloudflare Email Sending with the send-only token", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const send = cloudflareMail({
      accountId: "0".repeat(32),
      token: "t",
      from: "no-reply@notify.euthyna.io",
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ success: true, result: { queued: ["a@example.org"], permanent_bounces: [] } }));
      }) as typeof fetch,
    });
    await send({ to: "a@example.org", subject: "s", text: "t", html: "<p>t</p>" });
    expect(calls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${"0".repeat(32)}/email/sending/send`);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer t");
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ to: "a@example.org", from: { address: "no-reply@notify.euthyna.io", name: "Euthyna" } });
  });

  it("say so when the address is on the suppression list", async () => {
    const send = cloudflareMail({ accountId: "0".repeat(32), token: "t", from: "x@y.z", fetch: (async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10205, message: "email.sending.error.email.recipient_suppressed" }] }), { status: 400 })) as typeof fetch });
    await expect(send({ to: "a@example.org", subject: "s", text: "t", html: "t" })).rejects.toBeInstanceOf(MailRecipientRefusedError);
  });

  it("fail loudly when Cloudflare refuses", async () => {
    const send = cloudflareMail({ accountId: "0".repeat(32), token: "t", from: "x@y.z", fetch: (async () => new Response(JSON.stringify({ success: false }), { status: 403 })) as typeof fetch });
    await expect(send({ to: "a@example.org", subject: "s", text: "t", html: "t" })).rejects.toThrow(/not sent/);
  });
});
