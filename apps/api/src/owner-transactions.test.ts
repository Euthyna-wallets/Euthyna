import { describe, expect, it } from "vitest";

import { OwnerTransactions, typedDataView } from "./owner-transactions.js";

const NOW = 1_800_000_000_000;
const ns = (ms: number) => String(BigInt(ms) * 1_000_000n);

function fixture(views: Record<string, unknown>, rpc: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const nearRpc: Array<{ method: string; params: unknown }> = [];
  const solana: Array<{ method: string; params: unknown[] }> = [];
  const near = {
    viewFunction: async <T>(_vault: string, method: string) => (views[method] ?? (method.startsWith("list_") ? [] : undefined)) as T,
    callFunction: async (_vault: string, method: string, args: Record<string, unknown>) => {
      calls.push({ method, args });
      return "hash";
    },
    proxyRpc: async <T>(method: string, params: unknown) => {
      nearRpc.push({ method, params });
      if (method === "block") return { header: { hash: "Block111" } } as T;
      if (method === "tx" && !rpc.tx) throw new Error("UNKNOWN_TRANSACTION");
      return rpc[method] as T;
    },
  };
  const solanaRpc = async <T>(method: string, params: unknown[]) => {
    solana.push({ method, params });
    return (method === "getLatestBlockhash" ? { value: { blockhash: "Fresh111" } } : "sig") as T;
  };
  const owner = new OwnerTransactions(near, solanaRpc, () => undefined, () => NOW);
  return { owner, calls, nearRpc, solana };
}

const tx = (fields: Record<string, unknown>) => ({
  sequence: 1,
  state: "Scheduled",
  execute_after_ns: ns(NOW - 1),
  expires_at_ns: ns(NOW + 3_600_000),
  signed_at_ns: null,
  signed_transaction: null,
  signature: null,
  hash: null,
  ...fields,
});

describe("owners' Solana and NEAR transactions", () => {
  it("starts a due EIP-712 message, and asks again only when MPC gave nothing for two minutes", async () => {
    const due = fixture({ list_owner_solana_transactions: [], list_owner_near_transactions: [], list_owner_typed_data: [tx({})] });
    await due.owner.follow("v.testnet");
    expect(due.calls).toEqual([{ method: "start_owner_typed_data", args: { sequence: 1 } }]);
    const pending = fixture({ list_owner_solana_transactions: [], list_owner_near_transactions: [], list_owner_typed_data: [tx({ state: "Signing", signed_at_ns: ns(NOW - 30_000) })] });
    await pending.owner.follow("v.testnet");
    expect(pending.calls).toEqual([]);
    const stuck = fixture({ list_owner_solana_transactions: [], list_owner_near_transactions: [], list_owner_typed_data: [tx({ state: "Signing", signed_at_ns: ns(NOW - 150_000) })] });
    await stuck.owner.follow("v.testnet");
    expect(stuck.calls).toEqual([{ method: "start_owner_typed_data", args: { sequence: 1 } }]);
  });

  it("follows Solana and NEAR on a version without typed data", async () => {
    const views: Record<string, unknown> = { list_owner_solana_transactions: [tx({})], list_owner_near_transactions: [] };
    const near = {
      viewFunction: async <T>(_vault: string, method: string) => {
        if (method === "list_owner_typed_data") throw new Error("MethodNotFound");
        return views[method] as T;
      },
      callFunction: async (_vault: string, method: string) => method,
      proxyRpc: async <T>() => ({}) as T,
    };
    const owner = new OwnerTransactions(near, (async () => ({ value: { blockhash: "B" } })) as never, () => undefined, () => NOW);
    expect((await owner.follow("v.testnet")).hashes).toEqual(["start_owner_solana_transaction"]);
  });

  it("waits for the rule delay, then starts with a fresh blockhash", async () => {
    const later = fixture({ list_owner_solana_transactions: [tx({ execute_after_ns: ns(NOW + 60_000) })], list_owner_near_transactions: [] });
    const waiting = await later.owner.follow("v.testnet");
    expect(later.calls).toEqual([]);
    expect(waiting.nextDueNs).toEqual([BigInt(ns(NOW + 60_000))]);

    const due = fixture({ list_owner_solana_transactions: [tx({})], list_owner_near_transactions: [] });
    await due.owner.follow("v.testnet");
    expect(due.calls).toEqual([{ method: "start_owner_solana_transaction", args: { sequence: 1, recent_blockhash: "Fresh111" } }]);
  });

  it("sends a signed Solana transaction while its blockhash may still be valid, never later", async () => {
    const fresh = fixture({ list_owner_solana_transactions: [tx({ state: "Signed", signed_at_ns: ns(NOW - 10_000), signed_transaction: "AQID" })], list_owner_near_transactions: [] });
    await fresh.owner.follow("v.testnet");
    expect(fresh.solana).toEqual([{ method: "sendTransaction", params: ["AQID", { encoding: "base64", skipPreflight: true, maxRetries: 0 }] }]);

    const old = fixture({ list_owner_solana_transactions: [tx({ state: "Signed", signed_at_ns: ns(NOW - 120_000), signed_transaction: "AQID" })], list_owner_near_transactions: [] });
    await old.owner.follow("v.testnet");
    expect(old.solana).toEqual([]);
    expect(old.calls).toEqual([]);
  });

  it("starts a NEAR transaction with a final block hash, broadcasts it, signs it again only once it is late", async () => {
    const wallet = { account_id: "ab".repeat(32) };
    const due = fixture({ list_owner_solana_transactions: [], list_owner_near_transactions: [tx({})], get_near_wallet: wallet });
    await due.owner.follow("v.testnet");
    expect(due.calls).toEqual([{ method: "start_owner_near_transaction", args: { sequence: 1, block_hash: "Block111" } }]);

    const signed = tx({ state: "Signed", signed_at_ns: ns(NOW - 30_000), signed_transaction: "AQID", hash: Buffer.alloc(32, 1).toString("base64") });
    const recent = fixture({ list_owner_solana_transactions: [], list_owner_near_transactions: [signed], get_near_wallet: wallet });
    await recent.owner.follow("v.testnet");
    expect(recent.calls).toEqual([]);
    expect(recent.nearRpc.map((call) => call.method)).toEqual(["tx", "broadcast_tx_async"]);

    const late = fixture({ list_owner_solana_transactions: [], list_owner_near_transactions: [{ ...signed, signed_at_ns: ns(NOW - 240_000) }], get_near_wallet: wallet });
    await late.owner.follow("v.testnet");
    expect(late.calls).toEqual([{ method: "start_owner_near_transaction", args: { sequence: 1, block_hash: "Block111" } }]);

    const landed = fixture({ list_owner_solana_transactions: [], list_owner_near_transactions: [{ ...signed, signed_at_ns: ns(NOW - 240_000) }], get_near_wallet: wallet }, { tx: { status: {} } });
    await landed.owner.follow("v.testnet");
    expect(landed.calls).toEqual([]);
  });

  it("follows nothing on a vault from before these methods, and reads it again each pass", async () => {
    let reads = 0;
    const near = {
      viewFunction: async () => {
        reads += 1;
        throw new Error("MethodNotFound");
      },
      callFunction: async () => "hash",
      proxyRpc: async () => undefined,
    };
    const owner = new OwnerTransactions(near as never, (async () => undefined) as never, () => undefined, () => NOW);
    expect(await owner.follow("old.testnet")).toEqual({ hashes: [], nextDueNs: [] });
    // Right after an upgrade the next pass must see the new methods: nothing is remembered.
    await owner.follow("old.testnet");
    // Six lists a pass: Solana, NEAR, typed data, held operations, Bitcoin, CoW cancellations.
    expect(reads).toBe(12);
  });

  it("leaves alone an agent's Bitcoin payment its role holds, and gives a Bitcoin message its BIP-322 signature", async () => {
    const held = { sequence: 2, state: "Scheduled", execute_after_ns: "18446744073709551615", expires_at_ns: "18446744073709551615", signatures: [null] as Array<string | null>, asked_at_ns: ["0"], signed_transaction: null, txid: null };
    const started: unknown[] = [];
    const near = {
      viewFunction: async (_vault: string, method: string) => (method === "list_owner_bitcoin_transactions" ? [held] : []),
      callFunction: async (_vault: string, method: string) => { started.push(method); return "hash"; },
      proxyRpc: async () => undefined,
    };
    const owner = new OwnerTransactions(near as never, (async () => undefined) as never, () => undefined, () => NOW, undefined, null);
    const result = await owner.follow("v.testnet");
    expect(started).toEqual([]);
    // No date to come back at: the hold's own release starts it.
    expect(result.nextDueNs.every((due) => due < 1n << 63n)).toBe(true);

    // r and s of BIP-322's vector for "Hello World"; the digest is any, so only the signature's own
    // bytes (DER, low s) are compared here. The SDK's tests check the whole against the vectors.
    const base64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");
    const kept = (v: number, domain: string) => ({
      sequence: 4, state: "Signed", execute_after_ns: "0", expires_at_ns: "0", signed_at_ns: "0", chain_id: 84532,
      domain_separator: Buffer.from(domain).toString("base64"), struct_hash: Buffer.from("Hello World").toString("base64"),
      digest: base64("f8cea4b6b2bf38f2f1f29b3ab8e60ba3c4b3e4c2e6b4c5e4e7d7b1a5b3f3a2d1"),
      signature: base64(`6517c8637a7bfc3a154edcba6196d64bbd5b73955cb7da7d1626bcdde466c36422bf10d19fc0bb69b4596e306b362acaa835293cf693bb176f7324b531f5afec${v.toString(16)}`),
    });
    const personal = await typedDataView(kept(27, ""));
    expect(personal).toMatchObject({ kind: "personal_message" });
    expect(personal).not.toHaveProperty("bip322_signature");
    expect(await typedDataView({ ...kept(27, "x".repeat(32)) })).toMatchObject({ kind: "typed_data" });
    const bitcoin = await typedDataView(kept(27, "bip322"));
    expect(bitcoin.kind).toBe("bitcoin_message");
    expect(String(bitcoin.bip322_signature)).toMatch(/^smpAkcwRAIgZRfIY3p7\/DoVTty6YZbWS71bc5Vct9p9Fia83eRmw2QCICK\/ENGfwLtptFluMGs2KsqoNSk89pO7F29zJLUx9a\/sASE/);
    expect(bitcoin.bip322_witness).toBe(String(bitcoin.bip322_signature).slice(3));
  });

  it("has each input of a Bitcoin transaction signed, then broadcasts it once", async () => {
    const tx = { sequence: 1, state: "Scheduled", execute_after_ns: String(BigInt(NOW - 1_000) * 1_000_000n), expires_at_ns: String(BigInt(NOW + 3_600_000) * 1_000_000n), signatures: [null, "c2ln"] as Array<string | null>, asked_at_ns: ["0", "0"], signed_transaction: null as string | null, txid: null as string | null };
    const started: unknown[] = [];
    const near = {
      viewFunction: async (_vault: string, method: string) => (method === "list_owner_bitcoin_transactions" ? [tx] : []),
      callFunction: async (_vault: string, method: string, args: unknown) => { started.push([method, args]); return "hash"; },
      proxyRpc: async () => undefined,
    };
    const sent: string[] = [];
    let known = false;
    const bitcoin = { utxos: async () => [], feeRate: async () => 1, status: async () => ({ known, confirmed: false }), broadcast: async (raw: string) => { sent.push(raw); known = true; return "id"; } };
    const owner = new OwnerTransactions(near as never, (async () => undefined) as never, () => undefined, () => NOW, undefined, bitcoin);
    // Only the input without a signature is sent to MPC.
    await owner.follow("v.testnet");
    expect(started).toEqual([["start_owner_bitcoin_input", { sequence: 1, index: 0 }]]);
    // Asked a moment ago: not again.
    tx.state = "Signing";
    tx.asked_at_ns = [String(BigInt(NOW - 10_000) * 1_000_000n), "0"];
    await owner.follow("v.testnet");
    expect(started).toHaveLength(1);
    // Signed: broadcast once, as hex.
    Object.assign(tx, { state: "Signed", signatures: ["YQ==", "c2ln"], signed_transaction: Buffer.from("0200", "hex").toString("base64"), txid: "ab".repeat(32) });
    await owner.follow("v.testnet");
    await owner.follow("v.testnet");
    expect(sent).toEqual(["0200"]);
    // After a restart the network already knows it: nothing is sent again.
    const again = new OwnerTransactions(near as never, (async () => undefined) as never, () => undefined, () => NOW, undefined, bitcoin);
    await again.follow("v.testnet");
    expect(sent).toHaveLength(1);
    // An API that does not know a mined transaction: the network refuses its spent coins once, and
    // nothing is sent again.
    known = false;
    let refused = 0;
    const spent = { ...bitcoin, broadcast: async () => { refused += 1; throw new Error("Bitcoin API: 400 sendrawtransaction RPC error -25: bad-txns-inputs-missingorspent"); } };
    const lost = new OwnerTransactions(near as never, (async () => undefined) as never, () => undefined, () => NOW, undefined, spent);
    await lost.follow("v.testnet");
    await lost.follow("v.testnet");
    expect(refused).toBe(1);
  });

  it("does not hide an RPC failure as an old version", async () => {
    const near = { viewFunction: async () => { throw new Error("socket hang up"); }, callFunction: async () => "hash", proxyRpc: async () => undefined };
    const owner = new OwnerTransactions(near as never, (async () => undefined) as never, () => undefined, () => NOW);
    await expect(owner.follow("v.testnet")).rejects.toThrow("socket hang up");
  });
});

describe("agents' held operations and CoW cancellations (vault version 13)", () => {
  const hold = (fields: Record<string, unknown>) => ({
    op_id: [1, 2],
    kind: "TypedData",
    needs_cosign: false,
    cosigned_by: null,
    release_after_ns: ns(NOW - 1),
    expires_at_ns: ns(NOW + 3_600_000),
    ...fields,
  });

  it("releases a due operation, waits for a co-signature or the delay, drops an expired one", async () => {
    const run = fixture({ list_held_operations: [
      hold({}),
      hold({ op_id: [3], needs_cosign: true }),
      hold({ op_id: [4], release_after_ns: ns(NOW + 60_000) }),
      hold({ op_id: [5], expires_at_ns: ns(NOW - 1) }),
      hold({ op_id: [6], kind: "Solana", needs_cosign: true, cosigned_by: "alice.testnet" }),
    ] });
    const { nextDueNs } = await run.owner.follow("v.testnet");
    expect(run.calls).toEqual([
      { method: "release_held", args: { op_id: [1, 2], recent_blockhash: null } },
      { method: "drop_expired_hold", args: { op_id: [5] } },
      { method: "release_held", args: { op_id: [6], recent_blockhash: "Fresh111" } },
    ]);
    expect(nextDueNs).toContain(BigInt(ns(NOW + 60_000)));
  });

  it("sends a signed cancellation to CoW's orderbook once", async () => {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const views = { list_typed_cancellations: [
      { op_id: [9], intent: { CowCancellation: { chain_id: 8453, order_uids: [[0xab, 0xcd]] } }, signature: { r: [1], s: [2], v: 27 } },
      { op_id: [8], intent: { CowCancellation: { chain_id: 8453, order_uids: [[1]] } }, signature: null },
    ] };
    const near = {
      viewFunction: async <T>(_vault: string, method: string) => ((views as Record<string, unknown>)[method] ?? (method.startsWith("list_") ? [] : undefined)) as T,
      callFunction: async () => "hash",
      proxyRpc: async <T>() => ({}) as T,
    };
    const owner = new OwnerTransactions(near, async <T>() => ({}) as T, () => undefined, () => NOW, async (url, body) => { sent.push({ url, body }); return 200; });
    await owner.follow("v.testnet");
    await owner.follow("v.testnet");
    expect(sent).toEqual([{ url: "https://api.cow.fi/base/api/v1/orders", body: { orderUids: ["0xabcd"], signature: "0x01021b", signingScheme: "eip712" } }]);
  });
});
