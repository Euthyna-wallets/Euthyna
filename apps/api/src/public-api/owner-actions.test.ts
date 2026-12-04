import { describe, expect, it } from "vitest";

import { ApiError } from "./errors.js";
import { grantChanges, requiredApprovals, roleChanges, roleWriteSchema } from "./owner-actions.js";

const FEES = { gas_limit: "200000", max_fee_per_gas: "1", max_priority_fee_per_gas: "1", max_total_fee: "1" };
const KEY = `0x${"ab".repeat(32)}`;

describe("what the owners decide", () => {
  it("writes a role whole: the role, its Solana and NEAR rights, its budgets", () => {
    const role = roleWriteSchema.parse({
      evm: [{ network: "eip155:8453", target: `0x${"11".repeat(20)}`, function: "0xA9059CBB", conditions: [{ parent: 0, paramType: 1, operator: 28, compValue: KEY.toUpperCase().replace("0X", "0x") }] }],
      solana: [{ asset: "SOL", recipients: ["11111111111111111111111111111111"], allowance: KEY }],
      delay: { above: "500", seconds: 3600 },
      co_sign: { above: "1000", role: "cfo" },
      velocity: { limit: "10", window_seconds: 60 },
      evm_fees: FEES,
      allowances: [{ key: KEY, balance: "1", refill: "1", max_refill: "1", period_seconds: 86_400 }],
    });
    const changes = roleChanges("payments", role);
    expect(changes.map((change) => Object.keys(change)[0])).toEqual(["SetRole", "SetSolanaPermissions", "SetNearPermissions", "SetAllowance"]);
    expect(changes[0]).toEqual({
      SetRole: {
        role: "payments",
        config: {
          guard_required: false,
          enabled: true,
          permissions: [{ chain_id: 8453, target: new Array(20).fill(0x11), selector: [0xa9, 0x05, 0x9c, 0xbb], conditions: [{ parent: 0, paramType: 1, operator: 28, compValue: KEY }], allow_value: false }],
          operation_delay_threshold: "500",
          operation_delay_ns: 3_600_000_000_000,
          co_sign_threshold: "1000",
          co_signer_role: "cfo",
          velocity: { limit: "10", window_ns: 60_000_000_000 },
          ...FEES,
        },
      },
    });
    expect(changes[1]).toEqual({ SetSolanaPermissions: { role: "payments", permissions: [{ asset: "Sol", recipients: [new Array(32).fill(0)], allowance: new Array(32).fill(0xab) }] } });
    expect(changes[2]).toEqual({ SetNearPermissions: { role: "payments", permissions: [] } });
    expect(changes[3]).toEqual({ SetAllowance: { key: new Array(32).fill(0xab), balance: "1", refill: "1", max_refill: "1", period_ns: 86_400_000_000_000 } });
  });

  it("refuses what the vault would not take, before any owner signs", () => {
    const base = { evm: [], evm_fees: FEES };
    expect(roleWriteSchema.safeParse({ ...base, evm: [{ network: "base", target: `0x${"11".repeat(20)}`, conditions: [] }] }).success).toBe(false);
    expect(roleWriteSchema.safeParse({ ...base, delay: { above: "1", seconds: 91 * 86_400 } }).success).toBe(false);
    expect(roleWriteSchema.safeParse({ ...base, allowances: new Array(6).fill({ key: KEY, balance: "1", refill: "1", max_refill: "1", period_seconds: 1 }) }).success).toBe(false);
    expect(roleWriteSchema.safeParse({ ...base, guard_required: true }).success).toBe(false);
    expect(roleWriteSchema.safeParse({ ...base, co_sign: { above: "1", role: "__dao__" } }).success).toBe(false);
  });

  it("grants a role to an agent for a time and a number of uses", () => {
    expect(grantChanges("payments", "agent.testnet", { starts_at: "2026-12-01T00:00:00Z", ends_at: null, max_uses: 3 })).toEqual([
      { GrantMembership: { role: "payments", member: "agent.testnet", kind: "Agent", starts_at_ns: "1796083200000000000", ends_at_ns: null, max_uses: 3 } },
    ]);
    expect(() => grantChanges("payments", "agent.testnet", { starts_at: "2026-12-02T00:00:00Z", ends_at: "2026-12-01T00:00:00Z", max_uses: null })).toThrow(ApiError);
  });
});

describe("rule changes, as the vault lists them", () => {
  it("reads them newest first, by the vault's sequence, with a cursor to the older ones", async () => {
    const { OwnerActions } = await import("./owner-actions.js");
    const asked: unknown[] = [];
    const db = { treasury: { findFirst: async ({ where }: { where: { id: string } }) => (where.id === "a1" ? { id: "a1", daoAccountId: "d", vaultAccountId: "v.testnet", ownedByVault: true } : null) } };
    const chain = {
      view: async (_account: string, method: string, args: Record<string, unknown>) => {
        asked.push({ method, args });
        if (method === "rule_sequence") return 5;
        return [
          { queue_id: [1, 2], change: { Upgrade: { code_hash: "x" } }, state: "Queued", proposed_by: "v.testnet", queued_at_ns: "1", execute_after_ns: "1764547200000000000", expires_at_ns: "2" },
          { queue_id: [3], change: "CancelRecovery", state: "Executed", proposed_by: "v.testnet", queued_at_ns: "1", execute_after_ns: "1764547200000000000", expires_at_ns: "2" },
        ];
      },
    };
    const actions = new OwnerActions(db as never, chain as never);
    const page = await actions.ruleChanges("acme", "a1", 2, null);
    expect(asked).toEqual([{ method: "rule_sequence", args: {} }, { method: "list_rule_changes", args: { before: 6, limit: 2 } }]);
    expect(page).toEqual({
      data: [
        { id: "0102", kind: "Upgrade", state: "queued", execute_after: "2025-12-01T00:00:00.000Z", action_id: null },
        { id: "03", kind: "CancelRecovery", state: "executed", execute_after: "2025-12-01T00:00:00.000Z", action_id: null },
      ],
      next_cursor: "4",
    });
    expect((await actions.ruleChanges("acme", "a1", 2, "3"))!.next_cursor).toBeNull();
    expect(await actions.ruleChanges("acme", "zz", 2, null)).toBeNull();
    await expect(actions.ruleChanges("acme", "a1", 2, "abc")).rejects.toMatchObject({ code: "invalid_cursor" });
  });
});

describe("how many owners an action needs, as the vault counts", () => {
  const call = (method: string) => ({ method, args: "", gas_tgas: 20 });
  it("one owner suspends at once; anything else takes the threshold", () => {
    expect(requiredApprovals({ Calls: { calls: [call("suspend_member"), call("suspend_member")] } }, 3)).toBe(1);
    expect(requiredApprovals({ Calls: { calls: [call("suspend_member"), call("pause")] } }, 3)).toBe(3);
    expect(requiredApprovals({ Calls: { calls: [call("suspend_member"), call("revoke_typed_data")] } }, 3)).toBe(1);
    expect(requiredApprovals({ SetOwnerDelay: { seconds: "0" } }, 2)).toBe(2);
    expect(requiredApprovals("CancelRecovery", 2)).toBe(2);
  });
});
