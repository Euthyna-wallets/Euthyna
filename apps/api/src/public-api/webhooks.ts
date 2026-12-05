import { createPrivateKey, createPublicKey, hkdfSync, randomUUID, sign, type KeyObject } from "node:crypto";

import type { PrismaClient } from "@euthyna/db";

import { assertPublicWebhook, pinnedDispatch, type Dispatcher } from "../market/service.js";
import { ApiError } from "./errors.js";
import { operationStatus, operationView, type OperationView } from "./operations.js";
import type { ServerNetwork } from "./networks.js";

/**
 * Outgoing webhooks, signed as Standard Webhooks' asymmetric scheme says:
 * headers `webhook-id`, `webhook-timestamp` and `webhook-signature:
 * v1a,<base64 Ed25519>` over `<id>.<timestamp>.<body>`; the organization's
 * public key is `whpk_` + base64 of its 32 bytes. Each organization has its
 * own key, derived from WEBHOOK_SIGNING_SEED (environment only). A body
 * carries ids, statuses and hashes: never a prompt, an IBAN or a secret.
 */

/** The events this server sends today. Another type is refused at subscription. */
export const EVENT_TYPES = [
  "action.created",
  "action.executed",
  "action.expired",
  "action.failed",
  "operation.prepared",
  "operation.queued",
  "operation.signed",
  "operation.sent",
  "operation.confirmed",
  "operation.reverted",
  "operation.refused",
  "operation.cancelled",
  "operation.expired",
  "operation.failed",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** The owner actions' events, by the action's status. */
const ACTION_EVENTS: Record<string, EventType> = {
  awaiting_signatures: "action.created",
  executed: "action.executed",
  expired: "action.expired",
  failed: "action.failed",
};
const ACTION_FINAL = new Set(["executed", "expired", "failed"]);
const ACTION_LATE_MS = 10 * 60_000;

/** What an owner action's event carries: no summary (it may name a payee), no payload. */
export type ActionEventData = { id: string; account_id: string; kind: string; status: string; transactions: string[]; failure: string | null };

/** After the first try: 10 s, 1 min, 5 min, 15 min, 30 min; then the delivery fails. */
export const RETRY_DELAYS_MS = [10_000, 60_000, 300_000, 900_000, 1_800_000];
export const MAX_ENDPOINTS = 10;

const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

export class WebhookKeys {
  constructor(private readonly seed: string) {
    if (seed.length < 32) throw new Error("WEBHOOK_SIGNING_SEED: at least 32 characters");
  }

  private key(organizationId: string): KeyObject {
    const secret = Buffer.from(hkdfSync("sha256", this.seed, "euthyna-webhooks/1", organizationId, 32));
    return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, secret]), format: "der", type: "pkcs8" });
  }

  /** `whpk_` and the standard base64 of the 32-byte public key. */
  publicKey(organizationId: string): string {
    const raw = Buffer.from(createPublicKey(this.key(organizationId)).export({ format: "jwk" }).x!, "base64url");
    return `whpk_${raw.toString("base64")}`;
  }

  headers(organizationId: string, id: string, timestamp: number, body: string): Record<string, string> {
    const signature = sign(null, Buffer.from(`${id}.${timestamp}.${body}`, "utf8"), this.key(organizationId));
    return { "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": `v1a,${signature.toString("base64")}` };
  }
}

export interface WebhookView {
  id: string;
  url: string;
  events: string[];
  status: "active" | "disabled";
  last_error: string | null;
}

const view = (row: { id: string; url: string; events: string[]; disabledAt: Date | null; lastError: string | null }): WebhookView => ({
  id: row.id,
  url: row.url,
  events: row.events,
  status: row.disabledAt ? "disabled" : "active",
  last_error: row.lastError,
});

export class WebhookService {
  private seenUntil: Date | null = null;

  constructor(
    private readonly db: PrismaClient,
    private readonly keys: WebhookKeys | null,
    private readonly network: ServerNetwork,
    private readonly dispatch: Dispatcher = pinnedDispatch,
    private readonly checkUrl: (url: string) => Promise<unknown> = assertPublicWebhook,
    private readonly now: () => Date = () => new Date(),
  ) {}

  verificationKey(organizationId: string): string | null {
    return this.keys?.publicKey(organizationId) ?? null;
  }

  async list(organizationId: string): Promise<WebhookView[]> {
    const rows = await this.db.webhookEndpoint.findMany({ where: { organizationId }, orderBy: { createdAt: "asc" } });
    return rows.map(view);
  }

  async create(organizationId: string, url: string, events: string[]): Promise<WebhookView> {
    if (!this.keys) throw new ApiError(503, "webhooks_unavailable", "Webhooks are not configured on this server");
    const unknown = events.filter((event) => !(EVENT_TYPES as readonly string[]).includes(event));
    if (unknown.length) throw new ApiError(400, "event_unsupported", `Not sent by this server: ${unknown.join(", ")}`, { supported: [...EVENT_TYPES] });
    try {
      await this.checkUrl(url);
    } catch (error) {
      throw new ApiError(400, "invalid_webhook", error instanceof Error ? error.message : "webhook must be https on a public host");
    }
    if ((await this.db.webhookEndpoint.count({ where: { organizationId, disabledAt: null } })) >= MAX_ENDPOINTS) {
      throw new ApiError(409, "too_many_webhooks", `At most ${MAX_ENDPOINTS} endpoints`);
    }
    return view(await this.db.webhookEndpoint.create({ data: { organizationId, url, events: [...new Set(events)] } }));
  }

  async remove(organizationId: string, id: string): Promise<boolean> {
    const { count } = await this.db.webhookEndpoint.deleteMany({ where: { id, organizationId } });
    if (count) await this.db.webhookDelivery.updateMany({ where: { endpointId: id, deliveredAt: null, failedAt: null }, data: { failedAt: this.now(), lastError: "endpoint deleted" } });
    return count === 1;
  }

  /** Queues one event for each of the organization's endpoints that asked for it. */
  async emit(organizationId: string, type: EventType, data: unknown, since?: Date): Promise<number> {
    const endpoints = await this.db.webhookEndpoint.findMany({
      where: { organizationId, disabledAt: null, events: { has: type }, ...(since ? { createdAt: { lte: since } } : {}) },
      select: { id: true },
    });
    if (!endpoints.length) return 0;
    const body = JSON.stringify({ type, timestamp: this.now().toISOString(), data });
    await this.db.webhookDelivery.createMany({
      data: endpoints.map((endpoint) => ({ id: `msg_${randomUUID().replaceAll("-", "")}`, endpointId: endpoint.id, organizationId, eventType: type, body })),
    });
    return endpoints.length;
  }

  /**
   * Each operation whose status changed since it was last told is told once,
   * to the endpoints that existed when it changed. Reads the operations
   * updated in the last `windowMs`.
   */
  async announceOperations(windowMs = 24 * 3_600_000): Promise<number> {
    // From where the last pass stopped (a minute back, for writes that commit late), else the window.
    const floor = new Date(this.now().getTime() - windowMs);
    const since = this.seenUntil && this.seenUntil > floor ? new Date(this.seenUntil.getTime() - 60_000) : floor;
    const rows = await this.db.operation.findMany({ where: { updatedAt: { gte: since } }, orderBy: { updatedAt: "asc" }, take: 500 });
    if (!rows.length) return 0;
    this.seenUntil = rows.at(-1)!.updatedAt;
    const known = new Map(
      (await this.db.webhookOperationState.findMany({ where: { OR: rows.map((row) => ({ organizationId: row.organizationId, opId: row.opId })) } }))
        .map((state) => [`${state.organizationId}/${state.opId}`, state.status]),
    );
    const treasuries = new Map(
      (await this.db.treasury.findMany({ where: { organizationId: { in: [...new Set(rows.map((row) => row.organizationId))] } }, select: { id: true, vaultAccountId: true, baseChainId: true } }))
        .map((treasury) => [treasury.vaultAccountId, treasury]),
    );
    let queued = 0;
    for (const row of rows) {
      const status = operationStatus(row.state);
      if (known.get(`${row.organizationId}/${row.opId}`) === status) continue;
      await this.db.webhookOperationState.upsert({
        where: { organizationId_opId: { organizationId: row.organizationId, opId: row.opId } },
        create: { organizationId: row.organizationId, opId: row.opId, status },
        update: { status },
      });
      const type = `operation.${status}`;
      if (!(EVENT_TYPES as readonly string[]).includes(type)) continue;
      const data: OperationView = operationView(row, row.vaultAccountId ? (treasuries.get(row.vaultAccountId) ?? null) : null, this.network);
      queued += await this.emit(row.organizationId, type as EventType, data, row.updatedAt);
    }
    return queued;
  }

  /**
   * Each owner action whose status changed since it was last told is told once, for the
   * organizations with an endpoint asking for `action.*`. The status is the vault's (`view`):
   * an action is read until it is executed, expired or failed, for `windowMs` at most. Of two
   * servers telling the same change, the one that records it first sends it.
   */
  async announceActions(view: (organizationId: string, id: string) => Promise<ActionEventData | null>, windowMs = 7 * 24 * 3_600_000): Promise<number> {
    const types = [...new Set(Object.values(ACTION_EVENTS))];
    const organizations = [...new Set((await this.db.webhookEndpoint.findMany({ where: { disabledAt: null, events: { hasSome: types } }, select: { organizationId: true } })).map((endpoint) => endpoint.organizationId))];
    if (!organizations.length) return 0;
    const rows = await this.db.ownerAction.findMany({
      where: { organizationId: { in: organizations }, createdAt: { gte: new Date(this.now().getTime() - windowMs) } },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: { id: true, organizationId: true, createdAt: true },
    });
    if (!rows.length) return 0;
    const told = new Map(
      (await this.db.webhookOperationState.findMany({ where: { OR: rows.map((row) => ({ organizationId: row.organizationId, opId: `action:${row.id}` })) } }))
        .map((state) => [state.opId, state.status]),
    );
    let queued = 0;
    for (const row of rows) {
      const key = `action:${row.id}`;
      const before = told.get(key);
      if (before && ACTION_FINAL.has(before)) continue;
      const action = await view(row.organizationId, row.id).catch(() => null);
      if (!action || action.status === before) continue;
      const type = ACTION_EVENTS[action.status];
      // The claim: only the server that moves the recorded status sends the event.
      const claimed = before === undefined
        ? await this.db.webhookOperationState.create({ data: { organizationId: row.organizationId, opId: key, status: action.status } }).then(() => true, () => false)
        : (await this.db.webhookOperationState.updateMany({ where: { organizationId: row.organizationId, opId: key, status: before }, data: { status: action.status } })).count === 1;
      if (!claimed || !type) continue;
      // First seen long after it was made (this pass was off): recorded, not told late.
      if (before === undefined && this.now().getTime() - row.createdAt.getTime() > ACTION_LATE_MS) continue;
      const data: ActionEventData = { id: action.id, account_id: action.account_id, kind: action.kind, status: action.status, transactions: action.transactions, failure: action.failure };
      // To the endpoints that existed when the action was made, or when it changed.
      queued += await this.emit(row.organizationId, type, data, type === "action.created" ? row.createdAt : this.now());
    }
    return queued;
  }

  /** Sends what is due, signed for its organization; a failure is retried later, then given up. */
  async deliver(limit = 20): Promise<{ delivered: number; failed: number }> {
    if (!this.keys) return { delivered: 0, failed: 0 };
    const due = await this.db.webhookDelivery.findMany({
      where: { deliveredAt: null, failedAt: null, nextAttemptAt: { lte: this.now() } },
      orderBy: { nextAttemptAt: "asc" },
      take: limit,
    });
    let delivered = 0;
    let failed = 0;
    for (const delivery of due) {
      const endpoint = await this.db.webhookEndpoint.findUnique({ where: { id: delivery.endpointId } });
      if (!endpoint || endpoint.disabledAt) {
        await this.db.webhookDelivery.update({ where: { id: delivery.id }, data: { failedAt: this.now(), lastError: "endpoint gone" } });
        continue;
      }
      const timestamp = Math.floor(this.now().getTime() / 1000);
      try {
        await this.dispatch(endpoint.url, delivery.body, this.keys.headers(delivery.organizationId, delivery.id, timestamp, delivery.body));
        await this.db.webhookDelivery.update({ where: { id: delivery.id }, data: { deliveredAt: this.now(), attempts: { increment: 1 }, lastError: null } });
        if (endpoint.lastError) await this.db.webhookEndpoint.update({ where: { id: endpoint.id }, data: { lastError: null } });
        delivered += 1;
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
        const attempts = delivery.attempts + 1;
        const delay = RETRY_DELAYS_MS[attempts - 1];
        await this.db.webhookDelivery.update({
          where: { id: delivery.id },
          data: delay === undefined
            ? { attempts, failedAt: this.now(), lastError: message }
            : { attempts, nextAttemptAt: new Date(this.now().getTime() + delay), lastError: message },
        });
        await this.db.webhookEndpoint.update({ where: { id: endpoint.id }, data: { lastError: message } });
        failed += 1;
      }
    }
    return { delivered, failed };
  }
}
