import { MemoryQuota, type Quota } from "./quota.js";

export interface RateLimiter {
  allow(key: string): Promise<boolean>;
}

/**
 * At most `maxRequests` per key in a fixed window of `windowMs`, counted in a `Quota`: PostgreSQL
 * in production, shared by every API machine and kept across restarts (audit A-12).
 */
export class QuotaRateLimiter implements RateLimiter {
  constructor(
    private readonly quota: Quota,
    private readonly name: string,
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string): Promise<boolean> {
    return this.quota.take(`rate:${this.name}:${key}`, 1n, BigInt(this.maxRequests), this.windowMs);
  }
}

/** One process only: tests and local runs. */
export class MemoryRateLimiter extends QuotaRateLimiter {
  constructor(maxRequests: number, windowMs: number) {
    super(new MemoryQuota(), "memory", maxRequests, windowMs);
  }
}
