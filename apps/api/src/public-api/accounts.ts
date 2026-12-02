import type { PrismaClient } from "@euthyna/db";

import { evmNetwork, type ServerNetwork } from "./networks.js";

/** An account as `Account` in api/openapi.yaml shows it. */
export interface AccountView {
  id: string;
  name: string;
  status: "creating" | "active" | "paused" | "failed";
  vault: string;
  /** The owners' multisig. */
  multisig: string;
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
/** A vault made, its first wallet not derived yet. */
const CREATING = new Set(["wallet_pending"]);

/** A wallet as the vault holds it: requested (no address yet) or derived. */
export type VaultWallet = { network: string; chain_id: number | null; address: string | null; label?: string | null };
/** The vault's wallets on the chains Euthyna follows; null when the vault could not be read. */
export type WalletReader = (vault: string) => Promise<VaultWallet[] | null>;

type TreasuryRow = {
  id: string;
  name?: string | null;
  status: string;
  baseChainId: number;
  daoAccountId: string;
  ownedByVault?: boolean;
  vaultAccountId: string;
  vaultWasmSha256: string;
  createdAt: Date;
  organization: { name: string };
};

export function accountView(row: TreasuryRow, network: ServerNetwork, codeHash: string | null = null, wallets: VaultWallet[] | null = null): AccountView {
  const base = evmNetwork(row.baseChainId, network);
  const near = { network: network === "mainnet" ? "near:mainnet" : "near:testnet", chain_id: null, address: row.vaultAccountId, label: null, status: "active" as const };
  return {
    id: row.id,
    name: row.name ?? row.organization.name,
    status: (CREATING.has(row.status) ? "creating" : STATUSES.has(row.status) ? row.status : "failed") as AccountView["status"],
    vault: row.vaultAccountId,
    multisig: row.ownedByVault ? row.vaultAccountId : row.daoAccountId,
    // Read from NEAR, not from what was recorded at creation: a vault can be upgraded.
    code_hash: codeHash,
    // Each wallet's address is derived by NEAR MPC and read from the vault, never kept here.
    wallets: wallets
      ? [near, ...wallets.map((wallet) => ({ ...wallet, label: wallet.label ?? null, status: wallet.address ? ("active" as const) : ("requested" as const) }))]
      : [near, ...(base ? [{ network: base, chain_id: row.baseChainId, address: null, label: null, status: "requested" as const }] : [])],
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
    private readonly wallets: WalletReader = async () => null,
    /** Marks an account active once its vault is set up as it must be (an account made through the API). */
    private readonly promote: (row: { id: string; status: string; daoAccountId: string; vaultAccountId: string }, wallets: VaultWallet[] | null) => Promise<string> = async (row) => row.status,
  ) {}

  private async view(row: TreasuryRow) {
    const [codeHash, wallets] = await Promise.all([this.codeHash(row.vaultAccountId), this.wallets(row.vaultAccountId)]);
    const status = CREATING.has(row.status) ? await this.promote(row, wallets) : row.status;
    return accountView({ ...row, status }, this.network, codeHash, wallets);
  }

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
      data: await Promise.all(page.map((row) => this.view(row))),
      next_cursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(organizationId: string, id: string) {
    const row = await this.db.treasury.findFirst({
      where: { id, organizationId },
      include: { organization: { select: { name: true } } },
    });
    return row ? this.view(row) : null;
  }
}
