import { describe, expect, it } from "vitest";

import { BASE_SEPOLIA, compileRole, describeVaultCall, type RoleBlock, type RuleChange } from "./roles.js";

const compile = (blocks: RoleBlock[], extra: { agentCoSigners?: boolean } = {}) =>
  compileRole({ name: "defi", blocks, members: [{ accountId: "agent.testnet", kind: "Agent" }], ...extra }, BASE_SEPOLIA);
const find = <K extends string>(changes: RuleChange[], key: K) =>
  changes.find((change) => key in change) as Extract<RuleChange, Record<K, unknown>> | undefined;

describe("NEAR contract calls", () => {
  const swap: RoleBlock = {
    kind: "near-call",
    contract: "usdc.testnet",
    method: "ft_transfer_call",
    conditions: [
      { path: ["receiver_id"], check: { op: "eq", value: '"v2.ref-finance.testnet"' } },
      { path: ["msg", "@json", "actions", "0", "token_out"], check: { op: "one_of", value: ['"wrap.testnet"'] } },
    ],
    maxDeposit: "1",
    maxGasTgas: 150,
    budget: { amount: "5000000", periodDays: 1 },
    chargeFrom: { arg: ["amount"] },
  };

  it("compile to the vault's permission and budget", () => {
    const changes = compile([swap]);
    const permission = find(changes, "SetNearCallPermissions")!.SetNearCallPermissions.permissions[0]!;
    expect(permission).toMatchObject({ contract: "usdc.testnet", method: "ft_transfer_call", max_deposit: "1", max_gas_tgas: 150 });
    expect(permission.charge?.from).toEqual({ from: "arg", path: ["amount"] });
    const budget = find(changes, "SetAllowance")!.SetAllowance;
    expect(budget.balance).toBe("5000000");
    expect(budget.key).toEqual(permission.charge?.allowance);
  });

  it("refuse methods that move the account and values that are not JSON", () => {
    expect(() => compile([{ ...swap, method: "add_key" } as RoleBlock])).toThrow(/never permitted/);
    expect(() => compile([{ ...swap, conditions: [{ path: ["a"], check: { op: "eq", value: "not json" } }] } as RoleBlock])).toThrow(/not JSON/);
    const { chargeFrom: _, ...noCharge } = swap as Extract<RoleBlock, { kind: "near-call" }>;
    expect(() => compile([noCharge as RoleBlock])).toThrow(/chargeFrom/);
  });

  it("describe what the owners sign", () => {
    const changes = compile([swap]);
    const text = describeVaultCall({ method: "queue_rule_change", change: find(changes, "SetNearCallPermissions")! }, { profile: BASE_SEPOLIA });
    expect(text.title).toContain("NEAR contract method");
    expect(text.details[0]).toContain("usdc.testnet.ft_transfer_call");
    expect(text.details[0]).toContain("receiver_id = \"v2.ref-finance.testnet\"");
  });
});

describe("Solana programs", () => {
  const transfer: RoleBlock = {
    kind: "solana-program",
    program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    discriminator: "0x03",
    dataLen: 9,
    accountCount: 3,
    accounts: [
      { index: 0, is: { vaultTokenAccount: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" } },
      { index: 2, is: "vault" },
    ],
    writable: [0, 1],
    data: [{ offset: 1, field: "u64_le", check: { lte: "5000000" } }],
    budget: { amount: "8000000", periodDays: 1 },
    chargeOffset: 1,
  };

  it("compile to the vault's permission", () => {
    const permission = find(compile([transfer]), "SetSolanaProgramPermissions")!.SetSolanaProgramPermissions.permissions[0]!;
    expect(permission.discriminator).toBe("Aw==");
    expect(permission.accounts[0]!.is).toMatchObject({ is: "vault_token_account" });
    expect(permission.accounts[1]!.is).toEqual({ is: "vault" });
    expect(permission.data[0]).toEqual({ offset: 1, field: "u64_le", check: { op: "lte", value: "5000000" } });
    expect(permission.charge?.offset).toBe(1);
  });

  it("refuse an eq of the wrong width and a bound on an address", () => {
    expect(() => compile([{ ...transfer, data: [{ offset: 1, field: "u64_le", check: { eq: "0x01" } }] } as RoleBlock])).toThrow(/8 bytes/);
    expect(() => compile([{ ...transfer, data: [{ offset: 1, field: "address", check: { lte: "1" } }] } as RoleBlock])).toThrow(/integer/);
  });
});

describe("Hyperliquid", () => {
  const perps: RoleBlock = {
    kind: "hyperliquid",
    assets: [0, 1, 0],
    side: "sell",
    reduceOnly: true,
    maxSize: "0.5",
    maxNotionalUsd: "5000",
    budget: { amount: "20000", periodDays: 1 },
    maxLeverage: 3,
    transfers: { amount: "100", periodDays: 7 },
  };

  it("scale sizes and USD to 10^-8 and give transfers their own budget", () => {
    const changes = compile([perps]);
    const permission = find(changes, "SetHyperliquidPermission")!.SetHyperliquidPermission.permission!;
    expect(permission).toMatchObject({ assets: [0, 1], is_buy: false, reduce_only: true, max_size: "50000000", max_notional: "500000000000", max_leverage: 3, allow_cross: false, allow_cancel: true });
    const budgets = changes.filter((change) => "SetAllowance" in change);
    expect(budgets).toHaveLength(2);
    expect(permission.transfer_allowance).not.toEqual(permission.notional_allowance);
  });

  it("allow one Hyperliquid block a role", () => {
    expect(() => compile([perps, perps])).toThrow(/one Hyperliquid block/);
  });
});

describe("agent co-signers", () => {
  it("are set only when the draft says so", () => {
    const block: RoleBlock = { kind: "hyperliquid", assets: [0], reduceOnly: false, maxSize: "1", maxNotionalUsd: "1", maxLeverage: 1 };
    expect(find(compile([block]), "SetAgentCoSigners")).toBeUndefined();
    expect(find(compile([block], { agentCoSigners: true }), "SetAgentCoSigners")!.SetAgentCoSigners).toEqual({ role: "defi", allowed: true });
  });
});
