import { createHash, randomBytes } from "node:crypto";

import type { PrismaClient } from "@euthyna/db";

export const RIGHTS = ["read", "operations", "admin"] as const;
export type Right = (typeof RIGHTS)[number];

export interface IntegratorKeyView {
  id: string;
  organizationId: string;
  name: string;
  prefix: string;
  rights: Right[];
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
}

export interface NewKey {
  organizationId: string;
  name: string;
  rights: Right[];
  expiresInDays: number;
  createdByUserId?: string;
  createdByKeyId?: string;
}

/** Integrator keys: their secrets are 32 random bytes, kept only as a SHA-256. */
export interface IntegratorKeyStore {
  create(input: NewKey): Promise<{ key: IntegratorKeyView; secret: string }>;
  /** The key a secret is, while it is neither revoked nor expired. */
  verify(secret: string, now: Date): Promise<IntegratorKeyView | null>;
  list(organizationId: string): Promise<IntegratorKeyView[]>;
  /** True when a key of this organization was revoked by this call. */
  revoke(organizationId: string, id: string, now: Date): Promise<boolean>;
}

export const KEY_PREFIX = "eut_";

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function newSecret(): string {
  return KEY_PREFIX + randomBytes(32).toString("base64url");
}

const isRight = (value: string): value is Right => (RIGHTS as readonly string[]).includes(value);

function view(row: {
  id: string;
  organizationId: string;
  name: string;
  prefix: string;
  rights: string[];
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
}): IntegratorKeyView {
  return { ...row, rights: row.rights.filter(isRight) };
}

export class PrismaIntegratorKeys implements IntegratorKeyStore {
  constructor(private readonly db: PrismaClient) {}

  async create(input: NewKey) {
    const secret = newSecret();
    const row = await this.db.integratorKey.create({
      data: {
        organizationId: input.organizationId,
        name: input.name,
        prefix: secret.slice(0, 12),
        secretHash: hashSecret(secret),
        rights: [...new Set(input.rights)],
        createdByUserId: input.createdByUserId ?? null,
        createdByKeyId: input.createdByKeyId ?? null,
        expiresAt: new Date(Date.now() + input.expiresInDays * 86_400_000),
      },
    });
    return { key: view(row), secret };
  }

  async verify(secret: string, now: Date) {
    if (!secret.startsWith(KEY_PREFIX) || secret.length > 128) return null;
    const row = await this.db.integratorKey.findUnique({ where: { secretHash: hashSecret(secret) } });
    if (!row || row.revokedAt || row.expiresAt <= now) return null;
    // Last use is shown to the admin; failing to write it refuses nothing.
    await this.db.integratorKey.update({ where: { id: row.id }, data: { lastUsedAt: now } }).catch(() => undefined);
    return view(row);
  }

  async list(organizationId: string) {
    const rows = await this.db.integratorKey.findMany({
      where: { organizationId, revokedAt: null },
      orderBy: { createdAt: "desc" },
    });
    return rows.map(view);
  }

  async revoke(organizationId: string, id: string, now: Date) {
    const { count } = await this.db.integratorKey.updateMany({
      where: { id, organizationId, revokedAt: null },
      data: { revokedAt: now },
    });
    return count === 1;
  }
}
