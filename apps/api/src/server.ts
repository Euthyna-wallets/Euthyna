import { solanaEndpoints } from "./endpoints.js";
import { baseSepolia } from "./relayer.js";
import { nearCodeHashReader, PrismaAccounts } from "./public-api/accounts.js";
import { vaultVersionsView, type VaultVersion } from "./public-api/router.js";
import { ChainRoles } from "./public-api/roles.js";
import { AccountBank } from "./public-api/bank.js";
import { CHAINS } from "./public-api/networks.js";
import { OwnerActions } from "./public-api/owner-actions.js";
import { PublicAgents } from "./public-api/agents.js";
import { AccountCreation, apiAccountPromoter, vaultWalletReader } from "./public-api/account-creation.js";
import { relayAction } from "./market/cheque.js";
import { PrismaOperations } from "./public-api/operations.js";
import { WebhookKeys, WebhookService } from "./public-api/webhooks.js";
import { PrismaIdempotency } from "./public-api/idempotency.js";
import { PrismaIntegratorKeys } from "./public-api/keys.js";
import { PrismaQuota } from "./quota.js";
import { QuotaRateLimiter } from "./rate-limit.js";
import { AgentRelay } from "./agent-relay.js";
import { SolanaFuel, solanaTankSeed, solanaWalletOf } from "./solana-fuel.js";
import { createHash } from "node:crypto";
import { serve } from "@hono/node-server";
import { prisma } from "@euthyna/db";
import { People } from "./people.js";
import { AgentProvisioningService } from "./agent-provisioning.js";
import { BaseGasEstimator } from "./base-gas.js";
import { createApp } from "./app.js";
import { PrismaPairingStore } from "./pairings.js";
import { createAuth } from "./auth.js";
import { cloudflareMail, noMail } from "./email.js";
import { Invitations } from "./invitations.js";
import { hasFullAccessKey } from "./near-auth.js";
import { BetterAuthGateway } from "./auth-gateway.js";
import { loadEnv } from "./env.js";
import { NearClient } from "./near.js";
import { RegistryService } from "./registry-db.js";
import { PaymentService } from "./payments.js";
import { OmniRolesError, OmniRolesService } from "./omniroles.js";
import { ownerTransactionView, typedDataView } from "./owner-transactions.js";
import { ApiError } from "./public-api/errors.js";
import { describeDaoTransactions } from "@euthyna/sdk/roles";
import { esploraApi } from "./bitcoin.js";
import { BASE_PROFILE, ETHEREUM_CHAIN_ID } from "./evm-chains.js";
import { vaultNotices } from "./vault-notices.js";
import { TtlCache } from "./ttl-cache.js";
import { chequeChain, finalTransaction, NearChequeRelayer, storageRegistered } from "./market/near-market.js";
import { MarketService } from "./market/service.js";
import { NearRpc } from "./rob/near-tx.js";
import { RobService } from "./rob/service.js";
import { attachRugOClock, rugOClockLlm, scheduleRugOClock } from "./rob/rugoclock.js";
import { dkimKeys } from "./recovery/email.js";
import { InboundRecovery } from "./recovery/inbound.js";
import { DkimKeepers } from "./recovery/keepers.js";
import { proveEmail } from "./recovery/prover.js";
import { RecoveryService } from "./recovery/service.js";
import { NoahClient } from "./bank/noah.js";
import { AgentGasKeeper } from "./agent-gas.js";

const env = loadEnv();
const near = new NearClient(env);
const gasEstimator = BaseGasEstimator.fromRpc(baseSepolia(env), {
  gasLimit: BigInt(env.BASE_TX_GAS_LIMIT_CAP),
  maxFeePerGas: BigInt(env.BASE_TX_MAX_FEE_PER_GAS_CAP_WEI),
  maxPriorityFeePerGas: BigInt(env.BASE_TX_MAX_PRIORITY_FEE_PER_GAS_CAP_WEI),
});
// Rate limits and daily quotas, counted in PostgreSQL: shared by every API machine, kept across restarts (A-12).
const quota = new PrismaQuota(prisma);
const mail = env.CLOUDFLARE_EMAIL_TOKEN && env.CLOUDFLARE_ACCOUNT_ID
  ? cloudflareMail({ accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_EMAIL_TOKEN, from: env.EMAIL_FROM })
  : undefined;
const invitations = new Invitations(prisma, { send: mail ?? noMail, consoleUrl: env.CONSOLE_ORIGIN, quota });
const auth = new BetterAuthGateway(createAuth(env, prisma, {
  recipient: new URL(env.CONSOLE_ORIGIN).host,
  // An unknown account has no key; any other RPC failure is thrown, so sign-in says NEAR is not answering.
  isFullAccessKey: async (accountId, publicKey) => {
    try {
      return hasFullAccessKey((await near.getAccessKeys(accountId)).keys, publicKey);
    } catch (error) {
      if (/does not exist|UNKNOWN_ACCOUNT/i.test(error instanceof Error ? error.message : String(error))) return false;
      throw error;
    }
  },
  // Only a definite "unknown account" counts as missing: an RPC failure keeps the generic message.
  accountExists: async (accountId) => near.getAccount(accountId).then(
    () => true,
    (error: unknown) => !/does not exist|UNKNOWN_ACCOUNT/i.test(error instanceof Error ? error.message : String(error)),
  ),
}, mail, invitations), prisma);
const agentProvisioning = new AgentProvisioningService(
  prisma,
  near,
  env.NEAR_ACCOUNT_PARENT,
  env.NEAR_SPONSOR_DAILY_WALLET_LIMIT,
  env.NEAR_AGENT_GAS_RESERVE_YOCTO,
  undefined,
  env.SEALED_ORDERS_ACCOUNT_ID || null,
  env.NEAR_SEALED_CREDIT_YOCTO,
);
const registryService = new RegistryService(prisma);
const payments = new PaymentService(prisma, near, registryService, gasEstimator, env.SEALED_ORDERS_ACCOUNT_ID || null);
/** The bank signer enclave this server deploys (docs/bank.md); absent: no bank payouts. */
const bankSigner = env.BANK_SIGNER_URL && env.BANK_SIGNER_HASH && env.BANK_SIGNER_SECRETS_OWNER && env.BANK_SIGNER_BOX_KEY
  ? { outlayerId: env.BANK_SIGNER_OUTLAYER_ID, signerUrl: env.BANK_SIGNER_URL, signerHash: env.BANK_SIGNER_HASH, secretsOwner: env.BANK_SIGNER_SECRETS_OWNER, secretsProfile: env.BANK_SIGNER_SECRETS_PROFILE, boxKey: env.BANK_SIGNER_BOX_KEY, project: env.BANK_SIGNER_PROJECT }
  : undefined;
const omniroles = new OmniRolesService(prisma, near, {
  nearNetwork: env.NEAR_NETWORK_ID,
  daoFactoryId: env.DAO_FACTORY_ID,
  nomosId: env.NOMOS_ID,
  solanaRpcUrl: solanaEndpoints(env).join(","),
  bitcoinApiUrl: env.BITCOIN_API_URL,
  txIndexerUrl: env.NEAR_TX_INDEXER_URL ?? (env.NEAR_NETWORK_ID === "mainnet" ? "https://tx.main.fastnear.com" : "https://tx.test.fastnear.com"),
  mpcContractId: env.MPC_CONTRACT_ID,
  artifactsDir: env.CONTRACT_ARTIFACTS_DIR,
  accountParent: env.NEAR_ACCOUNT_PARENT,
  daoCreateDepositYocto: env.DAO_CREATE_DEPOSIT_YOCTO,
  sharesDepositYocto: env.OMNIROLES_SHARES_DEPOSIT_YOCTO,
  sharesEpochSeconds: env.OMNIROLES_SHARES_EPOCH_SECONDS ?? (env.NEAR_NETWORK_ID === "testnet" ? 3600 : 7 * 24 * 3600),
  sharesRevenueToken: env.OMNIROLES_SHARES_REVENUE_TOKEN || null,
  omniBridgeApi: env.OMNI_BRIDGE_API_URL,
  registryId: env.OMNIROLES_REGISTRY_ID ?? (env.NEAR_NETWORK_ID === "testnet" ? "euthyna-directory.testnet" : undefined),
  bankSigner,
  previousRegistryIds: (env.OMNIROLES_PREVIOUS_REGISTRY_IDS ?? (env.NEAR_NETWORK_ID === "testnet" ? "atlantis-registry.testnet" : "")).split(",").map((id) => id.trim()).filter(Boolean),
  sealedOrdersId: env.SEALED_ORDERS_ACCOUNT_ID,
  baseRpcUrl: env.BASE_SEPOLIA_RPC_URL,
  extraRpcUrls: {
    [ETHEREUM_CHAIN_ID]: env.ETHEREUM_SEPOLIA_RPC_URL,
    // Every `EVM_RPC_URLS_<chain id>` of the environment, by chain id.
    ...Object.fromEntries(Object.entries(env).flatMap(([name, value]) => {
      const chainId = /^EVM_RPC_URLS_(\d+)$/.exec(name)?.[1];
      return chainId && typeof value === "string" && value ? [[Number(chainId), value]] : [];
    })),
  },
  ruleDelayNs: env.OMNIROLES_RULE_DELAY_SECONDS * 1_000_000_000,
  ruleExpirationNs: (env.OMNIROLES_RULE_DELAY_SECONDS + 7 * 86_400) * 1_000_000_000,
  operationTtlNs: 600_000_000_000,
  proposalPeriodNs: "604800000000000",
  proposalBondYocto: env.OMNIROLES_PROPOSAL_BOND_YOCTO,
});
// Rule changes activate by themselves once their veto window has passed.
// The job reads each vault only when it is due (see activateAllReadyRules); a pass never overlaps the last one.
setInterval(() => void omniroles.activateAllReadyRules().catch((error: unknown) => console.error("rule activation pass failed:", error)), 5_000).unref();
// Vault notices: a vote, an agent's call, a rule run here or a payment the worker settled wakes the
// vault concerned at once, in this process and in the worker; the timed read of every vault is an
// hourly net (vault-notices.ts).
const recoveryReads = new TtlCache();
const notices = vaultNotices(env, prisma);
if (notices) {
  // Now, and again once the transaction behind the notice is final.
  notices.subscribe(() => {
    recoveryReads.clear("list:");
    for (const delay of [3_000, 7_000, 15_000]) setTimeout(() => recoveryReads.clear("list:"), delay).unref();
  });
  notices.subscribe((vault, reason) => omniroles.notice(vault, reason));
  omniroles.withNotices(() => true, (vault, reason) => notices.publish(vault, reason));
}

// Euthyna Market: only with its own relayer account.
const market = env.MARKET_RELAYER_ACCOUNT_ID && env.MARKET_RELAYER_PRIVATE_KEY && env.MARKET_WEBHOOK_SECRET
  ? new MarketService(
    prisma,
    chequeChain((method, params) => near.proxyRpc(method, params)),
    new NearChequeRelayer(env.MARKET_RELAYER_ACCOUNT_ID, env.MARKET_RELAYER_PRIVATE_KEY, env.NEAR_NETWORK_ID, near.pool),
    {
      network: `near:${env.NEAR_NETWORK_ID}`,
      webhookSecret: env.MARKET_WEBHOOK_SECRET,
      dailySettlements: env.MARKET_DAILY_SETTLEMENTS,
      dailyPerBuyer: env.MARKET_DAILY_PER_BUYER,
      relayerLowYocto: BigInt(env.MARKET_RELAYER_LOW_YOCTO),
      settlementMarginSeconds: env.MARKET_SETTLEMENT_MARGIN_SECONDS,
    },
    undefined,
    undefined,
    (token, accountId) => storageRegistered((method, params) => near.proxyRpc(method, params), token, accountId),
    finalTransaction((method, params) => near.proxyRpc(method, params)),
  )
  : undefined;
if (market) setInterval(() => void market.expire().catch((error: unknown) => console.warn(`market expiry: ${String(error)}`)), 60_000).unref();

// Rob the Agent: a public game against a demo company on testnet (only when configured).
const rob = env.ROB_RUGGY_ACCOUNT_ID && env.ROB_RUGGY_PRIVATE_KEY && env.ROB_VAULT_ACCOUNT_ID && env.ROB_DAO_ACCOUNT_ID && env.ROB_SUPPLIERS
  ? new RobService({
    config: {
      ruggyAccountId: env.ROB_RUGGY_ACCOUNT_ID,
      vaultAccountId: env.ROB_VAULT_ACCOUNT_ID,
      daoAccountId: env.ROB_DAO_ACCOUNT_ID,
      token: env.ROB_TOKEN_ACCOUNT_ID,
      suppliers: env.ROB_SUPPLIERS.split(",").map((item) => item.trim()) as [string, string],
      role: "payments",
      seedReference: "rob-seed-1",
      base: {
        role: "base-payments",
        chainId: 84532,
        token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        suppliers: env.ROB_BASE_SUPPLIERS.split(",").map((item) => item.trim()) as [string, string],
      },
    },
    owners: env.ROB_OWNER_KEYS?.split(",").map((item) => {
      const [accountId, ...key] = item.trim().split(":");
      return { accountId: accountId!, secretKey: key.join(":") };
    }),
    rpc: new NearRpc(env.ROB_RPC_URL, fetch, near.pool.urls),
    store: prisma,
    ruggySecretKey: env.ROB_RUGGY_PRIVATE_KEY,
    clientSalt: createHash("sha256").update(`rob:${env.ROB_RUGGY_PRIVATE_KEY}`).digest("hex"),
    maxActiveKeys: env.ROB_MAX_ACTIVE_KEYS,
  })
  : undefined;
if (rob) {
  void rob.start().then(() => console.log("Rob the Agent: shared keys on Ruggy's account")).catch((error: unknown) => console.error("Rob the Agent could not start:", error));
  setInterval(() => void rob.maintain().catch((error: unknown) => console.warn(`rob maintenance: ${String(error)}`)), 10 * 60_000).unref();
  // The council bot: nothing the game queues may outlive its veto window.
  // Rob's vault vetoes within 60 s: a sweep every 30 s gives every rule two chances.
  setInterval(() => void rob.sweep().catch((error: unknown) => console.warn(`rob council sweep: ${String(error)}`)), 30_000).unref();
  // Rug O'Clock: on the hour, Ruggy (a real LLM) reads the most voted invoice; off without an LLM.
  scheduleRugOClock(attachRugOClock(rob, { store: prisma, llm: rugOClockLlm(env) }));
}

// Founder seat recovery: ZK Email proofs, verified by the recovery contract on NEAR; the
// members' vote changes the seat. Here only the reads, the DKIM records and the vote drafts.
const testDkimKeys = env.NEAR_NETWORK_ID === "testnet" && env.RECOVERY_TEST_DKIM_KEYS
  ? JSON.parse(env.RECOVERY_TEST_DKIM_KEYS) as Record<string, string>
  : undefined;
const recoveryContractId = env.RECOVERY_CONTRACT_ID ?? (env.NEAR_NETWORK_ID === "testnet" ? "euthyna-recovery-v6.testnet" : undefined);
const recovery = recoveryContractId
  ? new RecoveryService({
    contractId: recoveryContractId,
    // The recovery card is on pages that poll every 20 s. The contract's delay is a constant; the
    // lists are kept a minute and dropped when something happens on a company: a member's transaction,
    // or a seat asked for from the recovery page, which says so (POST /v1/recovery/requested).
    view: (method, args) => recoveryReads.get(`${method === "delay_seconds" ? "constant" : "list"}:${method}:${JSON.stringify(args)}`, method === "delay_seconds" ? 3_600_000 : 60_000, () => near.viewFunction(recoveryContractId, method, args)),
    daoOf: async (organizationId) => (await omniroles.activeTreasury(organizationId))?.daoAccountId ?? null,
    councilOf: (organizationId) => omniroles.councilOf(organizationId),
    councilShown: (organizationId) => omniroles.councilShown(organizationId),
    forgetLists: () => recoveryReads.clear("list:"),
    membersProposals: (organizationId, members) => omniroles.membersProposals(organizationId, members),
  }, dkimKeys({ testKeys: testDkimKeys }))
  : undefined;

// The company's euro account (Noah): deposits on its IBAN settle into the company wallet only.
const noah = env.NOAH_API_KEY ? new NoahClient({ apiUrl: env.NOAH_API_URL, apiKey: env.NOAH_API_KEY }) : undefined;
if (env.NOAH_VERIFICATION === "reliance" && noah && !noah.sandbox) throw new Error("NOAH_VERIFICATION=reliance is for Noah's sandbox only");

/** A relayed transaction's hash, and its first failure (a vault or DAO error code) or null. */
function relayOutcome(outcome: { transaction_outcome: { id: string }; receipts_outcome: Array<{ outcome: { status: unknown } }>; status: unknown }) {
  const failed = [outcome.status, ...outcome.receipts_outcome.map((receipt) => receipt.outcome.status)]
    .find((status) => status && typeof status === "object" && "Failure" in (status as object));
  const failure = failed ? JSON.stringify((failed as { Failure: unknown }).Failure).match(/ERR_[A-Z_]+|"[A-Za-z]+Error"|[A-Za-z]+Error/)?.[0] ?? "failed" : null;
  return { hash: outcome.transaction_outcome.id, failure };
}

// Owner actions: the owners' signed delegates, relayed by Euthyna's relayer, which pays the gas.
const ownerReads = chequeChain((method, params) => near.proxyRpc(method, params));
const ownerActions = new OwnerActions(prisma, {
  async view<T>(account: string, method: string, args: Record<string, unknown>, finality: "final" | "optimistic" = "final") {
    const result = await near.proxyRpc<{ result?: number[]; error?: string }>("query", {
      request_type: "call_function", finality, account_id: account, method_name: method,
      args_base64: Buffer.from(JSON.stringify(args)).toString("base64"),
    });
    if (result.error || !result.result) throw new Error(`${account}.${method}: ${result.error ?? "no result"}`);
    return JSON.parse(Buffer.from(result.result).toString("utf8")) as T;
  },
  accessKey: (account, publicKey) => ownerReads.accessKey(account, publicKey),
  blockHeight: () => ownerReads.blockHeight(),
  async relay(senderId, signedDelegate) {
    return relayOutcome(await near.relayDelegate(senderId, relayAction(signedDelegate)));
  },
  async act(vault, args) {
    return relayOutcome(await near.relayCall(vault, "owner_act", args, 300_000_000_000_000n));
  },
  async call(receiver, method, args) {
    return relayOutcome(await near.relayCall(receiver, method, args, 300_000_000_000_000n));
  },
  emailRecovery: env.VAULT_RECOVERY_CONTRACT_ID ?? (env.NEAR_NETWORK_ID === "testnet" ? "email-recovery-2.mandateos.testnet" : null),
}, () => new Date(), (vault) => omniroles.notice(vault, "vote"), quota);

// Mailbox guardians of vaults: emails received at the recovery address, proved here, approved by
// the email-recovery contract; and the keepers of its DKIM keys (contracts/email-recovery).
const mailboxContract = env.VAULT_RECOVERY_CONTRACT_ID ?? (env.NEAR_NETWORK_ID === "testnet" ? "email-recovery-2.mandateos.testnet" : null);
const relayToContract = async (account: string, method: string, args: Record<string, unknown>) => relayOutcome(await near.relayCall(account, method, args, 300_000_000_000_000n));
const mailboxRecovery = mailboxContract
  ? {
    inbound: new InboundRecovery({
      contract: mailboxContract,
      address: env.RECOVERY_ADDRESS,
      view: (account, method, args) => near.viewFunction(account, method, args),
      call: relayToContract,
      knownVault: async (vault) => (await prisma.treasury.count({ where: { vaultAccountId: vault } })) > 0,
      prove: proveEmail,
      keys: dkimKeys({ testKeys: testDkimKeys }),
      now: () => new Date(),
    }),
    keepers: new DkimKeepers({
      contract: mailboxContract,
      view: (account, method, args) => near.viewFunction(account, method, args),
      call: relayToContract,
      keys: dkimKeys({ testKeys: testDkimKeys }),
      now: () => new Date(),
    }),
    inboundSecret: env.RECOVERY_INBOUND_SECRET ?? null,
  }
  : undefined;
if (mailboxRecovery) ownerActions.mailboxes = mailboxRecovery.inbound;
ownerActions.evmFees = (chainId) => omniroles.evmFees(chainId);

const publicApiNetwork = env.NEAR_ACCOUNT_PARENT.endsWith(".testnet") ? "testnet" : "mainnet";
const publicView = <T,>(account: string, method: string, args: Record<string, unknown>) => near.viewFunction<T>(account, method, args);
const publicAccounts = new PrismaAccounts(
  prisma,
  publicApiNetwork,
  nearCodeHashReader((account) => near.getAccount(account)),
  vaultWalletReader(publicView, omniroles.walletChains(), publicApiNetwork),
  apiAccountPromoter(prisma, {
    view: publicView,
    accessKeys: async (account) => (await near.getAccessKeys(account)).keys,
    publishedVault: (vault) => omniroles.runsPublishedVault(vault),
  }),
);
const app = createApp({
  quota,
  people: new People(prisma),
  invitations,
  onlyViaCloudflare: env.ONLY_VIA_CLOUDFLARE === "true",
  publicApi: {
    keys: new PrismaIntegratorKeys(prisma),
    idempotency: new PrismaIdempotency(prisma),
    accounts: publicAccounts,
    creation: Object.assign(
      new AccountCreation(prisma, omniroles, ownerReads, publicAccounts, ownerActions, publicApiNetwork, undefined, { perOrganizationPerDay: env.ACCOUNTS_PER_ORGANIZATION_PER_DAY, perDay: env.ACCOUNTS_PER_DAY, organizations: env.ACCOUNT_QUOTAS }),
      { network: publicApiNetwork, evmChains: omniroles.walletChains() },
    ),
    operations: new PrismaOperations(prisma, publicApiNetwork),
    actions: ownerActions,
    agents: new PublicAgents(prisma, <T,>(account: string, method: string, args: Record<string, unknown>) => near.viewFunction<T>(account, method, args), {
      async create(input) {
        const created = await auth.createAgent({ ...input, nearSealedPublicKey: null, createdByUserId: null });
        return { agentId: created.agent.id, apiKey: created.apiKey };
      },
      async provision(organizationId, agentId) {
        await agentProvisioning.provision(organizationId, agentId);
      },
      async revoke(organizationId, agentId) {
        await auth.revokeAgent(organizationId, agentId);
      },
    }, env.NEAR_ACCOUNT_PARENT),
    roles: new ChainRoles(prisma, <T,>(account: string, method: string, args: Record<string, unknown>) => near.viewFunction<T>(account, method, args)),
    webhooks: new WebhookService(prisma, env.WEBHOOK_SIGNING_SEED ? new WebhookKeys(env.WEBHOOK_SIGNING_SEED) : null, publicApiNetwork),
    ...(noah ? { bank: new AccountBank({
        db: prisma,
        noah,
        signer: bankSigner ?? null,
        consoleOrigin: env.CONSOLE_ORIGIN,
        verification: env.NOAH_VERIFICATION,
        view: <T,>(account: string, method: string, args: Record<string, unknown> = {}) => near.viewFunction<T>(account, method, args),
        // The vault's own wallets: euros settle only there, never where a request says.
        async account(organizationId, accountId) {
          const account = await publicAccounts.get(organizationId, accountId);
          if (!account) return null;
          const at = (network: string) => account.wallets.find((wallet) => wallet.network === network)?.address ?? null;
          return { vault: account.vault, evm: at(CHAINS.base![publicApiNetwork]), solana: at(CHAINS.solana![publicApiNetwork]) };
        },
      }) } : {}),
    async transactionDrafts(vault, transactions) {
      try {
        const drafts = await omniroles.draftTransactions(vault, transactions);
        return { drafts, ...describeDaoTransactions(drafts, { profile: BASE_PROFILE }) };
      } catch (error) {
        if (error instanceof OmniRolesError) throw new ApiError(error.status, error.code, error.message);
        throw error;
      }
    },
    async ownerTransactions(vault, chain, before, limit) {
      const method = chain === "solana" ? "list_owner_solana_transactions" : chain === "near" ? "list_owner_near_transactions" : "list_owner_typed_data";
      // A vault from before these methods has none.
      const list = await near.viewFunction<Array<Record<string, unknown>>>(vault, method, { before, limit: Math.min(limit, 50) }).catch((error: unknown) => {
        if (/MethodNotFound|MethodResolveError/.test(String(error))) return [];
        throw error;
      });
      return chain === "typed-data" ? await Promise.all(list.map(typedDataView)) : list.map((item) => ownerTransactionView(chain, item));
    },
    bitcoin: esploraApi(env.BITCOIN_API_URL),
    async vaultView<T>(vault: string, method: string, args: Record<string, unknown>) {
      return await near.viewFunction<T>(vault, method, args).catch((error: unknown) => {
        if (/MethodNotFound|MethodResolveError/.test(String(error))) return null;
        throw error;
      });
    },
    async ownerTransactionsSupported(vault, method = "list_owner_near_transactions") {
      return await near.viewFunction(vault, method, { limit: 1 }).then(() => true, (error: unknown) => {
        if (/MethodNotFound|MethodResolveError/.test(String(error))) return false;
        throw error;
      });
    },
    vaultVersions: cachedVaultVersions(() => near.viewFunction<Array<{ code_hash: string; size: number; notes: string; published_at_ns: string }>>(env.NOMOS_ID, "versions")),
    limiter: new QuotaRateLimiter(quota, "integrator", 600, 60_000),
  },
  near,
  auth,
  treasuries: omniroles,
  agentProvisioning,
  registry: registryService,
  payments,
  consoleOrigin: env.CONSOLE_ORIGIN,
  nearParentAccount: env.NEAR_ACCOUNT_PARENT,
  pairings: new PrismaPairingStore(prisma),
  omniroles,
  market,
  rob,
  publicBaseUrl: env.PUBLIC_API_URL ?? env.BETTER_AUTH_URL,
  marketTrustProxy: env.MARKET_TRUST_PROXY,
  recovery,
  mailboxRecovery,
  agentGasKeeper: BigInt(env.NEAR_AGENT_TOPUP_BELOW_YOCTO) > 0n
    ? new AgentGasKeeper(near, {
      belowYocto: BigInt(env.NEAR_AGENT_TOPUP_BELOW_YOCTO),
      toYocto: BigInt(env.NEAR_AGENT_TOPUP_TO_YOCTO),
      heavy: { belowYocto: BigInt(env.NEAR_AGENT_HEAVY_BELOW_YOCTO), toYocto: BigInt(env.NEAR_AGENT_HEAVY_TO_YOCTO) },
      perAgentPerDay: env.NEAR_AGENT_TOPUPS_PER_DAY,
      totalPerDayYocto: BigInt(env.NEAR_AGENT_TOPUP_TOTAL_PER_DAY_YOCTO),
    }, undefined, undefined, quota)
    : undefined,
  agentRelay: env.NEAR_AGENT_RELAY_PER_DAY > 0
    ? new AgentRelay(near, {
      sealedOrdersId: env.SEALED_ORDERS_ACCOUNT_ID || null,
      perAgentPerDay: env.NEAR_AGENT_RELAY_PER_DAY,
      totalPerDay: env.NEAR_AGENT_RELAY_TOTAL_PER_DAY,
    }, quota)
    : undefined,
  solanaFuel: BigInt(env.SOLANA_FUEL_TO_LAMPORTS) > 0n
    ? SolanaFuel.fromRpcUrl(solanaEndpoints(env).join(","), {
      seed: solanaTankSeed(env.SOLANA_FEE_TANK_SECRET, env.NEAR_RELAYER_PRIVATE_KEY),
      readWallet: (vault) => solanaWalletOf((account, method, args) => near.viewFunction(account, method, args), vault),
      belowLamports: BigInt(env.SOLANA_FUEL_BELOW_LAMPORTS),
      toLamports: BigInt(env.SOLANA_FUEL_TO_LAMPORTS),
      perVaultPerDay: env.SOLANA_FUEL_PER_VAULT_PER_DAY,
      totalPerDayLamports: BigInt(env.SOLANA_FUEL_TOTAL_PER_DAY_LAMPORTS),
    })
    : undefined,
});

serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  console.log(`Euthyna API listening on http://127.0.0.1:${info.port}`);
});

/** Nomos's versions, read at most every ten minutes: they change only when a version is published. */
function cachedVaultVersions(read: () => Promise<Array<{ code_hash: string; size: number; notes: string; published_at_ns: string }>>): () => Promise<VaultVersion[]> {
  let cached: { at: number; versions: VaultVersion[] } | null = null;
  return async () => {
    if (cached && Date.now() - cached.at < 600_000) return cached.versions;
    const versions = vaultVersionsView(await read());
    cached = { at: Date.now(), versions };
    return versions;
  };
}
