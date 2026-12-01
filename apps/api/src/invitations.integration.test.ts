import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PrismaClient } from "@euthyna/db";

import type { Mail } from "./email.js";
import { hashInvitationToken, Invitations, placeholderName } from "./invitations.js";
import { MemoryQuota } from "./quota.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe("placeholderName", () => {
  it("recognises names a sign-in made up, and keeps a person's own", () => {
    expect(placeholderName("ana@example.com")).toBe(true);
    expect(placeholderName("ana.testnet")).toBe(true);
    expect(placeholderName("0x52908400098527886E0F7030069857D2E4169EE7")).toBe(true);
    expect(placeholderName("")).toBe(true);
    expect(placeholderName("Ana Ruiz")).toBe(false);
    expect(placeholderName("Marc")).toBe(false);
  });
});

describe.skipIf(!databaseUrl)("Invitations against PostgreSQL", () => {
  let prisma: PrismaClient;
  const organizationId = randomUUID();
  const admin = randomUUID();
  const sent: Mail[] = [];
  let clock = new Date("2026-12-01T10:00:00Z");
  let invitations: Invitations;
  const linkOf = (mail: Mail) => mail.text.match(/\/invite\/([A-Za-z0-9_-]{43})/)![1]!;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
    invitations = new Invitations(prisma, { send: async (mail) => void sent.push(mail), consoleUrl: "https://console.example", quota: new MemoryQuota(() => clock), now: () => clock });
    await prisma.organization.create({ data: { id: organizationId, name: "Acme", slug: `acme-${organizationId}`, createdAt: new Date() } });
    await prisma.user.create({ data: { id: admin, name: "Ana", email: `${admin}@example.invalid` } });
    await prisma.member.create({ data: { id: randomUUID(), organizationId, userId: admin, role: "owner", createdAt: new Date() } });
  });

  afterAll(async () => {
    await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  it("sends a link that works once, keeps only its hash, and seats the person who opens it", async () => {
    const email = `marc-${organizationId}@example.com`;
    await invitations.invite(organizationId, admin, { email: email.toUpperCase(), name: "Marc", role: "admin" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    expect(sent[0]!.text).toContain("Ana invites you to join Acme");
    expect(sent[0]!.text).toContain("no right over the organization's accounts");
    const token = linkOf(sent[0]!);
    const row = await prisma.invitation.findFirstOrThrow({ where: { organizationId, email } });
    expect(row.tokenHash).toBe(hashInvitationToken(token));
    expect(JSON.stringify(row)).not.toContain(token);
    expect(row.expiresAt.getTime() - clock.getTime()).toBe(7 * 24 * 60 * 60_000);

    expect(await invitations.preview(token)).toEqual({ organization: "Acme", role: "admin", name: "Marc" });
    const marc = randomUUID();
    await prisma.user.create({ data: { id: marc, name: "marc.testnet", email: `${marc}@example.invalid` } });
    expect(await invitations.accept(token, marc)).toBe(organizationId);
    expect(await invitations.accept(token, marc)).toBeNull();
    expect(await invitations.preview(token)).toBeNull();
    expect((await prisma.member.findFirstOrThrow({ where: { organizationId, userId: marc } })).role).toBe("admin");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: marc } })).name).toBe("Marc");
    expect(await invitations.list(organizationId)).toEqual([]);
  });

  it("renews, resends and cancels a pending invitation; an old or expired link opens nothing", async () => {
    const email = `lina-${organizationId}@example.com`;
    sent.length = 0;
    await invitations.invite(organizationId, admin, { email, role: "member" });
    const first = linkOf(sent[0]!);
    await invitations.invite(organizationId, admin, { email, role: "member" });
    const second = linkOf(sent[1]!);
    expect(await invitations.preview(first)).toBeNull();
    const [pending] = await invitations.list(organizationId);
    expect(pending).toMatchObject({ email, role: "member", status: "pending" });
    await invitations.resend(organizationId, pending!.id, admin);
    const third = linkOf(sent[2]!);
    expect(await invitations.preview(second)).toBeNull();
    // A fourth email to one address the same day is refused.
    await expect(invitations.resend(organizationId, pending!.id, admin)).rejects.toMatchObject({ code: "rate_limited" });

    clock = new Date(clock.getTime() + 8 * 24 * 60 * 60_000);
    expect(await invitations.preview(third)).toBeNull();
    expect((await invitations.list(organizationId))[0]!.status).toBe("expired");
    expect(await invitations.accept(third, admin)).toBeNull();

    await invitations.cancel(organizationId, pending!.id);
    await expect(invitations.cancel(organizationId, pending!.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await invitations.list(organizationId)).toEqual([]);
    expect(await invitations.preview("not-a-token")).toBeNull();
  });

  it("refuses to invite a verified address already in the organization, and undoes an invitation whose email failed", async () => {
    const seated = randomUUID();
    const email = `zoe-${organizationId}@example.com`;
    await prisma.user.create({ data: { id: seated, name: "Zoe", email, emailVerified: true } });
    await prisma.member.create({ data: { id: randomUUID(), organizationId, userId: seated, role: "member", createdAt: new Date() } });
    await expect(invitations.invite(organizationId, admin, { email, role: "member" })).rejects.toMatchObject({ code: "already_a_member" });

    const failing = new Invitations(prisma, { send: async () => { throw new Error("down"); }, consoleUrl: "https://console.example", quota: new MemoryQuota(() => clock), now: () => clock });
    await expect(failing.invite(organizationId, admin, { email: `ivo-${organizationId}@example.com`, role: "member" })).rejects.toMatchObject({ status: 503 });
    expect(await prisma.invitation.count({ where: { organizationId, email: `ivo-${organizationId}@example.com` } })).toBe(0);
  });
});
