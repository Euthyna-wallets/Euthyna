import type { PrismaClient } from "@euthyna/db";

import { ApiError } from "./errors.js";
import { evmNetwork, type ServerNetwork } from "./networks.js";

/** An operation as `Operation` in api/openapi.yaml shows it. */
export interface OperationView {
  id: string;
  account_id: string | null;
  agent_id: string | null;
  kind: string | null;
  status: OperationStatus;
  reference: string;
  network: string | null;
  transaction: string | null;
  refusal: string | null;
  created_at: string;
  updated_at: string;
}

export type OperationStatus =
  | "prepared" | "queued" | "signed" | "sent" | "confirmed" | "reverted"
  | "cancelling" | "cancelled" | "expired" | "refused" | "failed";

/** The vault's and the worker's states, as the contract names them. */
const STATUS: Record<string, OperationStatus> = {
  Pending: "prepared",
  Prepared: "prepared",
  Queued: "queued",
  PossiblySigned: "signed",
  Broadcast: "sent",
  Unconfirmed: "sent",
  Confirmed: "confirmed",
  Executed: "confirmed",
  Reverted: "reverted",
  CancellationRequested: "cancelling",
  CancellationBroadcast: "cancelling",
  CancellationReverted: "cancelling",
  CancellationMined: "cancelled",
  Cancelled: "cancelled",
  Expired: "expired",
  Rejected: "refused",
  Failed: "failed",
};

/** A state the contract does not name is shown as failed, never as a success. */
export function operationStatus(state: string): OperationStatus {
  return STATUS[state] ?? "failed";
}

type Row = {
  opId: string;
  agentId: string | null;
  vaultAccountId: string | null;
  reference: string;
  chainId?: number | null;
  state: string;
  txHash: string | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export function operationView(row: Row, treasury: { id: string; baseChainId: number } | null, network: ServerNetwork): OperationView {
  const status = operationStatus(row.state);
  return {
    id: row.opId.replace(/^0x/, "").toLowerCase(),
    account_id: treasury?.id ?? null,
    agent_id: row.agentId,
    // Not recorded for operations made before the public API.
    kind: null,
    status,
    reference: row.reference,
    // The chain of its transaction; an operation recorded before chains were is on the account's first.
    network: treasury ? evmNetwork(row.chainId ?? treasury.baseChainId, network) : null,
    transaction: row.txHash,
    refusal: status === "refused" || status === "failed" ? (row.lastError?.slice(0, 200) ?? null) : null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export interface OperationQuery {
  accountId?: string | undefined;
  agentId?: string | undefined;
  cursor?: string | undefined;
  limit: number;
}

export interface OperationDirectory {
  list(organizationId: string, query: OperationQuery): Promise<{ data: OperationView[]; next_cursor: string | null }>;
  get(organizationId: string, id: string): Promise<OperationView | null>;
}

const encodeCursor = (row: { createdAt: Date; opId: string }) => Buffer.from(`${row.createdAt.toISOString()}|${row.opId}`).toString("base64url");

function decodeCursor(cursor: string): { createdAt: Date; opId: string } {
  const [at, opId] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const createdAt = new Date(at ?? "");
  if (!opId || Number.isNaN(createdAt.getTime())) throw new ApiError(400, "invalid_request", "cursor: not one this API gave");
  return { createdAt, opId };
}

/** Operations of the organization's vaults, newest first, as the worker keeps them. */
export class PrismaOperations implements OperationDirectory {
  constructor(
    private readonly db: PrismaClient,
    private readonly network: ServerNetwork,
  ) {}

  private async treasuries(organizationId: string) {
    const rows = await this.db.treasury.findMany({ where: { organizationId }, select: { id: true, vaultAccountId: true, baseChainId: true } });
    return new Map(rows.map((row) => [row.vaultAccountId, row]));
  }

  async list(organizationId: string, query: OperationQuery) {
    const treasuries = await this.treasuries(organizationId);
    let vault: string | undefined;
    if (query.accountId) {
      vault = [...treasuries.values()].find((row) => row.id === query.accountId)?.vaultAccountId;
      if (!vault) throw new ApiError(404, "not_found", "No such account");
    }
    const after = query.cursor ? decodeCursor(query.cursor) : null;
    const rows = await this.db.operation.findMany({
      where: {
        organizationId,
        ...(vault ? { vaultAccountId: vault } : {}),
        ...(query.agentId ? { agentId: query.agentId } : {}),
        ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, opId: { lt: after.opId } }] } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { opId: "desc" }],
      take: query.limit + 1,
    });
    const page = rows.slice(0, query.limit);
    return {
      data: page.map((row) => operationView(row, row.vaultAccountId ? (treasuries.get(row.vaultAccountId) ?? null) : null, this.network)),
      next_cursor: rows.length > query.limit && page.length ? encodeCursor(page.at(-1)!) : null,
    };
  }

  async get(organizationId: string, id: string) {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new ApiError(400, "invalid_request", "operation_id: 64 lowercase hex characters");
    const row = await this.db.operation.findFirst({ where: { organizationId, opId: { in: [`0x${id}`, id] } } });
    if (!row) return null;
    const treasuries = await this.treasuries(organizationId);
    return operationView(row, row.vaultAccountId ? (treasuries.get(row.vaultAccountId) ?? null) : null, this.network);
  }
}
