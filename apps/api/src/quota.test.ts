import { describe, expect, it } from "vitest";

import { endOfUtcDay, MemoryQuota } from "./quota.js";
import { MemoryRateLimiter } from "./rate-limit.js";

describe("MemoryQuota", () => {
  it("allows up to the maximum in a window, then again once the window has ended", async () => {
    let now = new Date("2026-12-01T10:00:00Z");
    const quota = new MemoryQuota(() => now);
    expect(await quota.take("k", 2n, 3n, 60_000)).toBe(true);
    expect(await quota.take("k", 2n, 3n, 60_000)).toBe(false);
    expect(await quota.take("k", 1n, 3n, 60_000)).toBe(true);
    expect(await quota.take("k", 1n, 3n, 60_000)).toBe(false);
    now = new Date("2026-12-01T10:01:00Z");
    expect(await quota.take("k", 3n, 3n, 60_000)).toBe(true);
  });

  it("never takes more than the maximum at once, and gives back what is released", async () => {
    const quota = new MemoryQuota();
    expect(await quota.take("k", 4n, 3n, 60_000)).toBe(false);
    expect(await quota.take("k", 3n, 3n, 60_000)).toBe(true);
    await quota.release("k", 2n);
    expect(await quota.take("k", 2n, 3n, 60_000)).toBe(true);
    expect(await quota.take("k", 1n, 3n, 60_000)).toBe(false);
  });

  it("keys are counted apart", async () => {
    const limiter = new MemoryRateLimiter(1, 60_000);
    expect(await limiter.allow("a")).toBe(true);
    expect(await limiter.allow("b")).toBe(true);
    expect(await limiter.allow("a")).toBe(false);
  });

  it("a daily window ends at midnight UTC", () => {
    expect(endOfUtcDay(new Date("2026-12-31T23:59:59Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });
});
