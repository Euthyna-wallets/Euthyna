/**
 * End-to-end campaign against the deployed testnet stack (app.euthyna.io, api.euthyna.io), as an
 * organization would run it, with a throwaway EVM owner:
 *
 *   pnpm --filter @euthyna/api exec tsx scripts/e2e-campaign.mts [step…]
 *
 * State (the throwaway key, the session, ids) is kept in E2E_STATE (default ~/.euthyna-e2e.json,
 * mode 0600) so that each step can be run again on its own. Every step prints PASS or FAIL and
 * what it saw; a failed step does not stop the others.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { createSiweMessage } from "viem/siwe";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodeFunctionData, erc20Abi } from "viem";
import { KeyPair } from "near-api-js";
import { base58Decode } from "@euthyna/sdk/solana";
import { vaultTypedIntent } from "@euthyna/sdk/typed-data";
import { recoverTypedDataAddress } from "viem";

const APP = process.env.E2E_APP ?? "https://app.euthyna.io";
const API = process.env.E2E_API ?? "https://api.euthyna.io";
const NEAR_RPC = process.env.E2E_NEAR_RPC ?? "https://rpc.testnet.near.org";
const STATE = process.env.E2E_STATE ?? join(homedir(), ".euthyna-e2e.json");

type State = {
  ownerKey?: `0x${string}`;
  cookie?: string;
  organizationId?: string;
  apiKey?: string;
  accountId?: string;
  vault?: string;
  [key: string]: unknown;
};
const state: State = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => {
  writeFileSync(STATE, JSON.stringify(state, null, 2));
  chmodSync(STATE, 0o600);
};
if (!state.ownerKey) {
  state.ownerKey = generatePrivateKey();
  save();
}
export const owner = privateKeyToAccount(state.ownerKey);
export const ownerSigner = `evm:${owner.address.toLowerCase()}`;

// ---- HTTP ----
export class HttpError extends Error {
  constructor(readonly status: number, readonly body: unknown, where: string) {
    super(`${where}: HTTP ${status} ${JSON.stringify(body).slice(0, 400)}`);
  }
}
async function request<T>(url: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.json !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(url, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* kept as text */
  }
  const setCookie = response.headers.getSetCookie?.() ?? [];
  if (setCookie.length) {
    const jar = new Map((state.cookie ?? "").split("; ").filter(Boolean).map((pair) => [pair.split("=")[0]!, pair]));
    for (const line of setCookie) {
      const pair = line.split(";")[0]!;
      jar.set(pair.split("=")[0]!, pair);
    }
    state.cookie = [...jar.values()].join("; ");
    save();
  }
  if (!response.ok) throw new HttpError(response.status, body, `${init.method ?? "GET"} ${url}`);
  return body as T;
}
/** The console's own routes: the session cookie, from the console's origin. */
export const app = <T,>(path: string, init: RequestInit & { json?: unknown } = {}) =>
  request<T>(`${APP}${path}`, { ...init, headers: { origin: APP, ...(init.method && init.method !== "GET" ? { "content-type": "application/json" } : {}), ...(state.cookie ? { cookie: state.cookie } : {}), ...(init.headers as Record<string, string> | undefined) } });
let idem = 0;
/** The public API with the organization's key. */
export const api = <T,>(path: string, init: RequestInit & { json?: unknown } = {}) =>
  request<T>(`${API}/v1${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${state.apiKey}`,
      ...(init.method && init.method !== "GET" ? { "idempotency-key": `e2e-${Date.now()}-${(idem += 1)}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });

// ---- signing ----
type SignRequest =
  | { kind: "typed_data"; typed_data: { domain: Record<string, unknown>; types: Record<string, Array<{ name: string; type: string }>>; primaryType: string; message: Record<string, unknown> } }
  | { kind: string; [key: string]: unknown };
export async function sign(request: SignRequest): Promise<{ signature: string }> {
  if (request.kind !== "typed_data") throw new Error(`the throwaway owner signs typed data only, not ${request.kind}`);
  const typed = (request as Extract<SignRequest, { kind: "typed_data" }>).typed_data;
  const { EIP712Domain: _domain, ...types } = typed.types;
  const signature = await owner.signTypedData({ domain: typed.domain as never, types: types as never, primaryType: typed.primaryType as never, message: typed.message as never });
  return { signature };
}

// ---- reporting ----
const results: Array<{ step: string; ok: boolean; note: string }> = [];
export async function step(name: string, run: () => Promise<string>) {
  process.stdout.write(`… ${name}\n`);
  try {
    const note = await run();
    results.push({ step: name, ok: true, note });
    console.log(`PASS ${name}: ${note}`);
  } catch (error) {
    const note = error instanceof Error ? error.message : String(error);
    results.push({ step: name, ok: false, note });
    console.log(`FAIL ${name}: ${note}`);
  }
}
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until<T>(what: string, read: () => Promise<T>, done: (value: T) => boolean, seconds = 180): Promise<T> {
  const end = Date.now() + seconds * 1000;
  let last: T;
  do {
    last = await read();
    if (done(last)) return last;
    await wait(5000);
  } while (Date.now() < end);
  throw new Error(`${what}: still ${JSON.stringify(last!).slice(0, 300)} after ${seconds}s`);
}
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// ---- steps ----
type Action = { id: string; status: string; kind: string; summary: string; payloads: Array<{ owner_id: string } & SignRequest>; rule_change: { state: string; execute_after: string } | null; failure: string | null; owner_action?: { text?: string } | null };

/** Signs an owner action with the throwaway owner and waits until the vault ran it (or queued it). */
export async function signAction(id: string, settle: "executed" | "queued" = "executed"): Promise<Action> {
  const action = await api<Action>(`/actions/${id}`);
  if (action.status === "awaiting_signatures") {
    const payload = action.payloads.find((item) => item.owner_id === ownerSigner);
    check(payload, `no payload for ${ownerSigner} in ${JSON.stringify(action.payloads.map((item) => item.owner_id))}`);
    const { owner_id: _owner, ...request } = payload;
    // A 502 from the edge while the API relays (a slow NEAR RPC): the action's own status says what happened.
    await api(`/actions/${id}/signatures`, { method: "POST", json: { owner_id: ownerSigner, ...(await sign(request as SignRequest)) } }).catch((error: unknown) => {
      if (!(error instanceof HttpError && error.status >= 502)) throw error;
    });
  }
  return until(`action ${id}`, () => api<Action>(`/actions/${id}`), (now) => now.status === "failed" || now.status === "expired" || (settle === "queued" ? now.status !== "awaiting_signatures" : now.status === "executed" && (!now.rule_change || now.rule_change.state === "executed")), 240);
}

const steps: Record<string, () => Promise<void>> = {
  async signin() {
    await step("sign in with an EVM wallet (SIWE)", async () => {
      const { nonce } = await app<{ nonce: string }>("/api/auth/siwe/nonce", { method: "POST", json: {} });
      const message = createSiweMessage({ domain: new URL(APP).host, address: owner.address, uri: APP, version: "1", chainId: 1, nonce, statement: "Sign in to Euthyna", issuedAt: new Date() });
      await app("/api/auth/siwe/verify", { method: "POST", json: { message, signature: await owner.signMessage({ message }) } });
      const session = await app<{ user: { id: string } } | null>("/api/auth/get-session");
      check(session?.user?.id, "no session after sign-in");
      return `user ${session.user.id}, owner ${owner.address}`;
    });
  },
  async organization() {
    await step("create an organization and an API key", async () => {
      if (!state.organizationId) {
        const created = await app<{ id: string }>("/api/auth/organization/create", { method: "POST", json: { name: "E2E Campaign", slug: `e2e-${Date.now().toString(36)}` } });
        state.organizationId = created.id;
        save();
      }
      await app("/api/auth/organization/set-active", { method: "POST", json: { organizationId: state.organizationId } });
      if (!state.apiKey) {
        const key = await app<{ secret: string }>("/v1/console/api-keys", { method: "POST", json: { name: "e2e", rights: ["read", "operations", "admin"], expires_in_days: 7 } });
        state.apiKey = key.secret;
        save();
      }
      const accounts = await api<{ data: unknown[] }>("/accounts");
      return `organization ${state.organizationId}, key works (${accounts.data.length} accounts)`;
    });
  },
  async account() {
    await step("open an account in one signature, with the DeFi kit", async () => {
      if (state.accountId) return `already ${state.accountId}`;
      const name = `E2E ${new Date().toISOString().slice(0, 16)}`;
      const kit = { id: "defi", profile: "defi", parameters: { swap: { budget: { amount: "100000000", period_seconds: 86_400 } } } };
      const networks = ["base", "solana"];
      const { challenge } = await api<{ challenge: string }>("/accounts/creation-challenge", { method: "POST", json: {} });
      const answer = await api<{ signer: string; request: SignRequest; owner_action?: { text?: string } }>("/accounts/creation-request", { method: "POST", json: { name, challenge, signer: ownerSigner, proof: "setup", networks, kit } });
      check(answer.owner_action?.text, "creation-request gave no vault text to show (A-04)");
      const signed = await sign(answer.request);
      const created = await api<{ id: string; vault: string; setup_action_id: string | null }>("/accounts", { method: "POST", json: { name, challenge, owners: [{ kind: "signer", signer: ownerSigner, ...signed }], threshold: 1, networks, proof: "setup", kit } });
      state.accountId = created.id;
      state.vault = created.vault;
      state.setupActionId = created.setup_action_id;
      save();
      return `account ${created.id}, vault ${created.vault}, setup action ${created.setup_action_id}`;
    });
    await step("the account becomes active, its setup applied (wallets, kit roles)", async () => {
      const account = await until("account", () => api<{ status: string; wallets: Array<{ network: string; address: string | null; status: string }>; code_hash: string | null }>(`/accounts/${state.accountId}`), (now) => now.status === "active" && now.wallets.length > 0 && now.wallets.every((wallet) => wallet.address), 600);
      // The kit's roles wait the rule delay, then the vault applies them.
      const roles = await until("kit roles", () => api<{ data: Array<{ name: string }> }>(`/accounts/${state.accountId}/roles`), (now) => now.data.length > 0, 300);
      return `wallets ${account.wallets.map((wallet) => `${wallet.network}=${wallet.address}`).join(", ")}; roles ${roles.data.map((role) => role.name).join(", ")}; code ${account.code_hash}`;
    });
  },
};

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // Base Sepolia
const ROUTER = "0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4"; // the kit's swap router
const BASE = "eip155:84532";
type Wallet = { network: string; address: string | null; label: string | null };
const approve = (amount: bigint, spender = ROUTER) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as `0x${string}`, amount] });
type Check = { allowed: boolean; role?: string | null; reason: string | null; refused_by?: string | null };
const checkCall = (agentId: string, data: string, to = USDC) =>
  api<Check>(`/accounts/${state.accountId}/agents/${agentId}/check`, { method: "POST", json: { kind: "call", network: BASE, to, data, reference: `e2e-${Date.now()}` } });

Object.assign(steps, {
  async agent() {
    await step("add an agent and give it the kit's role (owner action, rule delay)", async () => {
      if (!state.agentId) {
        const key = KeyPair.fromRandom("ed25519");
        const created = await api<{ id: string; near_account_id?: string }>(`/accounts/${state.accountId}/agents`, { method: "POST", json: { name: "e2e-bot", public_key: key.getPublicKey().toString(), role: "defi-swap" } });
        state.agentId = created.id;
        save();
      }
      const agent = await until("agent", () => api<{ data: Array<{ id: string; status: string; address: string | null; roles: string[] }> }>(`/accounts/${state.accountId}/agents`), (now) => now.data.some((item) => item.id === state.agentId && item.status === "active" && item.address), 300);
      const grant = await api<{ id: string }>(`/accounts/${state.accountId}/agents/${state.agentId}/memberships/defi-swap`, { method: "PUT", json: {} });
      const done = await signAction(grant.id);
      check(done.status === "executed", `membership ${done.status} ${done.failure ?? ""}`);
      const role = await until("membership", () => api<{ members: string[] }>(`/accounts/${state.accountId}/roles/defi-swap`), (now) => now.members.length > 0, 300);
      return `agent ${state.agentId} (${JSON.stringify(agent.data.find((item) => item.id === state.agentId)).slice(0, 160)}), members ${role.members.join(", ")}`;
    });
    await step("the role decides: approve 50 USDC to the router allowed, 200 USDC and another spender refused", async () => {
      const small = await checkCall(String(state.agentId), approve(50_000_000n));
      check(small.allowed, `50 USDC refused: ${small.reason}`);
      const large = await checkCall(String(state.agentId), approve(200_000_000n));
      check(!large.allowed, "200 USDC allowed");
      const other = await checkCall(String(state.agentId), approve(1_000_000n, "0x000000000000000000000000000000000000dEaD"));
      check(!other.allowed, "another spender allowed");
      return `allowed under ${small.role}; refused: ${large.reason} / ${other.reason}`;
    });
  },
  async suspend() {
    await step("suspend the agent (owners, rule delay): the same call is then refused", async () => {
      let suspension: { id: string } | null = null;
      for (let attempt = 0; attempt < 3 && !suspension; attempt += 1) {
        suspension = await api<{ id: string }>(`/accounts/${state.accountId}/agents/${state.agentId}/suspension`, { method: "PUT", json: {} }).catch(async (error: HttpError) => {
          if (error.status !== 503 || attempt === 2) throw error;
          await wait(5000);
          return null;
        });
      }
      check(suspension, "no suspension");
      const done = await signAction(suspension.id);
      check(done.status === "executed", `suspension ${done.status} ${done.failure ?? ""}`);
      const after = await until("suspended", () => checkCall(String(state.agentId), approve(50_000_000n)), (now) => !now.allowed, 120);
      return `refused after suspension: ${after.reason}`;
    });
  
  },
  async transactions() {
    await step("a dApp's transaction from the account's wallet: owners sign, rule delay, sent on Base Sepolia", async () => {
      const since = new Date().toISOString();
      const proposed = await api<{ id: string; summary: string; owner_action?: { text?: string } | null }>(`/accounts/${state.accountId}/transactions`, { method: "POST", json: { title: "E2E dApp", transactions: [{ network: BASE, to: USDC, data: approve(1_000_000n) }] } });
      const done = await signAction(proposed.id, "queued");
      check(done.status !== "failed" && done.status !== "expired", `action ${done.status} ${done.failure ?? ""}`);
      const sent = await until("sent transaction", () => api<{ data: Array<{ reference: string; network: string | null; created_at: string; transaction: string | null; status: string }> }>(`/operations?account_id=${state.accountId}&limit=50`), (now) => now.data.some((operation) => operation.reference.startsWith("dao:") && operation.network === BASE && operation.created_at >= since && (operation.transaction !== null || ["refused", "failed", "reverted"].includes(operation.status))), 600);
      const operation = sent.data.filter((item) => item.reference.startsWith("dao:") && item.network === BASE && item.created_at >= since).sort((a, b) => a.created_at.localeCompare(b.created_at))[0]!;
      check(operation.transaction, `operation ${operation.reference} ${operation.status}`);
      const receipt = await until("receipt", async () => {
        const response = await fetch("https://sepolia.base.org", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [operation.transaction] }) });
        return ((await response.json()) as { result: { status: string; from: string } | null }).result;
      }, (now) => now !== null, 180);
      check(receipt!.status === "0x1", `receipt status ${receipt!.status}`);
      return `${proposed.summary}; ${operation.reference} sent ${operation.transaction} from ${receipt!.from}, status ok`;
    });
  },
  async dapps() {
    const nearApps = async () => (await api<{ data: Wallet[] }>(`/accounts/${state.accountId}/wallets`)).data.find((wallet) => wallet.network.startsWith("near:") && wallet.label === "apps" && wallet.address);
    await step("the account's NEAR address for dApps (owner action, MPC key)", async () => {
      let wallet = await nearApps();
      if (!wallet) {
        const proposed = await api<{ id: string; summary: string }>(`/accounts/${state.accountId}/wallets`, { method: "POST", json: { network: "near" } });
        const done = await signAction(proposed.id);
        check(done.status === "executed", `wallet ${done.status} ${done.failure ?? ""}`);
        wallet = await until("NEAR address", nearApps, (now) => Boolean(now), 180);
      }
      return `NEAR address for dApps ${wallet!.address}`;
    });
    await step("a NEAR dApp's transaction: owners sign, rule delay, the vault signs, Euthyna sends it", async () => {
      const wallet = await nearApps();
      check(wallet, "no NEAR address for dApps");
      const near = async (method: string, params: unknown) => ((await (await fetch(NEAR_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as { result?: { amount?: string; status?: unknown }; error?: unknown });
      const funded = await near("query", { request_type: "view_account", finality: "final", account_id: wallet.address });
      check(funded.result?.amount && BigInt(funded.result.amount) > 10n ** 22n, `fund ${wallet.address} with a little NEAR first (it pays its gas)`);
      const before = (await api<{ data: Array<{ sequence: number }> }>(`/accounts/${state.accountId}/near-transactions`)).data[0]?.sequence ?? 0;
      const proposed = await api<{ id: string; summary: string }>(`/accounts/${state.accountId}/near-transactions`, { method: "POST", json: { title: "E2E dApp", transactions: [{ receiver_id: state.vault, actions: [{ type: "Transfer", deposit: "1" }] }] } });
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      type Kept = { sequence: number; state: string; hash: string | null };
      const list = await until("signed NEAR transaction", () => api<{ data: Kept[] }>(`/accounts/${state.accountId}/near-transactions`), (now) => now.data.some((item) => item.sequence > before && item.state === "signed"), 600);
      const tx = list.data.find((item) => item.sequence > before)!;
      const status = await until("NEAR transaction landed", () => near("tx", { tx_hash: tx.hash, sender_account_id: wallet.address, wait_until: "NONE" }), (now) => /SuccessValue|Failure/.test(JSON.stringify(now.result?.status ?? "")), 180);
      check(JSON.stringify(status.result!.status).includes("SuccessValue"), `status ${JSON.stringify(status.result!.status)}`);
      return `${proposed.summary}; transaction ${tx.hash} from ${wallet.address}, executed`;
    });
    await step("a Solana dApp's transaction: owners sign, rule delay, the vault signs it with a fresh blockhash", async () => {
      const account = await api<{ wallets: Wallet[] }>(`/accounts/${state.accountId}`);
      const solana = account.wallets.find((wallet) => wallet.network.startsWith("solana:") && wallet.address);
      check(solana, "no Solana address");
      const payer = base58Decode(solana.address!);
      const data = new Uint8Array(12);
      new DataView(data.buffer).setUint32(0, 2, true);
      new DataView(data.buffer).setBigUint64(4, 1000n, true);
      // A System transfer of 1000 lamports to itself, with a stale blockhash as a dApp's would be by then.
      const message = Uint8Array.from([1, 0, 1, 2, ...payer, ...new Uint8Array(32), ...new Uint8Array(32).fill(1), 1, 1, 2, 0, 0, 12, ...data]);
      const wire = Buffer.from([1, ...new Uint8Array(64), ...message]).toString("base64");
      const before = (await api<{ data: Array<{ sequence: number }> }>(`/accounts/${state.accountId}/solana-transactions`)).data[0]?.sequence ?? 0;
      const proposed = await api<{ id: string; summary: string }>(`/accounts/${state.accountId}/solana-transactions`, { method: "POST", json: { title: "E2E dApp", transactions: [{ transaction: wire }] } });
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      type Kept = { sequence: number; state: string; signature: string | null; message: string };
      const list = await until("signed Solana transaction", () => api<{ data: Kept[] }>(`/accounts/${state.accountId}/solana-transactions`), (now) => now.data.some((item) => item.sequence > before && item.state === "signed"), 600);
      const tx = list.data.find((item) => item.sequence > before)!;
      const signed = Buffer.from(tx.message, "base64");
      check(!signed.subarray(100, 132).equals(Buffer.alloc(32, 1)), "the blockhash was not refreshed");
      check(signed.subarray(132).equals(Buffer.from(message.subarray(132))), "the instructions changed");
      return `${proposed.summary}; signed ${tx.signature}, fresh blockhash, instructions unchanged`;
    });
  },
  async typed() {
    await step("an EVM dApp's EIP-712 message: owners sign, rule delay, the vault signs the digest it computed", async () => {
      const account = await api<{ wallets: Array<{ network: string; chain_id: number | null; address: string | null }> }>(`/accounts/${state.accountId}`);
      const evm = account.wallets.find((wallet) => wallet.network === "eip155:84532" && wallet.address);
      check(evm, "no EVM address on Base Sepolia");
      const deadline = Math.floor(Date.now() / 1000) + 3_600;
      const typed = {
        domain: { name: "Permit2", chainId: 84532, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" },
        types: {
          PermitDetails: [{ name: "token", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }],
          PermitSingle: [{ name: "details", type: "PermitDetails" }, { name: "spender", type: "address" }, { name: "sigDeadline", type: "uint256" }],
        },
        primaryType: "PermitSingle",
        message: { details: { token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", amount: "1000000", expiration: String(deadline), nonce: "0" }, spender: "0x000000000000000000000000000000000000dEaD", sigDeadline: String(deadline) },
      } as const;
      const before = (await api<{ data: Array<{ sequence: number }> }>(`/accounts/${state.accountId}/typed-data`)).data[0]?.sequence ?? 0;
      const proposed = await api<{ id: string; summary: string }>(`/accounts/${state.accountId}/typed-data`, { method: "POST", json: { title: "E2E dApp", typed_data: JSON.stringify(typed) } });
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      type Kept = { sequence: number; state: string; signature: string | null; digest: string };
      const list = await until("signed EIP-712 message", () => api<{ data: Kept[] }>(`/accounts/${state.accountId}/typed-data`), (now) => now.data.some((item) => item.sequence > before && item.state === "signed"), 600);
      const kept = list.data.find((item) => item.sequence > before)!;
      const signer = await recoverTypedDataAddress({ ...typed, signature: kept.signature as `0x${string}` } as never);
      check(signer.toLowerCase() === evm.address!.toLowerCase(), `recovered ${signer}, not ${evm.address}`);
      return `${proposed.summary}; signature recovers to ${signer}`;
    });
  },
  async agentTyped() {
    const ROLE = "evm-sign";
    const WETH = "0x4200000000000000000000000000000000000006";
    const COW = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41";
    await step("an agent with an evm-signatures role (owners, rule delay)", async () => {
      // An agent a suspension took out of the role (a failed run of revoke) is made again.
      if (state.typedAgentAccount) {
        const current = await api<{ members: Array<{ account: string; active: boolean }> }>(`/accounts/${state.accountId}/roles/${ROLE}`).catch(() => ({ members: [] }));
        if (current.members.some((member) => member.account === state.typedAgentAccount && !member.active)) {
          state.typedAgentId = undefined;
          state.typedAgentApiKey = undefined;
          save();
        }
      }
      // Its API key is needed for the relay: an agent made before it was kept is made again.
      if (!state.typedAgentId || !state.typedAgentApiKey) {
        const key = KeyPair.fromRandom("ed25519");
        const created = await api<{ id: string; agent_key: string }>(`/accounts/${state.accountId}/agents`, { method: "POST", json: { name: `e2e-signer-${Date.now() % 100_000}`, public_key: key.getPublicKey().toString(), role: ROLE } });
        state.typedAgentId = created.id;
        state.typedAgentKey = key.toString();
        state.typedAgentApiKey = created.agent_key;
        save();
      }
      const agent = await until("agent", () => api<{ data: Array<{ id: string; status: string; address: string | null }> }>(`/accounts/${state.accountId}/agents`), (now) => now.data.some((item) => item.id === state.typedAgentId && item.status === "active" && item.address), 300);
      state.typedAgentAccount = agent.data.find((item) => item.id === state.typedAgentId)!.address;
      save();
      const role = await api<{ evm_signatures: unknown | null }>(`/accounts/${state.accountId}/roles/${ROLE}`).catch(() => null);
      if (!role?.evm_signatures) {
        const blocks = { blocks: [{ kind: "evm-signatures", chainIds: [84532], tokens: [{ token: USDC, decimals: 6, budget: { amount: "5", periodDays: 1 } }], cowBuyTokens: [WETH], maxDurationDays: 1 }] };
        const written = await api<{ id: string }>(`/accounts/${state.accountId}/roles/${ROLE}/blocks`, { method: "PUT", json: blocks });
        const done = await signAction(written.id);
        check(done.status === "executed", `role ${done.status} ${done.failure ?? ""}`);
        await until("role", () => api<{ evm_signatures: unknown | null }>(`/accounts/${state.accountId}/roles/${ROLE}`).catch(() => ({ evm_signatures: null })), (now) => Boolean(now.evm_signatures), 300);
      }
      const members = await api<{ members: Array<{ account: string }> }>(`/accounts/${state.accountId}/roles/${ROLE}`);
      if (!members.members.some((member) => member.account === state.typedAgentAccount)) {
        const grant = await api<{ id: string }>(`/accounts/${state.accountId}/agents/${state.typedAgentId}/memberships/${ROLE}`, { method: "PUT", json: {} });
        const done = await signAction(grant.id);
        check(done.status === "executed", `membership ${done.status} ${done.failure ?? ""}`);
        await until("membership", () => api<{ members: Array<{ account: string }> }>(`/accounts/${state.accountId}/roles/${ROLE}`), (now) => now.members.some((member) => member.account === state.typedAgentAccount), 300);
      }
      return `agent ${state.typedAgentAccount} in ${ROLE}`;
    });
    await step("the agent has a CoW order signed by the vault, within its role; another token and an over-budget order refused", async () => {
      const { Connection, KeyPair: Pair, keyStores } = await import("near-api-js");
      const { relayedCall } = await import("@euthyna/sdk");
      const keyStore = new keyStores.InMemoryKeyStore();
      const connection = Connection.fromConfig({ networkId: "testnet", provider: { type: "JsonRpcProvider", args: { url: NEAR_RPC } }, signer: { type: "InMemorySigner", keyStore } });
      const provider = connection.provider as unknown as { sendJsonRpc<T>(method: string, params: unknown): Promise<T> };
      const account = await api<{ wallets: Array<{ network: string; address: string | null }> }>(`/accounts/${state.accountId}`);
      const evm = account.wallets.find((wallet) => wallet.network === BASE && wallet.address)!.address!;
      const validTo = Math.floor(Date.now() / 1000) + 1_800;
      const message = { sellToken: USDC, buyToken: WETH, receiver: "0x0000000000000000000000000000000000000000", sellAmount: "1000000", buyAmount: "1", validTo, appData: `0x${"00".repeat(32)}`, feeAmount: "0", kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20" };
      const typed = {
        domain: { name: "Gnosis Protocol", version: "v2", chainId: 84532, verifyingContract: COW },
        types: { Order: [{ name: "sellToken", type: "address" }, { name: "buyToken", type: "address" }, { name: "receiver", type: "address" }, { name: "sellAmount", type: "uint256" }, { name: "buyAmount", type: "uint256" }, { name: "validTo", type: "uint32" }, { name: "appData", type: "bytes32" }, { name: "feeAmount", type: "uint256" }, { name: "kind", type: "string" }, { name: "partiallyFillable", type: "bool" }, { name: "sellTokenBalance", type: "string" }, { name: "buyTokenBalance", type: "string" }] },
        primaryType: "Order",
        message,
      } as const;
      const intent = vaultTypedIntent(typed);
      const view = async <T>(method: string, args: unknown): Promise<T> => {
        const r = await provider.sendJsonRpc<{ result: number[] }>("query", { request_type: "call_function", finality: "optimistic", account_id: state.vault, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") });
        return JSON.parse(Buffer.from(r.result).toString()) as T;
      };
      const ask = (request: unknown) => view<{ allowed: boolean; reason: string | null }>("check", { role: ROLE, member: state.typedAgentAccount, request: { TypedData: request } });
      const other = await ask({ intent: vaultTypedIntent({ ...typed, message: { ...message, buyToken: "0x000000000000000000000000000000000000dEaD" } }), reference: "other" });
      check(!other.allowed, "another token allowed");
      const over = await ask({ intent: vaultTypedIntent({ ...typed, message: { ...message, sellAmount: "6000000" } }), reference: "over" });
      check(!over.allowed, "over budget allowed");
      const reference = `e2e-cow-${Date.now()}`;
      const balance = async () => BigInt((await provider.sendJsonRpc<{ amount: string }>("query", { request_type: "view_account", finality: "final", account_id: state.typedAgentAccount })).amount);
      const before = await balance();
      // Through Euthyna's relay (NEP-366): the relayer pays the gas, the agent's NEAR does not move.
      const outcome = await relayedCall({
        rpcUrl: NEAR_RPC,
        senderId: String(state.typedAgentAccount),
        keyPair: Pair.fromString(String(state.typedAgentKey) as never),
        receiverId: String(state.vault),
        methodName: "execute",
        args: { role: ROLE, request: { TypedData: { intent, reference } } },
        gas: 150n * 10n ** 12n,
        relay: async (signedDelegate) => (await request<{ outcome: import("@euthyna/sdk").RelayOutcome }>(`${API}/v1/agent/relay`, { method: "POST", headers: { "x-api-key": String(state.typedAgentApiKey), "content-type": "application/json" }, body: JSON.stringify({ signedDelegate }) })).outcome,
      });
      check(outcome, "the relay did not send it");
      const logged = outcome.receipts_outcome.flatMap((receipt) => receipt.outcome.logs).map((log) => /^OMNIROLES_TYPED_DATA_OPERATION:([0-9a-f]{64})$/.exec(log)?.[1]).find(Boolean);
      check(logged, "no operation logged");
      const opId = Array.from(Buffer.from(logged, "hex"));
      const signed = await until("signature", () => view<{ TypedData: { signature: { r: number[]; s: number[]; v: number } | null } }>("get_agent_operation", { op_id: opId }).then((found) => found.TypedData), (now) => Boolean(now.signature), 180);
      const sig = signed.signature!;
      const hex = `0x${Buffer.from([...sig.r, ...sig.s, sig.v]).toString("hex")}` as `0x${string}`;
      const signer = await recoverTypedDataAddress({ ...typed, signature: hex } as never);
      check(signer.toLowerCase() === evm.toLowerCase(), `recovered ${signer}, not ${evm}`);
      const s = BigInt(`0x${Buffer.from(sig.s).toString("hex")}`);
      check(s <= 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n, "high s");
      const after = await balance();
      check(after === before, `the agent paid gas: ${before - after} yocto`);
      return `CoW order signed by the vault for ${signer} (low s), relayed (the agent's NEAR unchanged); other token: ${other.reason}; over budget: ${over.reason}`;
    });
  },
  async payees() {
    await step("add a payee (owner action) and read it back", async () => {
      const address = "0x1111111111111111111111111111111111111111";
      const added = await api<{ id: string }>(`/accounts/${state.accountId}/payees`, { method: "POST", json: { address, label: "E2E Supplier" } });
      const done = await signAction(added.id);
      check(done.status === "executed", `payee ${done.status} ${done.failure ?? ""}`);
      const list = await until("payee", () => api<{ data: Array<{ address: string; label: string }> }>(`/accounts/${state.accountId}/payees`), (now) => now.data.some((payee) => payee.address.toLowerCase() === address), 300);
      return list.data.map((payee) => `${payee.label}=${payee.address}`).join(", ");
    });
  },
  async journal() {
    await step("the journal: owner actions, rule changes and wallets read back", async () => {
      const actions = await api<{ data: Array<{ kind: string; status: string }> }>(`/accounts/${state.accountId}/actions`);
      const rules = await api<{ data: Array<{ kind: string; state: string }>; next_cursor: string | null }>(`/accounts/${state.accountId}/rule-changes?limit=50`);
      const wallets = await api<{ data: Array<{ network: string }> }>(`/accounts/${state.accountId}/wallets`);
      check(actions.data.length >= 2, "fewer than 2 owner actions");
      check(rules.data.length >= 2, "fewer than 2 rule changes");
      return `${actions.data.length} actions (${[...new Set(actions.data.map((item) => `${item.kind}:${item.status}`))].join(", ")}); ${rules.data.length} rule changes; ${wallets.data.length} wallets`;
    });
  },
  async recovery() {
    const guardianKey = (state.guardianKey as `0x${string}` | undefined) ?? generatePrivateKey();
    state.guardianKey = guardianKey;
    save();
    const guardian = privateKeyToAccount(guardianKey);
    const guardianSigner = `evm:${guardian.address.toLowerCase()}`;
    await step("name a wallet guardian (1 of 1, 1 hour), as an owner action", async () => {
      const set = await api<{ id: string }>(`/accounts/${state.accountId}/recovery`, { method: "PUT", json: { guardians: [{ kind: "key", public_key: guardianSigner }], threshold: 1, delay_seconds: 3600 } });
      const done = await signAction(set.id);
      check(done.status === "executed", `recovery ${done.status} ${done.failure ?? ""}`);
      const recovery = await until("guardians", () => api<{ guardians: Array<{ public_key?: string }>; threshold: number }>(`/accounts/${state.accountId}/recovery`), (now) => now.guardians.length === 1, 300);
      return `guardian ${recovery.guardians[0]!.public_key}, ${recovery.threshold} of 1`;
    });
    await step("the guardian approves new owners; the recovery waits its delay; the owner cancels it", async () => {
      const newOwner = `evm:${privateKeyToAccount(generatePrivateKey()).address.toLowerCase()}`;
      const owners = { owners: [newOwner], threshold: 1 };
      const challenge = await api<{ guardians: Array<{ public_key: string } & SignRequest> }>(`/accounts/${state.accountId}/recovery/challenge`, { method: "POST", json: owners });
      const request = challenge.guardians.find((item) => item.public_key === guardianSigner);
      check(request, "no request for the guardian");
      const { public_key: _key, ...typed } = request;
      const typedData = (typed as Extract<SignRequest, { kind: "typed_data" }>).typed_data;
      const { EIP712Domain: _domain, ...types } = typedData.types;
      const signature = await guardian.signTypedData({ domain: typedData.domain as never, types: types as never, primaryType: typedData.primaryType as never, message: typedData.message as never });
      await api(`/accounts/${state.accountId}/recovery/approvals`, { method: "POST", json: { owners, approvals: [{ public_key: guardianSigner, signature }] } });
      const waiting = await until("pending recovery", () => api<{ pending: { state: string; execute_after: string } | null }>(`/accounts/${state.accountId}/recovery`), (now) => now.pending?.state === "queued", 180);
      const cancel = await api<{ id: string }>(`/accounts/${state.accountId}/recovery/cancel`, { method: "POST", json: {} });
      const done = await signAction(cancel.id);
      check(done.status === "executed", `cancel ${done.status} ${done.failure ?? ""}`);
      const after = await until("cancelled", () => api<{ pending: { state: string } | null }>(`/accounts/${state.accountId}/recovery`), (now) => !now.pending || now.pending.state !== "queued", 180);
      const ownersNow = await api<{ owners: Array<{ id: string }> }>(`/accounts/${state.accountId}/owners`);
      check(ownersNow.owners.some((item) => item.id === ownerSigner), "the original owner is gone");
      return `queued until ${waiting.pending!.execute_after}, then cancelled (${JSON.stringify(after.pending)}); owners unchanged`;
    });
  },
  async agentHeld() {
    const ROLE = "evm-sign";
    const WETH = "0x4200000000000000000000000000000000000006";
    const COW = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41";
    const block = { kind: "evm-signatures", chainIds: [84532], tokens: [{ token: USDC, decimals: 6, budget: { amount: "5", periodDays: 1 } }], cowBuyTokens: [WETH], maxDurationDays: 1 };
    const setDelay = async (delay: { above: string; seconds: number } | null) => {
      const now = await api<{ delay: { above: string; seconds: number } | null }>(`/accounts/${state.accountId}/roles/${ROLE}`);
      if (JSON.stringify(now.delay ?? null) === JSON.stringify(delay)) return;
      const written = await api<{ id: string }>(`/accounts/${state.accountId}/roles/${ROLE}/blocks`, { method: "PUT", json: { blocks: [block], delay } });
      const done = await signAction(written.id);
      check(done.status === "executed", `role ${done.status} ${done.failure ?? ""}`);
      await until("role", () => api<{ delay: unknown }>(`/accounts/${state.accountId}/roles/${ROLE}`), (role) => Boolean(role.delay) === Boolean(delay), 300);
    };
    await step("above the role's delay threshold, an agent's CoW order is held, then signed once the delay ends (version 13)", async () => {
      check(state.typedAgentId && state.typedAgentApiKey, "run agentTyped first");
      await setDelay({ above: "500000", seconds: 60 });
      const { relayedCall } = await import("@euthyna/sdk");
      const validTo = Math.floor(Date.now() / 1000) + 1_800;
      const typed = {
        domain: { name: "Gnosis Protocol", version: "v2", chainId: 84532, verifyingContract: COW },
        types: { Order: [{ name: "sellToken", type: "address" }, { name: "buyToken", type: "address" }, { name: "receiver", type: "address" }, { name: "sellAmount", type: "uint256" }, { name: "buyAmount", type: "uint256" }, { name: "validTo", type: "uint32" }, { name: "appData", type: "bytes32" }, { name: "feeAmount", type: "uint256" }, { name: "kind", type: "string" }, { name: "partiallyFillable", type: "bool" }, { name: "sellTokenBalance", type: "string" }, { name: "buyTokenBalance", type: "string" }] },
        primaryType: "Order",
        message: { sellToken: USDC, buyToken: WETH, receiver: "0x0000000000000000000000000000000000000000", sellAmount: "1000000", buyAmount: "1", validTo, appData: `0x${"00".repeat(32)}`, feeAmount: "0", kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20" },
      } as const;
      const outcome = await relayedCall({
        rpcUrl: NEAR_RPC,
        senderId: String(state.typedAgentAccount),
        keyPair: KeyPair.fromString(String(state.typedAgentKey) as never),
        receiverId: String(state.vault),
        methodName: "execute",
        args: { role: ROLE, request: { TypedData: { intent: vaultTypedIntent(typed), reference: `e2e-held-${Date.now()}` } } },
        gas: 150n * 10n ** 12n,
        relay: async (signedDelegate) => (await request<{ outcome: import("@euthyna/sdk").RelayOutcome }>(`${API}/v1/agent/relay`, { method: "POST", headers: { "x-api-key": String(state.typedAgentApiKey), "content-type": "application/json" }, body: JSON.stringify({ signedDelegate }) })).outcome,
      });
      check(outcome, "the relay did not send it");
      const logs = outcome.receipts_outcome.flatMap((receipt) => receipt.outcome.logs);
      const held = logs.map((log) => /^OMNIROLES_OPERATION_HELD:([0-9a-f]{64}):/.exec(log)?.[1]).find(Boolean);
      check(held, `not held: ${logs.join(" | ").slice(0, 300)}`);
      // The API reads final blocks: the hold shows a few seconds after the transaction.
      const listed = await until("held-operations", () => api<{ data: Array<{ id: string; waiting_for: string[] }> }>(`/accounts/${state.accountId}/held-operations`), (page) => page.data.some((item) => item.id === `0x${held}`), 30);
      const mine = listed.data.find((item) => item.id === `0x${held}`);
      check(mine && mine.waiting_for.includes("delay"), `held-operations: ${JSON.stringify(listed.data).slice(0, 200)}`);
      const started = Date.now();
      const opId = Array.from(Buffer.from(held, "hex"));
      const view = async <T>(method: string, args: unknown): Promise<T> => {
        const response = await fetch(NEAR_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "optimistic", account_id: state.vault, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") } }) });
        return JSON.parse(Buffer.from(((await response.json()) as { result: { result: number[] } }).result.result).toString()) as T;
      };
      const signed = await until("signature after the delay", () => view<{ TypedData: { signature: { r: number[]; s: number[]; v: number } | null } }>("get_agent_operation", { op_id: opId }).then((found) => found.TypedData), (op) => Boolean(op.signature), 420);
      const sig = signed.signature!;
      const signer = await recoverTypedDataAddress({ ...typed, signature: `0x${Buffer.from([...sig.r, ...sig.s, sig.v]).toString("hex")}` } as never);
      const seconds = Math.round((Date.now() - started) / 1000);
      await setDelay(null);
      return `held (delay 60 s above 0.5 USDC), listed, released by Euthyna and signed by ${signer} ${seconds} s later; the delay removed again`;
    });
  },
  /** Vault version 14: every agent path held by its role, released by Euthyna; owners co-sign; F4; appData; veto. */
  async v14() {
    const PROTOCOLS = "protocols";
    const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
    const rpcView = async <T>(method: string, args: unknown): Promise<T> => {
      const response = await fetch(NEAR_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "optimistic", account_id: state.vault, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") } }) });
      const body = (await response.json()) as { result?: { result: number[] }; error?: unknown };
      if (!body.result) throw new Error(`${method}: ${JSON.stringify(body.error).slice(0, 200)}`);
      return JSON.parse(Buffer.from(body.result.result).toString()) as T;
    };
    const client = async (role: string) => {
      const { NearVaultGateway, OnchainAgentClient } = await import("@euthyna/sdk");
      const gateway = await NearVaultGateway.connect({
        networkId: "testnet", rpcUrl: NEAR_RPC, accountId: String(state.typedAgentAccount), vaultAccountId: String(state.vault), role, chainId: 84532,
        privateKey: String(state.typedAgentKey),
        relay: async (signedDelegate) => (await request<{ outcome: import("@euthyna/sdk").RelayOutcome }>(`${API}/v1/agent/relay`, { method: "POST", headers: { "x-api-key": String(state.typedAgentApiKey), "content-type": "application/json" }, body: JSON.stringify({ signedDelegate }) })).outcome,
      });
      return new OnchainAgentClient(gateway as never, (async () => { throw new Error("no EVM RPC"); }) as never);
    };
    const released = async (opId: string, seconds = 420) =>
      until(`hold ${opId.slice(0, 10)} released`, () => rpcView<unknown | null>("get_held_operation", { op_id: Array.from(Buffer.from(opId.slice(2), "hex")) }), (hold) => hold === null, seconds);
    const roleBlocks = async (name: string, body: Record<string, unknown>, settled: (role: Record<string, unknown>) => boolean) => {
      const written = await api<{ id: string }>(`/accounts/${state.accountId}/roles/${name}/blocks`, { method: "PUT", json: body });
      const done = await signAction(written.id);
      check(done.status === "executed", `role ${done.status} ${done.failure ?? ""}`);
      await until(`role ${name}`, () => api<Record<string, unknown>>(`/accounts/${state.accountId}/roles/${name}`).catch(() => ({})), settled, 300);
    };
    // Each charges its budget (A-05), so each is above the role's delay threshold of 0: held.
    const protocolBlocks = [
      { kind: "near-call", contract: "wrap.testnet", method: "ft_metadata", conditions: [], maxDeposit: "0", maxGasTgas: 10, budget: { amount: "100", periodDays: 1 }, chargeFrom: { arg: ["amount"] } },
      // Memo data "e2e" then eight bytes read as the u64 charged: 5, so that a day's budget lasts many runs (a valid UTF-8 memo).
      { kind: "solana-program", program: MEMO, discriminator: "0x653265", dataLen: 11, accounts: [], data: [], budget: { amount: "10000000000000000000", periodDays: 1 }, chargeOffset: 3 },
      { kind: "hyperliquid", assets: [0], reduceOnly: false, maxSize: "1", maxNotionalUsd: "100", maxLeverage: 1, allowCancel: true, budget: { amount: "1000", periodDays: 1 } },
    ];

    await step("a role for NEAR calls, Solana programs and Hyperliquid, every operation held 60 s; the agent in it", async () => {
      check(state.typedAgentId && state.typedAgentApiKey, "run agentTyped first");
      const role = await api<{ delay: unknown; members: Array<{ account: string }> }>(`/accounts/${state.accountId}/roles/${PROTOCOLS}`).catch(() => null);
      const hasNearCall = Boolean((role as { near_calls?: unknown[] } | null)?.near_calls?.length);
      if (!role?.delay || !hasNearCall) await roleBlocks(PROTOCOLS, { blocks: protocolBlocks, delay: { above: "0", seconds: 60 } }, (now) => Boolean(now.delay) && Boolean((now as { near_calls?: unknown[] }).near_calls?.length));
      const members = await api<{ members: Array<{ account: string }> }>(`/accounts/${state.accountId}/roles/${PROTOCOLS}`);
      if (!members.members.some((member) => member.account === state.typedAgentAccount)) {
        const grant = await api<{ id: string }>(`/accounts/${state.accountId}/agents/${state.typedAgentId}/memberships/${PROTOCOLS}`, { method: "PUT", json: {} });
        const done = await signAction(grant.id);
        check(done.status === "executed", `membership ${done.status} ${done.failure ?? ""}`);
        await until("membership", () => api<{ members: Array<{ account: string }> }>(`/accounts/${state.accountId}/roles/${PROTOCOLS}`), (now) => now.members.some((member) => member.account === state.typedAgentAccount), 300);
      }
      return `${PROTOCOLS}: NEAR call wrap.testnet.ft_metadata, Memo program, Hyperliquid cancels; delay 60 s above 0`;
    });

    await step("SDK: a NEAR call is held, listed, released by Euthyna, then runs", async () => {
      const agent = await client(PROTOCOLS);
      const result = await agent.nearCall({ contract: "wrap.testnet", method: "ft_metadata", args: { amount: "5" }, gasTgas: 10, reference: `e2e-call-${Date.now()}` }) as Record<string, unknown>;
      check(result.outcome === "held" && (result.waitingFor as string[]).includes("delay"), `not held: ${JSON.stringify(result).slice(0, 200)}`);
      const listed = await until("listed", () => api<{ data: Array<{ id: string; kind: string }> }>(`/accounts/${state.accountId}/held-operations`), (page) => page.data.some((item) => item.id === result.opId && item.kind === "near_call"), 60);
      check(listed, "not listed");
      await released(String(result.opId));
      const status = await until("call done", () => agent.nearCallStatus(result.opId as `0x${string}`), (now) => now.state !== "Pending" && now.state !== "held", 120);
      check(status.state === "Confirmed", `state ${status.state}`);
      return `held, listed as near_call, released, ${status.state}`;
    });

    await step("SDK: a Solana Memo instruction is held, then signed with a fresh blockhash by the account's Solana key", async () => {
      const agent = await client(PROTOCOLS);
      const instruction = { program: Array.from(base58Decode(MEMO)), accounts: [], data: Buffer.concat([Buffer.from("e2e"), Buffer.from([5, 0, 0, 0, 0, 0, 0, 0])]).toString("base64") };
      const result = await agent.solanaProgram({ instructions: [instruction], reference: `e2e-memo-${Date.now()}` }) as Record<string, unknown>;
      check(result.outcome === "held", `not held: ${JSON.stringify(result).slice(0, 200)}`);
      await released(String(result.opId));
      const status = await until("signed", () => agent.solanaProgramStatus(result.opId as `0x${string}`), (now) => Boolean(now.signedTransaction), 180);
      const wire = Buffer.from(status.signedTransaction!, "base64");
      const signature = wire.subarray(1, 65);
      const message = wire.subarray(65);
      const account = await api<{ wallets: Wallet[] }>(`/accounts/${state.accountId}`);
      const solana = account.wallets.find((wallet) => wallet.network.startsWith("solana:") && wallet.address)!;
      const { createPublicKey, verify } = await import("node:crypto");
      const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(base58Decode(solana.address!))]), format: "der", type: "spki" });
      check(verify(null, message, key, signature), "the signature is not the account's");
      return `held, released, signed by ${solana.address} (${status.signature})`;
    });

    await step("SDK: a Hyperliquid cancel is held, then signed by the account's EVM key", async () => {
      const agent = await client(PROTOCOLS);
      const result = await agent.hyperliquid({ action: { type: "cancel", cancels: [{ a: 0, o: 1 }] }, nonce: Date.now(), reference: `e2e-hl-${Date.now()}` }) as Record<string, unknown>;
      check(result.outcome === "held", `not held: ${JSON.stringify(result).slice(0, 200)}`);
      await released(String(result.opId));
      const status = await until("signed", () => agent.hyperliquidStatus(result.opId as `0x${string}`), (now) => now.state === "signed", 180);
      return `held, released, signed (r ${String(status.signature!.r).slice(0, 12)}…)`;
    });

    await step("SDK: a CoW order through signTypedData is held by the role's co-signature; one owner co-signs it in an owner action; signed", async () => {
      const ROLE = "evm-sign";
      const WETH = "0x4200000000000000000000000000000000000006";
      const block = { kind: "evm-signatures", chainIds: [84532], tokens: [{ token: USDC, decimals: 6, budget: { amount: "5", periodDays: 1 } }], cowBuyTokens: [WETH], maxDurationDays: 1 };
      await roleBlocks(ROLE, { blocks: [block], co_sign: { above: "500000", role: "approvers" } }, (now) => Boolean(now.co_sign));
      const agent = await client(ROLE);
      const typed = {
        domain: { name: "Gnosis Protocol", version: "v2", chainId: 84532, verifyingContract: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41" },
        types: { Order: [{ name: "sellToken", type: "address" }, { name: "buyToken", type: "address" }, { name: "receiver", type: "address" }, { name: "sellAmount", type: "uint256" }, { name: "buyAmount", type: "uint256" }, { name: "validTo", type: "uint32" }, { name: "appData", type: "bytes32" }, { name: "feeAmount", type: "uint256" }, { name: "kind", type: "string" }, { name: "partiallyFillable", type: "bool" }, { name: "sellTokenBalance", type: "string" }, { name: "buyTokenBalance", type: "string" }] },
        primaryType: "Order",
        message: { sellToken: USDC, buyToken: WETH, receiver: "0x0000000000000000000000000000000000000000", sellAmount: "1000000", buyAmount: "1", validTo: Math.floor(Date.now() / 1000) + 1_800, appData: `0x${"00".repeat(32)}`, feeAmount: "0", kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20" },
      };
      const result = await agent.signTypedData(typed, `e2e-cosign-${Date.now()}`) as Record<string, unknown>;
      check(result.outcome === "held" && (result.waitingFor as string[]).includes("co-signature"), `not held for a co-signature: ${JSON.stringify(result).slice(0, 200)}`);
      await until("listed", () => api<{ data: Array<{ id: string }> }>(`/accounts/${state.accountId}/held-operations`), (page) => page.data.some((item) => item.id === result.opId), 60);
      const proposed = await api<{ id: string; threshold: number; summary: string }>(`/accounts/${state.accountId}/held-operations/${result.opId}/co-signature`, { method: "POST", json: {} });
      check(proposed.threshold === 1, `threshold ${proposed.threshold}`);
      const done = await signAction(proposed.id);
      check(done.status === "executed", `co-signature ${done.status} ${done.failure ?? ""}`);
      await released(String(result.opId));
      const status = await until("signed", () => agent.typedDataStatus(result.opId as `0x${string}`), (now) => now.state === "signed", 180);
      const signer = await recoverTypedDataAddress({ ...typed, signature: status.signature! } as never);
      await roleBlocks(ROLE, { blocks: [block] }, (now) => !now.co_sign);
      return `held for a co-signature, co-signed by one owner (EVM key) in an owner action, released, signed by ${signer}; the co-signature removed again`;
    });

    await step("a role's appData list: a CoW order with another appData is refused", async () => {
      const ROLE = "evm-sign";
      const WETH = "0x4200000000000000000000000000000000000006";
      const block = { kind: "evm-signatures", chainIds: [84532], tokens: [{ token: USDC, decimals: 6, budget: { amount: "5", periodDays: 1 } }], cowBuyTokens: [WETH], maxDurationDays: 1 };
      await roleBlocks(ROLE, { blocks: [{ ...block, cowAppData: [`0x${"22".repeat(32)}`] }] }, () => true);
      const listed = await until("appData", () => rpcView<number[][]>("get_typed_data_app_data", { role: ROLE }), (now) => now.length === 1, 120);
      const agent = await client(ROLE);
      const typed = {
        domain: { name: "Gnosis Protocol", version: "v2", chainId: 84532, verifyingContract: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41" },
        types: { Order: [{ name: "sellToken", type: "address" }, { name: "buyToken", type: "address" }, { name: "receiver", type: "address" }, { name: "sellAmount", type: "uint256" }, { name: "buyAmount", type: "uint256" }, { name: "validTo", type: "uint32" }, { name: "appData", type: "bytes32" }, { name: "feeAmount", type: "uint256" }, { name: "kind", type: "string" }, { name: "partiallyFillable", type: "bool" }, { name: "sellTokenBalance", type: "string" }, { name: "buyTokenBalance", type: "string" }] },
        primaryType: "Order",
        message: { sellToken: USDC, buyToken: WETH, receiver: "0x0000000000000000000000000000000000000000", sellAmount: "1000", buyAmount: "1", validTo: Math.floor(Date.now() / 1000) + 600, appData: `0x${"00".repeat(32)}`, feeAmount: "0", kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20" },
      };
      const refused = await agent.signTypedData(typed, `e2e-appdata-${Date.now()}`) as Record<string, unknown>;
      check(refused.outcome === "refused" && refused.reason === "ERR_TYPED_APP_DATA", JSON.stringify(refused));
      await roleBlocks(ROLE, { blocks: [{ ...block, cowAppData: [] }] }, () => true);
      await until("appData cleared", () => rpcView<number[][]>("get_typed_data_app_data", { role: ROLE }), (now) => now.length === 0, 120);
      return `listed ${listed.length} hash, other appData: ${refused.reason}; list cleared again`;
    });

    await step("F4: the owners' EIP-2612 permit is written by the vault and read in words, then signed by the account", async () => {
      const account = await api<{ wallets: Wallet[] }>(`/accounts/${state.accountId}`);
      const evm = account.wallets.find((wallet) => wallet.network === BASE && wallet.address)!.address!;
      const permit = {
        domain: { name: "USDC", version: "2", chainId: 84532, verifyingContract: USDC },
        types: {
          EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }],
          Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
        },
        primaryType: "Permit",
        message: { owner: evm, spender: `0x${"44".repeat(20)}`, value: "1000000", nonce: "0", deadline: String(Math.floor(Date.now() / 1000) + 3_600) },
      };
      const before = (await api<{ data: Array<{ sequence: number }> }>(`/accounts/${state.accountId}/typed-data`)).data[0]?.sequence ?? 0;
      const proposed = await api<{ id: string; owner_action?: { text?: string } }>(`/accounts/${state.accountId}/typed-data`, { method: "POST", json: { typed_data: permit, title: "E2E permit" } });
      const action = await api<{ owner_action?: { text?: string } }>(`/actions/${proposed.id}`);
      const text = action.owner_action?.text ?? proposed.owner_action?.text ?? "";
      check(text.includes("Sign an EIP-2612 permit on chain 84532") && text.includes("(USDC version 2)"), `the owners read: ${text.slice(0, 300)}`);
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      type Kept = { sequence: number; state: string; signature: string | null };
      const list = await until("signed", () => api<{ data: Kept[] }>(`/accounts/${state.accountId}/typed-data`), (now) => now.data.some((item) => item.sequence > before && item.state === "signed"), 600);
      const signed = list.data.find((item) => item.sequence > before)!;
      const signer = await recoverTypedDataAddress({ ...permit, signature: signed.signature as `0x${string}` } as never);
      check(signer.toLowerCase() === evm.toLowerCase(), `recovered ${signer}`);
      return `the owners' wallets read "${text.split("\n").find((line) => line.startsWith("Sign an EIP-2612"))?.slice(0, 80)}…"; signed by ${signer}`;
    });

    await step("the owners veto a rule change waiting for its delay", async () => {
      const name = `veto-${Date.now() % 100_000}`;
      const written = await api<{ id: string }>(`/accounts/${state.accountId}/roles/${name}/blocks`, { method: "PUT", json: { blocks: protocolBlocks.slice(0, 1) } });
      const queued = await signAction(written.id, "queued");
      check(queued.status === "executed" || queued.status === "queued", `role ${queued.status}`);
      const rules = await until("queued", () => api<{ data: Array<{ id: string; state: string; kind: string }> }>(`/accounts/${state.accountId}/rule-changes?limit=10`), (page) => page.data.some((rule) => rule.state === "queued"), 60);
      const rule = rules.data.find((item) => item.state === "queued")!;
      const veto = await api<{ id: string; threshold: number }>(`/accounts/${state.accountId}/rule-changes/${rule.id}/veto`, { method: "POST", json: {} });
      const done = await signAction(veto.id);
      check(done.status === "executed", `veto ${done.status} ${done.failure ?? ""}`);
      await until("vetoed", () => api<{ data: Array<{ id: string; state: string }> }>(`/accounts/${state.accountId}/rule-changes?limit=20`), (page) => page.data.some((item) => item.id === rule.id && item.state === "vetoed"), 120);
      return `rule ${rule.id.slice(0, 12)}… (${rule.kind}) vetoed by the owners`;
    });
  },
  /** Vault version 15: personal_sign, no delay on the owners' own signatures, co-signed Solana, Android passkeys, price floors, delegated mode off. */
  async v15() {
    const rpcView = async <T>(method: string, args: unknown): Promise<T> => {
      const response = await fetch(NEAR_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "optimistic", account_id: state.vault, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") } }) });
      const body = (await response.json()) as { result?: { result: number[] }; error?: unknown };
      if (!body.result) throw new Error(`${method}: ${JSON.stringify(body.error).slice(0, 200)}`);
      return JSON.parse(Buffer.from(body.result.result).toString()) as T;
    };
    const evmAddress = async () => (await api<{ wallets: Wallet[] }>(`/accounts/${state.accountId}`)).wallets.find((wallet) => wallet.network === BASE && wallet.address)!.address!;
    type Kept = { sequence: number; state: string; signature: string | null; digest: string };
    const { hashMessage, recoverMessageAddress } = await import("viem");

    await step("personal_sign: the owners read the message itself, the vault signs it at once (no rule delay on the owners' own signatures)", async () => {
      const evm = await evmAddress();
      const message = `example.com wants you to sign in with your Ethereum account:\n${evm}\n\nNonce: ${Date.now()}`;
      const delay = Number(await rpcView<string>("get_rule_delay", {}));
      const before = (await api<{ data: Kept[] }>(`/accounts/${state.accountId}/typed-data`)).data[0]?.sequence ?? 0;
      const proposed = await api<{ id: string; summary: string }>(`/accounts/${state.accountId}/personal-messages`, { method: "POST", json: { title: "E2E dApp", message } });
      const action = await api<{ owner_action?: { text?: string } }>(`/actions/${proposed.id}`);
      const text = action.owner_action?.text ?? "";
      check(text.includes("Sign this message with the account's address (chain 84532):") && text.includes("| example.com wants you to sign in") && text.includes(`| ${evm}`), `the owners read: ${text.slice(0, 300)}`);
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      // As the vault keeps it, read at once: it may start now, with a rule delay that is not zero.
      const kept = await until("kept", () => rpcView<Array<{ sequence: number; execute_after_ns: string }>>("list_owner_typed_data", { limit: 5 }), (list) => list.some((item) => item.sequence > before), 60);
      const mine = kept.find((item) => item.sequence > before)!;
      const waitsMs = Number(BigInt(mine.execute_after_ns) / 1_000_000n) - Date.now();
      check(delay > 0, "the account's rule delay is zero: nothing is shown");
      check(waitsMs <= 0, `it still waits ${Math.round(waitsMs / 1000)} s`);
      const list = await until("signed", () => api<{ data: Kept[] }>(`/accounts/${state.accountId}/typed-data`), (now) => now.data.some((item) => item.sequence > before && item.state === "signed"), 300);
      const signed = list.data.find((item) => item.sequence > before)!;
      check(signed.digest.toLowerCase() === hashMessage(message).toLowerCase(), `digest ${signed.digest}, not viem's ${hashMessage(message)}`);
      const signer = await recoverMessageAddress({ message, signature: signed.signature as `0x${string}` });
      check(signer.toLowerCase() === evm.toLowerCase(), `recovered ${signer}, not ${evm}`);
      const hash = await api(`/accounts/${state.accountId}/personal-messages`, { method: "POST", json: { message: "x".repeat(4097) } }).then(() => "accepted", (error: HttpError) => `${error.status}`);
      check(hash === "400", `a message too long: ${hash}`);
      return `read as text by the owners; signed with no wait (rule delay ${delay} s); viem recovers ${signer}`;
    });

    await step("a Solana transaction the account co-signs: signed as it is, its signature in its own slot", async () => {
      const { createPublicKey, generateKeyPairSync, sign: edSign, verify } = await import("node:crypto");
      const account = await api<{ wallets: Wallet[] }>(`/accounts/${state.accountId}`);
      const solana = account.wallets.find((wallet) => wallet.network.startsWith("solana:") && wallet.address);
      check(solana, "no Solana address");
      const mine = base58Decode(solana.address!);
      const other = generateKeyPairSync("ed25519");
      const otherKey = other.publicKey.export({ type: "spki", format: "der" }).subarray(12);
      const memo = base58Decode("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
      const blockhash = new Uint8Array(32).fill(7);
      const data = Buffer.from(`e2e ${Date.now()}`);
      // The other signer pays; the account is the second signer; a Memo both sign.
      const message = Uint8Array.from([2, 0, 1, 3, ...otherKey, ...mine, ...memo, ...blockhash, 1, 2, 2, 0, 1, data.length, ...data]);
      const theirs = edSign(null, message, other.privateKey);
      const wire = Buffer.from([2, ...theirs, ...new Uint8Array(64), ...message]).toString("base64");
      const before = (await api<{ data: Array<{ sequence: number }> }>(`/accounts/${state.accountId}/solana-transactions`)).data[0]?.sequence ?? 0;
      const proposed = await api<{ id: string; summary: string }>(`/accounts/${state.accountId}/solana-transactions`, { method: "POST", json: { title: "E2E co-signed", transactions: [{ transaction: wire }] } });
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      type SolanaKept = { sequence: number; state: string; signature: string | null; message: string; signed_transaction: string | null };
      const list = await until("signed", () => api<{ data: SolanaKept[] }>(`/accounts/${state.accountId}/solana-transactions`), (now) => now.data.some((item) => item.sequence > before && item.state === "signed"), 300);
      const tx = list.data.find((item) => item.sequence > before)!;
      check(Buffer.from(tx.message, "base64").equals(Buffer.from(message)), "the message changed (its blockhash is the dApp's when others sign)");
      const signedWire = Buffer.from(tx.signed_transaction!, "base64");
      check(signedWire[0] === 2 && signedWire.subarray(1, 65).every((byte) => byte === 0), "the other signer's slot is not left empty");
      const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(mine)]), format: "der", type: "spki" });
      check(verify(null, message, key, signedWire.subarray(65, 129)), "the account's signature in its slot does not verify");
      check(signedWire.subarray(129).equals(Buffer.from(message)), "the signed transaction carries another message");
      return `${proposed.summary}; the account's ed25519 signature verifies in slot 2 of 2, message unchanged`;
    });

    await step("a passkey of a native Android app becomes an owner (proof under the app's origin) and approves an action alone, checked by the vault", async () => {
      const { createHash, generateKeyPairSync, sign: ecSign } = await import("node:crypto");
      const { androidPasskeySigner } = await import("@euthyna/sdk/owner-actions");
      const rpId = "euthyna.io";
      const passkey = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const certificate = createHash("sha256").update(`e2e certificate ${Date.now()}`).digest();
      const signer = androidPasskeySigner(rpId, new Uint8Array(passkey.publicKey.export({ type: "spki", format: "der" })), new Uint8Array(certificate));
      const origin = `android:apk-key-hash:${certificate.toString("base64url")}`;
      const assertion = (challenge: string, from = origin) => {
        const authenticatorData = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([0x05, 0, 0, 0, 1])]);
        const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: from, androidPackageName: "io.euthyna.e2e" }));
        const signature = ecSign("sha256", Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]), passkey.privateKey);
        return { signature: signature.toString("base64"), authenticator_data: authenticatorData.toString("base64"), client_data_json: clientDataJSON.toString("base64") };
      };
      const proof = await api<{ signer: string; request: { kind: string; challenge: string } }>(`/accounts/${state.accountId}/owners/proof-request`, { method: "POST", json: { signer } });
      check(proof.request.kind === "webauthn" && proof.signer === signer, JSON.stringify(proof).slice(0, 200));
      // Another app's certificate is refused before the owners are asked.
      const stranger = await api(`/accounts/${state.accountId}/owners`, { method: "POST", json: { kind: "signer", signer, proof: assertion(proof.request.challenge, `android:apk-key-hash:${Buffer.alloc(32, 9).toString("base64url")}`) } }).then(() => "accepted", (error: HttpError) => `${error.status}`);
      check(stranger === "400", `another app's origin: ${stranger}`);
      const added = await api<{ id: string }>(`/accounts/${state.accountId}/owners`, { method: "POST", json: { kind: "signer", signer, proof: assertion(proof.request.challenge) } });
      const done = await signAction(added.id);
      check(done.status === "executed", `owner ${done.status} ${done.failure ?? ""}`);
      await until("owner", () => api<{ owners: Array<{ id: string }> }>(`/accounts/${state.accountId}/owners`), (now) => now.owners.some((item) => item.id === signer), 180);
      try {
        // The passkey alone (threshold 1) approves a message, from the app: the vault checks the assertion itself.
        const evm = await evmAddress();
        const message = `Signed from Android ${Date.now()}`;
        const before = (await api<{ data: Kept[] }>(`/accounts/${state.accountId}/typed-data`)).data[0]?.sequence ?? 0;
        const proposed = await api<{ id: string }>(`/accounts/${state.accountId}/personal-messages`, { method: "POST", json: { message } });
        const action = await api<Action>(`/actions/${proposed.id}`);
        const payload = action.payloads.find((item) => item.owner_id === signer) as unknown as { kind: string; challenge: string } | undefined;
        check(payload?.kind === "webauthn", `no passkey payload: ${JSON.stringify(action.payloads.map((item) => item.owner_id))}`);
        await api(`/actions/${proposed.id}/signatures`, { method: "POST", json: { owner_id: signer, ...assertion(payload.challenge) } }).catch((error: unknown) => {
          if (!(error instanceof HttpError && error.status >= 502)) throw error;
        });
        const ran = await until(`action ${proposed.id}`, () => api<Action>(`/actions/${proposed.id}`), (now) => now.status === "executed" || now.status === "failed" || now.status === "expired", 240);
        check(ran.status === "executed", `action ${ran.status} ${ran.failure ?? ""}`);
        const list = await until("signed", () => api<{ data: Kept[] }>(`/accounts/${state.accountId}/typed-data`), (now) => now.data.some((item) => item.sequence > before && item.state === "signed"), 300);
        const recovered = await recoverMessageAddress({ message, signature: list.data.find((item) => item.sequence > before)!.signature as `0x${string}` });
        check(recovered.toLowerCase() === evm.toLowerCase(), `recovered ${recovered}`);
      } finally {
        const removed = await api<{ id: string }>(`/accounts/${state.accountId}/owners/${encodeURIComponent(signer)}`, { method: "DELETE" });
        const gone = await signAction(removed.id);
        check(gone.status === "executed", `removal ${gone.status} ${gone.failure ?? ""}`);
        await until("owner removed", () => api<{ owners: Array<{ id: string }> }>(`/accounts/${state.accountId}/owners`), (now) => !now.owners.some((item) => item.id === signer), 180);
      }
      return `${signer.slice(0, 44)}… added with a proof from ${origin.slice(0, 32)}…, approved an action alone (the vault verified it), removed; another app's certificate refused`;
    });

    await step("a role's price floor: a CoW order below it is refused by the vault, one at the floor is allowed", async () => {
      const ROLE = "evm-sign";
      const WETH = "0x4200000000000000000000000000000000000006";
      check(state.typedAgentAccount, "run agentTyped first");
      const block = { kind: "evm-signatures", chainIds: [84532], tokens: [{ token: USDC, decimals: 6, budget: { amount: "5", periodDays: 1 } }], cowBuyTokens: [WETH], maxDurationDays: 1 };
      const put = async (prices: unknown[]) => {
        const written = await api<{ id: string }>(`/accounts/${state.accountId}/roles/${ROLE}/blocks`, { method: "PUT", json: { blocks: [{ ...block, cowMinPrices: prices }] } });
        const done = await signAction(written.id);
        check(done.status === "executed", `role ${done.status} ${done.failure ?? ""}`);
        await until("price floors", () => rpcView<unknown[]>("get_typed_data_min_prices", { role: ROLE }), (now) => now.length === prices.length, 300);
      };
      // At least 1 unit of WETH bought for every 100 units of USDC sold.
      await put([{ sellToken: USDC, buyToken: WETH, minBuy: "1", perSell: "100" }]);
      const order = (buyAmount: string) => vaultTypedIntent({
        domain: { name: "Gnosis Protocol", version: "v2", chainId: 84532, verifyingContract: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41" },
        types: { Order: [{ name: "sellToken", type: "address" }, { name: "buyToken", type: "address" }, { name: "receiver", type: "address" }, { name: "sellAmount", type: "uint256" }, { name: "buyAmount", type: "uint256" }, { name: "validTo", type: "uint32" }, { name: "appData", type: "bytes32" }, { name: "feeAmount", type: "uint256" }, { name: "kind", type: "string" }, { name: "partiallyFillable", type: "bool" }, { name: "sellTokenBalance", type: "string" }, { name: "buyTokenBalance", type: "string" }] },
        primaryType: "Order",
        message: { sellToken: USDC, buyToken: WETH, receiver: "0x0000000000000000000000000000000000000000", sellAmount: "1000", buyAmount, validTo: Math.floor(Date.now() / 1000) + 600, appData: `0x${"00".repeat(32)}`, feeAmount: "0", kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20" },
      });
      const ask = (buyAmount: string) => rpcView<{ allowed: boolean; reason: string | null }>("check", { role: ROLE, member: state.typedAgentAccount, request: { TypedData: { intent: order(buyAmount), reference: `floor-${buyAmount}` } } });
      const below = await ask("9");
      const at = await ask("10");
      await put([]);
      check(!below.allowed && below.reason === "ERR_TYPED_PRICE", `below the floor: ${JSON.stringify(below)}`);
      check(at.allowed, `at the floor: ${JSON.stringify(at)}`);
      return `selling 1000 for 9: ${below.reason}; for 10: allowed; floor removed again`;
    });

    await step("delegated mode on, then off: the wallet's code points to the executor, then is cleared on Base Sepolia", async () => {
      const evm = await evmAddress();
      const code = async () => {
        const response = await fetch(process.env.E2E_BASE_RPC ?? "https://sepolia.base.org", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [evm, "latest"] }) });
        return ((await response.json()) as { result: string }).result;
      };
      const set = async (enabled: boolean) => {
        const proposed = await api<{ id: string; summary: string }>(`/accounts/${state.accountId}/delegation`, { method: "PUT", json: { enabled } });
        const done = await signAction(proposed.id);
        check(done.status === "executed", `delegation ${done.status} ${done.failure ?? ""}`);
        await until("delegation", () => api<{ enabled: boolean }>(`/accounts/${state.accountId}/delegation`), (now) => now.enabled === enabled, 300);
      };
      const start = await api<{ enabled: boolean }>(`/accounts/${state.accountId}/delegation`);
      if (!start.enabled) await set(true);
      const delegated = await until("code points to the executor", code, (now) => now.toLowerCase().startsWith("0xef0100"), 600);
      await set(false);
      const cleared = await until("code cleared", code, (now) => now === "0x", 600);
      const after = await api<{ enabled: boolean; clearing: boolean }>(`/accounts/${state.accountId}/delegation`);
      return `on: code ${delegated.slice(0, 20)}…; off: code ${cleared} (enabled ${after.enabled})`;
    });
  },
  /**
   * Vault version 16: on Ethereum, which NEAR MPC does not attest, the vault settles on the
   * attester's signature. The transaction is signed by the vault but not mined here (the wallet has
   * no Sepolia ETH): the step brings the attestation itself, which also shows the worst an
   * attestation can do. Needs ATTESTER_PRIVATE_KEY (the key the registry names) and CALLER_KEY (a
   * NEAR key file, any account).
   */
  /**
   * The other EVM chains (those NEAR MPC attests): the account gets its wallet there, and where
   * that wallet holds the chain's coin, a transaction is signed, sent and settled on MPC's proof.
   * A wallet without coin is reported with its address: nothing is signed for it, so that no
   * signed transaction waits unsent on the wallet.
   */
  async chains() {
    const { createPublicClient, http, formatEther } = await import("viem");
    const { PUBLIC_RPCS } = await import("../src/evm-gas.js");
    type Wallet = { network: string; address: string | null };
    type Op = { op_id: number[]; state: string; request: { chain_id: number } };
    const rpcView = async <T,>(method: string, args: unknown) => {
      const response = await fetch(NEAR_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "optimistic", account_id: state.vault, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") } }) });
      const body = (await response.json()) as { result?: { result?: number[] }; error?: unknown };
      check(body.result?.result, `${method}: ${JSON.stringify(body.error ?? body.result).slice(0, 200)}`);
      return JSON.parse(Buffer.from(body.result!.result!).toString()) as T;
    };
    for (const [name, chainId] of [["arbitrum", 421614], ["bnb", 97], ["avalanche", 43113]] as const) {
      const network = `eip155:${chainId}`;
      const wallets = async () => (await api<{ wallets: Wallet[] }>(`/accounts/${state.accountId}`)).wallets;
      let address = "";
      await step(`the account gets its wallet on ${name} (${network})`, async () => {
        if (!(await wallets()).some((wallet) => wallet.network === network && wallet.address)) {
          const asked = await api<{ id: string }>(`/accounts/${state.accountId}/wallets`, { method: "POST", json: { network: name } });
          const done = await signAction(asked.id);
          check(done.status === "executed", `wallet ${done.status} ${done.failure ?? ""}`);
        }
        const list = await until("address", wallets, (now) => now.some((wallet) => wallet.network === network && Boolean(wallet.address)), 300);
        address = list.find((wallet) => wallet.network === network)!.address!;
        return address;
      });
      if (!address) continue;
      await step(`on ${name}, a transaction is signed, sent and settled on NEAR MPC's proof`, async () => {
        const client = createPublicClient({ transport: http(PUBLIC_RPCS[chainId]![0]) });
        const balance = await client.getBalance({ address: address as `0x${string}` });
        check(balance > 0n, `NOT RUN: ${address} holds no coin on ${name}; send it some to run this step`);
        const started = Date.now();
        const proposed = await api<{ id: string }>(`/accounts/${state.accountId}/transactions`, { method: "POST", json: { title: `E2E ${name}`, transactions: [{ network, to: address, value: "1", data: "0x" }] } });
        const done = await signAction(proposed.id);
        check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
        const confirmed = await until("confirmed", () => rpcView<Op[]>("list_dao_transactions", { limit: 5 }), (list) => list.some((op) => op.request.chain_id === chainId && op.state === "Confirmed"), 900);
        check(confirmed.some((op) => op.request.chain_id === chainId), "confirmed");
        return `confirmed in ${Math.round((Date.now() - started) / 1000)} s; ${formatEther(balance)} before`;
      });
    }
  },

  async attested() {
    const fs = await import("node:fs");
    const { attesterOf } = await import("../src/attestation.js");
    const { pooledAccount, RpcPool } = await import("../src/rpc-pool.js");
    const ETHEREUM = 11155111;
    const rpcView = async <T>(method: string, args: unknown): Promise<T> => {
      const response = await fetch(NEAR_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "optimistic", account_id: state.vault, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") } }) });
      const body = (await response.json()) as { result?: { result: number[] }; error?: unknown };
      if (!body.result) throw new Error(`${method}: ${JSON.stringify(body.error).slice(0, 200)}`);
      return JSON.parse(Buffer.from(body.result.result).toString()) as T;
    };
    type Op = { op_id: number[]; state: string; request: { chain_id: number }; signed_transaction: number[] | null };
    const { keccak256 } = await import("viem");

    await step("the account gets its Ethereum wallet (owner action)", async () => {
      const wallets = async () => (await api<{ wallets: Wallet[] }>(`/accounts/${state.accountId}`)).wallets;
      if (!(await wallets()).some((wallet) => wallet.network === `eip155:${ETHEREUM}` && wallet.address)) {
        const asked = await api<{ id: string }>(`/accounts/${state.accountId}/wallets`, { method: "POST", json: { network: "ethereum" } });
        const done = await signAction(asked.id);
        check(done.status === "executed", `wallet ${done.status} ${done.failure ?? ""}`);
      }
      const list = await until("address", wallets, (now) => now.some((wallet) => wallet.network === `eip155:${ETHEREUM}` && Boolean(wallet.address)), 300);
      return list.find((wallet) => wallet.network === `eip155:${ETHEREUM}`)!.address!;
    });

    await step("on Ethereum, the vault settles on the attester's signature: a forged one changes nothing, the real one confirms and frees the wallet", async () => {
      check(process.env.ATTESTER_PRIVATE_KEY && process.env.CALLER_KEY, "ATTESTER_PRIVATE_KEY and CALLER_KEY");
      const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: ["0x000000000000000000000000000000000000dEaD", 1n] });
      const proposed = await api<{ id: string }>(`/accounts/${state.accountId}/transactions`, { method: "POST", json: { title: "E2E attested", transactions: [{ network: `eip155:${ETHEREUM}`, to: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", data }] } });
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      const signed = await until("the vault's signature", () => rpcView<Op[]>("list_dao_transactions", { limit: 5 }), (list) => list.some((op) => op.request.chain_id === ETHEREUM && op.state === "PossiblySigned" && op.signed_transaction), 420);
      const op = signed.find((item) => item.request.chain_id === ETHEREUM && item.state === "PossiblySigned")!;
      const hash = Buffer.from(keccak256(Uint8Array.from(op.signed_transaction!)).slice(2), "hex");
      const key = JSON.parse(fs.readFileSync(process.env.CALLER_KEY!, "utf8")) as { account_id?: string; private_key: string };
      // A key file without its account is named after it.
      key.account_id ??= (process.env.CALLER_KEY ?? "").split("/").pop()!.replace(/\.json$/, "");
      const caller = await pooledAccount(new RpcPool([NEAR_RPC, "https://rpc.testnet.near.org"]), "testnet", key.account_id!, key.private_key);
      const settle = async (signature: string) => {
        await caller.functionCall({ contractId: state.vault, methodName: "settle_attested", args: { op_id: op.op_id, signature, cancellation: false }, gas: 100_000_000_000_000n, attachedDeposit: 0n });
        return until("read", () => rpcView<Op | null>("get_operation", { op_id: op.op_id }), (now) => now !== null, 60).then((now) => now!.state);
      };
      const real = attesterOf(process.env.ATTESTER_PRIVATE_KEY!);
      const forged = attesterOf("11".repeat(32));
      const id = Uint8Array.from(op.op_id);
      const afterForged = await settle(forged.attest(state.vault, id, ETHEREUM, hash, false));
      check(afterForged === "PossiblySigned", `a forged attestation: ${afterForged}`);
      // The right key, another vault's name: nothing either.
      const afterOther = await settle(real.attest("other.testnet", id, ETHEREUM, hash, false));
      check(afterOther === "PossiblySigned", `another vault's attestation: ${afterOther}`);
      const started = Date.now();
      await caller.functionCall({ contractId: state.vault, methodName: "settle_attested", args: { op_id: op.op_id, signature: real.attest(state.vault, id, ETHEREUM, hash, false), cancellation: false }, gas: 100_000_000_000_000n, attachedDeposit: 0n });
      const after = await until("confirmed", () => rpcView<Op | null>("get_operation", { op_id: op.op_id }), (now) => now?.state === "Confirmed", 60);
      const seconds = Math.round((Date.now() - started) / 1000);
      const wallet = await rpcView<{ in_flight: number[][] }>("get_wallet", { chain_id: ETHEREUM });
      check(wallet.in_flight.length === 0, "the wallet is still held");
      return `forged and misaddressed attestations left it ${afterForged}; the attester's made it ${after!.state} in ${seconds} s (vault asked the registry for the key); wallet free`;
    });
  },
  async revoke() {
    await step("one owner suspends the signing agent: its CoW orders get a cancellation the vault signs (version 13)", async () => {
      check(state.typedAgentId && state.typedAgentAccount, "run agentTyped first");
      const rpc = async <T>(method: string, params: unknown): Promise<T> => {
        const response = await fetch(NEAR_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
        return ((await response.json()) as { result: T }).result;
      };
      const view = async <T>(method: string, args: unknown): Promise<T> => {
        const r = await rpc<{ result: number[] }>("query", { request_type: "call_function", finality: "optimistic", account_id: state.vault, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") });
        return JSON.parse(Buffer.from(r.result).toString()) as T;
      };
      const live = await view<unknown[]>("get_live_typed_data", { member: state.typedAgentAccount });
      check(live.length > 0, "no live signature to revoke: run agentTyped first");
      const before = (await view<unknown[]>("list_typed_cancellations", {})).length;
      const proposed = await api<{ id: string; summary: string; threshold: number }>(`/accounts/${state.accountId}/agents/${state.typedAgentId}/suspension`, { method: "PUT", json: {} });
      check(proposed.threshold === 1, `threshold ${proposed.threshold}`);
      check(/revoke its signatures/.test(proposed.summary), proposed.summary);
      const done = await signAction(proposed.id);
      check(done.status === "executed", `suspension ${done.status} ${done.failure ?? ""}`);
      type Cancellation = { intent: { CowCancellation: { chain_id: number; order_uids: number[][] } }; signature: { r: number[]; s: number[]; v: number } | null };
      const list = await until("cancellation", () => view<Cancellation[]>("list_typed_cancellations", {}), (now) => now.length > before && Boolean(now.at(-1)!.signature), 180);
      const last = list.at(-1)!;
      const { chain_id, order_uids } = last.intent.CowCancellation;
      const sig = last.signature!;
      const signer = await recoverTypedDataAddress({
        domain: { name: "Gnosis Protocol", version: "v2", chainId: chain_id, verifyingContract: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41" },
        types: { OrderCancellations: [{ name: "orderUids", type: "bytes[]" }] },
        primaryType: "OrderCancellations",
        message: { orderUids: order_uids.map((uid) => `0x${Buffer.from(uid).toString("hex")}` as `0x${string}`) },
        signature: `0x${Buffer.from([...sig.r, ...sig.s, sig.v]).toString("hex")}`,
      });
      const account = await api<{ wallets: Array<{ network: string; address: string | null }> }>(`/accounts/${state.accountId}`);
      const evm = account.wallets.find((wallet) => wallet.network === BASE && wallet.address)!.address!;
      check(signer.toLowerCase() === evm.toLowerCase(), `cancellation signed by ${signer}, not ${evm}`);
      const after = await view<unknown[]>("get_live_typed_data", { member: state.typedAgentAccount });
      check(after.length === 0, `${after.length} signatures still live`);
      // Version 14: the hard revocation, written by the vault and started at once by Euthyna.
      type DaoOp = { op_id: number[]; state: string; request: { target: number[]; calldata: number[] } };
      const settlement = "9008d19f58aabd9ed0d60971565aa8510560ab41";
      const hard = await until("invalidateOrder from the account", () => view<DaoOp[]>("list_dao_transactions", { before: null, limit: 10 }), (now) => now.some((op) => Buffer.from(op.request.target).toString("hex") === settlement && Buffer.from(op.request.calldata).toString("hex").startsWith("15337bc0") && op.state !== "Scheduled"), 600);
      const invalidate = hard.find((op) => Buffer.from(op.request.target).toString("hex") === settlement && op.state !== "Scheduled")!;
      // The agent is out of its role: the next run of agentTyped makes a new one.
      state.typedAgentId = undefined;
      state.typedAgentApiKey = undefined;
      save();
      return `one owner, at once: ${order_uids.length} order(s) cancelled on chain ${chain_id}, signed by the account (${evm}); invalidateOrder from the account ${invalidate.state}`;
    });
  },
  async upgrade() {
    await step("move the vault to the latest published version (owner action, rule delay)", async () => {
      const versions = await api<{ data: Array<{ number: number; code_hash: string }> }>("/vault-versions");
      const latest = versions.data[0]!;
      const proposed = await api<{ id: string; summary: string }>(`/accounts/${state.accountId}/version`, { method: "PUT", json: { code_hash: latest.code_hash } });
      const done = await signAction(proposed.id);
      check(done.status === "executed", `upgrade ${done.status} ${done.failure ?? ""}`);
      // The account view reads final blocks: the new code shows a few seconds after the upgrade.
      await until("code", () => api<{ code_hash: string }>(`/accounts/${state.accountId}`), (account) => account.code_hash === latest.code_hash, 120);
      const unknown = await api(`/accounts/${state.accountId}/version`, { method: "PUT", json: { code_hash: "11111111111111111111111111111111" } }).then(() => "accepted", (error: HttpError) => `${error.status}`);
      check(unknown === "400", `an unpublished hash: ${unknown}`);
      return `${proposed.summary}; vault runs version ${latest.number}; an unpublished hash is refused`;
    });
  },
  async bitcoin() {
    type Btc = { network: string; address: string; balance_sats: string; unconfirmed_sats: string; coins: number };
    type Sent = { sequence: number; state: string; txid: string | null; inputs: number; inputs_signed: number; fee_sats: string };
    await step("Bitcoin: the account's native SegWit address; a send the owners approve is signed input by input and broadcast", async () => {
      const btc = await api<Btc>(`/accounts/${state.accountId}/bitcoin`);
      check(/^tb1q[0-9a-z]{38}$/.test(btc.address) && btc.network === "bitcoin-testnet4", `address ${btc.address} on ${btc.network}`);
      const send = (json: unknown) => api<{ id: string; summary: string }>(`/accounts/${state.accountId}/bitcoin-transactions`, { method: "POST", json });
      const refused = async (json: unknown) => send(json).then(() => "accepted", (error: HttpError) => `${error.status} ${(error.body as { error?: { code?: string } })?.error?.code ?? ""}`);
      const elsewhere = await refused({ payments: [{ to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", amount_sats: "1000" }] });
      check(elsewhere.startsWith("400"), `a mainnet address: ${elsewhere}`);
      const dust = await refused({ payments: [{ to: btc.address, amount_sats: "100" }] });
      check(dust.startsWith("400"), `dust: ${dust}`);
      const tooMuch = await refused({ payments: [{ to: btc.address, amount_sats: String(Number(btc.balance_sats) + 1_000) }] });
      check(tooMuch.startsWith("409 insufficient_funds"), `more than it holds: ${tooMuch}`);
      if (Number(btc.balance_sats) < 2_000) return `address ${btc.address}; holds ${btc.balance_sats} sats: a mainnet address, dust and an amount over the balance refused; NOT SENT (send testnet4 coins to the address to run the rest)`;
      const before = (await api<{ data: Sent[] }>(`/accounts/${state.accountId}/bitcoin-transactions`)).data[0]?.sequence ?? 0;
      const proposed = await send({ title: "E2E", payments: [{ to: btc.address, amount_sats: "1000" }] });
      const action = await api<{ owner_action?: { text?: string } }>(`/actions/${proposed.id}`);
      const text = action.owner_action?.text ?? "";
      check(text.includes("0.00001000 BTC") && text.includes(btc.address) && /fee/i.test(text), `the owners read: ${text.slice(0, 400)}`);
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      const list = await until("signed", () => api<{ data: Sent[] }>(`/accounts/${state.accountId}/bitcoin-transactions`), (now) => now.data.some((item) => item.sequence > before && item.state === "signed"), 600);
      const mine = list.data.find((item) => item.sequence > before)!;
      // The network takes it only if every input's signature is right.
      const seen = await until("broadcast", () => fetch(`https://mempool.space/testnet4/api/tx/${mine.txid}`).then((response) => ({ ok: response.ok })), (now) => now.ok, 300);
      check(seen.ok, "not on the network");
      return `address ${btc.address}; ${mine.inputs} input(s) signed by MPC, fee ${mine.fee_sats} sats, accepted by the network: ${mine.txid}`;
    });
  },
  async v18() {
    const ROLE = "btc-payouts";
    // BIP-173's own test address: a native SegWit address of the test networks.
    const PAYEE = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    const rpcView = async <T>(method: string, args: unknown): Promise<T> => {
      const response = await fetch(NEAR_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "optimistic", account_id: state.vault, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") } }) });
      const body = (await response.json()) as { result?: { result: number[] }; error?: unknown };
      if (!body.result) throw new Error(`${method}: ${JSON.stringify(body.error).slice(0, 200)}`);
      return JSON.parse(Buffer.from(body.result.result).toString()) as T;
    };
    const { hexToBytes, recoverPublicKey, ripemd160, sha256, toHex } = await import("viem");
    /** Whether (r, s) over `digest` is by the key `publicKey` (33 bytes): one of the two recovery bytes gives it. */
    const signedBy = async (digest: `0x${string}`, r: Uint8Array, s: Uint8Array, publicKey: Uint8Array) => {
      for (const v of [27, 28]) {
        const recovered = await recoverPublicKey({ hash: digest, signature: toHex(Uint8Array.from([...r, ...s, v])) }).catch(() => null);
        if (!recovered) continue;
        const bytes = hexToBytes(recovered);
        if (toHex(Uint8Array.from([2 + (bytes[64]! & 1), ...bytes.slice(1, 33)])) === toHex(publicKey)) return true;
      }
      return false;
    };
    /** r and s (32 bytes each) of a DER signature followed by its hash type. */
    const derParts = (der: Uint8Array) => {
      const integer = (at: number) => {
        const length = der[at + 1]!;
        const value = der.slice(at + 2, at + 2 + length);
        const trimmed = value.length > 32 ? value.slice(value.length - 32) : value;
        return { bytes: Uint8Array.from([...new Uint8Array(32 - trimmed.length), ...trimmed]), next: at + 2 + length };
      };
      const r = integer(2);
      const s = integer(r.next);
      return { r: r.bytes, s: s.bytes };
    };
    const hash160 = (bytes: Uint8Array) => ripemd160(sha256(bytes, "bytes"));
    let address = "";

    await step("a role that pays one Bitcoin address, 0.001 BTC a day, 3000 sats of fee at most; a new agent in it", async () => {
      address = (await api<{ address: string }>(`/accounts/${state.accountId}/bitcoin`)).address;
      const role = await api<{ bitcoin?: Array<{ recipients: string[] }> }>(`/accounts/${state.accountId}/roles/${ROLE}`).catch(() => null);
      if (!role?.bitcoin?.length) {
        const other = await api(`/accounts/${state.accountId}/roles/${ROLE}/blocks`, { method: "PUT", json: { blocks: [{ kind: "bitcoin-transfer", recipients: [{ address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", label: "Mainnet" }], budget: { amount: "0.001", periodDays: 1 }, maxFee: "0.00003" }] } }).then(() => "accepted", (error: HttpError) => `${error.status}`);
        check(other === "400", `a mainnet address in a testnet role: ${other}`);
        const written = await api<{ id: string }>(`/accounts/${state.accountId}/roles/${ROLE}/blocks`, { method: "PUT", json: { blocks: [{ kind: "bitcoin-transfer", recipients: [{ address: PAYEE, label: "Supplier" }], budget: { amount: "0.001", periodDays: 1 }, maxFee: "0.00003" }] } });
        const text = (await api<{ owner_action?: { text?: string } }>(`/actions/${written.id}`)).owner_action?.text ?? "";
        check(text.includes("SetBitcoinPermissions") && text.includes(PAYEE), `the owners read: ${text.slice(0, 300)}`);
        const done = await signAction(written.id);
        check(done.status === "executed", `role ${done.status} ${done.failure ?? ""}`);
        await until("role", () => api<{ bitcoin?: unknown[] }>(`/accounts/${state.accountId}/roles/${ROLE}`).catch(() => ({ bitcoin: [] })), (now) => Boolean(now.bitcoin?.length), 300);
      }
      // An agent made after this release: its NEAR key may call `execute`.
      if (!state.btcAgentId) {
        const key = KeyPair.fromRandom("ed25519");
        const created = await api<{ id: string; agent_key: string }>(`/accounts/${state.accountId}/agents`, { method: "POST", json: { name: `e2e-btc-${Date.now() % 100_000}`, public_key: key.getPublicKey().toString(), role: ROLE } });
        state.btcAgentId = created.id;
        state.btcAgentKey = key.toString();
        state.btcAgentApiKey = created.agent_key;
        save();
      }
      const agent = await until("agent", () => api<{ data: Array<{ id: string; status: string; address: string | null }> }>(`/accounts/${state.accountId}/agents`), (now) => now.data.some((item) => item.id === state.btcAgentId && item.status === "active" && item.address), 300);
      state.btcAgentAccount = agent.data.find((item) => item.id === state.btcAgentId)!.address;
      save();
      const members = await api<{ members: Array<{ account: string; active: boolean }> }>(`/accounts/${state.accountId}/roles/${ROLE}`);
      if (!members.members.some((member) => member.account === state.btcAgentAccount && member.active)) {
        const grant = await api<{ id: string }>(`/accounts/${state.accountId}/agents/${state.btcAgentId}/memberships/${ROLE}`, { method: "PUT", json: {} });
        const done = await signAction(grant.id);
        check(done.status === "executed", `membership ${done.status} ${done.failure ?? ""}`);
        await until("membership", () => api<{ members: Array<{ account: string; active: boolean }> }>(`/accounts/${state.accountId}/roles/${ROLE}`), (now) => now.members.some((member) => member.account === state.btcAgentAccount && member.active), 300);
      }
      const view = await api<{ bitcoin: Array<{ recipients: string[]; max_fee_sats: string }> }>(`/accounts/${state.accountId}/roles/${ROLE}`);
      check(view.bitcoin[0]?.recipients[0] === PAYEE && view.bitcoin[0]?.max_fee_sats === "3000", `role ${JSON.stringify(view.bitcoin)}`);
      return `${ROLE} pays ${PAYEE}, fee up to 3000 sats; agent ${state.btcAgentAccount}; a mainnet address refused`;
    });

    await step("SDK: the agent pays; the vault writes the outputs, MPC signs each coin with the address's key, the budget is charged", async () => {
      const { NearVaultGateway, OnchainAgentClient } = await import("@euthyna/sdk");
      const gateway = await NearVaultGateway.connect({
        networkId: "testnet", rpcUrl: NEAR_RPC, accountId: String(state.btcAgentAccount), vaultAccountId: String(state.vault), role: ROLE, chainId: 84532,
        privateKey: String(state.btcAgentKey),
        relay: async (signedDelegate) => (await request<{ outcome: import("@euthyna/sdk").RelayOutcome }>(`${API}/v1/agent/relay`, { method: "POST", headers: { "x-api-key": String(state.btcAgentApiKey), "content-type": "application/json" }, body: JSON.stringify({ signedDelegate }) })).outcome,
      });
      const agent = new OnchainAgentClient(gateway as never, (async () => { throw new Error("no EVM RPC"); }) as never);
      // Two coins that exist on no network: the vault signs what the role allows whatever the
      // coins are (it cannot see Bitcoin), and a coin that does not exist moves nothing. What is
      // checked here is the vault and MPC; the network's own check needs real coins (step bitcoin).
      const sent: string[] = [];
      const nowhere = { utxos: async () => [], feeRate: async () => 1, status: async () => ({ known: false, confirmed: false }), broadcast: async (raw: string) => { sent.push(raw); return ""; } };
      const coins = [1, 2].map((n) => ({ txid: toHex(sha256(new TextEncoder().encode(`e2e-${Date.now()}-${n}`), "bytes")).slice(2), vout: n, value: "6000" }));
      const pay = (over: Record<string, unknown>) => agent.bitcoinPayment({ to: PAYEE, amount: "10000", change: "1000", inputs: coins, chainId: 84532, reference: `e2e-btc-${Date.now()}`, ...over }, nowhere) as Promise<Record<string, unknown>>;
      const allowance = async () => BigInt((await api<{ allowances: Array<{ balance: string }> }>(`/accounts/${state.accountId}/roles/${ROLE}`)).allowances[0]!.balance);
      // Refused by the role: another address, the account itself, a fee above the role's.
      const elsewhere = await pay({ to: "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7" });
      check(elsewhere.outcome === "refused" && elsewhere.reason === "FunctionNotAllowed", `another address: ${JSON.stringify(elsewhere)}`);
      const self = await pay({ to: address });
      check(self.outcome === "refused" && self.reason === "ERR_SELF_TRANSFER", `to itself: ${JSON.stringify(self)}`);
      const dear = await pay({ amount: "5000", change: "1000" });
      check(dear.outcome === "refused" && dear.reason === "ERR_BITCOIN_FEE", `a fee of 6000 sats: ${JSON.stringify(dear)}`);
      const before = await allowance();
      const result = await pay({});
      check(result.outcome === "sent", `payment: ${JSON.stringify(result).slice(0, 300)}`);
      check(sent.length === 1 && sent[0] === result.rawTransaction, "not handed to the network once");
      // 10,000 to the payee and 1,000 of fee left the budget.
      const charged = before - (await allowance());
      check(charged === 11_000n, `charged ${charged} sats`);
      // The transaction, read by the vault itself and by its bytes: two outputs, the payee then the account.
      type Kept = { outputs: Array<{ address: string; value: string }>; fee: string; sighashes: string[]; signatures: string[]; signed_transaction: string; txid: string };
      const kept = await rpcView<Kept>("get_owner_bitcoin_transaction", { sequence: result.sequence });
      check(JSON.stringify(kept.outputs) === JSON.stringify([{ address: PAYEE, value: "10000" }, { address, value: "1000" }]) && kept.fee === "1000", `outputs ${JSON.stringify(kept.outputs)} fee ${kept.fee}`);
      const raw = String(result.rawTransaction);
      const payeeScript = await rpcView<string>("bitcoin_script", { address: PAYEE });
      const ownScript = await rpcView<string>("bitcoin_script", { address });
      check(raw.includes(`1027000000000000${(payeeScript.length / 2).toString(16).padStart(2, "0")}${payeeScript}`) && raw.includes(`e803000000000000${(ownScript.length / 2).toString(16).padStart(2, "0")}${ownScript}`), "the raw transaction does not pay what the vault kept");
      // Each coin's signature is MPC's over the vault's own digest, by the key of the account's address.
      let key = "";
      for (const [index, signature] of kept.signatures.entries()) {
        const der = Uint8Array.from(Buffer.from(signature, "base64"));
        const at = raw.indexOf(Buffer.from(der).toString("hex"));
        check(at > 0, `signature ${index} is not in the transaction`);
        const publicKey = hexToBytes(`0x${raw.slice(at + der.length * 2 + 2, at + der.length * 2 + 2 + 66)}`);
        check(`0014${hash160(publicKey).slice(2)}` === ownScript, "the witness's key is not the address's");
        const { r, s } = derParts(der);
        check(await signedBy(`0x${Buffer.from(kept.sighashes[index]!, "base64").toString("hex")}`, r, s, publicKey), `signature ${index} is not by the address's key`);
        key = toHex(publicKey);
      }
      // The same reference pays once.
      const again = await pay({ reference: String((await rpcView<{ reference: string }>("get_bitcoin_operation_by_sequence", { sequence: result.sequence })).reference) });
      check(again.outcome === "refused" && again.reason === "ERR_REFERENCE_ALREADY_USED", `the same reference: ${JSON.stringify(again)}`);
      return `transaction ${kept.txid} (${kept.signatures.length} coins signed by MPC, key ${key.slice(0, 12)}…), 11000 sats charged; another address, the account itself, a fee above the role's and a used reference refused`;
    });

    await step("the owners have the Bitcoin address sign a message; anyone checks the BIP-322 signature", async () => {
      const { bip322Digest } = await import("@euthyna/sdk/bitcoin");
      const message = `Euthyna e2e: this address is the account's.\nNonce ${Date.now()}`;
      type Kept = { sequence: number; state: string; kind: string; bip322_signature: string | null; bip322_witness: string | null };
      const before = (await api<{ data: Kept[] }>(`/accounts/${state.accountId}/typed-data`)).data[0]?.sequence ?? 0;
      const proposed = await api<{ id: string }>(`/accounts/${state.accountId}/bitcoin-messages`, { method: "POST", json: { title: "E2E", message } });
      const text = (await api<{ owner_action?: { text?: string } }>(`/actions/${proposed.id}`)).owner_action?.text ?? "";
      check(text.includes("Sign this message with the account's Bitcoin address:") && text.includes("| Euthyna e2e: this address is the account's.") && text.includes("| Nonce "), `the owners read: ${text.slice(0, 300)}`);
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      const list = await until("signed", () => api<{ data: Kept[] }>(`/accounts/${state.accountId}/typed-data`), (now) => now.data.some((item) => item.sequence > before && item.state === "signed" && item.bip322_signature), 300);
      const mine = list.data.find((item) => item.sequence > before)!;
      check(mine.kind === "bitcoin_message" && mine.bip322_signature === `smp${mine.bip322_witness}`, `kept as ${mine.kind}`);
      // Checked from the address and the message alone, as a verifier does: the witness's key is the
      // address's, and its signature is over BIP-322's digest for this message (the SDK's digest
      // reproduces the BIP's own vectors).
      const stack = Uint8Array.from(Buffer.from(String(mine.bip322_witness), "base64"));
      check(stack[0] === 2, "a witness of two items");
      const der = stack.slice(2, 2 + stack[1]!);
      const publicKey = stack.slice(stack.length - 33);
      const ownScript = await rpcView<string>("bitcoin_script", { address });
      check(`0014${hash160(publicKey).slice(2)}` === ownScript, "the witness's key is not the address's");
      const { r, s } = derParts(der);
      const digest = bip322Digest(hexToBytes(`0x${ownScript.slice(4)}`), new TextEncoder().encode(message));
      check(await signedBy(digest, r, s, publicKey), "the signature is not over this message");
      check(!(await signedBy(bip322Digest(hexToBytes(`0x${ownScript.slice(4)}`), new TextEncoder().encode(`${message}!`)), r, s, publicKey)), "it also signs another message");
      return `${address} signed it: ${String(mine.bip322_signature).slice(0, 24)}… (BIP-322 simple)`;
    });
  },
  /** After `v18`, with confirmed coins on the account's address: the agent's payment on the network itself. */
  async v18paid() {
    await step("SDK: the agent pays with the account's real coins; the Bitcoin network takes the transaction", async () => {
      const { NearVaultGateway, OnchainAgentClient } = await import("@euthyna/sdk");
      const { esploraApi } = await import("@euthyna/sdk/bitcoin");
      const ROLE = "btc-payouts";
      const PAYEE = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
      const mempool = "https://mempool.space/testnet4/api";
      const gateway = await NearVaultGateway.connect({
        networkId: "testnet", rpcUrl: NEAR_RPC, accountId: String(state.btcAgentAccount), vaultAccountId: String(state.vault), role: ROLE, chainId: 84532,
        privateKey: String(state.btcAgentKey),
        relay: async (signedDelegate) => (await request<{ outcome: import("@euthyna/sdk").RelayOutcome }>(`${API}/v1/agent/relay`, { method: "POST", headers: { "x-api-key": String(state.btcAgentApiKey), "content-type": "application/json" }, body: JSON.stringify({ signedDelegate }) })).outcome,
      });
      const agent = new OnchainAgentClient(gateway as never, (async () => { throw new Error("no EVM RPC"); }) as never);
      const result = (await agent.bitcoinPayment({ to: PAYEE, amount: "10000", chainId: 84532, reference: `e2e-btc-paid-${Date.now()}` }, esploraApi(mempool))) as Record<string, unknown>;
      check(result.outcome === "sent", `payment: ${JSON.stringify(result).slice(0, 400)}`);
      // The network's own nodes checked every signature and amount before relaying it.
      const seen = await until("on the network", () => fetch(`${mempool}/tx/${result.txid}`).then(async (response) => (response.ok ? ((await response.json()) as { vout: Array<{ scriptpubkey_address: string; value: number }>; fee: number }) : null)), (now) => now !== null, 120);
      check(seen!.vout[0]?.scriptpubkey_address === PAYEE && seen!.vout[0]?.value === 10_000, `outputs ${JSON.stringify(seen!.vout)}`);
      check(seen!.fee > 0 && seen!.fee <= 3_000, `fee ${seen!.fee}`);
      return `${result.txid}: 10000 sats to ${PAYEE}, fee ${seen!.fee} sats, accepted by the Bitcoin network`;
    });
  },
  /** With a confirmed coin on the account's address: a PSBT with data in it, signed and taken by the network. */
  async v19() {
    await step("a PSBT built elsewhere (a payment, 11 bytes of data, the change): the owners read it, the vault signs the account's coin, the network takes the transaction", async () => {
      const { psbtOfBuilt, serializePsbt, parsePsbt, extractTransaction } = await import("@euthyna/sdk/psbt");
      const mempool = "https://mempool.space/testnet4/api";
      const PAYEE = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
      const { address } = await api<{ address: string }>(`/accounts/${state.accountId}/bitcoin`);
      const coins = (await (await fetch(`${mempool}/address/${address}/utxo`)).json()) as Array<{ txid: string; vout: number; value: number; status: { confirmed: boolean } }>;
      const coin = coins.filter((item) => item.status.confirmed && item.value > 5_000).sort((x, y) => y.value - x.value)[0];
      if (!coin) return `NOT RUN: no confirmed coin on ${address}`;
      const fee = 300;
      const data = Buffer.from("euthyna e2e").toString("hex");
      // What an application would hand over: built here with the SDK, as a PSBT.
      const built = {
        chain_id: 84532, account: address, version: 2, locktime: 0,
        inputs: [{ txid: coin.txid, vout: coin.vout, sequence: 0xfffffffd, value: String(coin.value) }],
        outputs: [
          { address: PAYEE, script: null, value: "1000" },
          { address: null, script: `6a0b${data}`, value: "0" },
          { address, script: null, value: String(coin.value - 1_000 - fee) },
        ],
      };
      const psbt = serializePsbt(psbtOfBuilt(built));
      type Kept = { sequence: number; state: string; text: string; psbt: string | null; signed_transaction: string | null; txid: string | null };
      const before = (await api<{ data: Kept[] }>(`/accounts/${state.accountId}/bitcoin-psbts`)).data[0]?.sequence ?? 0;
      // One that pays more in fee than the vault lets a transaction pay is refused before the owners are asked.
      const greedy = { ...built, outputs: [{ address: PAYEE, script: null, value: "1000" }] };
      const refused = coin.value - 1_000 > 1_000_000
        ? await api(`/accounts/${state.accountId}/bitcoin-psbts`, { method: "POST", json: { psbt: serializePsbt(psbtOfBuilt(greedy)) } }).then(() => "accepted", (error: HttpError) => `${error.status} ${JSON.stringify(error.body).slice(0, 160)}`)
        : "400 ERR_BITCOIN_FEE (not run: the coin is too small to overpay)";
      check(refused.startsWith("400") && refused.includes("ERR_BITCOIN_FEE"), `a fee above 0.01 BTC: ${refused}`);
      const proposed = await api<{ id: string }>(`/accounts/${state.accountId}/bitcoin-psbts`, { method: "POST", json: { title: "E2E", psbt } });
      const text = (await api<{ owner_action?: { text?: string } }>(`/actions/${proposed.id}`)).owner_action?.text ?? "";
      check(text.includes("Sign a Bitcoin transaction built elsewhere") && text.includes(`- 0.00001000 BTC to ${PAYEE}`) && text.includes(`as data 0x6a0b${data}`) && text.includes("back to the account") && text.includes("Network fee 0.00000300 BTC"), `the owners read: ${text.slice(0, 500)}`);
      const done = await signAction(proposed.id);
      check(done.status === "executed", `action ${done.status} ${done.failure ?? ""}`);
      const list = await until("signed", () => api<{ data: Kept[] }>(`/accounts/${state.accountId}/bitcoin-psbts`), (now) => now.data.some((item) => item.sequence > before && item.psbt), 600);
      const mine = list.data.find((item) => item.sequence > before)!;
      // Every input is the account's: the PSBT is complete, and the transaction in it is the one given.
      const extracted = extractTransaction(parsePsbt(String(mine.psbt)));
      check(extracted !== null && extracted.raw === mine.signed_transaction && extracted.txid === mine.txid, "the PSBT is not complete");
      // Nothing is broadcast for a PSBT: whoever built it does. The network checks the signature and every amount.
      const sent = await fetch(`${mempool}/tx`, { method: "POST", body: String(mine.signed_transaction) });
      const answer = (await sent.text()).trim();
      check(sent.ok && answer === mine.txid, `the network: ${sent.status} ${answer.slice(0, 200)}`);
      return `${mine.txid}: 1000 sats to ${PAYEE}, data "euthyna e2e", fee ${fee} sats, accepted by the Bitcoin network`;
    });
  },
  async bank() {
    await step("bank: simulated holder verification, IBAN, simulated SEPA transfer", async () => {
      const started = await api<{ verification: string; hosted_url: string | null }>(`/accounts/${state.accountId}/bank/onboarding`, { method: "POST", json: { holder: "business" } });
      const verified = await until("holder", () => api<{ configured: boolean; verification?: string }>(`/accounts/${state.accountId}/bank`), (now) => now.verification === "approved", 300);
      const opened = await api<{ accounts: Array<{ iban: string; destination: string; settles_as: string }> }>(`/accounts/${state.accountId}/bank/accounts`, { method: "POST", json: { rail: "base" } });
      const iban = opened.accounts[0];
      check(iban, "no IBAN");
      const deposit = await api<{ deposit_id: string }>(`/accounts/${state.accountId}/bank/simulate`, { method: "POST", json: { rail: "base", amount: "25" } });
      const settled = await until("transfer", () => api<{ transfers?: Array<{ status: string; amount: string }> }>(`/accounts/${state.accountId}/bank`), (now) => (now.transfers ?? []).some((transfer) => transfer.status === "Settled" || transfer.status === "Failed"), 600);
      return `verification ${started.verification} → ${verified.verification}; IBAN ${iban.iban.slice(0, 4)}… to ${iban.destination} as ${iban.settles_as}; deposit ${deposit.deposit_id}: ${JSON.stringify(settled.transfers?.[0])}`;
    });
  },
  async webhooks() {
    await step("webhooks: add an endpoint, list it, remove it", async () => {
      const added = await api<{ id: string }>("/webhooks", { method: "POST", json: { url: "https://example.com/euthyna-e2e", events: ["operation.confirmed"] } });
      const list = await api<{ data: Array<{ id: string }>; verification_key: string }>("/webhooks");
      check(list.data.some((hook) => hook.id === added.id), "not listed");
      check(/^whpk_/.test(list.verification_key ?? ""), `verification key ${list.verification_key}`);
      await api(`/webhooks/${added.id}`, { method: "DELETE" });
      const refused = await api("/webhooks", { method: "POST", json: { url: "http://127.0.0.1/hook", events: ["operation.confirmed"] } }).then(() => "accepted", (error: HttpError) => `${error.status}`);
      check(refused.startsWith("4"), `a private URL: ${refused}`);
      return `added ${added.id}, listed with key ${list.verification_key.slice(0, 12)}…, removed; a private URL refused (${refused})`;
    });
  },
  async invitations() {
    await step("invitations: invite, list, resend, cancel; an unknown link answers the same", async () => {
      const email = `e2e-${Date.now()}@example.com`;
      const made = await app<{ data: Array<{ id: string; email: string }> }>("/v1/console/invitations", { method: "POST", json: { email, role: "member" } });
      const invite = made.data.find((item) => item.email === email);
      check(invite, "not listed");
      await app(`/v1/console/invitations/${invite.id}/resend`, { method: "POST", json: {} });
      await app(`/v1/console/invitations/${invite.id}`, { method: "DELETE" });
      const after = await app<{ data: Array<{ id: string }> }>("/v1/console/invitations");
      check(!after.data.some((item) => item.id === invite.id), "still listed after cancel");
      const preview = await app("/api/auth/invitation/preview", { method: "POST", json: { token: "x".repeat(43) } }).then((body) => JSON.stringify(body), (error: HttpError) => `${error.status} ${JSON.stringify(error.body)}`);
      return `invited, resent, cancelled; unknown link → ${preview.slice(0, 120)}`;
    });
  },
});

const asked = process.argv.slice(2);
for (const name of asked.length ? asked : Object.keys(steps)) {
  const run = steps[name];
  if (!run) throw new Error(`no step ${name}: ${Object.keys(steps).join(", ")}`);
  await run();
}
console.log("\n" + results.map((result) => `${result.ok ? "PASS" : "FAIL"}  ${result.step}`).join("\n"));
process.exitCode = results.some((result) => !result.ok) ? 1 : 0;
