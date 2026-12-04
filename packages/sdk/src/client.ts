/**
 * The short way into the API for an account's owner: create an account, send a transaction, sign a
 * message, each in one call. Underneath it is the public API as documented (api/openapi.yaml):
 * propose an owner action, sign what the vault asks, wait for the result.
 *
 * Nothing is signed blind. Before the owner's key signs, the client checks that the request is
 * the vault's own text and challenge for the action (`ownerChallenge`, as the console does) and
 * that the action is the one the caller asked for (the same transactions, the same message).
 *
 *   const euthyna = new Euthyna({ apiKey, owner: evmOwner(privateKeyToAccount(key)) });
 *   const account = await euthyna.createAccount({ name: "Treasury", networks: ["base"] });
 *   await account.send({ network: "base", to, value: 1n });
 *   const signature = await account.signMessage("hello");
 */
import { hashMessage } from "viem";

import { ownerChallenge, signRequest, toHex, type OwnerActionInClear, type SignRequest } from "./owner-actions.js";

export const DEFAULT_API = "https://api.euthyna.io/v1";

/** An owner that signs what the vault asks. `id` is the owner as the vault names it (`evm:0x…`). */
export interface OwnerSigner {
  id: string;
  /** The signature fields the API takes for this request (`signature`, and a passkey's own). */
  sign(request: SignRequest): Promise<{ signature: string; authenticator_data?: string; client_data_json?: string }>;
}

type TypedData = { domain: object; types: Record<string, unknown>; primaryType: string; message: object };

/** An EVM key as an owner: any account with viem's `signTypedData` (a private key, a wallet client). */
export function evmOwner(account: { address: string; signTypedData(typed: never): Promise<string> }): OwnerSigner {
  return {
    id: `evm:${account.address.toLowerCase()}`,
    async sign(request) {
      if (request.kind !== "typed_data") throw new Error(`an EVM owner signs typed data, not ${request.kind}`);
      // viem derives the domain type itself.
      const { EIP712Domain: _domain, ...types } = (request.typed_data as TypedData).types;
      const typed = request.typed_data as TypedData;
      return { signature: await account.signTypedData({ domain: typed.domain, types, primaryType: typed.primaryType, message: typed.message } as never) };
    },
  };
}

export class EuthynaError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(`${code}: ${message}`);
  }
}

export type Wallet = { network: string; chain_id: number | null; address: string | null; status: string };
export type AccountView = { id: string; vault: string; name?: string; status: string; wallets: Wallet[] };
export type ActionView = {
  id: string;
  kind: string;
  summary: string;
  status: "awaiting_signatures" | "relayed" | "executed" | "failed" | "expired";
  failure: string | null;
  owner_action: OwnerActionInClear | null;
  payloads: Array<{ owner_id: string } & Record<string, unknown>>;
};
export type OperationView = { id: string; status: string; network: string | null; transaction: string | null; refusal: string | null; created_at: string };
export type EvmTransaction = { network: string; to: string; value?: bigint | string; data?: string; gas?: bigint | string };

const ACTION_DONE = ["executed", "failed", "expired"];
const OPERATION_DONE = ["confirmed", "reverted", "cancelled", "expired", "refused", "failed"];
/** A transaction is on its way once it has a hash: `send` returns then unless asked to wait for more. */
const OPERATION_SENT = ["sent", ...OPERATION_DONE];

export interface EuthynaOptions {
  apiKey: string;
  /** The owner who signs. Without one, the client reads and proposes; `approve` then throws. */
  owner?: OwnerSigner;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** How long a call waits for the vault and the chains, in seconds (default 600). */
  timeoutSeconds?: number;
}

/** The message a request shows, as the API built it from the action. */
function messageOf(request: SignRequest): string {
  switch (request.kind) {
    case "message":
      return request.message;
    case "typed_data":
      return String((request.typed_data.message as { action: string }).action);
    case "solana_message":
      return request.text.slice(request.text.indexOf("\n\n") + 2);
    case "webauthn":
      return "";
  }
}

/** Throws unless `request` asks `owner` to sign exactly this action's challenge, with the vault's text. */
export function checkRequest(action: OwnerActionInClear, owner: string, request: SignRequest): void {
  const text = action.text;
  if (text !== undefined && request.kind !== "webauthn" && messageOf(request) !== text) throw new Error("the request does not show the vault's text for this action: not signed");
  const expected = signRequest(owner, action.vault, toHex(ownerChallenge(action)), messageOf(request));
  if (JSON.stringify(expected) !== JSON.stringify(request)) throw new Error("the request is not this action's challenge: not signed");
}

type VaultCall = { method: string; args: Record<string, unknown> };
/** The vault calls an action makes, decoded. An action that is not a list of calls has none. */
export function callsOf(action: OwnerActionInClear): VaultCall[] {
  const value = action.action;
  if (typeof value !== "object" || !("Calls" in value)) return [];
  return value.Calls.calls.map((call) => ({ method: call.method, args: JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(call.args), (char) => char.charCodeAt(0)))) as Record<string, unknown> }));
}

const bytesOf = (hex: string | undefined) => {
  const text = (hex ?? "0x").replace(/^0x/, "");
  return Array.from({ length: text.length / 2 }, (_, index) => Number.parseInt(text.slice(index * 2, index * 2 + 2), 16));
};
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Throws unless the action sends exactly `asked`, in order, and nothing else. */
export function checkTransactions(action: OwnerActionInClear, asked: Array<{ chainId: number; to: string; value: bigint; data?: string | undefined }>): void {
  const calls = callsOf(action);
  const sent = calls.length === 1 && calls[0]!.method === "submit_transactions" ? (calls[0]!.args.transactions as Array<Record<string, unknown>> | undefined) : undefined;
  if (!sent || sent.length !== asked.length) throw new Error("the action is not these transactions: not signed");
  asked.forEach((transaction, index) => {
    const made = sent[index]!;
    if (made.chain_id !== transaction.chainId || !same(made.target, bytesOf(transaction.to)) || BigInt(String(made.value)) !== transaction.value || !same(made.calldata, bytesOf(transaction.data))) {
      throw new Error(`transaction ${index + 1} of the action is not the one asked for: not signed`);
    }
  });
}

export class Euthyna {
  private readonly http: typeof fetch;
  private readonly base: string;
  readonly timeoutSeconds: number;

  constructor(private readonly options: EuthynaOptions) {
    this.http = options.fetch ?? fetch;
    this.base = (options.baseUrl ?? DEFAULT_API).replace(/\/$/, "");
    this.timeoutSeconds = options.timeoutSeconds ?? 600;
  }

  get owner(): OwnerSigner {
    if (!this.options.owner) throw new Error("no owner to sign with: give `owner` to the client");
    return this.options.owner;
  }

  /** One call of the API. A write carries an idempotency key, so a call sent again does nothing twice. */
  async request<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
    const response = await this.http(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.options.apiKey}`, ...(method === "GET" ? {} : { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      // An answer from the edge (502, 504), not from the API.
    }
    if (!response.ok) {
      const error = (json as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
      throw new EuthynaError(response.status, error?.code ?? `http_${response.status}`, error?.message ?? text.slice(0, 120), error?.details);
    }
    return json as T;
  }

  /** Reads until `done`, each read waiting on the server (`?wait=`) where it can. */
  async until<T>(path: string, done: (value: T) => boolean, what: string): Promise<T> {
    const deadline = Date.now() + this.timeoutSeconds * 1_000;
    for (;;) {
      const started = Date.now();
      const value = await this.request<T>(`${path}${path.includes("?") ? "&" : "?"}wait=25`).catch((error: unknown) => {
        // The edge gave up before the API did: read again.
        if (error instanceof EuthynaError && error.status >= 502) return null;
        throw error;
      });
      if (value !== null && done(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      // A server without `wait` answers at once: do not ask in a loop.
      if (Date.now() - started < 1_000) await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }

  /** An account owned by this client's owner alone, with its wallets on `networks`. Returns once it is active. */
  async createAccount(input: { name: string; networks?: string[] }): Promise<Account> {
    const owner = this.owner;
    const networks = input.networks ?? ["base"];
    const { challenge } = await this.request<{ challenge: string }>("/accounts/creation-challenge", {});
    const { request } = await this.request<{ request: SignRequest }>("/accounts/creation-request", { name: input.name, challenge, signer: owner.id, proof: "setup", networks });
    const signed = await owner.sign(request);
    const created = await this.request<{ id: string }>("/accounts", { name: input.name, challenge, networks, proof: "setup", threshold: 1, owners: [{ kind: "signer", signer: owner.id, ...signed }] });
    const view = await this.until<AccountView>(`/accounts/${created.id}`, (now) => now.status === "active" && now.wallets.every((wallet) => wallet.address !== null), "the account");
    return new Account(this, view);
  }

  async account(id: string): Promise<Account> {
    return new Account(this, await this.request<AccountView>(`/accounts/${id}`));
  }

  /**
   * Signs an owner action with this client's owner and waits until the vault ran it. `check`
   * receives the action in clear before anything is signed, and throws to refuse it.
   */
  async approve(actionId: string, check?: (action: OwnerActionInClear) => void): Promise<ActionView> {
    const owner = this.owner;
    const action = await this.request<ActionView>(`/actions/${actionId}`);
    if (action.status === "awaiting_signatures") {
      if (!action.owner_action) throw new Error("this account's owners decide through a DAO: sign in their wallets");
      const found = action.payloads.find((payload) => payload.owner_id === owner.id);
      if (!found) throw new Error(`${owner.id} is not an owner of this account, or has signed already`);
      const { owner_id: _owner, ...request } = found;
      checkRequest(action.owner_action, owner.id, request as SignRequest);
      check?.(action.owner_action);
      const signed = await owner.sign(request as SignRequest);
      await this.request(`/actions/${actionId}/signatures`, { owner_id: owner.id, ...signed }).catch((error: unknown) => {
        // Relaying waits for the chain; when the edge gives up first, the action's status says what happened.
        if (!(error instanceof EuthynaError && error.status >= 502)) throw error;
      });
    }
    const done = await this.until<ActionView>(`/actions/${actionId}`, (now) => ACTION_DONE.includes(now.status), action.summary);
    if (done.status !== "executed") throw new EuthynaError(409, `action_${done.status}`, `${done.summary}: ${done.failure ?? done.status}`);
    return done;
  }
}

export class Account {
  constructor(
    private readonly client: Euthyna,
    private view: AccountView,
  ) {}

  get id(): string {
    return this.view.id;
  }
  get vault(): string {
    return this.view.vault;
  }
  get wallets(): Wallet[] {
    return this.view.wallets;
  }

  /** The account's wallet on a chain, by name (`base`), CAIP-2 id or chain id; without one, its first EVM wallet. */
  wallet(named?: string | number): Wallet {
    const network = typeof named === "string" && !named.includes(":") ? this.networkOf(named) : named;
    const found = this.view.wallets.find((wallet) => wallet.address && (network === undefined ? wallet.network.startsWith("eip155:") : wallet.network === network || wallet.chain_id === network));
    if (!found) throw new Error(`the account has no wallet${network === undefined ? "" : ` on ${network}`}: ask for one with addWallet`);
    return found;
  }

  address(network?: string | number): string {
    return this.wallet(network).address!;
  }

  async refresh(): Promise<this> {
    this.view = await this.client.request<AccountView>(`/accounts/${this.id}`);
    return this;
  }

  /** The account's wallet on one more chain (`arbitrum`, `ethereum`, `solana`…). Returns its address. */
  async addWallet(network: string): Promise<string> {
    const asked = await this.client.request<{ id: string }>(`/accounts/${this.id}/wallets`, { network });
    const action = await this.client.request<ActionView>(`/actions/${asked.id}`);
    await this.client.approve(asked.id, (inClear) => {
      // A wallet request asks for addresses and moves nothing.
      if (callsOf(inClear).some((call) => /^(submit_|start_|execute)/.test(call.method))) throw new Error(`${action.summary}: the action does more than ask for a wallet: not signed`);
    });
    const before = new Set(this.view.wallets.filter((wallet) => wallet.address).map((wallet) => wallet.network));
    const view = await this.client.until<AccountView>(`/accounts/${this.id}`, (now) => now.wallets.some((wallet) => wallet.address && !before.has(wallet.network)), "the wallet");
    this.view = view;
    return view.wallets.find((wallet) => wallet.address && !before.has(wallet.network))!.address!;
  }

  /**
   * Sends transactions from the account's wallet: proposes them, signs as the owner, and returns
   * the operations once each has a transaction hash (`waitFor: "confirmed"` waits for the chain's
   * confirmation and the vault's settlement). An account with a delay answers after it.
   */
  async send(transactions: EvmTransaction | EvmTransaction[], options: { title?: string; waitFor?: "sent" | "confirmed" } = {}): Promise<OperationView[]> {
    const list = Array.isArray(transactions) ? transactions : [transactions];
    const asked = list.map((transaction) => ({ wallet: this.wallet(transaction.network), transaction }));
    const since = new Date(Date.now() - 2_000).toISOString();
    const body = {
      ...(options.title ? { title: options.title } : {}),
      transactions: asked.map(({ wallet, transaction }) => ({
        network: wallet.network,
        to: transaction.to,
        ...(transaction.value === undefined ? {} : { value: transaction.value.toString() }),
        ...(transaction.data === undefined ? {} : { data: transaction.data }),
        ...(transaction.gas === undefined ? {} : { gas: transaction.gas.toString() }),
      })),
    };
    const proposed = await this.client.request<{ id: string }>(`/accounts/${this.id}/transactions`, body);
    await this.client.approve(proposed.id, (inClear) =>
      checkTransactions(inClear, asked.map(({ wallet, transaction }) => ({ chainId: wallet.chain_id!, to: transaction.to, value: BigInt(transaction.value ?? 0), data: transaction.data }))));
    const wanted = options.waitFor === "confirmed" ? OPERATION_DONE : OPERATION_SENT;
    // The vault makes one operation per transaction, after the account's delay.
    const mine = (page: { data: OperationView[] }) => page.data.filter((operation) => operation.created_at >= since);
    const page = await this.client.until<{ data: OperationView[] }>(`/operations?account_id=${this.id}&limit=${Math.max(10, list.length * 2)}`, (now) => {
      const found = mine(now);
      return found.length >= list.length && found.every((operation) => wanted.includes(operation.status));
    }, "the transaction");
    const operations = mine(page).reverse();
    const failed = operations.find((operation) => ["refused", "failed", "reverted", "expired", "cancelled"].includes(operation.status));
    if (failed) throw new EuthynaError(409, `operation_${failed.status}`, failed.refusal ?? `operation ${failed.id} ${failed.status}`, failed);
    return operations;
  }

  /** A message signed by the account's address (`personal_sign`, EIP-191). Returns the signature. */
  async signMessage(message: string, options: { network?: string | number } = {}): Promise<string> {
    const wallet = this.wallet(options.network);
    type Signed = { data: Array<{ sequence: number; state: string; digest: string; signature: string | null }> };
    const list = () => `/accounts/${this.id}/typed-data`;
    const before = Math.max(-1, ...(await this.client.request<Signed>(list())).data.map((item) => item.sequence));
    const asked = await this.client.request<{ id: string }>(`/accounts/${this.id}/personal-messages`, { message, chain_id: wallet.chain_id });
    // As the API reads it: `0x…` is bytes, anything else is text.
    const bytes = /^0x([0-9a-fA-F]{2})+$/.test(message) ? Uint8Array.from(bytesOf(message)) : new TextEncoder().encode(message);
    await this.client.approve(asked.id, (inClear) => {
      const calls = callsOf(inClear);
      const messages = calls.length === 1 && calls[0]!.method === "submit_personal_messages" ? (calls[0]!.args.messages as Array<{ chain_id: number; message: string }> | undefined) : undefined;
      if (messages?.length !== 1 || messages[0]!.chain_id !== wallet.chain_id || messages[0]!.message !== btoa(String.fromCharCode(...bytes))) throw new Error("the action is not this message: not signed");
    });
    const digest = hashMessage({ raw: bytes }).toLowerCase();
    const mine = (page: Signed) => page.data.find((item) => item.sequence > before && item.digest.toLowerCase() === digest);
    const page = await this.client.until<Signed>(list(), (now) => Boolean(mine(now)?.signature), "the signature");
    return mine(page)!.signature!;
  }

  /** Reads a network name the account has a wallet on: `base` is its Base wallet on this server. */
  private networkOf(network: string): string {
    if (network.includes(":")) return network;
    const names: Record<string, number[]> = { base: [8453, 84532], ethereum: [1, 11155111], arbitrum: [42161, 421614], polygon: [137, 80002], bnb: [56, 97], avalanche: [43114, 43113] };
    const ids = names[network];
    if (!ids) throw new Error(`unknown network ${network}`);
    const found = this.view.wallets.find((wallet) => wallet.chain_id !== null && ids.includes(wallet.chain_id));
    if (!found) throw new Error(`the account has no wallet on ${network}: ask for one with addWallet`);
    return found.network;
  }
}
