import { describe, expect, it } from "vitest";

import { OwnerTransactions } from "./owner-transactions.js";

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
    expect(reads).toBe(6);
  });

  it("does not hide an RPC failure as an old version", async () => {
    const near = { viewFunction: async () => { throw new Error("socket hang up"); }, callFunction: async () => "hash", proxyRpc: async () => undefined };
    const owner = new OwnerTransactions(near as never, (async () => undefined) as never, () => undefined, () => NOW);
    await expect(owner.follow("v.testnet")).rejects.toThrow("socket hang up");
  });
});
