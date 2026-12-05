import { randomUUID } from "node:crypto";

import { PrismaClient } from "@euthyna/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { RegistryService } from "./registry-db.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("RegistryService against PostgreSQL", () => {
  let prisma: PrismaClient;
  let service: RegistryService;
  let organizationId: string;
  let otherOrganizationId: string;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("TEST_DATABASE_URL required");
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    service = new RegistryService(prisma);
    organizationId = randomUUID();
    otherOrganizationId = randomUUID();
    await prisma.organization.createMany({
      data: [
        { id: organizationId, name: "ACME", slug: `acme-${organizationId}`, createdAt: new Date() },
        { id: otherOrganizationId, name: "Other", slug: `other-${otherOrganizationId}`, createdAt: new Date() },
      ],
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("reads the active supplier wallets of one organization only", async () => {
    const supplier = await prisma.supplier.create({ data: { organizationId, name: "ACME Supplies" } });
    await prisma.supplierWallet.createMany({
      data: [
        { organizationId, supplierId: supplier.id, chainId: 84532, address: "0x1111111111111111111111111111111111111111" },
        { organizationId, supplierId: supplier.id, chainId: 84532, address: "0x2222222222222222222222222222222222222222", active: false },
      ],
    });
    expect(await service.activeSupplierWallets(organizationId, 84532)).toEqual([
      { id: supplier.id, name: "ACME Supplies", address: "0x1111111111111111111111111111111111111111" },
    ]);
    expect(await service.activeSupplierWallets(otherOrganizationId, 84532)).toEqual([]);
  });
});
