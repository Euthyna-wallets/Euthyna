import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PrismaClient } from "@euthyna/db";

import { parseWallet, People, PeopleError } from "./people.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe("parseWallet", () => {
  it("reads a NEAR account, an EVM address and a Solana address", () => {
    expect(parseWallet("Ana.Testnet")).toEqual({ kind: "near", id: "ana.testnet" });
    expect(parseWallet("0x52908400098527886e0f7030069857d2e4169ee7")).toEqual({ kind: "evm", id: "0x52908400098527886E0F7030069857D2E4169EE7" });
    expect(parseWallet("7GxqzGQ8Nn3mDXQ8m3LkqWnU4tC5e9YwM1QyTq8Wk2p").kind).toBe("solana");
  });

  it("refuses anything else", () => {
    expect(() => parseWallet("not a wallet!")).toThrow(PeopleError);
  });
});

describe.skipIf(!databaseUrl)("People against PostgreSQL", () => {
  let prisma: PrismaClient;
  let people: People;
  const organizationId = randomUUID();
  const creator = randomUUID();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
    people = new People(prisma);
    await prisma.organization.create({ data: { id: organizationId, name: "Acme", slug: `acme-${organizationId}`, createdAt: new Date() } });
    await prisma.user.create({ data: { id: creator, name: "Ana", email: `${creator}@example.invalid` } });
    await prisma.member.create({ data: { id: randomUUID(), organizationId, userId: creator, role: "owner", createdAt: new Date() } });
  });

  afterAll(async () => {
    await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  it("seats people by wallet, each once, and finds them as their sign-in will", async () => {
    const evm = `0x${randomUUID().replace(/-/g, "").slice(0, 32)}12345678`;
    await people.add(organizationId, { wallet: evm, name: "Marc", role: "admin" });
    await people.add(organizationId, { wallet: `lina-${organizationId.slice(0, 8)}.testnet`, role: "member" });
    await expect(people.add(organizationId, { wallet: evm, role: "member" })).rejects.toMatchObject({ code: "already_a_member" });
    const list = await people.list(organizationId, creator);
    expect(list.map((person) => [person.name, person.role, person.you])).toEqual([
      ["Ana", "owner", true],
      ["Marc", "admin", false],
      [`lina-${organizationId.slice(0, 8)}.testnet`, "member", false],
    ]);
    expect(list[1]!.wallets).toEqual([{ kind: "evm", id: parseWallet(evm).id }]);
    // The siwe sign-in looks the wallet up by its checksummed address.
    expect(await prisma.walletAddress.findFirst({ where: { address: parseWallet(evm).id } })).not.toBeNull();
  });

  it("never changes or removes the creator or oneself", async () => {
    const list = await people.list(organizationId, creator);
    const owner = list.find((person) => person.role === "owner")!;
    await expect(people.remove(organizationId, owner.id, creator)).rejects.toMatchObject({ code: "not_yourself" });
    const marc = list.find((person) => person.name === "Marc")!;
    await expect(people.setRole(organizationId, owner.id, "member", randomUUID())).rejects.toMatchObject({ code: "organization_owner" });
    await people.setRole(organizationId, marc.id, "member", creator);
    await people.remove(organizationId, marc.id, creator);
    expect((await people.list(organizationId, creator)).map((person) => person.name)).not.toContain("Marc");
  });
});
