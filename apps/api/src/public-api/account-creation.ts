import { createHash, randomBytes } from "node:crypto";

import type { PrismaClient } from "@euthyna/db";
import type { VaultCall } from "@euthyna/sdk/roles";
import { verifySignature } from "@near-wallet-selector/core";
import { getAddress } from "viem";
import { z } from "zod";

import type { AccountDirectory, AccountView, VaultWallet } from "./accounts.js";
import { ApiError } from "./errors.js";
import { resolveNetwork, type ServerNetwork } from "./networks.js";
import { ownerActionText, ownerChallenge, signRequest, signerProofChallenge, toHex, verifyApproval, type OwnerActionInClear, type SignRequest } from "@euthyna/sdk/owner-actions";

import { kitChanges } from "./kits.js";
import { approvalOf, multisigCalls, OWNER_PROOF_RECIPIENT, signerOrFail, type ActionView, type MultisigProposal, type StoredApproval } from "./owner-actions.js";
import { base58 } from "./roles.js";

/**
 * Accounts made through the API. The owners are proved at creation: each signs
 * (NEP-413, with a full-access key of its NEAR account) that it owns this new
 * account, over a challenge Euthyna gave once. Euthyna then creates the
 * owners' multisig and the vault, both without any access key, and asks the
 * owners to request the wallets: Euthyna holds no right on the account.
 *
 * An owner that is not a NEAR account (an EVM or Solana wallet, a key on a person's device) proves
 * itself in its wallet's own form (`creationRequest`): it signs the new vault's proof challenge for
 * it, bound to the creation challenge, so a proof serves once, for this account only.
 *
 * With `proof: "setup"`, each owner signs instead, in its wallet's form, the new vault's first owner
 * action: the requests for its wallets and the roles of the kit chosen (`setupAction`). Its id is
 * derived from the creation challenge, so the signature is still a proof for this account and this
 * challenge only, and it is also the owners' approval: once the vault exists, Euthyna sends it
 * (`owner_act`), and the vault checks every signature again. One signature per owner, no other.
 */

export const CHALLENGE_MINUTES = 10;
/** What each owner of a new account signs (NEP-413), with the challenge as nonce. */
export const creationMessage = (name: string, owner: string) => `Create the Euthyna account ${name} with ${owner} as an owner`;

const nearAccount = z.string().regex(/^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/);

const kitSchema = z.strictObject({
  id: z.string().min(1).max(64),
  profile: z.string().regex(/^[a-z0-9_-]{1,64}$/),
  parameters: z.record(z.string(), z.unknown()).default({}),
});

export const createAccountSchema = z.strictObject({
  name: z.string().min(1).max(64).regex(/[a-zA-Z0-9]/),
  challenge: z.string().min(40).max(64),
  owners: z.array(z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("wallet"),
      address: nearAccount,
      public_key: z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,50}$/),
      signature: z.string().min(1).max(200),
    }),
    z.strictObject({
      kind: z.literal("signer"),
      signer: z.string().min(1).max(200),
      signature: z.string().min(1).max(400),
      authenticator_data: z.string().max(2000).optional(),
      client_data_json: z.string().max(4000).optional(),
    }),
  ])).min(1).max(20),
  threshold: z.number().int().min(1).max(20).optional(),
  networks: z.array(z.string().min(1).max(64)).max(8).default([]),
  /** "setup": the owners signed the account's first owner action (wallets and kit), not a proof alone. */
  proof: z.enum(["creation", "setup"]).default("creation"),
  kit: kitSchema.optional(),
}).refine((input) => input.proof === "setup" || !input.kit, { message: "kit: only with proof \"setup\"", path: ["kit"] });

export const creationRequestSchema = z.strictObject({
  name: z.string().min(1).max(64).regex(/[a-zA-Z0-9]/),
  challenge: z.string().min(40).max(64),
  /** A signer string, or (setup only) a NEAR account, whose wallet answers with its key. */
  signer: z.string().min(1).max(200),
  proof: z.enum(["creation", "setup"]).default("creation"),
  networks: z.array(z.string().min(1).max(64)).max(8).default([]),
  kit: kitSchema.optional(),
});

/** How long the setup action may wait for its vault, from the creation challenge's expiry. */
export const SETUP_ACTION_DAYS = 7;

/** The setup action's id: bound to the creation challenge, so that it serves for one creation. */
export function setupActionId(challenge: string): string {
  return createHash("sha256").update(`euthyna:account-setup:v1:${challenge}`).digest("hex");
}

export type SetupAction = { owner_action: OwnerActionInClear; summary: string; message: string; challenge: string; calls: VaultCall[] };

/**
 * The first owner action of a new account whose vault is its own multisig: the requests for its
 * wallets, then the kit's roles. What its owners sign at creation, in their wallets' forms.
 */
export function setupAction(input: { vault: string; challenge: string; challengeExpiresAt: Date; networks: string[]; kit?: z.infer<typeof kitSchema> | undefined; server: ServerNetwork; evmChains: number[] }): SetupAction {
  const calls = walletCalls(input.networks, input.server, input.evmChains);
  const parts = calls.length ? ["request its wallets"] : [];
  if (input.kit) {
    let kit: ReturnType<typeof kitChanges>;
    try {
      kit = kitChanges(input.kit.id, input.kit.profile, input.kit.parameters, input.server);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, "invalid_request", `kit: ${error instanceof Error ? error.message : "not usable"}`);
    }
    calls.push(...kit.changes.map((change): VaultCall => ({ method: "queue_rule_change", change })));
    parts.push(`apply the kit ${kit.name} as ${input.kit.profile} (${kit.roles.join(", ")})`);
  }
  if (!calls.length) throw new ApiError(400, "invalid_request", "proof \"setup\": name the networks of the account's wallets, or a kit");
  const summary = `Set up the account: ${parts.join(", then ")}`;
  const action_id = setupActionId(input.challenge);
  const expires = BigInt(input.challengeExpiresAt.getTime() + SETUP_ACTION_DAYS * 86_400_000) * 1_000_000n;
  const action: OwnerActionInClear = { vault: input.vault, action_id, expires_at_ns: expires.toString(), action: multisigCalls(input.vault, summary, calls) as OwnerActionInClear["action"] };
  // A new vault runs the current version, which writes the owners' text itself (audit A-04): the
  // same text, derived here from the action, is what each wallet shows and the challenge covers.
  const owner_action: OwnerActionInClear = { ...action, text: ownerActionText(action) };
  return { owner_action, summary, message: owner_action.text!, challenge: toHex(ownerChallenge(owner_action)).replace(/^0x/, ""), calls };
}

/**
 * What a non-NEAR owner of a new account signs: the proof challenge of the vault the account will
 * have, for this signer, hashed with the creation challenge (used once).
 */
export function creationSignerChallenge(vault: string, signer: string, challenge: string): string {
  return createHash("sha256").update(`euthyna:account-creation:v1:${signerProofChallenge(vault, signer)}:${challenge}`).digest("hex");
}

export interface AccountMaker {
  accountIdsFor(name: string): { daoAccountId: string; vaultAccountId: string };
  walletChains(): number[];
  /** Records the account as creating and starts making it; `done` settles when the chain has it. */
  /** `address` is a NEAR account or, for an owner that is not one, its signer string; `publicKey` its key or signer. */
  createForOwners(organizationId: string, name: string, owners: Array<{ address: string; publicKey: string }>, threshold: number): Promise<{ treasuryId: string; done: Promise<unknown> }>;
}

export interface CreationChain {
  accessKey(accountId: string, publicKey: string): Promise<{ permission: unknown } | null>;
}

const SETUP_RETRIES = 3;
const hash = (challenge: string) => createHash("sha256").update(`euthyna-creation:${challenge}`).digest("hex");

/** The vault calls that request the wallets on these networks (NEAR is the vault itself). */
export function walletCalls(networks: string[], server: ServerNetwork, evmChains: number[]): VaultCall[] {
  const calls: VaultCall[] = [];
  const seen = new Set<string>();
  for (const name of networks) {
    const network = resolveNetwork(name, server);
    if (seen.has(network)) continue;
    seen.add(network);
    if (network.startsWith("near:")) continue;
    if (network.startsWith("solana:")) {
      calls.push({ method: "request_solana_wallet" });
      continue;
    }
    const chainId = network.startsWith("eip155:") ? Number(network.slice("eip155:".length)) : NaN;
    if (!evmChains.includes(chainId)) {
      throw new ApiError(400, "network_unsupported", `Wallets on ${network} are not offered yet`, { offered: evmChains.map((id) => `eip155:${id}`) });
    }
    calls.push({ method: "request_wallet", chainId });
  }
  return calls;
}

export class AccountCreation {
  constructor(
    private readonly db: PrismaClient,
    private readonly maker: AccountMaker,
    private readonly chain: CreationChain,
    private readonly accounts: AccountDirectory,
    private readonly actions: {
      prepare(input: { organizationId: string; accountId: string; keyId: string; kind: string; summary: string; calls: VaultCall[]; signed?: MultisigProposal["multisig"] }): Promise<string | null>;
      relaySigned(organizationId: string, id: string): Promise<{ hash: string; failure: string | null }>;
    },
    private readonly network: ServerNetwork,
    private readonly now: () => Date = () => new Date(),
    /** Accounts Euthyna pays to open, per organization and in all, each over the last 24 hours. */
    private readonly limits: { perOrganizationPerDay: number; perDay: number; organizations?: Record<string, number> } = { perOrganizationPerDay: 3, perDay: 100 },
  ) {}

  /**
   * 32 random bytes, base64: the nonce every owner of the new account signs with. Euthyna pays each
   * account's creation, and anyone may sign up: an organization opens at most
   * `perOrganizationPerDay` accounts a day, and all of them `perDay`, so that sign-ups cannot spend
   * the relayer (threat model, DoS). An organization Euthyna agreed a volume with (an integrator
   * opening an account per user) has its own daily number (`organizations`), outside the total.
   */
  async challenge(organizationId: string): Promise<{ challenge: string; expires_at: string }> {
    const since = new Date(this.now().getTime() - 86_400_000);
    const [mine, all] = await Promise.all([
      this.db.creationChallenge.count({ where: { organizationId, usedAt: { gte: since } } }),
      this.db.creationChallenge.count({ where: { usedAt: { gte: since } } }),
    ]);
    const agreed = this.limits.organizations?.[organizationId];
    const perOrganization = agreed ?? this.limits.perOrganizationPerDay;
    if (mine >= perOrganization) throw new ApiError(429, "rate_limited", `This organization opens at most ${perOrganization} accounts a day`);
    if (agreed === undefined && all >= this.limits.perDay) throw new ApiError(429, "rate_limited", "Opening accounts is paused for today: try again tomorrow");
    const challenge = randomBytes(32).toString("base64");
    const expiresAt = new Date(this.now().getTime() + CHALLENGE_MINUTES * 60_000);
    await this.db.creationChallenge.create({ data: { id: hash(challenge), organizationId, expiresAt } });
    return { challenge, expires_at: expiresAt.toISOString() };
  }

  /**
   * What a wallet signs, in its form, to be an owner of the new account: with `proof: "setup"`, the
   * account's first owner action (any wallet, a NEAR account included), else the proof alone (a
   * wallet that is not a NEAR account).
   */
  async creationRequest(organizationId: string, raw: z.input<typeof creationRequestSchema>): Promise<{ signer: string; request: SignRequest; owner_action?: OwnerActionInClear; summary?: string }> {
    const input = creationRequestSchema.parse(raw);
    const vault = this.vaultFor(input.name);
    if (input.proof === "setup") {
      const setup = await this.setup(organizationId, vault, input);
      if (nearAccount.safeParse(input.signer).success && !input.signer.startsWith("ed25519:")) {
        // A NEAR wallet signs NEP-413 with the key it chooses: the request does not depend on it.
        return { signer: input.signer, request: { kind: "message", message: setup.message, recipient: vault, nonce: Buffer.from(setup.challenge, "hex").toString("base64") }, owner_action: setup.owner_action, summary: setup.summary };
      }
      const signer = signerOrFail(input.signer);
      return { signer, request: signRequest(signer, vault, setup.challenge, setup.message), owner_action: setup.owner_action, summary: setup.summary };
    }
    if (input.kit || input.networks.length) throw new ApiError(400, "invalid_request", "networks and kit: only with proof \"setup\"");
    const signer = signerOrFail(input.signer);
    return { signer, request: signRequest(signer, vault, creationSignerChallenge(vault, signer, input.challenge), creationMessage(input.name, signer)) };
  }

  /** The setup action for an unused creation challenge of this organization. */
  private async setup(organizationId: string, vault: string, input: { challenge: string; networks: string[]; kit?: z.infer<typeof kitSchema> | undefined }): Promise<SetupAction> {
    const row = await this.db.creationChallenge.findFirst({ where: { id: hash(input.challenge), organizationId, usedAt: null, expiresAt: { gt: this.now() } } });
    if (!row) throw new ApiError(400, "invalid_challenge", "The challenge is unknown, used or expired: ask for a new one");
    return setupAction({ vault, challenge: input.challenge, challengeExpiresAt: row.expiresAt, networks: input.networks, kit: input.kit, server: this.network, evmChains: this.maker.walletChains() });
  }

  private vaultFor(name: string): string {
    try {
      return this.maker.accountIdsFor(name).vaultAccountId;
    } catch (error) {
      throw new ApiError(400, "invalid_request", `name: ${error instanceof Error ? error.message : "not usable"}`);
    }
  }

  async create(organizationId: string, keyId: string, raw: z.input<typeof createAccountSchema>): Promise<AccountView & { setup_action_id: string | null }> {
    // The router parsed it already; parsing again only fills the defaults for direct callers.
    const input = createAccountSchema.parse(raw);
    const ids = (() => {
      try {
        return this.maker.accountIdsFor(input.name);
      } catch (error) {
        throw new ApiError(400, "invalid_request", `name: ${error instanceof Error ? error.message : "not usable"}`);
      }
    })();
    const ownerOf = (owner: (typeof input.owners)[number]) => (owner.kind === "wallet" ? owner.address : signerOrFail(owner.signer, "owners[].signer"));
    const owners = input.owners.map(ownerOf);
    if (new Set(owners).size !== owners.length) throw new ApiError(400, "invalid_request", "An owner is listed twice");
    const threshold = input.threshold ?? Math.ceil((2 * owners.length) / 3);
    if (threshold > owners.length) throw new ApiError(400, "invalid_request", `threshold: at most ${owners.length}, the number of owners`);
    const calls = walletCalls(input.networks, this.network, this.maker.walletChains());

    const nonce = Buffer.from(input.challenge, "base64");
    if (nonce.length !== 32) throw new ApiError(400, "invalid_request", "challenge: as POST /v1/accounts/creation-challenge gave it");
    const setup = input.proof === "setup" ? await this.setup(organizationId, ids.vaultAccountId, input) : null;
    const approvals: StoredApproval[] = [];
    if (setup) {
      // Each owner's signature of the setup action is its proof, and its approval of that action.
      for (const owner of input.owners) {
        const key = owner.kind === "wallet" ? owner.public_key : ownerOf(owner);
        let approval: ReturnType<typeof approvalOf> | null = null;
        try {
          approval = approvalOf(key, setup.message, owner);
          if (!verifyApproval(approval, setup.challenge, ids.vaultAccountId)) approval = null;
        } catch {
          approval = null;
        }
        if (!approval) throw new ApiError(400, "invalid_proof", `${ownerOf(owner)}: the signature is not this wallet's over the account's setup for this challenge`);
        approvals.push({ public_key: approval.public_key, signature: approval.signature, ...(approval.message !== setup.message ? { message: approval.message } : {}), ...(approval.authenticator_data ? { authenticator_data: approval.authenticator_data, client_data_json: approval.client_data_json } : {}) });
      }
    }
    for (const owner of setup ? [] : input.owners) {
      if (owner.kind === "signer") {
        const signer = ownerOf(owner);
        let valid = false;
        try {
          const approval = approvalOf(signer, creationMessage(input.name, signer), owner);
          valid = verifyApproval(approval, creationSignerChallenge(ids.vaultAccountId, signer, input.challenge), ids.vaultAccountId);
        } catch {
          valid = false;
        }
        if (!valid) throw new ApiError(400, "invalid_proof", `${signer}: the signature is not this wallet's over its proof for this account and challenge`);
        continue;
      }
      let valid = false;
      try {
        valid = verifySignature({ publicKey: owner.public_key, signature: owner.signature, message: creationMessage(input.name, owner.address), nonce, recipient: OWNER_PROOF_RECIPIENT });
      } catch {
        valid = false;
      }
      if (!valid) throw new ApiError(400, "invalid_proof", `${owner.address}: the signature does not match the message for this account and challenge`);
    }
    const nearOwners = input.owners.flatMap((owner) => (owner.kind === "wallet" ? [owner] : []));
    const keys = await Promise.all(nearOwners.map((owner) => this.chain.accessKey(owner.address, owner.public_key).catch(() => {
      throw new ApiError(503, "unavailable", "The chain could not be read; retry");
    })));
    nearOwners.forEach((owner, index) => {
      if (keys[index]?.permission !== "FullAccess") throw new ApiError(400, "invalid_proof", `${owner.address}: the key is not a full-access key of the account`);
    });

    // Used once: a second request with the same challenge is refused.
    const used = await this.db.creationChallenge.updateMany({
      where: { id: hash(input.challenge), organizationId, usedAt: null, expiresAt: { gt: this.now() } },
      data: { usedAt: this.now() },
    });
    if (used.count !== 1) throw new ApiError(400, "invalid_challenge", "The challenge is unknown, used or expired: ask for a new one");

    let started: { treasuryId: string; done: Promise<unknown> };
    try {
      started = await this.maker.createForOwners(
        organizationId,
        input.name,
        input.owners.map((owner) => (owner.kind === "wallet" ? { address: owner.address, publicKey: owner.public_key } : { address: ownerOf(owner), publicKey: ownerOf(owner) })),
        threshold,
      );
    } catch (error) {
      const known = error as { status?: number; code?: string; message?: string };
      if (known.status && known.status < 500 && known.code) throw new ApiError(409, known.code, known.message ?? "The account could not be created");
      throw new ApiError(503, "unavailable", "Account creation is not available now; retry later");
    }
    // The chain takes a minute or two: the account answers "creating", then "failed" or its wallets.
    const actionId = setup
      ? await this.actions.prepare({
          organizationId,
          accountId: started.treasuryId,
          keyId,
          kind: "account.setup",
          summary: setup.summary,
          calls: setup.calls,
          signed: { action_id: setup.owner_action.action_id, expires_at_ns: setup.owner_action.expires_at_ns, action: setup.owner_action.action as MultisigProposal["multisig"]["action"], approvals },
        })
      : calls.length
        ? await this.actions.prepare({ organizationId, accountId: started.treasuryId, keyId, kind: "wallets.request", summary: "Request the account's wallets", calls })
        : null;
    started.done
      .then(async () => {
        if (!setup || !actionId || approvals.length < threshold) return;
        for (let attempt = 1; ; attempt++) {
          try {
            const outcome = await this.actions.relaySigned(organizationId, actionId);
            if (outcome.failure) console.error(`account ${ids.vaultAccountId}: the vault refused its setup (${outcome.failure})`);
            return;
          } catch (error) {
            if (attempt >= SETUP_RETRIES) throw error;
            await new Promise((resolve) => setTimeout(resolve, attempt * 5_000));
          }
        }
      })
      .catch((error: unknown) => console.error(`account ${ids.vaultAccountId} not created or not set up:`, error instanceof Error ? error.message : error));
    const account = await this.accounts.get(organizationId, started.treasuryId);
    return { ...account!, setup_action_id: actionId };
  }
}

/** The label of the account's NEAR address for apps, beside the vault itself. */
export const NEAR_APPS_LABEL = "apps";

/** Reads the vault's wallets on the chains Euthyna follows. */
export function vaultWalletReader(
  view: <T>(account: string, method: string, args: Record<string, unknown>) => Promise<T>,
  evmChains: number[],
  server: ServerNetwork,
): (vault: string) => Promise<VaultWallet[] | null> {
  const solanaNetwork = resolveNetwork("solana", server);
  const nearNetwork = resolveNetwork("near", server);
  return async (vault) => {
    try {
      const [evm, solana, near] = await Promise.all([
        Promise.all(evmChains.map((chainId) => view<{ address: number[] | null } | null>(vault, "get_wallet", { chain_id: chainId }))),
        view<{ address: number[] | null } | null>(vault, "get_solana_wallet", {}).catch(() => null),
        // The NEAR address for apps (an implicit account); the vault itself stays the account's NEAR wallet.
        view<{ account_id: string | null } | null>(vault, "get_near_wallet", {}).catch(() => null),
      ]);
      const wallets: VaultWallet[] = [];
      evm.forEach((wallet, index) => {
        if (wallet) wallets.push({ network: `eip155:${evmChains[index]}`, chain_id: evmChains[index]!, address: wallet.address ? getAddress(`0x${Buffer.from(wallet.address).toString("hex")}`) : null });
      });
      if (solana) wallets.push({ network: solanaNetwork, chain_id: null, address: solana.address ? base58(solana.address) : null });
      if (near) wallets.push({ network: nearNetwork, chain_id: null, address: near.account_id, label: NEAR_APPS_LABEL });
      return wallets;
    } catch {
      return null;
    }
  };
}

/**
 * An account made through the API becomes active once its vault is as it must be: owned by its
 * multisig, neither of them with an access key, and a wallet derived.
 */
export function apiAccountPromoter(
  db: PrismaClient,
  reads: {
    view: <T>(account: string, method: string, args: Record<string, unknown>) => Promise<T>;
    accessKeys: (account: string) => Promise<unknown[]>;
    publishedVault: (vault: string) => Promise<boolean>;
  },
) {
  return async (row: { id: string; status: string; daoAccountId: string; vaultAccountId: string }, wallets: VaultWallet[] | null): Promise<string> => {
    if (!wallets?.some((wallet) => wallet.address)) return row.status;
    try {
      if (row.daoAccountId === row.vaultAccountId) {
        // The vault is its own multisig: owned by itself, holding its owners, with no key.
        const [owner, vaultKeys, owners, published] = await Promise.all([
          reads.view<string>(row.vaultAccountId, "owner_id", {}),
          reads.accessKeys(row.vaultAccountId),
          reads.view<{ owners: string[]; threshold: number } | null>(row.vaultAccountId, "get_owners", {}),
          reads.publishedVault(row.vaultAccountId),
        ]);
        if (!(owner === row.vaultAccountId && vaultKeys.length === 0 && owners && owners.owners.length > 0 && published)) return row.status;
      } else {
        const [owner, vaultKeys, daoKeys, council, policy, published] = await Promise.all([
          reads.view<string>(row.vaultAccountId, "owner_id", {}),
          reads.accessKeys(row.vaultAccountId),
          reads.accessKeys(row.daoAccountId),
          reads.view<string[]>(row.vaultAccountId, "council", {}),
          reads.view<{ roles: { kind: unknown }[] }>(row.daoAccountId, "get_policy", {}),
          reads.publishedVault(row.vaultAccountId),
        ]);
        const owners = policy.roles.flatMap((role) => (role.kind as { Group?: string[] } | null)?.Group ?? []).sort();
        // As the console checks a new company: its vault, its owners, no key anywhere.
        const sound = owner === row.daoAccountId && vaultKeys.length === 0 && daoKeys.length === 0 && published &&
          [...council].sort().join(",") === owners.join(",");
        if (!sound) return row.status;
      }
    } catch {
      return row.status;
    }
    await db.treasury.updateMany({ where: { id: row.id, status: row.status }, data: { status: "active" } });
    return "active";
  };
}
