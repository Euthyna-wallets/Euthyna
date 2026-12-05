import { createHash } from "node:crypto";

import { actions, baseEncode, createTransaction, decodeSignedTransaction, encodeTransaction, KeyPair, Signature, SignedTransaction, type Action } from "near-api-js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NearClient } from "./near.js";
import { isRateRefusal, PooledJsonRpcProvider, RpcPool, RpcTimeout } from "./rpc-pool.js";

afterEach(() => vi.unstubAllGlobals());

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("RPC pool", () => {
  it("tells a refusal for the rate or the quota from an answer of the chain", () => {
    expect(isRateRefusal(429, "")).toBe("rate");
    expect(isRateRefusal(200, '{"code":-429,"message":"Rate limits exceeded"}')).toBe("rate");
    expect(isRateRefusal(200, "daily request limit reached")).toBe("quota");
    expect(isRateRefusal(200, '{"name":"HANDLER_ERROR","cause":{"name":"UNKNOWN_ACCOUNT"}}')).toBeNull();
    expect(isRateRefusal(200, "Exceeded the prepaid gas")).toBeNull();
  });

  it("goes down the list, then back to the paid endpoint once its rest is over", () => {
    const now = { ms: 0 };
    const pool = new RpcPool(["https://paid.example/key", "https://a.example", "https://b.example"], () => now.ms);
    expect(pool.pick()).toBe("https://paid.example/key");
    pool.rest("https://paid.example/key", "rate");
    pool.rest("https://a.example", "quota");
    expect(pool.pick()).toBe("https://b.example");
    now.ms += 31_000;
    expect(pool.pick()).toBe("https://paid.example/key");
    pool.rest("https://paid.example/key", "rate"); // a second refusal: twice longer
    now.ms += 31_000;
    expect(pool.pick()).toBe("https://b.example");
  });

  it("serves a read from the third endpoint when the first two refuse, with no wait", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      if (url === "https://paid.example/key") return answer({ jsonrpc: "2.0", id: "mandateos", error: { code: -32003, message: "daily request limit reached" } }, 429);
      if (url === "https://a.example") return answer({ jsonrpc: "2.0", id: "mandateos", error: { code: -429, message: "Rate limits exceeded" } });
      return answer({ jsonrpc: "2.0", id: "mandateos", result: { keys: [] } });
    }));
    const client = new NearClient({
      NEAR_NETWORK_ID: "testnet",
      NEAR_RPC_URL: "https://paid.example/key",
      NEAR_RPC_URLS: "https://a.example, https://b.example",
      NEAR_RELAYER_ACCOUNT_ID: "relayer.testnet",
      NEAR_RELAYER_PRIVATE_KEY: KeyPair.fromRandom("ed25519").toString(),
      NEAR_RPC_MIN_INTERVAL_MS: 0,
    });
    const started = Date.now();
    await expect(client.getAccessKeys("account.testnet")).resolves.toEqual({ keys: [] });
    expect(Date.now() - started).toBeLessThan(400);
    expect(urls).toEqual(["https://paid.example/key", "https://a.example", "https://b.example"]);
  });

  it("near-api-js calls (transactions included) move on a rate refusal, never on an answer of the chain", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      if (url === "https://paid.example/key") return new Response("Too Many Requests", { status: 429 });
      return answer({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    }));
    const provider = new PooledJsonRpcProvider(new RpcPool(["https://paid.example/key", "https://a.example"]));
    await expect(provider.sendJsonRpc("broadcast_tx_commit", ["AAAA"])).resolves.toEqual({ ok: true });
    expect(urls).toEqual(["https://paid.example/key", "https://a.example"]);

    urls.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      return answer({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Server error", data: "Account foo.testnet does not exist while viewing" } });
    }));
    await expect(new PooledJsonRpcProvider(new RpcPool(["https://paid.example/key", "https://a.example"])).sendJsonRpc("query", {})).rejects.toThrow();
    expect(urls).toEqual(["https://paid.example/key"]);
  });

  it("gives up on an endpoint that never answers: a read goes to the next one, a send fails without being resent", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      urls.push(url);
      // The paid endpoint accepts the connection and never answers.
      if (url === "https://paid.example/key") return new Promise<Response>(() => undefined);
      return Promise.resolve(answer({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
    }));
    const pool = new RpcPool(["https://paid.example/key", "https://a.example"]);
    const provider = new PooledJsonRpcProvider(pool, { read: 30, send: 30, follow: 60 });
    await expect(provider.sendJsonRpc("query", {})).resolves.toEqual({ ok: true });
    expect(urls).toEqual(["https://paid.example/key", "https://a.example"]);
    expect(pool.resting("https://paid.example/key")).toBe(true);

    urls.length = 0;
    // A send that cannot be read as a transaction: it fails, and is sent nowhere else.
    const fresh = new PooledJsonRpcProvider(new RpcPool(["https://paid.example/key", "https://a.example"]), { read: 30, send: 30, follow: 60 });
    await expect(fresh.sendJsonRpc("send_tx", { signed_tx_base64: "AAAA" })).rejects.toBeInstanceOf(RpcTimeout);
    expect(urls).toEqual(["https://paid.example/key"]);
  });

  it("asks for the outcome of a send that got no answer, by its hash, without sending it again", async () => {
    const key = KeyPair.fromRandom("ed25519");
    const tx = createTransaction("relayer.testnet", key.getPublicKey(), "vault.testnet", 7, [actions.transfer(1n)], new Uint8Array(32).fill(3));
    const hash = createHash("sha256").update(encodeTransaction(tx)).digest();
    const signed = new SignedTransaction({ transaction: tx, signature: new Signature({ keyType: 0, data: key.sign(hash).signature }) });
    const calls: Array<{ url: string; method: string; params: unknown }> = [];
    let asked = 0;
    vi.stubGlobal("fetch", vi.fn((url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { method: string; params: unknown };
      calls.push({ url, method: body.method, params: body.params });
      if (body.method === "send_tx") return new Promise<Response>(() => undefined);
      asked += 1;
      // Unknown at first (not yet seen by this node), then its outcome.
      if (asked === 1) return Promise.resolve(answer({ jsonrpc: "2.0", id: 1, error: { name: "HANDLER_ERROR", cause: { name: "UNKNOWN_TRANSACTION", info: { requested_transaction_hash: "x" } }, code: -32000, message: "Server error", data: "Transaction doesn't exist" } }));
      return Promise.resolve(answer({ jsonrpc: "2.0", id: 1, result: { status: { SuccessValue: "" } } }));
    }));
    const provider = new PooledJsonRpcProvider(new RpcPool(["https://paid.example/key", "https://a.example"]), { read: 500, send: 30, follow: 2_000 });
    const outcome = await provider.sendJsonRpc("send_tx", { signed_tx_base64: Buffer.from(signed.encode()).toString("base64"), wait_until: "FINAL" });
    expect(outcome).toEqual({ status: { SuccessValue: "" } });
    expect(calls.filter((call) => call.method === "send_tx")).toHaveLength(1);
    const follow = calls.filter((call) => call.method === "tx");
    expect(follow.length).toBe(2);
    expect(follow[0]!.url).toBe("https://a.example");
    expect(follow[0]!.params).toEqual({ tx_hash: baseEncode(hash), sender_account_id: "relayer.testnet", wait_until: "FINAL" });
  });
});
