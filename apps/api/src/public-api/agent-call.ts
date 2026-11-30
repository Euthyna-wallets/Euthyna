import { z } from "zod";

import { ApiError } from "./errors.js";
import { resolveNetwork, type ServerNetwork } from "./networks.js";

/**
 * The agent's operations in the contract's shape (api/openapi.yaml,
 * `OperationRequest` of kind `call`), and the vault request they become.
 * Amounts are raw units; a network is an EVM chain's CAIP-2 id.
 */
const hex = (bytes: { min?: number; max: number }) =>
  z.string().regex(/^0x([0-9a-fA-F]{2})*$/).refine((value) => (value.length - 2) / 2 <= bytes.max && (value.length - 2) / 2 >= (bytes.min ?? 0), `0x and at most ${bytes.max} bytes`);
const raw = z.string().regex(/^\d{1,78}$/);

export const agentCallSchema = z.strictObject({
  kind: z.literal("call"),
  network: z.string().min(1).max(64),
  to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  data: hex({ max: 16_384 }).default("0x"),
  value: raw.default("0"),
  allowance_amount: raw.default("0"),
  reference: z.string().min(1).max(140),
  gas_limit: raw.default("0"),
  max_fee_per_gas: raw.default("0"),
  max_priority_fee_per_gas: raw.default("0"),
  invoice: z.strictObject({ text: z.string().max(10_000).optional(), claimed_recipient: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional() }).optional(),
  /** The role to act under, as Zodiac's execTransactionWithRole; none: the first of the agent's roles that allows it. */
  role: z.string().min(1).max(64).optional(),
  /** Only the invoice's own checks, before the agent prepares anything. */
  advisory_only: z.boolean().optional(),
});
export type AgentCall = z.infer<typeof agentCallSchema>;

const bytes = (value: string) => Array.from(Buffer.from(value.slice(2), "hex"));

/** The vault's `OperationRequest` for an agent call, on a network this server serves. */
export function vaultRequest(call: AgentCall, served: ServerNetwork) {
  const network = resolveNetwork(call.network, served);
  if (!network.startsWith("eip155:")) throw new ApiError(400, "network_unsupported", "A call runs on an EVM chain");
  const chainId = Number(network.slice("eip155:".length));
  return {
    chain_id: chainId,
    target: bytes(call.to),
    value: call.value,
    calldata: bytes(call.data),
    allowance_amount: call.allowance_amount,
    reference: call.reference,
    gas_limit: call.gas_limit,
    max_fee_per_gas: call.max_fee_per_gas,
    max_priority_fee_per_gas: call.max_priority_fee_per_gas,
  };
}

export const submitSchema = z.strictObject({
  operation_id: z.string().regex(/^[0-9a-f]{64}$/),
  invoice: agentCallSchema.shape.invoice,
});

export const nearTransactionSchema = z.strictObject({
  transaction: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,64}$/).optional(),
  /** The former name, still read: euthyna-signer and the SDK before this release send it. */
  near_transaction: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,64}$/).optional(),
}).transform((input, ctx) => {
  const transaction = input.transaction ?? input.near_transaction;
  if (!transaction || (input.transaction && input.near_transaction && input.transaction !== input.near_transaction)) {
    ctx.addIssue({ code: "custom", message: "transaction: the hash of the transaction that authorized or cancelled it", path: ["transaction"] });
    return z.NEVER;
  }
  return { transaction };
});

/** An operation id in a path: 64 lowercase hex characters, as the contract writes it. */
export function operationIdBytes(id: string): number[] {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new ApiError(400, "invalid_request", "operation_id: 64 lowercase hex characters");
  return Array.from(Buffer.from(id, "hex"));
}
