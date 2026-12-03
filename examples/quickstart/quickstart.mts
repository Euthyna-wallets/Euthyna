/**
 * Euthyna quickstart: an account owned by one EVM key, its wallet on Base Sepolia, a first
 * transaction and a first signed message. Plain HTTPS and viem; nothing else.
 *
 *   EUTHYNA_KEY=eut_… npx tsx quickstart.mts
 *
 * OWNER_KEY (0x…, optional) is the owner's private key; a new one is made and printed otherwise.
 */
import { encodeFunctionData, erc20Abi, recoverMessageAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const API = process.env.EUTHYNA_API ?? "https://api.euthyna.io/v1";
const KEY = process.env.EUTHYNA_KEY;
if (!KEY) throw new Error("EUTHYNA_KEY: an integrator key with the admin right (console, Developers, API keys)");

const ownerKey = (process.env.OWNER_KEY ?? generatePrivateKey()) as `0x${string}`;
const owner = privateKeyToAccount(ownerKey);
const signer = `evm:${owner.address.toLowerCase()}`;
if (!process.env.OWNER_KEY) console.log(`owner key (keep it to run again): ${ownerKey}`);

async function api<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${KEY}`,
      ...(method === "GET" ? {} : { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }),
    },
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
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** What the API asks an EVM owner to sign is EIP-712 typed data: `eth_signTypedData_v4` in a wallet. */
type TypedData = { domain: object; types: Record<string, unknown>; primaryType: string; message: object };
async function signTyped(typed: TypedData): Promise<string> {
  const { EIP712Domain: _, ...types } = typed.types;
  return owner.signTypedData({ domain: typed.domain, types, primaryType: typed.primaryType, message: typed.message } as never);
}

type Action = { id: string; status: string; summary: string; failure: string | null; payloads: Array<{ owner_id: string; typed_data: TypedData }> };
/** Signs an owner action with the owner's key and waits until the vault ran it. */
async function approve(actionId: string): Promise<Action> {
  const action = await api<Action>(`/actions/${actionId}`);
  if (action.status === "awaiting_signatures") {
    const mine = action.payloads.find((payload) => payload.owner_id === signer)!;
    await api(`/actions/${actionId}/signatures`, { owner_id: signer, signature: await signTyped(mine.typed_data) });
  }
  const done = await until(() => api<Action>(`/actions/${actionId}`), (now) => ["executed", "failed", "expired"].includes(now.status), action.summary);
  if (done.status !== "executed") throw new Error(`${done.summary}: ${done.status} ${done.failure ?? ""}`);
  return done;
}

// 1. The account: the owner signs its creation and the request for its wallet, once.
const name = `Quickstart ${new Date().toISOString().slice(0, 19)}`;
const networks = ["base"];
const { challenge } = await api<{ challenge: string }>("/accounts/creation-challenge", {});
const { request } = await api<{ request: { typed_data: TypedData } }>("/accounts/creation-request", { name, challenge, signer, proof: "setup", networks });
const created = await api<{ id: string; vault: string }>("/accounts", {
  name, challenge, networks, proof: "setup", threshold: 1,
  owners: [{ kind: "signer", signer, signature: await signTyped(request.typed_data) }],
});
console.log(`account ${created.id} (vault ${created.vault}), creating…`);

type Account = { status: string; wallets: Array<{ network: string; address: string | null }> };
const account = await until(() => api<Account>(`/accounts/${created.id}`), (now) => now.status === "active" && now.wallets.some((wallet) => wallet.address), "the account");
const wallet = account.wallets.find((item) => item.network.startsWith("eip155:"))!;
console.log(`active; its EVM address is ${wallet.address} on ${wallet.network}`);

// 2. A transaction from the account's wallet: an ERC-20 approval of 1 USDC (it moves nothing).
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: ["0x000000000000000000000000000000000000dEaD", 1_000_000n] });
const since = new Date().toISOString();
const proposed = await api<{ id: string }>(`/accounts/${created.id}/transactions`, { transactions: [{ network: wallet.network, to: USDC, data }] });
await approve(proposed.id);
type Operations = { data: Array<{ created_at: string; status: string; transaction: string | null }> };
const sent = await until(
  () => api<Operations>(`/operations?account_id=${created.id}&limit=10`),
  (page) => page.data.some((operation) => operation.created_at >= since && (operation.transaction !== null || ["refused", "failed", "reverted"].includes(operation.status))),
  "the transaction",
);
const operation = sent.data.find((item) => item.created_at >= since)!;
console.log(`transaction ${operation.status}: ${operation.transaction}`);

// 3. A message signed by the account (`personal_sign`), as a dApp's sign-in asks.
const message = `Hello from ${wallet.address}`;
const asked = await api<{ id: string }>(`/accounts/${created.id}/personal-messages`, { message });
await approve(asked.id);
type Signed = { data: Array<{ state: string; signature: string | null }> };
const list = await until(() => api<Signed>(`/accounts/${created.id}/typed-data`), (page) => page.data[0]?.state === "signed", "the signature");
const recovered = await recoverMessageAddress({ message, signature: list.data[0]!.signature as `0x${string}` });
console.log(`message signed by ${recovered} (${recovered.toLowerCase() === wallet.address!.toLowerCase() ? "the account" : "NOT the account"})`);
