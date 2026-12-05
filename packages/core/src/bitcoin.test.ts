import { describe, expect, it } from "vitest";

import { hexToBytes, toHex, type Hex } from "viem";

import { ownerActionText } from "@euthyna/sdk/owner-actions";
import { BASE_SEPOLIA, budgetsOf, compileRole, describeChange, describeVaultCall, hexOf, personalMessage, personalMessageText, type RuleChange } from "./roles.js";
import { bip322Digest, bip322Simple, BitcoinFundsError, esploraApi, esploraApis, layOut, virtualSize, type Utxo } from "@euthyna/sdk/bitcoin";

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
      // As mempool.space answers: `/status` says 200 for a transaction nobody has seen; the
      // transaction itself is 404 until a node has it.
      if (url.endsWith("/status")) return Response.json({ confirmed: false });
      if (url.endsWith("/tx/ab")) return new Response("Transaction not found", { status: 404 });
      if (url.endsWith("/tx/cd")) return Response.json({ txid: "cd", status: { confirmed: false } });
      if (url.endsWith("/tx/ef")) return Response.json({ txid: "ef", status: { confirmed: true, block_height: 9 } });
      return new Response("txid-1\n");
    }) as never);
    expect(await api.utxos("tb1q")).toEqual([{ txid: "ab", vout: 1, value: 7, confirmed: true }]);
    expect(await api.feeRate()).toBe(3.2);
    expect(await api.status("ab")).toEqual({ known: false, confirmed: false });
    expect(await api.status("cd")).toEqual({ known: true, confirmed: false });
    expect(await api.status("ef")).toEqual({ known: true, confirmed: true });
    expect(calls.some((call) => call.endsWith("/status"))).toBe(false);
    expect(await api.broadcast("00")).toBe("txid-1");
    expect(calls).toContain("POST https://btc.example/api/tx");
  });
});

// BIP-322's own vectors (bip-0322/basic-test-vectors.json, version 2.0.0): the address
// bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l, whose key hash is the witness program below.
describe("a message signed by the account's Bitcoin address (BIP-322)", () => {
  const keyHash = hexToBytes("0x2b05d564e6a7a33c087f16e0f730d1440123799d");
  const vectors: Array<[string, string[]]> = [
    ["", [
      "smpAkcwRAIgM2gBAQqvZX15ZiysmKmQpDrG83avLIT492QBzLnQIxYCIBaTpOaD20qRlEylyxFSeEA2ba9YOixpX8z46TSDtS40ASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI=",
      "smpAkgwRQIhAPkJ1Q4oYS0htvyuSFHLxRQpFAY56b70UvE7Dxazen0ZAiAtZfFz1S6T6I23MWI2lK/pcNTWncuyL8UL+oMdydVgzAEhAsfxIAMZZEKUPYWI4BruhAQjzFT8FSFSajuFwrDL1Yhy",
    ]],
    ["Hello World", [
      "smpAkcwRAIgZRfIY3p7/DoVTty6YZbWS71bc5Vct9p9Fia83eRmw2QCICK/ENGfwLtptFluMGs2KsqoNSk89pO7F29zJLUx9a/sASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI=",
      "smpAkgwRQIhAOzyynlqt93lOKJr+wmmxIens//zPzl9tqIOua93wO6MAiBi5n5EyAcPScOjf1lAqIUIQtr3zKNeavYabHyR8eGhowEhAsfxIAMZZEKUPYWI4BruhAQjzFT8FSFSajuFwrDL1Yhy",
    ]],
  ];
  /** r and s of a vector's DER signature, as the 64 bytes the vault keeps. */
  const compact = (vector: string): { rs: Uint8Array; publicKey: Hex } => {
    const stack = Uint8Array.from(atob(vector.slice(3)), (c) => c.charCodeAt(0));
    const der = stack.slice(2, 1 + stack[1]!);
    const integer = (at: number) => {
      const length = der[at + 1]!;
      const value = der.slice(at + 2, at + 2 + length);
      const trimmed = value.length > 32 ? value.slice(value.length - 32) : value;
      return { bytes: Uint8Array.from([...new Uint8Array(32 - trimmed.length), ...trimmed]), next: at + 2 + length };
    };
    const r = integer(2);
    const s = integer(r.next);
    return { rs: Uint8Array.from([...r.bytes, ...s.bytes]), publicKey: toHex(stack.slice(stack.length - 33)) };
  };

  it("assembles, from the digest and the 65 bytes the vault keeps, the very signatures of the BIP", async () => {
    for (const [message, signatures] of vectors) {
      const digest = bip322Digest(keyHash, new TextEncoder().encode(message));
      for (const vector of signatures) {
        const { rs, publicKey } = compact(vector);
        // The vault keeps a recovery byte the BIP does not: one of the two gives the address's key.
        const made = await Promise.all([27, 28].map((v) => bip322Simple(digest, toHex(Uint8Array.from([...rs, v]))).catch(() => null)));
        const mine = made.find((item) => item?.publicKey === publicKey);
        expect(mine?.signature, message).toBe(vector);
        expect(mine?.witness).toBe(vector.slice(3));
      }
    }
  });

  it("brings a high s down, as BIP-322 requires", async () => {
    const digest = bip322Digest(keyHash, new TextEncoder().encode("Hello World"));
    const { rs, publicKey } = compact(vectors[1]![1][0]!);
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const high = (n - BigInt(toHex(rs.slice(32)))).toString(16).padStart(64, "0");
    const flipped = Uint8Array.from([...rs.slice(0, 32), ...hexToBytes(`0x${high}`)]);
    const made = await Promise.all([27, 28].map((v) => bip322Simple(digest, toHex(Uint8Array.from([...flipped, v])))));
    expect(made.find((item) => item.publicKey === publicKey)?.signature).toBe(vectors[1]![1][0]);
  });
});

describe("a role that pays in bitcoin", () => {
  const PAYEE = "tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh";
  const block = (over: Record<string, unknown> = {}) => ({ kind: "bitcoin-transfer" as const, recipients: [{ address: PAYEE, label: "Supplier" }, { address: "mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd", label: "" }], budget: { amount: "0.01", periodDays: 7 }, maxFee: "0.00003", ...over });
  const compile = (blocks: unknown[], extra: Record<string, unknown> = {}) => compileRole({ name: "btc-payouts", blocks: blocks as never, members: [], ...extra }, BASE_SEPOLIA);

  it("budgets in satoshis and lists the addresses as written", () => {
    const all = compile([block()]);
    const budget = all.find((change) => "SetAllowance" in change) as Extract<RuleChange, { SetAllowance: unknown }>;
    expect(budget.SetAllowance).toMatchObject({ balance: "1000000", refill: "1000000", period_ns: 7 * 86_400_000_000_000 });
    const set = all.find((change) => "SetBitcoinPermissions" in change) as Extract<RuleChange, { SetBitcoinPermissions: unknown }>;
    expect(set.SetBitcoinPermissions).toEqual({ role: "btc-payouts", permissions: [{ recipients: [PAYEE, "mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd"], allowance: budget.SetAllowance.key, max_fee: "3000" }] });
    const budgets = budgetsOf(all, BASE_SEPOLIA);
    expect(budgets[hexOf(budget.SetAllowance.key).toLowerCase()]).toMatchObject({ token: { symbol: "BTC", decimals: 8 }, label: "btc-payouts Bitcoin payments" });
    expect(describeChange(set, { profile: BASE_SEPOLIA, budgets })).toEqual({
      title: 'Let role "btc-payouts" pay in bitcoin',
      details: [`Pay in bitcoin ${PAYEE}, mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd, with at most 0.00003 BTC of network fee per transaction, within budget "btc-payouts Bitcoin payments" (amounts and fees)`],
    });
  });

  it("is sent only to vaults that use it, and cleared when asked", () => {
    const wrap = { kind: "wrap", budget: { amount: "0.01", periodDays: 1 } };
    expect(compile([wrap]).some((change) => "SetBitcoinPermissions" in change)).toBe(false);
    expect(compile([wrap], { clearBitcoinPermissions: true }).find((change) => "SetBitcoinPermissions" in change)).toEqual({ SetBitcoinPermissions: { role: "btc-payouts", permissions: [] } });
  });

  it("refuses what is not an address, a fee ceiling the vault would refuse, and more than a satoshi's precision", () => {
    expect(() => compile([block({ recipients: [{ address: "0x1111111111111111111111111111111111111111", label: "" }] })])).toThrow(/not a Bitcoin address/);
    expect(() => compile([block({ recipients: [] })])).toThrow(/Bitcoin recipient/);
    expect(() => compile([block({ maxFee: "0.011" })])).toThrow(/at most 0.01 BTC/);
    expect(() => compile([block({ maxFee: "0" })])).toThrow(/fee ceiling/);
    expect(() => compile([block({ budget: { amount: "0.000000001", periodDays: 1 } })])).toThrow(/too precise/);
  });
});

describe("a message the owners have the Bitcoin address sign", () => {
  it("reads as the vault writes it, and never as a personal_sign message", () => {
    // The vector of contracts/vault/src/bitcoin.rs.
    const message = personalMessage(84532, "Address ownership, 3 December 2026");
    expect(personalMessageText(message, true)).toBe("Sign this message with the account's Bitcoin address:\n| Address ownership, 3 December 2026");
    const args = Buffer.from(JSON.stringify({ messages: [message, personalMessage(84532, "second")] })).toString("base64");
    const text = ownerActionText({ vault: "v.testnet", action_id: "00".repeat(32), expires_at_ns: "1", action: { Calls: { calls: [{ method: "submit_bitcoin_messages", args, gas_tgas: 100 }] } } });
    expect(text.split("\n").slice(1, 5)).toEqual(["Sign this message with the account's Bitcoin address:", "| Address ownership, 3 December 2026", "Sign this message with the account's Bitcoin address:", "| second"]);
    // The second of two personal messages is not taken for a Bitcoin one.
    const evm = describeVaultCall({ method: "submit_personal_messages", messages: [message, personalMessage(84532, "second")] }, { profile: BASE_SEPOLIA });
    expect(evm.details[1]).toBe("Sign this message with the account's address (chain 84532):\n| second");
    const btc = describeVaultCall({ method: "submit_bitcoin_messages", messages: [message] }, { profile: BASE_SEPOLIA });
    expect(btc.title).toBe("Sign a message with the account's Bitcoin address");
  });
});

describe("several Esplora APIs", () => {
  it("go to the next only when one cannot be read", async () => {
    const asked: string[] = [];
    const fetcher = (async (url: string) => {
      asked.push(url);
      if (url.startsWith("https://down.example")) throw new TypeError("fetch failed");
      if (url.startsWith("https://busy.example")) return new Response("busy", { status: 503 });
      return Response.json([{ txid: "aa", vout: 0, value: 1000, status: { confirmed: true } }]);
    }) as typeof fetch;
    const api = esploraApis(["https://down.example/api", "https://busy.example/api", "https://up.example/api"], fetcher);
    expect(await api.utxos("tb1q")).toEqual([{ txid: "aa", vout: 0, value: 1000, confirmed: true }]);
    expect(asked.map((url) => new URL(url).host)).toEqual(["down.example", "busy.example", "up.example"]);
    await expect(esploraApis(["https://down.example/api"], fetcher).utxos("tb1q")).rejects.toThrow("fetch failed");
    expect(() => esploraApis([])).toThrow("no Bitcoin API");
  });
});
