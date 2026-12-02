import { randomBytes } from "node:crypto";
import { canonicalSigner, evmSignature, passkeySignature, signerKind, signerProofChallenge, signRequest, verifyApproval, fromBase64 as bytesOfBase64, type Approval, type SignRequest } from "@euthyna/sdk/owner-actions";

import type { PrismaClient } from "@euthyna/db";
import { MemoryQuota, type Quota } from "../quota.js";
import { PROPOSAL_MARKER, proposalArgs, type RuleChange, type VaultCall } from "@euthyna/sdk/roles";
import { verifySignature } from "@near-wallet-selector/core";
import { getAddress } from "viem";
import { z } from "zod";

import { ChequeError, decodeDelegate, type DecodedDelegate } from "../market/cheque.js";
import { ApiError } from "./errors.js";
import { candidates, executedChanges, heldRoles, liveRoleNames } from "./roles.js";

/**
 * Owner actions (`Action` in api/openapi.yaml): what only an account's owners
 * decide, such as its roles and who holds them.
 *
 * An account's owner is its DAO (Sputnik v2) on NEAR. Euthyna prepares one
 * proposal to the vault; each owner signs, with its own NEAR key, a NEP-366
 * delegate action that proposes it (the first) or votes for it (the others),
 * and Euthyna relays it, paying the gas. Euthyna holds no owner key and never
 * votes: the DAO counts the owners' votes and runs the proposal, the vault
 * queues the change behind its rule delay, under the council's veto.
 *
 * What a delegate must say is fixed here (sender, receiver, every action,
 * its arguments, gas and deposit) and checked before Euthyna pays to relay it;
 * NEAR then checks the key, the nonce and the signature again.
 */

// ---------------------------------------------------------------------------
// What the owners decide: the vault's rule changes
// ---------------------------------------------------------------------------

/** The vault's own reserved role, held by the DAO. */
const DAO_ROLE = "__dao__";
const MAX_DAYS = 90;
const NS_PER_SECOND = 1_000_000_000n;
const seconds = z.number().int().min(0).max(MAX_DAYS * 86_400);
const amount = z.string().regex(/^\d{1,39}$/);
const hexBytes = (bytes: number) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`));
const network = z.string().regex(/^eip155:[1-9]\d{0,15}$/);
const solanaAddress = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const nearAccount = z.string().regex(/^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/);

export const roleNameSchema = z.string().regex(/^[a-z0-9_-]{1,64}$/).refine((name) => name !== DAO_ROLE);

/** A role to write: `RoleWrite`, the vault's role field for field, as `RoleView` reads it. */
export const roleWriteSchema = z.strictObject({
  enabled: z.boolean().default(true),
  evm: z.array(z.strictObject({
    network,
    target: hexBytes(20),
    function: hexBytes(4).nullable().default(null),
    allow_value: z.boolean().default(false),
    conditions: z.array(z.strictObject({
      parent: z.number().int().min(0).max(65_535),
      paramType: z.number().int().min(0).max(255),
      operator: z.number().int().min(0).max(255),
      compValue: z.string().regex(/^0x([0-9a-fA-F]{2}){0,4096}$/),
    })).max(64),
  })).max(32),
  solana: z.array(z.strictObject({
    asset: z.union([z.literal("SOL"), solanaAddress]),
    recipients: z.array(solanaAddress).max(32),
    allowance: hexBytes(32),
  })).max(16).default([]),
  near: z.array(z.strictObject({
    token: nearAccount,
    receivers: z.array(nearAccount).max(32),
    allowance: hexBytes(32),
    min_per_transfer: amount,
    max_per_transfer: amount,
  })).max(16).default([]),
  delay: z.strictObject({ above: amount, seconds }).nullable().default(null),
  co_sign: z.strictObject({ above: amount, role: roleNameSchema }).nullable().default(null),
  velocity: z.strictObject({ limit: amount, window_seconds: seconds }).nullable().default(null),
  evm_fees: z.strictObject({ gas_limit: amount, max_fee_per_gas: amount, max_priority_fee_per_gas: amount, max_total_fee: amount }),
  allowances: z.array(z.strictObject({
    key: hexBytes(32),
    balance: amount,
    refill: amount,
    max_refill: amount,
    period_seconds: seconds,
  })).max(5).default([]),
});
export type RoleWrite = z.infer<typeof roleWriteSchema>;

export const payeeSchema = z.strictObject({
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  label: z.string().min(1).max(64).regex(/^[\x20-\x7e]+$/),
});

/** The list of payees agents may pay, on the vault, the same on every EVM network. */
export const PAYEE_LIST = "suppliers";

export const membershipGrantSchema = z.strictObject({
  starts_at: z.iso.datetime().nullable().default(null),
  ends_at: z.iso.datetime().nullable().default(null),
  max_uses: z.number().int().min(1).max(1_000_000).nullable().default(null),
});

const bytes = (hex: string) => Array.from(Buffer.from(hex.slice(2), "hex"));
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function fromBase58(text: string): number[] {
  let value = 0n;
  for (const char of text) value = value * 58n + BigInt(BASE58.indexOf(char));
  const out: number[] = [];
  while (value > 0n) {
    out.unshift(Number(value & 0xffn));
    value >>= 8n;
  }
  for (const char of text) {
    if (char !== "1") break;
    out.unshift(0);
  }
  if (out.length !== 32) throw new ApiError(400, "invalid_request", `Not a Solana address: ${text}`);
  return out;
}
const ns = (secondsValue: number) => Number(BigInt(secondsValue) * NS_PER_SECOND);

/** The vault's rule changes that make `name` exactly `role`. */
export function roleChanges(name: string, role: RoleWrite): RuleChange[] {
  return [
    {
      SetRole: {
        role: name,
        config: {
          guard_required: false,
          enabled: role.enabled,
          permissions: role.evm.map((permission) => ({
            chain_id: Number(permission.network.slice("eip155:".length)),
            target: bytes(permission.target),
            selector: permission.function === null ? null : bytes(permission.function),
            conditions: permission.conditions.map((condition) => ({ ...condition, compValue: condition.compValue.toLowerCase() })),
            allow_value: permission.allow_value,
          })) as never,
          operation_delay_threshold: role.delay?.above ?? null,
          operation_delay_ns: role.delay ? ns(role.delay.seconds) : 0,
          co_sign_threshold: role.co_sign?.above ?? null,
          co_signer_role: role.co_sign?.role ?? null,
          velocity: role.velocity ? { limit: role.velocity.limit, window_ns: ns(role.velocity.window_seconds) } : null,
          ...role.evm_fees,
        },
      },
    },
    // A role written whole: its Solana and NEAR rights are replaced too, emptied when none are given.
    {
      SetSolanaPermissions: {
        role: name,
        permissions: role.solana.map((permission) => ({
          asset: permission.asset === "SOL" ? "Sol" : { Spl: { mint: fromBase58(permission.asset) } },
          recipients: permission.recipients.map(fromBase58),
          allowance: bytes(permission.allowance),
        })) as never,
      },
    },
    {
      SetNearPermissions: {
        role: name,
        permissions: role.near.map((permission) => ({ ...permission, allowance: bytes(permission.allowance) })) as never,
      },
    },
    ...role.allowances.map((allowance): RuleChange => ({
      SetAllowance: {
        key: bytes(allowance.key),
        balance: allowance.balance,
        refill: allowance.refill,
        max_refill: allowance.max_refill,
        period_ns: ns(allowance.period_seconds),
      },
    })),
  ];
}

export function grantChanges(role: string, member: string, grant: z.infer<typeof membershipGrantSchema>): RuleChange[] {
  const at = (iso: string | null) => (iso === null ? null : (BigInt(Date.parse(iso)) * 1_000_000n).toString());
  const startsAt = at(grant.starts_at) ?? "0";
  const endsAt = at(grant.ends_at);
  if (endsAt !== null && BigInt(endsAt) <= BigInt(startsAt)) throw new ApiError(400, "invalid_request", "ends_at must be after starts_at");
  return [{ GrantMembership: { role, member, kind: "Agent", starts_at_ns: startsAt, ends_at_ns: endsAt, max_uses: grant.max_uses } }];
}

// ---------------------------------------------------------------------------
// The DAO
// ---------------------------------------------------------------------------

type VotePolicy = { weight_kind: string; quorum: string; threshold: string | [number, number] };
export type DaoPolicy = {
  roles: { name: string; kind: unknown; permissions: string[]; vote_policy: Record<string, VotePolicy> }[];
  default_vote_policy: VotePolicy;
  proposal_bond: string;
  proposal_period: string;
};
export type DaoProposal = {
  id: number;
  proposer: string;
  kind: unknown;
  status: string;
  votes: Record<string, string>;
  submission_time: string;
};

/** The owners: the group members of the DAO who may propose and approve a call to the vault. */
export function owners(policy: DaoPolicy): { members: string[]; threshold: number } {
  const may = (permissions: string[], what: string) => permissions.some((permission) => ["*:*", `*:${what}`, `call:*`, `call:${what}`].includes(permission));
  let threshold = 0;
  const members = new Set<string>();
  for (const role of policy.roles) {
    const group = (role.kind as { Group?: string[] } | null)?.Group;
    if (!group || !may(role.permissions, "VoteApprove") || !may(role.permissions, "AddProposal")) continue;
    for (const member of group) members.add(member);
    const vote = role.vote_policy.call ?? policy.default_vote_policy;
    if (vote.weight_kind !== "RoleWeight") continue;
    // As Sputnik counts a role's threshold: a weight, or a ratio of the group plus one, at most the group.
    const needed = Array.isArray(vote.threshold)
      ? Math.min(Math.floor((vote.threshold[0] * group.length) / vote.threshold[1]) + 1, group.length)
      : Math.min(Number(vote.threshold), group.length);
    threshold = threshold === 0 ? needed : Math.min(threshold, needed);
  }
  return { members: [...members].sort(), threshold };
}

export interface OwnerChain {
  view<T>(account: string, method: string, args: Record<string, unknown>, finality?: "final" | "optimistic"): Promise<T>;
  accessKey(accountId: string, publicKey: string): Promise<{ nonce: bigint; permission: "FullAccess" | { FunctionCall: { receiver_id: string; method_names: string[] } } } | null>;
  blockHeight(): Promise<bigint>;
  /** Relays a signed delegate in a transaction Euthyna signs and pays; the transaction's hash and whether every receipt succeeded. */
  relay(senderId: string, signedDelegate: string): Promise<{ hash: string; failure: string | null }>;
  /** Sends the owners' approvals to a multisig vault (`owner_act`), Euthyna paying the gas. */
  act(vault: string, args: Record<string, unknown>): Promise<{ hash: string; failure: string | null }>;
  /** Any call Euthyna relays and pays for (guardians' approvals). */
  call(receiver: string, method: string, args: Record<string, unknown>): Promise<{ hash: string; failure: string | null }>;
  /** The email-recovery contract that approves for mailbox guardians, if any. */
  emailRecovery: string | null;
}

// ---------------------------------------------------------------------------
// A vault that is its own multisig (contracts/vault/src/owners.rs)
// ---------------------------------------------------------------------------

/** What the owners of a multisig vault approve, as the vault reads it. */
export type MultisigAction =
  | { Calls: { calls: { method: string; args: string; gas_tgas: number }[] } }
  | { SetOwners: { owners: { owners: string[]; threshold: number } } }
  | { SetOwnerDelay: { seconds: string } }
  | { SetRecovery: { recovery: RecoverySettings | null } }
  | "CancelRecovery"
  | { SetOwnersWithAgents: { owners: VaultOwners; agents: { agents: string[]; agents_alone: boolean } } };
/** As the vault counts: one owner suspends members at once, the threshold decides the rest. */
/** What one owner may do alone, as the vault decides (`owners.rs`): take powers away. */
const ONE_OWNER_METHODS = ["suspend_member", "revoke_typed_data", "co_sign_held", "co_sign"];

export function requiredApprovals(action: MultisigAction, threshold: number): number {
  if (typeof action === "object" && "Calls" in action && action.Calls.calls.length > 0 && action.Calls.calls.every((call) => ONE_OWNER_METHODS.includes(call.method))) return 1;
  return threshold;
}
export type Guardian = { Key: { public_key: string } } | { Email: { contract: string; identity: string } };
export type RecoverySettings = { guardians: Guardian[]; threshold: number; delay_seconds: string };
export type MultisigProposal = {
  multisig: { action_id: string; expires_at_ns: string; action: MultisigAction; approvals: StoredApproval[] };
};
type VaultOwners = { owners: string[]; threshold: number };
/** An owner's approval as kept until relayed; the message is the multisig message unless kept (a passkey: none). */
export type StoredApproval = { public_key: string; signature: string; message?: string; authenticator_data?: string; client_data_json?: string };
/** A signature as a wallet returns it: base64 (NEAR, Solana, a passkey's raw or DER signature) or 0x hex (EVM). */
export type SignedApproval = { signature: string; authenticator_data?: string | undefined; client_data_json?: string | undefined };

/** The approval the vault reads, from what `signer`'s wallet returned. */
export function approvalOf(signer: string, message: string, signed: SignedApproval): Approval {
  const kind = signerKind(signer);
  if (kind === "evm") {
    return { public_key: signer, message, signature: evmSignature(signed.signature.startsWith("0x") ? signed.signature : `0x${Buffer.from(signed.signature, "base64").toString("hex")}`) };
  }
  if (kind === "passkey") {
    if (!signed.authenticator_data || !signed.client_data_json) throw new ApiError(400, "invalid_signature", "A passkey's approval carries its authenticator_data and client_data_json");
    return { public_key: signer, message: "", signature: passkeySignature(bytesOfBase64(signed.signature)), authenticator_data: signed.authenticator_data, client_data_json: signed.client_data_json };
  }
  return { public_key: signer, message, signature: signed.signature };
}

/** A signer string in its canonical form, or a 400. */
export function signerOrFail(text: string, what = "signer"): string {
  try {
    return canonicalSigner(text);
  } catch {
    throw new ApiError(400, "invalid_request", `${what}: ed25519:<base58>, evm:0x<40 hex>, solana:<base58> or passkey:<rp id>:<base64url key>`);
  }
}

/** An account whose vault is its own multisig: no DAO, its owners are keys held by the vault. */
/** When agents alone reach the threshold, owner changes wait at least this long (the vault's rule). */
export const AGENTS_ALONE_MIN_DELAY_SECONDS = 72 * 3_600;

export const isMultisig = (treasury: { daoAccountId: string; vaultAccountId: string; ownedByVault?: boolean }) =>
  treasury.daoAccountId === treasury.vaultAccountId || treasury.ownedByVault === true;

const isMultisigRow = (row: { proposal: unknown }) => Boolean(row.proposal && typeof row.proposal === "object" && "multisig" in row.proposal);

/** The NEP-413 message an owner's wallet shows; its nonce is the action's challenge, which the vault checks. */
export const multisigMessage = (summary: string, vault: string, actionId: string) =>
  `Euthyna: approve "${summary.slice(0, 300)}" on ${vault} (action ${actionId.slice(0, 16)})`;

/** The vault calls of an action, as owner_act runs them. */
export function multisigCalls(vault: string, summary: string, calls: VaultCall[]): MultisigAction {
  const kind = proposalArgs(vault, summary, calls).proposal.kind as { FunctionCall: { actions: { method_name: string; args: string; gas: string }[] } };
  return { Calls: { calls: kind.FunctionCall.actions.map((call) => ({ method: call.method_name, args: call.args, gas_tgas: Number(BigInt(call.gas) / 1_000_000_000_000n) })) } };
}

/** Gas each delegate's call takes; the proposer's two fit in one relayed transaction. */
const PROPOSE_GAS = 20_000_000_000_000n;
const VOTE_GAS = 250_000_000_000_000n;
const SUSPEND_GAS = 20_000_000_000_000n;
export const SUSPEND = "agent.suspend";
/** A suspension the DAO-era council signs (`suspend_member`); a multisig vault's is an owner action like any. */
const councilSuspension = (row: { kind: string; proposal: unknown }) => row.kind === SUSPEND && typeof row.proposal === "object" && row.proposal !== null && "suspend" in row.proposal;
/** At most this many roles in one suspension: one relayed transaction. */
const MAX_SUSPEND_ROLES = 10;
const MAX_OWNERS = 20;
export const OWNER_PROOF_RECIPIENT = "api.euthyna.io";
/** What a new owner signs (NEP-413) to show it holds its account, for this account only. */
/** A queued change's id, from hex, as the vault reads it. */
const queueBytes = (hex: string) => {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new ApiError(400, "invalid_request", "queue_id: 32 bytes, hex");
  return Array.from(Buffer.from(hex, "hex"));
};

/** What a guardian's wallet shows with the recovery's challenge. */
export const recoveryMessage = (accountId: string, challenge: string) => `Euthyna: recover the account ${accountId} (${challenge.slice(0, 16)})`;

export const ownerProofMessage = (owner: string, accountId: string) => `Add ${owner} as an owner of the Euthyna account ${accountId}`;
/** What each owner signs (NEP-413) so that its key becomes an owner when the vault becomes its own multisig. */
export const multisigProofMessage = (owner: string, accountId: string) => `Make ${owner}'s key an owner of the Euthyna account ${accountId}`;
export const MOVE = "account.multisig";
/** How long an action waits for its proposal before it expires. */
const ACTION_DAYS = 7;
/** Relayed transactions Euthyna pays per organization per day. */
const RELAYS_PER_DAY = 200;

export type ActionCall = { method_name: string; args: unknown; gas: string; deposit: string };

/** What an owner signs: the proposer's [add_proposal, act_proposal], or a voter's [act_proposal]. */
export function expectedCalls(proposal: { proposal: { kind: unknown } }, bond: string, propose: boolean, proposalId: number): ActionCall[] {
  const vote: ActionCall = {
    method_name: "act_proposal",
    args: { id: proposalId, action: "VoteApprove", proposal: proposal.proposal.kind },
    gas: VOTE_GAS.toString(),
    deposit: "0",
  };
  return propose
    ? [{ method_name: "add_proposal", args: proposal, gas: PROPOSE_GAS.toString(), deposit: bond }, vote]
    : [vote];
}

/** JSON with sorted keys, to compare what was signed with what was asked. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Why a delegate is not what `expected` asks for, or null when it is. */
export function delegateMismatch(delegate: DecodedDelegate, dao: string, owner: string, expected: ActionCall[]): string | null {
  if (!delegate.signatureValid) return "the signature does not match the delegate";
  if (delegate.senderId !== owner) return `the delegate is from ${delegate.senderId}, not ${owner}`;
  if (delegate.receiverId !== dao) return `the delegate must call ${dao}`;
  if (delegate.actions.length !== expected.length) return `the delegate must have ${expected.length} action(s)`;
  for (const [index, call] of expected.entries()) {
    const signed = delegate.actions[index]!;
    if ("other" in signed) return `action ${index + 1} must be a function call`;
    if (signed.methodName !== call.method_name) return `action ${index + 1} must call ${call.method_name}`;
    let args: unknown;
    try {
      args = JSON.parse(signed.argsText ?? "");
    } catch {
      return `action ${index + 1}: arguments are not JSON`;
    }
    if (canonical(args) !== canonical(call.args)) return `action ${index + 1}: arguments differ from the action's`;
    if (signed.gas !== BigInt(call.gas)) return `action ${index + 1}: gas must be ${call.gas}`;
    if (signed.deposit !== BigInt(call.deposit)) return `action ${index + 1}: deposit must be ${call.deposit}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export interface ActionView {
  id: string;
  account_id: string;
  kind: string;
  summary: string;
  status: "awaiting_signatures" | "relayed" | "executed" | "failed" | "expired";
  threshold: number;
  /** The owners' multisig. */
  multisig: string;
  proposal_id: number | null;
  /**
   * What each owner who has not signed yet signs: a delegate to the multisig, or, when the vault
   * is its own multisig, the action's challenge in its wallet's form: a NEP-413 message (NEAR),
   * EIP-712 typed data (EVM), a text (Solana) or a WebAuthn request (passkey).
   */
  payloads: Array<
    | { owner_id: string; kind: "delegate"; receiver_id: string; actions: ActionCall[] }
    | ({ owner_id: string } & SignRequest)
  >;
  signatures: { owner_id: string; at: string | null }[];
  rule_change: { state: "queued" | "executed" | "vetoed" | "expired"; execute_after: string } | null;
  transactions: string[];
  failure: string | null;
  /**
   * When the vault is its own multisig: the action in clear, as the vault will run it. An owner
   * computes its challenge from it (the SDK's checkOwnerPayload) before signing the payload.
   */
  /**
   * `text`: the vault's own text for the action (audit A-04), what each wallet shows and every
   * signature covers; absent for a vault older than it. Show it as it is.
   */
  owner_action: { vault: string; action_id: string; expires_at_ns: string; action: MultisigAction; text?: string } | null;
  created_at: string;
  expires_at: string;
}

type ActionRow = {
  id: string;
  organizationId: string;
  treasuryId: string;
  kind: string;
  summary: string;
  proposal: unknown;
  proposalId: number | null;
  transactions: string[];
  failure: string | null;
  createdAt: Date;
  expiresAt: Date;
};
type Treasury = { id: string; daoAccountId: string; vaultAccountId: string; ownedByVault?: boolean };
type QueuedRule = { change: unknown; state: string; proposed_by: string; queued_at_ns: string; execute_after_ns: string };

const PROPOSAL_STATES: Record<string, ActionView["status"]> = {
  InProgress: "awaiting_signatures",
  Approved: "executed",
  Rejected: "failed",
  Removed: "failed",
  Failed: "failed",
  Moved: "failed",
  Expired: "expired",
};

export class OwnerActions {
  /** Mailbox guardians proved by email (recovery/inbound.ts), when this server receives them. */
  /** Fees for the transactions of a hard revocation (vault version 14), by chain; null: soft only. */
  evmFees: ((chainId: number) => Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>) | null = null;
  mailboxes: { guardianOf(vault: string): { identity: string; domain: string; proved_at: string } | null; guardianInstructions(vault: string): { to: string; subject: string } } | null = null;

  constructor(
    private readonly db: PrismaClient,
    private readonly chain: OwnerChain,
    private readonly now: () => Date = () => new Date(),
    /** Told of each relayed signature, so that the vault's queued changes are applied when due. */
    private readonly onRelayed: (vaultAccountId: string) => void = () => {},
    /** Where the day's relays are counted: PostgreSQL in production (A-12). */
    private readonly quota: Quota = new MemoryQuota(now),
  ) {}

  private async treasury(organizationId: string, accountId: string): Promise<Treasury | null> {
    return this.db.treasury.findFirst({ where: { id: accountId, organizationId }, select: { id: true, daoAccountId: true, vaultAccountId: true, ownedByVault: true } });
  }

  /** The NEAR account of one of the organization's agents on this account's vault. */
  async agentAccount(organizationId: string, accountId: string, agentId: string): Promise<string | null> {
    const treasury = await this.treasury(organizationId, accountId);
    if (!treasury) return null;
    const agent = await this.db.agent.findFirst({ where: { id: agentId, organizationId, vaultAccountId: treasury.vaultAccountId }, select: { nearAccountId: true } });
    return agent?.nearAccountId ?? null;
  }

  /**
   * A decision for the owners: rule changes to the vault, a change to the DAO itself, or (for the
   * vault's council, at once) a suspension.
   */
  async create(input: {
    organizationId: string;
    accountId: string;
    kind: string;
    summary: string;
    keyId: string;
    changes?: RuleChange[];
    /** Owner calls to the vault other than rule changes (a wallet request). */
    calls?: VaultCall[];
    daoKind?: unknown;
    /** A multisig vault's own action (its owners and threshold). */
    multisig?: MultisigAction;
    suspend?: { member: string; roles: string[] };
  }): Promise<ActionView | null> {
    const treasury = await this.treasury(input.organizationId, input.accountId);
    if (!treasury) return null;
    let proposal: unknown;
    if (isMultisig(treasury) && !input.suspend) {
      proposal = this.multisigProposal(treasury, input.summary, input);
    } else if (input.changes) {
      const calls: VaultCall[] = input.changes.map((change) => ({ method: "queue_rule_change", change }));
      proposal = proposalArgs(treasury.vaultAccountId, input.summary, calls);
    } else if (input.calls) {
      proposal = proposalArgs(treasury.vaultAccountId, input.summary, input.calls);
    } else if (input.daoKind) {
      proposal = { proposal: { description: `${PROPOSAL_MARKER} ${input.summary}`, kind: input.daoKind } };
    } else if (input.suspend) {
      proposal = { suspend: input.suspend };
    } else {
      throw new Error("an action needs changes, a DAO change or a suspension");
    }
    const row = await this.db.ownerAction.create({
      data: {
        organizationId: input.organizationId,
        treasuryId: treasury.id,
        kind: input.kind,
        summary: input.summary,
        proposal: proposal as object,
        createdByKeyId: input.keyId,
        expiresAt: new Date(this.now().getTime() + ACTION_DAYS * 86_400_000),
      },
    });
    return this.view(row as ActionRow, treasury);
  }

  /**
   * The account's latest actions, newest first, as `get` reads each: what waits for the owners'
   * signatures and what they decided lately. An action whose state cannot be read now is left out
   * of the page rather than shown with a guessed state.
   */
  async list(organizationId: string, accountId: string, limit = 20): Promise<{ data: ActionView[]; unreadable: number } | null> {
    const treasury = await this.treasury(organizationId, accountId);
    if (!treasury) return null;
    const rows = await this.db.ownerAction.findMany({ where: { organizationId, treasuryId: treasury.id }, orderBy: { createdAt: "desc" }, take: limit });
    const data: ActionView[] = [];
    let unreadable = 0;
    for (const row of rows) {
      try {
        data.push(await this.view(row as ActionRow, treasury));
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) throw error;
        unreadable += 1;
      }
    }
    return { data, unreadable };
  }

  /**
   * Records an action without reading the chain: for an account still being created. With
   * `signed`, the owners already approved it at creation (one signature each, which was also their
   * proof): it is kept as they signed it, and `relaySigned` sends it once the vault exists.
   */
  async prepare(input: { organizationId: string; accountId: string; keyId: string; kind: string; summary: string; calls: VaultCall[]; signed?: MultisigProposal["multisig"] }): Promise<string | null> {
    const treasury = await this.treasury(input.organizationId, input.accountId);
    if (!treasury) return null;
    if (input.signed && !isMultisig(treasury)) throw new ApiError(409, "owners_unsupported", "Only a vault that is its own multisig takes its owners' approvals at creation");
    const row = await this.db.ownerAction.create({
      data: {
        organizationId: input.organizationId,
        treasuryId: treasury.id,
        kind: input.kind,
        summary: input.summary,
        proposal: (input.signed
          ? { multisig: input.signed }
          : isMultisig(treasury)
            ? this.multisigProposal(treasury, input.summary, { calls: input.calls })
            : proposalArgs(treasury.vaultAccountId, input.summary, input.calls)) as object,
        createdByKeyId: input.keyId,
        expiresAt: input.signed ? new Date(Number(BigInt(input.signed.expires_at_ns) / 1_000_000n)) : new Date(this.now().getTime() + ACTION_DAYS * 86_400_000),
      },
    });
    return row.id;
  }

  /**
   * Sends an action the owners approved at creation to its vault (`owner_act`), which checks every
   * signature again and runs it once. Run once the vault exists; a used action is done.
   */
  async relaySigned(organizationId: string, id: string): Promise<{ hash: string; failure: string | null }> {
    const row = (await this.db.ownerAction.findFirst({ where: { id, organizationId } })) as ActionRow | null;
    const treasury = row ? await this.treasury(organizationId, row.treasuryId) : null;
    if (!row || !treasury || !isMultisig(treasury)) throw new ApiError(404, "not_found", "No such action");
    const { multisig } = row.proposal as MultisigProposal;
    const { message } = await this.read(() => this.actionMessage(treasury.vaultAccountId, row.summary, multisig));
    const outcome = await this.chain.act(treasury.vaultAccountId, {
      action_id: multisig.action_id,
      expires_at_ns: multisig.expires_at_ns,
      action: multisig.action,
      approvals: multisig.approvals.map((approval) => ({ ...approval, message: approval.message ?? message })),
    });
    const failure = outcome.failure === "ERR_ACTION_USED" ? null : outcome.failure;
    await this.db.ownerAction.update({ where: { id: row.id }, data: { transactions: { push: outcome.hash }, failure } });
    if (!failure) this.onRelayed(treasury.vaultAccountId);
    return { hash: outcome.hash, failure };
  }

  async get(organizationId: string, id: string): Promise<ActionView | null> {
    const row = await this.db.ownerAction.findFirst({ where: { id, organizationId } });
    if (!row) return null;
    const treasury = await this.db.treasury.findFirst({ where: { id: row.treasuryId }, select: { id: true, daoAccountId: true, vaultAccountId: true, ownedByVault: true } });
    if (!treasury) return null;
    return this.view(row as ActionRow, treasury);
  }

  private async read<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // The cause stays in the server's log (a chain read's error: no key, no personal data).
      console.error(JSON.stringify({ event: "owner_actions.read_failed", error: String(error).slice(0, 500) }));
      throw new ApiError(503, "unavailable", "The account's owners could not be read on chain; retry");
    }
  }

  private async view(row: ActionRow, treasury: Treasury): Promise<ActionView> {
    const state = await this.db.treasury.findFirst({ where: { id: treasury.id }, select: { status: true } });
    if (state?.status === "creating") throw new ApiError(409, "account_creating", "The account is still being created; retry in a minute");
    if (state?.status === "failed") throw new ApiError(409, "account_failed", "The account could not be created");
    if (councilSuspension(row)) return this.suspensionView(row, treasury);
    // By how it was made: an action the DAO decided stays the DAO's after a move to the multisig.
    if (isMultisigRow(row)) return this.multisigView(row, treasury);
    return this.read(async () => {
      const policy = await this.chain.view<DaoPolicy>(treasury.daoAccountId, "get_policy", {});
      const { members, threshold } = owners(policy);
      const proposal = row.proposal as { proposal: { kind: unknown } };
      const now = this.now();
      let status: ActionView["status"] = now > row.expiresAt ? "expired" : "awaiting_signatures";
      let votes: Record<string, string> = {};
      let payloads: ActionView["payloads"] = [];
      let ruleChange: ActionView["rule_change"] = null;
      if (row.proposalId !== null) {
        // At the head: a proposal or vote just relayed is not final yet.
        const onChain = await this.chain.view<DaoProposal>(treasury.daoAccountId, "get_proposal", { id: row.proposalId }, "optimistic");
        votes = onChain.votes;
        status = PROPOSAL_STATES[onChain.status] ?? "failed";
        const deadline = BigInt(onChain.submission_time) + BigInt(policy.proposal_period);
        if (status === "awaiting_signatures" && BigInt(now.getTime()) * 1_000_000n > deadline) status = "expired";
        if (status === "executed") ruleChange = await this.ruleChange(treasury, row);
        // The DAO handed the vault over: from now on the vault is the account's multisig.
        if (status === "executed" && row.kind === MOVE) {
          const owners = await this.chain.view<VaultOwners | null>(treasury.vaultAccountId, "get_owners", {}, "optimistic").catch(() => null);
          const owner = await this.chain.view<string>(treasury.vaultAccountId, "owner_id", {}, "optimistic").catch(() => null);
          if (owners && owner === treasury.vaultAccountId) await this.db.treasury.update({ where: { id: treasury.id }, data: { ownedByVault: true } });
        }
        if (status === "awaiting_signatures") {
          payloads = members.filter((member) => !votes[member]).map((member) => this.payload(treasury, member, expectedCalls(proposal, policy.proposal_bond, false, row.proposalId!)));
        }
      } else if (status === "awaiting_signatures") {
        // The proposal will take the DAO's next id: read at the head, as the relay will meet it.
        const next = await this.chain.view<number>(treasury.daoAccountId, "get_last_proposal_id", {}, "optimistic");
        payloads = members.map((member) => this.payload(treasury, member, expectedCalls(proposal, policy.proposal_bond, true, next)));
      }
      return {
        id: row.id,
        account_id: row.treasuryId,
        kind: row.kind,
        summary: row.summary,
        status,
        threshold,
        multisig: treasury.daoAccountId,
        proposal_id: row.proposalId,
        payloads,
        signatures: Object.entries(votes)
          .filter(([member, vote]) => vote === "Approve" && members.includes(member))
          .map(([owner_id]) => ({ owner_id, at: null })),
        rule_change: ruleChange,
        transactions: row.transactions,
        failure: row.failure,
        owner_action: null,
        created_at: row.createdAt.toISOString(),
        expires_at: row.expiresAt.toISOString(),
      };
    });
  }

  private payload(treasury: Treasury, owner: string, actions: ActionCall[], receiver = treasury.daoAccountId) {
    return { owner_id: owner, kind: "delegate" as const, receiver_id: receiver, actions };
  }

  private multisigProposal(treasury: Treasury, summary: string, input: { changes?: RuleChange[]; calls?: VaultCall[]; multisig?: MultisigAction; daoKind?: unknown }): MultisigProposal {
    const vault = treasury.vaultAccountId;
    let action: MultisigAction;
    if (input.multisig) action = input.multisig;
    else if (input.changes) action = multisigCalls(vault, summary, input.changes.map((change): VaultCall => ({ method: "queue_rule_change", change })));
    else if (input.calls) action = multisigCalls(vault, summary, input.calls);
    else throw new ApiError(409, "owners_unsupported", "This account's owners are its vault's: this change is not one of theirs");
    const expires = BigInt(this.now().getTime() + ACTION_DAYS * 86_400_000) * 1_000_000n;
    return { multisig: { action_id: randomBytes(32).toString("hex"), expires_at_ns: expires.toString(), action, approvals: [] } };
  }

  /**
   * What the owners' wallets show for an action: the vault's own text (audit A-04), which its
   * signatures must cover, or, for a vault older than it (no `owner_action_text`), Euthyna's message.
   */
  private async actionMessage(vault: string, summary: string, multisig: { action_id: string; expires_at_ns: string; action: MultisigAction }): Promise<{ message: string; text: string | null }> {
    let text: string | null;
    try {
      text = await this.chain.view<string>(vault, "owner_action_text", { action_id: multisig.action_id, expires_at_ns: multisig.expires_at_ns, action: multisig.action }, "optimistic");
    } catch (error) {
      if (!/MethodNotFound|MethodResolveError/.test(String(error))) throw error;
      text = null;
    }
    return { message: text ?? multisigMessage(summary, vault, multisig.action_id), text };
  }

  /** Whether the vault's owners may call `suspend_member` (the version with EIP-712 messages has it). */
  /**
   * Version 14: the hard revocation's fees, on each chain where the agent still holds signatures
   * (the vault writes `invalidateOrder` and `lockdown` itself). Nothing when a chain's fees cannot
   * be read: the soft revocation still runs.
   */
  private async revocationFees(vault: string, member: string): Promise<{ fees?: Array<{ chainId: number; maxFeePerGas: string; maxPriorityFeePerGas: string }> }> {
    if (!this.evmFees) return {};
    const v14 = await this.chain.view(vault, "get_typed_data_app_data", { role: "-" }, "optimistic").then(() => true, () => false);
    if (!v14) return {};
    const live = await this.chain.view<Array<{ op_id: number[] }>>(vault, "get_live_typed_data", { member }, "optimistic").catch(() => []);
    const chains = new Set<number>();
    for (const item of live) {
      const op = await this.chain.view<{ intent: Record<string, { chain_id?: number }> } | null>(vault, "get_typed_data_operation", { op_id: item.op_id }, "optimistic").catch(() => null);
      const chainId = op ? Object.values(op.intent)[0]?.chain_id : undefined;
      if (chainId) chains.add(chainId);
    }
    const fees: Array<{ chainId: number; maxFeePerGas: string; maxPriorityFeePerGas: string }> = [];
    for (const chainId of chains) {
      const fee = await this.evmFees(chainId).catch(() => null);
      if (fee) fees.push({ chainId, maxFeePerGas: fee.maxFeePerGas.toString(), maxPriorityFeePerGas: fee.maxPriorityFeePerGas.toString() });
    }
    return fees.length ? { fees } : {};
  }

  private async supportsRevocation(vault: string): Promise<boolean> {
    return await this.chain.view(vault, "list_typed_cancellations", {}, "optimistic").then(() => true, (error: unknown) => {
      if (/MethodNotFound|MethodResolveError/.test(String(error))) return false;
      throw error;
    });
  }

  private async supportsImmediateSuspension(vault: string): Promise<boolean> {
    return await this.chain.view(vault, "list_owner_typed_data", { limit: 1 }, "optimistic").then(() => true, (error: unknown) => {
      if (/MethodNotFound|MethodResolveError/.test(String(error))) return false;
      throw error;
    });
  }

  private async vaultOwners(vault: string): Promise<VaultOwners> {
    const owners = await this.chain.view<VaultOwners | null>(vault, "get_owners", {}, "optimistic");
    if (!owners) throw new ApiError(409, "owners_unsupported", "This vault holds no owners");
    return owners;
  }

  private async multisigView(row: ActionRow, treasury: Treasury): Promise<ActionView> {
    const { multisig } = row.proposal as MultisigProposal;
    const vault = treasury.vaultAccountId;
    return this.read(async () => {
      const [owners, used, shown] = await Promise.all([
        this.vaultOwners(vault),
        this.chain.view<boolean>(vault, "is_owner_action_used", { action_id: multisig.action_id }, "optimistic"),
        this.actionMessage(vault, row.summary, multisig),
      ]);
      const signed = multisig.approvals.map((approval) => approval.public_key).filter((key) => owners.owners.includes(key));
      const status: ActionView["status"] = used ? "executed" : BigInt(this.now().getTime()) * 1_000_000n >= BigInt(multisig.expires_at_ns) ? "expired" : "awaiting_signatures";
      let payloads: ActionView["payloads"] = [];
      if (status === "awaiting_signatures") {
        const challenge = await this.chain.view<string>(vault, "owner_challenge", { action_id: multisig.action_id, expires_at_ns: multisig.expires_at_ns, action: multisig.action }, "optimistic");
        payloads = owners.owners.filter((key) => !signed.includes(key)).map((owner_id) => ({ owner_id, ...signRequest(owner_id, vault, challenge, shown.message) }));
      }
      return {
        id: row.id,
        account_id: row.treasuryId,
        kind: row.kind,
        summary: row.summary,
        status,
        threshold: requiredApprovals(multisig.action, owners.threshold),
        multisig: vault,
        proposal_id: null,
        payloads,
        signatures: signed.map((owner_id) => ({ owner_id, at: null })),
        rule_change: status === "executed" ? await this.multisigRuleChange(treasury, row, multisig.action) : null,
        transactions: row.transactions,
        failure: row.failure,
        owner_action: { vault, action_id: multisig.action_id, expires_at_ns: multisig.expires_at_ns, action: multisig.action, ...(shown.text !== null ? { text: shown.text } : {}) },
        created_at: row.createdAt.toISOString(),
        expires_at: new Date(Number(BigInt(multisig.expires_at_ns) / 1_000_000n)).toISOString(),
      };
    });
  }

  /** The vault's entry for the first change the action queued (proposed by the vault itself). */
  private async multisigRuleChange(treasury: Treasury, row: ActionRow, action: MultisigAction): Promise<ActionView["rule_change"]> {
    let change: unknown;
    if (typeof action === "string" || "SetRecovery" in action) {
      // A cancellation applies at once; guardians wait behind the owners' delay as an owner change.
      if (typeof action === "string") return null;
      change = action;
    } else if ("Calls" in action) {
      const first = action.Calls.calls[0];
      if (!first || first.method !== "queue_rule_change") return null;
      change = (JSON.parse(Buffer.from(first.args, "base64").toString("utf8")) as { change: unknown }).change;
    } else {
      // An owner change waits behind the owners' delay as a rule; without a delay it is already done.
      change = action;
    }
    const rules = await this.chain.view<QueuedRule[]>(treasury.vaultAccountId, "list_rule_changes", { before: null, limit: 50 }, "optimistic");
    const created = BigInt(row.createdAt.getTime()) * 1_000_000n;
    const entry = rules.find((rule) => rule.proposed_by === treasury.vaultAccountId && BigInt(rule.queued_at_ns) >= created && canonical(rule.change) === canonical(change));
    if (!entry) return null;
    const state = ({ Queued: "queued", Executed: "executed", Vetoed: "vetoed", Expired: "expired" } as const)[entry.state as "Queued"] ?? "expired";
    return { state, execute_after: new Date(Number(BigInt(entry.execute_after_ns) / 1_000_000n)).toISOString() };
  }

  /**
   * One owner's NEP-413 signature: checked, kept; once a threshold of owners signed, Euthyna sends
   * them to the vault (`owner_act`), which checks every signature again and runs the action once.
   */
  private async multisigSign(row: ActionRow, treasury: Treasury, ownerId: string, signed: SignedApproval): Promise<ActionView> {
    const vault = treasury.vaultAccountId;
    let owner: string;
    try {
      owner = canonicalSigner(ownerId);
    } catch {
      throw new ApiError(403, "not_an_owner", `${ownerId} is not an owner who may still sign this action`);
    }
    ownerId = owner;
    const current = await this.multisigView(row, treasury);
    if (current.status !== "awaiting_signatures") throw new ApiError(409, "action_closed", `This action is ${current.status}`);
    const payload = current.payloads.find((item) => item.owner_id === ownerId);
    if (!payload || payload.kind === "delegate") throw new ApiError(403, "not_an_owner", `${ownerId} is not an owner who may still sign this action`);
    const { multisig: inClear } = row.proposal as MultisigProposal;
    const challenge = await this.read(() => this.chain.view<string>(vault, "owner_challenge", { action_id: inClear.action_id, expires_at_ns: inClear.expires_at_ns, action: inClear.action }, "optimistic"));
    const { message } = await this.read(() => this.actionMessage(vault, row.summary, inClear));
    let approval: Approval;
    try {
      approval = approvalOf(ownerId, message, signed);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, "invalid_signature", "The signature is not in its wallet's form");
    }
    if (!verifyApproval(approval, challenge, vault)) throw new ApiError(400, "invalid_signature", "The signature is not this owner's over the action's challenge");
    const stored: StoredApproval = { public_key: ownerId, signature: approval.signature, ...(approval.message !== message ? { message: approval.message } : {}), ...(approval.authenticator_data ? { authenticator_data: approval.authenticator_data, client_data_json: approval.client_data_json } : {}) };
    // Kept against the row as read: two owners signing at once both land, one after the other.
    let approvals: MultisigProposal["multisig"]["approvals"] = [];
    let saved = row;
    for (let attempt = 0; attempt < 5; attempt++) {
      const proposal = saved.proposal as MultisigProposal;
      approvals = [...proposal.multisig.approvals.filter((approval) => approval.public_key !== ownerId), stored];
      const next = { multisig: { ...proposal.multisig, approvals } };
      const written = await this.db.ownerAction.updateMany({ where: { id: row.id, proposal: { equals: proposal as object } }, data: { proposal: next as object } });
      if (written.count === 1) {
        saved = { ...saved, proposal: next };
        break;
      }
      saved = (await this.db.ownerAction.findFirst({ where: { id: row.id } })) as ActionRow;
      if (attempt === 4) throw new ApiError(409, "action_busy", "Other owners are signing; retry");
    }
    const owners = await this.read(() => this.vaultOwners(vault));
    const valid_approvals = approvals.filter((approval) => owners.owners.includes(approval.public_key));
    if (valid_approvals.length >= requiredApprovals((saved.proposal as MultisigProposal).multisig.action, owners.threshold)) {
      if (!(await this.allowRelay(row.organizationId))) throw new ApiError(429, "rate_limited", "Too many relayed transactions for this organization today");
      const { multisig } = saved.proposal as MultisigProposal;
      let outcome: { hash: string; failure: string | null };
      try {
        outcome = await this.chain.act(vault, {
          action_id: multisig.action_id,
          expires_at_ns: multisig.expires_at_ns,
          action: multisig.action,
          approvals: valid_approvals.map((approval) => ({ ...approval, message: approval.message ?? message })),
        });
      } catch (error) {
        await this.forgetApproval(row.id, ownerId);
        throw new ApiError(502, "relay_failed", `The chain refused the transaction: ${String(error).match(/[A-Za-z]*Error[^,}]{0,120}|ERR_[A-Z_]+/)?.[0] ?? "see the vault"}`);
      }
      // Another owner's relay may have run it first: the vault refuses a used action, which is done.
      const failure = outcome.failure === "ERR_ACTION_USED" ? null : outcome.failure;
      await this.db.ownerAction.update({ where: { id: row.id }, data: { transactions: { push: outcome.hash }, failure } });
      if (failure) {
        await this.forgetApproval(row.id, ownerId);
        throw new ApiError(422, "relay_refused", `The vault refused the owners' action (${failure}); nothing was done.`);
      }
      this.onRelayed(vault);
    }
    const fresh = (await this.db.ownerAction.findFirst({ where: { id: row.id } })) as ActionRow;
    return this.multisigView(fresh, treasury);
  }

  /**
   * The vault did not run the action this approval completed: the approval is dropped, so its owner
   * can sign again (otherwise the action waits for a signature no one may give). Nothing ran: the
   * vault keeps no approval, and an action it did run is `executed` whatever this row holds.
   */
  private async forgetApproval(actionId: string, ownerId: string): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = (await this.db.ownerAction.findFirst({ where: { id: actionId } })) as ActionRow | null;
      if (!current) return;
      const proposal = current.proposal as MultisigProposal;
      const next = { multisig: { ...proposal.multisig, approvals: proposal.multisig.approvals.filter((approval) => approval.public_key !== ownerId) } };
      const written = await this.db.ownerAction.updateMany({ where: { id: actionId, proposal: { equals: proposal as object } }, data: { proposal: next as object } });
      if (written.count === 1) return;
    }
  }

  /**
   * A suspension is the vault council's, not the DAO's: any one council member stops the agent at
   * once (`suspend_member`, no delay). It is done when the vault shows every one of its roles inactive.
   */
  private async suspensionView(row: ActionRow, treasury: Treasury): Promise<ActionView> {
    return this.read(async () => {
      const { member, roles } = (row.proposal as { suspend: { member: string; roles: string[] } }).suspend;
      const [council, memberships] = await Promise.all([
        this.chain.view<string[]>(treasury.vaultAccountId, "council", {}),
        Promise.all(roles.map((role) => this.chain.view<{ active: boolean } | null>(treasury.vaultAccountId, "get_membership", { role, member }, "optimistic"))),
      ]);
      const active = roles.filter((_, index) => memberships[index]?.active === true);
      let status: ActionView["status"] = active.length === 0 ? "executed" : this.now() > row.expiresAt ? "expired" : "awaiting_signatures";
      const calls = active.map((role): ActionCall => ({ method_name: "suspend_member", args: { role, member }, gas: SUSPEND_GAS.toString(), deposit: "0" }));
      return {
        id: row.id,
        account_id: row.treasuryId,
        kind: row.kind,
        summary: row.summary,
        status,
        threshold: 1,
        multisig: treasury.daoAccountId,
        proposal_id: null,
        payloads: status === "awaiting_signatures" ? [...council].sort().map((owner) => this.payload(treasury, owner, calls, treasury.vaultAccountId)) : [],
        signatures: [],
        rule_change: null,
        transactions: row.transactions,
        failure: row.failure,
        owner_action: null,
        created_at: row.createdAt.toISOString(),
        expires_at: row.expiresAt.toISOString(),
      };
    });
  }

  /** The vault's entry for the first change this action queued, once the DAO ran it. */
  private async ruleChange(treasury: Treasury, row: ActionRow): Promise<ActionView["rule_change"]> {
    const call = (row.proposal as { proposal: { kind: { FunctionCall?: { receiver_id: string; actions: { method_name: string; args: string }[] } } } }).proposal.kind.FunctionCall;
    const first = call?.receiver_id === treasury.vaultAccountId ? call.actions[0] : undefined;
    if (!first || first.method_name !== "queue_rule_change") return null;
    const change = (JSON.parse(Buffer.from(first.args, "base64").toString("utf8")) as { change: unknown }).change;
    const rules = await this.chain.view<QueuedRule[]>(treasury.vaultAccountId, "list_rule_changes", { before: null, limit: 50 }, "optimistic");
    const created = BigInt(row.createdAt.getTime()) * 1_000_000n;
    const entry = rules.find((rule) => rule.proposed_by === treasury.daoAccountId && BigInt(rule.queued_at_ns) >= created && canonical(rule.change) === canonical(change));
    if (!entry) return null;
    const state = ({ Queued: "queued", Executed: "executed", Vetoed: "vetoed", Expired: "expired" } as const)[entry.state as "Queued"] ?? "expired";
    return { state, execute_after: new Date(Number(BigInt(entry.execute_after_ns) / 1_000_000n)).toISOString() };
  }

  private allowRelay(organizationId: string): Promise<boolean> {
    return this.quota.take(`owner-relay:${organizationId}`, 1n, BigInt(RELAYS_PER_DAY), 86_400_000);
  }

  /** One owner's signed delegate: checked, then relayed. */
  async sign(organizationId: string, id: string, ownerId: string, signed: string | SignedApproval): Promise<ActionView | null> {
    const row = (await this.db.ownerAction.findFirst({ where: { id, organizationId } })) as ActionRow | null;
    if (!row) return null;
    const treasury = await this.db.treasury.findFirst({ where: { id: row.treasuryId }, select: { id: true, daoAccountId: true, vaultAccountId: true, ownedByVault: true } });
    if (!treasury) return null;
    if (isMultisigRow(row)) {
      if (typeof signed !== "string") return this.multisigSign(row, treasury, ownerId, signed);
      throw new ApiError(400, "invalid_signature", "This account's owners sign the action's message (signature), not a delegate");
    }
    if (typeof signed !== "string") throw new ApiError(400, "invalid_signature", "This action takes a signed delegate (signed_delegate)");
    const signedDelegate = signed;

    let delegate: DecodedDelegate;
    try {
      delegate = decodeDelegate(signedDelegate);
    } catch (error) {
      throw new ApiError(400, "invalid_signature", error instanceof ChequeError ? error.message : "Not a signed delegate");
    }
    const current = await this.view(row, treasury);
    if (current.status !== "awaiting_signatures") throw new ApiError(409, "action_closed", `This action is ${current.status}`);
    const payload = current.payloads.find((item) => item.owner_id === ownerId);
    if (!payload || payload.kind !== "delegate") throw new ApiError(403, "not_an_owner", `${ownerId} is not an owner who may still sign this action`);
    const mismatch = delegateMismatch(delegate, payload.receiver_id, ownerId, payload.actions);
    if (mismatch) throw new ApiError(400, "invalid_signature", mismatch);

    // Checked before Euthyna pays for it; NEAR checks all of it again.
    await this.read(async () => {
      const [key, height] = await Promise.all([this.chain.accessKey(ownerId, delegate.publicKey), this.chain.blockHeight()]);
      if (!key) throw new ApiError(400, "invalid_signature", "The key that signed is not a key of the owner's account");
      const deposits = payload.actions.some((call) => call.deposit !== "0");
      const usable = key.permission === "FullAccess" ||
        (!deposits && key.permission.FunctionCall.receiver_id === payload.receiver_id &&
          payload.actions.every((call) => (key.permission as { FunctionCall: { method_names: string[] } }).FunctionCall.method_names.length === 0 ||
            (key.permission as { FunctionCall: { method_names: string[] } }).FunctionCall.method_names.includes(call.method_name)));
      if (!usable) throw new ApiError(400, "invalid_signature", "This key cannot sign these calls (a full-access key is needed to propose)");
      if (delegate.nonce <= key.nonce) throw new ApiError(400, "invalid_signature", "The delegate's nonce was already used; sign again");
      if (delegate.maxBlockHeight <= height) throw new ApiError(400, "invalid_signature", "The delegate has expired; sign again");
    });
    if (!(await this.allowRelay(organizationId))) throw new ApiError(429, "rate_limited", "Too many relayed signatures for this organization today");

    const proposing = !councilSuspension(row) && row.proposalId === null;
    if (proposing) {
      // One proposer: a second owner signing at the same time waits for the proposal and votes.
      const claimed = await this.db.ownerAction.updateMany({
        where: { id: row.id, proposalId: null, OR: [{ proposingSince: null }, { proposingSince: { lt: new Date(this.now().getTime() - 120_000) } }] },
        data: { proposingSince: this.now() },
      });
      if (claimed.count === 0) throw new ApiError(409, "action_busy", "Another owner's proposal is being relayed; fetch the action again and vote");
    }
    let outcome: { hash: string; failure: string | null };
    try {
      outcome = await this.chain.relay(ownerId, signedDelegate);
    } catch (error) {
      if (proposing) await this.db.ownerAction.update({ where: { id: row.id }, data: { proposingSince: null } });
      throw new ApiError(502, "relay_failed", `The chain refused the relayed transaction: ${String(error).match(/[A-Za-z]*Error[^,}]{0,120}|ERR_[A-Z_]+/)?.[0] ?? "see the owner's account"}`);
    }
    const proposalId = proposing && outcome.failure === null ? (payload.actions[1]!.args as { id: number }).id : row.proposalId;
    await this.db.ownerAction.update({
      where: { id: row.id },
      data: {
        transactions: { push: outcome.hash },
        proposalId,
        proposingSince: null,
        failure: outcome.failure,
      },
    });
    if (!outcome.failure) this.onRelayed(treasury.vaultAccountId);
    if (outcome.failure) {
      throw new ApiError(422, "relay_refused", `${councilSuspension(row) ? "The vault" : "The owners' multisig"} refused the call (${outcome.failure}); nothing was decided. Fetch the action and sign again.`);
    }
    // The signature is on chain now: a failed read must not answer as if it were not.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.get(organizationId, id);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 503) throw error;
        await new Promise((done) => setTimeout(done, 1_000));
      }
    }
    const relayed = (await this.db.ownerAction.findFirst({ where: { id, organizationId } })) as ActionRow;
    return {
      id: relayed.id,
      account_id: relayed.treasuryId,
      kind: relayed.kind,
      summary: relayed.summary,
      status: "relayed",
      threshold: 0,
      multisig: treasury.daoAccountId,
      proposal_id: relayed.proposalId,
      payloads: [],
      signatures: [{ owner_id: ownerId, at: null }],
      rule_change: null,
      transactions: relayed.transactions,
      failure: null,
      owner_action: null,
      created_at: relayed.createdAt.toISOString(),
      expires_at: relayed.expiresAt.toISOString(),
    };
  }

  // -------------------------------------------------------------------------
  // The owners themselves
  // -------------------------------------------------------------------------

  private async policyOf(organizationId: string, accountId: string) {
    const treasury = await this.treasury(organizationId, accountId);
    if (!treasury) return null;
    const policy = await this.read(() => this.chain.view<DaoPolicy>(treasury.daoAccountId, "get_policy", {}));
    return { treasury, policy, ...owners(policy) };
  }

  /** A multisig vault's owners (their public keys) and threshold, or null when the account is the DAO's. */
  private async multisigOf(organizationId: string, accountId: string) {
    const treasury = await this.treasury(organizationId, accountId);
    if (!treasury || !isMultisig(treasury)) return null;
    return { treasury, ...(await this.read(() => this.vaultOwners(treasury.vaultAccountId))) };
  }

  /** The keys of the organization's agents (declared agents when they are owners). */
  private async agentKeys(organizationId: string): Promise<Set<string>> {
    const rows = (await this.db.agent.findMany({ where: { organizationId }, select: { nearPublicKey: true, nearSealedPublicKey: true } })) as { nearPublicKey: string; nearSealedPublicKey: string | null }[];
    return new Set(rows.flatMap((row) => [row.nearPublicKey, row.nearSealedPublicKey]).filter((key): key is string => Boolean(key)));
  }

  /** Which owners the vault holds as agents; none on a version before agents. */
  private async ownerAgents(vault: string): Promise<{ agents: string[]; agents_alone: boolean }> {
    return this.read(() => this.chain.view<{ agents: string[]; agents_alone: boolean }>(vault, "get_owner_agents", {}, "optimistic").catch((error: unknown) => {
      if (/MethodNotFound|MethodResolveError/.test(String(error))) return { agents: [], agents_alone: false };
      throw error;
    }));
  }

  /**
   * A change of owners. An owner is an agent when the vault already holds it as one or it is the
   * key of one of the organization's agents: that is a declaration, which the owners approve.
   * When the agents alone would reach the threshold, it is refused here, before anyone signs,
   * unless `agents_alone` and the vault's rules for it hold (as the vault checks them again).
   */
  private async setOwners(input: { organizationId: string; accountId: string; keyId: string; agentsAlone?: boolean | undefined }, kind: string, summary: string, owners: VaultOwners) {
    const { agentsAlone: asked, ...base } = input;
    const treasury = (await this.treasury(input.organizationId, input.accountId))!;
    const [held, known] = await Promise.all([this.ownerAgents(treasury.vaultAccountId), this.agentKeys(input.organizationId)]);
    const agents = owners.owners.filter((owner) => held.agents.includes(owner) || known.has(owner));
    const agentsAlone = asked ?? held.agents_alone;
    if (agents.length > 0 && agents.length >= owners.threshold) {
      if (!agentsAlone) throw new ApiError(409, "agents_alone_required", `The agents among the owners (${agents.length}) would reach the threshold (${owners.threshold}) alone: say agents_alone to allow it`);
      if (owners.owners.length === agents.length) throw new ApiError(409, "human_owner_required", "Agents may decide alone only with at least one person among the owners");
      const delay = Number(await this.read(() => this.chain.view<string>(treasury.vaultAccountId, "get_owner_delay", {}, "optimistic")));
      if (delay < AGENTS_ALONE_MIN_DELAY_SECONDS) throw new ApiError(409, "owner_delay_too_short", `Agents may decide alone only once owner changes wait at least 72 h (now ${delay} s): set the owner delay first`);
    }
    if (agents.length === 0 && held.agents.length === 0 && !asked) {
      return this.create({ ...base, kind, summary, multisig: { SetOwners: { owners } } });
    }
    return this.create({ ...base, kind, summary, multisig: { SetOwnersWithAgents: { owners, agents: { agents, agents_alone: agentsAlone } } } });
  }


  /** `Owners`: the DAO's owners and its threshold, as the DAO holds them, or the vault's when it is its own multisig. */
  async ownersOf(organizationId: string, accountId: string) {
    const vault = await this.multisigOf(organizationId, accountId);
    if (vault) {
      // A vault version before the delay has none: its owner changes apply at once.
      const delay = await this.read(() => this.chain.view<string>(vault.treasury.vaultAccountId, "get_owner_delay", {}, "optimistic").catch((error: unknown) => {
        if (/MethodNotFound|MethodResolveError/.test(String(error))) return "0";
        throw error;
      }));
      const agents = await this.ownerAgents(vault.treasury.vaultAccountId);
      return {
        multisig: vault.treasury.vaultAccountId,
        threshold: vault.threshold,
        owners: vault.owners.map((key) => ({ id: key, kind: "wallet" as const, label: key, address: key, signer_kind: signerKind(key), member_kind: agents.agents.includes(key) ? ("agent" as const) : ("human" as const) })),
        owner_change_delay_seconds: Number(delay),
        agents_alone: agents.agents_alone,
      };
    }
    const found = await this.policyOf(organizationId, accountId);
    if (!found) return null;
    return {
      multisig: found.treasury.daoAccountId,
      threshold: found.threshold,
      owners: found.members.map((member) => ({ id: member, kind: "wallet" as const, label: member, address: member })),
    };
  }

  /** The one group role that holds the owners: changes to owners and threshold go there. */
  private ownersRole(policy: DaoPolicy) {
    const roles = policy.roles.filter((role) => (role.kind as { Group?: string[] } | null)?.Group && owners({ ...policy, roles: [role] }).members.length > 0);
    if (roles.length !== 1) throw new ApiError(409, "owners_unsupported", "This account's owners are set up in more than one group; change them in the console");
    return roles[0]!;
  }

  /** A new owner proves it holds a full-access key of its NEAR account, for this account (NEP-413). */
  async addOwner(input: { organizationId: string; accountId: string; keyId: string; owner: string; publicKey: string; signature: string; nonce: string }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    const found = vault ? null : await this.policyOf(input.organizationId, input.accountId);
    if (!vault && !found) return null;
    // A multisig vault's owner is its key: the one this proof is signed with.
    const members = vault ? vault.owners : found!.members;
    if (members.includes(vault ? input.publicKey : input.owner)) throw new ApiError(409, "already_an_owner", `${input.owner} is already an owner`);
    if (members.length >= MAX_OWNERS) throw new ApiError(409, "too_many_owners", `At most ${MAX_OWNERS} owners`);
    const nonce = Buffer.from(input.nonce, "base64");
    if (nonce.length !== 32) throw new ApiError(400, "invalid_request", "nonce: 32 bytes, base64");
    let valid = false;
    try {
      valid = verifySignature({ publicKey: input.publicKey, signature: input.signature, message: ownerProofMessage(input.owner, input.accountId), nonce, recipient: OWNER_PROOF_RECIPIENT });
    } catch {
      valid = false;
    }
    if (!valid) throw new ApiError(400, "invalid_proof", "The NEP-413 signature does not match the message for this account");
    const key = await this.read(() => this.chain.accessKey(input.owner, input.publicKey));
    if (key?.permission !== "FullAccess") throw new ApiError(400, "invalid_proof", `The key is not a full-access key of ${input.owner}`);
    if (vault) {
      return this.setOwners(input, "owner.add", `Add ${input.owner} (${input.publicKey}) as an owner`, { owners: [...vault.owners, input.publicKey], threshold: vault.threshold });
    }
    const role = this.ownersRole(found!.policy);
    return this.create({
      organizationId: input.organizationId,
      accountId: input.accountId,
      keyId: input.keyId,
      kind: "owner.add",
      summary: `Add ${input.owner} as an owner`,
      daoKind: { AddMemberToRole: { member_id: input.owner, role: role.name } },
    });
  }

  /**
   * What a wallet that is not a NEAR account (an EVM or Solana wallet, a passkey, a bare NEAR key)
   * signs to prove it holds itself before the owners are asked to add it: its proof challenge, in
   * its wallet's form.
   */
  async signerProofRequest(organizationId: string, accountId: string, signer: string) {
    const vault = await this.multisigOf(organizationId, accountId);
    if (!vault) return this.notMultisig({ organizationId, accountId });
    const canonical = signerOrFail(signer);
    const challenge = signerProofChallenge(vault.treasury.vaultAccountId, canonical);
    return { signer: canonical, challenge, request: signRequest(canonical, vault.treasury.vaultAccountId, challenge, ownerProofMessage(canonical, accountId)) };
  }

  /** Adds a wallet as an owner of a multisig vault, once it proved it holds itself (`signerProofRequest`). */
  async addSigner(input: { organizationId: string; accountId: string; keyId: string; signer: string; proof: SignedApproval; agentsAlone?: boolean | undefined }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    if (!vault) return this.notMultisig(input);
    const signer = signerOrFail(input.signer);
    if (vault.owners.includes(signer)) throw new ApiError(409, "already_an_owner", `${signer} is already an owner`);
    if (vault.owners.length >= MAX_OWNERS) throw new ApiError(409, "too_many_owners", `At most ${MAX_OWNERS} owners`);
    const id = vault.treasury.vaultAccountId;
    const approval = approvalOf(signer, ownerProofMessage(signer, input.accountId), input.proof);
    if (!verifyApproval(approval, signerProofChallenge(id, signer), id)) throw new ApiError(400, "invalid_proof", "The signature is not this wallet's over its proof for this account");
    return this.setOwners(input, "owner.add", `Add ${signer} as an owner`, { owners: [...vault.owners, signer], threshold: vault.threshold });
  }

  async removeOwner(input: { organizationId: string; accountId: string; keyId: string; owner: string }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    if (vault) {
      let owner = input.owner;
      try {
        owner = canonicalSigner(owner);
      } catch {
        // Not a signer: not found below.
      }
      input = { ...input, owner };
      if (!vault.owners.includes(input.owner)) throw new ApiError(404, "not_found", `${input.owner} is not an owner`);
      if (vault.owners.length - 1 < vault.threshold) throw new ApiError(409, "threshold_too_high", `Lower the threshold (${vault.threshold}) before removing an owner`);
      return this.setOwners(input, "owner.remove", `Remove ${input.owner} as an owner`, { owners: vault.owners.filter((key) => key !== input.owner), threshold: vault.threshold });
    }
    const found = await this.policyOf(input.organizationId, input.accountId);
    if (!found) return null;
    if (!found.members.includes(input.owner)) throw new ApiError(404, "not_found", `${input.owner} is not an owner`);
    // Never fewer owners than it takes to decide: the account would be locked.
    if (found.members.length - 1 < Math.max(1, found.threshold)) {
      throw new ApiError(409, "threshold_too_high", `Lower the threshold (${found.threshold}) before removing an owner`);
    }
    const role = this.ownersRole(found.policy);
    return this.create({
      organizationId: input.organizationId,
      accountId: input.accountId,
      keyId: input.keyId,
      kind: "owner.remove",
      summary: `Remove ${input.owner} as an owner`,
      daoKind: { RemoveMemberFromRole: { member_id: input.owner, role: role.name } },
    });
  }

  /**
   * Moves an account owned by a DAO to its vault's own multisig, as decided by that DAO. First, if
   * the vault's version has no owners, an upgrade to the latest version of its factory (behind the
   * rule delay). Then each DAO member proves its key, and one DAO action makes those keys the
   * vault's owners (`adopt_owners`, at once) and queues the move to that version's global code.
   */
  async moveToMultisig(input: { organizationId: string; accountId: string; keyId: string; owners?: { address: string; publicKey: string; signature: string; nonce: string }[]; threshold?: number }) {
    const treasury = await this.treasury(input.organizationId, input.accountId);
    if (!treasury) return null;
    if (isMultisig(treasury)) throw new ApiError(409, "already_a_multisig", "This account's vault is already its own multisig");
    const vault = treasury.vaultAccountId;
    const [hasOwners, source] = await this.read(async () => [
      await this.chain.view<unknown>(vault, "get_owners", {}, "optimistic").then(() => true, (error: unknown) => {
        if (/MethodNotFound|MethodResolveError/.test(String(error))) return false;
        throw error;
      }),
      await this.chain.view<string>(vault, "code_source", {}),
    ] as const);
    // A vault whose source publishes no version (one deployed by hand) stays on its code.
    const latest = await this.chain.view<{ code_hash: string } | null>(source, "latest_version", {}).catch(() => null);
    const upgrade = latest ? ({ Upgrade: { code_hash: latest.code_hash } } as RuleChange) : null;
    if (!hasOwners) {
      if (!upgrade) throw new ApiError(409, "no_version", `${source} publishes no vault version that can hold owners`);
      return { stage: "upgrade" as const, action: await this.create({ ...input, kind: "account.upgrade", summary: `Move the vault to version ${latest!.code_hash.slice(0, 8)}, which can hold its owners`, changes: [upgrade] }) };
    }
    const found = (await this.policyOf(input.organizationId, input.accountId))!;
    const proofs = input.owners ?? [];
    const proven = new Set<string>();
    for (const proof of proofs) {
      if (!found.members.includes(proof.address)) throw new ApiError(400, "invalid_proof", `${proof.address} is not an owner of this account`);
      const nonce = Buffer.from(proof.nonce, "base64");
      let valid = false;
      try {
        valid = nonce.length === 32 && verifySignature({ publicKey: proof.publicKey, signature: proof.signature, message: multisigProofMessage(proof.address, input.accountId), nonce, recipient: OWNER_PROOF_RECIPIENT });
      } catch {
        valid = false;
      }
      if (!valid) throw new ApiError(400, "invalid_proof", `${proof.address}: the NEP-413 signature does not match the message for this account`);
      const key = await this.read(() => this.chain.accessKey(proof.address, proof.publicKey));
      if (key?.permission !== "FullAccess") throw new ApiError(400, "invalid_proof", `${proof.address}: the key is not a full-access key of the account`);
      proven.add(proof.address);
    }
    const missing = found.members.filter((member) => !proven.has(member));
    if (missing.length) throw new ApiError(400, "owners_required", `Every owner proves its key: missing ${missing.join(", ")}`);
    const threshold = input.threshold ?? found.threshold;
    if (threshold < 1 || threshold > proofs.length) throw new ApiError(400, "invalid_request", `threshold: 1 to ${proofs.length}`);
    const owners = { owners: proofs.map((proof) => proof.publicKey), threshold };
    return {
      stage: "adopt" as const,
      action: await this.create({
        ...input,
        kind: MOVE,
        summary: `Make the vault its own multisig: ${threshold} of ${proofs.length} owners' keys decide`,
        // The DAO queues the move to that version's global code (behind the rule delay) while it is
        // still the owner, then hands over: the other order is refused by the vault (ERR_OWNER_ONLY).
        calls: [...(upgrade ? [{ method: "queue_rule_change" as const, change: upgrade }] : []), { method: "adopt_owners", owners }],
      }),
    };
  }

  // ---- A person's veto while agents decide alone (owners.rs, human_veto) ----

  /** A view that gives the vault's own text (audit A-04), or `fallback` for a vault older than it. */
  private async vaultText(vault: string, method: "owner_veto_text" | "recovery_text", args: Record<string, unknown>, fallback: string): Promise<{ message: string; text: string | null }> {
    try {
      const text = await this.chain.view<string>(vault, method, args, "optimistic");
      return { message: text, text };
    } catch (error) {
      if (!/MethodNotFound|MethodResolveError/.test(String(error))) throw error;
      return { message: fallback, text: null };
    }
  }

  /** What a person owner signs to veto, alone, a queued change of the owners. */
  async vetoRequest(organizationId: string, accountId: string, queueId: string, signer: string) {
    const vault = await this.multisigOf(organizationId, accountId);
    if (!vault) return this.notMultisig({ organizationId, accountId });
    const id = vault.treasury.vaultAccountId;
    const owner = signerOrFail(signer);
    if (!vault.owners.includes(owner)) throw new ApiError(403, "not_an_owner", `${owner} is not an owner`);
    if ((await this.ownerAgents(id)).agents.includes(owner)) throw new ApiError(403, "agent_cannot_veto", "An agent cannot veto the owners' changes");
    const expires = String((BigInt(this.now().getTime()) + 15n * 60_000n) * 1_000_000n);
    const args = { queue_id: queueBytes(queueId), expires_at_ns: expires };
    const [challenge, shown] = await this.read(() => Promise.all([
      this.chain.view<string>(id, "owner_veto_challenge", args, "optimistic"),
      this.vaultText(id, "owner_veto_text", args, `Euthyna: veto the owner change ${queueId.slice(0, 16)} on ${accountId}`),
    ]));
    return { queue_id: queueId, expires_at_ns: expires, challenge, ...(shown.text !== null ? { text: shown.text } : {}), request: signRequest(owner, id, challenge, shown.message) };
  }

  /** Relays a person owner's veto (Euthyna pays the gas); the vault checks the signature itself. */
  async humanVeto(input: { organizationId: string; accountId: string; queueId: string; expiresAtNs: string; ownerId: string; signed: SignedApproval }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    if (!vault) return this.notMultisig(input);
    if (!(await this.allowRelay(input.organizationId))) throw new ApiError(429, "rate_limited", "Too many relayed transactions for this organization today");
    const id = vault.treasury.vaultAccountId;
    const owner = signerOrFail(input.ownerId, "owner_id");
    const args = { queue_id: queueBytes(input.queueId), expires_at_ns: input.expiresAtNs };
    const [challenge, shown] = await this.read(() => Promise.all([
      this.chain.view<string>(id, "owner_veto_challenge", args, "optimistic"),
      this.vaultText(id, "owner_veto_text", args, `Euthyna: veto the owner change ${input.queueId.slice(0, 16)} on ${input.accountId}`),
    ]));
    const approval = approvalOf(owner, shown.message, input.signed);
    if (!verifyApproval(approval, challenge, id)) throw new ApiError(400, "invalid_signature", "The signature is not this owner's over the veto's challenge");
    const outcome = await this.chain.call(id, "human_veto", { queue_id: queueBytes(input.queueId), expires_at_ns: input.expiresAtNs, approval });
    if (outcome.failure) throw new ApiError(422, "relay_refused", `Refused on chain (${outcome.failure}); nothing was vetoed.`);
    return { transaction: outcome.hash, queue_id: input.queueId, state: "vetoed" as const };
  }

  // ---- Recovery by guardians (contracts/vault/src/recovery.rs) ----

  /** The guardians, the recovery waiting if any, and the nonce approvals are counted at. */
  async recoveryOf(organizationId: string, accountId: string) {
    const vault = await this.multisigOf(organizationId, accountId);
    if (!vault) return null;
    const id = vault.treasury.vaultAccountId;
    const [settings, state] = await this.read(() => Promise.all([
      this.chain.view<RecoverySettings | null>(id, "get_recovery", {}, "optimistic"),
      this.chain.view<{ nonce: string; pending: number[] | null }>(id, "recovery_state", {}, "optimistic"),
    ]));
    let pending: { execute_after: string; state: string } | null = null;
    if (state.pending) {
      const rules = await this.read(() => this.chain.view<QueuedRule[]>(id, "list_rule_changes", { before: null, limit: 50 }, "optimistic"));
      const entry = rules.find((rule) => JSON.stringify((rule as unknown as { queue_id: number[] }).queue_id) === JSON.stringify(state.pending));
      if (entry) pending = { state: entry.state.toLowerCase(), execute_after: new Date(Number(BigInt(entry.execute_after_ns) / 1_000_000n)).toISOString() };
    }
    return {
      guardians: (settings?.guardians ?? []).map((guardian) => ("Key" in guardian ? { kind: "key" as const, public_key: guardian.Key.public_key, signer_kind: signerKind(guardian.Key.public_key) } : { kind: "email" as const, identity: guardian.Email.identity, contract: guardian.Email.contract })),
      threshold: settings?.threshold ?? 0,
      delay_seconds: settings ? Number(settings.delay_seconds) : 0,
      nonce: Number(state.nonce),
      pending,
    };
  }

  /** The owners set (or, with null, remove) the guardians; behind the owners' delay. */
  async setRecovery(input: { organizationId: string; accountId: string; keyId: string; recovery: { guardians: Array<{ kind: "key"; public_key: string } | { kind: "email"; identity: string }>; threshold: number; delay_seconds: number } | null }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    if (!vault) return this.notMultisig(input);
    let recovery: RecoverySettings | null = null;
    if (input.recovery) {
      const contract = this.chain.emailRecovery;
      if (input.recovery.guardians.some((guardian) => guardian.kind === "email") && !contract) throw new ApiError(409, "unsupported", "Mailbox guardians are not offered on this server");
      if (input.recovery.threshold > input.recovery.guardians.length) throw new ApiError(400, "invalid_request", `threshold: at most ${input.recovery.guardians.length}`);
      // A guardian is a person: never an agent's key, nor an owner the vault holds as an agent.
      const [held, known] = await Promise.all([this.ownerAgents(vault.treasury.vaultAccountId), this.agentKeys(input.organizationId)]);
      for (const guardian of input.recovery.guardians) {
        if (guardian.kind !== "key") continue;
        const key = signerOrFail(guardian.public_key, "public_key");
        if (held.agents.includes(key) || known.has(key)) throw new ApiError(400, "guardian_is_an_agent", `${key} is an agent's key: a guardian is a person`);
      }
      recovery = {
        guardians: input.recovery.guardians.map((guardian): Guardian => (guardian.kind === "key" ? { Key: { public_key: signerOrFail(guardian.public_key, "public_key") } } : { Email: { contract: contract!, identity: guardian.identity.toLowerCase() } })),
        threshold: input.recovery.threshold,
        delay_seconds: String(input.recovery.delay_seconds),
      };
    }
    const summary = recovery ? `${recovery.threshold} of ${recovery.guardians.length} guardians may replace the owners after ${input.recovery!.delay_seconds} s` : "Remove the guardians";
    return this.create({ ...input, kind: "recovery.set", summary, multisig: { SetRecovery: { recovery } } });
  }

  /** The owners cancel the recovery waiting for its delay, at once. */
  async cancelRecovery(input: { organizationId: string; accountId: string; keyId: string }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    if (!vault) return this.notMultisig(input);
    return this.create({ ...input, kind: "recovery.cancel", summary: "Cancel the recovery waiting for its delay", multisig: "CancelRecovery" });
  }

  /** What guardians approve to make `owners` the owners: a key signs it (NEP-413), a mailbox sends it as its subject. */
  async recoveryChallenge(organizationId: string, accountId: string, owners: VaultOwners) {
    const vault = await this.multisigOf(organizationId, accountId);
    if (!vault) return null;
    const id = vault.treasury.vaultAccountId;
    const [challenge, settings] = await this.read(() => Promise.all([
      this.chain.view<string>(id, "recovery_challenge", { owners }, "optimistic"),
      this.chain.view<RecoverySettings | null>(id, "get_recovery", {}, "optimistic"),
    ]));
    const { message, text } = await this.read(() => this.vaultText(id, "recovery_text", { owners }, recoveryMessage(accountId, challenge)));
    return {
      challenge,
      /** The vault's own text (audit A-04): what each key guardian reads and signs. */
      ...(text !== null ? { text } : {}),
      key: { message, recipient: id, nonce: Buffer.from(challenge, "hex").toString("base64") },
      /** What each key or wallet guardian signs, in its wallet's form. */
      guardians: (settings?.guardians ?? []).flatMap((guardian) => ("Key" in guardian ? [{ public_key: guardian.Key.public_key, ...signRequest(guardian.Key.public_key, id, challenge, message) }] : [])),
      email: this.chain.emailRecovery ? { subject: `Euthyna recovery vault:${id} ${challenge.slice(0, 16)}`, contract: this.chain.emailRecovery } : null,
    };
  }

  /**
   * Relays guardians' approvals, Euthyna paying the gas: keys' NEP-413 signatures to the vault,
   * or a mailbox's ZK Email proof to the email-recovery contract, which approves for it. The vault
   * counts them and queues the new owners once a threshold approved.
   */
  async approveRecovery(input: { organizationId: string; accountId: string; owners: VaultOwners; approvals?: Array<{ public_key: string; message?: string | undefined } & SignedApproval>; email?: { proof: string; public_inputs: string } }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    if (!vault) return null;
    if (!(await this.allowRelay(input.organizationId))) throw new ApiError(429, "rate_limited", "Too many relayed transactions for this organization today");
    const id = vault.treasury.vaultAccountId;
    let outcome: { hash: string; failure: string | null };
    if (input.email) {
      const contract = this.chain.emailRecovery;
      if (!contract) throw new ApiError(409, "unsupported", "Mailbox guardians are not offered on this server");
      const challenge = (await this.read(() => this.chain.view<string>(id, "recovery_challenge", { owners: input.owners }, "optimistic"))).slice(0, 16);
      outcome = await this.chain.call(contract, "approve_vault_recovery", { vault: id, owners: input.owners, challenge, proof: input.email.proof, public_inputs: input.email.public_inputs });
    } else {
      const owners = { owners: input.owners.owners.map((owner) => signerOrFail(owner, "owners")), threshold: input.owners.threshold };
      const challenge = await this.read(() => this.chain.view<string>(id, "recovery_challenge", { owners }, "optimistic"));
      const shown = await this.read(() => this.vaultText(id, "recovery_text", { owners }, recoveryMessage(input.accountId, challenge)));
      const approvals = (input.approvals ?? []).map((given) => {
        const signer = signerOrFail(given.public_key, "public_key");
        let approval: Approval;
        try {
          approval = approvalOf(signer, given.message ?? shown.message, given);
        } catch (error) {
          if (error instanceof ApiError) throw error;
          throw new ApiError(400, "invalid_signature", `${signer}: the signature is not in its wallet's form`);
        }
        // Checked as the vault will: a bad signature costs no gas.
        if (!verifyApproval(approval, challenge, id)) throw new ApiError(400, "invalid_signature", `${signer}: the signature is not over this recovery's challenge`);
        return approval;
      });
      outcome = await this.chain.call(id, "approve_recovery", { owners, approvals });
    }
    if (outcome.failure) throw new ApiError(422, "relay_refused", `Refused on chain (${outcome.failure}); nothing was approved.`);
    return { transaction: outcome.hash, recovery: await this.recoveryOf(input.organizationId, input.accountId) };
  }

  /** The mailbox a ZK Email proof is from (subject `Euthyna guardian vault:<vault>`), to name it a guardian. */
  async emailGuardian(input: { organizationId: string; accountId: string; proof: string; public_inputs: string }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    if (!vault) return null;
    const contract = this.chain.emailRecovery;
    if (!contract) throw new ApiError(409, "unsupported", "Mailbox guardians are not offered on this server");
    try {
      return await this.chain.view<{ identity: string; salt: string; domain: string }>(contract, "vault_guardian", { vault: vault.treasury.vaultAccountId, proof: input.proof, public_inputs: input.public_inputs });
    } catch (error) {
      throw new ApiError(400, "invalid_proof", `The proof was refused: ${String(error).match(/ERR_[A-Z_]+/)?.[0] ?? "see the email-recovery contract"}`);
    }
  }

  /**
   * How a mailbox becomes one of the account's guardians: the email it sends, and the mailbox
   * last proved that way (its salted hash and domain, never its address), for the owners to name.
   */
  async emailGuardianStatus(organizationId: string, accountId: string) {
    const vault = await this.multisigOf(organizationId, accountId);
    if (!vault) return null;
    if (!this.mailboxes || !this.chain.emailRecovery) throw new ApiError(409, "unsupported", "Mailbox guardians are not offered on this server");
    const id = vault.treasury.vaultAccountId;
    return { ...this.mailboxes.guardianInstructions(id), contract: this.chain.emailRecovery, proved: this.mailboxes.guardianOf(id) };
  }

  private async notMultisig(input: { organizationId: string; accountId: string }) {
    if (!(await this.treasury(input.organizationId, input.accountId))) return null;
    throw new ApiError(409, "owners_unsupported", "This account's owners are a DAO: move it to its vault's multisig first");
  }

  /** How long owner changes wait from now on (0: at once), under the council's veto; itself behind the current delay. */
  async setOwnerDelay(input: { organizationId: string; accountId: string; keyId: string; seconds: number }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    if (!vault) {
      if (!(await this.treasury(input.organizationId, input.accountId))) return null;
      throw new ApiError(409, "owners_unsupported", "This account's owners are a DAO: its vault holds no owners to delay");
    }
    return this.create({ ...input, kind: "owners.delay", summary: input.seconds === 0 ? "Owner changes apply at once" : `Owner changes wait ${input.seconds} s`, multisig: { SetOwnerDelay: { seconds: String(input.seconds) } } });
  }

  async setThreshold(input: { organizationId: string; accountId: string; keyId: string; threshold: number; agentsAlone?: boolean | undefined }) {
    const vault = await this.multisigOf(input.organizationId, input.accountId);
    if (vault) {
      if (input.threshold > vault.owners.length) throw new ApiError(409, "threshold_too_high", `There are ${vault.owners.length} owners`);
      return this.setOwners(input, "threshold.set", `${input.threshold} owner(s) decide`, { owners: vault.owners, threshold: input.threshold });
    }
    const found = await this.policyOf(input.organizationId, input.accountId);
    if (!found) return null;
    if (input.threshold > found.members.length) throw new ApiError(409, "threshold_too_high", `There are ${found.members.length} owners`);
    // The owners' role must follow the DAO's default policy for the change to be theirs.
    const role = this.ownersRole(found.policy);
    if (Object.keys(role.vote_policy).length > 0) throw new ApiError(409, "owners_unsupported", "The owners' role has its own vote policy; change it in the console");
    return this.create({
      organizationId: input.organizationId,
      accountId: input.accountId,
      keyId: input.keyId,
      kind: "threshold.set",
      summary: `${input.threshold} owner(s) decide`,
      daoKind: { ChangePolicyUpdateDefaultVotePolicy: { vote_policy: { weight_kind: "RoleWeight", quorum: "0", threshold: String(input.threshold) } } },
    });
  }

  /** Stops the agent in every role it holds now, as soon as one council member signs. */
  async suspend(input: { organizationId: string; accountId: string; keyId: string; member: string }) {
    const treasury = await this.treasury(input.organizationId, input.accountId);
    if (!treasury) return null;
    const roles = await this.read(() => heldRoles((account, method, args) => this.chain.view(account, method, args, "optimistic"), treasury.vaultAccountId, input.member));
    if (roles.length === 0) throw new ApiError(409, "nothing_to_suspend", "The agent holds no active role on this account");
    if (roles.length > MAX_SUSPEND_ROLES) throw new ApiError(409, "too_many_roles", `More than ${MAX_SUSPEND_ROLES} roles: suspend them from the console`);
    // A vault that is its own multisig takes no call from the council; its owners may not call
    // `suspend_member` either (not one of the vault's owner methods): they take the roles away, as
    // a rule change, after the rule delay.
    if (isMultisig(treasury)) {
      // From the version with `suspend_member` among the owner methods: one owner, at once.
      if (await this.read(() => this.supportsImmediateSuspension(treasury.vaultAccountId))) {
        const calls: VaultCall[] = roles.map((role) => ({ method: "suspend_member" as const, role, member: input.member }));
        // Version 13: its signatures still usable are revoked in the same action (90 Tgas, 150 with
        // the hard revocation's transactions; within the action's 250 with five roles at most).
        const revoke = roles.length <= 5 && await this.read(() => this.supportsRevocation(treasury.vaultAccountId));
        if (revoke) calls.push({ method: "revoke_typed_data", member: input.member, ...(await this.revocationFees(treasury.vaultAccountId, input.member)) });
        return this.create({ ...input, kind: SUSPEND, summary: `Suspend ${input.member} in ${roles.join(", ")}${revoke ? " and revoke its signatures" : ""} (at once, one owner is enough)`, calls });
      }
      return this.create({ ...input, kind: SUSPEND, summary: `Take ${roles.join(", ")} from ${input.member} (after the rule delay)`, changes: roles.map((role) => ({ RevokeMembership: { role, member: input.member } }) as RuleChange) });
    }
    return this.create({ ...input, kind: SUSPEND, summary: `Suspend ${input.member} in ${roles.join(", ")}`, suspend: { member: input.member, roles } });
  }

  /**
   * The vault's rule changes, newest first, as the vault keeps them (`list_rule_changes`): queued,
   * executed, vetoed or expired. The cursor is the vault's sequence number to read before.
   */
  async ruleChanges(organizationId: string, accountId: string, limit: number, cursor: string | null) {
    const treasury = await this.treasury(organizationId, accountId);
    if (!treasury) return null;
    const id = treasury.vaultAccountId;
    if (cursor !== null && !/^[1-9][0-9]{0,15}$/.test(cursor)) throw new ApiError(400, "invalid_cursor", "cursor: from a previous page's next_cursor");
    const take = Math.min(Math.max(1, limit), 50);
    const start = cursor !== null ? Number(cursor) : Number(await this.read(() => this.chain.view<number | string>(id, "rule_sequence", {}, "optimistic"))) + 1;
    const rules = await this.read(() => this.chain.view<Array<QueuedRule & { queue_id: number[]; expires_at_ns: string }>>(id, "list_rule_changes", { before: start, limit: take }, "optimistic"));
    const states = { Queued: "queued", Executed: "executed", Vetoed: "vetoed", Expired: "expired" } as const;
    return {
      data: rules.map((rule) => ({
        id: Buffer.from(rule.queue_id).toString("hex"),
        kind: typeof rule.change === "string" ? rule.change : Object.keys(rule.change as object)[0] ?? "unknown",
        state: states[rule.state as keyof typeof states] ?? "expired",
        execute_after: new Date(Number(BigInt(rule.execute_after_ns) / 1_000_000n)).toISOString(),
        action_id: null,
      })),
      next_cursor: start - take > 1 ? String(start - take) : null,
    };
  }

  /** The account's roles, those queued included (null: no such account). */
  async roleNames(organizationId: string, accountId: string): Promise<Set<string> | null> {
    const treasury = await this.treasury(organizationId, accountId);
    if (!treasury) return null;
    return this.read(() => liveRoleNames((account, method, args) => this.chain.view(account, method, args, "optimistic"), treasury.vaultAccountId));
  }

  async payees(organizationId: string, accountId: string): Promise<{ address: string; label: string }[] | null> {
    const treasury = await this.treasury(organizationId, accountId);
    if (!treasury) return null;
    const entries = await this.read(() => this.chain.view<{ address: number[]; label: string }[]>(treasury.vaultAccountId, "get_address_list", { list: "suppliers" }, "optimistic"));
    return entries.map((entry) => ({ address: getAddress(`0x${Buffer.from(entry.address).toString("hex")}`), label: entry.label }));
  }
}
