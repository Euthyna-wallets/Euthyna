import { createPublicKey, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { PrismaClient } from "@euthyna/db";

import { WebhookKeys, WebhookService, type ActionEventData } from "./webhooks.js";

const SPKI = Buffer.from("302a300506032b6570032100", "hex");

/** What a receiver does, as Standard Webhooks writes it: whpk_ key, `<id>.<timestamp>.<body>`, v1a. */
function receiverAccepts(publicKey: string, headers: Record<string, string>, body: string): boolean {
  const key = createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(publicKey.slice("whpk_".length), "base64")]), format: "der", type: "spki" });
  const content = Buffer.from(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`);
  return headers["webhook-signature"]!.split(" ").some((entry) => entry.startsWith("v1a,") && verify(null, content, key, Buffer.from(entry.slice(4), "base64")));
}

describe("webhook signatures", () => {
  const keys = new WebhookKeys("s".repeat(40));
  const body = JSON.stringify({ type: "operation.confirmed", timestamp: "2026-11-30T12:00:00.000Z", data: { id: "ab".repeat(32) } });

  it("are what a Standard Webhooks receiver verifies with the organization's whpk_ key", () => {
    const headers = keys.headers("org-a", "msg_1", 1_764_504_000, body);
    expect(headers["webhook-signature"]).toMatch(/^v1a,[A-Za-z0-9+/]{86}==$/);
    expect(keys.publicKey("org-a")).toMatch(/^whpk_[A-Za-z0-9+/]{43}=$/);
    expect(receiverAccepts(keys.publicKey("org-a"), headers, body)).toBe(true);
  });

  it("bind the id, the time and the body, and one organization's key is not another's", () => {
    const headers = keys.headers("org-a", "msg_1", 1_764_504_000, body);
    expect(receiverAccepts(keys.publicKey("org-a"), headers, body.replace("confirmed", "refused"))).toBe(false);
    expect(receiverAccepts(keys.publicKey("org-a"), { ...headers, "webhook-timestamp": "1764504001" }, body)).toBe(false);
    expect(receiverAccepts(keys.publicKey("org-a"), { ...headers, "webhook-id": "msg_2" }, body)).toBe(false);
    expect(receiverAccepts(keys.publicKey("org-b"), headers, body)).toBe(false);
    expect(keys.publicKey("org-a")).toBe(new WebhookKeys("s".repeat(40)).publicKey("org-a"));
    expect(keys.publicKey("org-a")).not.toBe(new WebhookKeys("t".repeat(40)).publicKey("org-a"));
  });

  it("need a seed of at least 32 characters", () => {
    expect(() => new WebhookKeys("short")).toThrow();
  });
});

/** The tables `announceActions` reads and writes, in memory. */
function memoryDb(now: Date) {
  const states: Array<{ organizationId: string; opId: string; status: string }> = [];
  const deliveries: Array<{ endpointId: string; eventType: string; body: string }> = [];
  const endpoints = [{ id: "e1", organizationId: "org-1", events: ["action.created", "action.executed"], disabledAt: null, createdAt: new Date(now.getTime() - 3_600_000) }];
  const actions = [
    { id: "a-new", organizationId: "org-1", createdAt: new Date(now.getTime() - 60_000) },
    { id: "a-old", organizationId: "org-1", createdAt: new Date(now.getTime() - 3 * 3_600_000) },
  ];
  const db = {
    webhookEndpoint: {
      findMany: async ({ where }: { where: { events?: { has?: string; hasSome?: string[] }; createdAt?: { lte: Date } } }) => endpoints.filter((endpoint) =>
        (!where.events?.has || endpoint.events.includes(where.events.has))
        && (!where.events?.hasSome || where.events.hasSome.some((type) => endpoint.events.includes(type)))
        && (!where.createdAt || endpoint.createdAt <= where.createdAt.lte)),
    },
    ownerAction: { findMany: async () => actions },
    webhookOperationState: {
      findMany: async () => states,
      create: async ({ data }: { data: (typeof states)[number] }) => {
        if (states.some((state) => state.opId === data.opId)) throw new Error("unique");
        states.push({ ...data });
      },
      updateMany: async ({ where, data }: { where: (typeof states)[number]; data: { status: string } }) => {
        const state = states.find((row) => row.opId === where.opId && row.status === where.status);
        if (state) state.status = data.status;
        return { count: state ? 1 : 0 };
      },
    },
    webhookDelivery: { createMany: async ({ data }: { data: typeof deliveries }) => void deliveries.push(...data) },
  };
  return { db: db as unknown as PrismaClient, deliveries, states };
}

describe("owner action webhooks", () => {
  it("tell each status of an action once, without its summary, and not a backlog", async () => {
    const now = new Date("2026-12-05T12:00:00Z");
    const { db, deliveries } = memoryDb(now);
    const service = new WebhookService(db, null, "testnet", undefined, undefined, () => now);
    const status: Record<string, string> = { "a-new": "awaiting_signatures", "a-old": "executed" };
    const view = async (_organizationId: string, id: string): Promise<ActionEventData> => ({ id, account_id: "acc-1", kind: "role.put", status: status[id]!, transactions: [], failure: null });
    expect(await service.announceActions(view)).toBe(1);
    expect(await service.announceActions(view)).toBe(0);
    status["a-new"] = "executed";
    expect(await service.announceActions(view)).toBe(1);
    expect(deliveries.map((delivery) => delivery.eventType)).toEqual(["action.created", "action.executed"]);
    const body = JSON.parse(deliveries[1]!.body) as { data: Record<string, unknown> };
    expect(body.data).toEqual({ id: "a-new", account_id: "acc-1", kind: "role.put", status: "executed", transactions: [], failure: null });
    // Two servers: the second finds the status already moved and sends nothing.
    status["a-new"] = "executed";
    expect(await new WebhookService(db, null, "testnet", undefined, undefined, () => now).announceActions(view)).toBe(0);
  });
});
