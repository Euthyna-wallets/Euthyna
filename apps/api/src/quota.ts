import type { PrismaClient } from "@euthyna/db";

/**
 * What a key may use within a window: request counts, relayed calls, gas sent. Kept in
 * PostgreSQL in production (`PrismaQuota`), so that every API machine counts the same use and a
 * restart forgets none (audit A-12). Fixed windows: a key's window opens at its first use and its
 * count starts again once the window has ended.
 */
export interface Quota {
  /** Uses `amount` of `key`'s allowance of `max` in a window of `windowMs`; false, and nothing used, when it would go over. */
  take(key: string, amount: bigint, max: bigint, window: number | Date): Promise<boolean>;
  /** Gives back what a take used, when what it paid for did not happen. */
  release(key: string, amount: bigint): Promise<void>;
}

const windowEnd = (now: Date, window: number | Date): Date => (window instanceof Date ? window : new Date(now.getTime() + window));

/** The end of the current UTC day: daily quotas that reset at midnight UTC. */
export function endOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

/** One process only: tests, and local runs without a database. */
export class MemoryQuota implements Quota {
  private readonly rows = new Map<string, { used: bigint; windowEnds: number }>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async take(key: string, amount: bigint, max: bigint, window: number | Date): Promise<boolean> {
    if (amount > max) return false;
    const now = this.now();
    const row = this.rows.get(key);
    if (!row || row.windowEnds <= now.getTime()) {
      this.rows.set(key, { used: amount, windowEnds: windowEnd(now, window).getTime() });
      return true;
    }
    if (row.used + amount > max) return false;
    row.used += amount;
    return true;
  }

  async release(key: string, amount: bigint): Promise<void> {
    const row = this.rows.get(key);
    if (row) row.used = row.used > amount ? row.used - amount : 0n;
  }
}

const UNIQUE_VIOLATION = "P2002";

/**
 * Each step is one statement, so that two machines taking at once never both pass a full window:
 * add to a live window that has room; else restart an ended window; else open the key's first
 * window (two first uses race on the primary key and the loser tries again).
 */
export class PrismaQuota implements Quota {
  private takes = 0;

  constructor(
    private readonly db: Pick<PrismaClient, "apiQuota">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async take(key: string, amount: bigint, max: bigint, window: number | Date): Promise<boolean> {
    if (amount > max) return false;
    const now = this.now();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const added = await this.db.apiQuota.updateMany({
        where: { key, windowEnds: { gt: now }, used: { lte: max - amount } },
        data: { used: { increment: amount } },
      });
      if (added.count === 1) return this.done(true, now);
      const restarted = await this.db.apiQuota.updateMany({
        where: { key, windowEnds: { lte: now } },
        data: { used: amount, windowEnds: windowEnd(now, window) },
      });
      if (restarted.count === 1) return this.done(true, now);
      const live = await this.db.apiQuota.findUnique({ where: { key }, select: { windowEnds: true } });
      if (live && live.windowEnds > now) return this.done(false, now);
      try {
        await this.db.apiQuota.create({ data: { key, used: amount, windowEnds: windowEnd(now, window) } });
        return this.done(true, now);
      } catch (cause) {
        if ((cause as { code?: string }).code !== UNIQUE_VIOLATION) throw cause;
      }
    }
    return this.done(false, now);
  }

  async release(key: string, amount: bigint): Promise<void> {
    await this.db.apiQuota.updateMany({ where: { key, used: { gte: amount } }, data: { used: { decrement: amount } } });
  }

  /** Every so many takes, rows whose window ended a day ago go: they hold nothing any more. */
  private async done(allowed: boolean, now: Date): Promise<boolean> {
    this.takes += 1;
    if (this.takes % 500 === 0) {
      await this.db.apiQuota.deleteMany({ where: { windowEnds: { lt: new Date(now.getTime() - 86_400_000) } } }).catch(() => undefined);
    }
    return allowed;
  }
}
