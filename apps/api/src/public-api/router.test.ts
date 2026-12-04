import { describe, expect, it } from "vitest";
import { base58Encode } from "@euthyna/sdk/solana";

import { MemoryRateLimiter } from "../rate-limit.js";
import { accountView, nearCodeHash, nearCodeHashReader, type AccountDirectory, type AccountView } from "./accounts.js";
import { ApiError } from "./errors.js";
import { once, requestHash, type IdempotencyStore, type StoredAnswer } from "./idempotency.js";
import { hashSecret, newSecret, type IntegratorKeyStore, type IntegratorKeyView, type NewKey } from "./keys.js";
import { resolveNetwork } from "./networks.js";
import { operationStatus, operationView, type OperationDirectory, type OperationView } from "./operations.js";
import type { RoleDirectory, RoleView } from "./roles.js";
import { publicApi, vaultVersionsView, type EvmTransactionInput } from "./router.js";

class MemoryKeys implements IntegratorKeyStore {
  rows: (IntegratorKeyView & { secretHash: string; revokedAt: Date | null })[] = [];
  async create(input: NewKey) {
    const secret = newSecret();
    const key: IntegratorKeyView = {
      id: `key-${this.rows.length + 1}`,
      organizationId: input.organizationId,
      name: input.name,
      prefix: secret.slice(0, 12),
      rights: input.rights,
      createdAt: new Date("2026-11-30T00:00:00Z"),
      expiresAt: new Date(Date.now() + input.expiresInDays * 86_400_000),
      lastUsedAt: null,
    };
    this.rows.push({ ...key, secretHash: hashSecret(secret), revokedAt: null });
    return { key, secret };
  }
  async verify(secret: string, now: Date) {
    const row = this.rows.find((r) => r.secretHash === hashSecret(secret));
    return row && !row.revokedAt && row.expiresAt > now ? row : null;
  }
  async list(organizationId: string) {
    return this.rows.filter((r) => r.organizationId === organizationId && !r.revokedAt);
  }
  async revoke(organizationId: string, id: string, now: Date) {
    const row = this.rows.find((r) => r.id === id && r.organizationId === organizationId && !r.revokedAt);
    if (row) row.revokedAt = now;
    return !!row;
  }
}

class MemoryIdempotency implements IdempotencyStore {
  kept = new Map<string, StoredAnswer>();
  async find(organizationId: string, key: string) {
    return this.kept.get(`${organizationId}/${key}`) ?? null;
  }
  async keep(organizationId: string, key: string, answer: StoredAnswer) {
    if (this.kept.has(`${organizationId}/${key}`)) return false;
    this.kept.set(`${organizationId}/${key}`, answer);
    return true;
  }
}

// The a1 account's Solana address: 32 bytes of 7.
const SOLANA_ADDRESS = base58Encode(new Uint8Array(32).fill(7));
const A1_WALLETS = [
  { network: "eip155:84532", chain_id: 84532, address: "0x2222222222222222222222222222222222222222" },
  { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", chain_id: null, address: SOLANA_ADDRESS },
  { network: "near:testnet", chain_id: null, address: "ab".repeat(32), label: "apps" },
];

const account = (id: string): AccountView =>
  accountView(
    {
      id,
      status: "active",
      baseChainId: 84532,
      daoAccountId: `${id}-dao.testnet`,
      vaultAccountId: `${id}-vault.testnet`,
      vaultWasmSha256: "1".repeat(64),
      createdAt: new Date("2026-11-01T00:00:00Z"),
      organization: { name: "Acme" },
    },
    "testnet",
    null,
    id === "a1" ? A1_WALLETS : null,
  );

class MemoryAccounts implements AccountDirectory {
  constructor(private readonly byOrg: Record<string, AccountView[]>) {}
  async list(organizationId: string, cursor: string | undefined, limit: number) {
    const all = this.byOrg[organizationId] ?? [];
    const start = cursor ? all.findIndex((a) => a.id === cursor) + 1 : 0;
    const page = all.slice(start, start + limit);
    return { data: page, next_cursor: start + limit < all.length ? (page.at(-1)?.id ?? null) : null };
  }
  async get(organizationId: string, id: string) {
    return (this.byOrg[organizationId] ?? []).find((a) => a.id === id) ?? null;
  }
}

const op = (id: string, state: string, organization = "acme"): OperationView & { org: string } => ({
  ...operationView(
    { opId: `0x${id}`, agentId: "agent-1", vaultAccountId: "a1-vault.testnet", reference: `ref-${id.slice(0, 4)}`, state, txHash: null, lastError: state === "Failed" ? "nonce too low" : null, createdAt: new Date(), updatedAt: new Date() },
    { id: "a1", baseChainId: 84532 },
    "testnet",
  ),
  org: organization,
});

class MemoryOperations implements OperationDirectory {
  rows = [op("aa".repeat(32), "Confirmed"), op("bb".repeat(32), "Failed"), op("cc".repeat(32), "Prepared", "other")];
  async list(organizationId: string) {
    return { data: this.rows.filter((row) => row.org === organizationId), next_cursor: null };
  }
  async get(organizationId: string, id: string) {
    return this.rows.find((row) => row.org === organizationId && row.id === id) ?? null;
  }
}

class MemoryWebhooks {
  hooks: { id: string; url: string; events: string[]; status: "active"; last_error: null; org: string }[] = [];
  verificationKey(organizationId: string) {
    return `whpk_${organizationId}`;
  }
  async list(organizationId: string) {
    return this.hooks.filter((hook) => hook.org === organizationId);
  }
  async create(organizationId: string, url: string, events: string[]) {
    const hook = { id: `wh-${this.hooks.length}`, url, events, status: "active" as const, last_error: null, org: organizationId };
    this.hooks.push(hook);
    return hook;
  }
  async remove(organizationId: string, id: string) {
    const before = this.hooks.length;
    this.hooks = this.hooks.filter((hook) => !(hook.id === id && hook.org === organizationId));
    return this.hooks.length < before;
  }
}

const ROLE: RoleView = {
  name: "payments",
  enabled: true,
  members: [],
  evm: [],
  solana: [],
  bitcoin: [],
  near: [],
  bank: null,
  near_calls: [],
  solana_programs: [],
  hyperliquid: null,
  evm_signatures: null,
  agent_co_signers: false,
  delay: null,
  co_sign: null,
  velocity: null,
  evm_fees: { gas_limit: "0", max_fee_per_gas: "0", max_priority_fee_per_gas: "0", max_total_fee: "0" },
  allowances: [],
};

class MemoryRoles implements RoleDirectory {
  async list(organizationId: string, accountId: string) {
    return organizationId === "acme" && accountId === "a1" ? [ROLE] : null;
  }
  async get(organizationId: string, accountId: string, role: string) {
    if (organizationId !== "acme" || accountId !== "a1") return "no_account" as const;
    return role === ROLE.name ? ROLE : null;
  }
}

class MemoryActions {
  created: { kind: string; summary: string; changes?: unknown[] | undefined; accountId: string }[] = [];
  async create(input: { organizationId: string; accountId: string; kind: string; summary: string; changes?: unknown[] }) {
    if (input.organizationId !== "acme" || input.accountId !== "a1") return null;
    this.created.push(input);
    return { id: `act-${this.created.length}`, kind: input.kind, status: "awaiting_signatures" } as never;
  }
  async get(organizationId: string, id: string) {
    return organizationId === "acme" && id === "act-1" ? ({ id, status: "awaiting_signatures" } as never) : null;
  }
  async list(organizationId: string, accountId: string) {
    return organizationId === "acme" && accountId === "a1" ? { data: [{ id: "act-1", status: "awaiting_signatures" } as never], unreadable: 0 } : null;
  }
  async ruleChanges(organizationId: string, accountId: string, limit: number) {
    if (organizationId !== "acme" || accountId !== "a1") return null;
    return { data: [{ id: "0102", kind: "Upgrade", state: "queued" as const, execute_after: "2026-12-01T00:00:00.000Z", action_id: null }].slice(0, limit), next_cursor: "3" };
  }
  signed: unknown[] = [];
  async sign(organizationId: string, id: string, ownerId: string, signed: unknown) {
    this.signed.push(signed);
    return organizationId === "acme" && id === "act-1" ? ({ id, signed_by: ownerId } as never) : null;
  }
  calls: { method: string; input: Record<string, unknown> }[] = [];
  private record(method: string, input: Record<string, unknown>) {
    if (input.organizationId !== "acme" || input.accountId !== "a1") return null;
    this.calls.push({ method, input });
    return { id: `act-${method}`, kind: method } as never;
  }
  async ownersOf(organizationId: string, accountId: string) {
    return organizationId === "acme" && accountId === "a1" ? { multisig: "dao.testnet", threshold: 2, owners: [] } : null;
  }
  async addOwner(input: Record<string, unknown>) {
    return this.record("addOwner", input);
  }
  async addSigner(input: Record<string, unknown>) {
    return this.record("addSigner", input);
  }
  async signerProofRequest(organizationId: string, accountId: string, signer: string) {
    if (organizationId !== "acme" || accountId !== "a1") return null;
    return { signer, challenge: "00".repeat(32), request: { kind: "solana_message" as const, text: "x" } };
  }
  async vetoRequest(organizationId: string, accountId: string, queueId: string, signer: string) {
    if (organizationId !== "acme" || accountId !== "a1") return null;
    this.calls.push({ method: "vetoRequest", input: { queueId, signer } });
    return { queue_id: queueId, expires_at_ns: "1", challenge: "00".repeat(32), request: { kind: "solana_message" as const, text: "x" } };
  }
  async humanVeto(input: Record<string, unknown>) {
    if (input.organizationId !== "acme" || input.accountId !== "a1") return null;
    this.calls.push({ method: "humanVeto", input });
    return { transaction: "t", queue_id: input.queueId as string, state: "vetoed" as const };
  }
  async removeOwner(input: Record<string, unknown>) {
    return this.record("removeOwner", input);
  }
  async setThreshold(input: Record<string, unknown>) {
    return this.record("setThreshold", input);
  }
  async setOwnerDelay(input: Record<string, unknown>) {
    return this.record("setOwnerDelay", input);
  }
  async recoveryOf(organizationId: string, accountId: string) {
    return organizationId === "acme" && accountId === "a1" ? { guardians: [], threshold: 0, delay_seconds: 0, nonce: 0, pending: null } : null;
  }
  async setRecovery(input: Record<string, unknown>) {
    return this.record("setRecovery", input);
  }
  async cancelRecovery(input: Record<string, unknown>) {
    return this.record("cancelRecovery", input);
  }
  async recoveryChallenge(organizationId: string, accountId: string, owners: unknown) {
    this.calls.push({ method: "recoveryChallenge", input: { owners } });
    return organizationId === "acme" && accountId === "a1" ? ({ challenge: "ab" } as never) : null;
  }
  async approveRecovery(input: Record<string, unknown>) {
    this.calls.push({ method: "approveRecovery", input });
    return input.accountId === "a1" ? ({ transaction: "tx" } as never) : null;
  }
  async emailGuardian(input: Record<string, unknown>) {
    this.calls.push({ method: "emailGuardian", input });
    return input.accountId === "a1" ? { identity: "11", salt: "22", domain: "gmail.com" } : null;
  }
  async emailGuardianStatus(organizationId: string, accountId: string) {
    this.calls.push({ method: "emailGuardianStatus", input: { organizationId, accountId } });
    return accountId === "a1" ? { to: "proof@recover.euthyna.io", subject: "euthyna guardian vault:a1.vault.testnet", contract: "recovery.testnet", proved: null } : null;
  }
  async moveToMultisig(input: Record<string, unknown>) {
    const action = this.record("moveToMultisig", input);
    return action && { stage: "adopt" as const, action };
  }
  async payees(organizationId: string, accountId: string) {
    return organizationId === "acme" && accountId === "a1" ? [{ address: "0x000000000000000000000000000000000000dEaD", label: "Supplier" }] : null;
  }
  async roleNames(organizationId: string, accountId: string) {
    return organizationId === "acme" && accountId === "a1" ? new Set(["payments", "ops-base", "ops-solana", "ops-ledger"]) : null;
  }
  async suspend(input: Record<string, unknown>) {
    return this.record("suspend", input);
  }
  async agentAccount(organizationId: string, accountId: string, agentId: string) {
    return organizationId === "acme" && accountId === "a1" && agentId === "ag-1" ? "agent-1.testnet" : null;
  }
}

class MemoryAgents {
  async list(organizationId: string, accountId: string) {
    return organizationId === "acme" && accountId === "a1" ? [] : null;
  }
  async create(organizationId: string, accountId: string, input: { name: string }) {
    return organizationId === "acme" && accountId === "a1" ? ({ id: "ag-9", name: input.name, agent_key: "secret-once" } as never) : null;
  }
}

class MemoryCreation {
  network = "testnet" as const;
  evmChains = [84532];
  made: unknown[] = [];
  async challenge() {
    return { challenge: "c".repeat(44), expires_at: "2026-11-30T00:10:00.000Z" };
  }
  async create(organizationId: string, keyId: string, input: unknown) {
    this.made.push({ organizationId, keyId, input });
    return { id: "acc-new", status: "creating", setup_action_id: null } as never;
  }
  async creationRequest(_organizationId: string, input: { signer: string }) {
    return { signer: input.signer, request: { kind: "solana_message" as const, text: "t" } } as never;
  }
}

const drafted: Array<{ vault: string; transactions: unknown[] }> = [];
const outdatedVaults = new Set<string>();
/** Vaults at version 15 (personal messages, several Solana signers). */
const version15Vaults = new Set<string>();
const version17Vaults = new Set<string>();
const version18Vaults = new Set<string>();
const version19Vaults = new Set<string>();
let bitcoinAddress = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
let builtRefusal = "";
let keptBuilt: unknown = null;
let builtSighashes: string[] = [];
let builtSignatures: Array<string | null> = [];
// Built and signed by @scure/btc-signer 2.4.1 (packages/sdk/src/psbt.test.ts): the account's key is 32 bytes of 7.
const PSBT_ACCOUNT = "tb1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j20l03x8";
const PSBT = {
  "unsigned": "cHNidP8BALwCAAAAAgGqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAAAAAD+////Aru7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7sDAAAAAP3///8DwNQBAAAAAAAiUSCaCfdxiS8b4ud6wwL/iNU6/clOOtefZqYGW880M3ihTQAAAAAAAAAADWoLaGVsbG8gd29ybGSYNAEAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZK9AEAAAABAR/wSQIAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZKAAEBH1DDAAAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkoAAAAA",
  "final": "cHNidP8BALwCAAAAAgGqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAAAAAD+////Aru7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7sDAAAAAP3///8DwNQBAAAAAAAiUSCaCfdxiS8b4ud6wwL/iNU6/clOOtefZqYGW880M3ihTQAAAAAAAAAADWoLaGVsbG8gd29ybGSYNAEAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZK9AEAAAABAR/wSQIAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZKAQhrAkcwRAIgI0d1EwU2TiALB8PwCcenPi/ibuhg7e4ehVRqrBZgAf4CIGD+78rZM5QdTNGgVcajKKpsksLt4bi/q98oHmrM2qCQASECmJwLdstWOXH9yb7zHsBsNWDzJJ1u6eXYPFdiVZbgX28AAQEfUMMAAAAAAAAWABSjxrHuSknZ8q87OAKXR0T7qSQWSgEIawJHMEQCIEP0d1O9QWORajUJ6PnhWv/vbuwsZ2Vi4MDvBAXmusyiAiAOXww3U3TONQ93HfVuuB4F+F7h4I0KwQSF34/1/LHEhgEhApicC3bLVjlx/cm+8x7AbDVg8ySdbunl2DxXYlWW4F9vAAAAAA==",
  "raw": "0200000000010201aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000feffffff02bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0300000000fdffffff03c0d40100000000002251209a09f771892f1be2e77ac302ff88d53afdc94e3ad79f66a6065bcf343378a14d00000000000000000d6a0b68656c6c6f20776f726c649834010000000000160014a3c6b1ee4a49d9f2af3b3802974744fba924164a0247304402202347751305364e200b07c3f009c7a73e2fe26ee860edee1e85546aac166001fe022060feefcad933941d4cd1a055c6a328aa6c92c2ede1b8bfabdf281e6accdaa090012102989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f02473044022043f47753bd4163916a3509e8f9e15affef6eec2c676562e0c0ef0405e6bacca202200e5f0c375374ce350f771df56eb81e05f85ee1e08d0ac10485df8ff5fcb1c486012102989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6ff4010000",
  "txid": "c3a0f8ca8ca3045e64d51b7cf25ce743ee8af4ecd0a7079c4b33b56e76e8a169",
  "sigs": [
    "304402202347751305364e200b07c3f009c7a73e2fe26ee860edee1e85546aac166001fe022060feefcad933941d4cd1a055c6a328aa6c92c2ede1b8bfabdf281e6accdaa09001",
    "3044022043f47753bd4163916a3509e8f9e15affef6eec2c676562e0c0ef0405e6bacca202200e5f0c375374ce350f771df56eb81e05f85ee1e08d0ac10485df8ff5fcb1c48601"
  ],
  "mixed": "cHNidP8BAOUCAAAAAwGqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAAAAAD+////A8zMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMwHAAAAAP////8Cu7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7uwMAAAAA/f///wPA1AEAAAAAACJRIJoJ93GJLxvi53rDAv+I1Tr9yU46159mpgZbzzQzeKFNAAAAAAAAAAANagtoZWxsbyB3b3JsZOAiAgAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkr0AQAAAAEBH/BJAgAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkoAAQEfcBEBAAAAAAAWABRnDKp55R147QxYO4n/OdnEm3GZ5wABAR9QwwAAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZKAAAAAA=="
};
const BTC_ADDRESS = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const bitcoinCoins = [{ txid: "11".repeat(32), vout: 1, value: 80_000, confirmed: true }, { txid: "22".repeat(32), vout: 0, value: 5_000, confirmed: false }];

async function setup() {
  const keys = new MemoryKeys();
  const creation = new MemoryCreation();
  const actions = new MemoryActions();
  const app = publicApi({
    keys,
    idempotency: new MemoryIdempotency(),
    accounts: new MemoryAccounts({ acme: [account("a1"), account("a2"), account("a3")], other: [account("o1")] }),
    operations: new MemoryOperations(),
    roles: new MemoryRoles(),
    agents: new MemoryAgents(),
    creation,
    actions,
    webhooks: new MemoryWebhooks(),
    transactionDrafts: async (vault: string, transactions: EvmTransactionInput[]) => {
      drafted.push({ vault, transactions });
      return { drafts: transactions.map((transaction) => ({ chainId: transaction.chainId, to: transaction.to as `0x${string}`, value: transaction.value ?? "0", data: (transaction.data ?? "0x") as `0x${string}`, gasLimit: "60000", maxFeePerGas: "2000000000", maxPriorityFeePerGas: "1000000" })), title: "Call 0x1111…1111 on Base Sepolia", details: [] };
    },
    ownerTransactionsSupported: async (vault: string) => !outdatedVaults.has(vault),
    vaultView: async <T,>(vault: string, method: string, args?: Record<string, unknown>) => {
      if (method === "get_typed_data_min_prices" && version15Vaults.has(vault)) return [] as T;
      if (method === "get_bitcoin_permissions") return (version18Vaults.has(vault) ? [] : null) as T | null;
      if (!version17Vaults.has(vault)) return null;
      if (method === "get_bitcoin_address") return bitcoinAddress as T;
      // Version 19: the vault's own reading of a transaction built elsewhere, and what it keeps.
      if (method === "check_bitcoin_built") return (version19Vaults.has(vault) ? builtRefusal : null) as T | null;
      if (method === "get_owner_bitcoin_built") return (args?.sequence === 9 ? keptBuilt : null) as T | null;
      // The vault's own reading of an address: its script, or nothing.
      if (method === "bitcoin_script") return (String(args?.address).startsWith("tb1q") ? `0014${"ab".repeat(20)}` : null) as T | null;
      if (method === "list_owner_bitcoin_transactions" && keptBuilt) return [{ sequence: 9, state: "Signed", inputs: [{}, {}], outputs: [], fee: "0", sighashes: builtSighashes, signatures: builtSignatures, execute_after_ns: "1764586800000000000", expires_at_ns: "1764673200000000000", signed_transaction: null, txid: null }] as T;
      if (method === "list_owner_bitcoin_transactions") return [{ sequence: 3, state: "Signing", inputs: [{}, {}], outputs: [{ address: "tb1qpayee", value: "50000" }], fee: "141", signatures: ["c2ln", null], execute_after_ns: "1764586800000000000", expires_at_ns: "1764673200000000000", signed_transaction: null, txid: "cd".repeat(32) }] as T;
      return null;
    },
    bitcoin: {
      utxos: async () => bitcoinCoins,
      feeRate: async () => 2,
      broadcast: async () => "",
      status: async () => ({ known: false, confirmed: false }),
    },
    vaultVersions: async () => vaultVersionsView([
      { code_hash: "54n3Tt1xQbW3mRrW2y7zQ5Y8pX7c9Vd4eF2gH3jK4mN", size: 851_000, notes: "", published_at_ns: "1764500000000000000" },
      { code_hash: "CRXyDD3FY3ZeknZVCNpvLzJgM4sy6D5iJPkQC5RaUE9E", size: 1_148_180, notes: "audit fixes", published_at_ns: "1764586800000000000" },
    ]),
    limiter: new MemoryRateLimiter(1000, 60_000),
  });
  const admin = (await keys.create({ organizationId: "acme", name: "ci", rights: ["admin", "read"], expiresInDays: 30 })).secret;
  const reader = (await keys.create({ organizationId: "acme", name: "dash", rights: ["read"], expiresInDays: 30 })).secret;
  const call = (path: string, init: RequestInit & { key?: string } = {}) =>
    app.request(path, { ...init, headers: { ...(init.key ? { authorization: `Bearer ${init.key}` } : {}), ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });
  return { keys, call, admin, reader, actions, creation };
}

const ROLE_BODY = JSON.stringify({ evm: [], evm_fees: { gas_limit: "1", max_fee_per_gas: "1", max_priority_fee_per_gas: "1", max_total_fee: "1" } });

/** BIP-143's digest for the first input of PSBT.unsigned (version 2, lock time 500), computed here from its fields. */
async function firstDigest(): Promise<string> {
  const { createHash } = await import("node:crypto");
  const sha256d = (bytes: Buffer) => createHash("sha256").update(createHash("sha256").update(bytes).digest()).digest();
  const le8 = (value: bigint | number) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value)); return out; };
  const le4 = (value: number) => { const out = Buffer.alloc(4); out.writeUInt32LE(value); return out; };
  const point = (txid: string, vout: number) => Buffer.concat([Buffer.from(txid, "hex").reverse(), le4(vout)]);
  const points = [point(`${"aa".repeat(31)}01`, 0), point(`${"bb".repeat(31)}02`, 3)];
  const keyHash = Buffer.from("a3c6b1ee4a49d9f2af3b3802974744fba924164a", "hex");
  const out = (value: number, script: string) => Buffer.concat([le8(value), Buffer.from([script.length / 2]), Buffer.from(script, "hex")]);
  const outputs = Buffer.concat([out(120_000, "51209a09f771892f1be2e77ac302ff88d53afdc94e3ad79f66a6065bcf343378a14d"), out(0, "6a0b68656c6c6f20776f726c64"), out(79_000, `0014${keyHash.toString("hex")}`)]);
  return sha256d(Buffer.concat([
    le4(2), sha256d(Buffer.concat(points)), sha256d(Buffer.concat([le4(0xfffffffe), le4(0xfffffffd)])), points[0]!,
    Buffer.from("1976a914", "hex"), keyHash, Buffer.from("88ac", "hex"), le8(150_000), le4(0xfffffffe), sha256d(outputs), le4(500), le4(1),
  ])).toString("hex");
}

describe("public API v1", () => {
  it("asks the owners to decide a role, once per Idempotency-Key", async () => {
    const { call, admin, reader, actions } = await setup();
    const put = (key: string, idem?: string, body = ROLE_BODY, path = "/accounts/a1/roles/payments") =>
      call(path, { method: "PUT", key, body, headers: idem ? { "idempotency-key": idem } : {} });
    expect((await put(reader, "idem-0001")).status).toBe(403);
    const missing = await put(admin);
    expect(missing.status).toBe(400);
    expect((await missing.json()).error.code).toBe("idempotency_key_required");
    const first = await put(admin, "idem-0001");
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({ id: "act-1", kind: "role.put" });
    const again = await put(admin, "idem-0001");
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(actions.created).toHaveLength(1);
    expect(actions.created[0]!.changes!.map((change) => Object.keys(change as object)[0])).toEqual(["SetRole", "SetSolanaPermissions", "SetNearPermissions"]);
    expect((await put(admin, "idem-0001", JSON.stringify({ evm: [] }))).status).toBe(409);
    expect((await put(admin, "idem-0002", JSON.stringify({ evm: [], guard_required: true }))).status).toBe(400);
    expect((await put(admin, "idem-0003", ROLE_BODY, "/accounts/a1/roles/Bad%20Name")).status).toBe(400);
    expect((await put(admin, "idem-0004", ROLE_BODY, "/accounts/a1/roles/__dao__")).status).toBe(400);
    expect((await put(admin, "idem-0005", ROLE_BODY, "/accounts/a9/roles/payments")).status).toBe(404);

    const removed = await call("/accounts/a1/roles/payments", { method: "DELETE", key: admin, headers: { "idempotency-key": "idem-0006" } });
    expect(removed.status).toBe(202);
    expect(actions.created.at(-1)).toMatchObject({ kind: "role.delete", changes: [{ RemoveRole: { role: "payments" } }] });
  });

  it("grants and revokes an agent's role through the owners", async () => {
    const { call, admin, actions } = await setup();
    const granted = await call("/accounts/a1/agents/ag-1/memberships/payments", { method: "PUT", key: admin, headers: { "idempotency-key": "grant-0001" } });
    expect(granted.status).toBe(202);
    expect(actions.created.at(-1)?.changes).toEqual([{ GrantMembership: { role: "payments", member: "agent-1.testnet", kind: "Agent", starts_at_ns: "0", ends_at_ns: null, max_uses: null } }]);
    const revoked = await call("/accounts/a1/agents/ag-1/memberships/payments", { method: "DELETE", key: admin, headers: { "idempotency-key": "revoke-001" } });
    expect(revoked.status).toBe(202);
    expect(actions.created.at(-1)?.changes).toEqual([{ RevokeMembership: { role: "payments", member: "agent-1.testnet" } }]);
    expect((await call("/accounts/a1/agents/nobody/memberships/payments", { method: "PUT", key: admin, headers: { "idempotency-key": "grant-0002" } })).status).toBe(404);
  });

  it("grants and revokes a kit's profile as each of its roles", async () => {
    const { call, admin, actions } = await setup();
    const granted = await call("/accounts/a1/agents/ag-1/memberships/ops", { method: "PUT", key: admin, body: JSON.stringify({ max_uses: 3 }), headers: { "idempotency-key": "grant-prof1" } });
    expect(granted.status).toBe(202);
    // ops-ledger is not a kit's role: not part of the profile.
    expect(actions.created.at(-1)).toMatchObject({
      summary: "Give agent-1.testnet the profile ops (ops-base, ops-solana)",
      changes: [{ GrantMembership: { role: "ops-base", max_uses: 3 } }, { GrantMembership: { role: "ops-solana", max_uses: 3 } }],
    });
    await call("/accounts/a1/agents/ag-1/memberships/ops", { method: "DELETE", key: admin, headers: { "idempotency-key": "revoke-prof" } });
    expect(actions.created.at(-1)?.changes).toEqual([{ RevokeMembership: { role: "ops-base", member: "agent-1.testnet" } }, { RevokeMembership: { role: "ops-solana", member: "agent-1.testnet" } }]);
  });

  it("serves the protocol registry of its network, or all of it", async () => {
    const { call, reader } = await setup();
    const own = (await (await call("/protocols", { key: reader })).json()) as { data: unknown[] };
    expect(own.data).toEqual([]);
    const all = (await (await call("/protocols?network=all", { key: reader })).json()) as { data: Array<{ id: string; chains: string[] }> };
    expect(all.data.map((entry) => entry.id)).toEqual(expect.arrayContaining(["aave-v3", "lido", "jito", "meta-pool"]));
    expect(all.data.find((entry) => entry.id === "jito")!.chains).toEqual(["solana:mainnet"]);
    expect((await call("/protocols?network=mainnet", { key: reader })).status).toBe(400);
    expect((await call("/protocols")).status).toBe(401);
  });

  it("proposes a dApp's EVM transaction from the account's wallet, for the owners to sign", async () => {
    const { call, admin, reader, actions } = await setup();
    drafted.length = 0;
    const send = (key: string, idem: string, body: unknown) => call("/accounts/a1/transactions", { method: "POST", key, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const transaction = { network: "eip155:84532", to: "0x1111111111111111111111111111111111111111", value: "0x10", data: "0xa9059cbb" };
    expect((await send(reader, "tx-000001", { transactions: [transaction] })).status).toBe(403);
    expect((await send(admin, "tx-000002", { transactions: [{ ...transaction, network: "solana:x" }] })).status).toBe(400);
    expect((await send(admin, "tx-000003", { transactions: [{ ...transaction, data: "0xabc" }] })).status).toBe(400);
    const made = await send(admin, "tx-000004", { transactions: [transaction], title: "Uniswap" });
    expect(made.status).toBe(202);
    expect(drafted.at(-1)).toMatchObject({ transactions: [{ chainId: 84532, to: transaction.to, value: "16", data: "0xa9059cbb" }] });
    expect(actions.created.at(-1)).toMatchObject({ kind: "account.transactions", summary: "Uniswap: Call 0x1111…1111 on Base Sepolia", calls: [{ method: "submit_transactions", transactions: [{ chainId: 84532, value: "16" }] }] });
    expect((await call("/accounts/zz/transactions", { method: "POST", key: admin, body: JSON.stringify({ transactions: [transaction] }), headers: { "idempotency-key": "tx-000005" } })).status).toBe(404);
    // The chain by its name, as everywhere else in the API; a chain that is not an EVM one is refused.
    expect((await send(admin, "tx-000006", { transactions: [{ ...transaction, network: "base" }] })).status).toBe(202);
    expect(drafted.at(-1)).toMatchObject({ transactions: [{ chainId: 84532 }] });
    expect((await send(admin, "tx-000007", { transactions: [{ ...transaction, network: "solana" }] })).status).toBe(400);
  });

  it("proposes a dApp's Solana transaction, paid and signed by the account's Solana address alone", async () => {
    const { call, admin, actions } = await setup();
    const send = (idem: string, body: unknown) => call("/accounts/a1/solana-transactions", { method: "POST", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const message = (payer: Uint8Array, signers = 1) => Uint8Array.from([
      signers, 0, 1, 3, ...payer, ...new Uint8Array(32).fill(8), ...new Uint8Array(32), ...new Uint8Array(32).fill(9),
      1, 2, 2, 0, 1, 12, 2, 0, 0, 0, 0xe8, 0x03, 0, 0, 0, 0, 0, 0,
    ]);
    // As wallets get it: one empty signature, then the message.
    const wire = (bytes: Uint8Array) => Buffer.from([1, ...new Uint8Array(64), ...bytes]).toString("base64");
    const own = message(new Uint8Array(32).fill(7));
    const made = await send("sol-000001", { transactions: [{ transaction: wire(own) }], title: "Jupiter" });
    expect(made.status).toBe(202);
    expect(actions.created.at(-1)).toMatchObject({
      kind: "account.solana_transactions",
      summary: "Jupiter: Send a transaction from the account's Solana address",
      calls: [{ method: "submit_solana_transactions", messages: [Buffer.from(own).toString("base64")] }],
    });
    const other = await send("sol-000002", { transactions: [{ transaction: wire(message(new Uint8Array(32).fill(5))) }] });
    expect(other.status).toBe(400);
    expect(((await other.json()) as { error: { message: string } }).error.message).toContain("fee payer");
    // Several signers: the account must be one of them, and the vault at version 15.
    const several = (payer: number) => Buffer.from([2, ...new Uint8Array(128), ...message(new Uint8Array(32).fill(payer), 2)]).toString("base64");
    const outdated = await send("sol-000003", { transactions: [{ transaction: several(7) }] });
    expect(outdated.status).toBe(409);
    expect(((await outdated.json()) as { error: { code: string } }).error.code).toBe("vault_outdated");
    const stranger = await send("sol-000005", { transactions: [{ transaction: several(5) }] });
    expect(stranger.status).toBe(400);
    expect(((await stranger.json()) as { error: { message: string } }).error.message).toContain("one of its signers");
    expect((await send("sol-000004", { transactions: [{ transaction: "AAAA" }] })).status).toBe(400);
  });

  it("proposes a dApp's NEAR calls from the account's NEAR address for apps", async () => {
    const { call, admin, actions } = await setup();
    const send = (account: string, idem: string, body: unknown) => call(`/accounts/${account}/near-transactions`, { method: "POST", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const transaction = {
      receiver_id: "wrap.testnet",
      actions: [
        { type: "FunctionCall", method_name: "near_deposit", args: btoa("{}"), gas: "30000000000000", deposit: "1000000000000000000000000" },
        { type: "Transfer", deposit: "1" },
      ],
    };
    const made = await send("a1", "near-00001", { transactions: [transaction] });
    expect(made.status).toBe(202);
    expect(actions.created.at(-1)).toMatchObject({
      kind: "account.near_transactions",
      summary: "Send a transaction from the account's NEAR address",
      calls: [{ method: "submit_near_transactions", transactions: [{ receiverId: "wrap.testnet", actions: [{ type: "FunctionCall", methodName: "near_deposit" }, { type: "Transfer", deposit: "1" }] }] }],
    });
    // Only calls and transfers; within NEAR's gas.
    expect((await send("a1", "near-00002", { transactions: [{ ...transaction, actions: [{ type: "AddKey" }] }] })).status).toBe(400);
    const heavy = { type: "FunctionCall", method_name: "m", args: "", gas: "200000000000000", deposit: "0" };
    expect((await send("a1", "near-00003", { transactions: [{ ...transaction, actions: [heavy, heavy] }] })).status).toBe(400);
    // An account without its NEAR address for apps yet.
    expect((await send("a2", "near-00004", { transactions: [transaction] })).status).toBe(409);
    // A vault from before these methods: the owners would sign for nothing.
    outdatedVaults.add("a1-vault.testnet");
    try {
      const old = await send("a1", "near-00005", { transactions: [transaction] });
      expect(old.status).toBe(409);
      expect(((await old.json()) as { error: { code: string } }).error.code).toBe("vault_outdated");
      expect((await call("/accounts/a1/wallets", { method: "POST", key: admin, body: JSON.stringify({ network: "near" }), headers: { "idempotency-key": "wal-000009" } })).status).toBe(409);
    } finally {
      outdatedVaults.clear();
    }
  });

  it("proposes a dApp's EIP-712 message, refuses what must be refused", async () => {
    const { call, admin, actions } = await setup();
    const send = (idem: string, body: unknown) => call("/accounts/a1/typed-data", { method: "POST", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const order = (receiver: string) => ({
      domain: { name: "Gnosis Protocol", version: "v2", chainId: 84532, verifyingContract: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41" },
      types: { Order: [{ name: "sellToken", type: "address" }, { name: "buyToken", type: "address" }, { name: "receiver", type: "address" }, { name: "sellAmount", type: "uint256" }, { name: "buyAmount", type: "uint256" }, { name: "validTo", type: "uint32" }, { name: "appData", type: "bytes32" }, { name: "feeAmount", type: "uint256" }, { name: "kind", type: "string" }, { name: "partiallyFillable", type: "bool" }, { name: "sellTokenBalance", type: "string" }, { name: "buyTokenBalance", type: "string" }] },
      primaryType: "Order",
      message: { sellToken: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", buyToken: "0x4200000000000000000000000000000000000006", receiver, sellAmount: "1000000", buyAmount: "1", validTo: Math.floor(Date.now() / 1000) + 600, appData: `0x${"00".repeat(32)}`, feeAmount: "0", kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20" },
    });
    const made = await send("712-000001", { typed_data: JSON.stringify(order("0x0000000000000000000000000000000000000000")), title: "CoW Swap" });
    expect(made.status).toBe(202);
    const created = actions.created.at(-1) as unknown as { kind: string; summary: string; calls: Array<{ method: string; messages: Array<{ chainId: number; domainSeparator: string; structHash: string }> }> };
    expect(created.kind).toBe("account.typed_data");
    expect(created.summary).toContain("CoW Swap: CoW Swap: sell 1000000");
    expect(created.calls[0]!.method).toBe("submit_typed_data");
    expect(created.calls[0]!.messages[0]!.chainId).toBe(84532);
    expect(Buffer.from(created.calls[0]!.messages[0]!.domainSeparator, "base64")).toHaveLength(32);
    const elsewhere = await send("712-000002", { typed_data: order("0x000000000000000000000000000000000000dEaD") });
    expect(elsewhere.status).toBe(400);
    expect(((await elsewhere.json()) as { error: { message: string } }).error.message).toContain("another address");
    outdatedVaults.add("a1-vault.testnet");
    try {
      expect((await send("712-000003", { typed_data: order("0x0000000000000000000000000000000000000000") })).status).toBe(409);
    } finally {
      outdatedVaults.clear();
    }
  });

  it("proposes a dApp's personal_sign message on a vault at version 15, and several Solana signers", async () => {
    const { call, admin, actions } = await setup();
    const send = (idem: string, body: unknown, account = "a1") => call(`/accounts/${account}/personal-messages`, { method: "POST", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const old = await send("191-000001", { message: "Sign in to example.com" });
    expect(old.status).toBe(409);
    expect(((await old.json()) as { error: { code: string } }).error.code).toBe("vault_outdated");
    version15Vaults.add("a1-vault.testnet");
    try {
      const made = await send("191-000002", { message: "Sign in to example.com\nNonce: 1", title: "Example" });
      expect(made.status).toBe(202);
      expect(actions.created.at(-1)).toMatchObject({
        kind: "account.personal_message",
        summary: "Example: Sign a message with the account's address (Sign in to example.com…)",
        calls: [{ method: "submit_personal_messages", messages: [{ chain_id: 84532, message: Buffer.from("Sign in to example.com\nNonce: 1").toString("base64") }] }],
      });
      // Hex is bytes, as wallets read `personal_sign`.
      expect((await send("191-000003", { message: "0x6869" })).status).toBe(202);
      expect(actions.created.at(-1)).toMatchObject({ calls: [{ messages: [{ message: Buffer.from("hi").toString("base64") }] }] });
      expect((await send("191-000004", { message: "hi", chain_id: 1 })).status).toBe(400);
      expect((await send("191-000005", { message: "x".repeat(4097) })).status).toBe(400);
      expect((await send("191-000006", { message: "" })).status).toBe(400);
      // A Solana transaction the account co-signs.
      const key = (byte: number) => new Uint8Array(32).fill(byte);
      const message = Uint8Array.from([2, 0, 1, 4, ...key(5), ...key(7), ...key(8), ...new Uint8Array(32), ...key(9), 1, 3, 2, 0, 2, 12, 2, 0, 0, 0, 0xe8, 0x03, 0, 0, 0, 0, 0, 0]);
      const co = await call("/accounts/a1/solana-transactions", { method: "POST", key: admin, body: JSON.stringify({ transactions: [{ transaction: Buffer.from([2, ...new Uint8Array(128), ...message]).toString("base64") }] }), headers: { "idempotency-key": "sol-000010" } });
      expect(co.status).toBe(202);
      expect(actions.created.at(-1)).toMatchObject({ calls: [{ method: "submit_solana_transactions", messages: [Buffer.from(message).toString("base64")] }] });
    } finally {
      version15Vaults.clear();
    }
  });

  it("reads the account's Bitcoin address and proposes a send from its confirmed coins", async () => {
    const { call, admin, reader, actions } = await setup();
    const send = (idem: string, body: unknown) => call("/accounts/a1/bitcoin-transactions", { method: "POST", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const old = await call("/accounts/a1/bitcoin", { key: reader });
    expect(old.status).toBe(409);
    expect(((await old.json()) as { error: { code: string } }).error.code).toBe("vault_outdated");
    version17Vaults.add("a1-vault.testnet");
    try {
      const read = await call("/accounts/a1/bitcoin", { key: reader });
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({ network: "bitcoin-testnet4", address: BTC_ADDRESS, balance_sats: "80000", unconfirmed_sats: "5000", coins: 2 });
      const made = await send("btc-000001", { payments: [{ to: "tb1qpayee0000000", amount_sats: "50000" }], title: "Supplier" });
      expect(made.status).toBe(202);
      const created = actions.created.at(-1) as unknown as { kind: string; summary: string; calls: Array<{ method: string; transactions: Array<{ chain_id: number; inputs: Array<{ txid: string; vout: number; value: string }>; outputs: Array<{ address: string; value: string }> }> }> };
      expect(created.kind).toBe("account.bitcoin_transaction");
      expect(created.summary).toContain("Supplier: Send 0.00050000 BTC to tb1qpayee0000000");
      const tx = created.calls[0]!.transactions[0]!;
      expect(created.calls[0]!.method).toBe("submit_bitcoin_transactions");
      // Only the confirmed coin is spent; the change comes back to the account; the rest is the fee.
      expect(tx.inputs).toEqual([{ txid: "11".repeat(32), vout: 1, value: "80000" }]);
      expect(tx.outputs[0]).toEqual({ address: "tb1qpayee0000000", value: "50000" });
      expect(tx.outputs[1]!.address).toBe(BTC_ADDRESS);
      const fee = 80_000 - 50_000 - Number(tx.outputs[1]!.value);
      expect(fee).toBeGreaterThan(0);
      expect(fee).toBeLessThan(1_000);
      // More than the confirmed coins hold, an address of another network, an amount under the minimum.
      const short = await send("btc-000002", { payments: [{ to: "tb1qpayee0000000", amount_sats: "80000" }] });
      expect(short.status).toBe(409);
      expect(((await short.json()) as { error: { code: string } }).error.code).toBe("insufficient_funds");
      expect((await send("btc-000003", { payments: [{ to: "bc1qpayee0000000", amount_sats: "50000" }] })).status).toBe(400);
      expect((await send("btc-000004", { payments: [{ to: "tb1qpayee0000000", amount_sats: "293" }] })).status).toBe(400);
      expect((await send("btc-000005", { payments: [] })).status).toBe(400);
      // A reader proposes nothing.
      expect((await call("/accounts/a1/bitcoin-transactions", { method: "POST", key: reader, body: JSON.stringify({ payments: [{ to: "tb1qpayee0000000", amount_sats: "50000" }] }), headers: { "idempotency-key": "btc-000006" } })).status).toBe(403);
      const list = await call("/accounts/a1/bitcoin-transactions", { key: reader });
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ data: [{ sequence: 3, state: "signing", built: false, outputs: [{ address: "tb1qpayee", value: "50000" }], fee_sats: "141", inputs: 2, inputs_signed: 1, txid: "cd".repeat(32), signed_transaction: null, execute_after: "2025-12-01T11:00:00.000Z", expires_at: "2025-12-02T11:00:00.000Z" }], next_cursor: null });
    } finally {
      version17Vaults.clear();
    }
  });

  it("lets a role pay in bitcoin and has the Bitcoin address sign a message, on a vault at version 18", async () => {
    const { call, admin, actions } = await setup();
    const put = (idem: string, body: unknown) => call("/accounts/a1/roles/btc-payouts/blocks", { method: "PUT", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const block = (address: string) => ({ kind: "bitcoin-transfer", recipients: [{ address, label: "Supplier" }], budget: { amount: "0.01", periodDays: 7 }, maxFee: "0.00003" });
    const sign = (idem: string, body: unknown) => call("/accounts/a1/bitcoin-messages", { method: "POST", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const old = await put("btc-r-000001", { blocks: [block("tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh")] });
    expect(old.status).toBe(409);
    expect(((await old.json()) as { error: { code: string } }).error.code).toBe("vault_outdated");
    version17Vaults.add("a1-vault.testnet");
    try {
      // Version 17 has the address, not the messages.
      expect((await sign("btc-m-000001", { message: "Proof of address" })).status).toBe(409);
      version18Vaults.add("a1-vault.testnet");
      const made = await put("btc-r-000002", { blocks: [block("tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh")] });
      expect(made.status).toBe(202);
      const changes = (actions.created.at(-1) as unknown as { changes: Array<Record<string, { role: string; permissions: unknown[] }>> }).changes;
      expect(changes.find((change) => "SetBitcoinPermissions" in change)?.SetBitcoinPermissions).toMatchObject({ role: "btc-payouts", permissions: [{ recipients: ["tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh"], max_fee: "3000" }] });
      // A mainnet address on a test network would never be paid: refused when the role is written.
      const other = await put("btc-r-000003", { blocks: [block("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4")] });
      expect(other.status).toBe(400);
      expect(((await other.json()) as { error: { message: string } }).error.message).toContain("testnet4");
      expect((await put("btc-r-000004", { blocks: [{ ...block("tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh"), maxFee: "0.02" }] })).status).toBe(400);
      const signed = await sign("btc-m-000002", { message: "Proof of address\nfor Acme", title: "Exchange" });
      expect(signed.status).toBe(202);
      expect(actions.created.at(-1)).toMatchObject({
        kind: "account.bitcoin_message",
        summary: `Exchange: Sign a message with the Bitcoin address ${BTC_ADDRESS} (Proof of address for Acme)`,
        calls: [{ method: "submit_bitcoin_messages", messages: [{ chain_id: 84532, message: Buffer.from("Proof of address\nfor Acme").toString("base64") }] }],
      });
      expect((await sign("btc-m-000003", { message: "" })).status).toBe(400);
    } finally {
      version17Vaults.clear();
      version18Vaults.clear();
    }
  });

  it("has the owners sign a PSBT's transaction, and gives the PSBT back with the account's inputs final", async () => {
    const { call, admin, reader, actions } = await setup();
    const post = (idem: string, body: unknown) => call("/accounts/a1/bitcoin-psbts", { method: "POST", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    version17Vaults.add("a1-vault.testnet");
    bitcoinAddress = PSBT_ACCOUNT;
    try {
      // A vault before version 19 does not know it.
      const old = await post("psbt-000001", { psbt: PSBT.unsigned });
      expect(old.status).toBe(409);
      version19Vaults.add("a1-vault.testnet");
      const made = await post("psbt-000002", { psbt: PSBT.unsigned, title: "Sale" });
      expect(made.status).toBe(202);
      const created = actions.created.at(-1) as unknown as { kind: string; summary: string; calls: Array<{ method: string; transactions: Array<{ account: string; locktime: number; inputs: Array<{ value: string | null }>; outputs: Array<{ address: string | null; script: string | null; value: string }> }> }> };
      expect(created.kind).toBe("account.bitcoin_psbt");
      expect(created.summary).toBe("Sale: Sign a Bitcoin transaction built elsewhere (3 outputs; spends 2 coins of the account worth 0.00200000 BTC)");
      const transaction = created.calls[0]!.transactions[0]!;
      expect(created.calls[0]!.method).toBe("submit_bitcoin_built_transactions");
      expect(transaction).toMatchObject({ account: PSBT_ACCOUNT, locktime: 500 });
      expect(transaction.inputs.map((input) => input.value)).toEqual(["150000", "50000"]);
      expect(transaction.outputs[1]).toEqual({ address: null, script: "6a0b68656c6c6f20776f726c64", value: "0" });
      // With another party's input, only the account's two carry an amount.
      expect((await post("psbt-000003", { psbt: PSBT.mixed })).status).toBe(202);
      expect((actions.created.at(-1) as unknown as typeof created).calls[0]!.transactions[0]!.inputs.map((input) => input.value)).toEqual(["150000", null, "50000"]);
      // Not a PSBT; one that spends nothing of this account; one the vault itself refuses.
      expect((await post("psbt-000004", { psbt: "A".repeat(40) })).status).toBe(400);
      bitcoinAddress = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
      const foreign = await post("psbt-000005", { psbt: PSBT.unsigned });
      expect(foreign.status).toBe(400);
      expect(((await foreign.json()) as { error: { message: string } }).error.message).toContain("none of the account's coins");
      bitcoinAddress = PSBT_ACCOUNT;
      builtRefusal = "ERR_BITCOIN_FEE";
      const refused = await post("psbt-000006", { psbt: PSBT.unsigned });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: { message: string } }).error.message).toContain("ERR_BITCOIN_FEE");
      builtRefusal = "";
      expect((await call("/accounts/a1/bitcoin-psbts", { method: "POST", key: reader, body: JSON.stringify({ psbt: PSBT.unsigned }), headers: { "idempotency-key": "psbt-000007" } })).status).toBe(403);

      // Signed: the PSBT comes back with the account's inputs final. Every input is the
      // account's here, so it is the whole transaction: scure's own final PSBT and bytes.
      keptBuilt = transaction;
      builtSignatures = PSBT.sigs.map((signature) => Buffer.from(signature, "hex").toString("base64"));
      // What the vault had signed for its first input: the digest scure's signature is over.
      builtSighashes = [Buffer.from(await firstDigest(), "hex").toString("base64"), ""];
      const list = await call("/accounts/a1/bitcoin-psbts", { key: reader });
      expect(list.status).toBe(200);
      const page = (await list.json()) as { data: Array<Record<string, unknown>>; next_cursor: string | null };
      expect(page.data).toHaveLength(1);
      expect(page.data[0]).toMatchObject({ sequence: 9, state: "signed", inputs: 2, inputs_signed: 2, psbt: PSBT.final, signed_transaction: PSBT.raw, txid: PSBT.txid });
      expect(String(page.data[0]!.text)).toContain("Network fee 0.00001000 BTC");
      // And the transactions list says it is one built elsewhere.
      const all = (await (await call("/accounts/a1/bitcoin-transactions", { key: reader })).json()) as { data: Array<{ built: boolean; outputs: unknown[] }> };
      expect(all.data[0]).toMatchObject({ built: true, outputs: [] });
    } finally {
      version17Vaults.clear();
      version19Vaults.clear();
      bitcoinAddress = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
      keptBuilt = null;
    }
  });

  it("asks for the account's NEAR address for apps", async () => {
    const { call, admin, actions } = await setup();
    const made = await call("/accounts/a1/wallets", { method: "POST", key: admin, body: JSON.stringify({ network: "near" }), headers: { "idempotency-key": "wal-000001" } });
    expect(made.status).toBe(202);
    expect(actions.created.at(-1)).toMatchObject({ kind: "wallet.request", calls: [{ method: "request_near_wallet" }] });
  });

  it("reads an account's wallets and its rule changes", async () => {
    const { call, reader } = await setup();
    const wallets = await call("/accounts/a1/wallets", { key: reader });
    expect(wallets.status).toBe(200);
    const whole = (await (await call("/accounts/a1", { key: reader })).json()) as { wallets: unknown[] };
    expect(await wallets.json()).toEqual({ data: whole.wallets });
    expect((await call("/accounts/zz/wallets", { key: reader })).status).toBe(404);
    const rules = await call("/accounts/a1/rule-changes?limit=2", { key: reader });
    expect(rules.status).toBe(200);
    expect(await rules.json()).toEqual({ data: [{ id: "0102", kind: "Upgrade", state: "queued", execute_after: "2026-12-01T00:00:00.000Z", action_id: null }], next_cursor: "3" });
    expect((await call("/accounts/zz/rule-changes", { key: reader })).status).toBe(404);
  });

  it("asks the owners to move the vault to a published version, and only to one", async () => {
    const { call, admin, reader, actions } = await setup();
    const put = (key: string, idem: string, code_hash: string) => call("/accounts/a1/version", { method: "PUT", key, body: JSON.stringify({ code_hash }), headers: { "idempotency-key": idem } });
    expect((await put(reader, "up-00001", "CRXyDD3FY3ZeknZVCNpvLzJgM4sy6D5iJPkQC5RaUE9E")).status).toBe(403);
    const unknown = await put(admin, "up-00002", "11111111111111111111111111111111");
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error.code).toBe("unknown_version");
    const made = await put(admin, "up-00003", "CRXyDD3FY3ZeknZVCNpvLzJgM4sy6D5iJPkQC5RaUE9E");
    expect(made.status).toBe(202);
    expect(actions.created.at(-1)).toMatchObject({ kind: "account.upgrade", summary: "Move the account to vault version 2 (CRXyDD3F)", changes: [{ Upgrade: { code_hash: "CRXyDD3FY3ZeknZVCNpvLzJgM4sy6D5iJPkQC5RaUE9E" } }] });
  });

  it("lists the published vault versions, newest first and numbered", async () => {
    const keys = new MemoryKeys();
    const app = publicApi({
      keys,
      idempotency: new MemoryIdempotency(),
      accounts: new MemoryAccounts({ acme: [account("a1")] }),
      operations: new MemoryOperations(),
      vaultVersions: async () => vaultVersionsView([
        { code_hash: "54n3Tt1x", size: 851_000, notes: "", published_at_ns: "1764500000000000000" },
        { code_hash: "6HBBi1kx", size: 1_148_180, notes: "reproducible, from 0239018", published_at_ns: "1764586800000000000" },
      ]),
      limiter: new MemoryRateLimiter(1000, 60_000),
    });
    const reader = (await keys.create({ organizationId: "acme", name: "dash", rights: ["read"], expiresInDays: 30 })).secret;
    expect((await app.request("/vault-versions")).status).toBe(401);
    const answer = await app.request("/vault-versions", { headers: { authorization: `Bearer ${reader}` } });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({
      data: [
        { number: 2, code_hash: "6HBBi1kx", size: 1_148_180, notes: "reproducible, from 0239018", published_at: "2025-12-01T11:00:00.000Z" },
        { number: 1, code_hash: "54n3Tt1x", size: 851_000, notes: "", published_at: "2025-11-30T10:53:20.000Z" },
      ],
    });
  });

  it("lists the kits and applies one as a profile through the owners", async () => {
    const { call, admin, reader, actions } = await setup();
    const kits = (await (await call("/kits", { key: reader })).json()) as { data: { id: string; roles: { name: string }[]; parameters: { type: string } }[] };
    expect(kits.data.map((kit) => kit.id)).toEqual(["payments", "defi"]);
    expect(kits.data[0]!.parameters.type).toBe("object");
    const apply = (body: unknown, idem: string, kit = "payments") =>
      call(`/accounts/a1/kits/${kit}`, { method: "PUT", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const body = { profile: "ops", parameters: { budget: { amount: "500000000", period_seconds: 86_400 }, solana_recipients: [{ address: "3pDuzjXdq67CFqYLFTKtef8EFSRiGnkPQPb4TtVLyDMU", label: "Payroll" }] } };
    const applied = await apply(body, "kit-000001");
    expect(applied.status).toBe(202);
    expect(actions.created.at(-1)).toMatchObject({ kind: "kit.apply", summary: "Apply the kit Supplier payments as ops (ops-base, ops-solana)" });
    expect((await call("/accounts/a1/kits/payments", { method: "PUT", key: reader, body: JSON.stringify(body), headers: { "idempotency-key": "kit-000002" } })).status).toBe(403);
    expect((await apply(body, "kit-000003", "nope")).status).toBe(404);
    expect((await apply({ ...body, parameters: { budget: { amount: "0", period_seconds: 86_400 } } }, "kit-000004")).status).toBe(400);
    expect((await apply({ ...body, profile: "Bad" }, "kit-000005")).status).toBe(400);
    expect((await apply({ profile: "x".repeat(40), parameters: body.parameters }, "kit-000006")).status).toBe(400);
  });

  it("creates an account from its owners' proofs, and asks the owners for a wallet", async () => {
    const { call, admin, reader, creation, actions } = await setup();
    expect((await call("/accounts/creation-challenge", { method: "POST", key: reader })).status).toBe(403);
    expect(await (await call("/accounts/creation-challenge", { method: "POST", key: admin })).json()).toMatchObject({ challenge: expect.any(String) });
    const body = { name: "Acme", challenge: "c".repeat(44), owners: [{ kind: "wallet", address: "a.testnet", public_key: "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp", signature: "c2ln" }], networks: ["base"] };
    const made = await call("/accounts", { method: "POST", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": "acct-0001" } });
    expect(made.status).toBe(202);
    expect(creation.made).toHaveLength(1);
    expect((await call("/accounts", { method: "POST", key: admin, body: JSON.stringify({ ...body, owners: [{ ...body.owners[0], kind: "passkey" }] }), headers: { "idempotency-key": "acct-0002" } })).status).toBe(400);
    const wallet = await call("/accounts/a1/wallets", { method: "POST", key: admin, body: JSON.stringify({ network: "base" }), headers: { "idempotency-key": "wallet-001" } });
    expect(wallet.status).toBe(202);
    expect(actions.created.at(-1)).toMatchObject({ kind: "wallet.request" });
    expect((await call("/accounts/a1/wallets", { method: "POST", key: admin, body: JSON.stringify({ network: "polygon" }), headers: { "idempotency-key": "wallet-003" } })).status).toBe(400);
  });

  it("reads the payees and asks the owners to add or remove one", async () => {
    const { call, admin, reader, actions } = await setup();
    expect(await (await call("/accounts/a1/payees", { key: reader })).json()).toEqual({ data: [{ address: "0x000000000000000000000000000000000000dEaD", label: "Supplier" }] });
    const added = await call("/accounts/a1/payees", { method: "POST", key: admin, body: JSON.stringify({ address: "0x1111111111111111111111111111111111111111", label: "Acme supplies" }), headers: { "idempotency-key": "payee-0001" } });
    expect(added.status).toBe(202);
    expect(actions.created.at(-1)).toMatchObject({ kind: "payee.add", changes: [{ AddListAddresses: { list: "suppliers", entries: [{ address: new Array(20).fill(0x11), label: "Acme supplies" }] } }] });
    expect((await call("/accounts/a1/payees", { method: "POST", key: admin, body: JSON.stringify({ address: "0x11", label: "x" }), headers: { "idempotency-key": "payee-0002" } })).status).toBe(400);
    const removed = await call("/accounts/a1/payees/0x1111111111111111111111111111111111111111", { method: "DELETE", key: admin, headers: { "idempotency-key": "payee-0003" } });
    expect(removed.status).toBe(202);
    expect(actions.created.at(-1)).toMatchObject({ kind: "payee.remove", changes: [{ RemoveListAddress: { list: "suppliers", address: new Array(20).fill(0x11) } }] });
  });

  it("lists and creates agents; the agent key is never replayed", async () => {
    const { call, admin, reader } = await setup();
    expect(await (await call("/accounts/a1/agents", { key: reader })).json()).toEqual({ data: [] });
    const body = JSON.stringify({ name: "Buyer", public_key: "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp", role: "payments" });
    const make = () => call("/accounts/a1/agents", { method: "POST", key: admin, body, headers: { "idempotency-key": "agent-0001" } });
    const first = await make();
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ id: "ag-9", name: "Buyer", agent_key: "secret-once" });
    const replay = await make();
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual({ id: "ag-9", name: "Buyer", agent_key: null });
    expect((await call("/accounts/a1/agents", { method: "POST", key: reader, body, headers: { "idempotency-key": "agent-0002" } })).status).toBe(403);
    expect((await call("/accounts/a9/agents", { method: "POST", key: admin, body, headers: { "idempotency-key": "agent-0003" } })).status).toBe(404);
  });

  it("reads the owners and asks them to change themselves", async () => {
    const { call, admin, reader, actions } = await setup();
    expect(await (await call("/accounts/a1/owners", { key: reader })).json()).toEqual({ multisig: "dao.testnet", threshold: 2, owners: [] });
    expect((await call("/accounts/a9/owners", { key: reader })).status).toBe(404);
    const post = (body: unknown, idem: string) => call("/accounts/a1/owners", { method: "POST", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    const proof = { kind: "wallet", address: "carol.testnet", public_key: "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp", signature: "c2ln", nonce: "AAAA" };
    expect((await post(proof, "owner-0001")).status).toBe(202);
    expect(actions.calls.at(-1)).toMatchObject({ method: "addOwner", input: { owner: "carol.testnet", keyId: expect.any(String) } });
    const passkey = await post({ kind: "passkey", credential_id: "x" }, "owner-0002");
    expect(passkey.status).toBe(400);
    expect(JSON.stringify(await passkey.json())).toContain("kind must be wallet");
    expect((await post({ ...proof, extra: 1 }, "owner-0003")).status).toBe(400);
    // A wallet that is not a NEAR account proves itself with its own signature; its signer is canonical.
    const evm = "evm:0x3325A78425F17A7E487EB5666B2BFD93ABB06C70";
    expect((await post({ kind: "signer", signer: evm, proof: { signature: "0x00" } }, "owner-0005")).status).toBe(202);
    expect(actions.calls.at(-1)).toMatchObject({ method: "addSigner", input: { signer: evm.toLowerCase().replace("evm:0X", "evm:0x"), proof: { signature: "0x00" } } });
    expect((await post({ kind: "signer", signer: "evm:0x12", proof: { signature: "0x00" } }, "owner-0006")).status).toBe(400);
    const request = await call("/accounts/a1/owners/proof-request", { method: "POST", key: admin, body: JSON.stringify({ signer: "solana:9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu" }) });
    expect(request.status).toBe(200);
    expect((await call("/accounts/a9/owners/proof-request", { method: "POST", key: admin, body: JSON.stringify({ signer: "solana:9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu" }) })).status).toBe(404);
    expect((await call("/accounts/a1/owners/carol.testnet", { method: "DELETE", key: admin, headers: { "idempotency-key": "owner-0004" } })).status).toBe(202);
    expect(actions.calls.at(-1)).toMatchObject({ method: "removeOwner", input: { owner: "carol.testnet" } });
    const threshold = (body: string, idem: string) => call("/accounts/a1/threshold", { method: "PUT", key: admin, body, headers: { "idempotency-key": idem } });
    expect((await threshold(JSON.stringify({ threshold: 2 }), "thresh-001")).status).toBe(202);
    expect(actions.calls.at(-1)).toMatchObject({ method: "setThreshold", input: { threshold: 2 } });
    expect((await threshold(JSON.stringify({ threshold: 0 }), "thresh-002")).status).toBe(400);
    expect((await threshold(JSON.stringify({ threshold: 1, agents_alone: true }), "thresh-004")).status).toBe(202);
    expect(actions.calls.at(-1)).toMatchObject({ method: "setThreshold", input: { threshold: 1, agentsAlone: true } });
    // A person owner's veto: its request, then its signature, relayed.
    const queue = "ab".repeat(32);
    const solana = "solana:9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu";
    expect((await call("/accounts/a1/owner-vetoes/request", { method: "POST", key: admin, body: JSON.stringify({ queue_id: queue, signer: solana }) })).status).toBe(200);
    expect((await call("/accounts/a1/owner-vetoes/request", { method: "POST", key: admin, body: JSON.stringify({ queue_id: "ab", signer: solana }) })).status).toBe(400);
    expect((await call("/accounts/a1/owner-vetoes", { method: "POST", key: admin, body: JSON.stringify({ queue_id: queue, expires_at_ns: "1", owner_id: solana, signature: "c2ln" }) })).status).toBe(200);
    expect(actions.calls.at(-1)).toMatchObject({ method: "humanVeto", input: { queueId: queue, ownerId: solana } });
    expect((await call("/accounts/a1/owner-vetoes", { method: "POST", key: reader, body: JSON.stringify({ queue_id: queue, expires_at_ns: "1", owner_id: solana, signature: "c2ln" }) })).status).toBe(403);
    expect((await call("/accounts/a1/threshold", { method: "PUT", key: reader, body: "{}", headers: { "idempotency-key": "thresh-003" } })).status).toBe(403);
    expect((await call("/accounts/a1/agents/ag-1/suspension", { method: "PUT", key: admin, headers: { "idempotency-key": "susp-0001" } })).status).toBe(202);
    expect(actions.calls.at(-1)).toMatchObject({ method: "suspend", input: { member: "agent-1.testnet" } });
    expect((await call("/accounts/a1/agents/nobody/suspension", { method: "PUT", key: admin, headers: { "idempotency-key": "susp-0002" } })).status).toBe(404);
  });

  it("asks the owners for a delay on their own changes", async () => {
    const { call, admin, reader, actions } = await setup();
    const put = (key: string, body: unknown, idem: string) => call("/accounts/a1/owner-delay", { method: "PUT", key, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    expect((await put(reader, { seconds: 3600 }, "delay-0001")).status).toBe(403);
    expect((await put(admin, { seconds: 3600 }, "delay-0002")).status).toBe(202);
    expect(actions.calls.at(-1)).toMatchObject({ method: "setOwnerDelay", input: { seconds: 3600 } });
    expect((await put(admin, { seconds: 91 * 86_400 }, "delay-0003")).status).toBe(400);
  });

  it("names guardians, cancels a recovery and relays guardians' approvals", async () => {
    const { call, admin, reader, actions } = await setup();
    const key = "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp";
    expect((await call("/accounts/a1/recovery", { key: reader })).status).toBe(200);
    expect((await call("/accounts/a9/recovery", { key: reader })).status).toBe(404);
    const put = (body: unknown, idem: string) => call("/accounts/a1/recovery", { method: "PUT", key: admin, body: JSON.stringify(body), headers: { "idempotency-key": idem } });
    expect((await put({ guardians: [{ kind: "key", public_key: key }, { kind: "email", identity: "1".repeat(64) }], threshold: 2, delay_seconds: 259_200 }, "rec-00001")).status).toBe(202);
    expect(actions.calls.at(-1)).toMatchObject({ method: "setRecovery", input: { recovery: { threshold: 2 } } });
    // A wallet or a passkey may be a guardian; an unknown kind of key may not.
    expect((await put({ guardians: [{ kind: "key", public_key: "evm:0x3325a78425f17a7e487eb5666b2bfd93abb06c70" }, { kind: "key", public_key: "passkey:euthyna.xyz:AnMQPsMLPM9X2q4I6TU0rvFEo1lAz2u7oSoM98vV1lpk" }], threshold: 2, delay_seconds: 259_200 }, "rec-00005")).status).toBe(202);
    expect((await put({ guardians: [{ kind: "key", public_key: "secp256k1:abc" }], threshold: 1, delay_seconds: 259_200 }, "rec-00006")).status).toBe(400);
    // Less than an hour, or more guardians than allowed: refused before anything is asked.
    expect((await put({ guardians: [{ kind: "key", public_key: key }], threshold: 1, delay_seconds: 60 }, "rec-00002")).status).toBe(400);
    expect((await call("/accounts/a1/recovery", { method: "DELETE", key: admin, headers: { "idempotency-key": "rec-00003" } })).status).toBe(202);
    expect(actions.calls.at(-1)).toMatchObject({ method: "setRecovery", input: { recovery: null } });
    expect((await call("/accounts/a1/recovery/cancel", { method: "POST", key: admin, headers: { "idempotency-key": "rec-00004" } })).status).toBe(202);
    const owners = { owners: [key], threshold: 1 };
    expect((await call("/accounts/a1/recovery/challenge", { method: "POST", key: admin, body: JSON.stringify(owners) })).status).toBe(200);
    const approvals = await call("/accounts/a1/recovery/approvals", { method: "POST", key: admin, body: JSON.stringify({ owners, approvals: [{ public_key: key, message: "m", signature: "c2ln" }] }) });
    expect(approvals.status).toBe(200);
    expect((await call("/accounts/a1/recovery/approvals", { method: "POST", key: admin, body: JSON.stringify({ owners, email: { proof: "cA==", public_inputs: "cA==" } }) })).status).toBe(200);
    expect((await call("/accounts/a1/recovery/approvals", { method: "POST", key: reader, body: JSON.stringify({ owners, email: { proof: "cA==", public_inputs: "cA==" } }) })).status).toBe(403);
    expect((await call("/accounts/a1/recovery/email-guardian", { method: "POST", key: admin, body: JSON.stringify({ proof: "cA==", public_inputs: "cA==" }) })).status).toBe(200);
    const guardian = await call("/accounts/a1/recovery/email-guardian", { key: admin });
    expect(guardian.status).toBe(200);
    expect(await guardian.json()).toMatchObject({ to: "proof@recover.euthyna.io", subject: "euthyna guardian vault:a1.vault.testnet", proved: null });
    expect((await call("/accounts/a1/recovery/email-guardian", { key: reader })).status).toBe(403);
    expect((await call("/accounts/zz/recovery/email-guardian", { key: admin })).status).toBe(404);
  });

  it("asks a DAO to hand its vault over to the owners' keys", async () => {
    const { call, admin, actions } = await setup();
    const owner = { kind: "wallet", address: "alice.testnet", public_key: "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp", signature: "c2ln", nonce: "AA==" };
    const moved = await call("/accounts/a1/multisig", { method: "POST", key: admin, body: JSON.stringify({ owners: [owner], threshold: 1 }), headers: { "idempotency-key": "move-00001" } });
    expect(moved.status).toBe(202);
    expect(await moved.json()).toMatchObject({ stage: "adopt" });
    expect(actions.calls.at(-1)).toMatchObject({ method: "moveToMultisig", input: { owners: [{ address: "alice.testnet", publicKey: owner.public_key }], threshold: 1 } });
    expect((await call("/accounts/a9/multisig", { method: "POST", key: admin, headers: { "idempotency-key": "move-00002" } })).status).toBe(404);
  });

  it("shows an action and takes an owner's signed delegate", async () => {
    const { call, admin, reader, actions } = await setup();
    expect((await call("/actions/act-1", { key: reader })).status).toBe(200);
    expect((await call("/actions/act-9", { key: reader })).status).toBe(404);
    const body = JSON.stringify({ owner_id: "alice.testnet", signed_delegate: "AAAA" });
    expect((await call("/actions/act-1/signatures", { method: "POST", key: reader, body })).status).toBe(403);
    const signed = await call("/actions/act-1/signatures", { method: "POST", key: admin, body });
    expect(await signed.json()).toEqual({ id: "act-1", signed_by: "alice.testnet" });
    expect((await call("/actions/act-1/signatures", { method: "POST", key: admin, body: JSON.stringify({ owner_id: "alice.testnet" }) })).status).toBe(400);
    // An owner of a multisig vault sends its NEP-413 signature instead; never both.
    const key = "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp";
    expect((await call("/actions/act-1/signatures", { method: "POST", key: admin, body: JSON.stringify({ owner_id: key, signature: "c2ln" }) })).status).toBe(200);
    expect(actions.signed.at(-1)).toEqual({ signature: "c2ln" });
    // A passkey's assertion comes with its authenticator data and client data.
    const passkey = "passkey:euthyna.xyz:AnMQPsMLPM9X2q4I6TU0rvFEo1lAz2u7oSoM98vV1lpk";
    expect((await call("/actions/act-1/signatures", { method: "POST", key: admin, body: JSON.stringify({ owner_id: passkey, signature: "c2ln", authenticator_data: "YQ==", client_data_json: "Yg==" }) })).status).toBe(200);
    expect(actions.signed.at(-1)).toEqual({ signature: "c2ln", authenticator_data: "YQ==", client_data_json: "Yg==" });
    expect((await call("/actions/act-1/signatures", { method: "POST", key: admin, body: JSON.stringify({ owner_id: key, signature: "c2ln", signed_delegate: "x" }) })).status).toBe(400);
  });

  it("reads an account's roles with the read right, in its own organization only", async () => {
    const { call, reader, keys } = await setup();
    expect(await (await call("/accounts/a1/roles", { key: reader })).json()).toEqual({ data: [ROLE] });
    expect(await (await call("/accounts/a1/roles/payments", { key: reader })).json()).toEqual(ROLE);
    const missing = await call("/accounts/a1/roles/nope", { key: reader });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "not_found", message: "No such role" } });
    expect((await call("/accounts/a9/roles", { key: reader })).status).toBe(404);
    expect((await call("/accounts/a9/roles/payments", { key: reader })).status).toBe(404);
    expect((await call(`/accounts/a1/roles/${"r".repeat(65)}`, { key: reader })).status).toBe(400);
    const outsider = (await keys.create({ organizationId: "other", name: "x", rights: ["read"], expiresInDays: 1 })).secret;
    expect((await call("/accounts/a1/roles", { key: outsider })).status).toBe(404);
    const writer = (await keys.create({ organizationId: "acme", name: "w", rights: ["admin"], expiresInDays: 1 })).secret;
    expect((await call("/accounts/a1/roles", { key: writer })).status).toBe(403);
    expect((await call("/accounts/a1/roles")).status).toBe(401);
  });

  it("answers every refusal in the contract's one error shape", async () => {
    const { call, reader } = await setup();
    for (const [response, status, code] of [
      [await call("/accounts"), 401, "unauthorized"],
      [await call("/accounts", { key: "eut_not-a-key" }), 401, "unauthorized"],
      [await call("/keys", { key: reader }), 403, "forbidden"],
      [await call("/accounts/o1", { key: reader }), 404, "not_found"],
      [await call("/accounts?limit=500", { key: reader }), 400, "invalid_request"],
    ] as const) {
      expect(response.status).toBe(status);
      const body = (await response.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe(code);
      expect(typeof body.error.message).toBe("string");
    }
  });

  it("shows a key's secret once, keeps only its hash, and stops a revoked key at once", async () => {
    const { call, admin, keys } = await setup();
    const made = await call("/keys", { key: admin, method: "POST", body: JSON.stringify({ name: "worker", rights: ["read"] }) });
    expect(made.status).toBe(201);
    const created = (await made.json()) as { id: string; secret: string; prefix: string };
    expect(created.secret).toMatch(/^eut_[A-Za-z0-9_-]{43}$/);
    expect(created.secret.startsWith(created.prefix)).toBe(true);
    expect(JSON.stringify(keys.rows)).not.toContain(created.secret);
    const listed = (await (await call("/keys", { key: admin })).json()) as { data: Record<string, unknown>[] };
    expect(listed.data.map((k) => k.name)).toContain("worker");
    expect(JSON.stringify(listed)).not.toContain(created.secret);
    expect((await call("/accounts", { key: created.secret })).status).toBe(200);
    expect((await call(`/keys/${created.id}`, { key: admin, method: "DELETE" })).status).toBe(204);
    expect((await call("/accounts", { key: created.secret })).status).toBe(401);
    expect((await call(`/keys/${created.id}`, { key: admin, method: "DELETE" })).status).toBe(404);
  });

  it("refuses a body the contract does not describe", async () => {
    const { call, admin } = await setup();
    const extra = await call("/keys", { key: admin, method: "POST", body: JSON.stringify({ name: "x", rights: ["read"], owner: "someone-else" }) });
    expect(extra.status).toBe(400);
    const right = await call("/keys", { key: admin, method: "POST", body: JSON.stringify({ name: "x", rights: ["root"] }) });
    expect(right.status).toBe(400);
  });

  it("lists only the caller's accounts, page by page, networks as CAIP-2 ids", async () => {
    const { call, reader } = await setup();
    const first = (await (await call("/accounts?limit=2", { key: reader })).json()) as { data: AccountView[]; next_cursor: string };
    expect(first.data.map((a) => a.id)).toEqual(["a1", "a2"]);
    const second = (await (await call(`/accounts?limit=2&cursor=${first.next_cursor}`, { key: reader })).json()) as { data: AccountView[]; next_cursor: null };
    expect(second.data.map((a) => a.id)).toEqual(["a3"]);
    expect(second.next_cursor).toBeNull();
    expect(first.data[1]!.wallets.map((w) => w.network)).toEqual(["near:testnet", "eip155:84532"]);
    // The vault, then the wallets it derived: the NEAR address for apps is labelled.
    expect(first.data[0]!.wallets.map((w) => [w.network, w.label])).toEqual([
      ["near:testnet", null], ["eip155:84532", null], ["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", null], ["near:testnet", "apps"],
    ]);
  });
});

describe("operations", () => {
  it("shows the caller's operations in the contract's statuses, never another organization's", async () => {
    const { call, reader } = await setup();
    const list = (await (await call("/operations", { key: reader })).json()) as { data: OperationView[] };
    expect(list.data.map((o) => [o.status, o.network, o.account_id])).toEqual([["confirmed", "eip155:84532", "a1"], ["failed", "eip155:84532", "a1"]]);
    expect(list.data[1]!.refusal).toBe("nonce too low");
    expect((await call(`/operations/${"aa".repeat(32)}`, { key: reader })).status).toBe(200);
    expect((await call(`/operations/${"cc".repeat(32)}`, { key: reader })).status).toBe(404);
    // `wait` answers at once for an operation that is over, and is bounded.
    const started = Date.now();
    expect((await call(`/operations/${"aa".repeat(32)}?wait=25`, { key: reader })).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect((await call(`/operations/${"aa".repeat(32)}?wait=26`, { key: reader })).status).toBe(400);
    expect((await call(`/operations/${"aa".repeat(32)}?wait=soon`, { key: reader })).status).toBe(400);
  });

  it("shows an operation on the chain of its transaction, and on the account's first chain when none was recorded", () => {
    const row = { opId: `0x${"aa".repeat(32)}`, agentId: null, vaultAccountId: "v.testnet", reference: "r", state: "Confirmed", txHash: null, lastError: null, createdAt: new Date(0), updatedAt: new Date(0) };
    const account = { id: "a1", baseChainId: 84532 };
    expect(operationView({ ...row, chainId: 421614 }, account, "testnet").network).toBe("eip155:421614");
    expect(operationView({ ...row, chainId: null }, account, "testnet").network).toBe("eip155:84532");
    expect(operationView(row, account, "testnet").network).toBe("eip155:84532");
  });

  it("never shows a state it does not know as a success", () => {
    expect(operationStatus("PossiblySigned")).toBe("signed");
    expect(operationStatus("CancellationMined")).toBe("cancelled");
    expect(operationStatus("SomethingNew")).toBe("failed");
  });
});

describe("webhooks", () => {
  it("lists the organization's endpoints with its verification key, and only an admin changes them", async () => {
    const { call, admin, reader } = await setup();
    expect((await call("/webhooks", { key: reader, method: "POST", body: JSON.stringify({ url: "https://h.test/x", events: ["operation.confirmed"] }) })).status).toBe(403);
    const made = await call("/webhooks", { key: admin, method: "POST", body: JSON.stringify({ url: "https://h.test/x", events: ["operation.confirmed"] }) });
    expect(made.status).toBe(201);
    const listed = (await (await call("/webhooks", { key: reader })).json()) as { data: { id: string }[]; verification_key: string };
    expect(listed.verification_key).toBe("whpk_acme");
    expect(listed.data).toHaveLength(1);
    expect((await call(`/webhooks/${listed.data[0]!.id}`, { key: admin, method: "DELETE" })).status).toBe(204);
    expect((await call(`/webhooks/${listed.data[0]!.id}`, { key: admin, method: "DELETE" })).status).toBe(404);
    expect((await call("/webhooks", { key: admin, method: "POST", body: JSON.stringify({ url: "not a url", events: ["operation.confirmed"] }) })).status).toBe(400);
  });
});

describe("networks", () => {
  it("reads a name as this server's chain, and refuses what it does not serve", () => {
    expect(resolveNetwork("base", "testnet")).toBe("eip155:84532");
    expect(resolveNetwork("base", "mainnet")).toBe("eip155:8453");
    expect(resolveNetwork("eip155:84532", "testnet")).toBe("eip155:84532");
    for (const input of ["eip155:8453", "eip155:999999", "dogecoin", "", "x".repeat(200)]) {
      expect(() => resolveNetwork(input, "testnet")).toThrow(ApiError);
    }
  });
});

describe("idempotency", () => {
  it("runs once per key, gives the first answer again, and refuses another request on the same key", async () => {
    const store = new MemoryIdempotency();
    let runs = 0;
    const work = async () => ({ status: 202, body: { run: ++runs } });
    const now = new Date();
    const hash = requestHash("POST", "/v1/accounts", "{}");
    expect(await once(store, "acme", "k-12345678", hash, now, work)).toEqual({ status: 202, body: { run: 1 }, replayed: false });
    expect(await once(store, "acme", "k-12345678", hash, now, work)).toEqual({ status: 202, body: { run: 1 }, replayed: true });
    await expect(once(store, "acme", "k-12345678", requestHash("POST", "/v1/accounts", '{"a":1}'), now, work)).rejects.toMatchObject({ code: "idempotency_conflict" });
    // Another organization's key is its own.
    expect((await once(store, "other", "k-12345678", hash, now, work)).body).toEqual({ run: 2 });
    // A server error is not kept: the caller may try again.
    const failing = async () => ({ status: 503, body: { error: "x" } });
    await once(store, "acme", "k-retry-1234", hash, now, failing);
    expect(await store.find("acme", "k-retry-1234")).toBeNull();
  });
});

describe("code hash", () => {
  it("is shown as NEAR shows it", () => {
    // Euthyna 72939fa's vault.wasm, as NEAR's RPC shows the testnet vault Nia made from it.
    expect(nearCodeHash("0fd30fdd3f00c02d3538956522e349682491ca93485a996a85b0536ccb569449")).toBe("24mnE46Sa56SE6kofktJzpfhigxGHguDP7xjcJoLEYvt");
    expect(nearCodeHash("not hex")).toBeNull();
  });

  it("is read from NEAR now, never from what was recorded at creation", async () => {
    const reader = nearCodeHashReader(async (account) => {
      if (account === "own.testnet") return { code_hash: "OwnCode1111" };
      if (account === "global.testnet") return { code_hash: "11111111111111111111111111111111", global_contract_hash: "GlobalCode" };
      if (account === "empty.testnet") return { code_hash: "11111111111111111111111111111111" };
      throw new Error("UNKNOWN_ACCOUNT");
    });
    expect(await reader("own.testnet")).toBe("OwnCode1111");
    expect(await reader("global.testnet")).toBe("GlobalCode");
    expect(await reader("empty.testnet")).toBeNull();
    expect(await reader("gone.testnet")).toBeNull();
    expect(account("a1").code_hash).toBeNull();
  });
});

describe("the console's mount and the console's routes", () => {
  const consoleApp = (rights: Array<"read" | "operations" | "admin">, extra: Record<string, unknown> = {}) => {
    const actions = new MemoryActions();
    const at = new Date("2026-12-01T00:00:00Z");
    const app = publicApi({
      keys: new MemoryKeys(),
      idempotency: new MemoryIdempotency(),
      accounts: new MemoryAccounts({ acme: [account("a1")] }),
      operations: new MemoryOperations(),
      roles: new MemoryRoles(),
      agents: new MemoryAgents(),
      creation: new MemoryCreation(),
      actions,
      limiter: new MemoryRateLimiter(1000, 60_000),
      ...extra,
    }, {
      identify: async (headers) => (headers.get("cookie") === "session=ok"
        ? { id: "console:u1", organizationId: "acme", name: "ana@acme.test", prefix: "console", rights, createdAt: at, expiresAt: at, lastUsedAt: null }
        : null),
    });
    const call = (path: string, init: RequestInit & { signedIn?: boolean } = {}) =>
      app.request(path, { ...init, headers: { ...(init.signedIn === false ? {} : { cookie: "session=ok" }), ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });
    return { call, actions };
  };

  it("names the caller by the session, never by a key", async () => {
    const { call } = consoleApp(["read"]);
    expect((await call("/accounts", { signedIn: false })).status).toBe(401);
    expect((await call("/accounts", { signedIn: false, headers: { authorization: "Bearer eut_anything" } })).status).toBe(401);
    expect((await call("/accounts")).status).toBe(200);
  });

  it("gives a member without admin rights reads only", async () => {
    const { call } = consoleApp(["read"]);
    const put = await call("/accounts/a1/roles/ops/blocks", { method: "PUT", headers: { "idempotency-key": "idem-blocks-1" }, body: JSON.stringify({ blocks: [{ kind: "wrap", budget: { amount: "1", periodDays: 1 } }] }) });
    expect(put.status).toBe(403);
  });

  it("lists the account's actions, newest first", async () => {
    const { call } = consoleApp(["read"]);
    expect(await (await call("/accounts/a1/actions")).json()).toEqual({ data: [{ id: "act-1", status: "awaiting_signatures" }], unreadable: 0 });
    expect((await call("/accounts/a2/actions")).status).toBe(404);
  });

  it("compiles a role written as blocks into one owners' action, safeguards included", async () => {
    const { call, actions } = consoleApp(["read", "admin"]);
    const body = {
      blocks: [{ kind: "wrap", budget: { amount: "2", periodDays: 1 } }],
      delay: { above: "1000000000000000000", seconds: 86_400 },
      co_sign: { above: "500000000000000000", role: "finance" },
      velocity: null,
    };
    const response = await call("/accounts/a1/roles/treasury-defi/blocks", { method: "PUT", headers: { "idempotency-key": "idem-blocks-2" }, body: JSON.stringify(body) });
    expect(response.status).toBe(202);
    const made = actions.created[0]!;
    expect(made.kind).toBe("role.put");
    const setRole = (made.changes as Array<Record<string, { config: Record<string, unknown> }>>).find((change) => "SetRole" in change)!.SetRole!;
    expect(setRole.config).toMatchObject({ operation_delay_threshold: "1000000000000000000", operation_delay_ns: 86_400_000_000_000, co_sign_threshold: "500000000000000000", co_signer_role: "finance", velocity: null });
  });

  it("refuses blocks the SDK cannot compile, and a role that co-signs itself", async () => {
    const { call } = consoleApp(["read", "admin"]);
    const put = (idem: string, body: unknown) => call("/accounts/a1/roles/treasury-defi/blocks", { method: "PUT", headers: { "idempotency-key": idem }, body: JSON.stringify(body) });
    expect((await put("idem-blocks-3", { blocks: [{ kind: "teleport" }] })).status).toBe(400);
    expect((await put("idem-blocks-4", { blocks: [{ kind: "wrap", budget: { amount: "1", periodDays: 1 } }], co_sign: { above: "1", role: "treasury-defi" } })).status).toBe(400);
    expect((await put("idem-blocks-5", { blocks: [{ kind: "payments", token: "0x0000000000000000000000000000000000000001", recipients: [{ address: "0x0000000000000000000000000000000000000002", label: "x" }], budget: { amount: "5", periodDays: 1 } }] })).status).toBe(400);
  });

  it("asks the account whether an agent's call would pass", async () => {
    const seen: unknown[] = [];
    const { call } = consoleApp(["read"], {
      check: async (organizationId: string, accountId: string, agentId: string, request: unknown) => {
        seen.push({ organizationId, accountId, agentId, request });
        return agentId === "ag1" ? { allowed: false, reason: "over budget" } : null;
      },
    });
    const request = { kind: "call", network: "eip155:84532", to: "0x0000000000000000000000000000000000000001", reference: "try" };
    const answer = await call("/accounts/a1/agents/ag1/check", { method: "POST", body: JSON.stringify(request) });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ allowed: false, reason: "over budget" });
    expect(seen).toEqual([{ organizationId: "acme", accountId: "a1", agentId: "ag1", request }]);
    expect((await call("/accounts/a1/agents/nobody/check", { method: "POST", body: JSON.stringify(request) })).status).toBe(404);
  });
});
