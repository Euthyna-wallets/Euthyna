import { createHash, randomBytes } from "node:crypto";

import type { PrismaClient } from "@euthyna/db";
import type { VaultCall } from "@euthyna/sdk/roles";
import { verifySignature } from "@near-wallet-selector/core";
import { getAddress } from "viem";
import { z } from "zod";

import type { AccountDirectory, AccountView, VaultWallet } from "./accounts.js";
import { ApiError } from "./errors.js";
import { resolveNetwork, type ServerNetwork } from "./networks.js";
import { OWNER_PROOF_RECIPIENT, type ActionView } from "./owner-actions.js";
import { base58 } from "./roles.js";

/**
 * Accounts made through the API. The owners are proved at creation: each signs
 * (NEP-413, with a full-access key of its NEAR account) that it owns this new
 * account, over a challenge Euthyna gave once. Euthyna then creates the
 * owners' multisig and the vault, both without any access key, and asks the
 * owners to request the wallets: Euthyna holds no right on the account.
 */

export const CHALLENGE_MINUTES = 10;
/** What each owner of a new account signs (NEP-413), with the challenge as nonce. */
export const creationMessage = (name: string, owner: string) => `Create the Euthyna account ${name} with ${owner} as an owner`;

const nearAccount = z.string().regex(/^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/);

export const createAccountSchema = z.strictObject({
  name: z.string().min(1).max(64).regex(/[a-zA-Z0-9]/),
  challenge: z.string().min(40).max(64),
  owners: z.array(z.strictObject({
    kind: z.literal("wallet"),
    address: nearAccount,
    public_key: z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,50}$/),
    signature: z.string().min(1).max(200),
  })).min(1).max(20),
  threshold: z.number().int().min(1).max(20).optional(),
  networks: z.array(z.string().min(1).max(64)).max(8).default([]),
});

export interface AccountMaker {
  accountIdsFor(name: string): { daoAccountId: string; vaultAccountId: string };
  walletChains(): number[];
  /** Records the account as creating and starts making it; `done` settles when the chain has it. */
  createForOwners(organizationId: string, name: string, owners: Array<{ address: string; publicKey: string }>, threshold: number): Promise<{ treasuryId: string; done: Promise<unknown> }>;
}

export interface CreationChain {
  accessKey(accountId: string, publicKey: string): Promise<{ permission: unknown } | null>;
}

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
    private readonly actions: { prepare(input: { organizationId: string; accountId: string; keyId: string; kind: string; summary: string; calls: VaultCall[] }): Promise<string | null> },
    private readonly network: ServerNetwork,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** 32 random bytes, base64: the NEP-413 nonce every owner of the new account signs with. */
  async challenge(organizationId: string): Promise<{ challenge: string; expires_at: string }> {
    const challenge = randomBytes(32).toString("base64");
    const expiresAt = new Date(this.now().getTime() + CHALLENGE_MINUTES * 60_000);
    await this.db.creationChallenge.create({ data: { id: hash(challenge), organizationId, expiresAt } });
    return { challenge, expires_at: expiresAt.toISOString() };
  }

  async create(organizationId: string, keyId: string, input: z.infer<typeof createAccountSchema>): Promise<AccountView & { setup_action_id: string | null }> {
    const ids = (() => {
      try {
        return this.maker.accountIdsFor(input.name);
      } catch (error) {
        throw new ApiError(400, "invalid_request", `name: ${error instanceof Error ? error.message : "not usable"}`);
      }
    })();
    const owners = input.owners.map((owner) => owner.address);
    if (new Set(owners).size !== owners.length) throw new ApiError(400, "invalid_request", "An owner is listed twice");
    const threshold = input.threshold ?? Math.ceil((2 * owners.length) / 3);
    if (threshold > owners.length) throw new ApiError(400, "invalid_request", `threshold: at most ${owners.length}, the number of owners`);
    const calls = walletCalls(input.networks, this.network, this.maker.walletChains());

    const nonce = Buffer.from(input.challenge, "base64");
    if (nonce.length !== 32) throw new ApiError(400, "invalid_request", "challenge: as POST /v1/accounts/creation-challenge gave it");
    for (const owner of input.owners) {
      let valid = false;
      try {
        valid = verifySignature({ publicKey: owner.public_key, signature: owner.signature, message: creationMessage(input.name, owner.address), nonce, recipient: OWNER_PROOF_RECIPIENT });
      } catch {
        valid = false;
      }
      if (!valid) throw new ApiError(400, "invalid_proof", `${owner.address}: the signature does not match the message for this account and challenge`);
    }
    const keys = await Promise.all(input.owners.map((owner) => this.chain.accessKey(owner.address, owner.public_key).catch(() => {
      throw new ApiError(503, "unavailable", "The chain could not be read; retry");
    })));
    input.owners.forEach((owner, index) => {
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
      started = await this.maker.createForOwners(organizationId, input.name, input.owners.map((owner) => ({ address: owner.address, publicKey: owner.public_key })), threshold);
    } catch (error) {
      const known = error as { status?: number; code?: string; message?: string };
      if (known.status && known.status < 500 && known.code) throw new ApiError(409, known.code, known.message ?? "The account could not be created");
      throw new ApiError(503, "unavailable", "Account creation is not available now; retry later");
    }
    // The chain takes a minute or two: the account answers "creating", then "failed" or its wallets.
    started.done.catch((error: unknown) => console.error(`account ${ids.vaultAccountId} not created:`, error instanceof Error ? error.message : error));
    const actionId = calls.length
      ? await this.actions.prepare({ organizationId, accountId: started.treasuryId, keyId, kind: "wallets.request", summary: "Request the account's wallets", calls })
      : null;
    const account = await this.accounts.get(organizationId, started.treasuryId);
    return { ...account!, setup_action_id: actionId };
  }
}

/** Reads the vault's wallets on the chains Euthyna follows. */
export function vaultWalletReader(
  view: <T>(account: string, method: string, args: Record<string, unknown>) => Promise<T>,
  evmChains: number[],
  server: ServerNetwork,
): (vault: string) => Promise<VaultWallet[] | null> {
  const solanaNetwork = resolveNetwork("solana", server);
  return async (vault) => {
    try {
      const [evm, solana] = await Promise.all([
        Promise.all(evmChains.map((chainId) => view<{ address: number[] | null } | null>(vault, "get_wallet", { chain_id: chainId }))),
        view<{ address: number[] | null } | null>(vault, "get_solana_wallet", {}).catch(() => null),
      ]);
      const wallets: VaultWallet[] = [];
      evm.forEach((wallet, index) => {
        if (wallet) wallets.push({ network: `eip155:${evmChains[index]}`, chain_id: evmChains[index]!, address: wallet.address ? getAddress(`0x${Buffer.from(wallet.address).toString("hex")}`) : null });
      });
      if (solana) wallets.push({ network: solanaNetwork, chain_id: null, address: solana.address ? base58(solana.address) : null });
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
