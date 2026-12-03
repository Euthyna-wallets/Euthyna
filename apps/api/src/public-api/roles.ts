import type { PrismaClient } from "@euthyna/db";

import { ApiError } from "./errors.js";

/**
 * An account's roles as its vault holds them (`RoleView` in api/openapi.yaml).
 *
 * The vault keeps roles and memberships in maps it cannot list, but every
 * change to them is a rule change it keeps (`list_rule_changes`). The names
 * come from the executed changes; what each role and membership is comes from
 * the vault itself (`get_role`, `get_membership`…), so a role removed or a
 * member revoked shows as the chain has it, whatever order the changes ran in.
 * Nothing here is read from Euthyna's own records but the account's vault.
 */

export type VaultView = <T>(account: string, method: string, args: Record<string, unknown>) => Promise<T>;

export interface RoleView {
  name: string;
  enabled: boolean;
  members: {
    account: string;
    kind: "agent" | "human";
    active: boolean;
    starts_at: string | null;
    ends_at: string | null;
    max_uses: number | null;
    used_uses: number;
    reserved_uses: number;
  }[];
  evm: { network: string; target: string; function: string | null; allow_value: boolean; conditions: unknown[] }[];
  solana: { asset: string; recipients: string[]; allowance: string }[];
  /** Addresses the role may pay in bitcoin (vault version 18). */
  bitcoin: { recipients: string[]; allowance: string; max_fee_sats: string }[];
  near: { token: string; receivers: string[]; allowance: string; min_per_transfer: string; max_per_transfer: string }[];
  bank: { allowance: string; max_per_payout: string } | null;
  /** NEAR contract calls, as the vault holds them (charge allowances in hex). Empty on vaults before protocol roles. */
  near_calls: unknown[];
  /** Solana program instructions (addresses base58). */
  solana_programs: unknown[];
  hyperliquid: unknown | null;
  /** EIP-712 signatures the role may ask for (Permit2, CoW), addresses in hex. Null on vaults before version 12. */
  evm_signatures: unknown | null;
  agent_co_signers: boolean;
  delay: { above: string; seconds: number } | null;
  co_sign: { above: string; role: string } | null;
  velocity: { limit: string; window_seconds: number } | null;
  evm_fees: { gas_limit: string; max_fee_per_gas: string; max_priority_fee_per_gas: string; max_total_fee: string };
  allowances: { key: string; balance: string; refill: string; max_refill: string; period_seconds: number; reserved: string }[];
}

export interface RoleDirectory {
  /** null: no such account in this organization. */
  list(organizationId: string, accountId: string): Promise<RoleView[] | null>;
  /** "no_account", or the role (null when the vault has none by that name). */
  get(organizationId: string, accountId: string, role: string): Promise<RoleView | null | "no_account">;
}

/** Rule changes the vault returns per page (its own maximum). */
const PAGE = 50;
/** A vault with more rule changes than this is not listed rather than listed in part. */
const MAX_PAGES = 200;

type Bytes = number[];
type ChainCondition = { parent: number; paramType: number; operator: number; compValue: string };
type ChainRole = {
  config: {
    enabled: boolean;
    permissions: { chain_id: number; target: Bytes; selector: Bytes | null; conditions: ChainCondition[]; allow_value?: boolean }[];
    operation_delay_threshold: string | null;
    operation_delay_ns: number | string;
    co_sign_threshold: string | null;
    co_signer_role: string | null;
    velocity: { limit: string; window_ns: number | string } | null;
    gas_limit: string;
    max_fee_per_gas: string;
    max_priority_fee_per_gas: string;
    max_total_fee: string;
  };
};
type ChainMembership = {
  member: string;
  kind: "Agent" | "Human";
  starts_at_ns: string;
  ends_at_ns: string | null;
  max_uses: number | null;
  used_uses: number;
  reserved_uses: number;
  active: boolean;
};
type ChainAllowance = { balance: string; refill: string; max_refill: string; period_ns: number | string; reserved: string };
type ChainSolana = { asset: "Sol" | { Spl: { mint: Bytes } }; recipients: Bytes[]; allowance: Bytes };
type ChainBitcoin = { recipients: string[]; allowance: Bytes; max_fee: string };
type ChainNear = { token: string; receivers: string[]; allowance: Bytes; min_per_transfer: string; max_per_transfer: string };
type ChainBank = { allowance: Bytes; max_per_payout: string };
type ChainNearCall = { contract: string; method: string; conditions: unknown[]; max_deposit: string; max_gas_tgas: number; charge: { allowance: Bytes; from: unknown } | null };
type ChainSolanaProgram = {
  program: Bytes;
  discriminator: string;
  data_len: number | null;
  account_count: number | null;
  accounts: { index: number; is: { is: string; value?: Bytes | Bytes[] } }[];
  writable: number[] | null;
  data: unknown[];
  charge: { allowance: Bytes; offset: number } | null;
};
type ChainTypedData = { chain_ids: number[]; tokens: Array<{ token: number[]; allowance: number[] }>; permit2_spenders: number[][]; cow_buy_tokens: number[][]; max_duration_secs: number };
type ChainHyperliquid = {
  assets: number[];
  is_buy: boolean | null;
  reduce_only: boolean;
  max_size: string;
  max_notional: string;
  notional_allowance: Bytes | null;
  max_leverage: number;
  allow_cross: boolean;
  allow_cancel: boolean;
  builders: Bytes[];
  transfer_allowance: Bytes | null;
};
type RuleChange = Record<string, { role?: string; member?: string }>;
type QueuedRule = { state: string; change: RuleChange };

/** Conditions that charge a budget carry its key as their value. */
const ALLOWANCE_OPERATORS = new Set([28, 30]); // WithinAllowance, CallWithinAllowance

const hex = (bytes: Bytes) => `0x${Buffer.from(bytes).toString("hex")}`;

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Bytes): string {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let out = "";
  while (value > 0n) {
    out = BASE58[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** Whole seconds of a duration in nanoseconds, as the vault writes it. */
const seconds = (ns: number | string) => Number(BigInt(String(ns)) / 1_000_000_000n);

/** A time in nanoseconds since the epoch; 0 (from the start) and none are null. */
const time = (ns: string | null) => (ns === null || BigInt(ns) === 0n ? null : new Date(Number(BigInt(ns) / 1_000_000n)).toISOString());

/** Every rule change the vault still holds, newest first. */
async function ruleChanges(view: VaultView, vault: string): Promise<QueuedRule[]> {
  const sequence = Number(await view<number>(vault, "rule_sequence", {}));
  const out: QueuedRule[] = [];
  let pages = 0;
  // Each page covers PAGE sequence numbers below `before`, whether or not each still has an entry.
  for (let before = sequence + 1; before > 1; before -= PAGE) {
    if (++pages > MAX_PAGES) throw new ApiError(503, "unavailable", "This account has too many rule changes to list its roles");
    out.push(...(await view<QueuedRule[]>(vault, "list_rule_changes", { before, limit: PAGE })));
  }
  return out;
}

/** Every rule change the vault ever executed, oldest first. */
export async function executedChanges(view: VaultView, vault: string): Promise<RuleChange[]> {
  return (await ruleChanges(view, vault)).filter((rule) => rule.state === "Executed").map((rule) => rule.change).reverse();
}

/** The roles the vault has or has queued, less those removed or queued for removal. */
export async function liveRoleNames(view: VaultView, vault: string): Promise<Set<string>> {
  const names = new Set<string>();
  for (const rule of (await ruleChanges(view, vault)).reverse()) {
    if (rule.state !== "Executed" && rule.state !== "Queued") continue;
    if (rule.change.SetRole?.role) names.add(rule.change.SetRole.role);
    if (rule.change.RemoveRole?.role) names.delete(rule.change.RemoveRole.role);
  }
  return names;
}

/** The roles `member` holds now on the vault: granted once, and still active. */
export async function heldRoles(view: VaultView, vault: string, member: string): Promise<string[]> {
  const granted = [...candidates(await executedChanges(view, vault)).entries()].filter(([, members]) => members.has(member)).map(([role]) => role);
  const memberships = await Promise.all(granted.map((role) => view<{ active: boolean } | null>(vault, "get_membership", { role, member })));
  return granted.filter((_, index) => memberships[index]?.active === true).sort();
}

/** The role names and, for each, the members ever granted it. */
export function candidates(changes: RuleChange[]): Map<string, Set<string>> {
  const roles = new Map<string, Set<string>>();
  const of = (role: string) => roles.get(role) ?? roles.set(role, new Set()).get(role)!;
  for (const change of changes) {
    if (change.SetRole?.role) of(change.SetRole.role);
    if (change.GrantMembership?.role && change.GrantMembership.member) of(change.GrantMembership.role).add(change.GrantMembership.member);
  }
  return roles;
}

export async function readRole(view: VaultView, vault: string, name: string, members: Iterable<string>): Promise<RoleView | null> {
  const role = await view<ChainRole | null>(vault, "get_role", { role: name });
  if (!role) return null;
  // A vault before protocol roles has none of these views: read as none.
  const optional = <T>(method: string, none: T) => view<T>(vault, method, { role: name }).catch(() => none);
  const [memberships, solana, near, bank, nearCalls, solanaPrograms, hyperliquid, agentCoSigners, typedData, bitcoin] = await Promise.all([
    Promise.all([...members].sort().map((member) => view<ChainMembership | null>(vault, "get_membership", { role: name, member }))),
    view<ChainSolana[]>(vault, "get_solana_permissions", { role: name }),
    view<ChainNear[]>(vault, "get_near_permissions", { role: name }),
    view<ChainBank | null>(vault, "get_bank_permission", { role: name }),
    optional<ChainNearCall[]>("get_near_call_permissions", []),
    optional<ChainSolanaProgram[]>("get_solana_program_permissions", []),
    optional<ChainHyperliquid | null>("get_hyperliquid_permission", null),
    optional<boolean>("get_agent_cosigners", false),
    optional<ChainTypedData | null>("get_typed_data_permission", null),
    optional<ChainBitcoin[]>("get_bitcoin_permissions", []),
  ]);
  const config = role.config;

  const keys = new Set<string>();
  for (const permission of config.permissions) {
    for (const condition of permission.conditions) {
      if (ALLOWANCE_OPERATORS.has(condition.operator) && /^0x[0-9a-fA-F]{64}$/.test(condition.compValue)) keys.add(condition.compValue.toLowerCase());
    }
  }
  for (const permission of [...solana, ...near, ...bitcoin]) keys.add(hex(permission.allowance));
  for (const permission of [...nearCalls, ...solanaPrograms]) if (permission.charge) keys.add(hex(permission.charge.allowance));
  for (const key of [hyperliquid?.notional_allowance, hyperliquid?.transfer_allowance]) if (key) keys.add(hex(key));
  for (const token of typedData?.tokens ?? []) keys.add(hex(token.allowance));
  if (bank) keys.add(hex(bank.allowance));
  const allowances = await Promise.all(
    [...keys].sort().map(async (key) => {
      const allowance = await view<ChainAllowance | null>(vault, "get_allowance", { key: Array.from(Buffer.from(key.slice(2), "hex")) });
      return allowance
        ? { key, balance: allowance.balance, refill: allowance.refill, max_refill: allowance.max_refill, period_seconds: seconds(allowance.period_ns), reserved: allowance.reserved }
        : null;
    }),
  );

  return {
    name,
    enabled: config.enabled,
    members: memberships
      .filter((membership): membership is ChainMembership => membership !== null)
      .map((membership) => ({
        account: membership.member,
        kind: membership.kind === "Agent" ? "agent" : "human",
        active: membership.active,
        starts_at: time(membership.starts_at_ns),
        ends_at: time(membership.ends_at_ns),
        max_uses: membership.max_uses,
        used_uses: membership.used_uses,
        reserved_uses: membership.reserved_uses,
      })),
    evm: config.permissions.map((permission) => ({
      network: `eip155:${permission.chain_id}`,
      target: hex(permission.target),
      function: permission.selector ? hex(permission.selector) : null,
      allow_value: permission.allow_value ?? false,
      conditions: permission.conditions,
    })),
    solana: solana.map((permission) => ({
      asset: permission.asset === "Sol" ? "SOL" : base58(permission.asset.Spl.mint),
      recipients: permission.recipients.map(base58),
      allowance: hex(permission.allowance),
    })),
    bitcoin: bitcoin.map((permission) => ({ recipients: permission.recipients, allowance: hex(permission.allowance), max_fee_sats: permission.max_fee })),
    near: near.map((permission) => ({
      token: permission.token,
      receivers: permission.receivers,
      allowance: hex(permission.allowance),
      min_per_transfer: permission.min_per_transfer,
      max_per_transfer: permission.max_per_transfer,
    })),
    bank: bank ? { allowance: hex(bank.allowance), max_per_payout: bank.max_per_payout } : null,
    near_calls: nearCalls.map((p) => ({ ...p, charge: p.charge ? { ...p.charge, allowance: hex(p.charge.allowance) } : null })),
    solana_programs: solanaPrograms.map((p) => ({
      ...p,
      program: base58(p.program),
      accounts: p.accounts.map((rule) => ({
        index: rule.index,
        is: Array.isArray(rule.is.value)
          ? { ...rule.is, value: typeof rule.is.value[0] === "number" ? base58(rule.is.value as Bytes) : (rule.is.value as Bytes[]).map(base58) }
          : rule.is,
      })),
      charge: p.charge ? { ...p.charge, allowance: hex(p.charge.allowance) } : null,
    })),
    hyperliquid: hyperliquid
      ? {
          ...hyperliquid,
          builders: hyperliquid.builders.map(hex),
          notional_allowance: hyperliquid.notional_allowance ? hex(hyperliquid.notional_allowance) : null,
          transfer_allowance: hyperliquid.transfer_allowance ? hex(hyperliquid.transfer_allowance) : null,
        }
      : null,
    evm_signatures: typedData
      ? {
          chain_ids: typedData.chain_ids,
          tokens: typedData.tokens.map((item) => ({ token: hex(item.token), allowance: hex(item.allowance) })),
          permit2_spenders: typedData.permit2_spenders.map(hex),
          cow_buy_tokens: typedData.cow_buy_tokens.map(hex),
          max_duration_secs: typedData.max_duration_secs,
        }
      : null,
    agent_co_signers: agentCoSigners,
    delay: config.operation_delay_threshold === null ? null : { above: config.operation_delay_threshold, seconds: seconds(config.operation_delay_ns) },
    co_sign: config.co_sign_threshold === null || config.co_signer_role === null ? null : { above: config.co_sign_threshold, role: config.co_signer_role },
    velocity: config.velocity ? { limit: config.velocity.limit, window_seconds: seconds(config.velocity.window_ns) } : null,
    evm_fees: {
      gas_limit: config.gas_limit,
      max_fee_per_gas: config.max_fee_per_gas,
      max_priority_fee_per_gas: config.max_priority_fee_per_gas,
      max_total_fee: config.max_total_fee,
    },
    allowances: allowances.filter((allowance): allowance is NonNullable<typeof allowance> => allowance !== null),
  };
}

/** Roles read from each account's vault on NEAR. */
export class ChainRoles implements RoleDirectory {
  constructor(
    private readonly db: PrismaClient,
    private readonly view: VaultView,
  ) {}

  private async vault(organizationId: string, accountId: string) {
    const row = await this.db.treasury.findFirst({ where: { id: accountId, organizationId }, select: { vaultAccountId: true } });
    return row?.vaultAccountId ?? null;
  }

  private async read<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // NEAR could not be read: say so rather than show part of the roles.
      throw new ApiError(503, "unavailable", "The account's vault could not be read on chain; retry");
    }
  }

  async list(organizationId: string, accountId: string) {
    const vault = await this.vault(organizationId, accountId);
    if (!vault) return null;
    return this.read(async () => {
      const roles = candidates(await executedChanges(this.view, vault));
      const views = await Promise.all([...roles.keys()].sort().map((name) => readRole(this.view, vault, name, roles.get(name)!)));
      return views.filter((role): role is RoleView => role !== null);
    });
  }

  async get(organizationId: string, accountId: string, role: string) {
    const vault = await this.vault(organizationId, accountId);
    if (!vault) return "no_account" as const;
    return this.read(async () => {
      const members = candidates(await executedChanges(this.view, vault)).get(role) ?? new Set<string>();
      return readRole(this.view, vault, role, members);
    });
  }
}
