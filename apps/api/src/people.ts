import { randomUUID } from "node:crypto";

import type { PrismaClient } from "@euthyna/db";
import { getAddress } from "viem";

import { NEAR_ACCOUNT_ID, NEAR_PROVIDER_ID, nearUserEmail } from "./near-auth.js";
import { decodeBase58, SOLANA_PROVIDER_ID, solanaUserEmail } from "./solana-auth.js";

/**
 * The people of an organization: who may sign in to its console, and as what (admin or member).
 * A person is added by the wallet they sign in with; their seat waits for their first sign-in.
 * Owners of accounts are not chosen here: that is each account's own multisig.
 */
export type Wallet = { kind: "near" | "evm" | "solana"; id: string };
export type Person = { id: string; name: string; role: string; wallets: Wallet[]; device_keys: number; signed_in: boolean; you: boolean; email: string | null };

/** An email a person proved (a code they received), never a wallet's placeholder address. */
export function provedEmail(user: { email: string; emailVerified: boolean }): string | null {
  return user.emailVerified && !user.email.endsWith(".invalid") ? user.email : null;
}

export class PeopleError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 422 | 429 | 503, readonly code: string, message: string) {
    super(message);
  }
}

/** A wallet as typed: a NEAR account, an EVM address or a Solana address. */
export function parseWallet(text: string): Wallet {
  const value = text.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(value)) return { kind: "evm", id: getAddress(value) };
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) {
    try {
      if (decodeBase58(value).length === 32) return { kind: "solana", id: value };
    } catch {
      // Not base58: tried as a NEAR account below.
    }
  }
  const near = value.toLowerCase();
  if (NEAR_ACCOUNT_ID.test(near)) return { kind: "near", id: near };
  throw new PeopleError(400, "invalid_wallet", "A NEAR account, an EVM address (0x…) or a Solana address");
}

export class People {
  constructor(private readonly prisma: PrismaClient) {}

  async list(organizationId: string, userId: string): Promise<Person[]> {
    const members = await this.prisma.member.findMany({
      where: { organizationId },
      include: {
        user: {
          include: {
            accounts: { select: { providerId: true, accountId: true } },
            walletAddresses: { select: { address: true } },
            passkeys: { select: { id: true } },
            sessions: { select: { id: true }, take: 1 },
            agent: { select: { id: true } },
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });
    return members
      .filter((member) => !member.user.agent)
      .map((member) => {
        const wallets: Wallet[] = [
          ...member.user.accounts.filter((account) => account.providerId === NEAR_PROVIDER_ID).map((account) => ({ kind: "near" as const, id: account.accountId })),
          ...member.user.walletAddresses.map((wallet) => ({ kind: "evm" as const, id: wallet.address })),
          ...member.user.accounts.filter((account) => account.providerId === SOLANA_PROVIDER_ID).map((account) => ({ kind: "solana" as const, id: account.accountId })),
        ];
        const unique = wallets.filter((wallet, index) => wallets.findIndex((other) => other.kind === wallet.kind && other.id === wallet.id) === index);
        return {
          id: member.id,
          name: member.user.name,
          role: member.role,
          wallets: unique,
          device_keys: member.user.passkeys.length,
          signed_in: member.user.sessions.length > 0,
          you: member.userId === userId,
          email: provedEmail(member.user),
        };
      });
  }

  /** Seats a person by their wallet: signing in with it later lands on this organization. */
  async add(organizationId: string, input: { wallet: string; name?: string | undefined; role: "admin" | "member" }): Promise<void> {
    const wallet = parseWallet(input.wallet);
    const user = await this.userOf(wallet, input.name);
    const seat = await this.prisma.member.findFirst({ where: { organizationId, userId: user.id } });
    if (seat) throw new PeopleError(409, "already_a_member", `${wallet.id} is already in this organization`);
    await this.prisma.member.create({
      data: { id: randomUUID(), organizationId, userId: user.id, role: input.role, nearAccountId: wallet.kind === "near" ? wallet.id : null, createdAt: new Date() },
    });
  }

  async setRole(organizationId: string, memberId: string, role: "admin" | "member", actorUserId: string): Promise<void> {
    const member = await this.member(organizationId, memberId);
    if (member.userId === actorUserId) throw new PeopleError(400, "not_yourself", "You cannot change your own role");
    if (member.role === "owner") throw new PeopleError(403, "organization_owner", "The organization's creator keeps their role");
    await this.prisma.member.update({ where: { id: member.id }, data: { role } });
  }

  async remove(organizationId: string, memberId: string, actorUserId: string): Promise<void> {
    const member = await this.member(organizationId, memberId);
    if (member.userId === actorUserId) throw new PeopleError(400, "not_yourself", "You cannot remove yourself");
    if (member.role === "owner") throw new PeopleError(403, "organization_owner", "The organization's creator cannot be removed");
    await this.prisma.member.delete({ where: { id: member.id } });
  }

  private async member(organizationId: string, memberId: string) {
    const member = await this.prisma.member.findFirst({ where: { id: memberId, organizationId } });
    if (!member) throw new PeopleError(404, "not_found", "No such person in this organization");
    return member;
  }

  /** The user a wallet signs in as, made now if it never signed in, as each sign-in would make it. */
  private async userOf(wallet: Wallet, name?: string) {
    const now = new Date();
    if (wallet.kind === "evm") {
      const known = await this.prisma.walletAddress.findFirst({ where: { address: wallet.id } });
      if (known) return this.prisma.user.findUniqueOrThrow({ where: { id: known.userId } });
      const user = await this.prisma.user.create({ data: { id: randomUUID(), name: name?.trim() || wallet.id, email: `${wallet.id.toLowerCase()}@siwe.placeholder.invalid`, emailVerified: false } });
      // Any chain: the sign-in finds a wallet by its address first on the chain signed for, then on any.
      await this.prisma.walletAddress.create({ data: { id: randomUUID(), userId: user.id, address: wallet.id, chainId: 1, isPrimary: true, createdAt: now } });
      return user;
    }
    const providerId = wallet.kind === "near" ? NEAR_PROVIDER_ID : SOLANA_PROVIDER_ID;
    const linked = await this.prisma.account.findFirst({ where: { providerId, accountId: wallet.id } });
    if (linked) return this.prisma.user.findUniqueOrThrow({ where: { id: linked.userId } });
    const email = wallet.kind === "near" ? nearUserEmail(wallet.id) : solanaUserEmail(wallet.id);
    const user = (await this.prisma.user.findUnique({ where: { email } })) ?? (await this.prisma.user.create({ data: { id: randomUUID(), name: name?.trim() || wallet.id, email, emailVerified: true } }));
    await this.prisma.account.create({ data: { id: randomUUID(), userId: user.id, providerId, accountId: wallet.id, createdAt: now, updatedAt: now } });
    return user;
  }
}
