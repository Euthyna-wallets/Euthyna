import type { PrismaClient } from "@euthyna/db";

import { evmNetwork, type ServerNetwork } from "./networks.js";

/** An account as `Account` in api/openapi.yaml shows it. */
export interface AccountView {
  id: string;
  name: string;
  status: "creating" | "active" | "paused" | "failed";
  vault: string;
  owner_contract: string;
  /** As NEAR shows it now (a global contract's hash when the vault uses one); null when NEAR could not be read. */
  code_hash: string | null;
  wallets: { network: string; chain_id: number | null; address: string | null; label: string | null; status: "requested" | "active" }[];
  created_at: string;
}

export interface AccountDirectory {
  list(organizationId: string, cursor: string | undefined, limit: number): Promise<{ data: AccountView[]; next_cursor: string | null }>;
  get(organizationId: string, id: string): Promise<AccountView | null>;
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** A sha256 in hex, as NEAR shows a code hash: base58. */
export function nearCodeHash(hex: string): string | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  let value = BigInt(`0x${hex}`);
  let out = "";
  while (value > 0n) {
    out = ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (let i = 0; i < hex.length && hex.slice(i, i + 2) === "00"; i += 2) out = `1${out}`;
  return out;
}

const STATUSES = new Set(["creating", "active", "paused", "failed"]);

type TreasuryRow = {
  id: string;
  status: string;
  baseChainId: number;
  daoAccountId: string;
  vaultAccountId: string;
  vaultWasmSha256: string;
  createdAt: Date;
  organization: { name: string };
};

export function accountView(row: TreasuryRow, network: ServerNetwork, codeHash: string | null = null): AccountView {
  const base = evmNetwork(row.baseChainId, network);
  return {
    id: row.id,
    name: row.organization.name,
    status: (STATUSES.has(row.status) ? row.status : "failed") as AccountView["status"],
    vault: row.vaultAccountId,
    owner_contract: row.daoAccountId,
    // Read from NEAR, not from what was recorded at creation: a vault can be upgraded.
    code_hash: codeHash,
    // The wallet's address is derived by NEAR MPC and read from the vault; it is not kept here yet.
    wallets: [
      { network: network === "mainnet" ? "near:mainnet" : "near:testnet", chain_id: null, address: row.vaultAccountId, label: null, status: "active" },
      ...(base ? [{ network: base, chain_id: row.baseChainId, address: null, label: null, status: "requested" as const }] : []),
    ],
    created_at: row.createdAt.toISOString(),
  };
}

/** The code hash NEAR shows for an account, or null when it cannot be read. */
export type CodeHashReader = (account: string) => Promise<string | null>;

/** A reader over NEAR's `view_account`: the account's own code, or the global contract it uses. */
export function nearCodeHashReader(getAccount: (account: string) => Promise<{ code_hash: string; global_contract_hash?: string }>): CodeHashReader {
  return async (account) => {
    try {
      const view = await getAccount(account);
      return view.global_contract_hash ?? (view.code_hash === "11111111111111111111111111111111" ? null : view.code_hash);
    } catch {
      return null;
    }
  };
}

/** Accounts are the organization's treasuries (a vault and its DAO). */
export class PrismaAccounts implements AccountDirectory {
  constructor(
    private readonly db: PrismaClient,
    private readonly network: ServerNetwork,
    private readonly codeHash: CodeHashReader = async () => null,
  ) {}

  async list(organizationId: string, cursor: string | undefined, limit: number) {
    const rows = await this.db.treasury.findMany({
      where: { organizationId },
      include: { organization: { select: { name: true } } },
      orderBy: { id: "asc" },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      data: await Promise.all(page.map(async (row) => accountView(row, this.network, await this.codeHash(row.vaultAccountId)))),
      next_cursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(organizationId: string, id: string) {
    const row = await this.db.treasury.findFirst({
      where: { id, organizationId },
      include: { organization: { select: { name: true } } },
    });
    return row ? accountView(row, this.network, await this.codeHash(row.vaultAccountId)) : null;
  }
}
