import type { PrismaClient } from "@euthyna/db";
import { BASE_SEPOLIA, compileRole, NEAR_TESTNET_TOKENS, type RoleDraft } from "@euthyna/sdk/roles";
import { describe, expect, it, vi } from "vitest";

import type { NearClient } from "./near.js";
import { cardOwner, nearTransferSummary, OmniRolesService, type OmniRolesConfig } from "./omniroles.js";

const treasury = { organizationId: "org-1", daoAccountId: "acme.factory.testnet", vaultAccountId: "acme-vault.mandateos.testnet", baseChainId: 84532 };
const LARRY = "larry-09d0b2-agent.mandateos.testnet";
const CARD = "larry-09d0b2-card.mandateos.testnet";
const USDC = NEAR_TESTNET_TOKENS[0]!;

function service(options: { legacy?: boolean; existing?: unknown[]; balances?: Record<string, string>; executed?: unknown[] } = {}) {
  const prisma = {
    treasury: { findUnique: async () => treasury },
    supplierWallet: { findMany: async () => [] },
    agent: { findMany: async () => [{ name: "Larry", nearAccountId: LARRY, active: true }] },
  } as unknown as PrismaClient;
  const near = {
    viewFunction: vi.fn(async (account: string, method: string, args: Record<string, string>) => {
      if (method === "get_near_permissions") {
        if (options.legacy) throw new Error("MethodNotFound");
        return options.existing ?? [];
      }
      if (method === "list_rule_changes") return (options.executed ?? []).slice().reverse().map((change) => ({ change, state: "Executed" }));
      if (method === "get_role") return { config: { enabled: true } };
      if (method === "get_allowance") return { balance: "10000000", reserved: "0", max_refill: "10000000", period_ns: 86_400_000_000_000 };
      if (method === "ft_balance_of") return options.balances?.[`${account}:${args.account_id}`] ?? "0";
      throw new Error(`unexpected view ${method}`);
    }),
  } as unknown as NearClient;
  const config = { proposalBondYocto: "1", proposalPeriodNs: "1" } as OmniRolesConfig;
  return new OmniRolesService(prisma, near, config);
}

const refill: RoleDraft = {
  name: "card-refill",
  blocks: [{ kind: "near-transfer", token: "USDC", receivers: [{ accountId: CARD, label: "Larry's card" }], budget: { amount: "10", periodDays: 1 }, maxPerTransfer: "5" }],
  members: [{ accountId: LARRY, kind: "Agent" }],
};
const evmOnly: RoleDraft = { name: "card-refill", blocks: [{ kind: "wrap", budget: { amount: "0.1", periodDays: 1 } }], members: [] };

describe("NEAR holdings and activity", () => {

  it("names card refills and plain transfers", () => {
    const agents = [{ name: "Larry", nearAccountId: LARRY }];
    expect(nearTransferSummary({ amount: "5000000", receiver_id: CARD }, USDC, cardOwner(CARD, agents))).toBe("Refilled Larry's card with 5 USDC");
    expect(nearTransferSummary({ amount: "1250000", receiver_id: "bob.testnet" }, USDC, cardOwner("bob.testnet", agents))).toBe("Sent 1.25 USDC to bob.testnet");
  });
});

describe("NEAR rights in the roles view", () => {
  it("lists what the role may send on NEAR and its budget", async () => {
    const executed = compileRole(refill, BASE_SEPOLIA);
    const { roles } = await service({ executed }).roles("org-1");
    const [role] = roles;
    expect(role!.description!.details).toContain(`Send USDC on NEAR to ${CARD}, from 0.1 USDC to 5 USDC per transfer, within budget "card-refill NEAR transfers"`);
    expect(role!.budgets).toEqual([expect.objectContaining({ token: "USDC", available: "10", max: "10", periodDays: 1 })]);
  });

  it("forgets NEAR rights once the role was deleted, even if it is created again", async () => {
    const executed = [...compileRole(refill, BASE_SEPOLIA), { RemoveRole: { role: "card-refill" } }, ...compileRole(evmOnly, BASE_SEPOLIA)];
    const { roles } = await service({ executed }).roles("org-1");
    expect(roles[0]!.description!.details.some((detail) => detail.includes("on NEAR"))).toBe(false);
  });
});
