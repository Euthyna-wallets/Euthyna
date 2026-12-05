/**
 * The vault method lists an agent key has held over time: what the API reads on chain to tell a
 * current key from one to pair again. Euthyna's own bookkeeping, not part of the SDK.
 */
import { AGENT_FUNCTION_CALL_METHODS } from "@euthyna/sdk";

/** An agent key's methods before vault version 22, when each chain had its own; such a key is outdated. */
const PRE_V22_AGENT_METHODS = [
  "prepare", "prepare_with_approval", "authorize", "cancel_nonce", "settle", "settle_cancellation",
  "release_unconfirmed", "execute_queued_operation", "cancel_prepared", "renounce_role",
  "execute_solana", "settle_solana", "release_solana_unconfirmed", "execute_near", "release_near_unconfirmed",
  "request_bank_payout", "execute_near_call", "release_near_call_unconfirmed", "execute_solana_program",
  "settle_solana_program", "release_solana_program_unconfirmed", "execute_hyperliquid", "sign_typed_data",
  "execute_bitcoin", "start_owner_bitcoin_input",
] as const;
const pre22Without = (...methods: string[]) => PRE_V22_AGENT_METHODS.filter((method) => !methods.includes(method));
const PRE_V18 = ["execute_bitcoin", "start_owner_bitcoin_input"];
const PRE_V12 = [...PRE_V18, "sign_typed_data"];
const PRE_PROTOCOLS = [...PRE_V12, "execute_near_call", "release_near_call_unconfirmed", "execute_solana_program", "settle_solana_program", "release_solana_program_unconfirmed", "execute_hyperliquid"];
const PRE_BANK = [...PRE_PROTOCOLS, "request_bank_payout"];

/**
 * Agent key method lists known on chain, newest first: an agent key holds exactly one. Every list
 * after the first is outdated: its methods do not exist from vault 22 on, the agent is paired again.
 */
export const AGENT_METHOD_GENERATIONS: ReadonlyArray<readonly string[]> = [
  AGENT_FUNCTION_CALL_METHODS,
  PRE_V22_AGENT_METHODS,
  pre22Without(...PRE_V18),
  pre22Without(...PRE_V12),
  pre22Without(...PRE_PROTOCOLS),
  pre22Without(...PRE_BANK),
  pre22Without(...PRE_BANK, "execute_near", "release_near_unconfirmed"),
];

/** The vault version from which agents use `execute` and `check`. */
export const AGENT_EXECUTE_VERSION = 22;
