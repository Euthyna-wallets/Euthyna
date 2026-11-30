import { randomUUID } from "node:crypto";

import { PrismaClient } from "@euthyna/db";
import { AGENT_FUNCTION_CALL_METHODS, proposedAgentAccountId } from "@euthyna/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AgentProvisioningService } from "./agent-provisioning.js";
import { KeyPair } from "near-api-js";
import type { NearClient } from "./near.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("AgentProvisioningService against PostgreSQL", () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required");
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("waits for a new account to be visible at a final block, as for its key", async () => {
    const organizationId = randomUUID();
    const authUserId = randomUUID();
    const agentId = randomUUID();
    const agentName = `Late ${agentId.slice(0, 8)}`;
    const publicKey = KeyPair.fromRandom("ed25519").getPublicKey().toString();
    let reads = 0;
    const near = {
      provisionFunctionCallAccount: async () => "near-provision-hash",
      // As NEAR answers for an account created a block ago, read at a final block: not there yet.
      getAccessKeys: async () => {
        reads += 1;
        if (reads <= 2) throw new Error(`NEAR RPC Server error: "account ${agentName} does not exist while viewing"`);
        return { keys: [{ public_key: publicKey, access_key: { permission: { FunctionCall: { allowance: null, receiver_id: "vault.testnet", method_names: [...AGENT_FUNCTION_CALL_METHODS] } } } }] };
      },
    } as unknown as NearClient;
    await prisma.organization.create({ data: { id: organizationId, name: "Late Org", slug: `late-${organizationId}`, createdAt: new Date() } });
    await prisma.user.create({ data: { id: authUserId, name: "Agent", email: `${authUserId}@agents.mandateos.invalid`, emailVerified: true } });
    await prisma.agent.create({
      data: { id: agentId, organizationId, authUserId, name: agentName, role: "payments", nearAccountId: proposedAgentAccountId(agentName, "mandateos.testnet"), nearPublicKey: publicKey, vaultAccountId: "vault.testnet", mpcPath: "agents/payments/base" },
    });
    const service = new AgentProvisioningService(prisma, near, "mandateos.testnet", 100, "300000000000000000000000", 1);
    await expect(service.provision(organizationId, agentId)).resolves.toMatchObject({ status: "provisioned", attestation: { valid: true } });
    expect(reads).toBe(3);
  });

  it("creates one restricted-key account transaction and persists confirmation", async () => {
    const organizationId = randomUUID();
    const authUserId = randomUUID();
    const agentId = randomUUID();
    const agentName = `Compta ${agentId.slice(0, 8)}`;
    const accountId = proposedAgentAccountId(agentName, "mandateos.testnet");
    const publicKey = KeyPair.fromRandom("ed25519").getPublicKey().toString();
    const calls: unknown[] = [];
    const accessKey = {
      public_key: publicKey,
      access_key: { permission: { FunctionCall: {
        allowance: null,
        receiver_id: "vault.testnet",
        method_names: [...AGENT_FUNCTION_CALL_METHODS],
      } } },
    };
    const near = {
      provisionFunctionCallAccount: async (input: unknown) => {
        calls.push(input);
        return "near-provision-hash";
      },
      getAccessKeys: async () => ({ keys: [accessKey] }),
    } as unknown as NearClient;

    await prisma.organization.create({
      data: { id: organizationId, name: "Provision Org", slug: `provision-${organizationId}`, createdAt: new Date() },
    });
    await prisma.user.create({
      data: { id: authUserId, name: "Agent", email: `${authUserId}@agents.mandateos.invalid`, emailVerified: true },
    });
    await prisma.agent.create({
      data: {
        id: agentId,
        organizationId,
        authUserId,
        name: agentName,
        role: "researcher",
        nearAccountId: accountId,
        nearPublicKey: publicKey,
        vaultAccountId: "vault.testnet",
        mpcPath: "agents/researcher/base",
      },
    });
    const service = new AgentProvisioningService(
      prisma,
      near,
      "mandateos.testnet",
      100,
      "300000000000000000000000",
    );
    await expect(service.provision(organizationId, agentId)).resolves.toMatchObject({
      status: "provisioned",
      transactionHash: "near-provision-hash",
      attestation: { valid: true },
    });
    expect(calls).toEqual([{
      accountId,
      publicKey,
      receiverId: "vault.testnet",
      methodNames: [...AGENT_FUNCTION_CALL_METHODS],
      reserveYocto: "300000000000000000000000",
      allowanceYocto: null,
    }]);
    await expect(service.confirm(organizationId, agentId)).resolves.toMatchObject({
      status: "confirmed",
      attestation: { valid: true },
    });
    await expect(prisma.agentProvisioning.findUnique({ where: { agentId } })).resolves.toMatchObject({
      status: "confirmed",
      transactionHash: "near-provision-hash",
      confirmedAt: expect.any(Date),
    });

    const secondUserId = randomUUID();
    const secondAgentId = randomUUID();
    const secondAgentName = `Second ${secondAgentId.slice(0, 8)}`;
    await prisma.user.create({
      data: { id: secondUserId, name: "Second Agent", email: `${secondUserId}@agents.mandateos.invalid`, emailVerified: true },
    });
    await prisma.agent.create({
      data: {
        id: secondAgentId,
        organizationId,
        authUserId: secondUserId,
        name: secondAgentName,
        role: "researcher",
        nearAccountId: proposedAgentAccountId(secondAgentName, "mandateos.testnet"),
        nearPublicKey: KeyPair.fromRandom("ed25519").getPublicKey().toString(),
        vaultAccountId: "vault.testnet",
        mpcPath: "agents/researcher/base",
      },
    });
    const capped = new AgentProvisioningService(
      prisma,
      near,
      "mandateos.testnet",
      1,
      "300000000000000000000000",
    );
    await expect(capped.provision(organizationId, secondAgentId))
      .rejects.toMatchObject({ code: "daily_sponsorship_limit" });
    expect(calls).toHaveLength(1);

    await prisma.organization.delete({ where: { id: organizationId } });
    await prisma.user.delete({ where: { id: authUserId } });
    await prisma.user.delete({ where: { id: secondUserId } });
  });
});
