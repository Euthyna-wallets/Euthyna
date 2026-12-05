/**
 * Bitcoin (vault versions 17 and 18): the account's native SegWit coins, read from an Esplora API
 * (mempool.space, Blockstream), chosen and laid out as the transaction the owners approve or an
 * agent's role pays; and the BIP-322 signature of a message, from what the vault had signed. The
 * vault computes what is signed; nothing here is trusted by it.
 */
import { concat, hexToBytes, recoverPublicKey, ripemd160, sha256, toHex, type Hex } from "viem";

import { scriptOfAddress } from "./psbt.js";

export type Utxo = { txid: string; vout: number; value: number; confirmed: boolean };

export type BitcoinApi = {
  utxos(address: string): Promise<Utxo[]>;
  /** Satoshis per virtual byte for a confirmation within about an hour. */
  feeRate(): Promise<number>;
  /** Broadcasts a signed transaction (hex); resolves to its id. */
  broadcast(rawHex: string): Promise<string>;
  /** Whether the network knows the transaction, and how deep it is. */
  status(txid: string): Promise<{ known: boolean; confirmed: boolean }>;
};

const TIMEOUT_MS = 15_000;

export function esploraApi(base: string, fetcher: typeof fetch = fetch): BitcoinApi {
  const url = (path: string) => `${base.replace(/\/$/, "")}${path}`;
  const get = async (path: string) => fetcher(url(path), { signal: AbortSignal.timeout(TIMEOUT_MS) });
  return {
    async utxos(address) {
      const response = await get(`/address/${address}/utxo`);
      if (!response.ok) throw new Error(`Bitcoin API: ${response.status} reading the coins of ${address}`);
      const list = (await response.json()) as Array<{ txid: string; vout: number; value: number; status: { confirmed: boolean } }>;
      return list.map((coin) => ({ txid: coin.txid, vout: coin.vout, value: coin.value, confirmed: coin.status.confirmed }));
    },
    async feeRate() {
      // mempool.space's own estimate where it exists, Esplora's (by confirmation target) otherwise.
      const recommended = await get("/v1/fees/recommended").catch(() => null);
      if (recommended?.ok) {
        const fees = (await recommended.json()) as { hourFee?: number };
        if (typeof fees.hourFee === "number" && fees.hourFee > 0) return fees.hourFee;
      }
      const response = await get("/fee-estimates");
      if (!response.ok) throw new Error(`Bitcoin API: ${response.status} reading fees`);
      const estimates = (await response.json()) as Record<string, number>;
      return Math.max(1, estimates["6"] ?? estimates["3"] ?? 1);
    },
    async broadcast(rawHex) {
      const response = await fetcher(url("/tx"), { method: "POST", body: rawHex, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await response.text();
      if (!response.ok) throw new Error(`Bitcoin API: ${response.status} ${text.slice(0, 200)}`);
      return text.trim();
    },
    async status(txid) {
      // The transaction itself: `/tx/{txid}/status` answers 200 `{"confirmed":false}` for a
      // transaction no node has seen (mempool.space, seen on testnet4), which would pass for sent.
      const response = await get(`/tx/${txid}`);
      if (response.status === 404) return { known: false, confirmed: false };
      if (!response.ok) throw new Error(`Bitcoin API: ${response.status} reading ${txid}`);
      const tx = (await response.json()) as { txid?: string; status?: { confirmed?: boolean } };
      if (tx.txid !== txid) return { known: false, confirmed: false };
      return { known: true, confirmed: Boolean(tx.status?.confirmed) };
    },
  };
}

/**
 * Several Esplora APIs of one network, in order: each call goes to the first, and to the next
 * only when one cannot be read (out of reach, a timeout, an answer it cannot give). A transaction
 * is the same whichever node relays it.
 */
export function esploraApis(bases: string[], fetcher: typeof fetch = fetch): BitcoinApi {
  if (!bases.length) throw new Error("no Bitcoin API");
  const apis = bases.map((base) => esploraApi(base, fetcher));
  const first = async <T>(call: (api: BitcoinApi) => Promise<T>): Promise<T> => {
    let failure: unknown;
    for (const api of apis) {
      try {
        return await call(api);
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  };
  return {
    utxos: (address) => first((api) => api.utxos(address)),
    feeRate: () => first((api) => api.feeRate()),
    broadcast: (rawHex) => first((api) => api.broadcast(rawHex)),
    status: (txid) => first((api) => api.status(txid)),
  };
}

/** Virtual size of a transaction spending `inputs` native SegWit coins to these output scripts (hex). */
export function virtualSize(inputs: number, outputScripts: string[]): number {
  // 10.5 for the envelope, 68 for each P2WPKH input with its witness, 9 plus its script for each output.
  const outputs = outputScripts.reduce((sum, script) => sum + 9 + script.length / 2, 0);
  return Math.ceil(10.5 + 68 * inputs + outputs);
}

export const MAX_INPUTS = 8;
/** Below this a change output costs more to spend than it holds: it goes to the fee. */
export const CHANGE_DUST = 546;
export const MAX_FEE = 1_000_000;

export type Payment = { address: string; value: number; script: string };
export type Laid = { inputs: Utxo[]; outputs: Array<{ address: string; value: number }>; fee: number; change: number };

export class BitcoinFundsError extends Error {}

/**
 * The transaction that pays `payments` from `coins`: the largest confirmed coins first, change
 * back to the account when it is worth an output. Throws when the coins do not cover it.
 */
export function layOut(coins: Utxo[], payments: Payment[], changeAddress: string, changeScript: string, feeRate: number): Laid {
  if (!(feeRate >= 1 && feeRate <= 1_000)) throw new Error("fee rate: 1 to 1000 satoshis per virtual byte");
  const spend = payments.reduce((sum, payment) => sum + payment.value, 0);
  const usable = coins.filter((coin) => coin.confirmed).sort((a, b) => b.value - a.value || a.txid.localeCompare(b.txid) || a.vout - b.vout);
  const scripts = payments.map((payment) => payment.script);
  const inputs: Utxo[] = [];
  let total = 0;
  for (const coin of usable.slice(0, MAX_INPUTS)) {
    inputs.push(coin);
    total += coin.value;
    const withChange = Math.ceil(virtualSize(inputs.length, [...scripts, changeScript]) * feeRate);
    const without = Math.ceil(virtualSize(inputs.length, scripts) * feeRate);
    const change = total - spend - withChange;
    if (change >= CHANGE_DUST) {
      if (withChange > MAX_FEE) throw new BitcoinFundsError("the fee would pass 0.01 BTC");
      return { inputs, outputs: [...payments.map(({ address, value }) => ({ address, value })), { address: changeAddress, value: change }], fee: withChange, change };
    }
    if (total - spend >= without) {
      // What is left is too small for an output: it goes to the fee.
      const fee = total - spend;
      if (fee > MAX_FEE) throw new BitcoinFundsError("the fee would pass 0.01 BTC");
      return { inputs, outputs: payments.map(({ address, value }) => ({ address, value })), fee, change: 0 };
    }
  }
  const have = usable.reduce((sum, coin) => sum + coin.value, 0);
  throw new BitcoinFundsError(
    usable.length > MAX_INPUTS && have >= spend
      ? `the amount needs more than ${MAX_INPUTS} coins: send it in several transactions`
      : `the account's confirmed coins hold ${have} satoshis: not enough for ${spend} and the fee`,
  );
}

const sha256d = (bytes: Uint8Array): Uint8Array => sha256(sha256(bytes, "bytes"), "bytes");
/** Half the order of secp256k1: a signature's `s` is at most this (BIP-146, and BIP-322's LOW_S). */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * What the vault has MPC sign for a message by a native SegWit address (BIP-322, "simple"): the
 * BIP-143 signature hash of `to_sign`. Exactly the vault's `message_digest`.
 */
export function bip322Digest(keyHash: Uint8Array, message: Uint8Array): Hex {
  if (keyHash.length !== 20) throw new Error("a native SegWit address has a 20-byte key hash");
  const zero4 = new Uint8Array(4);
  const zero8 = new Uint8Array(8);
  const tag = sha256(new TextEncoder().encode("BIP0322-signed-message"), "bytes");
  const messageHash = sha256(concat([tag, tag, message]), "bytes");
  const toSpend = sha256d(concat([
    zero4, Uint8Array.of(1), new Uint8Array(32), Uint8Array.of(0xff, 0xff, 0xff, 0xff), Uint8Array.of(0x22, 0x00, 0x20), messageHash, zero4,
    Uint8Array.of(1), zero8, Uint8Array.of(0x16, 0x00, 0x14), keyHash, zero4,
  ]));
  return toHex(sha256d(concat([
    zero4, sha256d(concat([toSpend, zero4])), sha256d(zero4), toSpend, zero4,
    Uint8Array.of(0x19, 0x76, 0xa9, 0x14), keyHash, Uint8Array.of(0x88, 0xac), zero8, zero4,
    sha256d(Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 1, 0x6a)), zero4, Uint8Array.of(1, 0, 0, 0),
  ])));
}

function derInteger(value: bigint): Uint8Array {
  let hex = value.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const bytes = hexToBytes(`0x${hex}`);
  const body = bytes[0]! & 0x80 ? concat([Uint8Array.of(0), bytes]) : bytes;
  return concat([Uint8Array.of(0x02, body.length), body]);
}

/**
 * The BIP-322 "simple" signature of a message, from the digest the vault signed and the signature
 * it keeps (`r ‖ s ‖ v`, 65 bytes, as for an EVM message). `signature` is what BIP-322 2.0.0 asks
 * of signers (`smp` then base64); `witness` is the same without the prefix, as verifiers written
 * before the prefix read it. `publicKey` is the address's key (33 bytes).
 */
export async function bip322Simple(digest: Hex, signature: Hex): Promise<{ signature: string; witness: string; publicKey: Hex }> {
  const bytes = hexToBytes(signature);
  if (bytes.length !== 65) throw new Error("a signature of 65 bytes (r, s, v)");
  const uncompressed = hexToBytes(await recoverPublicKey({ hash: digest, signature }));
  const publicKey = concat([Uint8Array.of(2 + (uncompressed[64]! & 1)), uncompressed.slice(1, 33)]);
  const r = BigInt(toHex(bytes.slice(0, 32)));
  let s = BigInt(toHex(bytes.slice(32, 64)));
  if (s > N / 2n) s = N - s;
  const body = concat([derInteger(r), derInteger(s)]);
  const der = concat([Uint8Array.of(0x30, body.length), body, Uint8Array.of(0x01)]);
  const stack = concat([Uint8Array.of(2, der.length), der, Uint8Array.of(publicKey.length), publicKey]);
  const witness = btoa(String.fromCharCode(...stack));
  return { signature: `smp${witness}`, witness, publicKey: toHex(publicKey) };
}

/**
 * The key of a native SegWit address (33 bytes), from a digest it signed and the signature (DER,
 * with or without its hash type byte); nothing when the signature is not that address's.
 */
export async function bitcoinKeyOf(digest: `0x${string}`, signature: Uint8Array, address: string): Promise<Uint8Array | null> {
  const own = scriptOfAddress(address);
  if (!own || own.script.length !== 22) return null;
  // DER: 0x30, a length, then r and s as integers.
  const integer = (at: number) => {
    const length = signature[at + 1] ?? 0;
    const value = signature.slice(at + 2, at + 2 + length);
    const trimmed = value.length > 32 ? value.slice(value.length - 32) : value;
    return { bytes: concat([new Uint8Array(32 - trimmed.length), trimmed]), next: at + 2 + length };
  };
  if (signature[0] !== 0x30 || signature[2] !== 0x02) return null;
  const r = integer(2);
  if (signature[r.next] !== 0x02) return null;
  const s = integer(r.next);
  for (const v of [27, 28]) {
    const recovered = await recoverPublicKey({ hash: digest, signature: toHex(concat([r.bytes, s.bytes, Uint8Array.of(v)])) }).catch(() => null);
    if (!recovered) continue;
    const point = hexToBytes(recovered);
    const key = concat([Uint8Array.of(2 + (point[64]! & 1)), point.slice(1, 33)]);
    if (ripemd160(sha256(key, "bytes")) === toHex(own.script.slice(2))) return key;
  }
  return null;
}
