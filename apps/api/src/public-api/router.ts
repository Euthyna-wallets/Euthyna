import { Hono, type Context, type Next } from "hono";
import { canonicalSigner } from "@euthyna/sdk/owner-actions";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { bitcoinKeyOf, BitcoinFundsError, layOut, type BitcoinApi } from "../bitcoin.js";
import { BASE_CHAIN_ID, BASE_EXECUTOR } from "../evm-chains.js";

import type { RateLimiter } from "../rate-limit.js";
import type { AccountDirectory } from "./accounts.js";
import type { OperationDirectory } from "./operations.js";
import type { RoleDirectory } from "./roles.js";
import { createAgentSchema, type PublicAgents } from "./agents.js";
import { createAccountSchema, creationRequestSchema, NEAR_APPS_LABEL, walletCalls, type AccountCreation } from "./account-creation.js";
import { resolveNetwork, type ServerNetwork } from "./networks.js";
import { kitChanges, listKits, profileRoles } from "./kits.js";
import { registryView } from "@euthyna/sdk/protocols";
import { builtTransactionOf, builtTransactionText, extractTransaction, parsePsbt, psbtOfBuilt, serializePsbt, signPsbt, type BitcoinBuiltTransaction } from "@euthyna/sdk/psbt";
import { describeNearTransactions, describeSolanaTransactions, type BitcoinTransactionRequest, personalMessage, personalMessageText, type DaoTransactionDraft } from "@euthyna/sdk/roles";
import { base58Encode } from "@euthyna/sdk/solana";
import { knownTypedData, readTypedData, TypedDataRefused } from "@euthyna/sdk/typed-data";
import { heldOperationView, liveSignatureView, type HeldOnChain, type TypedOperationOnChain } from "./holds.js";
import { type AccountBank, beneficiarySchema, onboardingSchema } from "./bank.js";
import { roleBlocksChanges, roleBlocksSchema } from "./role-blocks.js";
import { grantChanges, membershipGrantSchema, PAYEE_LIST, payeeSchema, roleChanges, roleNameSchema, roleWriteSchema, type OwnerActions } from "./owner-actions.js";
import type { WebhookService } from "./webhooks.js";
import { ApiError, errorResponse } from "./errors.js";
import { idempotencyKey, once, requestHash, type IdempotencyStore } from "./idempotency.js";
import { RIGHTS, type IntegratorKeyStore, type IntegratorKeyView, type Right } from "./keys.js";

export interface PublicApiDependencies {
  keys: IntegratorKeyStore;
  idempotency: IdempotencyStore;
  accounts: AccountDirectory;
  operations: OperationDirectory;
  roles?: RoleDirectory;
  agents?: Pick<PublicAgents, "list" | "create">;
  creation?: Pick<AccountCreation, "challenge" | "create" | "creationRequest"> & { network: ServerNetwork; evmChains: number[] };
  actions?: Pick<OwnerActions, "create" | "get" | "sign" | "agentAccount" | "ownersOf" | "addOwner" | "addSigner" | "signerProofRequest" | "vetoRequest" | "humanVeto" | "removeOwner" | "setThreshold" | "suspend" | "payees" | "roleNames" | "ruleChanges" | "setOwnerDelay" | "moveToMultisig" | "recoveryOf" | "setRecovery" | "cancelRecovery" | "recoveryChallenge" | "approveRecovery" | "emailGuardian" | "emailGuardianStatus" | "list">;
  webhooks?: Pick<WebhookService, "list" | "create" | "remove" | "verificationKey">;
  /** The account's bank account at the partner (bank.ts); absent: no partner on this server. */
  bank?: Pick<AccountBank, "view" | "startOnboarding" | "openIban" | "rails" | "enableChanges" | "beneficiaryChanges" | "simulateDeposit">;
  /**
   * Would this agent's call be allowed now? The same answer as the agent's own
   * `POST /v1/operations/check`; null when the agent is not on that account.
   */
  check?: (organizationId: string, accountId: string, agentId: string, request: unknown) => Promise<Record<string, unknown> | null>;
  /** The vault versions published on Nomos, oldest first: what an account's code hash is checked against. */
  vaultVersions?: () => Promise<VaultVersion[]>;
  /**
   * The owners' EVM transactions as the vault takes them (gas estimated from the account's own
   * wallet), with their description in clear. Absent: this server builds none.
   */
  transactionDrafts?: (vault: string, transactions: EvmTransactionInput[]) => Promise<{ drafts: DaoTransactionDraft[]; title: string; details: string[] }>;
  /** The owners' Solana or NEAR transactions as the vault keeps them, newest first. */
  ownerTransactions?: (vault: string, chain: "solana" | "near" | "typed-data", before: number | null, limit: number) => Promise<Array<Record<string, unknown>>>;
  /** A view of a vault; null when its version has no such method. Absent: this server reads no vault. */
  vaultView?: <T>(vault: string, method: string, args: Record<string, unknown>) => Promise<T | null>;
  /** Bitcoin's coins and fees, for the owners' sends. */
  bitcoin?: BitcoinApi;
  /** Whether the vault's version takes owners' Solana and NEAR transactions; absent: not checked. */
  ownerTransactionsSupported?: (vault: string, method?: string) => Promise<boolean>;
  limiter: RateLimiter;
  now?: () => Date;
}

type Variables = { integrator: IntegratorKeyView };

/** An EVM transaction the owners send from the account's wallet, as a dApp asks for it. */
export type EvmTransactionInput = { chainId: number; to: string; value?: string | undefined; data?: string | undefined; gas?: string | undefined };

/** A vault version published on Nomos (`versions`): public data, no secret. */
export type VaultVersion = { code_hash: string; size: number; notes: string; published_at: string };

/** Nomos's `versions` view as the API returns it: numbered from 1, newest first. */
export function vaultVersionsView(raw: Array<{ code_hash: string; size: number; notes: string; published_at_ns: string }>): VaultVersion[] {
  return raw.map((version) => ({
    code_hash: version.code_hash,
    size: Number(version.size),
    notes: version.notes,
    published_at: new Date(Number(BigInt(version.published_at_ns) / 1_000_000n)).toISOString(),
  }));
}

export interface PublicApiOptions {
  /**
   * The console's mount (`/v1/console/api`): the caller is the signed-in member, given the rights
   * of their place in the organization, and no integrator key is read. Only mounted behind the
   * console's origin check, so a cookie never answers a cross-site request.
   */
  identify?: (headers: Headers) => Promise<IntegratorKeyView | null>;
}
type PublicContext = Context<{ Variables: Variables }>;

export function keyView(key: IntegratorKeyView) {
  return {
    id: key.id,
    name: key.name,
    prefix: key.prefix,
    rights: key.rights,
    created_at: key.createdAt.toISOString(),
    expires_at: key.expiresAt.toISOString(),
    last_used_at: key.lastUsedAt?.toISOString() ?? null,
  };
}

export const createKeySchema = z.strictObject({
  name: z.string().min(1).max(64),
  rights: z.array(z.enum(RIGHTS)).min(1),
  expires_in_days: z.number().int().min(1).max(365).default(90),
});

export async function body<T>(context: Context, schema: z.ZodType<T>): Promise<T> {
  const contentType = (context.req.header("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) throw new ApiError(415, "invalid_request", "Content-Type: application/json");
  let raw: unknown;
  try {
    raw = await context.req.json();
  } catch {
    throw new ApiError(400, "invalid_request", "The body is not JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(400, "invalid_request", "The body does not match the contract", {
      issues: parsed.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    });
  }
  return parsed.data;
}

/** A body already read (an idempotent POST/PUT), checked against the contract. */
export function parse<T>(raw: string, schema: z.ZodType<T>): T {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ApiError(400, "invalid_request", "The body is not JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ApiError(400, "invalid_request", "The body does not match the contract", {
      issues: parsed.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    });
  }
  return parsed.data;
}

/** A multisig vault's signer (contracts/vault/src/signers.rs): a NEAR key, an EVM or Solana wallet, a passkey. */
const signerSchema = z.string().max(400).refine((value) => {
  try {
    canonicalSigner(value);
    return true;
  } catch {
    return false;
  }
}, "ed25519:<base58>, evm:0x<40 hex>, solana:<base58>, passkey:<rp id>:<base64url key> or passkey-android:<rp id>:<key>:<base64url sha256 of the app certificate>").transform((value) => canonicalSigner(value));
/** A signature as the wallet returned it; a passkey's comes with its authenticator data and client data. */
const signedSchema = {
  signature: z.string().min(1).max(400),
  authenticator_data: z.string().min(1).max(1_400).optional(),
  client_data_json: z.string().min(1).max(1_400).optional(),
};

/** A new owner's proof: a NEP-413 signature by a full-access key of its NEAR account (`OwnerProof`, near). */
const ownerProofSchema = z.object({
  kind: z.string(),
}).passthrough().transform((value, ctx) => {
  if (value.kind !== "wallet") {
    ctx.addIssue({ code: "custom", message: "kind must be wallet: an owner signs with a key of its account" });
    return z.NEVER;
  }
  const parsed = z.strictObject({
    kind: z.literal("wallet"),
    address: z.string().regex(/^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/),
    public_key: z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,50}$/),
    signature: z.string().min(1).max(200),
    nonce: z.string().min(1).max(64),
  }).safeParse(value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
    return z.NEVER;
  }
  return parsed.data;
});

/** A Solana compact-u16 at `at`: its value and length, or null. */
function compactU16(bytes: Uint8Array, at: number): [number, number] | null {
  let value = 0;
  for (let i = 0; i < 3; i++) {
    const byte = bytes[at + i];
    if (byte === undefined) return null;
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return [value, i + 1];
  }
  return null;
}

/** The message of a Solana transaction as wallets get it: its signatures (a count, 64 bytes each), then the message. */
export function solanaMessageOf(wire: Uint8Array): Uint8Array | null {
  const count = compactU16(wire, 0);
  if (!count) return null;
  const start = count[1] + 64 * count[0];
  return wire.length > start ? wire.subarray(start) : null;
}

/** Why the vault would refuse this message from the account's Solana address, or null. */
export function solanaPayerProblem(message: Uint8Array, address: string): string | null {
  if (message.length > 1232 - 65) return "too large";
  let at = 0;
  if (message[0] === 0x80) at = 1;
  else if ((message[0] ?? 0) & 0x80) return "an unsupported message version";
  // The account signs alone (the vault then writes a fresh blockhash) or among at most 8 signers
  // (vault version 15: the message is signed as it is, and the others add their signatures).
  const signers = message[at] ?? 0;
  if (signers < 1 || signers > 8) return "it must have 1 to 8 signers, the account's Solana address among them";
  if (message.length + 1 + 64 * signers > 1232) return "too large";
  at += 3;
  const count = compactU16(message, at);
  if (!count || count[0] < signers || message.length < at + count[1] + 32 * count[0] + 32) return "not a Solana message";
  at += count[1];
  for (let index = 0; index < signers; index += 1) {
    if (base58Encode(Array.from(message.subarray(at + 32 * index, at + 32 * index + 32))) === address) return null;
  }
  return signers === 1 ? "its fee payer must be the account's Solana address" : "the account's Solana address must be one of its signers";
}

/** The longest `wait` a read accepts, in seconds: under the edge's own time limit. */
export const MAX_WAIT_SECONDS = 25;
const WAIT_STEP_MS = 2_000;

/**
 * `?wait=<seconds>` on a read: the answer comes once `done` holds or the wait is over, whichever
 * is first, and is then whatever the resource is at that moment. Without `wait`, one read.
 */
async function settled<T>(wait: string | undefined, read: () => Promise<T>, done: (value: T) => boolean, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))): Promise<T> {
  let value = await read();
  if (wait === undefined) return value;
  const seconds = Number(wait);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_WAIT_SECONDS) throw new ApiError(400, "invalid_request", `wait: 1 to ${MAX_WAIT_SECONDS} seconds`);
  const until = Date.now() + seconds * 1_000;
  while (!done(value) && Date.now() + WAIT_STEP_MS <= until) {
    await sleep(WAIT_STEP_MS);
    value = await read();
  }
  return value;
}

const limit = (value: string | undefined) => {
  if (value === undefined) return 30;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new ApiError(400, "invalid_request", "limit: 1 to 100");
  return n;
};

/**
 * The public API (api/openapi.yaml), mounted at `/v1`. Every route here
 * needs an integrator key (`Authorization: Bearer eut_…`) with the right its
 * operation names; errors have the contract's one shape.
 */
export function publicApi(deps: PublicApiDependencies, options: PublicApiOptions = {}): Hono<{ Variables: Variables }> {
  const now = deps.now ?? (() => new Date());
  const app = new Hono<{ Variables: Variables }>();

  const authenticate = async (context: PublicContext, next: Next) => {
    let key: IntegratorKeyView | null;
    if (options.identify) {
      // The console's mount: its session, never a key, names the caller.
      key = await options.identify(context.req.raw.headers);
      if (!key) throw new ApiError(401, "unauthorized", "Sign in to the console");
    } else {
      const header = context.req.header("authorization") ?? "";
      const match = /^Bearer (\S+)$/.exec(header);
      key = match ? await deps.keys.verify(match[1]!, now()) : null;
      if (!key) throw new ApiError(401, "unauthorized", "A valid integrator key is required (Authorization: Bearer eut_…)");
    }
    if (!(await deps.limiter.allow(`integrator:${key.id}`))) throw new ApiError(429, "rate_limited", "Too many requests for this key");
    context.set("integrator", key);
    await next();
  };
  const right = (needed: Right) => async (context: PublicContext, next: Next) => {
    if (!context.get("integrator").rights.includes(needed)) {
      throw new ApiError(403, "forbidden", `This key does not have the ${needed} right`);
    }
    await next();
  };

  app.use("/keys", authenticate);
  app.use("/keys/*", authenticate);
  app.use("/accounts", authenticate);
  app.use("/accounts/*", authenticate);
  app.use("/operations", authenticate);
  app.use("/operations/*", authenticate);
  app.use("/actions/*", authenticate);
  app.use("/kits", authenticate);
  app.use("/protocols", authenticate);
  app.use("/vault-versions", authenticate);
  app.use("/webhooks", authenticate);
  app.use("/webhooks/*", authenticate);

  app.get("/keys", right("admin"), async (context) => {
    const keys = await deps.keys.list(context.get("integrator").organizationId);
    return context.json({ data: keys.map(keyView) });
  });
  app.post("/keys", right("admin"), async (context) => {
    const caller = context.get("integrator");
    const input = await body(context, createKeySchema);
    const { key, secret } = await deps.keys.create({
      organizationId: caller.organizationId,
      name: input.name,
      rights: input.rights,
      expiresInDays: input.expires_in_days,
      createdByKeyId: caller.id,
    });
    return context.json({ ...keyView(key), secret }, 201);
  });
  app.delete("/keys/:key_id", right("admin"), async (context) => {
    const revoked = await deps.keys.revoke(context.get("integrator").organizationId, context.req.param("key_id") ?? "", now());
    if (!revoked) throw new ApiError(404, "not_found", "No such key");
    return context.body(null, 204);
  });

  app.get("/accounts", right("read"), async (context) => {
    const page = await deps.accounts.list(context.get("integrator").organizationId, context.req.query("cursor"), limit(context.req.query("limit")));
    return context.json(page);
  });
  app.get("/accounts/:account_id", right("read"), async (context) => {
    const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!account) throw new ApiError(404, "not_found", "No such account");
    return context.json(account);
  });

  app.get("/accounts/:account_id/wallets", right("read"), async (context) => {
    const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!account) throw new ApiError(404, "not_found", "No such account");
    return context.json({ data: account.wallets });
  });
  app.get("/accounts/:account_id/rule-changes", right("read"), async (context) => {
    const page = await actions().ruleChanges(context.get("integrator").organizationId, context.req.param("account_id") ?? "", limit(context.req.query("limit")), context.req.query("cursor") ?? null);
    if (!page) throw new ApiError(404, "not_found", "No such account");
    return context.json(page);
  });

  const roles = () => {
    if (!deps.roles) throw new ApiError(503, "unavailable", "Roles cannot be read on this server");
    return deps.roles;
  };
  app.get("/accounts/:account_id/roles", right("read"), async (context) => {
    const list = await roles().list(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!list) throw new ApiError(404, "not_found", "No such account");
    return context.json({ data: list });
  });
  app.get("/accounts/:account_id/roles/:role", right("read"), async (context) => {
    const name = context.req.param("role") ?? "";
    // The vault takes any name of at most 64 characters.
    if (name.length < 1 || [...name].length > 64) throw new ApiError(400, "invalid_request", "role: 1 to 64 characters");
    const role = await roles().get(context.get("integrator").organizationId, context.req.param("account_id") ?? "", name);
    if (role === "no_account") throw new ApiError(404, "not_found", "No such account");
    if (!role) throw new ApiError(404, "not_found", "No such role");
    return context.json(role);
  });

  const actions = () => {
    if (!deps.actions) throw new ApiError(503, "unavailable", "Owner actions are not available on this server");
    return deps.actions;
  };
  /** A new role's name: what Euthyna lets an action create (the vault takes more). */
  const newRoleName = (context: PublicContext) => {
    const name = context.req.param("role") ?? "";
    if (!roleNameSchema.safeParse(name).success) throw new ApiError(400, "invalid_request", "role: 1 to 64 of a-z, 0-9, _ and -");
    return name;
  };
  /** Creates an action once per Idempotency-Key; 202 with the action, 404 when the account is not the caller's. */
  const propose = (
    context: PublicContext,
    build: (raw: string) => Promise<{ kind: string; summary: string } & ({ changes: NonNullable<Parameters<OwnerActions["create"]>[0]["changes"]> } | { calls: NonNullable<Parameters<OwnerActions["create"]>[0]["calls"]> })>,
  ) =>
    decide(context, async (raw, base) => actions().create({ ...base, ...(await build(raw)) }));
  /** Runs an owner decision once per Idempotency-Key: 202 with the action, 404 when the account is not the caller's. */
  const decide = (
    context: PublicContext,
    make: (raw: string, base: { organizationId: string; accountId: string; keyId: string }) => Promise<unknown>,
  ) =>
    idempotent(context, deps.idempotency, now(), async (raw) => {
      const caller = context.get("integrator");
      const action = await make(raw, { organizationId: caller.organizationId, accountId: context.req.param("account_id") ?? "", keyId: caller.id });
      if (!action) throw new ApiError(404, "not_found", "No such account");
      return { status: 202, body: action };
    });
  /** Owners would sign for nothing on a vault from before these methods: they move it first. */
  const requireOwnerTransactions = async (vault: string, method = "list_owner_near_transactions") => {
    if (deps.ownerTransactionsSupported && !(await deps.ownerTransactionsSupported(vault, method))) {
      throw new ApiError(409, "vault_outdated", "This account's vault version does not sign Solana or NEAR transactions for apps: move it to the latest version first (PUT /v1/accounts/{account_id}/version)");
    }
  };
  const ownerTransactionList = async (context: PublicContext, chain: "solana" | "near" | "typed-data") => {
    if (!deps.ownerTransactions) throw new ApiError(503, "unavailable", "This server reads no vault");
    const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!account) throw new ApiError(404, "not_found", "No such account");
    const cursor = context.req.query("cursor");
    if (cursor !== undefined && !/^[1-9][0-9]{0,15}$/.test(cursor)) throw new ApiError(400, "invalid_request", "cursor: a sequence number");
    const size = limit(context.req.query("limit"));
    const data = await deps.ownerTransactions(account.vault, chain, cursor ? Number(cursor) : null, size);
    const last = data.at(-1) as { sequence?: number } | undefined;
    return context.json({ data, next_cursor: data.length === size && last?.sequence && last.sequence > 1 ? String(last.sequence) : null });
  };
  const agentAccount = async (context: PublicContext) => {
    const account = await actions().agentAccount(context.get("integrator").organizationId, context.req.param("account_id") ?? "", context.req.param("agent_id") ?? "");
    if (!account) throw new ApiError(404, "not_found", "No such agent on this account");
    return account;
  };

  /** Vault version 14: known EIP-712 messages, owners' co-signatures and vetoes. */
  const supportsKnownTypedData = async (vault: string) =>
    Boolean(deps.vaultView) && (await deps.vaultView!<unknown>(vault, "get_typed_data_app_data", { role: "-" })) !== null;
  /** Vault version 15: personal messages, several Solana signers, price floors. */
  const supportsVersion15 = async (vault: string) =>
    Boolean(deps.vaultView) && (await deps.vaultView!<unknown>(vault, "get_typed_data_min_prices", { role: "-" })) !== null;
  /** Vault version 18: Bitcoin payments under a role, messages signed by the Bitcoin address. */
  const supportsVersion18 = async (vault: string) =>
    Boolean(deps.vaultView) && (await deps.vaultView!<unknown>(vault, "get_bitcoin_permissions", { role: "-" })) !== null;
  const vaultView = () => {
    if (!deps.vaultView) throw new ApiError(503, "unavailable", "This server reads no vault");
    return deps.vaultView;
  };
  /** Agents' operations their role holds for a co-signer or a delay (vault version 13; none before). */
  app.get("/accounts/:account_id/held-operations", right("read"), async (context) => {
    const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!account) throw new ApiError(404, "not_found", "No such account");
    const holds = (await vaultView()<HeldOnChain[]>(account.vault, "list_held_operations", { limit: 50 })) ?? [];
    const now = (deps.now ?? (() => new Date()))().getTime();
    return context.json({ data: holds.map((hold) => heldOperationView(hold, now)) });
  });
  const hex32 = (value: string | undefined, what: string) => {
    const hex = (value ?? "").replace(/^0x/, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new ApiError(400, "invalid_request", `${what}: 32 bytes, hex`);
    return Array.from(Buffer.from(hex, "hex"));
  };
  const requireVersion14 = async (vault: string) => {
    if (!(await supportsKnownTypedData(vault))) throw new ApiError(409, "vault_outdated", "This needs vault version 14: move the account to the latest version first");
  };
  /**
   * One owner who is a person co-signs an agent's operation its role holds (or an EVM operation
   * waiting for a co-signature): owners with EVM, Solana or passkey keys co-sign this way (v14).
   */
  app.post("/accounts/:account_id/held-operations/:op_id/co-signature", right("admin"), (context) =>
    propose(context, async () => {
      const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
      if (!account) throw new ApiError(404, "not_found", "No such account");
      await requireVersion14(account.vault);
      const opId = hex32(context.req.param("op_id"), "op_id");
      const hold = await vaultView()<{ needs_cosign: boolean; cosigned_by: string | null }>(account.vault, "get_held_operation", { op_id: opId });
      if (hold && !hold.needs_cosign) throw new ApiError(409, "no_cosignature_needed", "This operation waits for its delay, not for a co-signature");
      if (hold?.cosigned_by) throw new ApiError(409, "already_cosigned", "Already co-signed");
      const method = hold ? "co_sign_held" as const : "co_sign" as const;
      return { kind: "operation.co_sign", summary: `Co-sign the ${hold ? "held " : ""}operation ${context.req.param("op_id")}`, calls: [{ method, opId }] };
    }));
  /** The owners, at their threshold, veto a rule change waiting for its delay (vault version 14). */
  app.post("/accounts/:account_id/rule-changes/:queue_id/veto", right("admin"), (context) =>
    propose(context, async () => {
      const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
      if (!account) throw new ApiError(404, "not_found", "No such account");
      await requireVersion14(account.vault);
      const queueId = hex32(context.req.param("queue_id"), "queue_id");
      return { kind: "rule.veto", summary: `Veto the rule change ${context.req.param("queue_id")}`, calls: [{ method: "veto_rule_change" as const, queueId }] };
    }));
  /** The EIP-712 signatures an agent obtained that may still be used (vault version 13; none before). */
  app.get("/accounts/:account_id/agents/:agent_id/live-signatures", right("read"), async (context) => {
    const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!account) throw new ApiError(404, "not_found", "No such account");
    const member = await agentAccount(context);
    const view = vaultView();
    const live = (await view<Array<{ op_id: number[]; valid_until: number }>>(account.vault, "get_live_typed_data", { member })) ?? [];
    const ops = await Promise.all(live.map((item) => view<TypedOperationOnChain>(account.vault, "get_typed_data_operation", { op_id: item.op_id })));
    return context.json({ data: live.map((item, index) => liveSignatureView(item, ops[index] ?? null)) });
  });

  app.put("/accounts/:account_id/roles/:role", right("admin"), (context) => {
    const name = newRoleName(context);
    return propose(context, async (raw) => ({ kind: "role.put", summary: `Set the role ${name}`, changes: roleChanges(name, parse(raw, roleWriteSchema)) }));
  });
  // The console's role editor: blocks (pay, swap, lend, wrap…) compiled as the kits compile theirs.
  app.put("/accounts/:account_id/roles/:role/blocks", right("admin"), (context) => {
    const name = newRoleName(context);
    return propose(context, async (raw) => {
      const input = parse(raw, roleBlocksSchema);
      if (input.clear_bitcoin || input.blocks.some((block) => block.kind === "bitcoin-transfer")) {
        const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
        if (!account) throw new ApiError(404, "not_found", "No such account");
        if (!(await supportsVersion18(account.vault))) throw new ApiError(409, "vault_outdated", "Bitcoin payments by a role need vault version 18: move the account to the latest version first");
      }
      return { kind: "role.put", summary: `Set the role ${name}`, changes: roleBlocksChanges(name, input, creation().network) };
    });
  });
  app.get("/accounts/:account_id/actions", right("read"), async (context) => {
    const page = await actions().list(context.get("integrator").organizationId, context.req.param("account_id") ?? "", limit(context.req.query("limit")));
    if (!page) throw new ApiError(404, "not_found", "No such account");
    return context.json(page);
  });
  app.post("/accounts/:account_id/agents/:agent_id/check", right("read"), async (context) => {
    if (!deps.check) throw new ApiError(503, "unavailable", "Checks are not available on this server");
    const request = await body(context, z.record(z.string(), z.unknown()));
    const answer = await deps.check(context.get("integrator").organizationId, context.req.param("account_id") ?? "", context.req.param("agent_id") ?? "", request);
    if (!answer) throw new ApiError(404, "not_found", "No such agent on this account");
    return context.json(answer);
  });
  app.delete("/accounts/:account_id/roles/:role", right("admin"), (context) => {
    const name = newRoleName(context);
    return propose(context, async () => ({ kind: "role.delete", summary: `Remove the role ${name}`, changes: [{ RemoveRole: { role: name } }] }));
  });
  /** The roles a membership names: the role itself, or each role of a kit's profile. */
  const membershipRoles = async (context: PublicContext, name: string) => {
    const names = await actions().roleNames(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!names || names.has(name)) return [name];
    const roles = profileRoles(name, names);
    return roles.length ? roles : [name];
  };
  const named = (name: string, roles: string[]) => (roles.length === 1 && roles[0] === name ? `the role ${name}` : `the profile ${name} (${roles.join(", ")})`);
  app.put("/accounts/:account_id/agents/:agent_id/memberships/:role", right("admin"), (context) => {
    const name = newRoleName(context);
    return propose(context, async (raw) => {
      const member = await agentAccount(context);
      const grant = parse(raw || "{}", membershipGrantSchema);
      const roles = await membershipRoles(context, name);
      return { kind: "membership.grant", summary: `Give ${member} ${named(name, roles)}`, changes: roles.flatMap((role) => grantChanges(role, member, grant)) };
    });
  });
  app.delete("/accounts/:account_id/agents/:agent_id/memberships/:role", right("admin"), (context) => {
    const name = newRoleName(context);
    return propose(context, async () => {
      const member = await agentAccount(context);
      const roles = await membershipRoles(context, name);
      return { kind: "membership.revoke", summary: `Take ${named(name, roles)} from ${member}`, changes: roles.map((role) => ({ RevokeMembership: { role, member } })) };
    });
  });
  app.put("/accounts/:account_id/owner-delay", right("admin"), (context) =>
    decide(context, async (raw, base) => {
      const { seconds } = parse(raw, z.strictObject({ seconds: z.number().int().min(0).max(90 * 86_400) }));
      return actions().setOwnerDelay({ ...base, seconds });
    }));
  app.post("/accounts/:account_id/multisig", right("admin"), (context) =>
    decide(context, async (raw, base) => {
      const input = parse(raw || "{}", z.strictObject({
        owners: z.array(z.strictObject({ kind: z.literal("wallet"), address: z.string().min(2).max(64), public_key: z.string().min(1).max(128), signature: z.string().min(1).max(256), nonce: z.string().min(1).max(64) })).min(1).max(20).optional(),
        threshold: z.number().int().min(1).max(20).optional(),
      }));
      const moved = await actions().moveToMultisig({
        ...base,
        ...(input.owners ? { owners: input.owners.map((owner) => ({ address: owner.address, publicKey: owner.public_key, signature: owner.signature, nonce: owner.nonce })) } : {}),
        ...(input.threshold ? { threshold: input.threshold } : {}),
      });
      return moved && { ...moved.action, stage: moved.stage };
    }));
  // ---- Recovery by guardians ----
  const ownersSchema = z.strictObject({ owners: z.array(signerSchema).min(1).max(20), threshold: z.number().int().min(1).max(20) });
  const accountOf = (context: PublicContext) => ({ organizationId: context.get("integrator").organizationId, accountId: context.req.param("account_id") ?? "" });
  const found = <T>(context: PublicContext, value: T | null) => (value === null ? context.json({ error: { code: "not_found", message: "No such account" } }, 404) : context.json(value as object));
  app.get("/accounts/:account_id/recovery", right("read"), async (context) => {
    const { organizationId, accountId } = accountOf(context);
    return found(context, await actions().recoveryOf(organizationId, accountId));
  });
  app.put("/accounts/:account_id/recovery", right("admin"), (context) =>
    decide(context, async (raw, base) => {
      const recovery = parse(raw, z.strictObject({
        guardians: z.array(z.discriminatedUnion("kind", [
          z.strictObject({ kind: z.literal("key"), public_key: signerSchema }),
          z.strictObject({ kind: z.literal("email"), identity: z.string().regex(/^[0-9a-fA-F]{64}$/) }),
        ])).min(1).max(10),
        threshold: z.number().int().min(1).max(10),
        delay_seconds: z.number().int().min(3_600).max(90 * 86_400),
      }));
      return actions().setRecovery({ ...base, recovery });
    }));
  app.delete("/accounts/:account_id/recovery", right("admin"), (context) => decide(context, async (_raw, base) => actions().setRecovery({ ...base, recovery: null })));
  app.post("/accounts/:account_id/recovery/cancel", right("admin"), (context) => decide(context, async (_raw, base) => actions().cancelRecovery(base)));
  app.post("/accounts/:account_id/recovery/challenge", right("admin"), async (context) => {
    const owners = await body(context, ownersSchema);
    const { organizationId, accountId } = accountOf(context);
    return found(context, await actions().recoveryChallenge(organizationId, accountId, owners));
  });
  app.post("/accounts/:account_id/recovery/approvals", right("admin"), async (context) => {
    const input = await body(context, z.union([
      z.strictObject({ owners: ownersSchema, approvals: z.array(z.strictObject({ public_key: signerSchema, message: z.string().min(1).max(1_024).optional(), ...signedSchema })).min(1).max(10) }),
      z.strictObject({ owners: ownersSchema, email: z.strictObject({ proof: z.string().min(1).max(32_768), public_inputs: z.string().min(1).max(32_768) }) }),
    ]));
    return found(context, await actions().approveRecovery({ ...accountOf(context), ...input }));
  });
  app.get("/accounts/:account_id/recovery/email-guardian", right("admin"), async (context) => {
    const { organizationId, accountId } = accountOf(context);
    return found(context, await actions().emailGuardianStatus(organizationId, accountId));
  });
  app.post("/accounts/:account_id/recovery/email-guardian", right("admin"), async (context) => {
    const input = await body(context, z.strictObject({ proof: z.string().min(1).max(32_768), public_inputs: z.string().min(1).max(32_768) }));
    return found(context, await actions().emailGuardian({ ...accountOf(context), ...input }));
  });
  // EVM transactions from the account's own wallet, as a dApp asks for them (WalletConnect): an owner
  // action like any, then the rule delay (the veto window), then the vault has them signed in order.
  const evmTransaction = z.strictObject({
    // A CAIP-2 id (`eip155:84532`) or the chain's name (`base`), as everywhere else.
    network: z.string().min(1).max(64),
    to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    value: z.string().regex(/^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/).optional(),
    data: z.string().regex(/^0x([0-9a-fA-F]{2}){0,131072}$/).optional(),
    gas: z.string().regex(/^(0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/).optional(),
  });
  app.post("/accounts/:account_id/transactions", right("admin"), (context) =>
    propose(context, async (raw) => {
      if (!deps.transactionDrafts) throw new ApiError(503, "unavailable", "This server sends no transactions");
      const body = parse(raw, z.strictObject({ transactions: z.array(evmTransaction).min(1).max(10), title: z.string().trim().min(1).max(120).optional() }));
      const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
      if (!account) throw new ApiError(404, "not_found", "No such account");
      const asNumber = (value: string | undefined) => (value === undefined ? undefined : BigInt(value).toString());
      const chainOf = (network: string) => {
        const resolved = deps.creation ? resolveNetwork(network, deps.creation.network) : network;
        if (!/^eip155:[1-9][0-9]{0,15}$/.test(resolved)) throw new ApiError(400, "invalid_request", `transactions.network: ${resolved} is not an EVM chain`);
        return Number(resolved.slice("eip155:".length));
      };
      const { drafts, title } = await deps.transactionDrafts(account.vault, body.transactions.map((transaction) => ({
        chainId: chainOf(transaction.network),
        to: transaction.to,
        value: asNumber(transaction.value),
        data: transaction.data,
        gas: asNumber(transaction.gas),
      })));
      return { kind: "account.transactions", summary: body.title ? `${body.title}: ${title}`.slice(0, 200) : title, calls: [{ method: "submit_transactions", transactions: drafts }] };
    }));

  // What a Solana dApp asks the account to sign: the transaction as WalletConnect gives it (base64),
  // its fee payer and only signer the account's Solana address. Signed with a fresh blockhash.
  app.post("/accounts/:account_id/solana-transactions", right("admin"), (context) =>
    propose(context, async (raw) => {
      const body = parse(raw, z.strictObject({
        transactions: z.array(z.strictObject({ transaction: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).max(2_000) })).min(1).max(10),
        title: z.string().trim().min(1).max(120).optional(),
      }));
      const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
      if (!account) throw new ApiError(404, "not_found", "No such account");
      const wallet = account.wallets.find((item) => item.network.startsWith("solana:") && item.address);
      if (!wallet?.address) throw new ApiError(409, "wallet_missing", "The account has no Solana address yet");
      await requireOwnerTransactions(account.vault);
      const messages = body.transactions.map((item, index) => {
        const message = solanaMessageOf(Buffer.from(item.transaction, "base64"));
        const problem = message ? solanaPayerProblem(message, wallet.address!) : "not a Solana transaction";
        if (problem) throw new ApiError(400, "invalid_request", `transactions[${index}]: ${problem}`);
        return Buffer.from(message!).toString("base64");
      });
      // One signer among several: vault version 15.
      const several = messages.some((message) => {
        const bytes = Buffer.from(message, "base64");
        return bytes[bytes[0] === 0x80 ? 1 : 0]! > 1;
      });
      if (several && !(await supportsVersion15(account.vault))) throw new ApiError(409, "vault_outdated", "A transaction with several signers needs vault version 15: move the account to the latest version first");
      const { title, details } = describeSolanaTransactions(messages);
      return { kind: "account.solana_transactions", summary: (body.title ? `${body.title}: ${title}` : `${title} (${details[0]})`).slice(0, 200), calls: [{ method: "submit_solana_transactions", messages }] };
    }));
  app.get("/accounts/:account_id/solana-transactions", right("read"), (context) => ownerTransactionList(context, "solana"));

  // What a NEAR dApp asks the account to sign from its NEAR address for apps: function calls and
  // transfers. The vault writes the transaction (signer, nonce, block hash) when it signs it.
  const nearAction = z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("FunctionCall"),
      method_name: z.string().min(1).max(256),
      args: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/).max(22_000),
      gas: z.string().regex(/^[1-9][0-9]{0,14}$/),
      deposit: z.string().regex(/^(0|[1-9][0-9]{0,38})$/),
    }),
    z.strictObject({ type: z.literal("Transfer"), deposit: z.string().regex(/^(0|[1-9][0-9]{0,38})$/) }),
  ]);
  app.post("/accounts/:account_id/near-transactions", right("admin"), (context) =>
    propose(context, async (raw) => {
      const body = parse(raw, z.strictObject({
        transactions: z.array(z.strictObject({
          receiver_id: z.string().regex(/^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/).min(2).max(64),
          actions: z.array(nearAction).min(1).max(16),
        })).min(1).max(10),
        title: z.string().trim().min(1).max(120).optional(),
      }));
      const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
      if (!account) throw new ApiError(404, "not_found", "No such account");
      if (!account.wallets.some((item) => item.network.startsWith("near:") && item.label === NEAR_APPS_LABEL && item.address)) {
        throw new ApiError(409, "wallet_missing", "The account has no NEAR address for apps yet (POST /accounts/{account_id}/wallets with network near)");
      }
      await requireOwnerTransactions(account.vault);
      const transactions = body.transactions.map((transaction) => ({
        receiverId: transaction.receiver_id,
        actions: transaction.actions.map((action) => action.type === "Transfer"
          ? { type: "Transfer" as const, deposit: action.deposit }
          : { type: "FunctionCall" as const, methodName: action.method_name, args: action.args, gas: action.gas, deposit: action.deposit }),
      }));
      for (const [index, transaction] of transactions.entries()) {
        const gas = transaction.actions.reduce((sum, action) => sum + (action.type === "FunctionCall" ? BigInt(action.gas) : 0n), 0n);
        if (gas > 300_000_000_000_000n) throw new ApiError(400, "invalid_request", `transactions[${index}]: more than 300 Tgas`);
        const args = transaction.actions.reduce((sum, action) => sum + (action.type === "FunctionCall" ? Buffer.from(action.args, "base64").length : 0), 0);
        if (args > 16 * 1024) throw new ApiError(400, "invalid_request", `transactions[${index}]: arguments over 16 KiB`);
      }
      const { title } = describeNearTransactions(transactions);
      return { kind: "account.near_transactions", summary: (body.title ? `${body.title}: ${title}` : title).slice(0, 200), calls: [{ method: "submit_near_transactions", transactions }] };
    }));
  app.get("/accounts/:account_id/near-transactions", right("read"), (context) => ownerTransactionList(context, "near"));

  // What an EVM dApp asks the account to sign as EIP-712 (`eth_signTypedData_v4`): read and refused
  // here when it must be (no chain, too long, a CoW order paying elsewhere), then the vault computes
  // the digest itself from the two hashes and signs it with the account's EVM key after the delay.
  app.post("/accounts/:account_id/typed-data", right("admin"), (context) =>
    propose(context, async (raw) => {
      const body = parse(raw, z.strictObject({
        typed_data: z.union([z.string().max(20_000), z.record(z.string(), z.unknown())]),
        title: z.string().trim().min(1).max(120).optional(),
      }));
      const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
      if (!account) throw new ApiError(404, "not_found", "No such account");
      const evm = account.wallets.filter((wallet) => wallet.network.startsWith("eip155:") && wallet.address && wallet.chain_id);
      if (!evm.length) throw new ApiError(409, "wallet_missing", "The account has no EVM address yet");
      await requireOwnerTransactions(account.vault, "list_owner_typed_data");
      let read;
      try {
        read = readTypedData(body.typed_data, evm[0]!.address!, new Date());
      } catch (error) {
        if (error instanceof TypedDataRefused) throw new ApiError(400, "invalid_request", `typed_data: ${error.message}`);
        throw error;
      }
      // The same address signs on every EVM chain: the wallet of the message's chain, else the account's first.
      const chainId = evm.find((wallet) => wallet.chain_id === read.chainId)?.chain_id ?? evm[0]!.chain_id!;
      const base64 = (hex: string) => Buffer.from(hex.slice(2), "hex").toString("base64");
      const summary = body.title ? `${body.title}: ${read.title}` : read.title;
      // Version 14 (audit F4): a known message is written by the vault and read by the owners in
      // words; it needs the account's wallet on the message's own chain.
      const known = evm.some((wallet) => wallet.chain_id === read.chainId) && await supportsKnownTypedData(account.vault)
        ? knownTypedData(body.typed_data, evm[0]!.address!)
        : null;
      return {
        kind: "account.typed_data",
        summary: summary.slice(0, 200),
        calls: known
          ? [{ method: "submit_known_typed_data", messages: [known] }]
          : [{ method: "submit_typed_data", messages: [{ chainId, domainSeparator: base64(read.domainSeparator), structHash: base64(read.structHash) }] }],
      };
    }));
  app.get("/accounts/:account_id/typed-data", right("read"), (context) => ownerTransactionList(context, "typed-data"));

  // Bitcoin (vault version 17): the account's native SegWit address is that of its EVM key; the
  // owners send from it. The server chooses the coins and the fee; the owners' wallets show where
  // each amount goes, and the vault signs exactly that.
  const bitcoinOf = async (context: PublicContext) => {
    const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!account) throw new ApiError(404, "not_found", "No such account");
    const wallet = account.wallets.find((item) => item.network.startsWith("eip155:") && item.address && item.chain_id);
    if (!wallet) throw new ApiError(409, "wallet_missing", "The account's Bitcoin address comes from its EVM key: request an EVM wallet first");
    const address = await vaultView()<string>(account.vault, "get_bitcoin_address", { chain_id: wallet.chain_id });
    if (!address) throw new ApiError(409, "vault_outdated", "Bitcoin needs vault version 17: move the account to the latest version first");
    return { account, chainId: wallet.chain_id!, address };
  };
  const bitcoinApi = () => {
    if (!deps.bitcoin) throw new ApiError(503, "unavailable", "This server reads no Bitcoin network");
    return deps.bitcoin;
  };
  app.get("/accounts/:account_id/bitcoin", right("read"), async (context) => {
    const { address } = await bitcoinOf(context);
    const coins = await bitcoinApi().utxos(address).catch(() => {
      throw new ApiError(502, "upstream_unavailable", "The Bitcoin network could not be read");
    });
    const sum = (list: typeof coins) => String(list.reduce((total, coin) => total + coin.value, 0));
    return context.json({
      network: creation().network === "mainnet" ? "bitcoin" : "bitcoin-testnet4",
      address,
      balance_sats: sum(coins.filter((coin) => coin.confirmed)),
      unconfirmed_sats: sum(coins.filter((coin) => !coin.confirmed)),
      coins: coins.length,
    });
  });
  app.get("/accounts/:account_id/bitcoin-transactions", right("read"), async (context) => {
    const { account } = await bitcoinOf(context);
    const cursor = context.req.query("cursor");
    if (cursor !== undefined && !/^[1-9][0-9]{0,15}$/.test(cursor)) throw new ApiError(400, "invalid_request", "cursor: a sequence number");
    const size = limit(context.req.query("limit"));
    type Kept = { sequence: number; state: string; inputs: unknown[]; outputs: Array<{ address: string; value: string }>; fee: string; signatures: Array<string | null>; execute_after_ns: string; expires_at_ns: string; signed_transaction: string | null; txid: string | null };
    const list = (await vaultView()<Kept[]>(account.vault, "list_owner_bitcoin_transactions", { before: cursor ? Number(cursor) : null, limit: size })) ?? [];
    const data = list.map((tx) => ({
      sequence: tx.sequence,
      state: tx.state === "Signed" ? "signed" : tx.state === "Signing" ? "signing" : "scheduled",
      // One built elsewhere (a PSBT) keeps no outputs here: read it from `bitcoin-psbts`.
      built: tx.outputs.length === 0,
      outputs: tx.outputs,
      fee_sats: tx.fee,
      inputs: tx.inputs.length,
      inputs_signed: tx.signatures.filter(Boolean).length,
      txid: tx.txid,
      signed_transaction: tx.signed_transaction ? Buffer.from(tx.signed_transaction, "base64").toString("hex") : null,
      execute_after: new Date(Number(BigInt(tx.execute_after_ns) / 1_000_000n)).toISOString(),
      expires_at: new Date(Number(BigInt(tx.expires_at_ns) / 1_000_000n)).toISOString(),
    }));
    const last = data.at(-1);
    return context.json({ data, next_cursor: data.length === size && last && last.sequence > 1 ? String(last.sequence) : null });
  });
  app.post("/accounts/:account_id/bitcoin-transactions", right("admin"), (context) =>
    propose(context, async (raw) => {
      const body = parse(raw, z.strictObject({
        payments: z.array(z.strictObject({ to: z.string().min(14).max(90), amount_sats: z.string().regex(/^[1-9][0-9]{0,15}$/) })).min(1).max(7),
        fee_rate: z.number().min(1).max(1_000).optional(),
        title: z.string().trim().min(1).max(120).optional(),
      }));
      const { account, chainId, address } = await bitcoinOf(context);
      const scriptOf = async (to: string, field: string) => {
        const script = await vaultView()<string>(account.vault, "bitcoin_script", { address: to });
        if (!script) throw new ApiError(400, "invalid_request", `${field}: not a Bitcoin address of this network`);
        return script;
      };
      const payments = await Promise.all(body.payments.map(async (payment, index) => {
        const value = Number(payment.amount_sats);
        if (value < 294) throw new ApiError(400, "invalid_request", `payments[${index}].amount_sats: under the network's minimum (294)`);
        return { address: payment.to, value, script: await scriptOf(payment.to, `payments[${index}].to`) };
      }));
      const api = bitcoinApi();
      const [coins, rate, changeScript] = await Promise.all([api.utxos(address), body.fee_rate ?? api.feeRate(), scriptOf(address, "address")]).catch((error: unknown) => {
        if (error instanceof ApiError) throw error;
        throw new ApiError(502, "upstream_unavailable", "The Bitcoin network could not be read");
      });
      let laid;
      try {
        laid = layOut(coins, payments, address, changeScript, rate);
      } catch (error) {
        if (error instanceof BitcoinFundsError) throw new ApiError(409, "insufficient_funds", error.message);
        throw error;
      }
      const transaction: BitcoinTransactionRequest = {
        chain_id: chainId,
        inputs: laid.inputs.map((coin) => ({ txid: coin.txid, vout: coin.vout, value: String(coin.value) })),
        outputs: laid.outputs.map((output) => ({ address: output.address, value: String(output.value) })),
      };
      const total = payments.reduce((sum, payment) => sum + payment.value, 0);
      const summary = `${body.title ? `${body.title}: ` : ""}Send ${(total / 1e8).toFixed(8)} BTC to ${payments.length === 1 ? payments[0]!.address : `${payments.length} addresses`} (fee ${(laid.fee / 1e8).toFixed(8)} BTC)`;
      return { kind: "account.bitcoin_transaction", summary: summary.slice(0, 200), calls: [{ method: "submit_bitcoin_transactions", transactions: [transaction] }] };
    }));

  // A Bitcoin transaction built elsewhere, given as a PSBT (vault version 19): the owners read its
  // outputs and what it spends of the account, the vault signs the account's inputs, and the PSBT
  // comes back with them. Nothing is broadcast here: whoever built it may still have to sign.
  type KeptBitcoin = { sequence: number; state: string; outputs: unknown[]; sighashes: string[]; signatures: Array<string | null>; execute_after_ns: string; expires_at_ns: string };
  app.post("/accounts/:account_id/bitcoin-psbts", right("admin"), (context) =>
    propose(context, async (raw) => {
      const body = parse(raw, z.strictObject({ psbt: z.string().min(20).max(60_000), title: z.string().trim().min(1).max(120).optional() }));
      const { account, chainId, address } = await bitcoinOf(context);
      let transaction: BitcoinBuiltTransaction;
      let text: string;
      try {
        transaction = builtTransactionOf(parsePsbt(body.psbt), { chainId, address });
        text = builtTransactionText(transaction);
      } catch (error) {
        throw new ApiError(400, "invalid_request", `psbt: ${error instanceof Error ? error.message : "not read"}`);
      }
      // The vault's own reading, before the owners are asked: what it would refuse is refused now.
      const refusal = await vaultView()<string | null>(account.vault, "check_bitcoin_built", { transaction });
      if (refusal === null) throw new ApiError(409, "vault_outdated", "This needs vault version 19: move the account to the latest version first");
      if (refusal !== "") throw new ApiError(400, "invalid_request", `psbt: the account does not sign this transaction (${refusal})`);
      const spent = text.split("\n").find((line) => line.startsWith("Spends ")) ?? "";
      const summary = `${body.title ? `${body.title}: ` : ""}Sign a Bitcoin transaction built elsewhere (${transaction.outputs.length} output${transaction.outputs.length === 1 ? "" : "s"}; ${spent.replace(/^Spends/, "spends")})`;
      return { kind: "account.bitcoin_psbt", summary: summary.slice(0, 200), calls: [{ method: "submit_bitcoin_built_transactions", transactions: [transaction] }] };
    }));
  app.get("/accounts/:account_id/bitcoin-psbts", right("read"), async (context) => {
    const { account } = await bitcoinOf(context);
    const cursor = context.req.query("cursor");
    if (cursor !== undefined && !/^[1-9][0-9]{0,15}$/.test(cursor)) throw new ApiError(400, "invalid_request", "cursor: a sequence number");
    const size = limit(context.req.query("limit"));
    const list = (await vaultView()<KeptBitcoin[]>(account.vault, "list_owner_bitcoin_transactions", { before: cursor ? Number(cursor) : null, limit: size })) ?? [];
    // The account's own sends keep their outputs; one built elsewhere keeps none there.
    const data = (await Promise.all(list.filter((tx) => tx.outputs.length === 0).map(async (tx) => {
      const transaction = await vaultView()<BitcoinBuiltTransaction | null>(account.vault, "get_owner_bitcoin_built", { sequence: tx.sequence });
      if (!transaction) return null;
      const signed = tx.signatures.every(Boolean) ? await signedPsbt(transaction, tx) : null;
      return {
        sequence: tx.sequence,
        state: tx.state === "Signed" ? "signed" : tx.state === "Signing" ? "signing" : "scheduled",
        transaction,
        text: builtTransactionText(transaction),
        inputs: tx.signatures.length,
        inputs_signed: tx.signatures.filter(Boolean).length,
        psbt: signed?.psbt ?? null,
        signed_transaction: signed?.raw ?? null,
        txid: signed?.txid ?? null,
        execute_after: new Date(Number(BigInt(tx.execute_after_ns) / 1_000_000n)).toISOString(),
        expires_at: new Date(Number(BigInt(tx.expires_at_ns) / 1_000_000n)).toISOString(),
      };
    }))).filter((item) => item !== null);
    const last = list.at(-1);
    return context.json({ data, next_cursor: list.length === size && last && last.sequence > 1 ? String(last.sequence) : null });
  });
  /** The PSBT with the account's inputs final, and the transaction itself when no input is another party's. */
  const signedPsbt = async (transaction: BitcoinBuiltTransaction, tx: KeptBitcoin) => {
    const der = tx.signatures.map((signature) => Uint8Array.from(Buffer.from(signature!, "base64")));
    const publicKey = await bitcoinKeyOf(`0x${Buffer.from(tx.sighashes[0]!, "base64").toString("hex")}`, der[0]!, transaction.account);
    if (!publicKey) return null;
    const psbt = signPsbt(psbtOfBuilt(transaction), transaction, der, publicKey);
    return { psbt: serializePsbt(psbt), ...(extractTransaction(psbt) ?? { raw: null, txid: null }) };
  };

  // A message signed by the account's Bitcoin address (BIP-322 "simple", vault version 18): a proof
  // of address. The owners read the message itself; its signature is read from
  // `GET …/typed-data` (`kind: bitcoin_message`, `bip322_signature`).
  app.post("/accounts/:account_id/bitcoin-messages", right("admin"), (context) =>
    propose(context, async (raw) => {
      const body = parse(raw, z.strictObject({ message: z.string().min(1).max(4_096), title: z.string().trim().min(1).max(120).optional() }));
      const { account, chainId, address } = await bitcoinOf(context);
      if (!(await supportsVersion18(account.vault))) throw new ApiError(409, "vault_outdated", "This needs vault version 18: move the account to the latest version first");
      const bytes = Buffer.from(body.message, "utf8");
      if (bytes.length > 4_096) throw new ApiError(400, "invalid_request", "message: at most 4096 bytes");
      const message = personalMessage(chainId, bytes);
      const shown = body.message.length > 60 ? `${body.message.slice(0, 60)}…` : body.message;
      const summary = `${body.title ? `${body.title}: ` : ""}Sign a message with the Bitcoin address ${address} (${shown.replace(/\s+/g, " ")})`;
      return { kind: "account.bitcoin_message", summary: summary.slice(0, 200), calls: [{ method: "submit_bitcoin_messages", messages: [message] }] };
    }));

  // What an EVM dApp asks with `personal_sign` (EIP-191): the owners read the message itself, the
  // vault hashes it and signs it with the account's EVM key (version 15). Hex is bytes, as wallets read it.
  app.post("/accounts/:account_id/personal-messages", right("admin"), (context) =>
    propose(context, async (raw) => {
      const body = parse(raw, z.strictObject({
        message: z.string().min(1).max(8_194),
        chain_id: z.number().int().positive().optional(),
        title: z.string().trim().min(1).max(120).optional(),
      }));
      const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
      if (!account) throw new ApiError(404, "not_found", "No such account");
      const evm = account.wallets.filter((wallet) => wallet.network.startsWith("eip155:") && wallet.address && wallet.chain_id);
      if (!evm.length) throw new ApiError(409, "wallet_missing", "The account has no EVM address yet");
      if (!(await supportsVersion15(account.vault))) throw new ApiError(409, "vault_outdated", "This needs vault version 15: move the account to the latest version first");
      const chainId = body.chain_id ?? evm[0]!.chain_id!;
      if (!evm.some((wallet) => wallet.chain_id === chainId)) throw new ApiError(400, "invalid_request", "chain_id: the account has no address on this chain");
      const bytes = /^0x([0-9a-fA-F]{2})+$/.test(body.message) ? Buffer.from(body.message.slice(2), "hex") : Buffer.from(body.message, "utf8");
      if (bytes.length > 4_096) throw new ApiError(400, "invalid_request", "message: at most 4096 bytes");
      const message = personalMessage(chainId, bytes);
      const first = personalMessageText(message).split("\n")[1]?.slice(2, 80);
      const summary = `${body.title ? `${body.title}: ` : ""}Sign a message with the account's address${first ? ` (${first}…)` : ""}`;
      return { kind: "account.personal_message", summary: summary.slice(0, 200), calls: [{ method: "submit_personal_messages", messages: [message] }] };
    }));

  // Moves the account's vault to a published version: an owner action like any rule change, behind
  // the rule delay (and the owners' delay while agents decide alone). The vault checks the hash itself.
  app.put("/accounts/:account_id/version", right("admin"), (context) =>
    propose(context, async (raw) => {
      const { code_hash } = parse(raw, z.strictObject({ code_hash: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/) }));
      const versions = deps.vaultVersions ? await deps.vaultVersions() : [];
      const index = versions.findIndex((version) => version.code_hash === code_hash);
      if (index < 0) throw new ApiError(400, "unknown_version", "code_hash: not a published vault version");
      return { kind: "account.upgrade", summary: `Move the account to vault version ${index + 1} (${code_hash.slice(0, 8)})`, changes: [{ Upgrade: { code_hash } }] };
    }));
  // Delegated mode (EIP-7702) on the account's EVM wallet: the owners turn it on (the wallet's
  // code points to EuthynaExecutor and Euthyna's relayer pays its gas) or off (from vault version 15
  // the vault signs an authorization to the zero address, which clears the wallet's code).
  const DELEGATED_CHAIN = BASE_CHAIN_ID;
  app.get("/accounts/:account_id/delegation", right("read"), async (context) => {
    const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!account) throw new ApiError(404, "not_found", "No such account");
    const executor = await vaultView()<string | null>(account.vault, "get_evm_executor", { chain_id: DELEGATED_CHAIN });
    const clearing = executor ? false : Boolean(await vaultView()<boolean>(account.vault, "is_clearing_delegation", { chain_id: DELEGATED_CHAIN }));
    return context.json({ network: `eip155:${DELEGATED_CHAIN}`, enabled: Boolean(executor), executor: executor ?? null, clearing });
  });
  app.put("/accounts/:account_id/delegation", right("admin"), (context) =>
    propose(context, async (raw) => {
      const { enabled } = parse(raw, z.strictObject({ enabled: z.boolean() }));
      const account = await deps.accounts.get(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
      if (!account) throw new ApiError(404, "not_found", "No such account");
      // Turning it off is always possible; on, only where the executor is deployed.
      if (enabled && !BASE_EXECUTOR) throw new ApiError(409, "unavailable", "Delegated mode is not open on this network yet");
      if (!account.wallets.some((wallet) => wallet.chain_id === DELEGATED_CHAIN && wallet.address)) throw new ApiError(409, "wallet_missing", "The account has no wallet on Base");
      const executor = enabled ? Array.from(Buffer.from(BASE_EXECUTOR!.slice(2), "hex")) : null;
      return {
        kind: "account.delegation",
        summary: enabled ? "Turn delegated mode on: Euthyna's relayer pays the wallet's gas on Base (EIP-7702)" : "Turn delegated mode off on Base: the wallet pays its own gas and its code is cleared",
        changes: [{ SetEvmExecutor: { chain_id: DELEGATED_CHAIN, executor } }],
      };
    }));
  app.get("/kits", right("read"), (context) => context.json({ data: listKits(creation().network) }));
  // Published vault versions, newest first, numbered from 1: an account's code hash among them is a known build.
  app.get("/vault-versions", right("read"), async (context) => {
    const versions = deps.vaultVersions ? await deps.vaultVersions() : [];
    return context.json({ data: versions.map((version, index) => ({ number: index + 1, ...version })).reverse() });
  });
  // The protocol registry (packages/sdk/src/protocols.ts): this server's network, or "all".
  app.get("/protocols", right("read"), (context) => {
    const asked = context.req.query("network");
    if (asked !== undefined && asked !== "all") throw new ApiError(400, "invalid_request", "network: all, or leave it out");
    return context.json({ data: registryView(asked === "all" ? "all" : creation().network === "mainnet" ? "mainnet" : "testnet") });
  });
  app.put("/accounts/:account_id/kits/:kit_id", right("admin"), (context) => {
    const kitId = context.req.param("kit_id") ?? "";
    return propose(context, async (raw) => {
      const input = parse(raw, z.strictObject({ profile: roleNameSchema, parameters: z.record(z.string(), z.unknown()).default({}) }));
      const kit = kitChanges(kitId, input.profile, input.parameters, creation().network);
      return { kind: "kit.apply", summary: `Apply the kit ${kit.name} as ${input.profile} (${kit.roles.join(", ")})`, changes: kit.changes };
    });
  });
  const agents = () => {
    if (!deps.agents) throw new ApiError(503, "unavailable", "Agents are not available on this server");
    return deps.agents;
  };
  const creation = () => {
    if (!deps.creation) throw new ApiError(503, "unavailable", "Accounts cannot be created on this server");
    return deps.creation;
  };
  app.post("/accounts/creation-challenge", right("admin"), async (context) =>
    context.json(await creation().challenge(context.get("integrator").organizationId)));
  app.post("/accounts/creation-request", right("admin"), async (context) =>
    context.json(await creation().creationRequest(context.get("integrator").organizationId, parse(await context.req.text(), creationRequestSchema))));
  app.post("/accounts", right("admin"), (context) =>
    idempotent(context, deps.idempotency, now(), async (raw) => {
      const caller = context.get("integrator");
      return { status: 202, body: await creation().create(caller.organizationId, caller.id, parse(raw, createAccountSchema)) };
    }));
  app.post("/accounts/:account_id/wallets", right("admin"), (context) =>
    decide(context, async (raw, base) => {
      const { network } = parse(raw, z.strictObject({ network: z.string().min(1).max(64) }));
      // The vault is the account's NEAR wallet; what is asked for is its NEAR address for apps.
      if (resolveNetwork(network, creation().network).startsWith("near:")) {
        const account = await deps.accounts.get(base.organizationId, base.accountId);
        if (!account) return null;
        await requireOwnerTransactions(account.vault);
        return actions().create({ ...base, kind: "wallet.request", summary: "Request the account's NEAR address for apps", calls: [{ method: "request_near_wallet" }] });
      }
      const calls = walletCalls([network], creation().network, creation().evmChains);
      if (calls.length === 0) throw new ApiError(409, "wallet_exists", `The account's vault is its wallet on ${resolveNetwork(network, creation().network)}`);
      return actions().create({ ...base, kind: "wallet.request", summary: `Request the wallet on ${resolveNetwork(network, creation().network)}`, calls });
    }));

  app.get("/accounts/:account_id/agents", right("read"), async (context) => {
    const list = await agents().list(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!list) throw new ApiError(404, "not_found", "No such account");
    return context.json({ data: list });
  });
  app.post("/accounts/:account_id/agents", right("admin"), (context) =>
    idempotent(
      context,
      deps.idempotency,
      now(),
      async (raw) => {
        const created = await agents().create(context.get("integrator").organizationId, context.req.param("account_id") ?? "", parse(raw, createAgentSchema));
        if (!created) throw new ApiError(404, "not_found", "No such account");
        return { status: 201, body: created };
      },
      // The agent key is shown once: a replay gives the agent without it.
      (body) => ({ ...(body as object), agent_key: null }),
    ));

  app.get("/accounts/:account_id/owners", right("read"), async (context) => {
    const found = await actions().ownersOf(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!found) throw new ApiError(404, "not_found", "No such account");
    return context.json(found);
  });
  app.post("/accounts/:account_id/owners", right("admin"), (context) =>
    decide(context, async (raw, base) => {
      // A wallet that is not a NEAR account (EVM, Solana, a passkey) proves itself with its own signature.
      const signer = (() => {
        try {
          return (JSON.parse(raw || "{}") as { kind?: unknown }).kind === "signer";
        } catch {
          return false;
        }
      })();
      if (signer) {
        const input = parse(raw, z.strictObject({ kind: z.literal("signer"), signer: signerSchema, proof: z.strictObject(signedSchema), agents_alone: z.boolean().optional() }));
        return actions().addSigner({ ...base, signer: input.signer, proof: input.proof, agentsAlone: input.agents_alone });
      }
      const proof = parse(raw, ownerProofSchema);
      return actions().addOwner({ ...base, owner: proof.address, publicKey: proof.public_key, signature: proof.signature, nonce: proof.nonce });
    }));
  app.post("/accounts/:account_id/owners/proof-request", right("admin"), async (context) => {
    const { signer } = await body(context, z.strictObject({ signer: signerSchema }));
    const organizationId = context.get("integrator").organizationId;
    const found = await actions().signerProofRequest(organizationId, context.req.param("account_id") ?? "", signer);
    if (!found) throw new ApiError(404, "not_found", "No such account");
    return context.json(found);
  });
  app.delete("/accounts/:account_id/owners/:owner_id", right("admin"), (context) =>
    decide(context, async (_raw, base) => actions().removeOwner({ ...base, owner: context.req.param("owner_id") ?? "" })));
  app.put("/accounts/:account_id/threshold", right("admin"), (context) =>
    decide(context, async (raw, base) => {
      const input = parse(raw, z.strictObject({ threshold: z.number().int().min(1).max(20), agents_alone: z.boolean().optional() }));
      return actions().setThreshold({ ...base, threshold: input.threshold, agentsAlone: input.agents_alone });
    }));
  // While agents alone reach the threshold, one person owner vetoes a queued owner change alone.
  app.post("/accounts/:account_id/owner-vetoes/request", right("admin"), async (context) => {
    const input = await body(context, z.strictObject({ queue_id: z.string().regex(/^[0-9a-fA-F]{64}$/), signer: signerSchema }));
    const found = await actions().vetoRequest(context.get("integrator").organizationId, context.req.param("account_id") ?? "", input.queue_id, input.signer);
    if (!found) throw new ApiError(404, "not_found", "No such account");
    return context.json(found);
  });
  app.post("/accounts/:account_id/owner-vetoes", right("admin"), async (context) => {
    const input = await body(context, z.strictObject({ queue_id: z.string().regex(/^[0-9a-fA-F]{64}$/), expires_at_ns: z.string().regex(/^\d{1,20}$/), owner_id: signerSchema, ...signedSchema }));
    const vetoed = await actions().humanVeto({
      organizationId: context.get("integrator").organizationId,
      accountId: context.req.param("account_id") ?? "",
      queueId: input.queue_id,
      expiresAtNs: input.expires_at_ns,
      ownerId: input.owner_id,
      signed: { signature: input.signature, ...(input.authenticator_data ? { authenticator_data: input.authenticator_data } : {}), ...(input.client_data_json ? { client_data_json: input.client_data_json } : {}) },
    });
    if (!vetoed) throw new ApiError(404, "not_found", "No such account");
    return context.json(vetoed);
  });
  app.put("/accounts/:account_id/agents/:agent_id/suspension", right("admin"), (context) =>
    decide(context, async (_raw, base) => actions().suspend({ ...base, member: await agentAccount(context) })));

  const addressBytes = (address: string) => Array.from(Buffer.from(address.slice(2), "hex"));
  app.get("/accounts/:account_id/payees", right("read"), async (context) => {
    const list = await actions().payees(context.get("integrator").organizationId, context.req.param("account_id") ?? "");
    if (!list) throw new ApiError(404, "not_found", "No such account");
    return context.json({ data: list });
  });
  app.post("/accounts/:account_id/payees", right("admin"), (context) =>
    decide(context, async (raw, base) => {
      const payee = parse(raw, payeeSchema);
      return actions().create({
        ...base,
        kind: "payee.add",
        summary: `Let agents pay ${payee.label} (${payee.address})`,
        changes: [{ AddListAddresses: { list: PAYEE_LIST, entries: [{ address: addressBytes(payee.address), label: payee.label }] } }],
      });
    }));
  app.delete("/accounts/:account_id/payees/:address", right("admin"), (context) =>
    decide(context, async (_raw, base) => {
      const address = context.req.param("address") ?? "";
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new ApiError(400, "invalid_request", "address: 0x and 40 hex characters");
      return actions().create({ ...base, kind: "payee.remove", summary: `Stop paying ${address}`, changes: [{ RemoveListAddress: { list: PAYEE_LIST, address: addressBytes(address) } }] });
    }));

  // The account's bank account (bank.ts): Noah verifies the holder and holds the euros.
  const bank = () => {
    if (!deps.bank) throw new ApiError(404, "not_found", "No bank partner is configured on this server");
    return deps.bank;
  };
  const accountParam = (context: PublicContext) => context.req.param("account_id") ?? "";
  const railSchema = z.enum(["base", "solana"]);
  app.get("/accounts/:account_id/bank", right("read"), async (context) =>
    context.json(await bank().view(context.get("integrator").organizationId, accountParam(context))));
  app.get("/accounts/:account_id/bank/rails", right("read"), async (context) => context.json({ data: await bank().rails(context.get("integrator").organizationId, accountParam(context)) }));
  app.post("/accounts/:account_id/bank/onboarding", right("admin"), async (context) => {
    const input = parse(await context.req.text(), onboardingSchema);
    return context.json(await bank().startOnboarding(context.get("integrator").organizationId, accountParam(context), input));
  });
  app.post("/accounts/:account_id/bank/accounts", right("admin"), async (context) => {
    const input = parse(await context.req.text(), z.strictObject({ rail: railSchema }));
    return context.json(await bank().openIban(context.get("integrator").organizationId, accountParam(context), input.rail), 201);
  });
  app.post("/accounts/:account_id/bank/simulate", right("admin"), async (context) => {
    const input = parse(await context.req.text(), z.strictObject({ rail: railSchema.default("base"), amount: z.string().regex(/^\d{1,7}(\.\d{1,2})?$/) }));
    return context.json(await bank().simulateDeposit(context.get("integrator").organizationId, accountParam(context), input.rail, input.amount), 201);
  });
  app.post("/accounts/:account_id/bank/payouts", right("admin"), (context) =>
    decide(context, async (_raw, base) => actions().create({
      ...base,
      kind: "bank.enable",
      summary: "Let roles pay bank payees in euros, through the bank signer",
      changes: await bank().enableChanges(base.organizationId, base.accountId),
    })));
  app.post("/accounts/:account_id/bank/payees", right("admin"), (context) =>
    decide(context, async (raw, base) => {
      const payee = parse(raw, beneficiarySchema);
      return actions().create({ ...base, kind: "bank-payee.add", summary: `Let roles pay the bank payee ${payee.label}`, changes: bank().beneficiaryChanges(payee) });
    }));
  app.delete("/accounts/:account_id/bank/payees/:payee_id", right("admin"), (context) =>
    decide(context, async (_raw, base) => {
      const id = Number(context.req.param("payee_id"));
      if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff) throw new ApiError(400, "invalid_request", "payee_id: the payee's number");
      return actions().create({ ...base, kind: "bank-payee.remove", summary: `Stop paying the bank payee #${id}`, changes: [{ RemoveSealedBankBeneficiary: { id } }] });
    }));

  app.get("/actions/:action_id", right("read"), async (context) => {
    const read = () => actions().get(context.get("integrator").organizationId, context.req.param("action_id") ?? "");
    const action = await settled(context.req.query("wait"), read, (now) => now === null || ["executed", "failed", "expired"].includes(now.status));
    if (!action) throw new ApiError(404, "not_found", "No such action");
    return context.json(action);
  });
  app.post("/actions/:action_id/signatures", right("admin"), async (context) => {
    // A delegate for an account whose owners are a DAO; a NEP-413 signature when the vault is its own multisig.
    const input = await body(context, z.union([
      z.strictObject({ owner_id: z.string().min(2).max(64), signed_delegate: z.string().min(1).max(65_536) }),
      z.strictObject({ owner_id: z.string().min(2).max(400), ...signedSchema }),
    ]));
    const action = await actions().sign(
      context.get("integrator").organizationId,
      context.req.param("action_id") ?? "",
      input.owner_id,
      "signed_delegate" in input ? input.signed_delegate : { signature: input.signature, ...(input.authenticator_data ? { authenticator_data: input.authenticator_data } : {}), ...(input.client_data_json ? { client_data_json: input.client_data_json } : {}) },
    );
    if (!action) throw new ApiError(404, "not_found", "No such action");
    return context.json(action);
  });

  app.get("/operations", right("read"), async (context) => {
    const page = await deps.operations.list(context.get("integrator").organizationId, {
      accountId: context.req.query("account_id"),
      agentId: context.req.query("agent_id"),
      cursor: context.req.query("cursor"),
      limit: limit(context.req.query("limit")),
    });
    return context.json(page);
  });
  app.get("/operations/:operation_id", right("read"), async (context) => {
    const read = () => deps.operations.get(context.get("integrator").organizationId, context.req.param("operation_id") ?? "");
    const operation = await settled(context.req.query("wait"), read, (now) => now === null || ["confirmed", "reverted", "cancelled", "expired", "refused", "failed"].includes(now.status));
    if (!operation) throw new ApiError(404, "not_found", "No such operation");
    return context.json(operation);
  });

  const webhooks = () => {
    if (!deps.webhooks) throw new ApiError(503, "webhooks_unavailable", "Webhooks are not configured on this server");
    return deps.webhooks;
  };
  app.get("/webhooks", right("read"), async (context) => {
    const organizationId = context.get("integrator").organizationId;
    return context.json({ data: await webhooks().list(organizationId), verification_key: webhooks().verificationKey(organizationId) });
  });
  app.post("/webhooks", right("admin"), async (context) => {
    const input = await body(context, z.strictObject({ url: z.string().url().max(2048), events: z.array(z.string().max(64)).min(1).max(32) }));
    return context.json(await webhooks().create(context.get("integrator").organizationId, input.url, input.events), 201);
  });
  app.delete("/webhooks/:webhook_id", right("admin"), async (context) => {
    if (!(await webhooks().remove(context.get("integrator").organizationId, context.req.param("webhook_id") ?? ""))) {
      throw new ApiError(404, "not_found", "No such webhook");
    }
    return context.body(null, 204);
  });

  app.onError((error, context) => {
    if (error instanceof ApiError) return errorResponse(context, error);
    if (error instanceof HTTPException) {
      return errorResponse(context, new ApiError(error.status as 400, error.status === 401 ? "unauthorized" : "invalid_request", error.message));
    }
    // Nothing internal leaves: the message stays in the logs.
    console.error(error);
    return errorResponse(context, new ApiError(500, "internal", "The request failed; it may be retried"));
  });
  return app;
}

/** Runs a POST once per Idempotency-Key (contract: `IdempotencyKey`). */
export async function idempotent(
  context: PublicContext,
  store: IdempotencyStore,
  now: Date,
  work: (raw: string) => Promise<{ status: number; body: unknown }>,
  keep?: (body: unknown) => unknown,
) {
  const key = idempotencyKey(context.req.header("idempotency-key"));
  const raw = await context.req.text();
  const answer = await once(store, context.get("integrator").organizationId, key, requestHash(context.req.method, context.req.path, raw), now, () => work(raw), keep);
  if (answer.replayed) context.header("idempotent-replayed", "true");
  return context.json(answer.body as object, answer.status as 200);
}
