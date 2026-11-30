import type { PrismaClient } from "@euthyna/db";
import { describe, expect, it, vi } from "vitest";

import type { NearClient } from "./near.js";
import { OmniRolesService, type OmniRolesConfig } from "./omniroles.js";

const treasury = { organizationId: "org-1", daoAccountId: "acme.dao.testnet", vaultAccountId: "acme-vault.testnet" };

/** A vault where `allows` lists the roles whose rules allow the request, and the agent holds `held`. */
function service(input: { vault: { allowed: boolean; reason: string | null }; allows?: string[]; held?: string[]; reasons?: Record<string, string> }) {
  const audit: Array<Record<string, unknown>> = [];
  const prisma = {
    treasury: { findUnique: async () => treasury },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        audit.push(data);
        return { id: `audit-${audit.length}`, ...data };
      },
    },
  } as unknown as PrismaClient;
  const held = input.held ?? ["suppliers"];
  const near = {
    viewFunction: vi.fn(async (account: string, method: string, args: { role?: string }) => {
      expect(account).toBe("agent-vault.testnet");
      if (method === "check_operation") {
        const allowed = input.allows ? input.allows.includes(args.role!) : input.vault.allowed;
        const reason = input.reasons?.[args.role!] ?? input.vault.reason ?? "ERR_PERMISSION_DENIED";
        return { allowed, reason: allowed ? null : reason, requires_delay: false, requires_cosign: false };
      }
      if (method === "rule_sequence") return held.length;
      if (method === "list_rule_changes") return held.map((role) => ({ state: "Executed", change: { GrantMembership: { role, member: "bot.testnet" } } })).reverse();
      if (method === "get_membership") return { active: held.includes(args.role!) };
      throw new Error(`unexpected view ${method}`);
    }),
  } as unknown as NearClient;
  return { omniroles: new OmniRolesService(prisma, near, {} as OmniRolesConfig), audit, near };
}

const agent = { agentId: "agent-1", nearAccountId: "bot.testnet", vaultAccountId: "agent-vault.testnet", role: "suppliers" };
const request = { chain_id: 84532, target: Array(20).fill(1), calldata: [0xa9, 0x05, 0x9c, 0xbb], reference: "INV-1" };

describe("agent dry run", () => {
  it("reports the API's refusal when the role allows the call", async () => {
    const { omniroles, audit } = service({ vault: { allowed: true, reason: null } });
    const result = await omniroles.checkOperation("org-1", agent, request, async () => ({
      code: "recipient_refused",
      reasons: ["0xAttacker is not a registered supplier"],
    }));
    expect(result).toMatchObject({ allowed: false, refusedBy: "api", reason: "CHECK:recipient_refused:0xAttacker is not a registered supplier" });
    expect(result.explanation).toBe("Check: 0xAttacker is not a registered supplier");
    expect(audit[0]).toMatchObject({ action: "operation.refused" });
  });

  it("keeps the vault's refusal and does not run the API's checks", async () => {
    const { omniroles } = service({ vault: { allowed: false, reason: "ERR_ROLE_DISABLED" } });
    const checks = vi.fn(async () => null);
    const result = await omniroles.checkOperation("org-1", agent, request, checks);
    expect(result).toMatchObject({ allowed: false, refusedBy: "vault", reason: "ERR_ROLE_DISABLED" });
    expect(checks).not.toHaveBeenCalled();
  });

  it("allows when both the vault and the API's checks allow", async () => {
    const { omniroles, audit } = service({ vault: { allowed: true, reason: null } });
    const result = await omniroles.checkOperation("org-1", agent, request, async () => null);
    expect(result).toMatchObject({ allowed: true, refusedBy: null, explanation: null });
    expect(audit[0]).toMatchObject({ action: "operation.allowed" });
  });

  it("acts under another role the agent holds when its first does not allow it, as Zodiac's roles", async () => {
    const { omniroles, audit } = service({ vault: { allowed: false, reason: "ERR_PERMISSION_DENIED" }, allows: ["ops-base"], held: ["suppliers", "ops-base", "ops-solana"] });
    const result = await omniroles.checkOperation("org-1", agent, request, async () => null);
    expect(result).toMatchObject({ allowed: true, role: "ops-base" });
    expect(audit[0]).toMatchObject({ action: "operation.allowed", metadata: { role: "ops-base" } });
  });

  it("asks only the role the agent names, and refuses as the first role when none allows it", async () => {
    const named = service({ vault: { allowed: false, reason: "ERR_PERMISSION_DENIED" }, allows: ["ops-base"], held: ["suppliers", "ops-base"] });
    expect(await named.omniroles.checkOperation("org-1", agent, request, async () => null, "ops-solana")).toMatchObject({ allowed: false, role: "ops-solana" });
    expect(named.near.viewFunction).toHaveBeenCalledTimes(1);
    const none = service({ vault: { allowed: false, reason: "ERR_PERMISSION_DENIED" }, allows: [], held: ["suppliers", "ops-base"] });
    expect(await none.omniroles.checkOperation("org-1", agent, request, async () => null)).toMatchObject({ allowed: false, role: "suppliers", reason: "ERR_PERMISSION_DENIED" });
  });

  it("shows the refusal of the role that matched the call: over budget says more than another role's mismatch", async () => {
    const reasons = { suppliers: 'ERR_PERMISSION_DENIED:{"status":"parameterNotAllowed","node":1}', "ops-base": 'ERR_PERMISSION_DENIED:{"status":"allowanceExceeded","node":2}' };
    const { omniroles } = service({ vault: { allowed: false, reason: null }, allows: [], held: ["suppliers", "ops-base"], reasons });
    const result = await omniroles.checkOperation("org-1", agent, request, async () => null);
    expect(result).toMatchObject({ allowed: false, role: "ops-base", explanation: "the amount exceeds what is left of the budget this period" });
  });
});
