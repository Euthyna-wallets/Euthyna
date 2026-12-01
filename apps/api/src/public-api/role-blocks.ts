import { BASE_SEPOLIA, compileRole, type RoleBlock, type RuleChange } from "@euthyna/sdk/roles";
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

const block = z.discriminatedUnion("kind", [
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
]);

const baseUnits = z.string().regex(/^\d{1,39}$/);

export const roleBlocksSchema = z.strictObject({
  blocks: z.array(block).min(1).max(12),
  /** Budgets (allowance keys) kept as they are while editing: what was spent this period stays spent. */
  keep_budgets: z.array(z.string().regex(/^0x[0-9a-fA-F]{64}$/)).max(32).default([]),
  delay: z.strictObject({ above: baseUnits, seconds: z.number().int().min(60).max(90 * 86_400) }).nullable().default(null),
  co_sign: z.strictObject({ above: baseUnits, role: z.string().min(1).max(64) }).nullable().default(null),
  velocity: z.strictObject({ limit: baseUnits, window_seconds: z.number().int().min(60).max(90 * 86_400) }).nullable().default(null),
});

export type RoleBlocks = z.output<typeof roleBlocksSchema>;

export function roleBlocksChanges(name: string, input: RoleBlocks, network: ServerNetwork): RuleChange[] {
  // The blocks name Base Sepolia's tokens and protocols: the only chain profile the SDK has today.
  if (network !== "testnet") throw new ApiError(400, "invalid_request", "Roles written as blocks are not available on this network yet");
  if (input.co_sign && input.co_sign.role === name) throw new ApiError(400, "invalid_request", "co_sign.role: another role than this one");
  let changes: RuleChange[];
  try {
    changes = compileRole({ name, blocks: input.blocks as RoleBlock[], members: [], keepBudgets: input.keep_budgets as `0x${string}`[] }, BASE_SEPOLIA);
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
