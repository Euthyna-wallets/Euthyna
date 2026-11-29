import type { PrismaClient } from "@euthyna/db";
import { describe, expect, it, vi } from "vitest";

import type { NearClient } from "./near.js";
import { OmniRolesService, type OmniRolesConfig } from "./omniroles.js";

const treasury = { organizationId: "org-1", daoAccountId: "acme.dao.testnet", vaultAccountId: "acme-vault.testnet" };

function service(input: { vault: { allowed: boolean; reason: string | null } }) {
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
  const near = {
    viewFunction: vi.fn(async (_account: string, method: string) => {
      if (method === "check_operation") return { ...input.vault, requires_delay: false, requires_cosign: false };
      throw new Error(`unexpected view ${method}`);
    }),
  } as unknown as NearClient;
  return { omniroles: new OmniRolesService(prisma, near, {} as OmniRolesConfig), audit };
}

const agent = { agentId: "agent-1", nearAccountId: "bot.testnet", role: "suppliers" };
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
});

