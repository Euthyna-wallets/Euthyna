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
          budget: { amount: "20000000", periodDays: 1 },
          chargeOffset: 1,
        },
        { kind: "hyperliquid", assets: [0], reduceOnly: true, maxSize: "0.5", maxNotionalUsd: "5000", maxLeverage: 2, budget: { amount: "20000", periodDays: 1 } },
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
    expect(() => changes({ blocks: [{ kind: "near-call", contract: "a.testnet", method: "add_key", conditions: [], maxDeposit: "0", maxGasTgas: 10, budget: { amount: "1", periodDays: 1 }, chargeFrom: "deposit" }] })).toThrow(/never permitted/);
  });

  it("refuse a block that can move value without a budget per period (audit A-05)", () => {
    const transfer = { kind: "solana-program", program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", discriminator: "0x03", accounts: [{ index: 2, is: "vault" }], data: [] };
    expect(() => changes({ blocks: [transfer] })).toThrow(/needs a budget per period/);
    expect(() => changes({ blocks: [{ kind: "hyperliquid", assets: [0], reduceOnly: true, maxSize: "0.5", maxNotionalUsd: "5000", maxLeverage: 2 }] })).toThrow(/notional budget/);
  });
});

describe("evm-call blocks", () => {
  const supply = (chainId: number) => ({
    kind: "evm-call",
    chainId,
    target: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
    signature: "supply(address,uint256,address,uint16)",
    args: [{ oneOf: ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"] }, "budget", "vault", "pass"],
    budget: { amount: "100", periodDays: 1 },
    budgetDecimals: 6,
    approve: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  });

  it("compile on a mainnet server, alone or with other self-contained blocks", () => {
    const list = roleBlocksChanges("treasury", roleBlocksSchema.parse({ blocks: [supply(1)] }), "mainnet");
    expect(keys(list)).toContain("SetRole");
    const role = list.find((change) => "SetRole" in change) as { SetRole: { config: { permissions: Array<{ chain_id: number }> } } };
    expect(role.SetRole.config.permissions.map((permission) => permission.chain_id)).toEqual([1, 1]);
  });

  it("refuse another network's chain", () => {
    expect(() => roleBlocksChanges("treasury", roleBlocksSchema.parse({ blocks: [supply(1)] }), "testnet")).toThrow(/not on this server's network/);
    expect(() => roleBlocksChanges("treasury", roleBlocksSchema.parse({ blocks: [supply(84532)] }), "mainnet")).toThrow(/not on this server's network/);
  });

  it("refuse Base Sepolia's preset blocks on a mainnet server", () => {
    expect(() => roleBlocksChanges("treasury", roleBlocksSchema.parse({ blocks: [supply(1), { kind: "wrap", budget: { amount: "1", periodDays: 1 } }] }), "mainnet")).toThrow(/contract calls/);
  });

  it("refuse an argument check the schema does not know", () => {
    expect(() => roleBlocksSchema.parse({ blocks: [{ ...supply(1), args: [{ like: "x" }, "budget", "vault", "pass"] }] })).toThrow();
  });
});
