import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { PrismaClient } from "@euthyna/db";

import { invitationMail, MailNotConfiguredError, MailRecipientRefusedError, type SendMail } from "./email.js";
import { parseWallet, PeopleError, provedEmail } from "./people.js";
import type { Quota } from "./quota.js";

/**
 * Invitations by email: an admin names a person, an address and a console role; the address
 * receives a link that works once and expires in seven days. Whoever opens it signed in (with an
 * email and a passkey, or a wallet) joins the organization in that role. Only the link's SHA-256
 * is kept: the link itself is in the email alone. A console role gives no right on any account.
 */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60_000;
export const INVITATIONS_PER_ORGANIZATION_PER_DAY = 50;
export const INVITATIONS_PER_ADDRESS_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60_000;

export type ConsoleRole = "admin" | "member";
export type InvitationView = { id: string; email: string; name: string | null; role: ConsoleRole; status: "pending" | "expired"; expires_at: string; created_at: string };

/** One answer for every link that does not work: unknown, used, cancelled or expired. */
export const INVALID_INVITATION = "This invitation is invalid or has expired. Ask for a new one.";

export const hashInvitationToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** A name a sign-in made up (an address or a wallet), which the inviter's name may replace. */
export function placeholderName(name: string | null | undefined): boolean {
  const value = (name ?? "").trim();
  if (!value || value.includes("@")) return true;
  try {
    parseWallet(value);
    return value.length >= 32 || value.includes(".") || value.startsWith("0x");
  } catch {
    return false;
  }
}

export class Invitations {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly options: { send: SendMail; consoleUrl: string; quota: Quota; now?: () => Date },
  ) {}

  private now() {
    return this.options.now?.() ?? new Date();
  }

  async list(organizationId: string): Promise<InvitationView[]> {
    const rows = await this.prisma.invitation.findMany({ where: { organizationId, status: "pending", tokenHash: { not: null } }, orderBy: { createdAt: "desc" } });
    const now = this.now().getTime();
    return rows.map((row) => ({
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role === "admin" ? "admin" : "member",
      status: row.expiresAt.getTime() > now ? "pending" : "expired",
      expires_at: row.expiresAt.toISOString(),
      created_at: row.createdAt.toISOString(),
    }));
  }

  /** Invites an address, or renews its pending invitation with a new link. */
  async invite(organizationId: string, inviterId: string, input: { email: string; name?: string | undefined; role: ConsoleRole }): Promise<void> {
    const email = normalizeEmail(input.email);
    const members = await this.prisma.member.findMany({ where: { organizationId, user: { email } }, include: { user: { select: { email: true, emailVerified: true } } } });
    if (members.some((member) => provedEmail(member.user) === email)) throw new PeopleError(409, "already_a_member", `${email} is already in this organization`);
    const pending = await this.prisma.invitation.findFirst({ where: { organizationId, email, status: "pending" }, orderBy: { createdAt: "desc" } });
    const name = input.name?.trim() || null;
    await this.limit(organizationId, email);
    const { token, tokenHash, expiresAt } = this.newLink();
    const organization = await this.prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true } });
    const inviter = await this.prisma.user.findUnique({ where: { id: inviterId }, select: { name: true } });
    const id = pending?.id ?? randomUUID();
    if (pending) {
      await this.prisma.invitation.update({ where: { id }, data: { tokenHash, expiresAt, role: input.role, name, inviterId } });
    } else {
      await this.prisma.invitation.create({ data: { id, organizationId, email, role: input.role, name, tokenHash, status: "pending", expiresAt, inviterId, createdAt: this.now() } });
    }
    await this.mail({ to: email, token, organization: organization.name, inviter: placeholderName(inviter?.name) ? null : inviter?.name ?? null, role: input.role }, async () => {
      if (!pending) await this.prisma.invitation.delete({ where: { id } }).catch(() => undefined);
    });
  }

  /** A new link for a pending invitation: the old one stops working. */
  async resend(organizationId: string, invitationId: string, inviterId: string): Promise<void> {
    const row = await this.prisma.invitation.findFirst({ where: { id: invitationId, organizationId, status: "pending", tokenHash: { not: null } } });
    if (!row) throw new PeopleError(404, "not_found", "No such invitation");
    await this.limit(organizationId, row.email);
    const { token, tokenHash, expiresAt } = this.newLink();
    await this.prisma.invitation.update({ where: { id: row.id }, data: { tokenHash, expiresAt, inviterId } });
    const organization = await this.prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true } });
    const inviter = await this.prisma.user.findUnique({ where: { id: inviterId }, select: { name: true } });
    await this.mail({ to: row.email, token, organization: organization.name, inviter: placeholderName(inviter?.name) ? null : inviter?.name ?? null, role: row.role === "admin" ? "admin" : "member" }, async () => undefined);
  }

  async cancel(organizationId: string, invitationId: string): Promise<void> {
    const { count } = await this.prisma.invitation.updateMany({ where: { id: invitationId, organizationId, status: "pending" }, data: { status: "canceled", tokenHash: null } });
    if (count === 0) throw new PeopleError(404, "not_found", "No such invitation");
  }

  /** What a link invites to, or null: the same null for every link that does not work. */
  async preview(token: string): Promise<{ organization: string; role: ConsoleRole; name: string | null } | null> {
    const row = await this.usable(token);
    if (!row) return null;
    const organization = await this.prisma.organization.findUnique({ where: { id: row.organizationId }, select: { name: true } });
    return organization ? { organization: organization.name, role: row.role === "admin" ? "admin" : "member", name: row.name } : null;
  }

  /** Spends a link for a signed-in user: they join its organization (once), and its id is returned. */
  async accept(token: string, userId: string): Promise<string | null> {
    const row = await this.usable(token);
    if (!row) return null;
    return this.prisma.$transaction(async (tx) => {
      // Spent first: two tabs opening one link never both join.
      const { count } = await tx.invitation.updateMany({
        where: { id: row.id, status: "pending", tokenHash: row.tokenHash, expiresAt: { gt: this.now() } },
        data: { status: "accepted", tokenHash: null },
      });
      if (count !== 1) return null;
      const seat = await tx.member.findFirst({ where: { organizationId: row.organizationId, userId } });
      if (!seat) {
        await tx.member.create({ data: { id: randomUUID(), organizationId: row.organizationId, userId, role: row.role === "admin" ? "admin" : "member", createdAt: this.now() } });
      }
      const user = await tx.user.findUnique({ where: { id: userId }, select: { name: true } });
      if (row.name && placeholderName(user?.name)) await tx.user.update({ where: { id: userId }, data: { name: row.name } });
      return row.organizationId;
    });
  }

  private async usable(token: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = await this.prisma.invitation.findUnique({ where: { tokenHash: hashInvitationToken(token) } });
    if (!row || row.status !== "pending" || row.expiresAt.getTime() <= this.now().getTime()) return null;
    return row;
  }

  private newLink() {
    const token = randomBytes(32).toString("base64url");
    return { token, tokenHash: hashInvitationToken(token), expiresAt: new Date(this.now().getTime() + INVITATION_TTL_MS) };
  }

  /** Counted in PostgreSQL: per organization, and per address whoever invites it. */
  private async limit(organizationId: string, email: string) {
    const address = `invite:to:${createHash("sha256").update(email).digest("hex")}`;
    if (!(await this.options.quota.take(`invite:org:${organizationId}`, 1n, BigInt(INVITATIONS_PER_ORGANIZATION_PER_DAY), DAY_MS))) {
      throw new PeopleError(429, "rate_limited", "Too many invitations today. Try again tomorrow.");
    }
    if (!(await this.options.quota.take(address, 1n, BigInt(INVITATIONS_PER_ADDRESS_PER_DAY), DAY_MS))) {
      await this.options.quota.release(`invite:org:${organizationId}`, 1n);
      throw new PeopleError(429, "rate_limited", "Too many invitations to this address today. Try again tomorrow.");
    }
  }

  private async mail(input: { to: string; token: string; organization: string; inviter: string | null; role: ConsoleRole }, undo: () => Promise<void>) {
    try {
      await this.options.send(invitationMail({ ...input, link: `${this.options.consoleUrl.replace(/\/$/, "")}/invite/${input.token}`, days: INVITATION_TTL_MS / DAY_MS }));
    } catch (cause) {
      await undo();
      if (cause instanceof MailNotConfiguredError) throw new PeopleError(503, "email_unavailable", "Email is not available on this server.");
      if (cause instanceof MailRecipientRefusedError) throw new PeopleError(422, "address_refused", "This address does not receive our email: check it, or use another one.");
      throw new PeopleError(503, "email_not_sent", "The email could not be sent. Try again.");
    }
  }
}
