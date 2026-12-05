/**
 * The owners' Solana and NEAR transactions (what a dApp asked the account to sign, voted by its
 * owners), carried to their chain once the vault's rule delay has passed:
 *
 * - due → `start_owner_solana_transaction` with a fresh blockhash, `start_owner_near_transaction`
 *   with a final block hash (permissionless on chain; the vault decides, MPC signs);
 * - signed → sent, again while it may still land (a Solana blockhash lasts about a minute);
 * - a NEAR one that has not landed a few minutes later → signed again with a newer block hash: the
 *   vault keeps its nonce, so at most one of them lands.
 *
 * Agents' operations the role holds (vault version 13, `holds.rs`): once co-signed if asked and past
 * the delay, `release_held` (a Solana one with a fresh blockhash); expired ones are dropped. And the
 * CoW cancellations the vault signed when an agent's signatures were revoked are sent to CoW's
 * orderbook (`DELETE /api/v1/orders`), once each.
 *
 * The RPCs only say when to act. Vaults from before these methods have none: nothing to follow.
 */
import { base58Encode, type SolanaRpc } from "@euthyna/sdk";

import { bip322Simple, type BitcoinApi } from "./bitcoin.js";

type OwnerTx = {
  sequence: number;
  state: "Scheduled" | "Signing" | "Signed";
  execute_after_ns: string;
  expires_at_ns: string;
  signed_at_ns: string | null;
  signed_transaction: string | null;
};
type SolanaTx = OwnerTx & { signature: string | null };
type BitcoinTx = { sequence: number; state: "Scheduled" | "Signing" | "Signed"; execute_after_ns: string; expires_at_ns: string; signatures: Array<string | null>; asked_at_ns: string[]; signed_transaction: string | null; txid: string | null };
type NearTx = OwnerTx & { hash: string | null };
type HeldKind = "TypedData" | "Hyperliquid" | "NearTransfer" | "Solana" | "SolanaProgram" | { NearCall: { gas_tgas: number } };
type Held = { op_id: number[]; kind: HeldKind; needs_cosign: boolean; cosigned_by: string | null; release_after_ns: string; expires_at_ns: string };
type Cancellation = { op_id: number[]; intent: { CowCancellation?: { chain_id: number; order_uids: number[][] } }; signature: { r: number[]; s: number[]; v: number } | null };

/** CoW's orderbook per chain (docs.cow.fi, orderbook API): where cancellations are sent. */
export const COW_ORDERBOOK: Record<number, string> = {
  1: "https://api.cow.fi/mainnet",
  100: "https://api.cow.fi/xdai",
  42161: "https://api.cow.fi/arbitrum_one",
  8453: "https://api.cow.fi/base",
  43114: "https://api.cow.fi/avalanche",
  11155111: "https://api.cow.fi/sepolia",
};
export type CowPost = (url: string, body: Record<string, unknown>) => Promise<number>;
const cowDelete: CowPost = async (url, body) => (await fetch(url, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status;
const hexOf = (bytes: number[]) => `0x${Buffer.from(bytes).toString("hex")}`;
const RELEASE_GAS = "300000000000000";
const COSIGN_RECHECK_NS = 5n * 60n * 1_000_000_000n;

export interface OwnerTransactionsNear {
  viewFunction<T>(accountId: string, methodName: string, args?: Record<string, unknown>): Promise<T>;
  callFunction(contractId: string, methodName: string, args: Record<string, unknown>, gas: string, depositYocto: string): Promise<string>;
  proxyRpc<T>(method: string, params: unknown): Promise<T>;
}

/** A Solana blockhash lasts 150 blocks: a signed transaction is sent again within this window. */
const SOLANA_SEND_WITHIN_MS = 90_000;
/** A NEAR transaction not seen this long after its signature is signed again (same nonce). */
const NEAR_RESIGN_AFTER_MS = 3 * 60_000;
const NEAR_MAX_SIGNATURES = 5;
const START_GAS = "100000000000000";
const FOLLOW_NS = 10_000_000_000n;
/** The vault lets a typed data be signed again a minute after; the worker waits two. */
const TYPED_RESIGN_AFTER_MS = 2 * 60_000;

const fromBase64 = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));

export class OwnerTransactions {
  /** NEAR transactions seen on chain, and how many times each was signed: by vault and sequence. */
  private readonly landed = new Set<string>();
  private readonly signatures = new Map<string, number>();
  /** Cancellations sent to CoW, by vault and operation. */
  private readonly posted = new Set<string>();

  constructor(
    private readonly near: OwnerTransactionsNear,
    private readonly solana: SolanaRpc,
    private readonly log: (event: string, fields: Record<string, unknown>) => void = (event, fields) => console.log(JSON.stringify({ event, ...fields })),
    private readonly now: () => number = () => Date.now(),
    private readonly cow: CowPost = cowDelete,
    /** Where signed Bitcoin transactions are sent. Absent: they are signed and left to their reader. */
    private readonly bitcoin: BitcoinApi | null = null,
  ) {}
  /** Bitcoin transactions sent, by vault and sequence. */
  private readonly broadcast = new Set<string>();

  /** Kept for callers: nothing is remembered about a vault's version any more. */
  forget(_vault: string): void {}

  async follow(vault: string): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    const [solana, near, typed, holds, bitcoin] = await Promise.all([this.followSolana(vault), this.followNear(vault), this.followTypedData(vault), this.followHolds(vault), this.followBitcoin(vault)]);
    await this.followCancellations(vault);
    return { hashes: [...solana.hashes, ...near.hashes, ...typed.hashes, ...holds.hashes, ...bitcoin.hashes], nextDueNs: [...solana.nextDueNs, ...near.nextDueNs, ...typed.nextDueNs, ...holds.nextDueNs, ...bitcoin.nextDueNs] };
  }

  /**
   * The owners' Bitcoin transactions (vault version 17): each input is sent to MPC once the
   * transaction may start (again two minutes later if no signature came back), and the signed
   * transaction is broadcast once, unless the network already knows it.
   */
  private async followBitcoin(vault: string): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    const list = await this.list<BitcoinTx>(vault, "list_owner_bitcoin_transactions");
    const hashes: string[] = [];
    const nextDueNs: bigint[] = [];
    const now = this.nowNs();
    for (const tx of list) {
      const key = `${vault}:${tx.sequence}`;
      if (tx.state === "Signed") {
        if (!this.bitcoin || this.broadcast.has(key) || !tx.signed_transaction || !tx.txid) continue;
        try {
          if (!(await this.bitcoin.status(tx.txid)).known) await this.bitcoin.broadcast(Buffer.from(tx.signed_transaction, "base64").toString("hex"));
          this.broadcast.add(key);
          this.log("owner_tx.bitcoin_broadcast", { vault, sequence: tx.sequence, txid: tx.txid });
        } catch (error) {
          // The network already has it, or has spent its coins (this transaction, mined, or another one):
          // sending it again cannot help. An API that answered "unknown" for a mined transaction got here.
          if (/inputs-missingorspent|already in block chain|txn-already-known|txn-already-in-mempool|txn-mempool-conflict/i.test(String(error))) {
            this.broadcast.add(key);
            this.log("owner_tx.bitcoin_not_resent", { vault, sequence: tx.sequence, txid: tx.txid, message: String(error).slice(0, 200) });
            continue;
          }
          // The API out of reach: said, and tried again later while it may still be valid.
          this.log("owner_tx.bitcoin_broadcast_failed", { vault, sequence: tx.sequence, txid: tx.txid, message: String(error).slice(0, 200) });
          if (now <= BigInt(tx.expires_at_ns)) nextDueNs.push(now + 6n * FOLLOW_NS);
          else this.broadcast.add(key);
        }
        continue;
      }
      if (now > BigInt(tx.expires_at_ns)) continue;
      // An agent's payment its role holds has no date yet: `release_held` gives it one.
      if (BigInt(tx.execute_after_ns) === NOT_YET) continue;
      if (BigInt(tx.execute_after_ns) > now) {
        nextDueNs.push(BigInt(tx.execute_after_ns));
        continue;
      }
      for (const [index, signature] of tx.signatures.entries()) {
        if (signature) continue;
        const asked = Number(BigInt(tx.asked_at_ns[index] ?? "0") / 1_000_000n);
        if (asked !== 0 && this.now() - asked < TYPED_RESIGN_AFTER_MS) continue;
        hashes.push(await this.near.callFunction(vault, "start_owner_bitcoin_input", { sequence: tx.sequence, index }, START_GAS, "0"));
        this.log("owner_tx.bitcoin_input_started", { vault, sequence: tx.sequence, index });
      }
      nextDueNs.push(now + FOLLOW_NS);
    }
    return { hashes, nextDueNs };
  }

  /** Held agent operations: released once co-signed (if asked) and due, dropped once expired. */
  private async followHolds(vault: string): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    const holds = await this.list<Held>(vault, "list_held_operations");
    const hashes: string[] = [];
    const nextDueNs: bigint[] = [];
    const now = this.nowNs();
    for (const hold of holds) {
      if (now > BigInt(hold.expires_at_ns)) {
        hashes.push(await this.near.callFunction(vault, "drop_expired_hold", { op_id: hold.op_id }, START_GAS, "0"));
        continue;
      }
      // Waiting for a person: read again within five minutes of a co-signature.
      if (hold.needs_cosign && !hold.cosigned_by) {
        nextDueNs.push(now + COSIGN_RECHECK_NS);
        continue;
      }
      if (BigInt(hold.release_after_ns) > now) {
        nextDueNs.push(BigInt(hold.release_after_ns));
        continue;
      }
      const solana = hold.kind === "Solana" || hold.kind === "SolanaProgram";
      const recent_blockhash = solana ? (await this.solana<{ value: { blockhash: string } }>("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash : null;
      try {
        hashes.push(await this.near.callFunction(vault, "release_held", { op_id: hold.op_id, recent_blockhash }, RELEASE_GAS, "0"));
        this.log("held.released", { vault, op: hexOf(hold.op_id).slice(2) });
      } catch (error) {
        // A suspended agent's operation stays held until it expires: nothing to retry now.
        this.log("held.release_failed", { vault, op: hexOf(hold.op_id).slice(2), message: String(error).slice(0, 160) });
      }
    }
    return { hashes, nextDueNs };
  }

  /** CoW cancellations the vault signed, sent to the orderbook once each. */
  private async followCancellations(vault: string): Promise<void> {
    let list: Cancellation[];
    try {
      list = (await this.near.viewFunction<Cancellation[] | null>(vault, "list_typed_cancellations", {})) ?? [];
    } catch (error) {
      if (/MethodNotFound|MethodResolveError/.test(String(error))) return;
      throw error;
    }
    for (const op of list) {
      const key = `${vault}:${hexOf(op.op_id)}`;
      const cancellation = op.intent.CowCancellation;
      if (!cancellation || !op.signature || this.posted.has(key)) continue;
      const base = COW_ORDERBOOK[cancellation.chain_id];
      if (!base) {
        this.posted.add(key);
        this.log("cow.cancellation_no_orderbook", { vault, chainId: cancellation.chain_id });
        continue;
      }
      const signature = hexOf([...op.signature.r, ...op.signature.s, op.signature.v]);
      const status = await this.cow(`${base}/api/v1/orders`, { orderUids: cancellation.order_uids.map(hexOf), signature, signingScheme: "eip712" }).catch(() => 0);
      // 200: cancelled; 4xx: already filled, cancelled or unknown — nothing more to send.
      if (status >= 200 && status < 500) this.posted.add(key);
      this.log("cow.cancellation_sent", { vault, chainId: cancellation.chain_id, orders: cancellation.order_uids.length, status });
    }
  }

  /**
   * A version without this method has none. Not remembered: right after an upgrade the final blocks
   * still show the old code for a few seconds, and remembering that held a message signed after the
   * upgrade for the whole wait (e2e, 2 December). Three empty reads a pass cost less.
   */
  private async list<T>(vault: string, method: string): Promise<T[]> {
    try {
      return (await this.near.viewFunction<T[] | null>(vault, method, { limit: 20 })) ?? [];
    } catch (error) {
      if (/MethodNotFound|MethodResolveError/.test(String(error))) return [];
      throw error;
    }
  }

  private nowNs(): bigint {
    return BigInt(this.now()) * 1_000_000n;
  }

  private async followSolana(vault: string): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    const list = await this.list<SolanaTx>(vault, "list_owner_solana_transactions");
    const hashes: string[] = [];
    const nextDueNs: bigint[] = [];
    const now = this.nowNs();
    for (const tx of list) {
      if (tx.state === "Scheduled" && now <= BigInt(tx.expires_at_ns)) {
        if (BigInt(tx.execute_after_ns) > now) {
          nextDueNs.push(BigInt(tx.execute_after_ns));
          continue;
        }
        // Read just before the call: MPC signs within seconds, the blockhash lasts about a minute.
        const { value } = await this.solana<{ value: { blockhash: string } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
        hashes.push(await this.near.callFunction(vault, "start_owner_solana_transaction", { sequence: tx.sequence, recent_blockhash: value.blockhash }, START_GAS, "0"));
        this.log("owner_tx.solana_started", { vault, sequence: tx.sequence });
        nextDueNs.push(now + FOLLOW_NS);
        continue;
      }
      if (tx.state !== "Signed" || !tx.signed_transaction || !tx.signed_at_ns) continue;
      const age = this.now() - Number(BigInt(tx.signed_at_ns) / 1_000_000n);
      if (age > SOLANA_SEND_WITHIN_MS) continue;
      await this.solana<string>("sendTransaction", [tx.signed_transaction, { encoding: "base64", skipPreflight: true, maxRetries: 0 }]).catch(() => undefined);
      nextDueNs.push(now + FOLLOW_NS);
    }
    return { hashes, nextDueNs };
  }

  /** EIP-712 messages: started once due; asked again when MPC gave no signature (the same digest). */
  private async followTypedData(vault: string): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    const list = await this.list<OwnerTx>(vault, "list_owner_typed_data");
    const hashes: string[] = [];
    const nextDueNs: bigint[] = [];
    const now = this.nowNs();
    for (const message of list) {
      if (message.state === "Signed" || now > BigInt(message.expires_at_ns)) continue;
      if (message.state === "Scheduled" && BigInt(message.execute_after_ns) > now) {
        nextDueNs.push(BigInt(message.execute_after_ns));
        continue;
      }
      const age = message.signed_at_ns ? this.now() - Number(BigInt(message.signed_at_ns) / 1_000_000n) : Infinity;
      if (message.state === "Scheduled" || age >= TYPED_RESIGN_AFTER_MS) {
        hashes.push(await this.near.callFunction(vault, "start_owner_typed_data", { sequence: message.sequence }, START_GAS, "0"));
        this.log("owner_tx.typed_data_started", { vault, sequence: message.sequence });
      }
      nextDueNs.push(now + FOLLOW_NS);
    }
    return { hashes, nextDueNs };
  }

  private async followNear(vault: string): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    const list = await this.list<NearTx>(vault, "list_owner_near_transactions");
    if (!list.length) return { hashes: [], nextDueNs: [] };
    const wallet = await this.near.viewFunction<{ account_id: string | null } | null>(vault, "get_near_wallet", {}).catch(() => null);
    const signer = wallet?.account_id;
    if (!signer) return { hashes: [], nextDueNs: [] };
    const hashes: string[] = [];
    const nextDueNs: bigint[] = [];
    const now = this.nowNs();
    const blockHash = async () => (await this.near.proxyRpc<{ header: { hash: string } }>("block", { finality: "final" })).header.hash;
    for (const tx of list) {
      const key = `${vault}:${tx.sequence}`;
      if (this.landed.has(key) || now > BigInt(tx.expires_at_ns)) continue;
      if (tx.state === "Scheduled") {
        if (BigInt(tx.execute_after_ns) > now) {
          nextDueNs.push(BigInt(tx.execute_after_ns));
          continue;
        }
        hashes.push(await this.near.callFunction(vault, "start_owner_near_transaction", { sequence: tx.sequence, block_hash: await blockHash() }, START_GAS, "0"));
        this.signatures.set(key, 1);
        this.log("owner_tx.near_started", { vault, sequence: tx.sequence });
        nextDueNs.push(now + FOLLOW_NS);
        continue;
      }
      if (!tx.signed_at_ns) continue;
      if (tx.signed_transaction && tx.hash) {
        const txHash = base58Encode(fromBase64(tx.hash));
        const seen = await this.near.proxyRpc<unknown>("tx", { tx_hash: txHash, sender_account_id: signer, wait_until: "NONE" }).then(() => true, () => false);
        if (seen) {
          this.landed.add(key);
          this.log("owner_tx.near_landed", { vault, sequence: tx.sequence, txHash });
          continue;
        }
      }
      // Not seen yet, or MPC never answered: sent again, then signed again (same nonce).
      const age = this.now() - Number(BigInt(tx.signed_at_ns) / 1_000_000n);
      const count = this.signatures.get(key) ?? 1;
      if (age >= NEAR_RESIGN_AFTER_MS && count < NEAR_MAX_SIGNATURES) {
        hashes.push(await this.near.callFunction(vault, "start_owner_near_transaction", { sequence: tx.sequence, block_hash: await blockHash() }, START_GAS, "0"));
        this.signatures.set(key, count + 1);
        this.log("owner_tx.near_signed_again", { vault, sequence: tx.sequence, count: count + 1 });
      } else if (age < NEAR_RESIGN_AFTER_MS && tx.signed_transaction) {
        await this.near.proxyRpc("broadcast_tx_async", [tx.signed_transaction]).catch(() => undefined);
      } else {
        continue;
      }
      nextDueNs.push(now + FOLLOW_NS);
    }
    return { hashes, nextDueNs };
  }
}

const iso = (ns: string | null) => (ns === null ? null : new Date(Number(BigInt(ns) / 1_000_000n)).toISOString());
const state = (value: string) => value.toLowerCase();

type NearActionView = { FunctionCall?: { method_name: string; args: string; gas: string; deposit: string }; Transfer?: { deposit: string } };

/** An owner transaction as the API shows it: dates in ISO 8601, a signature and a hash in base58. */
const NOT_YET = (1n << 64n) - 1n;
/** `bip322`, where an EIP-712 message has its domain separator: a message signed by the Bitcoin address. */
const BIP322_MARKER = `0x${Buffer.from("bip322").toString("hex")}`;

/**
 * What a kept message is, and for a Bitcoin one its BIP-322 signature: assembled here from the
 * digest and the 65 bytes the vault keeps, so anyone can check it with the address alone.
 */
export async function typedDataView(raw: Record<string, unknown>): Promise<Record<string, unknown>> {
  const view = ownerTransactionView("typed-data", raw) as { domain_separator: string; digest: string; signature: string | null };
  const kind = view.domain_separator === BIP322_MARKER ? "bitcoin_message" : view.domain_separator === "0x" ? "personal_message" : "typed_data";
  if (kind !== "bitcoin_message" || !view.signature) return { ...view, kind };
  const made = await bip322Simple(view.digest as `0x${string}`, view.signature as `0x${string}`).catch(() => null);
  return { ...view, kind, bip322_signature: made?.signature ?? null, bip322_witness: made?.witness ?? null };
}

export function ownerTransactionView(chain: "solana" | "near" | "typed-data", raw: Record<string, unknown>): Record<string, unknown> {
  if (chain === "typed-data") {
    const message = raw as OwnerTx & { chain_id: number; domain_separator: string; struct_hash: string; digest: string; signature: string | null };
    const hex = (base64: string | null) => (base64 === null ? null : `0x${Buffer.from(base64, "base64").toString("hex")}`);
    return {
      sequence: message.sequence,
      state: state(message.state),
      execute_after: iso(message.execute_after_ns),
      expires_at: iso(message.expires_at_ns),
      signed_at: iso(message.signed_at_ns),
      chain_id: message.chain_id,
      domain_separator: hex(message.domain_separator),
      struct_hash: hex(message.struct_hash),
      digest: hex(message.digest),
      signature: hex(message.signature),
    };
  }
  const tx = raw as OwnerTx & Partial<SolanaTx & NearTx> & { message?: string; receiver_id?: string; actions?: NearActionView[]; nonce?: string | null };
  const common = {
    sequence: tx.sequence,
    state: state(tx.state),
    execute_after: iso(tx.execute_after_ns),
    expires_at: iso(tx.expires_at_ns),
    signed_at: iso(tx.signed_at_ns),
    signed_transaction: tx.signed_transaction,
  };
  if (chain === "solana") {
    return { ...common, message: tx.message, signature: tx.signature ? base58Encode(fromBase64(tx.signature)) : null };
  }
  return {
    ...common,
    receiver_id: tx.receiver_id,
    actions: (tx.actions ?? []).map((action) => action.FunctionCall
      ? { type: "FunctionCall", method_name: action.FunctionCall.method_name, args: action.FunctionCall.args, gas: String(action.FunctionCall.gas), deposit: String(action.FunctionCall.deposit) }
      : { type: "Transfer", deposit: String(action.Transfer?.deposit ?? "0") }),
    nonce: tx.nonce ?? null,
    hash: tx.hash ? base58Encode(fromBase64(tx.hash)) : null,
  };
}
