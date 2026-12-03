import { describe, expect, it } from "vitest";

import { BitcoinFundsError, esploraApi, layOut, virtualSize, type Utxo } from "./bitcoin.js";

const P2WPKH = `0014${"11".repeat(20)}`;
const P2TR = `5120${"22".repeat(32)}`;
const coin = (value: number, n = 0, confirmed = true): Utxo => ({ txid: `${n}`.padStart(64, "a"), vout: n, value, confirmed });
const pay = (value: number, script = P2WPKH) => [{ address: "tb1qpayee", value, script }];

describe("a Bitcoin transaction laid out for the owners", () => {
  it("sizes a transaction as the network does", () => {
    // One P2WPKH input, two P2WPKH outputs: 140.5, counted 141.
    expect(virtualSize(1, [P2WPKH, P2WPKH])).toBe(141);
    expect(virtualSize(2, [P2WPKH, P2TR])).toBe(Math.ceil(10.5 + 136 + 31 + 43));
  });

  it("spends the largest confirmed coins and returns the change", () => {
    const laid = layOut([coin(5_000, 1), coin(100_000, 2), coin(900_000, 3, false)], pay(60_000), "tb1qself", P2WPKH, 2);
    expect(laid.inputs.map((input) => input.value)).toEqual([100_000]);
    expect(laid.fee).toBe(141 * 2);
    expect(laid.outputs).toEqual([{ address: "tb1qpayee", value: 60_000 }, { address: "tb1qself", value: 100_000 - 60_000 - 282 }]);
    // Inputs less outputs is the fee, exactly.
    expect(laid.inputs.reduce((sum, input) => sum + input.value, 0) - laid.outputs.reduce((sum, output) => sum + output.value, 0)).toBe(laid.fee);
  });

  it("gives change too small for an output to the fee, and adds coins when one is not enough", () => {
    const tight = layOut([coin(60_500)], pay(60_000), "tb1qself", P2WPKH, 2);
    expect(tight.outputs).toHaveLength(1);
    expect(tight.fee).toBe(500);
    const two = layOut([coin(40_000, 1), coin(30_000, 2)], pay(60_000), "tb1qself", P2WPKH, 2);
    expect(two.inputs).toHaveLength(2);
    expect(two.fee).toBe(virtualSize(2, [P2WPKH, P2WPKH]) * 2);
  });

  it("refuses what the coins cannot pay", () => {
    expect(() => layOut([coin(60_000)], pay(60_000), "tb1qself", P2WPKH, 2)).toThrow(BitcoinFundsError);
    expect(() => layOut([coin(900_000, 1, false)], pay(60_000), "tb1qself", P2WPKH, 2)).toThrow(/confirmed coins hold 0/);
    const many = Array.from({ length: 12 }, (_, n) => coin(10_000, n));
    expect(() => layOut(many, pay(95_000), "tb1qself", P2WPKH, 2)).toThrow(/more than 8 coins/);
    expect(() => layOut([coin(100_000)], pay(60_000), "tb1qself", P2WPKH, 0)).toThrow(/fee rate/);
  });

  it("reads coins, fees and a transaction's status from an Esplora API", async () => {
    const calls: string[] = [];
    const api = esploraApi("https://btc.example/api/", (async (url: string, init?: { method?: string; body?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/utxo")) return Response.json([{ txid: "ab", vout: 1, value: 7, status: { confirmed: true } }]);
      if (url.endsWith("/v1/fees/recommended")) return new Response("not found", { status: 404 });
      if (url.endsWith("/fee-estimates")) return Response.json({ "6": 3.2 });
      if (url.endsWith("/status")) return new Response("Transaction not found", { status: 404 });
      return new Response("txid-1\n");
    }) as never);
    expect(await api.utxos("tb1q")).toEqual([{ txid: "ab", vout: 1, value: 7, confirmed: true }]);
    expect(await api.feeRate()).toBe(3.2);
    expect(await api.status("ab")).toEqual({ known: false, confirmed: false });
    expect(await api.broadcast("00")).toBe("txid-1");
    expect(calls).toContain("POST https://btc.example/api/tx");
  });
});
