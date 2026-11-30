import { createHash } from "node:crypto";

import type { PrismaClient } from "@euthyna/db";

import { ApiError } from "./errors.js";

export const IDEMPOTENCY_HOURS = 24;

export interface StoredAnswer {
  requestHash: string;
  status: number;
  body: string;
}

export interface IdempotencyStore {
  /** The answer kept for this key, if it is younger than IDEMPOTENCY_HOURS. */
  find(organizationId: string, key: string, now: Date): Promise<StoredAnswer | null>;
  /** Keeps an answer; false when another request kept one for this key first. */
  keep(organizationId: string, key: string, answer: StoredAnswer): Promise<boolean>;
}

export function requestHash(method: string, path: string, body: string): string {
  return createHash("sha256").update(`${method}\n${path}\n${body}`, "utf8").digest("hex");
}

/** Reads the Idempotency-Key header as the contract bounds it. */
export function idempotencyKey(header: string | undefined): string {
  if (!header) throw new ApiError(400, "idempotency_key_required", "This request needs an Idempotency-Key header");
  if (header.length < 8 || header.length > 128 || !/^[\x21-\x7e]+$/.test(header)) {
    throw new ApiError(400, "invalid_request", "Idempotency-Key: 8 to 128 printable characters");
  }
  return header;
}

/**
 * Runs `work` once per key: the same key and request get the first answer
 * again, another request with the same key is refused. An answer that is an
 * error (5xx) is not kept, so the caller may try again.
 */
export async function once(
  store: IdempotencyStore,
  organizationId: string,
  key: string,
  hash: string,
  now: Date,
  work: () => Promise<{ status: number; body: unknown }>,
  /** What is kept for a replay: a secret shown once (a new key) is left out of it. */
  keep: (body: unknown) => unknown = (body) => body,
): Promise<{ status: number; body: unknown; replayed: boolean }> {
  const kept = await store.find(organizationId, key, now);
  if (kept) {
    if (kept.requestHash !== hash) {
      throw new ApiError(409, "idempotency_conflict", "This Idempotency-Key was used for another request");
    }
    return { status: kept.status, body: JSON.parse(kept.body), replayed: true };
  }
  const answer = await work();
  if (answer.status < 500) {
    const stored = await store.keep(organizationId, key, { requestHash: hash, status: answer.status, body: JSON.stringify(keep(answer.body)) });
    if (!stored) {
      // Two requests raced on one key: the first one kept stands.
      const first = await store.find(organizationId, key, now);
      if (first && first.requestHash !== hash) {
        throw new ApiError(409, "idempotency_conflict", "This Idempotency-Key was used for another request");
      }
    }
  }
  return { ...answer, replayed: false };
}

export class PrismaIdempotency implements IdempotencyStore {
  constructor(private readonly db: PrismaClient) {}

  async find(organizationId: string, key: string, now: Date) {
    const row = await this.db.idempotencyRecord.findUnique({ where: { organizationId_key: { organizationId, key } } });
    if (!row) return null;
    if (now.getTime() - row.createdAt.getTime() > IDEMPOTENCY_HOURS * 3_600_000) {
      await this.db.idempotencyRecord.deleteMany({ where: { id: row.id } });
      return null;
    }
    return { requestHash: row.requestHash, status: row.status, body: row.body };
  }

  async keep(organizationId: string, key: string, answer: StoredAnswer) {
    try {
      await this.db.idempotencyRecord.create({ data: { organizationId, key, ...answer } });
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") return false;
      throw error;
    }
  }
}
