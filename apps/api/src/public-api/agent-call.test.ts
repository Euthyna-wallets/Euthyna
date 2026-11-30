import { describe, expect, it } from "vitest";

import { agentCallSchema, operationIdBytes, vaultRequest } from "./agent-call.js";

describe("an agent's call", () => {
  it("becomes the vault's request byte for byte", () => {
    const call = agentCallSchema.parse({
      kind: "call",
      network: "eip155:84532",
      to: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      data: "0xa9059cbb",
      allowance_amount: "1000000",
      reference: "inv-1",
    });
    expect(vaultRequest({ ...call, network: "base" }, "testnet")).toEqual(vaultRequest(call, "testnet"));
    expect(vaultRequest(call, "testnet")).toEqual({
      chain_id: 84532,
      target: Array.from(Buffer.from("036CbD53842c5426634e7929541eC2318f3dCF7e", "hex")),
      value: "0",
      calldata: [0xa9, 0x05, 0x9c, 0xbb],
      allowance_amount: "1000000",
      reference: "inv-1",
      gas_limit: "0",
      max_fee_per_gas: "0",
      max_priority_fee_per_gas: "0",
    });
  });

  it("refuses what the contract does not describe", () => {
    const base = { kind: "call", network: "eip155:84532", to: `0x${"11".repeat(20)}`, reference: "r" };
    for (const bad of [
      { ...base, to: "0x1234" },
      { ...base, data: "0xabc" },
      { ...base, data: `0x${"00".repeat(16_385)}` },
      { ...base, value: "-1" },
      { ...base, reference: "" },
      { ...base, reference: "r".repeat(141) },
      { ...base, extra: true },
    ]) {
      expect(agentCallSchema.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
    for (const network of ["eip155:8453", "near:testnet", "solana", "dogecoin"]) {
      expect(() => vaultRequest(agentCallSchema.parse({ ...base, network }), "testnet"), network).toThrow();
    }
    expect(() => operationIdBytes(`0x${"00".repeat(32)}`)).toThrow();
    expect(() => operationIdBytes("AB".repeat(32))).toThrow();
    expect(operationIdBytes("0a".repeat(32))).toHaveLength(32);
  });
});

describe("an authorization's transaction", () => {
  it("is read under its name, or the former one, never two different ones", async () => {
    const { nearTransactionSchema } = await import("./agent-call.js");
    const hash = "1".repeat(43);
    expect(nearTransactionSchema.parse({ transaction: hash })).toEqual({ transaction: hash });
    expect(nearTransactionSchema.parse({ near_transaction: hash })).toEqual({ transaction: hash });
    expect(nearTransactionSchema.safeParse({ transaction: hash, near_transaction: "2".repeat(43) }).success).toBe(false);
    expect(nearTransactionSchema.safeParse({}).success).toBe(false);
  });
});
