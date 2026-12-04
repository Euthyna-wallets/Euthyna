/**
 * Bitcoin transactions built elsewhere (vault version 19): reading a PSBT (BIP-174) into what
 * the vault signs, the text the owners read for it, and the PSBT with the account's signatures.
 *
 * The vault signs the account's own inputs (native SegWit, SIGHASH_ALL) of a transaction whose
 * every output the owners read. Nothing here is trusted by the vault: it computes what is signed
 * from the transaction the owners approved, and writes their text itself.
 */
import { sha256 } from "viem";

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text: string): Uint8Array => {
  if (!/^([0-9a-f]{2})*$/i.test(text)) throw new Error("not hex");
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
};
const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, index) => byte === b[index]);
const sha256d = (bytes: Uint8Array): Uint8Array => sha256(sha256(bytes, "bytes"), "bytes");

// ---- Addresses: BIP-173 (bech32), BIP-350 (bech32m), base58check -------------------------------

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32M = 0x2bc830a3;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function polymod(values: number[]): number {
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let bit = 0; bit < 5; bit += 1) if ((top >>> bit) & 1) checksum ^= generators[bit]!;
  }
  return checksum >>> 0;
}
const expand = (hrp: string): number[] => [...Array.from(hrp, (c) => c.charCodeAt(0) >> 5), 0, ...Array.from(hrp, (c) => c.charCodeAt(0) & 31)];

function regroup(data: number[], from: number, to: number, pad: boolean): number[] | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const value of data) {
    if (value >> from) return null;
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & ((1 << to) - 1));
    }
  }
  if (pad) {
    if (bits) out.push((acc << (to - bits)) & ((1 << to) - 1));
  } else if (bits >= from || (acc << (to - bits)) & ((1 << to) - 1)) return null;
  return out;
}

function base58check(payload: Uint8Array): string {
  const bytes = concat([payload, sha256d(payload).slice(0, 4)]);
  let value = BigInt(`0x${hex(bytes) || "0"}`);
  let out = "";
  while (value > 0n) {
    out = BASE58[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}
function unbase58check(text: string): Uint8Array | null {
  let value = 0n;
  for (const character of text) {
    const digit = BASE58.indexOf(character);
    if (digit < 0) return null;
    value = value * 58n + BigInt(digit);
  }
  let body = value.toString(16);
  if (body.length % 2) body = `0${body}`;
  const zeros = text.length - text.replace(/^1+/, "").length;
  const bytes = concat([new Uint8Array(zeros), value === 0n ? new Uint8Array() : unhex(body)]);
  if (bytes.length < 5) return null;
  const payload = bytes.slice(0, bytes.length - 4);
  return same(sha256d(payload).slice(0, 4), bytes.slice(bytes.length - 4)) ? payload : null;
}

/** The address of an output script on this network, or nothing when it has none (data, a bare script). */
export function addressOfScript(script: Uint8Array, mainnet: boolean): string | null {
  const hrp = mainnet ? "bc" : "tb";
  const witness = (version: number, program: Uint8Array) => {
    const data = [version, ...regroup(Array.from(program), 8, 5, true)!];
    const constant = version === 0 ? 1 : BECH32M;
    const mod = polymod([...expand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ constant;
    const checksum = Array.from({ length: 6 }, (_, index) => (mod >> (5 * (5 - index))) & 31);
    return `${hrp}1${[...data, ...checksum].map((value) => BECH32[value]).join("")}`;
  };
  if (script.length === 22 && script[0] === 0 && script[1] === 20) return witness(0, script.slice(2));
  if (script.length === 34 && script[0] === 0 && script[1] === 32) return witness(0, script.slice(2));
  if (script.length === 34 && script[0] === 0x51 && script[1] === 32) return witness(1, script.slice(2));
  if (script.length === 25 && script[0] === 0x76 && script[1] === 0xa9 && script[2] === 20 && script[23] === 0x88 && script[24] === 0xac) {
    return base58check(concat([Uint8Array.of(mainnet ? 0x00 : 0x6f), script.slice(3, 23)]));
  }
  if (script.length === 23 && script[0] === 0xa9 && script[1] === 20 && script[22] === 0x87) {
    return base58check(concat([Uint8Array.of(mainnet ? 0x05 : 0xc4), script.slice(2, 22)]));
  }
  return null;
}

/** The output script of an address, whatever its network; nothing when it is not one. As the vault's `script_of`. */
export function scriptOfAddress(address: string): { script: Uint8Array; mainnet: boolean } | null {
  const lower = address.toLowerCase();
  if ((lower.startsWith("bc1") || lower.startsWith("tb1")) && (address === lower || address === address.toUpperCase())) {
    const hrp = lower.slice(0, 2);
    const data = Array.from(lower.slice(3), (c) => BECH32.indexOf(c));
    if (data.length < 7 || data.some((value) => value < 0)) return null;
    const version = data[0]!;
    if (polymod([...expand(hrp), ...data]) !== (version === 0 ? 1 : BECH32M)) return null;
    const program = regroup(data.slice(1, data.length - 6), 5, 8, false);
    if (!program || version > 16 || program.length < 2 || program.length > 40) return null;
    if (version === 0 && program.length !== 20 && program.length !== 32) return null;
    return { script: Uint8Array.from([version === 0 ? 0 : 0x50 + version, program.length, ...program]), mainnet: hrp === "bc" };
  }
  const payload = unbase58check(address);
  if (!payload || payload.length !== 21) return null;
  const body = payload.slice(1);
  if (payload[0] === 0x00 || payload[0] === 0x6f) return { script: Uint8Array.from([0x76, 0xa9, 20, ...body, 0x88, 0xac]), mainnet: payload[0] === 0x00 };
  if (payload[0] === 0x05 || payload[0] === 0xc4) return { script: Uint8Array.from([0xa9, 20, ...body, 0x87]), mainnet: payload[0] === 0x05 };
  return null;
}

// ---- What the vault takes, and what the owners read ---------------------------------------------

export type BitcoinBuiltInput = { txid: string; vout: number; sequence: number; value: string | null };
export type BitcoinBuiltOutput = { address: string | null; script: string | null; value: string };
/** A transaction built elsewhere, as the vault takes it (`submit_bitcoin_built_transactions`). */
export type BitcoinBuiltTransaction = { chain_id: number; account: string; version: number; locktime: number; inputs: BitcoinBuiltInput[]; outputs: BitcoinBuiltOutput[] };

const btc = (sats: bigint) => `${sats / 100_000_000n}.${(sats % 100_000_000n).toString().padStart(8, "0")} BTC`;

/** What an owner reads for it: exactly the vault's (`built_transaction_text`). */
export function builtTransactionText(transaction: BitcoinBuiltTransaction): string {
  const own = scriptOfAddress(transaction.account);
  if (!own) throw new Error("the account's address is not a Bitcoin address");
  const lines = ["Sign a Bitcoin transaction built elsewhere, with the account's coins:"];
  let totalOut = 0n;
  let back = 0n;
  for (const output of transaction.outputs) {
    const script = output.address !== null && output.script === null ? scriptOfAddress(output.address)?.script : output.address === null && output.script !== null ? unhex(output.script) : undefined;
    if (!script || script.length === 0) throw new Error("an output is an address or a script");
    const value = BigInt(output.value);
    totalOut += value;
    const mine = same(script, own.script);
    if (mine) back += value;
    const to = mine ? "back to the account" : output.address !== null ? `to ${output.address}` : script[0] === 0x6a ? `as data 0x${hex(script)}` : `to script 0x${hex(script)}`;
    lines.push(`- ${btc(value)} ${to}`);
  }
  const mine = transaction.inputs.filter((input) => input.value !== null);
  const worth = mine.reduce((sum, input) => sum + BigInt(input.value!), 0n);
  const plural = (count: number) => (count === 1 ? "" : "s");
  const positive = (value: bigint) => (value > 0n ? value : 0n);
  lines.push(`Spends ${mine.length} coin${plural(mine.length)} of the account worth ${btc(worth)}`);
  const others = transaction.inputs.length - mine.length;
  if (others === 0) lines.push(`Network fee ${btc(positive(worth - totalOut))}`);
  else lines.push(`and ${others} input${plural(others)} of others, whose amounts the account cannot check: the fee is unknown, the account pays ${btc(positive(worth - back))} at most`);
  if (transaction.locktime !== 0) lines.push(transaction.locktime < 500_000_000 ? `Not valid before block ${transaction.locktime}` : `Not valid before Unix time ${transaction.locktime}`);
  return lines.join("\n");
}

// ---- PSBT (BIP-174, version 0) -----------------------------------------------------------------

type Entry = { key: Uint8Array; value: Uint8Array };
type TxInput = { txid: string; vout: number; sequence: number };
type TxOutput = { value: bigint; script: Uint8Array };
export type Psbt = {
  version: number;
  locktime: number;
  inputs: TxInput[];
  outputs: TxOutput[];
  /** The key-value maps as they came: the global one, then one per input, then one per output. */
  global: Entry[];
  inputMaps: Entry[][];
  outputMaps: Entry[][];
};

class Reader {
  at = 0;
  constructor(readonly bytes: Uint8Array) {}
  take(length: number): Uint8Array {
    if (this.at + length > this.bytes.length) throw new Error("the PSBT ends early");
    this.at += length;
    return this.bytes.slice(this.at - length, this.at);
  }
  le(length: number): bigint {
    return this.take(length).reduceRight((sum, byte) => (sum << 8n) | BigInt(byte), 0n);
  }
  varint(): number {
    const first = this.take(1)[0]!;
    const value = first < 0xfd ? BigInt(first) : this.le(first === 0xfd ? 2 : first === 0xfe ? 4 : 8);
    if (value > 0x7fffffffn) throw new Error("a length too large");
    return Number(value);
  }
  get done(): boolean {
    return this.at === this.bytes.length;
  }
}
const le = (value: bigint | number, length: number): Uint8Array => Uint8Array.from({ length }, (_, index) => Number((BigInt(value) >> BigInt(8 * index)) & 0xffn));
const varint = (value: number): Uint8Array => (value < 0xfd ? Uint8Array.of(value) : value <= 0xffff ? concat([Uint8Array.of(0xfd), le(value, 2)]) : concat([Uint8Array.of(0xfe), le(value, 4)]));
const sized = (bytes: Uint8Array): Uint8Array => concat([varint(bytes.length), bytes]);
const txidOf = (hash: Uint8Array): string => hex(Uint8Array.from(hash).reverse());

/** A transaction without witnesses, as a PSBT's global map and `non_witness_utxo` carry it. */
function readTransaction(bytes: Uint8Array, unsigned: boolean): { version: number; locktime: number; inputs: TxInput[]; outputs: TxOutput[]; id: string } {
  const reader = new Reader(bytes);
  const version = Number(reader.le(4));
  let count = reader.varint();
  // A previous transaction may be in SegWit form: marker 0, flag 1.
  const segwit = count === 0;
  if (segwit) {
    if (unsigned || reader.take(1)[0] !== 1) throw new Error("the PSBT's transaction must be unsigned and without witness");
    count = reader.varint();
  }
  const body: Uint8Array[] = [le(version, 4), varint(count)];
  const inputs: TxInput[] = [];
  for (let index = 0; index < count; index += 1) {
    const hash = reader.take(32);
    const vout = Number(reader.le(4));
    const scriptSig = reader.take(reader.varint());
    if (unsigned && scriptSig.length) throw new Error("the PSBT's transaction must be unsigned");
    const sequence = Number(reader.le(4));
    inputs.push({ txid: txidOf(hash), vout, sequence });
    body.push(hash, le(vout, 4), sized(scriptSig), le(sequence, 4));
  }
  const outputCount = reader.varint();
  body.push(varint(outputCount));
  const outputs: TxOutput[] = [];
  for (let index = 0; index < outputCount; index += 1) {
    const value = reader.le(8);
    const script = reader.take(reader.varint());
    outputs.push({ value, script });
    body.push(le(value, 8), sized(script));
  }
  if (segwit) for (let index = 0; index < count; index += 1) for (let items = reader.varint(); items > 0; items -= 1) reader.take(reader.varint());
  const locktime = Number(reader.le(4));
  if (!reader.done) throw new Error("bytes after the transaction");
  body.push(le(locktime, 4));
  // The id is of the transaction without its witnesses.
  return { version, locktime, inputs, outputs, id: txidOf(sha256d(concat(body))) };
}

function readMap(reader: Reader): Entry[] {
  const entries: Entry[] = [];
  for (;;) {
    const keyLength = reader.varint();
    if (keyLength === 0) return entries;
    const key = reader.take(keyLength);
    if (entries.some((entry) => same(entry.key, key))) throw new Error("a PSBT key twice");
    entries.push({ key, value: reader.take(reader.varint()) });
  }
}
const writeMap = (entries: Entry[]): Uint8Array => concat([...entries.flatMap((entry) => [sized(entry.key), sized(entry.value)]), Uint8Array.of(0)]);
const one = (entries: Entry[], type: number): Uint8Array | undefined => entries.find((entry) => entry.key.length === 1 && entry.key[0] === type)?.value;
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const toBase64 = (bytes: Uint8Array): string => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

/** Reads a PSBT (base64). Version 0 only (BIP-174); a version 2 one (BIP-370) is refused. */
export function parsePsbt(base64: string): Psbt {
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(base64.trim());
  } catch {
    throw new Error("a PSBT is base64");
  }
  const reader = new Reader(bytes);
  if (hex(reader.take(5)) !== "70736274ff") throw new Error("not a PSBT");
  const global = readMap(reader);
  const version = one(global, 0xfb);
  if (version && !version.every((byte) => byte === 0)) throw new Error("PSBT version 2 is not read: give a version 0 PSBT (BIP-174)");
  const unsigned = one(global, 0x00);
  if (!unsigned) throw new Error("the PSBT has no transaction");
  const tx = readTransaction(unsigned, true);
  const inputMaps = tx.inputs.map(() => readMap(reader));
  const outputMaps = tx.outputs.map(() => readMap(reader));
  if (!reader.done) throw new Error("bytes after the PSBT");
  return { version: tx.version, locktime: tx.locktime, inputs: tx.inputs, outputs: tx.outputs, global, inputMaps, outputMaps };
}

export function serializePsbt(psbt: Psbt): string {
  return toBase64(concat([unhex("70736274ff"), writeMap(psbt.global), ...psbt.inputMaps.map(writeMap), ...psbt.outputMaps.map(writeMap)]));
}

/** The coin an input spends, as the PSBT states it: its amount and its script. */
function coinOf(psbt: Psbt, index: number): TxOutput | null {
  const map = psbt.inputMaps[index]!;
  const input = psbt.inputs[index]!;
  const witness = one(map, 0x01);
  if (witness) {
    const reader = new Reader(witness);
    const value = reader.le(8);
    const script = reader.take(reader.varint());
    if (!reader.done) throw new Error(`input ${index}: a witness UTXO with bytes after it`);
    return { value, script };
  }
  const previous = one(map, 0x00);
  if (!previous) return null;
  const tx = readTransaction(previous, false);
  // The whole previous transaction: it must be the one the input names.
  if (tx.id !== input.txid) throw new Error(`input ${index}: the previous transaction given is not the one it spends`);
  return tx.outputs[input.vout] ?? null;
}

/**
 * The transaction the vault signs, from a PSBT: the inputs that spend the account's own coins
 * (`account`'s script) carry their amounts, the others none. Refuses what the vault does not sign:
 * a signature hash type other than ALL on one of the account's inputs, or none of its coins.
 */
export function builtTransactionOf(psbt: Psbt, account: { chainId: number; address: string }): BitcoinBuiltTransaction {
  const own = scriptOfAddress(account.address);
  if (!own || own.script.length !== 22 || own.script[0] !== 0) throw new Error("the account's address is a native SegWit address");
  const inputs = psbt.inputs.map((input, index): BitcoinBuiltInput => {
    const coin = coinOf(psbt, index);
    const mine = coin !== null && same(coin.script, own.script);
    if (mine) {
      const type = one(psbt.inputMaps[index]!, 0x03);
      if (type && !same(type, Uint8Array.of(1, 0, 0, 0))) throw new Error(`input ${index}: the account signs every input and output (SIGHASH_ALL) or nothing`);
    }
    return { txid: input.txid, vout: input.vout, sequence: input.sequence, value: mine ? coin.value.toString() : null };
  });
  if (!inputs.some((input) => input.value !== null)) throw new Error("the PSBT spends none of the account's coins (or does not say what its inputs hold)");
  const outputs = psbt.outputs.map((output): BitcoinBuiltOutput => {
    const address = addressOfScript(output.script, own.mainnet);
    return { address, script: address === null ? hex(output.script) : null, value: output.value.toString() };
  });
  return { chain_id: account.chainId, account: account.address, version: psbt.version, locktime: psbt.locktime, inputs, outputs };
}

/**
 * The PSBT with the account's signatures: `signatures` are the vault's, one per input of the
 * account in the inputs' order (DER then the hash type byte). With `finalize` each of those
 * inputs gets its final witness (BIP-174's finalizer: the signature, then the key) and loses what
 * led to it; without, the signature is added as a partial one for someone else to finalize.
 */
export function signPsbt(psbt: Psbt, transaction: BitcoinBuiltTransaction, signatures: Uint8Array[], publicKey: Uint8Array, finalize = true): Psbt {
  if (publicKey.length !== 33) throw new Error("a compressed public key");
  const mine = transaction.inputs.flatMap((input, index) => (input.value !== null ? [index] : []));
  if (mine.length !== signatures.length || transaction.inputs.length !== psbt.inputs.length) throw new Error("one signature per input of the account");
  const inputMaps = psbt.inputMaps.map((map) => map.slice());
  mine.forEach((index, order) => {
    const input = psbt.inputs[index]!;
    const named = transaction.inputs[index]!;
    if (input.txid !== named.txid || input.vout !== named.vout) throw new Error("the signatures are for another transaction");
    const signature = signatures[order]!;
    if (finalize) {
      // What a finalized input keeps: its coin, its final witness, and what the signer does not know.
      const kept = inputMaps[index]!.filter((entry) => ![0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08].includes(entry.key[0]!));
      inputMaps[index] = [...kept, { key: Uint8Array.of(0x08), value: concat([Uint8Array.of(2), sized(signature), sized(publicKey)]) }];
    } else {
      const key = concat([Uint8Array.of(0x02), publicKey]);
      inputMaps[index] = [...inputMaps[index]!.filter((entry) => !same(entry.key, key)), { key, value: signature }];
    }
  });
  return { ...psbt, inputMaps };
}

/** The transaction to broadcast once every input is final, with its id; nothing while one is not. */
export function extractTransaction(psbt: Psbt): { raw: string; txid: string } | null {
  const finals = psbt.inputMaps.map((map) => ({ scriptSig: one(map, 0x07) ?? new Uint8Array(), witness: one(map, 0x08) }));
  if (finals.some((final) => !final.witness && final.scriptSig.length === 0)) return null;
  const inputs = (withSigs: boolean) => psbt.inputs.flatMap((input, index) => [Uint8Array.from(unhex(input.txid)).reverse(), le(input.vout, 4), sized(withSigs ? finals[index]!.scriptSig : new Uint8Array()), le(input.sequence, 4)]);
  const outputs = psbt.outputs.flatMap((output) => [le(output.value, 8), sized(output.script)]);
  const head = le(psbt.version, 4);
  const tail = le(psbt.locktime, 4);
  const counts = [varint(psbt.inputs.length), varint(psbt.outputs.length)] as const;
  const witnesses = finals.map((final) => final.witness ?? Uint8Array.of(0));
  const anyWitness = finals.some((final) => final.witness);
  const raw = concat([head, ...(anyWitness ? [Uint8Array.of(0, 1)] : []), counts[0], ...inputs(true), counts[1], ...outputs, ...(anyWitness ? witnesses : []), tail]);
  const txid = txidOf(sha256d(concat([head, counts[0], ...inputs(true), counts[1], ...outputs, tail])));
  return { raw: hex(raw), txid };
}

/**
 * A PSBT of a transaction the vault keeps (`get_owner_bitcoin_built`): the transaction, and for
 * each of the account's inputs the coin it spends. What whoever built the original adds to it
 * (other parties' data) is merged back with `combinePsbts`.
 */
export function psbtOfBuilt(transaction: BitcoinBuiltTransaction): Psbt {
  const own = scriptOfAddress(transaction.account);
  if (!own) throw new Error("the account's address is not a Bitcoin address");
  const inputs = transaction.inputs.map((input) => ({ txid: input.txid, vout: input.vout, sequence: input.sequence }));
  const outputs = transaction.outputs.map((output) => {
    const script = output.address !== null ? scriptOfAddress(output.address)?.script : unhex(output.script ?? "");
    if (!script || script.length === 0) throw new Error("an output is an address or a script");
    return { value: BigInt(output.value), script };
  });
  const unsigned = concat([
    le(transaction.version, 4),
    varint(inputs.length),
    ...inputs.flatMap((input) => [Uint8Array.from(unhex(input.txid)).reverse(), le(input.vout, 4), Uint8Array.of(0), le(input.sequence, 4)]),
    varint(outputs.length),
    ...outputs.flatMap((output) => [le(output.value, 8), sized(output.script)]),
    le(transaction.locktime, 4),
  ]);
  return {
    version: transaction.version,
    locktime: transaction.locktime,
    inputs,
    outputs,
    global: [{ key: Uint8Array.of(0x00), value: unsigned }],
    inputMaps: transaction.inputs.map((input) => (input.value === null ? [] : [{ key: Uint8Array.of(0x01), value: concat([le(BigInt(input.value), 8), sized(own.script)]) }])),
    outputMaps: outputs.map(() => []),
  };
}

/**
 * BIP-174's combiner: PSBTs of the same transaction become one that holds what each holds. An
 * input one of them finalized stays final. Refuses PSBTs of different transactions.
 */
export function combinePsbts(first: Psbt, ...others: Psbt[]): Psbt {
  const transaction = (psbt: Psbt) => hex(one(psbt.global, 0x00) ?? new Uint8Array());
  const merge = (into: Entry[], from: Entry[]): Entry[] => [...into, ...from.filter((entry) => !into.some((kept) => same(kept.key, entry.key)))];
  let out = first;
  for (const other of others) {
    if (transaction(other) !== transaction(first)) throw new Error("PSBTs of different transactions");
    out = {
      ...out,
      global: merge(out.global, other.global),
      inputMaps: out.inputMaps.map((map, index) => {
        const theirs = other.inputMaps[index]!;
        // A final input is complete: it does not take back what its finalizer removed.
        const final = (entries: Entry[]) => entries.some((entry) => entry.key.length === 1 && (entry.key[0] === 0x07 || entry.key[0] === 0x08));
        if (final(map)) return map;
        if (final(theirs)) return theirs;
        return merge(map, theirs);
      }),
      outputMaps: out.outputMaps.map((map, index) => merge(map, other.outputMaps[index]!)),
    };
  }
  return out;
}
