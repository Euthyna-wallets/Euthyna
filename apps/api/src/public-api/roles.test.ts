import { describe, expect, it } from "vitest";

import type { PrismaClient } from "@euthyna/db";

import { ApiError } from "./errors.js";
import { base58, candidates, ChainRoles, executedChanges, liveRoleNames, readRole, type VaultView } from "./roles.js";

// What a testnet vault built from this repository answered, as NEAR's RPC returned it.
const KEY = [63, 134, 172, 148, 220, 98, 128, 84, 87, 5, 125, 250, 49, 124, 210, 166, 227, 161, 219, 6, 119, 154, 4, 48, 189, 15, 65, 52, 134, 173, 116, 248];
const KEY_HEX = "0x3f86ac94dc62805457057dfa317cd2a6e3a1db06779a0430bd0f413486ad74f8";
const PAYMENTS = {
  config: {
    guard_required: false,
    enabled: true,
    permissions: [{
      chain_id: 84532,
      target: [3, 108, 189, 83, 132, 44, 84, 38, 99, 78, 121, 41, 84, 30, 194, 49, 143, 61, 207, 126],
      selector: [169, 5, 156, 187],
      conditions: [
        { parent: 0, paramType: 5, operator: 5, compValue: "0x" },
        { parent: 0, paramType: 1, operator: 16, compValue: "0x000000000000000000000000000000000000000000000000000000000000dead" },
        { parent: 0, paramType: 1, operator: 28, compValue: KEY_HEX },
      ],
      allow_value: false,
    }],
    operation_delay_threshold: null,
    operation_delay_ns: 0,
    co_sign_threshold: null,
    co_signer_role: null,
    velocity: null,
    gas_limit: "200000",
    max_fee_per_gas: "20000000000",
    max_priority_fee_per_gas: "5000000000",
    max_total_fee: "4000000000000000",
  },
};
const MEMBERSHIP = { role: "payments", member: "agent-1.testnet", kind: "Agent", starts_at_ns: "0", ends_at_ns: null, max_uses: null, used_uses: 0, reserved_uses: 2, active: true };
const ALLOWANCE = { balance: "1000000", refill: "1000000", max_refill: "1000000", period_ns: 86400000000000, timestamp_ns: "1795989713328907179", reserved: "2" };

const executed = (change: object) => ({ state: "Executed", change });

/** A vault answering its views from a fixed state; `calls` records each view. */
function vault(state: {
  rules: { state: string; change: object }[];
  roles: Record<string, unknown>;
  memberships?: Record<string, unknown>;
  allowances?: Record<string, unknown>;
  near?: Record<string, unknown[]>;
  solana?: Record<string, unknown[]>;
  bank?: Record<string, unknown>;
  protocols?: Record<string, { near_calls?: unknown[]; solana_programs?: unknown[]; hyperliquid?: unknown; agent_co_signers?: boolean }>;
}) {
  const calls: string[] = [];
  const view: VaultView = async <T,>(_account: string, method: string, args: Record<string, unknown>): Promise<T> => {
    calls.push(method);
    const role = String(args.role ?? "");
    const answer = (() => {
      switch (method) {
        case "rule_sequence":
          return state.rules.length;
        case "list_rule_changes": {
          // As the vault: sequences 1..n, newest first, `limit` below `before`.
          const before = Number(args.before);
          const out = [];
          for (let sequence = before - 1; sequence >= 1 && out.length < Number(args.limit); sequence--) out.push(state.rules[sequence - 1]);
          return out;
        }
        case "get_role":
          return state.roles[role] ?? null;
        case "get_membership":
          return state.memberships?.[`${role}/${String(args.member)}`] ?? null;
        case "get_allowance":
          return state.allowances?.[`0x${Buffer.from(args.key as number[]).toString("hex")}`] ?? null;
        case "get_near_permissions":
          return state.near?.[role] ?? [];
        case "get_solana_permissions":
          return state.solana?.[role] ?? [];
        case "get_bank_permission":
          return state.bank?.[role] ?? null;
        case "get_near_call_permissions":
        case "get_solana_program_permissions":
        case "get_hyperliquid_permission":
        case "get_agent_cosigners": {
          // Absent: a vault before protocol roles, which has no such view.
          const protocols = state.protocols?.[role];
          if (!protocols) throw new Error(`MethodNotFound ${method}`);
          if (method === "get_near_call_permissions") return protocols.near_calls ?? [];
          if (method === "get_solana_program_permissions") return protocols.solana_programs ?? [];
          if (method === "get_hyperliquid_permission") return protocols.hyperliquid ?? null;
          return protocols.agent_co_signers ?? false;
        }
        default:
          throw new Error(`MethodNotFound ${method}`);
      }
    })();
    return answer as T;
  };
  return { view, calls };
}

const db = (rows: Record<string, { organizationId: string; vaultAccountId: string }>) =>
  ({
    treasury: {
      findFirst: async ({ where }: { where: { id: string; organizationId: string } }) => {
        const row = rows[where.id];
        return row && row.organizationId === where.organizationId ? { vaultAccountId: row.vaultAccountId } : null;
      },
    },
  }) as unknown as PrismaClient;

describe("roles read from the vault", () => {
  it("shows protocol rights with their budgets, in hex and base58", async () => {
    const charge = Array(32).fill(7);
    const { view } = vault({
      rules: [],
      roles: { payments: PAYMENTS },
      allowances: { [`0x${"07".repeat(32)}`]: ALLOWANCE },
      protocols: {
        payments: {
          near_calls: [{ contract: "usdc.testnet", method: "ft_transfer_call", conditions: [], max_deposit: "1", max_gas_tgas: 100, charge: { allowance: charge, from: { from: "deposit" } } }],
          solana_programs: [{ program: Array(32).fill(0), discriminator: "Aw==", data_len: null, account_count: null, accounts: [{ index: 2, is: { is: "vault" } }, { index: 1, is: { is: "address", value: Array(32).fill(0) } }], writable: null, data: [], charge: null }],
          hyperliquid: { assets: [0], is_buy: null, reduce_only: true, max_size: "1", max_notional: "1", notional_allowance: null, max_leverage: 1, allow_cross: false, allow_cancel: true, builders: [], transfer_allowance: null },
          agent_co_signers: true,
        },
      },
    });
    const role = await readRole(view, "v.testnet", "payments", []);
    expect(role?.near_calls).toEqual([expect.objectContaining({ contract: "usdc.testnet", charge: { allowance: `0x${"07".repeat(32)}`, from: { from: "deposit" } } })]);
    expect(role?.solana_programs).toEqual([expect.objectContaining({ program: "11111111111111111111111111111111", accounts: [{ index: 2, is: { is: "vault" } }, { index: 1, is: { is: "address", value: "11111111111111111111111111111111" } }] })]);
    expect(role?.hyperliquid).toMatchObject({ reduce_only: true });
    expect(role?.agent_co_signers).toBe(true);
    expect(role?.allowances.map((a) => a.key)).toContain(`0x${"07".repeat(32)}`);
  });

  it("shows a role as the vault holds it", async () => {
    const { view } = vault({
      rules: [],
      roles: { payments: PAYMENTS },
      memberships: { "payments/agent-1.testnet": MEMBERSHIP },
      allowances: { [KEY_HEX]: ALLOWANCE },
    });
    expect(await readRole(view, "v.testnet", "payments", ["agent-1.testnet", "gone.testnet"])).toEqual({
      name: "payments",
      enabled: true,
      members: [{ account: "agent-1.testnet", kind: "agent", active: true, starts_at: null, ends_at: null, max_uses: null, used_uses: 0, reserved_uses: 2 }],
      evm: [{
        network: "eip155:84532",
        target: "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
        function: "0xa9059cbb",
        allow_value: false,
        conditions: PAYMENTS.config.permissions[0]!.conditions,
      }],
      solana: [],
      bitcoin: [],
      near: [],
      bank: null,
      near_calls: [],
      solana_programs: [],
      hyperliquid: null,
      evm_signatures: null,
      agent_co_signers: false,
      delay: null,
      co_sign: null,
      velocity: null,
      evm_fees: { gas_limit: "200000", max_fee_per_gas: "20000000000", max_priority_fee_per_gas: "5000000000", max_total_fee: "4000000000000000" },
      allowances: [{ key: KEY_HEX, balance: "1000000", refill: "1000000", max_refill: "1000000", period_seconds: 86400, reserved: "2" }],
    });
  });

  it("reads Solana, NEAR and bank rights and their budgets", async () => {
    const other = Array.from({ length: 32 }, (_, i) => i + 1);
    const { view } = vault({
      rules: [],
      roles: {
        ops: {
          config: {
            ...PAYMENTS.config,
            permissions: [],
            operation_delay_threshold: "500",
            operation_delay_ns: "3600000000000",
            co_sign_threshold: "1000",
            co_signer_role: "cfo",
            velocity: { limit: "10", window_ns: 60_000_000_000 },
          },
        },
      },
      memberships: { "ops/alice.testnet": { ...MEMBERSHIP, member: "alice.testnet", kind: "Human", starts_at_ns: "1795989713000000000", ends_at_ns: "1795989773000000000", max_uses: 3 } },
      solana: { ops: [{ asset: "Sol", recipients: [new Array(32).fill(0)], allowance: KEY }, { asset: { Spl: { mint: other } }, recipients: [], allowance: KEY }] },
      near: { ops: [{ token: "usdc.testnet", receivers: ["shop.testnet"], allowance: other, min_per_transfer: "1", max_per_transfer: "100" }] },
      bank: { ops: { allowance: KEY, max_per_payout: "50000" } },
      allowances: { [KEY_HEX]: ALLOWANCE },
    });
    const role = await readRole(view, "v.testnet", "ops", ["alice.testnet"]);
    expect(role?.members).toEqual([{ account: "alice.testnet", kind: "human", active: true, starts_at: "2026-11-29T22:01:53.000Z", ends_at: "2026-11-29T22:02:53.000Z", max_uses: 3, used_uses: 0, reserved_uses: 2 }]);
    expect(role?.solana).toEqual([
      { asset: "SOL", recipients: ["11111111111111111111111111111111"], allowance: KEY_HEX },
      { asset: base58(other), recipients: [], allowance: KEY_HEX },
    ]);
    expect(role?.near).toEqual([{ token: "usdc.testnet", receivers: ["shop.testnet"], allowance: `0x${Buffer.from(other).toString("hex")}`, min_per_transfer: "1", max_per_transfer: "100" }]);
    expect(role?.bank).toEqual({ allowance: KEY_HEX, max_per_payout: "50000" });
    expect(role?.delay).toEqual({ above: "500", seconds: 3600 });
    expect(role?.co_sign).toEqual({ above: "1000", role: "cfo" });
    expect(role?.velocity).toEqual({ limit: "10", window_seconds: 60 });
    // A budget the vault does not hold is not shown.
    expect(role?.allowances.map((allowance) => allowance.key)).toEqual([KEY_HEX]);
  });

  it("is null when the vault has no such role", async () => {
    const { view } = vault({ rules: [], roles: {} });
    expect(await readRole(view, "v.testnet", "nope", [])).toBeNull();
  });

  it("finds every executed change, page after page", async () => {
    const rules = Array.from({ length: 120 }, (_, i) => (i === 7 ? { state: "Vetoed", change: { SetRole: { role: `r${i}` } } } : executed({ SetRole: { role: `r${i}` } })));
    const { view, calls } = vault({ rules, roles: {} });
    const changes = await executedChanges(view, "v.testnet");
    expect(changes).toHaveLength(119);
    expect(changes[0]).toEqual({ SetRole: { role: "r0" } });
    expect(changes.at(-1)).toEqual({ SetRole: { role: "r119" } });
    expect(calls.filter((call) => call === "list_rule_changes")).toHaveLength(3);
  });

  it("counts queued roles as the account's, less removed ones and vetoed changes", async () => {
    const rules = [
      executed({ SetRole: { role: "payments" } }),
      executed({ SetRole: { role: "old" } }),
      { state: "Queued", change: { SetRole: { role: "ops-base" } } },
      { state: "Vetoed", change: { SetRole: { role: "vetoed" } } },
      { state: "Queued", change: { RemoveRole: { role: "old" } } },
      { state: "Expired", change: { RemoveRole: { role: "payments" } } },
    ];
    const { view } = vault({ rules, roles: {} });
    expect([...(await liveRoleNames(view, "v.testnet"))].sort()).toEqual(["ops-base", "payments"]);
  });

  it("takes names from the changes and what they are from the vault", async () => {
    const changes = [
      { SetRole: { role: "payments" } },
      { GrantMembership: { role: "payments", member: "a.testnet" } },
      { RemoveRole: { role: "old" } },
      { GrantMembership: { role: "payments", member: "b.testnet" } },
      { RevokeMembership: { role: "payments", member: "a.testnet" } },
    ];
    // A revoked member stays a candidate: the vault says it is inactive.
    expect(candidates(changes)).toEqual(new Map([["payments", new Set(["a.testnet", "b.testnet"])]]));
  });

  it("lists an organization's account's roles, and only its own", async () => {
    const { view } = vault({
      rules: [
        executed({ SetRole: { role: "payments" } }),
        executed({ SetRole: { role: "removed" } }),
        executed({ GrantMembership: { role: "payments", member: "agent-1.testnet" } }),
      ],
      roles: { payments: PAYMENTS },
      memberships: { "payments/agent-1.testnet": MEMBERSHIP },
      allowances: { [KEY_HEX]: ALLOWANCE },
    });
    const roles = new ChainRoles(db({ a1: { organizationId: "acme", vaultAccountId: "v.testnet" } }), view);
    const list = await roles.list("acme", "a1");
    expect(list?.map((role) => [role.name, role.members.map((member) => member.account)])).toEqual([["payments", ["agent-1.testnet"]]]);
    expect(await roles.list("other", "a1")).toBeNull();
    expect(await roles.get("other", "a1", "payments")).toBe("no_account");
    expect((await roles.get("acme", "a1", "payments"))).toMatchObject({ name: "payments" });
    expect(await roles.get("acme", "a1", "removed")).toBeNull();
  });

  it("refuses to show part of the roles when NEAR cannot be read", async () => {
    const view: VaultView = async () => {
      throw new Error("timeout");
    };
    const roles = new ChainRoles(db({ a1: { organizationId: "acme", vaultAccountId: "v.testnet" } }), view);
    const error = await roles.list("acme", "a1").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 503, code: "unavailable" });
  });
});
