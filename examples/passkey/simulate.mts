/**
 * Runs passkey.ts outside a browser: a software authenticator stands for the device, and the
 * account is created and used through the API exactly as a page would.
 *
 *   EUTHYNA_KEY=eut_… npx tsx simulate.mts
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { recoverMessageAddress } from "viem";

import { passkeySigner, signWithPasskey, type WebauthnRequest } from "./passkey.js";

const API = process.env.EUTHYNA_API ?? "https://api.euthyna.io/v1";
const RP_ID = process.env.RP_ID ?? "example.com";
const ORIGIN = `https://${RP_ID}`;

// The software authenticator: one P-256 key, user present and verified.
const device = generateKeyPairSync("ec", { namedCurve: "P-256" });
const spki = device.publicKey.export({ type: "spki", format: "der" });
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    credentials: {
      async get({ publicKey }: { publicKey: { rpId: string; challenge: Uint8Array } }) {
        const authenticatorData = Buffer.concat([createHash("sha256").update(publicKey.rpId).digest(), Buffer.from([0x05, 0, 0, 0, 1])]);
        const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: Buffer.from(publicKey.challenge).toString("base64url"), origin: ORIGIN, crossOrigin: false }));
        const signature = sign("sha256", Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]), device.privateKey);
        return { response: { authenticatorData, clientDataJSON, signature } };
      },
    },
  },
});

async function api<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.EUTHYNA_KEY}`, ...(method === "GET" ? {} : { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = {} as T & { error?: { code: string; message: string } };
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON: an answer from the edge (502, 504), not from the API.
  }
  // Relaying a signature waits for the chain; when the edge gives up first, the action's status says what happened.
  if (response.status >= 502 && path.endsWith("/signatures")) return json;
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${json.error?.code ?? ""} ${json.error?.message ?? text.slice(0, 80)}`);
  return json;
}
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  throw new Error("timed out");
}

const signer = passkeySigner(RP_ID, spki.buffer.slice(spki.byteOffset, spki.byteOffset + spki.byteLength) as ArrayBuffer);
console.log(`owner ${signer}`);

// The account, created by one passkey prompt.
const name = `Passkey ${new Date().toISOString().slice(0, 19)}`;
const networks = ["base"];
const { challenge } = await api<{ challenge: string }>("/accounts/creation-challenge", {});
const { request } = await api<{ request: WebauthnRequest }>("/accounts/creation-request", { name, challenge, signer, proof: "setup", networks });
const created = await api<{ id: string }>("/accounts", { name, challenge, networks, proof: "setup", threshold: 1, owners: [{ kind: "signer", signer, ...(await signWithPasskey(request)) }] });
type Account = { status: string; wallets: Array<{ network: string; address: string | null }> };
const account = await until(() => api<Account>(`/accounts/${created.id}`), (now) => now.status === "active" && now.wallets.some((wallet) => wallet.address));
const address = account.wallets.find((wallet) => wallet.network.startsWith("eip155:"))!.address!;
console.log(`account ${created.id} active, EVM address ${address}`);

// An owner action approved by a second prompt: a message signed by the account.
const message = `Hello from ${address}`;
const asked = await api<{ id: string }>(`/accounts/${created.id}/personal-messages`, { message });
type Action = { status: string; failure: string | null; payloads: Array<{ owner_id: string } & WebauthnRequest> };
const action = await api<Action>(`/actions/${asked.id}`);
const payload = action.payloads.find((item) => item.owner_id === signer)!;
await api(`/actions/${asked.id}/signatures`, { owner_id: signer, ...(await signWithPasskey(payload)) });
const done = await until(() => api<Action>(`/actions/${asked.id}`), (now) => ["executed", "failed", "expired"].includes(now.status));
if (done.status !== "executed") throw new Error(`action ${done.status} ${done.failure ?? ""}`);
type Signed = { data: Array<{ state: string; signature: string | null }> };
const list = await until(() => api<Signed>(`/accounts/${created.id}/typed-data`), (page) => page.data[0]?.state === "signed");
const recovered = await recoverMessageAddress({ message, signature: list.data[0]!.signature as `0x${string}` });
console.log(`message signed by ${recovered} (${recovered.toLowerCase() === address.toLowerCase() ? "the account" : "NOT the account"})`);
