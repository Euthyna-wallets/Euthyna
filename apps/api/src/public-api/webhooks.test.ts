import { createPublicKey, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import { WebhookKeys } from "./webhooks.js";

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
