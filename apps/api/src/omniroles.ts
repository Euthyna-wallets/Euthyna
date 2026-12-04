
import type { Prisma, PrismaClient } from "@euthyna/db";
import {
  budgetsOf,
  describeVaultCall,
  chainName,
  type DaoTransactionDraft,
  councilPolicy,
  describePolicyChange,
  formatNear,
  hasShareholdersRole,
  membersProposalArgs,
  MAX_BRIDGE_FEE_WEI,
  nearRecipient,
  shareRevenueCall,
  stringHash,
  proposalArgs,
  hexOf,
  type ChainProfile,
  type RuleChange,
  type VaultCall,
  type BankPayout,
  COUNCIL_PERMISSIONS,
  COUNCIL_ROLE,
} from "@euthyna/sdk/roles";
import bs58 from "bs58";
import { cardAccountIdOf, SOLANA_DEVNET, solanaRpc } from "@euthyna/sdk";
import { OwnerTransactions } from "./owner-transactions.js";
import { erc20Abi, formatUnits, getAddress, parseAbi, type Hex, type PublicClient } from "viem";

import { chainClient, estimateCalls, GasEstimateError, rpcUrls, type GasCall } from "./evm-gas.js";
import type { NearClient } from "./near.js";
import { BASE_CHAIN_ID, BASE_PROFILE, ETHEREUM_CHAIN_ID, servedEvmChains, SERVER_NET } from "./evm-chains.js";
import { esploraApi } from "./bitcoin.js";
import { inBackground } from "./rpc-limiter.js";
import { withTimeout } from "./rpc-pool.js";
import type { NoticeReason } from "./vault-notices.js";
import { NEAR_ACCOUNT_ID } from "./near-auth.js";
import { heldRoles, type VaultView } from "./public-api/roles.js";

export class OmniRolesError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 422 | 500 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Reads are at finality "final", a few blocks behind the transaction that was
 * just sent: a fresh account can look missing for a couple of seconds.
 */
export async function untilFinal(check: () => Promise<boolean>, attempts = 10, delayMs = 1_500): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    if (await check()) return true;
    if (attempt >= attempts) return false;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/**
 * An RPC can answer an error ("Internal server error", a timeout) while it waits for a transaction
 * that still lands. Before failing, look on chain for what the call was meant to create.
 */
export async function landedAnyway(error: unknown, created: () => Promise<boolean>): Promise<string> {
  if (await untilFinal(created, 20, 3_000)) return "landed (the RPC answered an error)";
  throw error;
}

/** Where the bank signer runs: what a vault votes into its bank config. */
export interface BankSignerDeployment {
  outlayerId: string;
  signerUrl: string;
  signerHash: string;
  secretsOwner: string;
  secretsProfile: string;
  /** The enclave's X25519 key (hex), from its `pubkey` output: beneficiaries are sealed to it. */
  boxKey: string;
  /** The enclave's OutLayer project ("owner/name"): its secrets follow its versions, so a vault can follow them. */
  project?: string | undefined;
}


export interface OmniRolesConfig {
  nearNetwork: string;
  daoFactoryId: string;
  /** Nomos factory: creates the vault as <slug>.<nomosId> from a published version. */
  nomosId: string;
  /** Solana RPC for the company's Solana wallet balance (devnet by default). */
  solanaRpcUrl?: string;
  /** An Esplora API for Bitcoin (the owners' sends). Absent: signed transactions are not broadcast. */
  bitcoinApiUrl?: string;
  /** Public NEAR transaction index (FastNEAR tx API): activity read from the vault's logs. */
  txIndexerUrl?: string;
  mpcContractId: string;
  artifactsDir: string;
  accountParent: string;
  daoCreateDepositYocto: string;
  /** Funds the shares account: contract storage (~2.2 NEAR) and holder registrations. */
  sharesDepositYocto?: string;
  /** Revenue epoch of new shares contracts, in seconds. */
  sharesEpochSeconds?: number;
  /** Omni Bridge API (transfer fees). Default: the testnet one. */
  omniBridgeApi?: string;
  /** Public directory of AI companies; unset disables listing. */
  registryId?: string | undefined;
  /** Earlier directories, for companies whose vault comes from an earlier Nomos. */
  previousRegistryIds?: string[] | undefined;
  /** contracts/sealed-orders; unset turns sealed orders off. */
  sealedOrdersId?: string | undefined;
  /** The bank signer (bank-signer/) deployed on OutLayer; unset turns euro payouts off. */
  bankSigner?: BankSignerDeployment | undefined;
  /** NEP-141 token shared as revenue next to NEAR (for example bridged Base ETH). */
  sharesRevenueToken?: string | null;
  baseRpcUrl: string;
  /** RPC per extra EVM chain the company wallet can act on (same address everywhere). */
  extraRpcUrls?: Record<number, string>;
  ruleDelayNs: number;
  ruleExpirationNs: number;
  operationTtlNs: number;
  proposalPeriodNs: string;
  proposalBondYocto: string;
}

export interface OmniRolesChain {
  /** Read ETH and token balances of the company wallet. */
  balances(address: Hex, profile: ChainProfile): Promise<{ eth: string; tokens: Array<{ symbol: string; address: Hex; amount: string }> }>;
  /**
   * Gas limits for calls sent in this order from the wallet on one chain, and
   * fees generous enough to still pass after the vote and the veto window.
   */
  fees(input: { chainId: number; from: Hex; calls: GasCall[] }): Promise<{ gasLimits: bigint[]; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  /** Transactions the wallet has had mined on a chain (its next nonce). */
  nonce(chainId: number, address: Hex): Promise<number>;
  /** Supplied balances in lending pools (Aave V3: aTokens), per asset. */
  lendingPositions?(address: Hex, profile: ChainProfile): Promise<Array<{ protocol: string; symbol: string; amount: string }>>;
  /** The mined result of a transaction, or null while it is not mined. */
  receipt(chainId: number, hash: Hex): Promise<{ status: "success" | "reverted"; blockNumber: string } | null>;
}

/**
 * NEAR storage: 1e19 yocto per byte. A vault runs a global contract and pays for its own state
 * only (4 KB new, 0.04 NEAR): topped up by 0.2 NEAR (20 KB) once less than 0.1 NEAR (10 KB, some
 * fifty operations or a few roles) is free, checked every 10 minutes and before each rule is run.
 */
const STORAGE_PRICE_PER_BYTE = 10_000_000_000_000_000_000n;
const STORAGE_LOW_YOCTO = 100_000_000_000_000_000_000_000n;
const STORAGE_TOP_UP_YOCTO = 200_000_000_000_000_000_000_000n;
/**
 * At most this much NEAR per vault per day for its storage: an agent opens at most 60 operations an
 * hour (vault `agent_quota`), about 0.35 NEAR of storage; past the cap the vault waits for an owner
 * to suspend the agent or for the next day (audit 2026-12-02, F1).
 */
const STORAGE_TOP_UP_PER_VAULT_PER_DAY_YOCTO = 2_000_000_000_000_000_000_000_000n;
/** The activation job: how often an idle vault is read, how long after a veto window ends, and backoffs. */
// An idle vault costs two reads (its rules, its voted transactions): every 5 minutes. A member's
// vote in the console wakes the vault at once (`refresh`); known dates (a veto window's end, a
// payroll date) wake it on time.
const IDLE_RECHECK_MS = 300_000;
/**
 * The same read with vault notices on (vault-notices.ts): a vote, an agent's call or a settled
 * payment wakes the vault within seconds, so this read is only a net.
 */
const NOTIFIED_IDLE_RECHECK_MS = 60 * 60_000;
/**
 * With notices on, a vault that pays IBANs is read every minute only this long after its last
 * notice: the enclave's answer to a payout comes within minutes of the agent's call.
 */
const BANK_ACTIVE_MS = 15 * 60_000;
/**
 * How long a screen's read of a company's vault or DAO is kept.
 *
 * A console page asks the API again every 8 to 30 s, and one page is a dozen separate contract
 * reads (NEAR has no batch request: one HTTP request, and 50 credits, per read). Kept 6 s, every
 * poll of every open tab read the chain again: measured on 10 November, two tabs asked the RPC
 * 100 times a minute, whether or not anything happened.
 *
 * With vault notices the reads follow events instead. A read is kept until a notice that can
 * change it (`CLASSES_OF_REASON`), and at most `MAX_VIEW_AGE_MS` for what does not pass through
 * this server. The only reads that change without a notice are answers that come back on chain
 * later (the MPC creating a wallet, the bank signer answering a payout): while a read shows one
 * is awaited (`awaited`), it is kept `AWAITED_VIEW_TTL_MS`.
 */
const UNNOTICED_VIEW_TTL_MS = 6_000;
const AWAITED_VIEW_TTL_MS = 6_000;
const MAX_VIEW_AGE_MS = 5 * 60_000;
/** Reads use final blocks, a few seconds behind a transaction, and a vote reaches the vault a block or two after the DAO. */
const FINAL_AFTER_MS = 4_000;
/** Page loads of one company closer than this share one fresh read of the chain. */
const RELOAD_READS_ONCE_MS = 10_000;
const STATIC_VIEW_AGE_MS = 60 * 60_000;
/** An answer is awaited at most this long after the notice that asked for it. */
const AWAITED_AFTER_NOTICE_MS = 2 * 60_000;

type ViewClass = "static" | "governance" | "operations";
/** What only a vault upgrade or a rule changes, and the accounts' keys and code. */
const STATIC_VIEWS = new Set(["code_source", "get_bank_box_key", "get_bank_signer_source", "#keys", "#account"]);
/** What a vote or a rule changes: the DAO, the rule queue, roles, the bank's settings. */
const GOVERNANCE_VIEWS = new Set([
  "get_policy", "get_proposals", "get_last_proposal_id", "delegation_total_supply", "delegation_balance_of",
  // Set by the owners' vote "Count locked shares as votes": kept an hour, the Shares page stayed
  // "not ready" after that vote passed (judge-timed-1114, 11 November).
  "get_staking_contract",
  "list_rule_changes", "is_paused", "council", "owner_id", "get_role", "get_membership", "get_near_permissions",
  "get_bank_config", "get_bank_permission", "list_bank_beneficiaries", "get_evm_executor",
]);
/** Everything else is an operation's state: wallets, transactions, payouts, budgets left, balances. */
const classOfView = (method: string): ViewClass => (STATIC_VIEWS.has(method) ? "static" : GOVERNANCE_VIEWS.has(method) ? "governance" : "operations");
const ALL_CLASSES: ViewClass[] = ["static", "governance", "operations"];
/** Which reads a notice can have changed. */
const CLASSES_OF_REASON: Record<NoticeReason, ViewClass[]> = {
  vote: ["governance", "operations"],
  rule: ALL_CLASSES,
  agent: ["operations"],
  settled: ["operations"],
  delegation: ["governance", "operations"],
  recovery: [],
  created: ALL_CLASSES,
  block: ALL_CLASSES,
};
/** A read whose value says an answer is still awaited on chain. */
const AWAITED: Record<string, (value: unknown) => boolean> = {
  get_wallet: (value) => !(value as { address?: unknown } | null)?.address,
  get_solana_wallet: (value) => !(value as { address?: unknown } | null)?.address,
  list_bank_payouts: (value) => Array.isArray(value) && value.some((payout: { state?: string }) => payout.state === "Requested"),
};
/** After a member's transaction, the vault is read again every few seconds for this long. */
const WAKE_FOLLOW_MS = 30_000;
const DUE_MARGIN_MS = 3_000;
const ERROR_RECHECK_MS = 30_000;
/** The longest one vault's pass may take (several relayed transactions): past it the job moves on and reads it again. */
const VAULT_PASS_TIMEOUT_MS = 180_000;
const BROKEN_RECHECK_MS = 15 * 60_000;
const STORAGE_CHECK_EVERY_MS = 30 * 60_000;
const BUSY_RECHECK_NS = 20_000_000_000n;
/** A standing order's run is tried at most this many times; then it waits for the members. */
const STANDING_ORDER_ATTEMPTS = 3;
/** Wait before trying a refused run again: 15 minutes, then 30. */
const STANDING_ORDER_BACKOFF_NS = 15n * 60n * 1_000_000_000n;
/** How often a vault that follows its enclave project looks for a new version. */
const FOLLOW_RECHECK_NS = 60n * 60n * 1_000_000_000n;
/**
 * What only a rule changes (standing orders, the enclave's source) is read again when the vault's
 * rule list changes, after the keeper runs something, or at the latest after this long.
 */
const RULE_FACTS_TTL_MS = 60 * 60_000;
/** A vault that pays IBANs is read every minute: an agent's payout must not wait for the idle read. */
const BANK_RECHECK_NS = 60n * 1_000_000_000n;
/** A refused rule is tried again after 2, 4, 8… minutes, at most every 30. */
const REFUSED_RULE_FIRST_WAIT_MS = 2 * 60_000;
const REFUSED_RULE_MAX_WAIT_MS = 30 * 60_000;
/** Vaults checked at once by the job. */
const ACTIVATION_LANES = 3;

/** Lowest max fee a voted transaction gets, per chain (wei). */
const FEE_FLOOR_WEI: Record<number, bigint> = { 1: 20_000_000_000n, 11155111: 5_000_000_000n, 8453: 50_000_000n, 84532: 50_000_000n };

export class RpcOmniRolesChain implements OmniRolesChain {
  private readonly clients = new Map<number, PublicClient>();
  private readonly configured: Record<number, string>;

  constructor(rpcUrl: string, rpcUrls: Record<number, string> = {}) {
    this.configured = { [BASE_CHAIN_ID]: rpcUrl, ...rpcUrls };
  }

  private client(chainId: number): PublicClient {
    let client = this.clients.get(chainId);
    if (!client) {
      const urls = rpcUrls(chainId, [this.configured[chainId]]);
      if (urls.length === 0) throw new OmniRolesError(400, "unsupported_chain", `no RPC configured for chain ${chainId}`);
      client = chainClient(urls);
      this.clients.set(chainId, client);
    }
    return client;
  }

  async fees(input: { chainId: number; from: Hex; calls: GasCall[] }) {
    const client = this.client(input.chainId);
    let gasLimits: bigint[];
    let gasPrice: bigint;
    try {
      [gasLimits, gasPrice] = await Promise.all([estimateCalls(client, input.from, input.calls), client.getGasPrice()]);
    } catch (error) {
      if (error instanceof GasEstimateError) throw error;
      throw new GasEstimateError("rpc_unavailable", 0, error instanceof Error ? error.message : String(error));
    }
    // Signed after the vote and the veto window: leave room for fees to rise.
    const floor = FEE_FLOOR_WEI[input.chainId] ?? 1_000_000_000n;
    const priority = await this.priorityFee(client, input.chainId);
    const maxFeePerGas = gasPrice * 3n + priority > floor ? gasPrice * 3n + priority : floor;
    return { gasLimits, maxFeePerGas, maxPriorityFeePerGas: priority < maxFeePerGas ? priority : maxFeePerGas };
  }

  /**
   * The tip a voted transaction offers. Base and Ethereum keep their fixed ones; elsewhere the
   * chain's own node says it (Polygon refuses less than its floor, BNB Chain and Avalanche price
   * theirs differently), and where it will not, the gas price stands in for it.
   */
  private async priorityFee(client: PublicClient, chainId: number): Promise<bigint> {
    if (chainId === ETHEREUM_CHAIN_ID) return 1_000_000_000n;
    if (chainId === BASE_CHAIN_ID) return 1_000_000n;
    const asked = await client.request({ method: "eth_maxPriorityFeePerGas" }).then((value) => BigInt(value)).catch(() => null);
    return asked ?? await client.getGasPrice();
  }

  async nonce(chainId: number, address: Hex): Promise<number> {
    return this.client(chainId).getTransactionCount({ address, blockTag: "latest" });
  }

  async receipt(chainId: number, hash: Hex) {
    const receipt = await this.client(chainId).getTransactionReceipt({ hash }).catch((error: unknown) => {
      if (error instanceof Error && /could not be found|not found/i.test(error.message)) return null;
      throw error;
    });
    return receipt ? { status: receipt.status, blockNumber: receipt.blockNumber.toString() } : null;
  }

  private aTokens = new Map<string, Hex>();

  async lendingPositions(address: Hex, profile: ChainProfile) {
    const client = this.client(profile.chainId);
    const abi = parseAbi([
      "function ADDRESSES_PROVIDER() view returns (address)",
      "function getPoolDataProvider() view returns (address)",
      "function getReserveTokensAddresses(address) view returns (address,address,address)",
    ]);
    const positions: Array<{ protocol: string; symbol: string; amount: string }> = [];
    for (const lending of Object.values(profile.lending ?? {})) {
      if (!lending) continue;
      for (const asset of lending.assets) {
        const key = `${profile.chainId}:${asset.toLowerCase()}`;
        let aToken = this.aTokens.get(key);
        if (!aToken) {
          const provider = await client.readContract({ address: lending.pool, abi, functionName: "ADDRESSES_PROVIDER" });
          const dataProvider = await client.readContract({ address: provider, abi, functionName: "getPoolDataProvider" });
          [aToken] = await client.readContract({ address: dataProvider, abi, functionName: "getReserveTokensAddresses", args: [asset] });
          this.aTokens.set(key, aToken);
        }
        const amount = await client.readContract({ address: aToken, abi: erc20Abi, functionName: "balanceOf", args: [address] });
        const token = profile.tokens.find((item) => item.address.toLowerCase() === asset.toLowerCase());
        if (amount > 0n && token) positions.push({ protocol: lending.name, symbol: token.symbol, amount: formatUnits(amount, token.decimals) });
      }
    }
    return positions;
  }

  async balances(address: Hex, profile: ChainProfile) {
    const client = this.client(profile.chainId);
    const eth = await client.getBalance({ address });
    const tokens = await Promise.all(profile.tokens.map(async (token) => {
      const amount = await client
        .readContract({ address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [address] })
        .catch(() => 0n);
      return { symbol: token.symbol, address: token.address, amount: formatUnits(amount, token.decimals) };
    }));
    return { eth: formatUnits(eth, 18), tokens };
  }
}

export type Check = { label: string; ok: boolean; expected: string; actual: string };

type CouncilMember = { memberId: string; nearAccountId: string; name: string | null };

export type OmniRolesPlan = {
  daoAccountId: string;
  vaultAccountId: string;
  council: CouncilMember[];
  threshold: number;
  ruleDelaySeconds: number;
  vaultWasmSha256: string;
};


/** "Refilled Larry's card with 5 USDC", or "Sent 5 USDC to bob.testnet". */
export function nearTransferSummary(request: { amount: string; receiver_id: string }, token: { symbol: string; decimals: number }, receiver: string): string {
  const amount = `${Number(formatUnits(BigInt(request.amount), token.decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ${token.symbol}`;
  return receiver.endsWith("'s card") ? `Refilled ${receiver} with ${amount}` : `Sent ${amount} to ${receiver}`;
}

/** "Larry's card" when the account is an agent's spending card, else the account. */
export function cardOwner(accountId: string, agents: Array<{ name: string; nearAccountId: string | null }>): string {
  for (const agent of agents) {
    if (!agent.nearAccountId) continue;
    try {
      if (cardAccountIdOf(agent.nearAccountId) === accountId) return `${agent.name}'s card`;
    } catch { /* not an Euthyna agent account */ }
  }
  return accountId;
}



type QueuedRule = {
  queue_id: number[];
  change: RuleChange;
  proposed_by: string;
  queued_at_ns: string;
  execute_after_ns: string;
  expires_at_ns: string;
  state: "Queued" | "Executed" | "Vetoed" | "Expired";
  vetoed_by: string | null;
};

type DaoOperation = {
  op_id: number[];
  state: string;
  request: { chain_id: number; target: number[]; value: string; calldata: number[]; reference: string; gas_limit: string; max_fee_per_gas: string; max_priority_fee_per_gas: string };
  evm_nonce: number;
  tx_digest: number[];
  execute_after_ns: string | null;
  expires_at_ns: string;
  created_at_ns: string;
  vetoed_by?: string | null;
};






export type SharesDraft = {
  name: string;
  symbol: string;
  totalSupply: number;
  priceNear: string;
  allocations: Array<{ accountId: string; shares: number }>;
};


const PROFILE = BASE_PROFILE;
/** EVM chains the console offers for DAO transactions. */
const SUPPORTED_CHAINS = servedEvmChains();
const NANOS_PER_MS = 1_000_000n;
const ONE_NEAR = 1_000_000_000_000_000_000_000_000n;

function slugify(name: string): string {
  return name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "company";
}

function nowNs(): bigint {
  return BigInt(Date.now()) * NANOS_PER_MS;
}



export class OmniRolesService {
  private activationRunning = false;
  /** vault -> when the activation job reads it next (ms). Empty after a restart: every vault is read once. */
  private readonly nextActivationCheck = new Map<string, number>();
  /** When a member's transaction last asked to read the vault again (`refresh`). */
  private readonly wakeRequestedAt = new Map<string, number>();
  /** Vaults left to the idle read, and when they were read: the net tightens again if notices are turned off. */
  private readonly idleReadAt = new Map<string, number>();
  private noticesOn: () => boolean = () => false;
  private publishNotice: (vaultAccountId: string, reason: NoticeReason) => void = () => undefined;
  private readonly noticedAt = new Map<string, number>();
  /** Each company's vault and DAO → its vault: the accounts notices are published for. */
  private readonly watched = new Map<string, string>();
  private readonly firstSeenAt = new Map<string, number>();
  private readonly vaultOfOrganization = new Map<string, string>();
  /** The last pages seen per company (see `pageOpened`). */
  private readonly pagesSeen = new Map<string, string[]>();
  private readonly pageOpenedAt = new Map<string, number>();
  private readonly storageCheckedAt = new Map<string, number>();
  /** NEAR sent to each vault for its storage today (STORAGE_TOP_UP_PER_VAULT_PER_DAY_YOCTO). */
  private readonly storageTopUps = new Map<string, { day: string; yocto: bigint }>();
  /** Per vault: what only rules change, read once and kept until the rule list moves (see RULE_FACTS_TTL_MS). */
  private readonly ruleFacts = new Map<string, { fingerprint: string; values: Map<string, { value: unknown; readAt: number }> }>();
  private readonly followCheckedAt = new Map<string, number>();
  /** Rules the vault refused for now, and when to try each again. */
  private readonly refusedRules = new Map<string, { tries: number; retryAt: number }>();
  private readonly ownerTransactions: OwnerTransactions;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly near: NearClient,
    private readonly config: OmniRolesConfig,
    private readonly chain: OmniRolesChain = new RpcOmniRolesChain(config.baseRpcUrl, config.extraRpcUrls),
  ) {
    this.ownerTransactions = new OwnerTransactions(near, solanaRpc(config.solanaRpcUrl ?? SOLANA_DEVNET.rpcUrl), undefined, undefined, undefined, config.bitcoinApiUrl ? esploraApi(config.bitcoinApiUrl) : null);
  }

  // -------------------------------------------------------------------------
  // Members: NEAR accounts entered by an admin before the DAO exists
  // -------------------------------------------------------------------------

  /** The DAO's council members as on chain (seat recovery). */
  async councilOf(organizationId: string): Promise<string[]> {
    const treasury = await this.requireTreasury(organizationId);
    const policy = await this.near.viewFunction<{ roles: Array<{ name: string; kind: unknown }> }>(treasury.daoAccountId, "get_policy", {});
    return policy.roles.filter((role) => role.name === "council").flatMap((role) => ((role.kind as { Group?: string[] })?.Group ?? []));
  }

  /** The same for a screen: kept like the other reads of the DAO's policy, dropped by a notice. */
  async councilShown(organizationId: string): Promise<string[]> {
    const treasury = await this.requireTreasury(organizationId);
    const policy = await this.view<{ roles: Array<{ name: string; kind: unknown }> }>(treasury.daoAccountId, "get_policy", {});
    return policy.roles.filter((role) => role.name === "council").flatMap((role) => ((role.kind as { Group?: string[] })?.Group ?? []));
  }

  /** The company treasury, for routes that need the vault (agents). */
  async activeTreasury(organizationId: string) {
    const treasury = await this.treasury(organizationId);
    return treasury ? { status: treasury.status, daoAccountId: treasury.daoAccountId, vaultAccountId: treasury.vaultAccountId } : null;
  }

  async members(organizationId: string) {
    const members = await this.prisma.member.findMany({
      where: { organizationId },
      include: { user: { include: { sessions: { select: { id: true }, take: 1 } } } },
      orderBy: { createdAt: "asc" },
    });
    const treasury = await this.treasury(organizationId);
    return {
      locked: Boolean(treasury),
      members: members.map((member) => ({
        id: member.id,
        nearAccountId: member.nearAccountId,
        name: member.user.name === member.nearAccountId ? null : member.user.name,
        role: member.role,
        signedIn: member.user.sessions.length > 0,
      })),
    };
  }

  /** Where an account of this name would live: its owners' multisig and its vault. */
  accountIdsFor(name: string): { daoAccountId: string; vaultAccountId: string } {
    const slug = slugify(name);
    const ids = { daoAccountId: `${slug}.${this.config.daoFactoryId}`, vaultAccountId: `${slug}.${this.config.nomosId}` };
    for (const accountId of Object.values(ids)) {
      if (accountId.length > 64) throw new OmniRolesError(400, "account_id_too_long", `${accountId} is longer than 64 characters`);
    }
    return ids;
  }

  /** The EVM chains whose wallets Euthyna follows and signs for on this network. */
  walletChains(): number[] {
    return [...SUPPORTED_CHAINS];
  }

  /**
   * An account for owners given by the caller (the public API): its vault, which is its own
   * multisig with exactly these owners (their keys) and threshold, and whose security council is
   * the same owners (their accounts). No DAO: the vault is the multisig.
   */
  async createForOwners(organizationId: string, name: string, ownerWallets: Array<{ address: string; publicKey: string }>, threshold: number) {
    const owners = ownerWallets.map((owner) => owner.address);
    const vaultAccountId = this.accountIdsFor(name).vaultAccountId;
    const ids = { daoAccountId: vaultAccountId, vaultAccountId };
    if (owners.length < 1 || owners.length > 20 || new Set(owners).size !== owners.length) throw new OmniRolesError(400, "invalid_owners", "1 to 20 distinct owners");
    if (threshold < 1 || threshold > owners.length) throw new OmniRolesError(400, "invalid_threshold", "the threshold must be between 1 and the number of owners");
    // Kept as "creating" now: the chain takes longer than a request may wait. A failed creation
    // of the same name may be started again; the multisig or vault it left is reused.
    const existing = await this.prisma.treasury.findFirst({ where: { daoAccountId: ids.daoAccountId } });
    if (existing && !(existing.organizationId === organizationId && existing.status === "failed")) {
      throw new OmniRolesError(409, "name_taken", "An account of this name exists already; choose another name");
    }
    // An organization may hold several accounts: its first is also the console's ("uat").
    const consoleAccount = await this.prisma.treasury.findUnique({ where: { organizationId_environment: { organizationId, environment: "uat" } } });
    const version = await this.latestVaultVersion();
    const data = {
      name,
      nearNetwork: this.config.nearNetwork,
      baseChainId: PROFILE.chainId,
      daoAccountId: ids.daoAccountId,
      vaultAccountId: ids.vaultAccountId,
      vaultWasmSha256: version.sha256,
      status: "creating",
    };
    const row = existing
      ? await this.prisma.treasury.update({ where: { id: existing.id }, data })
      : await this.prisma.treasury.create({ data: { organizationId, environment: consoleAccount ? `api:${ids.vaultAccountId}` : "uat", ...data } });
    // The vault's council is NEAR accounts: its owners that are, else the vault itself, whose owners act for it.
    const nearOwners = owners.filter((owner) => NEAR_ACCOUNT_ID.test(owner));
    const council = nearOwners.length ? nearOwners : [vaultAccountId];
    const done = this.createTreasury(organizationId, name, { ...ids, council, threshold, ownerKeys: ownerWallets.map((owner) => owner.publicKey) }, row.id).catch(async (error: unknown) => {
      await this.prisma.treasury.update({ where: { id: row.id }, data: { status: "failed" } });
      throw error;
    });
    return { treasuryId: row.id, done };
  }

  private async createTreasury(
    organizationId: string,
    daoName: string,
    /** With `ownerKeys`, the vault is its own multisig (owners: these keys) and there is no DAO. */
    plan: { daoAccountId: string; vaultAccountId: string; council: string[]; threshold: number; ownerKeys?: string[] },
    /** The row an API creation already holds for this account. */
    rowId: string | null = null,
  ): Promise<{ daoTransaction: string; vaultTransaction: string }> {
    const existing = await this.prisma.treasury.findUnique({
      where: { organizationId_environment: { organizationId, environment: "uat" } },
    });
    if (!rowId && existing) throw new OmniRolesError(409, "treasury_exists", "this company already has a treasury");
    const council = plan.council;
    const version = await this.latestVaultVersion();
    const deposit = await this.near.viewFunction<string>(this.config.nomosId, "vault_deposit", { code_hash: version.codeHash });

    // Resumable: a DAO or vault left by an earlier attempt for the same council
    // is reused; one that belongs to someone else means the name is taken.
    const multisig = plan.ownerKeys !== undefined;
    const daoReady = multisig || (await this.ownDao(plan.daoAccountId, council));
    const vaultReady = await this.ownVault(plan.vaultAccountId, plan.daoAccountId);

    // Check the relayer can pay for what is left, so a half-made company is rare.
    const needed = (daoReady ? 0n : BigInt(this.config.daoCreateDepositYocto)) + (vaultReady ? 0n : BigInt(deposit)) + ONE_NEAR;
    const relayer = this.near.relayerAccountId();
    const balance = BigInt((await this.near.getAccount(relayer).catch(() => ({ amount: "0" }))).amount);
    if (balance < needed) {
      throw new OmniRolesError(503, "relayer_low_funds", `${relayer} needs ${formatNear(needed)} NEAR to create this company and holds ${formatNear(balance)}`);
    }

    let daoTransaction = "existing";
    if (!daoReady) {
      const daoArgs = {
        config: { name: `${daoName} treasury DAO`, purpose: "Set the rules AI agents follow with company funds", metadata: "" },
        policy: this.ownersPolicy(council, plan.threshold),
      };
      daoTransaction = await this.near.callFunction(
        this.config.daoFactoryId,
        "create",
        { name: plan.daoAccountId.split(".")[0], args: Buffer.from(JSON.stringify(daoArgs)).toString("base64") },
        "150000000000000",
        this.config.daoCreateDepositYocto,
      ).catch((error: unknown) => landedAnyway(error, () => this.ownDao(plan.daoAccountId, council)));
      if (!(await untilFinal(() => this.ownDao(plan.daoAccountId, council)))) {
        throw new OmniRolesError(500, "dao_not_created", `${this.config.daoFactoryId} did not create ${plan.daoAccountId} (transaction ${daoTransaction})`);
      }
    }

    let vaultTransaction = "existing";
    if (!vaultReady) {
      const initArgs = {
        client_id: plan.daoAccountId.split(".")[0],
        owner_id: plan.daoAccountId,
        mpc_contract_id: this.config.mpcContractId,
        policy_version: 1,
        registry_version: 1,
        operation_ttl_ns: this.config.operationTtlNs,
        rule_delay_ns: this.config.ruleDelayNs,
        rule_expiration_ns: this.config.ruleExpirationNs,
        council,
        // The vault maps chains and finality by network: on mainnet it must be told so (its default is testnet).
        settlement_config: SERVER_NET === "mainnet"
          ? { cancel_after_ns: "3600000000000", unconfirmed_after_ns: "21600000000000", foreign_tx_domain_id: 3, mainnet: true }
          : null,
        ...(multisig ? { owners: { owners: plan.ownerKeys, threshold: plan.threshold } } : {}),
      };
      // Nomos creates the vault with no access key, owned by the DAO, from the
      // version pinned here; only the DAO can later move it to another version.
      vaultTransaction = await this.near.callFunction(
        this.config.nomosId,
        "create_vault",
        {
          name: plan.vaultAccountId.split(".")[0],
          args: Buffer.from(JSON.stringify(initArgs)).toString("base64"),
          code_hash: version.codeHash,
        },
        "300000000000000",
        deposit,
      ).catch((error: unknown) => landedAnyway(error, () => this.ownVault(plan.vaultAccountId, plan.daoAccountId)));
      if (!(await untilFinal(() => this.ownVault(plan.vaultAccountId, plan.daoAccountId)))) {
        throw new OmniRolesError(500, "vault_not_created", `${this.config.nomosId} did not create ${plan.vaultAccountId} (transaction ${vaultTransaction}); the DAO is kept, try again`);
      }
    }
    if (rowId) {
      await this.prisma.treasury.update({ where: { id: rowId }, data: { vaultWasmSha256: version.sha256, status: "wallet_pending" } });
    } else {
      await this.prisma.treasury.create({
        data: {
          organizationId,
          environment: "uat",
          nearNetwork: this.config.nearNetwork,
          baseChainId: PROFILE.chainId,
          daoAccountId: plan.daoAccountId,
          vaultAccountId: plan.vaultAccountId,
          vaultWasmSha256: version.sha256,
          status: "wallet_pending",
        },
      });
    }
    return { daoTransaction, vaultTransaction };
  }

  /** True when `daoAccountId` exists and is governed by exactly this council; throws if it is someone else's. */
  private async ownDao(daoAccountId: string, council: string[]): Promise<boolean> {
    if (!(await this.accountExists(daoAccountId))) return false;
    const policy = await this.near.viewFunction<{ roles: Array<{ kind: unknown }> }>(daoAccountId, "get_policy").catch(() => null);
    const members = (policy?.roles ?? []).flatMap((role) => ((role.kind as { Group?: string[] })?.Group ?? [])).sort();
    if (members.join(",") !== [...council].sort().join(",")) {
      throw new OmniRolesError(409, "account_taken", `${daoAccountId} already exists with other members; choose another company name`);
    }
    return true;
  }

  /** True when the vault exists, is owned by this DAO and was made by Nomos; throws if it is someone else's. */
  private async ownVault(vaultAccountId: string, daoAccountId: string): Promise<boolean> {
    if (!(await this.accountExists(vaultAccountId))) return false;
    const [owner, source] = await Promise.all([
      this.near.viewFunction<string>(vaultAccountId, "owner_id").catch(() => null),
      this.near.viewFunction<string>(vaultAccountId, "code_source").catch(() => null),
    ]);
    if (owner !== daoAccountId || source !== this.config.nomosId) {
      throw new OmniRolesError(409, "account_taken", `${vaultAccountId} already exists and is not this company's vault; choose another company name`);
    }
    return true;
  }

  /** The owners' multisig: one group, every owner may propose and approve, `threshold` of them decide. */
  private ownersPolicy(owners: string[], threshold: number) {
    return {
      roles: [{ name: COUNCIL_ROLE, kind: { Group: owners }, permissions: [...COUNCIL_PERMISSIONS], vote_policy: {} }],
      default_vote_policy: { weight_kind: "RoleWeight", quorum: "0", threshold: String(threshold) },
      proposal_bond: this.config.proposalBondYocto,
      proposal_period: this.config.proposalPeriodNs,
      bounty_bond: this.config.proposalBondYocto,
      bounty_forgiveness_period: this.config.proposalPeriodNs,
    };
  }

  private daoPolicy(plan: { council: Array<{ nearAccountId: string }> }, options: { shareholders?: boolean } = {}) {
    return councilPolicy(plan.council.map((member) => member.nearAccountId), {
      proposalBond: this.config.proposalBondYocto,
      proposalPeriodNs: this.config.proposalPeriodNs,
    }, options);
  }

  // -------------------------------------------------------------------------
  // Shares
  // -------------------------------------------------------------------------

  /** One shares contract per company, next to its vault. */
  private sharesAccountOf(treasury: { vaultAccountId: string; daoAccountId: string }): string {
    // Vaults made before Nomos were <slug>-vault.<parent>; Nomos vaults are <slug>.<nomos>.
    if (treasury.vaultAccountId.includes("-vault.")) return treasury.vaultAccountId.replace(/-vault\./, "-shares.");
    return `${treasury.daoAccountId.split(".")[0]}-shares.${this.config.accountParent}`;
  }

  // -------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------

  /** The vault was made by this Nomos and runs a version published there (code read from NEAR). */
  async runsPublishedVault(vaultAccountId: string): Promise<boolean> {
    const [source, account] = await Promise.all([
      this.near.viewFunction<string>(vaultAccountId, "code_source"),
      this.near.getAccount(vaultAccountId),
    ]);
    if (source !== this.config.nomosId) return false;
    const published = (await this.vaultVersions(source)).map((version) => version.codeHash);
    return published.includes(account.global_contract_hash ?? account.code_hash);
  }

  // -------------------------------------------------------------------------
  // Vault versions (published on Nomos) and DAO-voted upgrades
  // -------------------------------------------------------------------------

  /** The vault's code against the versions published on Nomos. */
  async versions(organizationId: string) {
    const treasury = await this.requireTreasury(organizationId);
    this.forget(treasury.vaultAccountId);
    const [account, source] = await Promise.all([
      this.near.getAccount(treasury.vaultAccountId),
      this.near.viewFunction<string>(treasury.vaultAccountId, "code_source").catch(() => null),
    ]);
    // Versions come from where this vault fetches them (its Nomos, or another one the DAO voted).
    const nomosId = source ?? this.config.nomosId;
    const published = await this.near.viewFunction<Array<{ code_hash: string; size: number; notes: string; published_at_ns: string }>>(nomosId, "versions").catch(() => []);
    const current = account.code_hash;
    const latest = published.at(-1)?.code_hash ?? null;
    return {
      vaultAccountId: treasury.vaultAccountId,
      nomosId,
      current,
      latest,
      // Vaults made before Nomos cannot fetch code: they have no upgrade path.
      upgradable: source !== null,
      versions: published.map((version, index) => ({
        index: index + 1,
        codeHash: version.code_hash,
        size: version.size,
        notes: version.notes,
        publishedAt: new Date(Number(BigInt(version.published_at_ns) / 1_000_000n)).toISOString(),
        current: version.code_hash === current,
      })).reverse(),
    };
  }

  /** Fees for transactions the vault writes itself (a hard revocation, version 14): no call to estimate. */
  async evmFees(chainId: number): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const zero = "0x0000000000000000000000000000000000000000" as Hex;
    const fees = await this.chain.fees({ chainId, from: zero, calls: [{ to: zero, value: 0n, data: "0x" as Hex, index: 0 } as never] });
    return { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
  }

  /**
   * The owners' EVM transactions as the vault takes them (`submit_transactions`): gas estimated
   * from the account's own wallet on each chain, calls of one chain together and in order.
   */
  async draftTransactions(vaultAccountId: string, transactions: Array<{ chainId: number; to: string; value?: string | undefined; data?: string | undefined; gas?: string | undefined }>): Promise<DaoTransactionDraft[]> {
    const input = { transactions };
    const treasury = { vaultAccountId };
    if (input.transactions.length === 0 || input.transactions.length > 10) {
      throw new OmniRolesError(400, "invalid_transactions", "between 1 and 10 transactions per proposal");
    }
    // Calls of one chain run in order from the same wallet: estimate them together.
    const byChain = new Map<number, Array<{ index: number; to: Hex; value: bigint; data: Hex; gas?: bigint | undefined }>>();
    input.transactions.forEach((transaction, index) => {
      const calls = byChain.get(transaction.chainId) ?? [];
      calls.push({
        index,
        to: getAddress(transaction.to),
        value: BigInt(transaction.value ?? "0"),
        data: (transaction.data && transaction.data !== "0x" ? transaction.data : "0x") as Hex,
        gas: transaction.gas ? BigInt(transaction.gas) : undefined,
      });
      byChain.set(transaction.chainId, calls);
    });
    const drafts: DaoTransactionDraft[] = new Array(input.transactions.length);
    for (const [chainId, calls] of byChain) {
      const wallet = await this.view<{ address: number[] | null } | null>(treasury.vaultAccountId, "get_wallet", { chain_id: chainId }).catch(() => null);
      if (!wallet?.address) {
        throw new OmniRolesError(409, "wallet_missing", `the company wallet is not created on ${chainName(chainId)} yet: propose it first`);
      }
      const from = getAddress(hexOf(wallet.address));
      let fees;
      try {
        fees = await this.chain.fees({ chainId, from, calls });
      } catch (error) {
        if (!(error instanceof GasEstimateError)) throw error;
        const position = input.transactions.length > 1 ? `transaction ${calls[error.index]!.index + 1}` : "the transaction";
        if (error.code === "would_revert") {
          throw new OmniRolesError(422, "would_revert", `${position} would fail on ${chainName(chainId)}: ${error.message}`);
        }
        throw new OmniRolesError(503, "gas_estimate_unavailable", `no ${chainName(chainId)} RPC could estimate ${position}; try again: ${error.message}`);
      }
      calls.forEach((call, position) => {
        drafts[call.index] = {
          chainId,
          to: call.to,
          value: call.value.toString(),
          data: call.data,
          gasLimit: fees.gasLimits[position]!.toString(),
          maxFeePerGas: fees.maxFeePerGas.toString(),
          maxPriorityFeePerGas: fees.maxPriorityFeePerGas.toString(),
        };
      });
    }
    return drafts;
  }

  async suppliers(organizationId: string) {
    const treasury = await this.requireTreasury(organizationId);
    return { entries: await this.near.viewFunction<Array<{ address: number[]; label: string }>>(treasury.vaultAccountId, "get_address_list", { list: "suppliers" }) };
  }

  /**
   * Change who votes. Two proposals, voted together: the DAO policy (members
   * and the two-thirds threshold, applies on approval) and the vault's security
   * council (who can veto and pause, applies after the veto window).
   */
  async membersProposals(organizationId: string, nextMembers: string[]) {
    const treasury = await this.requireTreasury(organizationId);
    const members = nextMembers.map((member) => member.trim().toLowerCase());
    for (const accountId of members) {
      if (!NEAR_ACCOUNT_ID.test(accountId)) throw new OmniRolesError(400, "invalid_account", `${accountId} is not a NEAR account id`);
      if (!(await this.accountExists(accountId))) throw new OmniRolesError(422, "account_not_found", `${accountId} does not exist on NEAR ${this.config.nearNetwork}`);
    }
    let policy: ReturnType<typeof councilPolicy>;
    const current = await this.near.viewFunction<{ roles: Parameters<typeof hasShareholdersRole>[0]["roles"] }>(treasury.daoAccountId, "get_policy", {});
    try {
      policy = this.daoPolicy({ council: members.map((nearAccountId) => ({ nearAccountId })) }, { shareholders: hasShareholdersRole(current) });
    } catch (error) {
      throw new OmniRolesError(400, "invalid_members", error instanceof Error ? error.message : String(error));
    }
    const title = `Change members: ${members.join(", ")}`;
    const policyDraft = {
      receiverId: treasury.daoAccountId,
      args: membersProposalArgs(policy, title),
      deposit: this.config.proposalBondYocto,
      title,
      summary: [describePolicyChange({ ChangePolicy: { policy } })!].map(({ title: heading, details }) => ({ title: heading, details })),
    };
    const councilDraft = await this.proposal(treasury, "Update the security council", [
      { method: "queue_rule_change", change: { SetCouncil: { members } } },
    ]);
    return { proposals: [policyDraft, councilDraft] };
  }

  private async proposal(
    treasury: { daoAccountId: string; vaultAccountId: string },
    title: string,
    calls: VaultCall[],
    labels: Record<string, string> = {},
  ) {
    const args = proposalArgs(treasury.vaultAccountId, title, calls);
    const changes = calls.flatMap((call) => (call.method === "queue_rule_change" ? [call.change] : []));
    const context = { profile: PROFILE, labels, budgets: budgetsOf(changes, PROFILE) };
    return {
      receiverId: treasury.daoAccountId,
      args,
      deposit: this.config.proposalBondYocto,
      title,
      summary: calls.map((call) => describeVaultCall(call, context)),
    };
  }

  /**
   * One vault's due work, and when it next has something due: the earliest
   * veto window still running, or null when nothing is queued.
   */
  private async activateDue(organizationId: string, account?: { vaultAccountId: string }): Promise<{ hashes: string[]; nextDueMs: number | null }> {
    // The job passes each account it follows: an organization may hold several (made through the API).
    const treasury = account ?? await this.requireTreasury(organizationId);
    // Fresh from the chain, never the screens' cache: a stale list would miss a rule or run one twice.
    const rules = await this.near.viewFunction<QueuedRule[]>(treasury.vaultAccountId, "list_rule_changes", { before: null, limit: 50 });
    this.noteRules(treasury.vaultAccountId, rules);
    const now = nowNs();
    const queued = rules.filter((rule) => rule.state === "Queued" && now <= BigInt(rule.expires_at_ns));
    const ready = queued
      .filter((rule) => BigInt(rule.execute_after_ns) <= now)
      // Oldest first: a role must exist before its memberships.
      .reverse();
    // Storage pays for agent operations too: checked every 10 minutes, and before any write here.
    const lastStorageCheck = this.storageCheckedAt.get(treasury.vaultAccountId) ?? 0;
    if (ready.length || Date.now() - lastStorageCheck > STORAGE_CHECK_EVERY_MS) {
      await this.keepStorageFunded(treasury.vaultAccountId);
      this.storageCheckedAt.set(treasury.vaultAccountId, Date.now());
    }
    const hashes: string[] = [];
    const retries: bigint[] = [];
    for (const rule of ready) {
      // A rule the vault refused (a role still busy: ERR_ROLE_IN_USE) is not sent again on every
      // pass: each try is a failed transaction, paid in gas, that also crowds the vault's history.
      const key = `${treasury.vaultAccountId}:${hexOf(rule.queue_id)}`;
      const refused = this.refusedRules.get(key);
      if (refused && refused.retryAt > Date.now()) {
        retries.push(BigInt(refused.retryAt) * 1_000_000n);
        continue;
      }
      // An upgrade fetches and deploys ~800 KB of code: give it the full 300 Tgas.
      const gas = rule.change && typeof rule.change === "object" && "Upgrade" in rule.change ? "300000000000000" : "100000000000000";
      // One rule the vault refuses for now (a budget still reserved by an unsettled operation:
      // ERR_ALLOWANCE_IN_USE, ERR_ROLE_IN_USE) must not hold back the others: it is tried again next round.
      try {
        hashes.push(await this.near.callFunction(treasury.vaultAccountId, "execute_rule_change", { queue_id: rule.queue_id }, gas, "0"));
        this.refusedRules.delete(key);
      } catch (error) {
        const tries = (refused?.tries ?? 0) + 1;
        const retryAt = Date.now() + Math.min(REFUSED_RULE_MAX_WAIT_MS, REFUSED_RULE_FIRST_WAIT_MS * 2 ** (tries - 1));
        this.refusedRules.set(key, { tries, retryAt });
        retries.push(BigInt(retryAt) * 1_000_000n);
        console.warn(`rule ${Object.keys(rule.change ?? {})[0] ?? "change"} on ${treasury.vaultAccountId} not applied yet: ${String(error).match(/ERR_[A-Z_]+/)?.[0] ?? String(error).slice(0, 120)}`);
      }
    }
    // A rule the keeper just applied may change what the vault pays or runs: read it again.
    if (hashes.length) this.ruleFacts.delete(treasury.vaultAccountId);
    const dao = await this.startDaoTransactions(organizationId, treasury);
    hashes.push(...dao.hashes);
    // A rule that just ran may be an upgrade that brings the owners' Solana and NEAR transactions.
    if (hashes.length) this.ownerTransactions.forget(treasury.vaultAccountId);
    const owned = await this.ownerTransactions.follow(treasury.vaultAccountId).catch((error: unknown) => {
      console.warn(`owner transactions of ${treasury.vaultAccountId} not followed yet: ${String(error).match(/ERR_[A-Z_]+/)?.[0] ?? String(error).slice(0, 120)}`);
      return { hashes: [] as string[], nextDueNs: [nowNs() + BUSY_RECHECK_NS] };
    });
    hashes.push(...owned.hashes);
    const orders = await this.runStandingOrders(treasury.vaultAccountId);
    hashes.push(...orders.hashes);
    const follow = await this.followBankSigner(treasury.vaultAccountId);
    hashes.push(...follow.hashes);
    // A vault that pays IBANs: an agent's payout queues its EURC transfer when the enclave answers,
    // without any call to this server. Read such a vault every minute so the transfer starts at once.
    const banking = await this.ruleFact<unknown>(treasury.vaultAccountId, "get_bank_config", () => this.near.viewFunction<unknown>(treasury.vaultAccountId, "get_bank_config", {}).catch(() => null));
    if (hashes.length) {
      this.forget(treasury.vaultAccountId);
      // The worker's jobs too: a rule may have voted sponsored gas (the wallet is delegated next).
      this.publishNotice(treasury.vaultAccountId, "rule");
    }
    // Every minute, or with notices on only while something happens on the vault.
    const bankActive = !this.noticesOn() || Date.now() - (this.noticedAt.get(treasury.vaultAccountId) ?? 0) < BANK_ACTIVE_MS;
    const waitingNs = [
      ...queued.filter((rule) => BigInt(rule.execute_after_ns) > now).map((rule) => BigInt(rule.execute_after_ns)),
      ...dao.nextDueNs,
      ...owned.nextDueNs,
      ...orders.nextDueNs,
      ...follow.nextDueNs,
      ...(banking && bankActive ? [nowNs() + BANK_RECHECK_NS] : []),
      ...retries,
    ];
    const nextDueMs = waitingNs.length ? Number(waitingNs.reduce((a, b) => (a < b ? a : b)) / 1_000_000n) : null;
    return { hashes, nextDueMs };
  }

  /** The rule list moved (a rule queued, applied, vetoed): forget what rules decide. */
  private noteRules(vaultAccountId: string, rules: QueuedRule[]): void {
    const fingerprint = rules.map((rule) => `${hexOf(rule.queue_id)}:${rule.state}`).join(",");
    const known = this.ruleFacts.get(vaultAccountId);
    if (known?.fingerprint === fingerprint) return;
    this.ruleFacts.set(vaultAccountId, { fingerprint, values: new Map() });
    // The rules moved on chain, whoever moved them (a vote signed outside the console too): the
    // screens read again. Not on the first read after a start, when nothing is kept yet.
    if (known) {
      this.forgetClasses(vaultAccountId, ALL_CLASSES);
      this.noticedAt.set(vaultAccountId, Date.now());
    }
  }

  /** A read that only a rule changes: from the last read while the rule list has not moved. */
  private async ruleFact<T>(vaultAccountId: string, method: string, read: () => Promise<T>): Promise<T> {
    const facts = this.ruleFacts.get(vaultAccountId) ?? { fingerprint: "", values: new Map() };
    this.ruleFacts.set(vaultAccountId, facts);
    const kept = facts.values.get(method);
    if (kept && Date.now() - kept.readAt < RULE_FACTS_TTL_MS) return kept.value as T;
    const value = await read();
    facts.values.set(method, { value, readAt: Date.now() });
    return value;
  }

  /**
   * Payroll and other standing orders the members voted: run the one that is due (anyone may; the
   * vault pays exactly the voted beneficiary and amount). One at a time: a vault has one euro payout
   * in flight, so the next waits for the enclave's answer.
   */
  private async runStandingOrders(vaultAccountId: string): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    type Order = { id: number; next_at_ns: string; runs?: number };
    // Kept between passes: an order changes only by a vote or by being run (then read again).
    const orders = await this.ruleFact<Order[] | null>(vaultAccountId, "list_standing_orders", () => this.near.viewFunction<Order[]>(vaultAccountId, "list_standing_orders", {}).catch(() => null));
    if (!orders?.length) return { hashes: [], nextDueNs: [] };
    const now = nowNs();
    const later = orders.filter((order) => BigInt(order.next_at_ns) > now).map((order) => BigInt(order.next_at_ns));
    const due = orders.filter((order) => BigInt(order.next_at_ns) <= now);
    if (!due.length) return { hashes: [], nextDueNs: later };
    // A refused payout gives the order back with the same date: without this, it would be run
    // again on every pass (a failed payout, and a call to the enclave, every few seconds).
    const failures = await this.standingOrderFailures(vaultAccountId);
    const waits: bigint[] = [];
    const runnable = due.find((order) => {
      const failed = failures.get(`SO${order.id}-${(order.runs ?? 0) + 1}`) ?? [];
      if (failed.length >= STANDING_ORDER_ATTEMPTS) return false;
      if (!failed.length) return true;
      const retryAt = failed[failed.length - 1]! + STANDING_ORDER_BACKOFF_NS * 2n ** BigInt(failed.length - 1);
      if (retryAt <= now) return true;
      waits.push(retryAt);
      return false;
    });
    if (!runnable) return { hashes: [], nextDueNs: [...waits, ...later] };
    try {
      const hash = await this.near.callFunction(vaultAccountId, "run_standing_order", { id: runnable.id }, "250000000000000", "0");
      this.ruleFacts.get(vaultAccountId)?.values.delete("list_standing_orders");
      console.log(JSON.stringify({ event: "omniroles.standing_order_run", vaultAccountId, id: runnable.id, hash }));
      return { hashes: [hash], nextDueNs: [now + BUSY_RECHECK_NS, ...waits, ...later] };
    } catch (error) {
      // Another payout in flight (ERR_BANK_PAYOUT_PENDING) or the bank not set up yet: next round.
      console.warn(`standing order ${runnable.id} on ${vaultAccountId} not run yet: ${String(error).match(/ERR_[A-Z_]+|BeneficiaryNotAllowed/)?.[0] ?? String(error).slice(0, 120)}`);
      return { hashes: [], nextDueNs: [now + BUSY_RECHECK_NS, ...waits, ...later] };
    }
  }

  /**
   * A vault that follows its enclave project: when the project's active version is new to the
   * vault, ask the vault to queue it (`follow_bank_signer`, open to anyone). The vault queues it
   * as an ordinary rule: this job applies it once the veto window is over, like any vote.
   */
  private async followBankSigner(vaultAccountId: string): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    type Source = { project: string; follow: boolean; last_queued: string | null } | null;
    const source = await this.ruleFact<Source>(vaultAccountId, "get_bank_signer_source", () => this.near.viewFunction<Source>(vaultAccountId, "get_bank_signer_source", {}).catch(() => null));
    if (!source?.follow) return { hashes: [], nextDueNs: [] };
    const recheck = nowNs() + FOLLOW_RECHECK_NS;
    // The project's versions change rarely (a release): look once an hour.
    if (Date.now() - (this.followCheckedAt.get(vaultAccountId) ?? 0) < Number(FOLLOW_RECHECK_NS / 1_000_000n)) return { hashes: [], nextDueNs: [] };
    this.followCheckedAt.set(vaultAccountId, Date.now());
    const config = await this.near.viewFunction<{ outlayer_id: string; signer_hash: string } | null>(vaultAccountId, "get_bank_config", {}).catch(() => null);
    const project = config ? await this.near.viewFunction<{ active_version?: string } | null>(config.outlayer_id, "get_project", { project_id: source.project }).catch(() => null) : null;
    const active = project?.active_version?.toLowerCase();
    if (!config || !active || active === config.signer_hash.toLowerCase() || active === source.last_queued) return { hashes: [], nextDueNs: [recheck] };
    try {
      const hash = await this.near.callFunction(vaultAccountId, "follow_bank_signer", {}, "80000000000000", "0");
      console.log(JSON.stringify({ event: "omniroles.bank_signer_followed", vaultAccountId, version: active, hash }));
      this.ruleFacts.delete(vaultAccountId);
      return { hashes: [hash], nextDueNs: [nowNs() + BUSY_RECHECK_NS] };
    } catch (error) {
      console.warn(`bank signer of ${vaultAccountId} not followed yet: ${String(error).match(/ERR_[A-Z_]+/)?.[0] ?? String(error).slice(0, 120)}`);
      return { hashes: [], nextDueNs: [recheck] };
    }
  }

  /** The failed payouts of recent standing-order runs, by reference ("SO3-1"), oldest first. */
  private async standingOrderFailures(vaultAccountId: string): Promise<Map<string, bigint[]>> {
    const failures = new Map<string, bigint[]>();
    const count = await this.near.viewFunction<number>(vaultAccountId, "count_bank_payouts", {}).catch(() => 0);
    if (!count) return failures;
    const payouts = await this.near.viewFunction<Array<{ reference: string; state: string; created_at_ns: string }>>(
      vaultAccountId, "list_bank_payouts", { from_index: Math.max(0, count - 30), limit: 30 },
    ).catch(() => []);
    for (const payout of payouts) {
      if (payout.state !== "Failed" || !/^SO\d+-\d+$/.test(payout.reference)) continue;
      failures.set(payout.reference, [...(failures.get(payout.reference) ?? []), BigInt(payout.created_at_ns)]);
    }
    return failures;
  }

  /**
   * Every operation the vault keeps (and every MPC signature it stores) costs
   * NEAR storage. When the vault runs short, the MPC callback cannot store the
   * signature and the operation sticks: top it up from the relayer first.
   * Only NEAR for storage moves here, never company funds.
   */
  private async keepStorageFunded(vaultAccountId: string): Promise<void> {
    const account = await this.near.getAccount(vaultAccountId).catch(() => null);
    if (!account) return;
    const free = BigInt(account.amount) - BigInt(account.storage_usage ?? 0) * STORAGE_PRICE_PER_BYTE;
    if (free >= STORAGE_LOW_YOCTO) return;
    const day = new Date().toISOString().slice(0, 10);
    const given = this.storageTopUps.get(vaultAccountId);
    const today = given?.day === day ? given.yocto : 0n;
    if (today + STORAGE_TOP_UP_YOCTO > STORAGE_TOP_UP_PER_VAULT_PER_DAY_YOCTO) {
      console.warn(JSON.stringify({ event: "omniroles.vault_storage_topup_capped", vaultAccountId, freeYocto: free.toString(), todayYocto: today.toString() }));
      return;
    }
    this.storageTopUps.set(vaultAccountId, { day, yocto: today + STORAGE_TOP_UP_YOCTO });
    await this.near.executeActions(vaultAccountId, [{ type: "Transfer", depositYocto: STORAGE_TOP_UP_YOCTO.toString() }]);
    console.log(JSON.stringify({ event: "omniroles.vault_storage_topped_up", vaultAccountId, freeYocto: free.toString() }));
  }

  /**
   * Start the next voted transaction of each chain once its veto window has
   * passed and the wallet is free (permissionless on chain), then hand every
   * started one to the worker, which broadcasts it like an agent operation.
   */
  private async startDaoTransactions(organizationId: string, treasury: { vaultAccountId: string }): Promise<{ hashes: string[]; nextDueNs: bigint[] }> {
    const transactions = await this.near.viewFunction<DaoOperation[]>(treasury.vaultAccountId, "list_dao_transactions", { limit: 50 }).catch(() => null);
    if (!transactions) return { hashes: [], nextDueNs: [] }; // vault deployed before DAO transactions
    const hashes: string[] = [];
    // The start transaction carries the MPC response: the worker recovers the
    // signature from it if the vault could not store it.
    const startedBy = new Map<number, string>();
    const now = nowNs();
    // A chain is busy while one of its transactions is being signed, or waits on chain with a wallet
    // nonce. A sponsored call (EIP-7702) uses no nonce of the wallet: the next one may start at once.
    const signedSponsored = await Promise.all(transactions.filter((item) => item.state === "PossiblySigned").map(async (item) => ({
      item,
      sponsored: await this.near.viewFunction<{ deadline: number } | null>(treasury.vaultAccountId, "get_sponsored_operation", { op_id: item.op_id }).catch(() => null),
    })));
    const busy = new Set([
      ...transactions.filter((item) => ["Prepared", "Queued"].includes(item.state)).map((item) => item.request.chain_id),
      ...signedSponsored.filter((entry) => !entry.sponsored).map((entry) => entry.item.request.chain_id),
    ]);
    const waiting = transactions
      .filter((item) => item.state === "Scheduled" && item.execute_after_ns !== null && BigInt(item.execute_after_ns) <= now && now <= BigInt(item.expires_at_ns))
      .reverse();
    for (const item of waiting) {
      const chainId = item.request.chain_id;
      if (busy.has(chainId)) continue;
      busy.add(chainId);
      const hash = await this.near.callFunction(treasury.vaultAccountId, "start_dao_transaction", { chain_id: chainId }, "150000000000000", "0");
      hashes.push(hash);
      startedBy.set(chainId, hash);
    }
    const started = hashes.length
      ? await this.near.viewFunction<DaoOperation[]>(treasury.vaultAccountId, "list_dao_transactions", { limit: 50 })
      : transactions;
    // Voted transactions still in their veto window, or waiting for the chain's wallet to be free.
    const nextDueNs = transactions
      .filter((item) => item.state === "Scheduled" && item.execute_after_ns !== null && now <= BigInt(item.expires_at_ns))
      .map((item) => (BigInt(item.execute_after_ns!) > now ? BigInt(item.execute_after_ns!) : now + BUSY_RECHECK_NS));
    for (const item of started.filter((entry) => entry.state !== "Scheduled")) {
      const opId = hexOf(item.op_id);
      const existing = await this.prisma.operation.findUnique({ where: { organizationId_opId: { organizationId, opId } } });
      if (existing) continue;
      await this.prisma.operation.create({
        data: {
          organizationId,
          opId,
          agentId: null,
          vaultAccountId: treasury.vaultAccountId,
          reference: item.request.reference,
          chainId: item.request.chain_id,
          state: item.state,
          txDigest: hexOf(item.tx_digest),
          evmNonce: BigInt(item.evm_nonce),
          amount: "0",
          nearAuthorizationTxHash: item.state === "PossiblySigned" || item.state === "Queued" ? startedBy.get(item.request.chain_id) ?? null : null,
          nextAttemptAt: new Date(),
        },
      });
    }
    return { hashes, nextDueNs };
  }

  /**
   * The background job (every few seconds). One pass at a time, in the RPC
   * background lane so screens go first, and only the vaults that are due:
   * a vault with a veto window running is checked when it ends; an idle
   * vault every minute (a new rule waits a whole veto window, at least
   * minutes, before it can run); a vault that errors, later.
   */
  async activateAllReadyRules(): Promise<{ checked: number; skipped: boolean }> {
    if (this.activationRunning) return { checked: 0, skipped: true };
    this.activationRunning = true;
    try {
      return await inBackground(async () => {
        // An account still being created through the API, or that failed, has nothing on chain to follow yet.
        const treasuries = await this.prisma.treasury.findMany({ where: { status: { notIn: ["creating", "failed"] } }, select: { organizationId: true, vaultAccountId: true, daoAccountId: true, environment: true } });
        for (const treasury of treasuries) {
          // The console's account; an organization's further accounts are the API's.
          if (!treasury.environment?.startsWith("api:")) this.vaultOfOrganization.set(treasury.organizationId, treasury.vaultAccountId);
          // A company seen for the first time (just created, or this server just started) counts as active.
          if (!this.watched.has(treasury.vaultAccountId)) this.firstSeenAt.set(treasury.vaultAccountId, Date.now());
          this.watched.set(treasury.vaultAccountId, treasury.vaultAccountId);
          if (treasury.daoAccountId) this.watched.set(treasury.daoAccountId, treasury.vaultAccountId);
        }
        const now = Date.now();
        const followed = this.noticesOn();
        const due = treasuries.filter((treasury) => {
          if ((this.nextActivationCheck.get(treasury.vaultAccountId) ?? 0) <= now) return true;
          // Scheduled an hour away while notices were on, and they no longer are: the usual idle read.
          const idleRead = this.idleReadAt.get(treasury.vaultAccountId);
          return !followed && idleRead !== undefined && idleRead + IDLE_RECHECK_MS <= now;
        });
        let index = 0;
        const lane = async () => {
          while (index < due.length) {
            const treasury = due[index++]!;
            const readAt = Date.now();
            try {
              // One vault that never answers must not hold the others, nor the next pass.
              const { nextDueMs } = await withTimeout(this.activateDue(treasury.organizationId, treasury), VAULT_PASS_TIMEOUT_MS, () => new Error(`no end after ${VAULT_PASS_TIMEOUT_MS / 1_000} s`));
              // A little after the window ends: the chain's clock decides, not ours.
              const idleAt = Date.now() + (this.noticesOn() ? NOTIFIED_IDLE_RECHECK_MS : IDLE_RECHECK_MS);
              let next = nextDueMs === null ? idleAt : Math.min(nextDueMs + DUE_MARGIN_MS, idleAt);
              if (next === idleAt) this.idleReadAt.set(treasury.vaultAccountId, readAt);
              else this.idleReadAt.delete(treasury.vaultAccountId);
              // A vote that came in while this pass read the vault was not seen by it, and one from the
              // last few seconds may not be final yet: read again soon instead of pushing the vault
              // back to the idle read (5 minutes), which held a voted role for 5 minutes on 9 November.
              const woken = this.wakeRequestedAt.get(treasury.vaultAccountId);
              if (woken !== undefined && woken >= readAt - WAKE_FOLLOW_MS) next = Math.min(next, Math.max(woken, readAt) + 8_000);
              this.nextActivationCheck.set(treasury.vaultAccountId, Math.max(next, Date.now() + 1_000));
            } catch (error) {
              const missing = /CodeDoesNotExist|MethodNotFound|does not exist|Cannot find contract code/i.test(String(error));
              this.nextActivationCheck.set(treasury.vaultAccountId, Date.now() + (missing ? BROKEN_RECHECK_MS : ERROR_RECHECK_MS));
              console.error(`rule activation failed for ${treasury.vaultAccountId}:`, error);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(ACTIVATION_LANES, due.length) }, lane));
        return { checked: due.length, skipped: false };
      });
    } finally {
      this.activationRunning = false;
    }
  }

  // -------------------------------------------------------------------------
  // Roles, agents' dry runs and activity
  // -------------------------------------------------------------------------

  async roles(organizationId: string) {
    const treasury = await this.requireTreasury(organizationId);
    const labels = await this.labels(organizationId);
    const rules = await this.view<QueuedRule[]>(treasury.vaultAccountId, "list_rule_changes", { before: null, limit: 50 });
    const executed = rules.filter((rule) => rule.state === "Executed").reverse().map((rule) => rule.change);
    const budgets = budgetsOf(executed, PROFILE);
    const context = { profile: PROFILE, labels, budgets };
    const roleNames = new Set<string>();
    for (const change of executed) {
      if ("SetRole" in change) roleNames.add(change.SetRole.role);
      if ("RemoveRole" in change) roleNames.delete(change.RemoveRole.role);
    }
    const memberships = new Map<string, { member: string; kind: string; service?: string }[]>();
    for (const change of executed) {
      if ("GrantMembership" in change) {
        const list = (memberships.get(change.GrantMembership.role) ?? []).filter((item) => item.member !== change.GrantMembership.member);
        // The sealed-orders contract holds a role to fill orders: a service, not an AI agent.
        const service = change.GrantMembership.member === this.config.sealedOrdersId ? "sealed orders" : undefined;
        memberships.set(change.GrantMembership.role, [...list, { member: change.GrantMembership.member, kind: change.GrantMembership.kind, ...(service ? { service } : {}) }]);
      }
      if ("RevokeMembership" in change) {
        memberships.set(change.RevokeMembership.role, (memberships.get(change.RevokeMembership.role) ?? []).filter((item) => item.member !== change.RevokeMembership.member));
      }
    }
    const roles = await Promise.all([...roleNames].map(async (name) => {
      const view = await this.view<{ config: { enabled: boolean } } | null>(treasury.vaultAccountId, "get_role", { role: name });
      const setRole = [...executed].reverse().find((change) => "SetRole" in change && change.SetRole.role === name) as Extract<RuleChange, { SetRole: unknown }> | undefined;
      const base = setRole ? describeVaultCall({ method: "queue_rule_change", change: setRole }, context) : null;
      // Solana and NEAR rights live in their own changes; the latest of each applies,
      // unless the role was deleted after it (RemoveRole clears them on the vault).
      let removedAt = -1;
      executed.forEach((change, index) => { if ("RemoveRole" in change && change.RemoveRole.role === name) removedAt = index; });
      const sinceRemoval = executed.slice(removedAt + 1);
      const latest = <K extends "SetSolanaPermissions" | "SetNearPermissions" | "SetBankPermission">(kind: K) =>
        [...sinceRemoval].reverse().find((change) => kind in change && (change as Record<K, { role: string }>)[kind].role === name) as Extract<RuleChange, Record<K, unknown>> | undefined;
      const solanaChange = latest("SetSolanaPermissions");
      const nearChange = latest("SetNearPermissions");
      const bankChange = latest("SetBankPermission");
      const extra = [solanaChange, nearChange, bankChange].filter((change): change is NonNullable<typeof change> => Boolean(change));
      const description = base ? { ...base, details: [...base.details, ...extra.flatMap((change) => describeVaultCall({ method: "queue_rule_change", change }, context).details)] } : null;
      const keys = new Set<string>();
      for (const permission of setRole?.SetRole.config.permissions ?? []) {
        for (const condition of permission.conditions) {
          if (condition.operator === 28 || condition.operator === 30) keys.add(condition.compValue.toLowerCase());
        }
      }
      for (const permission of [...(solanaChange?.SetSolanaPermissions.permissions ?? []), ...(nearChange?.SetNearPermissions.permissions ?? [])]) {
        keys.add(hexOf(permission.allowance).toLowerCase());
      }
      if (bankChange?.SetBankPermission.permission) keys.add(hexOf(bankChange.SetBankPermission.permission.allowance).toLowerCase());
      const budgetsView = await Promise.all([...keys].map(async (key) => {
        const allowance = await this.view<{ balance: string; reserved: string; max_refill: string; period_ns: number } | null>(
          treasury.vaultAccountId,
          "get_allowance",
          { key: Array.from(Buffer.from(key.slice(2), "hex")) },
        );
        const info = budgets[key];
        const decimals = info?.token?.decimals ?? 0;
        return {
          key,
          label: info?.label ?? key.slice(0, 10),
          token: info?.token?.symbol ?? null,
          available: allowance ? formatUnits(BigInt(allowance.balance) - BigInt(allowance.reserved), decimals) : null,
          max: allowance ? formatUnits(BigInt(allowance.max_refill), decimals) : null,
          periodDays: allowance ? allowance.period_ns / 86_400_000_000_000 : null,
        };
      }));
      return {
        name,
        enabled: view?.config.enabled ?? false,
        description,
        budgets: budgetsView,
        members: memberships.get(name) ?? [],
      };
    }));
    return { roles };
  }

  /**
   * Dry run for an agent: the vault's verdict (on chain), then, when the role
   * allows it, the API's checks (suppliers, reused references). Nothing is reserved.
   */
  async checkOperation(
    organizationId: string,
    agent: { agentId: string; nearAccountId: string; vaultAccountId: string; role: string },
    request: Record<string, unknown>,
    checks?: () => Promise<{ code: string; reasons: string[] } | null>,
    named?: string,
  ) {
    type Verdict = { allowed: boolean; reason: string | null; requires_delay: boolean; requires_cosign: boolean; wallet_busy?: boolean };
    // The agent's own vault: an organization may hold several accounts.
    const ask = (role: string) => this.near.viewFunction<Verdict>(agent.vaultAccountId, "check_operation", { role, member: agent.nearAccountId, request });
    // Never cached: an agent must see the vault's current budgets and rules. A role the agent names
    // is the only one asked; otherwise its first role, then each other role it holds (as Zodiac's
    // execTransactionWithRole, the role is the agent's to choose; the vault checks it holds it).
    let role = named ?? agent.role;
    let vault = await ask(role);
    if (!named && !vault.allowed) {
      const view: VaultView = (account, method, args) => this.near.viewFunction(account, method, args);
      // When none allows it, the refusal shown is the first from a role the call matched (its budget
      // or a limit refused it), else the first role's: "over budget" says more than "not this role".
      let matched = MISMATCH.test(vault.reason ?? "") ? null : { role, vault };
      for (const other of (await heldRoles(view, agent.vaultAccountId, agent.nearAccountId)).filter((held) => held !== agent.role)) {
        const verdict = await ask(other);
        if (verdict.allowed) {
          matched = { role: other, vault: verdict };
          break;
        }
        if (!matched && !MISMATCH.test(verdict.reason ?? "")) matched = { role: other, vault: verdict };
      }
      if (matched) ({ role, vault } = matched);
    }
    const refusedByChecks = vault.allowed && checks ? await checks() : null;
    const result = {
      ...vault,
      allowed: vault.allowed && !refusedByChecks,
      reason: refusedByChecks ? `CHECK:${refusedByChecks.code}:${refusedByChecks.reasons.join("; ")}` : vault.reason,
      refusedBy: refusedByChecks ? "api" as const : vault.allowed ? null : "vault" as const,
    };
    {
      // Both outcomes are logged: the activity page shows what agents asked for, allowed or not.
      await this.prisma.auditLog.create({
        data: {
          organizationId,
          actorType: "agent",
          actorId: agent.agentId,
          action: result.allowed ? "operation.allowed" : "operation.refused",
          targetType: "operation",
          targetId: typeof request.reference === "string" ? request.reference : null,
          metadata: {
            reason: result.reason,
            role,
            target: Array.isArray(request.target) ? getAddress(hexOf(request.target as number[])) : null,
            value: String(request.value ?? "0"),
            calldata: Array.isArray(request.calldata) ? hexOf((request.calldata as number[]).slice(0, 2048)) : null,
          } as Prisma.InputJsonValue,
        },
      });
    }
    return { ...result, role, explanation: result.allowed ? null : explainRefusal(result.reason ?? "") };
  }

  /** What an agent may do: its role, what is left of its budgets, and the company wallet. */
  async agentMandate(organizationId: string, agent: { nearAccountId: string; role: string }) {
    const treasury = await this.requireTreasury(organizationId);
    const { roles } = await this.roles(organizationId);
    const role = roles.find((item) => item.name === agent.role) ?? null;
    const wallet = await this.view<{ address: number[] | null } | null>(treasury.vaultAccountId, "get_wallet", { chain_id: PROFILE.chainId }).catch(() => null);
    const membership = await this.near.viewFunction<{ active: boolean; max_uses: number | null; used_uses: number; ends_at_ns: string | null } | null>(
      treasury.vaultAccountId,
      "get_membership",
      { role: agent.role, member: agent.nearAccountId },
    ).catch(() => null);
    return {
      role: agent.role,
      enabled: role?.enabled ?? false,
      member: membership ? { active: membership.active, usesLeft: membership.max_uses === null ? null : membership.max_uses - membership.used_uses } : null,
      allows: role?.description?.details ?? [],
      budgets: role?.budgets ?? [],
      chainId: PROFILE.chainId,
      companyWallet: wallet?.address ? getAddress(hexOf(wallet.address)) : null,
    };
  }

  /**
   * The call an agent sends to share revenue with the company's shareholders:
   * ETH from the company wallet to the shares contract, through the Omni
   * Bridge. Built here for convenience; the vault only signs it if the agent's
   * role allows exactly this recipient and budget.
   */
  async shareRevenueOperation(organizationId: string, amountWei: string) {
    const treasury = await this.requireTreasury(organizationId);
    const sharesAccountId = this.sharesAccountOf(treasury);
    if (!(await this.accountExists(sharesAccountId))) throw new OmniRolesError(409, "shares_missing", "this company has no shares yet");
    const bridge = PROFILE.omniBridge;
    if (!bridge) throw new OmniRolesError(409, "bridge_missing", `no Omni Bridge known on ${PROFILE.name}`);
    const wallet = await this.view<{ address: number[] | null } | null>(treasury.vaultAccountId, "get_wallet", { chain_id: PROFILE.chainId }).catch(() => null);
    if (!wallet?.address) throw new OmniRolesError(409, "wallet_missing", `the company wallet is not created on ${PROFILE.name} yet`);
    const from = getAddress(hexOf(wallet.address));
    const amount = BigInt(amountWei);
    if (amount <= 0n) throw new OmniRolesError(400, "invalid_amount", "the amount must be above zero");
    const recipient = nearRecipient(sharesAccountId);
    const feeUrl = new URL("/api/v3/transfer-fee", this.config.omniBridgeApi ?? "https://testnet.api.bridge.nearone.org");
    feeUrl.search = new URLSearchParams({ sender: `base:${from}`, recipient, token: "base:0x0000000000000000000000000000000000000000", amount: amount.toString() }).toString();
    let bridgeFee: bigint;
    try {
      const response = await fetch(feeUrl, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      bridgeFee = BigInt(((await response.json()) as { native_token_fee?: string | null }).native_token_fee ?? "0");
    } catch (error) {
      throw new OmniRolesError(503, "bridge_fee_unavailable", `the Omni Bridge fee API did not answer: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (bridgeFee > MAX_BRIDGE_FEE_WEI) {
      throw new OmniRolesError(422, "bridge_fee_too_high", `the bridge asks ${formatUnits(bridgeFee, 18)} ETH, above the ${formatUnits(MAX_BRIDGE_FEE_WEI, 18)} ETH the role accepts`);
    }
    const call = shareRevenueCall(bridge, sharesAccountId, amount, bridgeFee);
    let fees;
    try {
      fees = await this.chain.fees({ chainId: PROFILE.chainId, from, calls: [{ to: call.to, value: BigInt(call.value), data: call.data }] });
    } catch (error) {
      if (!(error instanceof GasEstimateError)) throw error;
      if (error.code === "would_revert") throw new OmniRolesError(422, "would_revert", `the bridge call would fail: ${error.message}`);
      throw new OmniRolesError(503, "gas_estimate_unavailable", `no ${PROFILE.name} RPC could estimate the bridge call: ${error.message}`);
    }
    return {
      chainId: PROFILE.chainId,
      ...call,
      gasLimit: fees.gasLimits[0]!.toString(),
      maxFeePerGas: fees.maxFeePerGas.toString(),
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas.toString(),
      recipient,
      bridgeFee: bridgeFee.toString(),
      sharesAccountId,
    };
  }


  // -------------------------------------------------------------------------

  // NEAR RPC reads are paced (rate limits): cache them briefly and share
  // in-flight requests so a console page does not queue dozens of calls.
  // Past the TTL, a settled value is still served for up to STALE_MS while one
  // refresh runs in the background; writes call forget() to drop it at once.
  private readonly cache = new Map<string, { at: number; value: Promise<unknown>; settled: boolean; refreshing?: boolean; awaited?: boolean }>();
  private static readonly STALE_MS = 90_000;

  private memo<T>(key: string, ttlMs: number, load: () => Promise<T>, awaited?: (value: T) => boolean): Promise<T> {
    const hit = this.cache.get(key);
    const age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < (hit.awaited ? Math.min(ttlMs, AWAITED_VIEW_TTL_MS) : ttlMs)) return hit.value as Promise<T>;
    if (hit && hit.settled && age < OmniRolesService.STALE_MS) {
      if (!hit.refreshing) {
        hit.refreshing = true;
        load().then(
          (fresh) => { if (this.cache.get(key) === hit) this.cache.set(key, { at: Date.now(), value: Promise.resolve(fresh), settled: true, awaited: awaited?.(fresh) ?? false }); },
          () => { hit.refreshing = false; },
        );
      }
      return hit.value as Promise<T>;
    }
    const value = load();
    const entry: { at: number; value: Promise<unknown>; settled: boolean; awaited?: boolean } = { at: Date.now(), value: value as Promise<unknown>, settled: false };
    this.cache.set(key, entry);
    value.then((result) => { entry.settled = true; entry.awaited = awaited?.(result) ?? false; }, () => { if (this.cache.get(key) === entry) this.cache.delete(key); });
    return value;
  }

  private view<T>(accountId: string, method: string, args: Record<string, unknown> = {}): Promise<T> {
    const vault = this.followed(accountId);
    const awaited = vault ? AWAITED[method] : undefined;
    return this.memo(
      `view:${accountId}:${method}:${JSON.stringify(args)}`,
      this.viewTtl(accountId, method),
      () => this.near.viewFunction<T>(accountId, method, args),
      // An answer is awaited only for a while after the transaction that asked for it.
      awaited && vault ? (value) => awaited(value) && Date.now() - (this.noticedAt.get(vault) ?? this.firstSeenAt.get(vault) ?? 0) < AWAITED_AFTER_NOTICE_MS : undefined,
    );
  }

  /** The vault of this account when notices tell us what happens on it (a company's vault or DAO), else null. */
  private followed(accountId: string): string | null {
    return this.noticesOn() ? this.watched.get(accountId) ?? null : null;
  }

  /** See `MAX_VIEW_AGE_MS`. An account without notices (another contract) is read as before. */
  private viewTtl(accountId: string, method: string): number {
    if (!this.followed(accountId)) return UNNOTICED_VIEW_TTL_MS;
    return classOfView(method) === "static" ? STATIC_VIEW_AGE_MS : MAX_VIEW_AGE_MS;
  }

  /**
   * A console page says which page load it is (a random id made when the page loads). The first
   * request of a page the server has not seen drops what is kept for that company: a new tab or a
   * reload (F5) reads the chain as it is, whatever happened outside this server. True when the
   * kept reads were dropped.
   */
  pageOpened(organizationId: string, pageId: string): boolean {
    const id = pageId.slice(0, 64);
    const seen = this.pagesSeen.get(organizationId) ?? [];
    if (seen.includes(id)) return false;
    this.pagesSeen.set(organizationId, [...seen, id].slice(-50));
    // A reload reads the company again: about 25 reads, paced one after the other. Reloading again
    // within a few seconds (or two tabs opened together) is served what the first one just read,
    // or the reads would queue behind each other and every page would wait.
    const now = Date.now();
    if (now - (this.pageOpenedAt.get(organizationId) ?? 0) < RELOAD_READS_ONCE_MS) return false;
    this.pageOpenedAt.set(organizationId, now);
    const vault = this.vaultOfOrganization.get(organizationId);
    // Not what only a vault upgrade changes: a rule's notice drops that.
    if (vault) this.forgetClasses(vault, ["governance", "operations"]);
    return true;
  }

  /** Drops what is kept of these classes for a company's vault and DAO. */
  private forgetClasses(vaultAccountId: string, classes: ViewClass[]): void {
    if (!classes.length) return;
    const accounts = [...this.watched].filter(([, vault]) => vault === vaultAccountId).map(([account]) => account);
    if (!accounts.includes(vaultAccountId)) accounts.push(vaultAccountId);
    for (const key of this.cache.keys()) {
      if (!accounts.some((account) => key.includes(account))) continue;
      const [kind, , method] = key.split(":");
      const name = kind === "view" ? method ?? "" : kind === "keys" || kind === "account" ? `#${kind}` : "";
      if (classes.includes(classOfView(name))) this.cache.delete(key);
    }
  }

  /**
   * Drop cached reads of this organization's DAO and vault (after a member's transaction). Reads
   * use "final" blocks, a few seconds behind the transaction: forget again once they caught up, or
   * the console keeps the pre-vote state cached for another round.
   */
  async refresh(organizationId: string): Promise<void> {
    const treasury = await this.treasury(organizationId);
    if (!treasury) return;
    if (!this.noticesOn()) {
      const forget = () => {
        this.forget(treasury.vaultAccountId);
        this.forget(treasury.daoAccountId);
      };
      forget();
      for (const delay of [3_000, 7_000]) setTimeout(forget, delay).unref?.();
    }
    // With notices, the notice published below drops what a member's transaction can change, now
    // and once the blocks are final.
    // The vote may have queued a rule: read the vault on the next pass, once the blocks are final.
    this.nextActivationCheck.set(treasury.vaultAccountId, Date.now() + 8_000);
    this.wakeRequestedAt.set(treasury.vaultAccountId, Date.now());
    this.noticedAt.set(treasury.vaultAccountId, Date.now());
    this.ruleFacts.delete(treasury.vaultAccountId);
    this.publishNotice(treasury.vaultAccountId, "vote");
  }

  /**
   * Someone who is not a member of the company asked for one of its seats (the recovery page):
   * its founders' screens read again. False when no company has this DAO.
   */
  async recoveryRequested(daoAccountId: string): Promise<boolean> {
    const treasury = await this.prisma.treasury.findFirst({ where: { daoAccountId, status: "active" }, select: { vaultAccountId: true } });
    if (!treasury) return false;
    this.publishNotice(treasury.vaultAccountId, "recovery");
    return true;
  }

  /** An agent acted on its vault (a payment, a call, a payout): the jobs of both processes read it now. */
  agentActed(vaultAccountId: string): void {
    this.publishNotice(vaultAccountId, "agent");
  }

  /**
   * Vault notices (vault-notices.ts): while `on()`, `notice` reports each vault something happened
   * on, and the timed read of every vault is only a net. `publish` tells the other process.
   */
  withNotices(on: () => boolean, publish: (vaultAccountId: string, reason: NoticeReason) => void): void {
    this.noticesOn = on;
    this.publishNotice = publish;
  }

  /** Something happened on this vault: read it on the next pass, then every few seconds for a while. */
  notice(vaultAccountId: string, reason: NoticeReason): void {
    // Reads use "final" blocks, a few seconds behind the transaction, and a vote reaches the vault
    // a block or two after the DAO: forget now, and again once all of that is final.
    // Twice: each drop makes every open page read again, and one read after finality is enough.
    const forget = () => this.forgetClasses(vaultAccountId, CLASSES_OF_REASON[reason] ?? ALL_CLASSES);
    forget();
    setTimeout(forget, FINAL_AFTER_MS).unref?.();
    this.ruleFacts.delete(vaultAccountId);
    const now = Date.now();
    // A payment of the vault ended: the role and the budget it held are free. A rule the vault
    // refused for that (ERR_ROLE_IN_USE) is tried now, not at the end of its wait.
    if (reason === "settled") {
      for (const [key, refused] of this.refusedRules) if (key.startsWith(`${vaultAccountId}:`)) this.refusedRules.set(key, { ...refused, retryAt: now });
    }
    this.noticedAt.set(vaultAccountId, now);
    this.nextActivationCheck.set(vaultAccountId, Math.min(this.nextActivationCheck.get(vaultAccountId) ?? now, now + 1_000));
    this.wakeRequestedAt.set(vaultAccountId, now);
  }

  private forget(accountId: string): void {
    for (const key of this.cache.keys()) if (key.includes(accountId)) this.cache.delete(key);
  }

  private async labels(organizationId: string): Promise<Record<string, string>> {
    const wallets = await this.prisma.supplierWallet.findMany({ where: { organizationId, active: true }, include: { supplier: true } }).catch(() => []);
    const labels: Record<string, string> = Object.fromEntries(wallets.map((wallet) => [wallet.address, wallet.supplier.name]));
    const treasury = await this.treasury(organizationId);
    if (treasury) {
      const wallet = await this.view<{ address: number[] | null } | null>(treasury.vaultAccountId, "get_wallet", { chain_id: treasury.baseChainId }).catch(() => null);
      if (wallet?.address) labels[getAddress(hexOf(wallet.address))] = "company wallet";
      // Bridge recipients are compared by hash: name the company's shares contract.
      const shares = this.sharesAccountOf(treasury);
      labels[stringHash(nearRecipient(shares))] = `${nearRecipient(shares)} (company shares)`;
      // A bank payout's EURC goes to the partner's single-use deposit address: name it, so the
      // transfer reads as the payout it is, not as an unknown recipient.
      const count = await this.view<number>(treasury.vaultAccountId, "count_bank_payouts").catch(() => 0);
      if (count) {
        const payouts = await this.view<BankPayout[]>(treasury.vaultAccountId, "list_bank_payouts", { from_index: Math.max(0, count - 50), limit: 50 }).catch(() => []);
        for (const payout of payouts) {
          if (!payout.deposit_address) continue;
          const address = getAddress(hexOf(payout.deposit_address));
          labels[address] ??= `the bank partner (payout to ${payout.beneficiary_label})`;
        }
      }
    }
    return labels;
  }

  private async treasury(organizationId: string) {
    return this.prisma.treasury.findUnique({ where: { organizationId_environment: { organizationId, environment: "uat" } } });
  }

  private async requireTreasury(organizationId: string) {
    const treasury = await this.treasury(organizationId);
    if (!treasury) throw new OmniRolesError(404, "treasury_missing", "create the treasury first");
    return treasury;
  }

  private async accountExists(accountId: string): Promise<boolean> {
    try {
      await this.near.getAccount(accountId);
      return true;
    } catch {
      return false;
    }
  }

  /** Versions published on Nomos, oldest first; code hashes are base58 sha256. */
  private async vaultVersions(nomosId = this.config.nomosId): Promise<Array<{ codeHash: string; sha256: string }>> {
    const versions = await this.memo<Array<{ code_hash: string }>>(`nomos-versions:${nomosId}`, 60_000, () =>
      this.near.viewFunction<Array<{ code_hash: string }>>(nomosId, "versions"));
    return versions.map((version) => ({ codeHash: version.code_hash, sha256: Buffer.from(bs58.decode(version.code_hash)).toString("hex") }));
  }

  private async latestVaultVersion(): Promise<{ codeHash: string; sha256: string }> {
    const latest = (await this.vaultVersions()).at(-1);
    if (!latest) throw new OmniRolesError(503, "no_vault_version", `no vault version is published on ${this.config.nomosId}`);
    return latest;
  }
}

/** Vault refusals meaning the role does not cover the call at all (as opposed to a budget or a limit). */
const MISMATCH = /TargetNotAllowed|FunctionNotAllowed|SendNotAllowed|"parameterNotAllowed"|"parameterNotOneOfAllowed"|"noArrayElementPasses"|"notEveryArrayElementPasses"|ERR_MEMBERSHIP_NOT_FOUND|ERR_ROLE_NOT_FOUND/;

/** Plain-English reason for a vault refusal code. */
export function explainRefusal(reason: string): string {
  // The API's refusals carry their own sentence: CHECK:<code>:<reasons>;
  // GUARD:<code>:<reasons> is the same, as recorded before #241.
  const checked = reason.match(/^(?:CHECK|GUARD):[a-z_]+:(.*)$/s);
  if (checked) return `Check: ${checked[1]}`;
  const status = reason.match(/"status":"([a-zA-Z]+)"/)?.[1];
  const byStatus: Record<string, string> = {
    parameterNotAllowed: "a parameter is not allowed by the role (recipient, token or address)",
    parameterNotOneOfAllowed: "a parameter is not in the allowed list",
    parameterLessThanAllowed: "an amount is below the allowed minimum",
    parameterGreaterThanAllowed: "an amount is above the allowed maximum",
    allowanceExceeded: "the amount exceeds what is left of the budget this period",
    unknownAllowance: "the role refers to a budget that does not exist",
    notEveryArrayElementPasses: "an item of the list is not allowed",
    noArrayElementPasses: "no item of the list is allowed",
    calldataOutOfBounds: "the transaction data is malformed",
    calldataTooShort: "the transaction data is malformed",
    conditionsInvalid: "the role's conditions are invalid",
  };
  if (status && byStatus[status]) return byStatus[status];
  const byCode: Array<[string, string]> = [
    ["TargetNotAllowed", "the contract is not allowed by the role"],
    ["FunctionNotAllowed", "the function is not allowed by the role"],
    ["SendNotAllowed", "sending ETH is not allowed by the role"],
    ["ERR_ALLOWANCE_AMOUNT_MISMATCH", "the declared amount differs from the transaction"],
    ["ERR_MEMBERSHIP_NOT_FOUND", "the agent has no such role"],
    ["ERR_MEMBERSHIP_REVOKED", "the agent's role was revoked"],
    ["ERR_MEMBERSHIP_EXPIRED", "the agent's role has expired"],
    ["ERR_MEMBERSHIP_USES_EXHAUSTED", "the agent used all its allowed operations"],
    ["ERR_ROLE_NOT_FOUND", "the role does not exist"],
    ["ERR_ROLE_DISABLED", "the role is disabled"],
    ["ERR_PAUSED", "operations are paused by the council"],
    ["ERR_REFERENCE_ALREADY_USED", "this invoice reference was already paid"],
    ["ERR_WALLET_NOT_DERIVED", "the company wallet does not exist yet"],
  ];
  return byCode.find(([code]) => reason.includes(code))?.[1] ?? reason;
}

