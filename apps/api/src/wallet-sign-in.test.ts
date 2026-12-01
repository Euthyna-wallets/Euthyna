import { generateKeyPairSync, sign } from "node:crypto";

import { getTestInstance } from "better-auth/test";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { describe, expect, it } from "vitest";

import { buildAuthOptions, deviceKeyRpId, siweNonce, type AuthEnvironment } from "./auth.js";
import { decodeBase58, solanaSignInMessage, verifySolanaSignature } from "./solana-auth.js";

const authEnv: AuthEnvironment = {
  BETTER_AUTH_SECRET: "0123456789012345678901234567890123456789",
  BETTER_AUTH_URL: "http://api.example.com",
  CONSOLE_ORIGIN: "https://app.example.com",
};
const headers = { "content-type": "application/json", origin: authEnv.CONSOLE_ORIGIN };
const near = { recipient: "app.example.com", isFullAccessKey: async () => true };

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let value = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let out = "";
  while (value > 0n) {
    out = ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}

function solanaWallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { address: base58(raw), sign: (text: string) => sign(null, Buffer.from(text, "utf8"), privateKey) };
}

async function instance() {
  const { auth } = await getTestInstance({ ...buildAuthOptions(authEnv, undefined, near), emailAndPassword: { enabled: true } }, { port: 3001 });
  const post = (path: string, body: unknown) => auth.handler(new Request(`${authEnv.BETTER_AUTH_URL}/api/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
  return { auth, post };
}

describe("device keys", () => {
  it("are made for the console's parent domain", () => {
    expect(deviceKeyRpId("https://app.euthyna.io")).toBe("euthyna.io");
    expect(deviceKeyRpId("http://localhost:5173")).toBe("localhost");
  });
});

describe("sign in with an EVM wallet (EIP-4361)", () => {
  it("opens a session for the console's domain, with a nonce used once", async () => {
    const { post } = await instance();
    const account = privateKeyToAccount(generatePrivateKey());
    const { nonce } = (await (await post("/siwe/nonce", {})).json()) as { nonce: string };
    expect(nonce).toMatch(/^[a-f0-9]{24}$/);
    const message = createSiweMessage({ domain: "app.example.com", address: account.address, uri: authEnv.CONSOLE_ORIGIN, version: "1", chainId: 1, nonce, statement: "Sign in to Euthyna" });
    const signature = await account.signMessage({ message });
    const first = await post("/siwe/verify", { message, signature });
    expect(first.status).toBe(200);
    expect(first.headers.get("set-cookie")).toMatch(/session_token/);
    const replay = await post("/siwe/verify", { message, signature });
    expect(replay.status).toBe(401);
  });

  it("refuses a message written for another domain", async () => {
    const { post } = await instance();
    const account = privateKeyToAccount(generatePrivateKey());
    const { nonce } = (await (await post("/siwe/nonce", {})).json()) as { nonce: string };
    const message = createSiweMessage({ domain: "evil.example.com", address: account.address, uri: "https://evil.example.com", version: "1", chainId: 1, nonce });
    const response = await post("/siwe/verify", { message, signature: await account.signMessage({ message }) });
    expect(response.status).toBe(401);
  });

  it("refuses another wallet's signature", async () => {
    const { post } = await instance();
    const account = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    const { nonce } = (await (await post("/siwe/nonce", {})).json()) as { nonce: string };
    const message = createSiweMessage({ domain: "app.example.com", address: account.address, uri: authEnv.CONSOLE_ORIGIN, version: "1", chainId: 1, nonce });
    const response = await post("/siwe/verify", { message, signature: await other.signMessage({ message }) });
    expect(response.status).toBe(401);
  });

  it("makes nonces of 24 hex characters", () => {
    expect(siweNonce()).toMatch(/^[a-f0-9]{24}$/);
  });
});

describe("sign in with a Solana wallet", () => {
  it("opens a session once for the text the wallet signed, naming the console's domain", async () => {
    const { post } = await instance();
    const wallet = solanaWallet();
    const challenge = (await (await post("/solana/challenge", { address: wallet.address })).json()) as { message: string; nonce: string };
    expect(challenge.message.split("\n")[0]).toBe("app.example.com wants you to sign in with your Solana account:");
    expect(challenge.message).toContain(wallet.address);
    const signature = wallet.sign(challenge.message).toString("base64");
    const first = await post("/sign-in/solana", { address: wallet.address, nonce: challenge.nonce, signature });
    expect(first.status).toBe(200);
    expect(first.headers.get("set-cookie")).toMatch(/session_token/);
    const replay = await post("/sign-in/solana", { address: wallet.address, nonce: challenge.nonce, signature });
    expect(replay.status).toBe(401);
  });

  it("refuses another wallet's signature and a text it did not give", async () => {
    const { post } = await instance();
    const wallet = solanaWallet();
    const other = solanaWallet();
    const challenge = (await (await post("/solana/challenge", { address: wallet.address })).json()) as { message: string; nonce: string };
    const forged = await post("/sign-in/solana", { address: wallet.address, nonce: challenge.nonce, signature: other.sign(challenge.message).toString("base64") });
    expect(forged.status).toBe(401);
    const again = (await (await post("/solana/challenge", { address: wallet.address })).json()) as { message: string; nonce: string };
    const changed = await post("/sign-in/solana", { address: wallet.address, nonce: again.nonce, signature: wallet.sign(again.message.replace("app.example.com", "evil.example.com")).toString("base64") });
    expect(changed.status).toBe(401);
  });

  it("checks ed25519 signatures over the exact text", () => {
    const wallet = solanaWallet();
    const text = solanaSignInMessage({ domain: "a.b", uri: "https://a.b", address: wallet.address, nonce: "n", issuedAt: "t", expiresAt: "u" });
    const signature = wallet.sign(text);
    expect(verifySolanaSignature(wallet.address, text, signature)).toBe(true);
    expect(verifySolanaSignature(wallet.address, `${text} `, signature)).toBe(false);
    expect(decodeBase58(wallet.address)).toHaveLength(32);
  });
});
