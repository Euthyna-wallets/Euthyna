import { describe, expect, it } from "vitest";

import { heldOperationView, liveSignatureView } from "./holds.js";

const NOW = Date.UTC(2026, 11, 2, 12);
const ns = (ms: number) => String(BigInt(ms) * 1_000_000n);

describe("held operations and live signatures, as the vault keeps them", () => {
  it("says what a held operation waits for", () => {
    const hold = { op_id: [0xab, 0xcd], kind: { NearCall: { gas_tgas: 50 } }, role: "ops", member: "bot.testnet", needs_cosign: true, cosigned_by: null, release_after_ns: ns(NOW + 60_000), expires_at_ns: ns(NOW + 86_400_000) };
    expect(heldOperationView(hold, NOW)).toEqual({
      id: "0xabcd", kind: "near_call", role: "ops", member: "bot.testnet", waiting_for: ["co-signature", "delay"], needs_cosign: true, cosigned_by: null,
      release_after: new Date(NOW + 60_000).toISOString(), expires_at: new Date(NOW + 86_400_000).toISOString(),
    });
    expect(heldOperationView({ ...hold, kind: "TypedData", cosigned_by: "alice.testnet", release_after_ns: ns(NOW) }, NOW)).toMatchObject({ kind: "typed_data", waiting_for: [] });
  });

  it("reads a CoW order and a Permit2 approval in clear", () => {
    const order = liveSignatureView({ op_id: [1], valid_until: 1_800_000_000 }, { op_id: [1], intent: { CowOrder: { chain_id: 8453, sell_token: Array(20).fill(0x11), buy_token: Array(20).fill(0x22), sell_amount: "1000000", buy_amount: "1", valid_to: 1_800_000_000, kind: "Sell" } }, signature: { r: [] } });
    expect(order).toMatchObject({ kind: "cow_order", chain_id: 8453, sell_token: `0x${"11".repeat(20)}`, side: "sell", signed: true, valid_until: "2027-01-15T08:00:00.000Z" });
    const permit = liveSignatureView({ op_id: [2], valid_until: 1_800_000_000 }, { op_id: [2], intent: { Permit2Single: { chain_id: 1, token: Array(20).fill(0x33), amount: "5", expiration: 1, spender: Array(20).fill(0x44), sig_deadline: 1 } }, signature: null });
    expect(permit).toMatchObject({ kind: "permit2", spender: `0x${"44".repeat(20)}`, amount: "5", signed: false });
  });
});
