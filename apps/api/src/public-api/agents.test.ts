import type { PrismaClient } from "@euthyna/db";
import { proposedAgentAccountId } from "@euthyna/sdk";
import { describe, expect, it } from "vitest";

import { createAgentSchema, PublicAgents, type AgentMaker } from "./agents.js";
import type { VaultView } from "./roles.js";

const KEY = "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp";

function fixture(options: { provisionFails?: number } = {}) {
  const agents: { id: string; organizationId: string; name: string; nearAccountId: string; vaultAccountId: string; active: boolean; createdAt: Date }[] = [
    { id: "ag-1", organizationId: "acme", name: "payer", nearAccountId: "payer.acme.testnet", vaultAccountId: "v.testnet", active: true, createdAt: new Date("2026-11-01T00:00:00Z") },
    { id: "ag-2", organizationId: "acme", name: "old", nearAccountId: "old.acme.testnet", vaultAccountId: "v.testnet", active: false, createdAt: new Date("2026-11-02T00:00:00Z") },
    { id: "ag-3", organizationId: "other", name: "theirs", nearAccountId: "theirs.testnet", vaultAccountId: "w.testnet", active: true, createdAt: new Date() },
  ];
  const treasuries = [
    { id: "acc-1", organizationId: "acme", vaultAccountId: "v.testnet", status: "active" },
    { id: "acc-2", organizationId: "acme", vaultAccountId: "p.testnet", status: "creating" },
  ];
  const match = (row: Record<string, unknown>, where: Record<string, unknown>) => Object.entries(where).every(([key, value]) => row[key] === value);
  const db = {
    treasury: { findFirst: async ({ where }: { where: Record<string, unknown> }) => treasuries.find((row) => match(row, where)) ?? null },
    agent: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => agents.filter((row) => match(row, where)),
      findFirst: async ({ where }: { where: Record<string, unknown> }) => agents.find((row) => match(row, where)) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => agents.find((row) => row.id === where.id)!,
    },
  } as unknown as PrismaClient;
  const view: VaultView = async <T,>(_account: string, method: string, args: Record<string, unknown>): Promise<T> => {
    if (method === "rule_sequence") return 2 as T;
    if (method === "list_rule_changes") {
      return [
        { state: "Executed", change: { GrantMembership: { role: "treasury", member: "payer.acme.testnet" } } },
        { state: "Executed", change: { GrantMembership: { role: "payments", member: "payer.acme.testnet" } } },
      ] as T;
    }
    if (method === "get_membership") return ({ active: args.role === "payments" }) as T;
    throw new Error(method);
  };
  const made: string[] = [];
  const revoked: string[] = [];
  let failures = options.provisionFails ?? 0;
  const maker: AgentMaker = {
    async create(input) {
      const id = `ag-new-${made.length}`;
      agents.push({ id, organizationId: input.organizationId, name: input.name, nearAccountId: input.nearAccountId, vaultAccountId: input.vaultAccountId, active: true, createdAt: new Date("2026-11-30T00:00:00Z") });
      made.push(input.mpcPath);
      return { agentId: id, apiKey: "agent-secret" };
    },
    async provision() {
      if (failures-- > 0) throw Object.assign(new Error("no"), { status: 502 });
    },
    async revoke(_org, id) {
      revoked.push(id);
      agents.find((row) => row.id === id)!.active = false;
    },
  };
  return { service: new PublicAgents(db, view, maker, "agents.testnet", true), made, revoked, agents };
}

describe("an account's agents", () => {
  it("lists the account's agents, with the roles the vault shows active", async () => {
    const { service } = fixture();
    expect(await service.list("acme", "acc-1")).toEqual([
      { id: "ag-1", name: "payer", address: "payer.acme.testnet", status: "active", roles: ["payments"], created_at: "2026-11-01T00:00:00.000Z" },
      { id: "ag-2", name: "old", address: "old.acme.testnet", status: "revoked", roles: [], created_at: "2026-11-02T00:00:00.000Z" },
    ]);
    expect(await service.list("other", "acc-1")).toBeNull();
  });

  it("creates an agent with its account, and gives its key once", async () => {
    const { service, made } = fixture();
    const created = await service.create("acme", "acc-1", createAgentSchema.parse({ name: "Buyer", public_key: KEY, role: "payments" }));
    expect(created).toMatchObject({ name: "Buyer", address: proposedAgentAccountId("Buyer", "agents.testnet", "acme"), status: "active", roles: [], agent_key: "agent-secret" });
    expect(made).toEqual(["agents/payments/base"]);
    await expect(service.create("acme", "acc-1", { name: "Buyer", public_key: KEY, role: "payments" })).rejects.toMatchObject({ status: 409, code: "agent_name_taken" });
    await expect(service.create("acme", "acc-2", { name: "Other", public_key: KEY, role: "payments" })).rejects.toMatchObject({ code: "account_not_active" });
    expect(await service.create("other", "acc-1", { name: "X", public_key: KEY, role: "payments" })).toBeNull();
  });

  it("keeps nothing when the agent's account cannot be made: it is revoked", async () => {
    const { service, revoked } = fixture({ provisionFails: 1 });
    const created = await service.create("acme", "acc-1", { name: "Unlucky", public_key: KEY, role: "payments" });
    expect(created).toMatchObject({ status: "revoked" });
    expect(revoked).toEqual(["ag-new-0"]);
  });

  it("is creating while its account is being made", async () => {
    const { service, agents } = fixture();
    (agents[0] as { provisioning?: { status: string } }).provisioning = { status: "reserved" };
    expect((await service.list("acme", "acc-1"))![0]).toMatchObject({ id: "ag-1", status: "creating" });
  });

  it("takes only a public key, never a secret", () => {
    expect(createAgentSchema.safeParse({ name: "a", public_key: "ed25519:secretsecretsecretsecretsecretsecretsecretsecretsecretsecretsecretsecretsecretsecretsecret", role: "r" }).success).toBe(false);
    expect(createAgentSchema.safeParse({ name: "a", public_key: KEY, role: "r", private_key: "x" }).success).toBe(false);
  });
});
