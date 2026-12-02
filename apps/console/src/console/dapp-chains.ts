/**
 * Solana and NEAR dApps (WalletConnect), beside EVM: what the account offers a session and what it
 * reads of a request, before anything is proposed to the owners.
 *
 * Solana (https://docs.reown.com/advanced/multichain/rpc-reference/solana-rpc): transactions are
 * base64; the vault signs a dApp's message as built, with a fresh blockhash, so the dApp gets back
 * the signed transaction (`solana_signTransaction`) or its signature (`…AndSend…`). Messages are
 * not signed.
 *
 * NEAR (https://docs.reown.com/advanced/multichain/rpc-reference/near-rpc): transactions come as
 * borsh bytes (`transactions.Transaction.encode()`), as `{ type: "Buffer", data: [...] }`. The vault
 * writes the transaction itself (its own nonce and block hash) with the dApp's receiver and
 * actions, function calls and transfers only, and the dApp gets that signed transaction. `near_signIn`
 * would add a key to the account: refused.
 */
import type { Account } from "./api.js";

export const SOLANA_SEND_METHODS = ["solana_signAndSendTransaction", "solana_signTransaction", "solana_signAllTransactions"];
export const SOLANA_ACCOUNT_METHODS = ["solana_getAccounts", "solana_requestAccounts"];
export const SOLANA_REFUSED_METHODS = ["solana_signMessage"];
export const NEAR_SEND_METHODS = ["near_signTransaction", "near_signTransactions"];
export const NEAR_ACCOUNT_METHODS = ["near_getAccounts", "near_signOut"];
export const NEAR_REFUSED_METHODS = ["near_signIn", "near_signMessage", "near_verifyOwner"];

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let out = "";
  while (value > 0n) {
    out = B58[Number(value % 58n)]! + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}
export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
export const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));

/** The account's Solana address and its network, when derived. */
export function solanaWalletOf(wallets: Account["wallets"]): { network: string; address: string } | null {
  const wallet = wallets.find((item) => item.network.startsWith("solana:") && item.address);
  return wallet ? { network: wallet.network, address: wallet.address! } : null;
}

/** The account's NEAR address for apps (an implicit account, labelled `apps`), when derived. */
export function nearAppsWalletOf(wallets: Account["wallets"]): { network: string; accountId: string; publicKey: string } | null {
  const wallet = wallets.find((item) => item.network.startsWith("near:") && item.label === "apps" && item.address && /^[0-9a-f]{64}$/.test(item.address));
  return wallet ? { network: wallet.network, accountId: wallet.address!, publicKey: `ed25519:${base58(fromHex(wallet.address!))}` } : null;
}

/** The chains of a namespace a dApp asks for (`solana`, `near`), required or optional. */
export function askedChains(proposal: { requiredNamespaces?: Record<string, { chains?: string[] }>; optionalNamespaces?: Record<string, { chains?: string[] }> }, namespace: string): string[] {
  const all = [...Object.entries(proposal.requiredNamespaces ?? {}), ...Object.entries(proposal.optionalNamespaces ?? {})]
    .flatMap(([key, value]) => (key.includes(":") ? [key] : (value.chains ?? [])));
  return [...new Set(all.filter((chain) => chain.startsWith(`${namespace}:`)))];
}

/** Bytes as WalletConnect carries them: a Buffer's JSON, an array, a Uint8Array's JSON, or base64. */
export function bytesOf(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === "string") return fromBase64(value);
  const data = value && typeof value === "object" && "data" in value ? (value as { data: unknown }).data : value;
  const list = Array.isArray(data) ? data : data && typeof data === "object" ? Object.values(data as Record<string, unknown>) : null;
  if (!list || !list.every((byte) => Number.isInteger(byte) && (byte as number) >= 0 && (byte as number) < 256)) throw new Error("The dApp sent bytes that cannot be read");
  return Uint8Array.from(list as number[]);
}

/** A Buffer's JSON, as NEAR dApps read the answer. */
export const bufferJson = (bytes: Uint8Array) => ({ type: "Buffer" as const, data: Array.from(bytes) });

// ---- Solana ----

function compactU16(bytes: Uint8Array, at: number): [number, number] | null {
  let value = 0;
  for (let i = 0; i < 3; i++) {
    const byte = bytes[at + i];
    if (byte === undefined) return null;
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return [value, i + 1];
  }
  return null;
}

/** Where a message's blockhash is, its fee payer and its signers (at most 8); throws what the vault would refuse. */
export function solanaMessageParts(message: Uint8Array): { payer: string; blockhashAt: number; signers: string[] } {
  let at = message[0] === 0x80 ? 1 : 0;
  if (!at && (message[0] ?? 0) & 0x80) throw new Error("The dApp's Solana transaction has a version the account does not sign");
  const signers = message[at] ?? 0;
  if (signers < 1 || signers > 8) throw new Error("The dApp's Solana transaction has more signers than the account signs with");
  at += 3;
  const count = compactU16(message, at);
  if (!count || count[0] < signers || message.length < at + count[1] + 32 * count[0] + 32) throw new Error("The dApp sent a Solana transaction that cannot be read");
  at += count[1];
  const keys = Array.from({ length: signers }, (_, index) => base58(message.subarray(at + 32 * index, at + 32 * index + 32)));
  return { payer: keys[0]!, blockhashAt: at + 32 * count[0], signers: keys };
}

/**
 * The transactions of a Solana request, as base64 wires. `address` pays and signs alone, or (vault
 * version 15) is one of several signers of a transaction the dApp sends itself.
 */
export function solanaRequestOf(method: string, params: unknown, address: string): string[] {
  const p = (params ?? {}) as { transaction?: unknown; transactions?: unknown };
  const wires = method === "solana_signAllTransactions" ? p.transactions : [p.transaction];
  if (!Array.isArray(wires) || !wires.length || wires.length > 10 || !wires.every((wire) => typeof wire === "string")) throw new Error("The dApp sent no transaction");
  return (wires as string[]).map((wire) => {
    const message = solanaMessageOfWire(fromBase64(wire));
    const { signers } = solanaMessageParts(message);
    if (signers.length === 1 && signers[0] !== address) throw new Error("The dApp's transaction is paid by another account than this one");
    if (!signers.includes(address)) throw new Error("The dApp's transaction is not signed by this account");
    // With other signers the account only adds its signature: the dApp gathers the rest and sends.
    if (signers.length > 1 && method === "solana_signAndSendTransaction") throw new Error("The dApp's transaction has other signers: the account can sign it, not send it");
    return wire;
  });
}

/** A transaction as wallets get it: its signatures (a count, 64 bytes each), then its message. */
export function solanaMessageOfWire(wire: Uint8Array): Uint8Array {
  const count = compactU16(wire, 0);
  if (!count || wire.length <= count[1] + 64 * count[0]) throw new Error("The dApp sent a Solana transaction that cannot be read");
  return wire.subarray(count[1] + 64 * count[0]);
}

/** Whether a message the vault signed is the one asked, but for the blockhash it wrote in (only when the account signs alone). */
export function sameSolanaMessage(asked: Uint8Array, signed: Uint8Array): boolean {
  if (asked.length !== signed.length) return false;
  const { blockhashAt, signers } = solanaMessageParts(asked);
  return asked.every((byte, index) => (signers.length === 1 && index >= blockhashAt && index < blockhashAt + 32) || byte === signed[index]);
}

/**
 * The vault's signed transaction with the signatures the dApp's wire already carried: the vault
 * fills only the account's slot, and the other signers' stay as the dApp sent them.
 */
export function withOtherSignatures(askedWire: Uint8Array, signedWire: Uint8Array): Uint8Array {
  const asked = compactU16(askedWire, 0);
  const signed = compactU16(signedWire, 0);
  if (!asked || !signed || asked[0] !== signed[0] || signed[0] < 2) return signedWire;
  const out = Uint8Array.from(signedWire);
  for (let index = 0; index < signed[0]; index += 1) {
    const mine = out.subarray(signed[1] + 64 * index, signed[1] + 64 * index + 64);
    if (mine.some((byte) => byte !== 0)) continue;
    out.set(askedWire.subarray(asked[1] + 64 * index, asked[1] + 64 * index + 64), signed[1] + 64 * index);
  }
  return out;
}

// ---- NEAR ----

export type NearActionInput =
  | { type: "FunctionCall"; method_name: string; args: string; gas: string; deposit: string }
  | { type: "Transfer"; deposit: string };
export type NearTransactionInput = { receiver_id: string; actions: NearActionInput[] };

const NEAR_ACTION_NAMES = ["CreateAccount", "DeployContract", "FunctionCall", "Transfer", "Stake", "AddKey", "DeleteKey", "DeleteAccount", "Delegate"];

/** A NEAR transaction (borsh, V0) a dApp asks to sign from `signer`: its receiver and actions. */
export function nearTransactionOf(bytes: Uint8Array, signer: string): NearTransactionInput {
  let at = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (length: number) => {
    if (at + length > bytes.length) throw new Error("The dApp sent a NEAR transaction that cannot be read");
  };
  const u32 = () => {
    need(4);
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const u64 = () => {
    need(8);
    const value = view.getBigUint64(at, true);
    at += 8;
    return value;
  };
  const u128 = () => {
    const low = u64();
    return (u64() << 64n) + low;
  };
  const raw = (length: number) => {
    need(length);
    const out = bytes.subarray(at, at + length);
    at += length;
    return out;
  };
  const text = () => new TextDecoder("utf-8", { fatal: true }).decode(raw(u32()));
  const signerId = text();
  if (signerId !== signer) throw new Error(`The dApp asks ${signerId} to sign, not this account's NEAR address`);
  const keyType = raw(1)[0];
  raw(keyType === 0 ? 32 : 64);
  u64(); // nonce: the vault chooses its own
  const receiver = text();
  raw(32); // block hash: the vault takes a recent one
  const count = u32();
  if (!count || count > 16) throw new Error("The dApp's NEAR transaction has no action, or too many");
  const actions: NearActionInput[] = [];
  for (let i = 0; i < count; i++) {
    const tag = raw(1)[0]!;
    if (tag === 2) {
      const method = text();
      const args = raw(u32());
      const gas = u64();
      actions.push({ type: "FunctionCall", method_name: method, args: toBase64(args), gas: gas.toString(), deposit: u128().toString() });
    } else if (tag === 3) {
      actions.push({ type: "Transfer", deposit: u128().toString() });
    } else {
      throw new Error(`The dApp asks for ${NEAR_ACTION_NAMES[tag] ?? "an action"}: this account signs only calls and transfers for dApps`);
    }
  }
  if (at !== bytes.length) throw new Error("The dApp sent a NEAR transaction that cannot be read");
  return { receiver_id: receiver, actions };
}

/** The transactions of a NEAR request (`near_signTransaction` or `…Transactions`). */
export function nearRequestOf(method: string, params: unknown, signer: string): NearTransactionInput[] {
  const p = (params ?? {}) as { transaction?: unknown; transactions?: unknown };
  const list = method === "near_signTransactions" ? (Array.isArray(p.transactions) ? p.transactions : Array.isArray(params) ? params : null) : [p.transaction];
  if (!list || !list.length || list.length > 10 || list.some((item) => item === undefined)) throw new Error("The dApp sent no transaction");
  return list.map((item) => nearTransactionOf(bytesOf(item), signer));
}

const YOCTO = 10n ** 24n;
const near = (yocto: string) => {
  const value = BigInt(yocto);
  const fraction = (value % YOCTO).toString().padStart(24, "0").replace(/0+$/, "");
  return `${value / YOCTO}${fraction ? `.${fraction}` : ""} NEAR`;
};

/** What the person reads of NEAR transactions before proposing them. */
export function describeNear(transactions: NearTransactionInput[]): string[] {
  return [
    ...transactions.flatMap((transaction) => [
      `To ${transaction.receiver_id}`,
      ...transaction.actions.map((action) => action.type === "Transfer"
        ? `  · sends ${near(action.deposit)}`
        : `  · calls ${action.method_name}${BigInt(action.deposit) > 0n ? `, attaching ${near(action.deposit)}` : ""}`),
    ]),
    "The owners sign it, then it is signed from the account's NEAR address and sent.",
  ];
}

/** Whether a transaction the vault keeps is the one asked. */
export function sameNearTransaction(asked: NearTransactionInput, kept: { receiver_id: string; actions: NearActionInput[] }): boolean {
  return asked.receiver_id === kept.receiver_id && JSON.stringify(asked.actions) === JSON.stringify(kept.actions);
}
