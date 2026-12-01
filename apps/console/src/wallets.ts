import { Buffer } from "buffer";
import { KeyPair, Near, keyStores, transactions } from "near-api-js";
import { serializeNep413, setupWalletSelector, type SignedMessage, type WalletSelector } from "@near-wallet-selector/core";
import { setupModal, type WalletSelectorModal } from "@near-wallet-selector/modal-ui";
import { setupMeteorWallet } from "@near-wallet-selector/meteor-wallet";
import type { EIP1193Provider } from "viem";

import { api } from "./api.js";
import { demoWalletsEnabled, generatedNearWallet } from "./lib/wallet-store.js";

interface WalletAction {
  type: string;
  params?: Record<string, unknown>;
}

interface E2eNearWallet {
  getAccounts(): Promise<Array<{ accountId: string }>>;
  signAndSendTransaction(input: {
    signerId: string;
    receiverId: string;
    actions: WalletAction[];
  }): Promise<{ transaction_outcome: { id: string }; status?: { SuccessValue?: string } }>;
  signAndSendTransactions(input: {
    transactions: Array<{ signerId: string; receiverId: string; actions: WalletAction[] }>;
  }): Promise<Array<{ transaction_outcome: { id: string } }>>;
  signMessage?(input: {
    message: string;
    recipient: string;
    nonce: Buffer;
  }): Promise<SignedMessage>;
}

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
    __MANDATEOS_E2E_NEAR__?: E2eNearWallet;
  }
}

function e2eNear(): E2eNearWallet | undefined {
  return import.meta.env.VITE_E2E === "1" ? window.__MANDATEOS_E2E_NEAR__ : undefined;
}

async function generatedNear(): Promise<E2eNearWallet> {
  const wallet = generatedNearWallet();
  const keyStore = new keyStores.InMemoryKeyStore();
  await keyStore.setKey("testnet", wallet.accountId, KeyPair.fromString(wallet.secretKey as `ed25519:${string}`));
  const near = new Near({
    networkId: "testnet",
    nodeUrl: `${window.location.origin}/near-rpc`,
    keyStore,
  });
  const account = await near.account(wallet.accountId);
  const map = (actions: WalletAction[]) => actions.map((action) => {
    const params = action.params ?? {};
    if (action.type === "CreateAccount") return transactions.createAccount();
    if (action.type === "Transfer") return transactions.transfer(BigInt(String(params.deposit ?? "0")));
    if (action.type === "DeployContract") return transactions.deployContract(params.code as Uint8Array);
    return transactions.functionCall(
      String(params.methodName ?? ""),
      (params.args ?? {}) as Record<string, unknown>,
      BigInt(String(params.gas ?? "0")),
      BigInt(String(params.deposit ?? "0")),
    );
  });
  return {
    signMessage: async ({ message, recipient, nonce }) => {
      const keyPair = KeyPair.fromString(wallet.secretKey as `ed25519:${string}`);
      const payload = serializeNep413({ message, recipient, nonce });
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(payload)));
      const signed = keyPair.sign(digest);
      return {
        accountId: wallet.accountId,
        publicKey: keyPair.getPublicKey().toString(),
        signature: Buffer.from(signed.signature).toString("base64"),
      };
    },
    getAccounts: async () => [{ accountId: wallet.accountId }],
    signAndSendTransaction: async ({ signerId, receiverId, actions }) => {
      if (signerId !== wallet.accountId) {
        throw new Error(`connected NEAR account is ${wallet.accountId}, expected ${signerId}`);
      }
      const outcome = await account.signAndSendTransaction({ receiverId, actions: map(actions) });
      return { transaction_outcome: { id: outcome.transaction_outcome.id } };
    },
    signAndSendTransactions: async ({ transactions: list }) => {
      const results: Array<{ transaction_outcome: { id: string } }> = [];
      for (const item of list) {
        if (item.signerId !== wallet.accountId) {
          throw new Error(`connected NEAR account is ${wallet.accountId}, expected ${item.signerId}`);
        }
        const outcome = await account.signAndSendTransaction({ receiverId: item.receiverId, actions: map(item.actions) });
        results.push({ transaction_outcome: { id: outcome.transaction_outcome.id } });
      }
      return results;
    },
  };
}

let selectorPromise: Promise<WalletSelector> | undefined;
let selectorModal: WalletSelectorModal | undefined;

export function nearSelector(): Promise<WalletSelector> {
  selectorPromise ??= setupWalletSelector({
    network: "testnet",
    modules: [setupMeteorWallet()],
  });
  return selectorPromise;
}

export async function connectNearWallet(): Promise<string[]> {
  const selector = await nearSelector();
  const accounts = selector.store.getState().accounts.map((account) => account.accountId);
  if (accounts.length === 0) {
    selectorModal ??= setupModal(selector, { contractId: "" });
    selectorModal.show();
  }
  return accounts;
}

/** Forget the wallet account in this browser (sign-out, or before picking another account). */
export async function disconnectNearWallet(): Promise<void> {
  if (e2eNear() || demoWalletsEnabled()) return;
  const selector = await nearSelector();
  if (!selector.isSignedIn()) return;
  await (await selector.wallet()).signOut().catch(() => undefined);
}

/**
 * Pick another account: the wallet selector only opens when no account is
 * connected, so disconnect first. Meteor then offers its active account.
 */
export async function switchNearWallet(): Promise<string[]> {
  await disconnectNearWallet();
  return connectNearWallet();
}

export async function nearAccounts(): Promise<string[]> {
  const injected = e2eNear();
  if (injected) return (await injected.getAccounts()).map((account) => account.accountId);
  if (demoWalletsEnabled()) {
    return (await (await generatedNear()).getAccounts()).map((account) => account.accountId);
  }
  const selector = await nearSelector();
  return selector.store.getState().accounts.map((account) => account.accountId);
}
async function transactionWallet(): Promise<E2eNearWallet> {
  const injected = e2eNear();
  if (injected) return injected;
  if (demoWalletsEnabled()) return generatedNear();
  // Wallet Selector exposes the same transaction methods; the local interface also covers the E2E signer.
  return (await nearSelector()).wallet() as unknown as E2eNearWallet;
}

/** NEP-413 signature from the connected NEAR wallet (sign-in). */
export async function signNearMessage(input: { message: string; recipient: string; nonceBase64: string }): Promise<SignedMessage> {
  const params = { message: input.message, recipient: input.recipient, nonce: Buffer.from(input.nonceBase64, "base64") };
  const injected = e2eNear();
  const signed = injected?.signMessage
    ? await injected.signMessage(params)
    : demoWalletsEnabled()
      ? await (await generatedNear()).signMessage!(params)
      : await (await nearSelector()).wallet().then((wallet) => wallet.signMessage(params));
  if (!signed) throw new Error("The NEAR wallet did not return a signature");
  return signed;
}

const nearRpcPacingMs = import.meta.env.MODE === "test" ? 0 : 500;
const nearRpcRetryBaseMs = import.meta.env.MODE === "test" ? 0 : 1_000;
let nearRpcQueue: Promise<void> = Promise.resolve();
let nextNearRpcAt = 0;

export async function nearRpcMethod<T>(method: string, params: unknown): Promise<T> {
  const previous = nearRpcQueue;
  let release!: () => void;
  nearRpcQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const pacingDelay = Math.max(0, nextNearRpcAt - Date.now());
    if (pacingDelay > 0) await new Promise((resolve) => setTimeout(resolve, pacingDelay));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const response = await fetch(import.meta.env.VITE_NEAR_RPC_URL ?? "https://rpc.testnet.near.org", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "mandateos-browser", method, params }),
          signal: AbortSignal.timeout(15_000),
        });
        if (response.status === 429 && attempt < 4) {
          await new Promise((resolve) => setTimeout(resolve, nearRpcRetryBaseMs * (2 ** attempt)));
          continue;
        }
        if (!response.ok) throw new Error(`NEAR RPC HTTP ${response.status}`);
        const payload = await response.json() as { result?: T; error?: { message?: string } };
        if (payload.error) throw new Error(payload.error.message ?? `NEAR RPC ${method} failed`);
        if (payload.result === undefined) throw new Error("NEAR RPC result missing");
        return payload.result;
      } catch (error) {
        if (attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, nearRpcRetryBaseMs * (2 ** attempt)));
      }
    }
    throw new Error("NEAR RPC retry budget exhausted");
  } finally {
    nextNearRpcAt = Date.now() + nearRpcPacingMs;
    release();
  }
}

async function nearRpc<T>(params: Record<string, unknown>): Promise<T> {
  return nearRpcMethod<T>("query", { finality: "final", ...params });
}

/** Read a contract view straight from NEAR RPC, so the browser does not trust the server for it. */
export async function viewContract<T>(accountId: string, method: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await nearRpc<{ result: number[] }>({
    request_type: "call_function",
    account_id: accountId,
    method_name: method,
    args_base64: btoa(JSON.stringify(args)),
  });
  return JSON.parse(new TextDecoder().decode(new Uint8Array(result.result))) as T;
}

export type AgentAccessKeyRpcAttestation = {
  valid: boolean;
  checks: Array<{ label: string; expected: string; actual: string; ok: boolean }>;
};

export async function readAgentAccessKeyRpc(input: {
  accountId: string;
  publicKey: string;
  vaultAccountId: string;
  methodNames: string[];
  allowanceYocto: null;
  /** The agent's second key, limited to the sealed-orders contract (null: none). */
  sealed?: { publicKey: string; receiverId: string; methodNames: string[] } | null;
}): Promise<AgentAccessKeyRpcAttestation> {
  const result = await nearRpc<{ keys: unknown[] }>({
    request_type: "view_access_key_list",
    account_id: input.accountId,
  });
  type Entry = { public_key?: unknown; access_key?: { permission?: unknown } };
  const entries = result.keys.filter((key): key is Entry => Boolean(key) && typeof key === "object");
  const read = (entry: Entry | null) => {
    const permission = entry?.access_key?.permission;
    const functionCall = permission && typeof permission === "object" && "FunctionCall" in permission
      ? (permission as { FunctionCall?: { allowance?: unknown; receiver_id?: unknown; method_names?: unknown } }).FunctionCall
      : null;
    const methods = Array.isArray(functionCall?.method_names)
      ? functionCall.method_names.filter((value): value is string => typeof value === "string").sort()
      : [];
    return { permission, functionCall, methods };
  };
  const main = input.sealed
    ? entries.find((entry) => entry.public_key === input.publicKey) ?? null
    : result.keys.length === 1 ? entries[0] ?? null : null;
  const { permission, functionCall, methods } = read(main);
  const values: Array<[string, unknown, unknown]> = [
    ["Access key count", input.sealed ? 2 : 1, result.keys.length],
    ["Public key", input.publicKey, main?.public_key ?? null],
    ["Permission", "FunctionCall", functionCall ? "FunctionCall" : permission === "FullAccess" ? "FullAccess" : "unknown"],
    ["Receiver", input.vaultAccountId, functionCall?.receiver_id ?? null],
    ["Methods", JSON.stringify([...input.methodNames].sort()), JSON.stringify(methods)],
    ["Allowance", input.allowanceYocto, functionCall?.allowance ?? null],
  ];
  if (input.sealed) {
    const sealed = read(entries.find((entry) => entry.public_key === input.sealed!.publicKey) ?? null);
    values.push(
      ["Sealed-orders key", "FunctionCall", sealed.functionCall ? "FunctionCall" : sealed.permission === "FullAccess" ? "FullAccess" : "missing"],
      ["Sealed-orders receiver", input.sealed.receiverId, sealed.functionCall?.receiver_id ?? null],
      ["Sealed-orders methods", JSON.stringify([...input.sealed.methodNames].sort()), JSON.stringify(sealed.methods)],
      ["Sealed-orders allowance", null, sealed.functionCall?.allowance ?? null],
    );
  }
  const checks = values.map(([label, expected, actual]) => ({
    label,
    expected: String(expected),
    actual: String(actual),
    ok: String(actual) === String(expected),
  }));
  return { valid: checks.every((check) => check.ok), checks };
}

function decodeProposalId(successValue: string | undefined): number | null {
  if (!successValue) return null;
  const value = JSON.parse(Buffer.from(successValue, "base64").toString("utf8")) as unknown;
  return Number.isInteger(value) ? Number(value) : null;
}

async function proposalIdFromTransaction(transactionHash: string, signerId: string): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const outcome = await nearRpcMethod<{ status?: { SuccessValue?: string } }>(
        "tx",
        [transactionHash, signerId],
      );
      const proposalId = decodeProposalId(outcome.status?.SuccessValue);
      if (proposalId !== null) return proposalId;
    } catch (cause) {
      if (attempt === 9) throw cause;
    }
    const wait = Promise.withResolvers<void>();
    setTimeout(wait.resolve, 1_000);
    await wait.promise;
  }
  throw new Error("DAO proposal id was not returned by NEAR RPC");
}

export async function signDaoProposal(
  signerId: string,
  proposal: { receiverId: string; args: Record<string, unknown>; deposit: string },
): Promise<{ transactionHash: string; proposalId: number; voteHash: string | null }> {
  const wallet = await transactionWallet();
  // A council member who proposes also approves, in the same transaction: the proposal then needs one
  // more founder, not two. The vote names the id the proposal will get and its kind: if another
  // proposal lands first, the kinds differ, the DAO refuses the vote and the whole transaction with it.
  const kind = (proposal.args as { proposal?: { kind?: unknown } }).proposal?.kind;
  const approve = kind !== undefined && await isCouncilMember(proposal.receiverId, signerId);
  // A proposer's vote can be the deciding one (a founder whose locked shares hold the shareholders'
  // majority), and the deciding vote runs the proposal: it then needs the proposal's gas. Proposing
  // takes about 5 Tgas, so the inline vote gets 270 of the transaction's 300; a proposal whose calls
  // need more (a sealed order with its router approval: 260 Tgas, plus the DAO's own) gets its vote in
  // a transaction of its own.
  const actionsGas = ((kind as { FunctionCall?: { actions?: Array<{ gas?: string }> } } | undefined)?.FunctionCall?.actions ?? [])
    .reduce((total, action) => total + BigInt(action.gas ?? "0"), 0n);
  const inline = approve && actionsGas <= INLINE_VOTE_CALLS_GAS;
  // The id is read at the chain's head, not at a final block: a final read lags a few blocks, so a
  // second proposal sent right after the first got the first one's id (ERR_ALREADY_VOTED, 9 November).
  // This tab's own last proposal counts too, in case the head read is behind it.
  const nextId = inline
    ? Math.max(await daoView<number>(proposal.receiverId, "get_last_proposal_id", {}, "optimistic"), (proposedHere.get(proposal.receiverId) ?? -1) + 1)
    : null;
  const outcome = await wallet.signAndSendTransaction({
    signerId,
    receiverId: proposal.receiverId,
    actions: [{
      type: "FunctionCall",
      params: {
        methodName: "add_proposal",
        args: proposal.args,
        gas: nextId !== null ? "30000000000000" : "150000000000000",
        deposit: proposal.deposit,
      },
    }, ...(nextId !== null ? [{
      type: "FunctionCall" as const,
      params: { methodName: "act_proposal", args: { id: nextId, action: "VoteApprove", proposal: kind }, gas: "270000000000000", deposit: "0" },
    }] : [])],
  });
  const transactionHash = outcome.transaction_outcome.id;
  const failure = (outcome.status as { Failure?: unknown } | undefined)?.Failure;
  if (failure) throw new Error(`The DAO refused the proposal (${JSON.stringify(failure).slice(0, 160)}). Nothing was proposed; try again.`);
  const proposalId = nextId ??
    decodeProposalId(outcome.status?.SuccessValue) ??
    await proposalIdFromTransaction(transactionHash, signerId);
  proposedHere.set(proposal.receiverId, Math.max(proposalId, proposedHere.get(proposal.receiverId) ?? -1));
  // The transaction holding the proposer's vote: when that vote decided, it also ran the proposal.
  const voteHash = inline ? transactionHash : approve ? await signDaoAction(signerId, proposal.receiverId, proposalId, kind, "VoteApprove") : null;
  await refreshOmniReads();
  return { transactionHash, proposalId, voteHash };
}

/** The most gas a proposal's calls may take for the proposer's vote to ride in the proposing transaction. */
const INLINE_VOTE_CALLS_GAS = 240_000_000_000_000n;

/** The last proposal id this tab created, per DAO. */
const proposedHere = new Map<string, number>();

async function daoView<T>(daoAccountId: string, methodName: string, args: Record<string, unknown> = {}, finality: "final" | "optimistic" = "final"): Promise<T> {
  const result = await nearRpcMethod<{ result: number[] }>("query", {
    request_type: "call_function", finality, account_id: daoAccountId, method_name: methodName,
    args_base64: Buffer.from(JSON.stringify(args)).toString("base64"),
  });
  return JSON.parse(Buffer.from(result.result).toString()) as T;
}

/** In a group role of the DAO that may vote (the council). */
async function isCouncilMember(daoAccountId: string, accountId: string): Promise<boolean> {
  const policy = await daoView<{ roles: Array<{ kind: unknown; permissions: string[] }> }>(daoAccountId, "get_policy").catch(() => null);
  return (policy?.roles ?? []).some((role) => {
    const group = (role.kind as { Group?: string[] } | null)?.Group ?? [];
    return group.includes(accountId) && role.permissions.some((permission) => /VoteApprove|^\*:\*$/.test(permission));
  });
}

/**
 * The deciding vote runs the proposal, so it carries that proposal's gas: 300 Tgas, the most a
 * transaction may have (a sealed order with its router approval needs 260 Tgas). Unused gas is refunded.
 */
const DAO_VOTE_GAS = "300000000000000";

/** Approve or reject a DAO proposal from the connected member wallet. */
export async function signDaoAction(
  signerId: string,
  daoAccountId: string,
  proposalId: number,
  proposalKind: unknown,
  action: "VoteApprove" | "VoteReject",
): Promise<string> {
  const wallet = await transactionWallet();
  const outcome = await wallet.signAndSendTransaction({
    signerId,
    receiverId: daoAccountId,
    actions: [{
      type: "FunctionCall",
      params: {
        methodName: "act_proposal",
        args: { id: proposalId, action, proposal: proposalKind, memo: null },
        gas: DAO_VOTE_GAS,
        deposit: "0",
      },
    }],
  });
  await refreshOmniReads();
  return outcome.transaction_outcome.id;
}

/** Direct call on the vault by a council member (veto, emergency pause). */
export async function signVaultCall(
  signerId: string,
  vaultAccountId: string,
  methodName: "veto_rule_change" | "pause" | "veto_operation" | "co_sign",
  args: Record<string, unknown>,
): Promise<string> {
  const wallet = await transactionWallet();
  const outcome = await wallet.signAndSendTransaction({
    signerId,
    receiverId: vaultAccountId,
    actions: [{
      type: "FunctionCall",
      params: { methodName, args, gas: "50000000000000", deposit: "0" },
    }],
  });
  await refreshOmniReads();
  return outcome.transaction_outcome.id;
}

/** A call from the connected wallet to any contract (shares: buy, lock, unlock, claim). */
export async function signContractCall(
  signerId: string,
  receiverId: string,
  methodName: string,
  args: Record<string, unknown>,
  options: { deposit?: string; gas?: string } = {},
): Promise<string> {
  const wallet = await transactionWallet();
  const outcome = await wallet.signAndSendTransaction({
    signerId,
    receiverId,
    actions: [{
      type: "FunctionCall",
      params: { methodName, args, gas: options.gas ?? "150000000000000", deposit: options.deposit ?? "0" },
    }],
  });
  await refreshOmniReads();
  return outcome.transaction_outcome.id;
}

/** The API caches NEAR reads; drop them after a member's own transaction so the page shows it at once. */
async function refreshOmniReads(): Promise<void> {
  await api("/v1/console/omniroles/refresh", { method: "POST", body: "{}" }).catch(() => undefined);
}
