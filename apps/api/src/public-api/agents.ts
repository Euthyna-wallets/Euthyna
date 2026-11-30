import type { PrismaClient } from "@euthyna/db";
import { proposedAgentAccountId } from "@euthyna/sdk";
import { z } from "zod";

import { ApiError } from "./errors.js";
import { candidates, executedChanges, type VaultView } from "./roles.js";

/**
 * An account's agents (`Agent` in api/openapi.yaml). Each has its own NEAR
 * account, created by Euthyna with the public key the agent made where it
 * runs: a key that can only call the account's vault. Euthyna never sees its
 * private key. The roles an agent holds are read from the vault; giving one
 * is the owners' decision (a membership).
 */

export interface AgentView {
  id: string;
  name: string;
  /** The agent's own account, holding the key it made. */
  address: string;
  /** creating: its account is being made; revoked: its key no longer works (or its account could not be made). */
  status: "creating" | "active" | "revoked";
  /** The roles the vault shows it holding now (an active membership). */
  roles: string[];
  created_at: string;
}

export const createAgentSchema = z.strictObject({
  name: z.string().min(1).max(64),
  public_key: z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/),
  /** The role it will act in; the owners still grant it (a membership). */
  role: z.string().regex(/^[a-z0-9_-]{1,32}$/),
});

export interface AgentMaker {
  /** The agent's record and its API key (shown once). */
  create(input: {
    organizationId: string;
    name: string;
    role: string;
    nearAccountId: string;
    nearPublicKey: string;
    vaultAccountId: string;
    mpcPath: string;
  }): Promise<{ agentId: string; apiKey: string }>;
  /** Creates its NEAR account with its key, limited to the vault; throws when it cannot. */
  provision(organizationId: string, agentId: string): Promise<void>;
  revoke(organizationId: string, agentId: string): Promise<void>;
}

type Row = { id: string; name: string; nearAccountId: string; active: boolean; createdAt: Date; provisioning?: { status: string } | null };
const SELECT = { id: true, name: true, nearAccountId: true, active: true, createdAt: true, provisioning: { select: { status: true } } } as const;
/** Its account exists once provisioned; an agent without a provisioning record predates it. */
const statusOf = (row: Row): AgentView["status"] =>
  !row.active ? "revoked" : !row.provisioning || ["provisioned", "confirmed"].includes(row.provisioning.status) ? "active" : "creating";

export class PublicAgents {
  constructor(
    private readonly db: PrismaClient,
    private readonly view: VaultView,
    private readonly maker: AgentMaker,
    private readonly nearParent: string,
    /** Tests wait for the account; the server answers at once. */
    private readonly waitForProvisioning = false,
  ) {}

  private async treasury(organizationId: string, accountId: string) {
    return this.db.treasury.findFirst({ where: { id: accountId, organizationId }, select: { id: true, vaultAccountId: true, status: true } });
  }

  /** Each agent's active roles, read from the vault. */
  private async rolesOf(vault: string, members: string[]): Promise<Map<string, string[]>> {
    const held = new Map<string, string[]>(members.map((member) => [member, []]));
    if (members.length === 0) return held;
    try {
      const roles = candidates(await executedChanges(this.view, vault));
      const pairs = [...roles.entries()].flatMap(([role, granted]) => members.filter((member) => granted.has(member)).map((member) => ({ role, member })));
      const memberships = await Promise.all(pairs.map((pair) => this.view<{ active: boolean } | null>(vault, "get_membership", pair)));
      pairs.forEach((pair, index) => {
        if (memberships[index]?.active) held.get(pair.member)!.push(pair.role);
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, "unavailable", "The account's vault could not be read on chain; retry");
    }
    for (const list of held.values()) list.sort();
    return held;
  }

  private viewOf(row: Row, roles: string[]): AgentView {
    return { id: row.id, name: row.name, address: row.nearAccountId, status: statusOf(row), roles, created_at: row.createdAt.toISOString() };
  }

  async list(organizationId: string, accountId: string): Promise<AgentView[] | null> {
    const treasury = await this.treasury(organizationId, accountId);
    if (!treasury) return null;
    const rows = await this.db.agent.findMany({
      where: { organizationId, vaultAccountId: treasury.vaultAccountId },
      select: SELECT,
      orderBy: { createdAt: "asc" },
      take: 200,
    });
    const roles = await this.rolesOf(treasury.vaultAccountId, rows.filter((row) => row.active).map((row) => row.nearAccountId));
    return rows.map((row) => this.viewOf(row, roles.get(row.nearAccountId) ?? []));
  }

  async create(organizationId: string, accountId: string, input: z.infer<typeof createAgentSchema>): Promise<(AgentView & { agent_key: string }) | null> {
    const treasury = await this.treasury(organizationId, accountId);
    if (!treasury) return null;
    if (treasury.status !== "active") throw new ApiError(409, "account_not_active", "The account is not active yet");
    let nearAccountId: string;
    try {
      nearAccountId = proposedAgentAccountId(input.name, this.nearParent, organizationId);
    } catch (error) {
      throw new ApiError(400, "invalid_request", `name: ${error instanceof Error ? error.message : "not usable"}`);
    }
    // Its NEAR account comes from its name: a second agent of the same name would be the first one.
    if (await this.db.agent.findFirst({ where: { organizationId, nearAccountId }, select: { id: true } })) {
      throw new ApiError(409, "agent_name_taken", `An agent already uses ${nearAccountId}: pick another name`);
    }
    const { agentId, apiKey } = await this.maker.create({
      organizationId,
      name: input.name,
      role: input.role,
      nearAccountId,
      nearPublicKey: input.public_key,
      vaultAccountId: treasury.vaultAccountId,
      mpcPath: `agents/${input.role}/base`,
    });
    // Its account is made in the background: the chain may take longer than a request may wait.
    // No agent without its account: if it cannot be made, the agent is revoked and its key stops.
    const provisioning = this.maker.provision(organizationId, agentId).catch(async (error: unknown) => {
      console.error(`agent ${nearAccountId} not provisioned:`, error instanceof Error ? error.message : error);
      await this.maker.revoke(organizationId, agentId);
    });
    if (this.waitForProvisioning) await provisioning;
    const row = await this.db.agent.findUniqueOrThrow({ where: { id: agentId }, select: SELECT });
    return { ...this.viewOf(row, []), agent_key: apiKey };
  }
}
