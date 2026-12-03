import { Buffer } from "buffer";
import { KeyPair, Near, keyStores, transactions } from "near-api-js";
import { internalActionToNaj, serializeNep413, setupWalletSelector, type SignedMessage, type WalletSelector } from "@near-wallet-selector/core";
import { setupHotWallet } from "@near-wallet-selector/hot-wallet";
import { setupIntearWallet } from "@near-wallet-selector/intear-wallet";
import { setupMeteorWallet } from "@near-wallet-selector/meteor-wallet";
import { setupMyNearWallet } from "@near-wallet-selector/my-near-wallet";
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
/** The NEAR wallet the person picked in the console's wallet chooser (a selector module id). */
let chosenNearModule: string | undefined;

export function nearSelector(): Promise<WalletSelector> {
  selectorPromise ??= setupWalletSelector({
    // The console is built for one network, as its server serves one.
    network: import.meta.env.VITE_NEAR_NETWORK === "mainnet" ? "mainnet" : "testnet",
    modules: [setupMeteorWallet(), setupHotWallet(), setupIntearWallet(), setupMyNearWallet()],
  });
  return selectorPromise;
}

/** The NEAR wallets the selector offers, each with its own name and icon, and whether it is installed. */
export async function nearModules(): Promise<Array<{ id: string; name: string; iconUrl: string | null; available: boolean; downloadUrl: string | null }>> {
  const selector = await nearSelector();
  return selector.store.getState().modules
    .filter((module) => !module.metadata.deprecated)
    .map((module) => ({
      id: module.id,
      name: module.metadata.name,
      iconUrl: module.metadata.iconUrl || null,
      available: module.metadata.available,
      downloadUrl: "downloadUrl" in module.metadata ? String(module.metadata.downloadUrl) : null,
    }));
}

/** Connects the NEAR wallet picked (or the one last used) and returns its accounts. */
export async function connectNearWallet(moduleId?: string): Promise<string[]> {
  const selector = await nearSelector();
  if (moduleId) chosenNearModule = moduleId;
  const state = selector.store.getState();
  const id = chosenNearModule ?? state.selectedWalletId ?? undefined;
  if (state.accounts.length && (!id || id === state.selectedWalletId)) return state.accounts.map((account) => account.accountId);
  if (!id) throw new Error("Choose a NEAR wallet first");
  const wallet = await selector.wallet(id);
  // Only browser, injected and bridge wallets are offered: none takes hardware accounts.
  const accounts = await (wallet.signIn as (params: { contractId?: string }) => Promise<Array<{ accountId: string }>>)({});
  return accounts.map((account) => account.accountId);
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
  return selectorTransactions(await (await nearSelector()).wallet(chosenNearModule));
}

/**
 * Wallet Selector 10 takes near-api-js actions (`@near-js/transactions`), no longer its own
 * `{ type, params }` objects: they are converted here with its own `internalActionToNaj`.
 */
export function selectorTransactions(wallet: {
  signAndSendTransaction(input: { signerId?: string; receiverId?: string; actions: unknown[] }): Promise<unknown>;
  signAndSendTransactions(input: { transactions: Array<{ signerId?: string; receiverId: string; actions: unknown[] }> }): Promise<unknown>;
}): E2eNearWallet {
  const naj = (actions: WalletAction[]) => actions.map((action) => internalActionToNaj(action as Parameters<typeof internalActionToNaj>[0]));
  return {
    getAccounts: async () => [],
    signAndSendTransaction: async (input) =>
      (await wallet.signAndSendTransaction({ ...input, actions: naj(input.actions) })) as Awaited<ReturnType<E2eNearWallet["signAndSendTransaction"]>>,
    signAndSendTransactions: async (input) =>
      (await wallet.signAndSendTransactions({ transactions: input.transactions.map((item) => ({ ...item, actions: naj(item.actions) })) })) as Awaited<ReturnType<E2eNearWallet["signAndSendTransactions"]>>,
  };
}

/** NEP-413 signature from the connected NEAR wallet (sign-in). */
export async function signNearMessage(input: { message: string; recipient: string; nonceBase64: string }): Promise<SignedMessage> {
  const params = { message: input.message, recipient: input.recipient, nonce: Buffer.from(input.nonceBase64, "base64") };
  const injected = e2eNear();
  const signed = injected?.signMessage
    ? await injected.signMessage(params)
    : demoWalletsEnabled()
      ? await (await generatedNear()).signMessage!(params)
      : await (await nearSelector()).wallet(chosenNearModule).then((wallet) => wallet.signMessage(params));
  if (!signed) throw new Error("The NEAR wallet did not return a signature");
  return signed;
}

/** Direct call on the vault by a council member (veto, emergency pause). */
export async function signVaultCall(
  signerId: string,
  vaultAccountId: string,
  methodName: "veto_rule_change" | "pause" | "veto_operation" | "co_sign" | "co_sign_held",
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

/** The API caches NEAR reads; drop them after a member's own transaction so the page shows it at once. */
async function refreshOmniReads(): Promise<void> {
  await api("/v1/console/omniroles/refresh", { method: "POST", body: "{}" }).catch(() => undefined);
}
