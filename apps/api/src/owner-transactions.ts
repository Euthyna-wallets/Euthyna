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
 * The RPCs only say when to act. Vaults from before these methods have none: nothing to follow.
 */
import { base58Encode, type SolanaRpc } from "@euthyna/sdk";

type OwnerTx = {
  sequence: number;
  state: "Scheduled" | "Signing" | "Signed";
  execute_after_ns: string;
  expires_at_ns: string;
  signed_at_ns: string | null;
  signed_transaction: string | null;
};
type SolanaTx = OwnerTx & { signature: string | null };
type NearTx = OwnerTx & { hash: string | null };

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
const UNSUPPORTED_RECHECK_MS = 10 * 60_000;
/** The vault lets a typed data be signed again a minute after; the worker waits two. */
const TYPED_RESIGN_AFTER_MS = 2 * 60_000;

const fromBase64 = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));

export class OwnerTransactions {
  /** NEAR transactions seen on chain, and how many times each was signed: by vault and sequence. */
  private readonly landed = new Set<string>();
  private readonly signatures = new Map<string, number>();
  /** Vaults from before these methods, until when they are read again (an upgrade adds them: `forget`). */
  private readonly unsupported = new Map<string, number>();

  constructor(
    private readonly near: OwnerTransactionsNear,
    private readonly solana: SolanaRpc,
    private readonly log: (event: string, fields: Record<string, unknown>) => void = (event, fields) => console.log(JSON.stringify({ event, ...fields })),
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** The vault's code may have changed (a rule ran, an upgrade among them): read it again. */
  forget(vault: string): void {
    for (const key of [...this.unsupported.keys()]) if (key.startsWith(`${vault} `)) this.unsupported.delete(key);
  }

  async follow(vault: string): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    const [solana, near, typed] = await Promise.all([this.followSolana(vault), this.followNear(vault), this.followTypedData(vault)]);
    return { hashes: [...solana.hashes, ...near.hashes, ...typed.hashes], nextDueNs: [...solana.nextDueNs, ...near.nextDueNs, ...typed.nextDueNs] };
  }

  /** A version without this method has none: it is not read again for a while (per method). */
  private async list<T>(vault: string, method: string): Promise<T[]> {
    const key = `${vault} ${method}`;
    if ((this.unsupported.get(key) ?? 0) > this.now()) return [];
    try {
      return (await this.near.viewFunction<T[] | null>(vault, method, { limit: 20 })) ?? [];
    } catch (error) {
      if (/MethodNotFound|MethodResolveError/.test(String(error))) this.unsupported.set(key, this.now() + UNSUPPORTED_RECHECK_MS);
      return [];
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
