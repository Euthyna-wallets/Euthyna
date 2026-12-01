import { randomUUID } from "node:crypto";

import { PrismaClient } from "@euthyna/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PrismaQuota } from "./quota.js";
import { QuotaRateLimiter } from "./rate-limit.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

/** Two API machines are two processes with their own client: here, two clients on one database. */
describe.skipIf(!databaseUrl)("PrismaQuota against PostgreSQL (A-12)", () => {
  let first: PrismaClient;
  let second: PrismaClient;

  beforeAll(() => {
    first = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
    second = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  });

  afterAll(async () => {
    await first.apiQuota.deleteMany({ where: { key: { startsWith: "test:" } } });
    await first.$disconnect();
    await second.$disconnect();
  });

  it("two machines share one count", async () => {
    const key = `test:${randomUUID()}`;
    const a = new QuotaRateLimiter(new PrismaQuota(first), "t", 3, 60_000);
    const b = new QuotaRateLimiter(new PrismaQuota(second), "t", 3, 60_000);
    expect(await a.allow(key)).toBe(true);
    expect(await b.allow(key)).toBe(true);
    expect(await a.allow(key)).toBe(true);
    expect(await b.allow(key)).toBe(false);
    expect(await a.allow(key)).toBe(false);
  });

  it("a restart forgets nothing: a new client reads the same window", async () => {
    const key = `test:${randomUUID()}`;
    expect(await new PrismaQuota(first).take(key, 5n, 5n, 60_000)).toBe(true);
    const restarted = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
    try {
      expect(await new PrismaQuota(restarted).take(key, 1n, 5n, 60_000)).toBe(false);
    } finally {
      await restarted.$disconnect();
    }
  });

  it("many takes at once from two machines never pass the maximum", async () => {
    const key = `test:${randomUUID()}`;
    const quotas = [new PrismaQuota(first), new PrismaQuota(second)];
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => quotas[i % 2]!.take(key, 1n, 10n, 60_000)));
    expect(results.filter(Boolean)).toHaveLength(10);
    const row = await first.apiQuota.findUnique({ where: { key } });
    expect(row?.used).toBe(10n);
  });

  it("an ended window starts again, and a release gives back", async () => {
    const key = `test:${randomUUID()}`;
    let now = new Date("2026-12-01T10:00:00Z");
    const quota = new PrismaQuota(first, () => now);
    expect(await quota.take(key, 2n, 2n, 60_000)).toBe(true);
    expect(await quota.take(key, 1n, 2n, 60_000)).toBe(false);
    await quota.release(key, 1n);
    expect(await quota.take(key, 1n, 2n, 60_000)).toBe(true);
    now = new Date("2026-12-01T10:01:00Z");
    expect(await quota.take(key, 2n, 2n, 60_000)).toBe(true);
  });
});
