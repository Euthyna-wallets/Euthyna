import { describe, expect, it } from "vitest";

import { roleBlocksChanges, roleBlocksSchema } from "./role-blocks.js";

const changes = (body: unknown) => roleBlocksChanges("defi", roleBlocksSchema.parse(body), "testnet");
const keys = (list: object[]) => list.map((change) => Object.keys(change)[0]);

describe("protocol role blocks", () => {
  it("compile a Rhea swap on NEAR, a Solana instruction and Hyperliquid trading", () => {
    const list = changes({
      blocks: [
        {
          kind: "near-call",
          contract: "usdc.testnet",
          method: "ft_transfer_call",
          conditions: [{ path: ["receiver_id"], check: { op: "eq", value: '"v2.ref-finance.testnet"' } }],
          maxDeposit: "1",
          maxGasTgas: 150,
          budget: { amount: "5000000", periodDays: 1 },
          chargeFrom: { arg: ["amount"] },
        },
        {
          kind: "solana-program",
          program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          discriminator: "0x03",
          accounts: [{ index: 2, is: "vault" }],
          data: [{ offset: 1, field: "u64_le", check: { lte: "5000000" } }],
        },
        { kind: "hyperliquid", assets: [0], reduceOnly: true, maxSize: "0.5", maxNotionalUsd: "5000", maxLeverage: 2 },
      ],
      agent_co_signers: true,
    });
    expect(keys(list)).toEqual(expect.arrayContaining(["SetNearCallPermissions", "SetSolanaProgramPermissions", "SetHyperliquidPermission", "SetAgentCoSigners"]));
  });

  it("leave older vaults' changes alone unless protocol rights are in play", () => {
    const list = changes({ blocks: [{ kind: "wrap", budget: { amount: "1", periodDays: 1 } }] });
    expect(keys(list)).not.toContain("SetNearCallPermissions");
    const cleared = changes({ blocks: [{ kind: "wrap", budget: { amount: "1", periodDays: 1 } }], clear_protocol_rights: true });
    expect(cleared).toContainEqual({ SetHyperliquidPermission: { role: "defi", permission: null } });
  });

  it("refuse malformed blocks", () => {
    expect(() => roleBlocksSchema.parse({ blocks: [{ kind: "near-call", contract: "Bad Account", method: "x", conditions: [], maxDeposit: "0", maxGasTgas: 10 }] })).toThrow();
    expect(() => roleBlocksSchema.parse({ blocks: [{ kind: "hyperliquid", assets: [0], reduceOnly: false, maxSize: "0.123456789", maxNotionalUsd: "1", maxLeverage: 1 }] })).toThrow();
    expect(() => changes({ blocks: [{ kind: "near-call", contract: "a.testnet", method: "add_key", conditions: [], maxDeposit: "0", maxGasTgas: 10 }] })).toThrow(/never permitted/);
  });
});
