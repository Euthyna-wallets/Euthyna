import { compileRole, type RoleBlock, type RuleChange } from "@euthyna/core/roles";

import { BASE_PROFILE as BASE_SEPOLIA } from "../evm-chains.js";
import { z } from "zod";

import { ApiError } from "./errors.js";
import type { ServerNetwork } from "./networks.js";

/**
 * A role written as blocks (`RoleBlocks` in api/openapi.yaml): what the console's role editor
 * sends. Each block is compiled exactly as a kit's are (`compileRole`), so the owners sign the
 * same rule changes either way. Amounts are in token units ("5000" is 5,000 USDC); the safeguards
 * are in the base units the vault measures, as `RoleView` reads them back.
 */

const evmAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const decimal = z.string().regex(/^\d{1,30}(\.\d{1,18})?$/, "a positive decimal amount");
const budget = z.strictObject({ amount: decimal, periodDays: z.number().positive().max(90) });
const label = z.string().min(1).max(64);
const btc = z.string().regex(/^\d{1,8}(\.\d{1,8})?$/, "an amount in BTC, to the satoshi at most");
const base58 = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const decimal8 = z.string().regex(/^\d{1,20}(\.\d{1,8})?$/, "a decimal with at most 8 places");
const json = z.string().max(1024).refine((text) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}, "JSON text");
const nearCheck = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("eq"), value: json }),
  z.strictObject({ op: z.literal("one_of"), value: z.array(json).min(1).max(64) }),
  z.strictObject({ op: z.literal("lte"), value: z.string().regex(/^\d{1,39}$/) }),
  z.strictObject({ op: z.literal("gte"), value: z.string().regex(/^\d{1,39}$/) }),
  z.strictObject({ op: z.literal("is_vault") }),
  z.strictObject({ op: z.literal("absent") }),
]);

const uintText = z.string().regex(/^\d{1,78}$/);
const evmValue = z.string().regex(/^(0x[0-9a-fA-F]{2,64}|\d{1,78}|true|false)$/);
type EvmArgInput = "pass" | "vault" | "budget" | { eq: string } | { oneOf: string[] } | { lte: string } | { gt: string } | { tuple: EvmArgInput[] };
const evmArg: z.ZodType<EvmArgInput> = z.lazy(() => z.union([
  z.enum(["pass", "vault", "budget"]),
  z.strictObject({ eq: evmValue }),
  z.strictObject({ oneOf: z.array(evmValue).min(1).max(32) }),
  z.strictObject({ lte: uintText }),
  z.strictObject({ gt: uintText }),
  z.strictObject({ tuple: z.array(evmArg).min(1).max(16) }),
]));

/** EVM chains of each network, for `evm-call` blocks: a role never names another network's chain. */
const MAINNET_CHAINS = new Set([1, 10, 137, 8453, 42161, 999]);

const block = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("evm-call"),
    chainId: z.number().int().positive(),
    target: evmAddress,
    signature: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*\(.*\)$/).max(512),
    args: z.array(evmArg).max(16),
    value: z.enum(["none", "budget"]).optional(),
    budget: budget.optional(),
    budgetDecimals: z.number().int().min(0).max(36).optional(),
    approve: evmAddress.optional(),
  }),
  z.strictObject({ kind: z.literal("payments"), token: evmAddress, recipients: z.array(z.strictObject({ address: evmAddress, label })).min(1).max(32), budget }),
  z.strictObject({
    kind: z.literal("swap"),
    tokenIn: evmAddress,
    tokensOut: z.array(evmAddress).min(1).max(8),
    protocols: z.array(z.enum(["uniswap-v3", "uniswap-v2"])).min(1),
    budget,
    maxApproval: decimal,
  }),
  z.strictObject({ kind: z.literal("lending"), protocol: z.literal("aave-v3"), token: evmAddress, budget, maxApproval: decimal }),
  z.strictObject({ kind: z.literal("wrap"), budget }),
  /** Pay the owners' bank payees in euros: a budget (A-05) and a ceiling per payout, in euros. */
  z.strictObject({ kind: z.literal("bank-payout"), budget: z.strictObject({ amount: z.string().regex(/^\d{1,12}(\.\d{1,6})?$/, "euros, at most 6 decimals"), periodDays: z.number().positive().max(90) }), maxPerPayout: z.string().regex(/^\d{1,12}(\.\d{1,6})?$/, "euros, at most 6 decimals") }),
  /** Pay listed Bitcoin addresses (vault version 18): a budget in BTC, charged with amounts and fees, and a fee ceiling per transaction. */
  z.strictObject({
    kind: z.literal("bitcoin-transfer"),
    recipients: z.array(z.strictObject({ address: z.string().min(14).max(90), label })).min(1).max(32),
    budget: z.strictObject({ amount: btc, periodDays: z.number().positive().max(90) }),
    maxFee: btc,
  }),
  z.strictObject({
    kind: z.literal("solana-transfer"),
    token: z.string().min(32).max(44).nullable(),
    recipients: z.array(z.strictObject({ address: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/), label })).min(1).max(32),
    budget,
  }),
  z.strictObject({
    kind: z.literal("near-transfer"),
    token: z.string().min(2).max(64),
    receivers: z.array(z.strictObject({ accountId: z.string().min(2).max(64), label })).min(1).max(32),
    budget,
    maxPerTransfer: decimal,
  }),
  z.strictObject({
    kind: z.literal("near-call"),
    contract: z.string().regex(/^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/).min(2).max(64),
    method: z.string().regex(/^[A-Za-z0-9_]{1,64}$/),
    conditions: z.array(z.strictObject({ path: z.array(z.string().min(1).max(64)).min(1).max(12), check: nearCheck })).max(32),
    maxDeposit: z.string().regex(/^\d{1,39}$/),
    maxGasTgas: z.number().int().min(1).max(250),
    budget: z.strictObject({ amount: z.string().regex(/^\d{1,39}$/), periodDays: z.number().positive().max(90) }).optional(),
    chargeFrom: z.union([z.literal("deposit"), z.strictObject({ arg: z.array(z.string().min(1).max(64)).min(1).max(12) })]).optional(),
  }),
  z.strictObject({
    kind: z.literal("solana-program"),
    program: base58,
    discriminator: z.string().regex(/^0x([0-9a-fA-F]{2}){1,32}$/),
    dataLen: z.number().int().min(0).max(1024).optional(),
    accountCount: z.number().int().min(0).max(32).optional(),
    accounts: z.array(z.strictObject({
      index: z.number().int().min(0).max(31),
      is: z.union([
        z.literal("vault"),
        z.strictObject({ address: base58 }),
        z.strictObject({ oneOf: z.array(base58).min(1).max(32) }),
        z.strictObject({ vaultTokenAccount: base58 }),
        z.strictObject({ vaultToken2022Account: base58 }),
      ]),
    })).max(32),
    writable: z.array(z.number().int().min(0).max(31)).max(32).optional(),
    data: z.array(z.strictObject({
      offset: z.number().int().min(0).max(1023),
      field: z.enum(["u8", "u16_le", "u32_le", "u64_le", "address"]),
      check: z.union([
        z.literal("is_vault"),
        z.strictObject({ eq: z.string().regex(/^0x([0-9a-fA-F]{2}){1,32}$/) }),
        z.strictObject({ lte: z.string().regex(/^\d{1,20}$/) }),
        z.strictObject({ gte: z.string().regex(/^\d{1,20}$/) }),
      ]),
    })).max(32),
    budget: z.strictObject({ amount: z.string().regex(/^\d{1,20}$/), periodDays: z.number().positive().max(90) }).optional(),
    chargeOffset: z.number().int().min(0).max(1016).optional(),
  }),
  z.strictObject({
    kind: z.literal("evm-signatures"),
    chainIds: z.array(z.number().int().positive()).min(1).max(16),
    tokens: z.array(z.strictObject({
      token: evmAddress,
      decimals: z.number().int().min(0).max(36),
      budget: z.strictObject({ amount: z.string().regex(/^\d{1,30}(\.\d{1,36})?$/), periodDays: z.number().positive().max(90) }),
    })).min(1).max(32),
    permit2Spenders: z.array(evmAddress).max(8).optional(),
    cowBuyTokens: z.array(evmAddress).max(32).optional(),
    maxDurationDays: z.number().positive().max(31),
    /** CoW orders may carry only these appData hashes (vault version 14); absent: any. */
    cowAppData: z.array(z.string().regex(/^0x[0-9a-fA-F]{64}$/)).max(16).optional(),
    /** A floor on CoW prices per pair, in base units (vault version 15); with any, only these pairs trade. */
    cowMinPrices: z.array(z.strictObject({ sellToken: evmAddress, buyToken: evmAddress, minBuy: z.string().regex(/^[1-9][0-9]{0,38}$/), perSell: z.string().regex(/^[1-9][0-9]{0,38}$/) })).max(32).optional(),
  }),
  z.strictObject({
    kind: z.literal("hyperliquid"),
    assets: z.array(z.number().int().min(0).max(1_000_000)).min(1).max(64),
    side: z.enum(["buy", "sell"]).optional(),
    reduceOnly: z.boolean(),
    maxSize: decimal8,
    maxNotionalUsd: decimal8,
    budget: z.strictObject({ amount: decimal8, periodDays: z.number().positive().max(90) }).optional(),
    maxLeverage: z.number().int().min(0).max(100),
    allowCross: z.boolean().optional(),
    allowCancel: z.boolean().optional(),
    builders: z.array(evmAddress).max(8).optional(),
    transfers: z.strictObject({ amount: decimal8, periodDays: z.number().positive().max(90) }).optional(),
  }),
]);

const baseUnits = z.string().regex(/^\d{1,39}$/);

export const roleBlocksSchema = z.strictObject({
  blocks: z.array(block).min(1).max(12),
  /** Budgets (allowance keys) kept as they are while editing: what was spent this period stays spent. */
  keep_budgets: z.array(z.string().regex(/^0x[0-9a-fA-F]{64}$/)).max(32).default([]),
  delay: z.strictObject({ above: baseUnits, seconds: z.number().int().min(60).max(90 * 86_400) }).nullable().default(null),
  co_sign: z.strictObject({ above: baseUnits, role: z.string().min(1).max(64) }).nullable().default(null),
  velocity: z.strictObject({ limit: baseUnits, window_seconds: z.number().int().min(60).max(90 * 86_400) }).nullable().default(null),
  /** Agents holding the co-signer role may co-sign (never their own operations). Unset: unchanged. */
  agent_co_signers: z.boolean().optional(),
  /** The role had NEAR-call, Solana-program or Hyperliquid rights the blocks no longer give: remove them. */
  clear_protocol_rights: z.boolean().default(false),
  /** The role could pay in bitcoin and the blocks no longer let it: remove that right (vault 18 and later). */
  clear_bitcoin: z.boolean().default(false),
  /** The role could pay bank payees and the blocks no longer let it: remove that right. */
  clear_bank_payout: z.boolean().default(false),
  /** The role had EVM signatures (Permit2, CoW) the blocks no longer give: remove them (vault 12 and later). */
  clear_evm_signatures: z.boolean().default(false),
});

const PROTOCOL_KINDS = new Set(["near-call", "solana-program", "hyperliquid"]);
/** Blocks that name their own chain and contracts: usable on any network. */
const SELF_CONTAINED = new Set(["evm-call", "near-call", "solana-program", "hyperliquid", "bank-payout", "evm-signatures", "bitcoin-transfer"]);
/** An address of the other Bitcoin network would never be paid: said when the role is written. */
const BITCOIN_MAINNET_ADDRESS = /^(bc1|[13])/;

export type RoleBlocks = z.output<typeof roleBlocksSchema>;

export function roleBlocksChanges(name: string, input: RoleBlocks, network: ServerNetwork): RuleChange[] {
  // The other blocks name Base Sepolia's tokens and protocols: the only chain profile the SDK has.
  if (network !== "testnet" && !input.blocks.every((b) => SELF_CONTAINED.has(b.kind))) {
    throw new ApiError(400, "invalid_request", "On this network, write roles with contract calls (evm-call, near-call, solana-program) or from the protocol registry");
  }
  for (const b of input.blocks) {
    if (b.kind === "evm-call" && MAINNET_CHAINS.has(b.chainId) !== (network === "mainnet")) {
      throw new ApiError(400, "invalid_request", `chain ${b.chainId} is not on this server's network (${network})`);
    }
  }
  for (const b of input.blocks) {
    if (b.kind !== "bitcoin-transfer") continue;
    const other = b.recipients.find((recipient) => BITCOIN_MAINNET_ADDRESS.test(recipient.address) !== (network === "mainnet"));
    if (other) throw new ApiError(400, "invalid_request", `${other.address} is not an address of this server's Bitcoin network (${network === "mainnet" ? "mainnet" : "testnet4"})`);
  }
  if (input.co_sign && input.co_sign.role === name) throw new ApiError(400, "invalid_request", "co_sign.role: another role than this one");
  let changes: RuleChange[];
  try {
    // The bank payout block has its own budget key (euroPayoutBudgetKey), not a position: last, so
    // the other blocks keep the budget keys their position names (and the editor reads them back).
    const blocks = [...input.blocks.filter((b) => b.kind !== "bank-payout"), ...input.blocks.filter((b) => b.kind === "bank-payout")];
    changes = compileRole({
      name,
      blocks: blocks as RoleBlock[],
      members: [],
      keepBudgets: input.keep_budgets as `0x${string}`[],
      // Only vaults that know protocol roles take these changes: cleared when asked, or when the
      // role uses one (the vault then knows them), so no right the blocks drop is left behind.
      clearProtocolPermissions: input.clear_protocol_rights || input.blocks.some((b) => PROTOCOL_KINDS.has(b.kind)),
      ...(input.agent_co_signers === undefined ? {} : { agentCoSigners: input.agent_co_signers }),
      clearBankPayout: input.clear_bank_payout,
      clearBitcoinPermissions: input.clear_bitcoin,
      clearTypedData: input.clear_evm_signatures,
    }, BASE_SEPOLIA);
  } catch (error) {
    throw new ApiError(400, "invalid_request", error instanceof Error ? error.message : String(error));
  }
  return changes.map((change) => {
    if (!("SetRole" in change)) return change;
    const set = (change as { SetRole: { role: string; config: Record<string, unknown> } }).SetRole;
    return {
      SetRole: {
        ...set,
        config: {
          ...set.config,
          operation_delay_threshold: input.delay?.above ?? null,
          operation_delay_ns: input.delay ? input.delay.seconds * 1_000_000_000 : 0,
          co_sign_threshold: input.co_sign?.above ?? null,
          co_signer_role: input.co_sign?.role ?? null,
          velocity: input.velocity ? { limit: input.velocity.limit, window_ns: input.velocity.window_seconds * 1_000_000_000 } : null,
        },
      },
    } as RuleChange;
  });
}
