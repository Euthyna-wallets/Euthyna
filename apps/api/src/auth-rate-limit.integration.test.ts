import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PrismaClient } from "@euthyna/db";

import { buildAuthOptions } from "./auth.js";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";

const databaseUrl = process.env.TEST_DATABASE_URL;
const env = { BETTER_AUTH_SECRET: "0123456789012345678901234567890123456789", BETTER_AUTH_URL: "http://localhost:3000", CONSOLE_ORIGIN: "http://localhost:5173" };

/**
 * Better Auth's limits live in PostgreSQL (`rateLimit`, audit A-12): two API machines, here two
 * auth instances on their own clients, share one count of a client's requests.
 */
describe.skipIf(!databaseUrl)("Better Auth rate limits in PostgreSQL", () => {
  const clients: PrismaClient[] = [];
  const machine = () => {
    const client = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
    clients.push(client);
    // Rate limiting is on in production only by default; here it is turned on as production has it.
    const options = buildAuthOptions(env, prismaAdapter(client, { provider: "postgresql" }), undefined, async () => undefined);
    return betterAuth({ ...options, rateLimit: { ...options.rateLimit, enabled: true } });
  };
  let ip: string;

  beforeAll(() => {
    ip = `198.51.100.${Math.floor(Math.random() * 250) + 1}`;
  });

  afterAll(async () => {
    await clients[0]?.rateLimit.deleteMany({ where: { key: { contains: ip } } });
    await Promise.all(clients.map((client) => client.$disconnect()));
  });

  it("the sixth code asked from one address in ten minutes is refused, across machines", async () => {
    const machines = [machine(), machine()];
    const ask = (i: number) =>
      machines[i % 2]!.handler(new Request("http://localhost:3000/api/auth/email/send-code", {
        method: "POST",
        headers: { "content-type": "application/json", origin: env.CONSOLE_ORIGIN, "cf-connecting-ip": ip },
        body: JSON.stringify({ email: `limit-${randomUUID()}@example.com` }),
      }));
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await ask(i)).status);
    expect(statuses.slice(0, 5).every((status) => status !== 429)).toBe(true);
    expect(statuses[5]).toBe(429);
    const rows = await clients[0]!.rateLimit.findMany({ where: { key: { contains: ip } } });
    expect(rows.length).toBeGreaterThan(0);
  });
});
