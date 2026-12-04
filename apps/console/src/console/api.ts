import type { NearTransactionInput } from "./dapp-chains.js";
import type { RegistryEntry } from "@euthyna/sdk/protocols";
/**
 * The public API (api/openapi.yaml) as the console reaches it: under `/v1/console/api`, with the
 * signed-in member's session. Every write takes an Idempotency-Key, so a retried click proposes
 * one action, not two.
 */
import type { MultisigAction, OwnerActionInClear, SignRequest } from "@euthyna/sdk/owner-actions";

import { api } from "../api.js";

const BASE = "/v1/console/api";

function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Errors of the public API have one shape: `{ error: { code, message } }`. */
async function call<T>(path: string, init?: RequestInit & { idempotent?: boolean }): Promise<T> {
  const headers: Record<string, string> = init?.idempotent ? { "idempotency-key": newKey() } : {};
  try {
    return await api<T>(`${BASE}${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) } });
  } catch (error) {
    throw error instanceof Error && error.message === "[object Object]" ? new Error("The request was refused") : error;
  }
}

const json = (body: unknown) => JSON.stringify(body);

export type Account = {
  id: string;
  name: string;
  status: "creating" | "active" | "paused" | "failed";
  vault: string;
  multisig: string;
  code_hash: string | null;
  wallets: { network: string; chain_id: number | null; address: string | null; label: string | null; status: "requested" | "active" }[];
  created_at: string;
};

type OwnerTransaction = { sequence: number; state: "scheduled" | "signing" | "signed"; execute_after: string; expires_at: string; signed_at: string | null; signed_transaction: string | null };
export type OwnerTypedData = { sequence: number; state: "scheduled" | "signing" | "signed"; chain_id: number; digest: string; signature: string | null; kind?: "typed_data" | "personal_message" | "bitcoin_message"; bip322_signature?: string | null };
export type OwnerSolanaTransaction = OwnerTransaction & { message: string; signature: string | null };
export type OwnerNearTransaction = OwnerTransaction & { receiver_id: string; actions: NearTransactionInput["actions"]; nonce: string | null; hash: string | null };

export type Action = {
  id: string;
  account_id: string;
  kind: string;
  summary: string;
  status: "awaiting_signatures" | "relayed" | "executed" | "failed" | "expired";
  threshold: number;
  multisig: string;
  proposal_id: number | null;
  payloads: Array<
    | { owner_id: string; kind: "delegate"; receiver_id: string; actions: Array<{ method_name: string; args: unknown; gas: string; deposit: string }> }
    | { owner_id: string; kind: "message"; message: string; recipient: string; nonce: string }
    | ({ owner_id: string } & Exclude<SignRequest, { kind: "message" }>)
  >;
  signatures: { owner_id: string; at: string | null }[];
  rule_change: { state: "queued" | "executed" | "vetoed" | "expired"; execute_after: string } | null;
  transactions: string[];
  failure: string | null;
  /** `text`: the vault's own text for the action (audit A-04); absent for a vault older than it. */
  owner_action: { vault: string; action_id: string; expires_at_ns: string; action: MultisigAction; text?: string } | null;
  created_at: string;
  expires_at: string;
};

export type Agent = { id: string; name: string; address: string; status: "creating" | "active" | "revoked"; roles: string[]; created_at: string };

export type Role = {
  name: string;
  enabled: boolean;
  members: { account: string; kind: "agent" | "human"; active: boolean; starts_at: string | null; ends_at: string | null; max_uses: number | null; used_uses: number; reserved_uses: number }[];
  evm: { network: string; target: string; function: string | null; allow_value: boolean; conditions: unknown[] }[];
  solana: { asset: string; recipients: string[]; allowance: string }[];
  near: { token: string; receivers: string[]; allowance: string; min_per_transfer: string; max_per_transfer: string }[];
  /** Addresses the role may pay in bitcoin (vault version 18). */
  bitcoin?: { recipients: string[]; allowance: string; max_fee_sats: string }[];
  bank: { allowance: string; max_per_payout: string } | null;
  /** Absent from servers before protocol roles. */
  near_calls?: { contract: string; method: string; conditions: unknown[]; max_deposit: string; max_gas_tgas: number; charge: { allowance: string } | null }[];
  solana_programs?: { program: string; discriminator: string; accounts: unknown[]; data: unknown[]; charge: { allowance: string } | null }[];
  hyperliquid?: { assets: number[]; is_buy: boolean | null; reduce_only: boolean; max_size: string; max_notional: string; max_leverage: number; transfer_allowance: string | null } | null;
  agent_co_signers?: boolean;
  delay: { above: string; seconds: number } | null;
  co_sign: { above: string; role: string } | null;
  velocity: { limit: string; window_seconds: number } | null;
  evm_fees: { gas_limit: string; max_fee_per_gas: string; max_priority_fee_per_gas: string; max_total_fee: string };
  allowances: { key: string; balance: string; refill: string; max_refill: string; period_seconds: number; reserved: string }[];
};

export type Owners = {
  multisig: string;
  threshold: number;
  owners: { id: string; kind: "wallet"; label: string; address: string }[];
  /** Only when the vault is its own multisig. */
  owner_change_delay_seconds?: number;
};

export type Recovery = {
  guardians: Array<{ kind: "key"; public_key: string } | { kind: "email"; identity: string; contract: string }>;
  threshold: number;
  delay_seconds: number;
  nonce: number;
  pending: { execute_after: string; state: string } | null;
};

export type Operation = {
  id: string;
  account_id: string | null;
  agent_id: string | null;
  kind: string | null;
  status: "prepared" | "queued" | "signed" | "sent" | "confirmed" | "reverted" | "cancelling" | "cancelled" | "expired" | "refused" | "failed";
  reference: string;
  network: string | null;
  transaction: string | null;
  refusal: string | null;
  created_at: string;
  updated_at: string;
};

/** How an owner of a new account proves it holds its wallet: a NEAR account (NEP-413), or any other signer in its form. */
export type AccountOwnerProof =
  | { kind: "wallet"; address: string; public_key: string; signature: string }
  | { kind: "signer"; signer: string; signature: string; authenticator_data?: string; client_data_json?: string };

/** A new account's first owner action, signed once at creation: its wallets' networks and, if chosen, a kit. */
export type AccountSetup = { networks: string[]; kit?: { id: string; profile: string; parameters: Record<string, unknown> } };

/** A vault version published on Nomos, newest first, numbered from 1. */
export type Bitcoin = { network: "bitcoin" | "bitcoin-testnet4"; address: string; balance_sats: string; unconfirmed_sats: string; coins: number };
export type BitcoinPsbt = { sequence: number; state: "scheduled" | "signing" | "signed"; text: string; inputs: number; inputs_signed: number; psbt: string | null; signed_transaction: string | null; txid: string | null };
export type BitcoinTransaction = { sequence: number; built?: boolean; state: "scheduled" | "signing" | "signed"; outputs: Array<{ address: string; value: string }>; fee_sats: string; inputs: number; inputs_signed: number; txid: string | null; signed_transaction: string | null; execute_after: string; expires_at: string };
export type VaultVersion = { number: number; code_hash: string; size: number; notes: string; published_at: string };

export type Kit = { id: string; name: string; description: string; networks: string[]; roles: { name: string; summary: string }[]; parameters: Record<string, unknown> };
export type Payee = { address: string; label: string };
/** An agent's operation its role holds for a co-signer and/or a delay (vault version 13). */
export type HeldOperation = {
  id: string;
  kind: "typed_data" | "hyperliquid" | "near_transfer" | "near_call" | "solana" | "solana_program" | "unknown";
  role: string;
  member: string;
  waiting_for: Array<"co-signature" | "delay">;
  needs_cosign: boolean;
  cosigned_by: string | null;
  release_after: string;
  expires_at: string;
};
/** An EIP-712 signature an agent obtained that may still be used. */
export type LiveSignature =
  | { id: string; kind: "cow_order"; chain_id: number; valid_until: string; sell_token: string; buy_token: string; sell_amount: string; buy_amount: string; side: "sell" | "buy"; signed: boolean }
  | { id: string; kind: "permit2"; chain_id: number; valid_until: string; token: string; spender: string; amount: string; signed: boolean }
  | { id: string; kind: "unknown"; valid_until: string };
export type Check = { allowed: boolean; role?: string | null; reason: string | null; refused_by?: string | null; requires_delay: boolean; requires_cosign: boolean; wallet_busy: boolean };
export type Webhook = { id: string; url: string; events: string[]; created_at: string };
export type ApiKey = { id: string; name: string; prefix: string; rights: string[]; created_at: string; expires_at: string; last_used_at: string | null };

export type RoleBlocksInput = {
  blocks: unknown[];
  keep_budgets?: string[];
  delay: { above: string; seconds: number } | null;
  co_sign: { above: string; role: string } | null;
  velocity: { limit: string; window_seconds: number } | null;
  agent_co_signers?: boolean;
  clear_protocol_rights?: boolean;
  /** The role could pay bank payees and the blocks no longer let it. */
  clear_bank_payout?: boolean;
  clear_bitcoin?: boolean;
};

/** The account's bank account at Noah, the regulated partner that holds the euros. */
export type Bank =
  | { configured: false }
  | {
      configured: true;
      sandbox: boolean;
      /** Noah's verification of the holder: none until the person or company started it. */
      verification: "none" | "pending" | "approved" | "declined";
      /** `simulated`: a sandbox server verifies a fictitious holder at once, without Noah's page. Absent from older servers. */
      verification_mode?: "hosted" | "simulated";
      accounts: Array<{ rail: "base" | "solana"; iban: string; bic: string; bank_name: string; holder: string; currency: string; settles_as: string; network: string; destination: string }>;
      transfers: Array<{ id: string; created: string; status: string; direction: "in" | "out"; amount: string; currency: string; network: string; tx: string | null; explorer: string | null }>;
      payouts:
        | { supported: false }
        | {
            supported: true;
            enabled: boolean;
            signer_current: boolean | null;
            box_key: string | null;
            beneficiaries: Array<{ id: number; label: string; commitment: string; sealed_for_members: string }>;
            history: Array<{ op_id: string; at: string; member: string; role: string; beneficiary: { id: number; label: string }; amount: string; fiat_amount: string | null; reference: string; state: string; error: string | null }>;
          };
    };
export type BankRail = { id: string; country: string; currency: string; method: string; channel_id: string | null; minimum: string | null; maximum: string | null; seconds: number | null; rate: string | null; fee_per_100: string | null };
export type BankHolder = { holder: "individual"; email: string } | { holder: "business"; company_name: string; country: string } | { holder: "individual" | "business" };
export type SealedPayee = { label: string; commitment: string; sealed_for_signer: string; sealed_for_members: string };

const enc = encodeURIComponent;

export const consoleApi = {
  accounts: () => call<{ data: Account[]; next_cursor: string | null }>("/accounts?limit=100"),
  account: (id: string) => call<Account>(`/accounts/${enc(id)}`),
  actions: (accountId: string) => call<{ data: Action[]; unreadable: number }>(`/accounts/${enc(accountId)}/actions?limit=30`),
  action: (id: string) => call<Action>(`/actions/${enc(id)}`),
  sign: (id: string, ownerId: string, signed: string | { signature: string; authenticator_data?: string; client_data_json?: string }) =>
    call<Action>(`/actions/${enc(id)}/signatures`, { method: "POST", body: json({ owner_id: ownerId, ...(typeof signed === "string" ? { signature: signed } : signed) }) }),
  creationChallenge: () => call<{ challenge: string; expires_at: string }>("/accounts/creation-challenge", { method: "POST", body: "{}" }),
  /** What `signer` signs for a new account: with a setup, the account's first owner action (its wallets, the kit's roles). */
  creationRequest: (name: string, challenge: string, signer: string, setup?: AccountSetup) =>
    call<{ signer: string; request: SignRequest; owner_action?: OwnerActionInClear; summary?: string }>("/accounts/creation-request", { method: "POST", body: json({ name, challenge, signer, ...(setup ? { proof: "setup", ...setup } : {}) }) }),
  createAccount: (input: { name: string; challenge: string; owners: AccountOwnerProof[]; threshold?: number; networks?: string[]; proof?: "creation" | "setup"; kit?: AccountSetup["kit"] }) =>
    call<Account & { setup_action_id: string | null }>("/accounts", { method: "POST", body: json(input), idempotent: true }),
  createAgent: (accountId: string, input: { name: string; public_key: string; role: string }) =>
    call<Agent & { agent_key: string | null }>(`/accounts/${enc(accountId)}/agents`, { method: "POST", body: json(input), idempotent: true }),
  agents: (accountId: string) => call<{ data: Agent[] }>(`/accounts/${enc(accountId)}/agents`),
  /** An owner action one owner who is a person signs: the owners co-sign a held operation (vault 14). */
  coSign: (accountId: string, opId: string) => call<Action>(`/accounts/${enc(accountId)}/held-operations/${enc(opId)}/co-signature`, { method: "POST", body: "{}", idempotent: true }),
  heldOperations: (accountId: string) => call<{ data: HeldOperation[] }>(`/accounts/${enc(accountId)}/held-operations`),
  liveSignatures: (accountId: string, agentId: string) => call<{ data: LiveSignature[] }>(`/accounts/${enc(accountId)}/agents/${enc(agentId)}/live-signatures`),
  check: (accountId: string, agentId: string, request: unknown) => call<Check>(`/accounts/${enc(accountId)}/agents/${enc(agentId)}/check`, { method: "POST", body: json(request) }),
  suspend: (accountId: string, agentId: string) => call<Action>(`/accounts/${enc(accountId)}/agents/${enc(agentId)}/suspension`, { method: "PUT", body: "{}", idempotent: true }),
  grant: (accountId: string, agentId: string, role: string) => call<Action>(`/accounts/${enc(accountId)}/agents/${enc(agentId)}/memberships/${enc(role)}`, { method: "PUT", body: "{}", idempotent: true }),
  revoke: (accountId: string, agentId: string, role: string) => call<Action>(`/accounts/${enc(accountId)}/agents/${enc(agentId)}/memberships/${enc(role)}`, { method: "DELETE", idempotent: true }),
  roles: (accountId: string) => call<{ data: Role[] }>(`/accounts/${enc(accountId)}/roles`),
  role: (accountId: string, name: string) => call<Role>(`/accounts/${enc(accountId)}/roles/${enc(name)}`),
  putRoleBlocks: (accountId: string, name: string, input: RoleBlocksInput) => call<Action>(`/accounts/${enc(accountId)}/roles/${enc(name)}/blocks`, { method: "PUT", body: json(input), idempotent: true }),
  putRoleRaw: (accountId: string, name: string, raw: unknown) => call<Action>(`/accounts/${enc(accountId)}/roles/${enc(name)}`, { method: "PUT", body: json(raw), idempotent: true }),
  deleteRole: (accountId: string, name: string) => call<Action>(`/accounts/${enc(accountId)}/roles/${enc(name)}`, { method: "DELETE", idempotent: true }),
  kits: () => call<{ data: Kit[] }>("/kits"),
  vaultVersions: () => call<{ data: VaultVersion[] }>("/vault-versions"),
  /** What a dApp asks of the account's EVM wallet (WalletConnect), as an owner action. */
  proposeTransactions: (accountId: string, body: { title?: string; transactions: Array<{ network: string; to: string; value?: string; data?: string; gas?: string }> }) =>
    call<Action>(`/accounts/${enc(accountId)}/transactions`, { method: "POST", body: json(body), idempotent: true }),
  /** What a Solana dApp asks the account to sign (base64 transactions), as an owner action. */
  proposeSolanaTransactions: (accountId: string, body: { title?: string; transactions: Array<{ transaction: string }> }) =>
    call<Action>(`/accounts/${enc(accountId)}/solana-transactions`, { method: "POST", body: json(body), idempotent: true }),
  solanaTransactions: (accountId: string) => call<{ data: OwnerSolanaTransaction[] }>(`/accounts/${enc(accountId)}/solana-transactions?limit=20`),
  /** What an EVM dApp asks the account to sign as EIP-712, as an owner action. */
  proposeTypedData: (accountId: string, body: { title?: string; typed_data: unknown }) =>
    call<Action>(`/accounts/${enc(accountId)}/typed-data`, { method: "POST", body: json(body), idempotent: true }),
  /** What an EVM dApp asks with `personal_sign`, as an owner action (vault version 15). */
  proposePersonalMessage: (accountId: string, body: { title?: string; message: string; chain_id?: number }) =>
    call<Action>(`/accounts/${enc(accountId)}/personal-messages`, { method: "POST", body: json(body), idempotent: true }),
  /** The account's bitcoin (vault version 17): address, balance, and a send as an owner action. */
  bitcoin: (accountId: string) => call<Bitcoin>(`/accounts/${enc(accountId)}/bitcoin`),
  bitcoinTransactions: (accountId: string) => call<{ data: BitcoinTransaction[] }>(`/accounts/${enc(accountId)}/bitcoin-transactions?limit=5`),
  /** A message the account's Bitcoin address signs (BIP-322), as an owner action (vault version 18). */
  proposeBitcoinMessage: (accountId: string, body: { title?: string; message: string }) =>
    call<Action>(`/accounts/${enc(accountId)}/bitcoin-messages`, { method: "POST", body: json(body), idempotent: true }),
  /** A transaction built elsewhere, as a PSBT: the owners sign the account's inputs (vault version 19). */
  bitcoinPsbts: (accountId: string) => call<{ data: BitcoinPsbt[] }>(`/accounts/${enc(accountId)}/bitcoin-psbts?limit=20`),
  proposeBitcoinPsbt: (accountId: string, body: { title?: string; psbt: string }) =>
    call<Action>(`/accounts/${enc(accountId)}/bitcoin-psbts`, { method: "POST", body: json(body), idempotent: true }),
  proposeBitcoinTransaction: (accountId: string, body: { title?: string; payments: Array<{ to: string; amount_sats: string }>; fee_rate?: number }) =>
    call<Action>(`/accounts/${enc(accountId)}/bitcoin-transactions`, { method: "POST", body: json(body), idempotent: true }),
  typedData: (accountId: string) => call<{ data: OwnerTypedData[] }>(`/accounts/${enc(accountId)}/typed-data?limit=20`),
  /** What a NEAR dApp asks the account's NEAR address for apps to sign, as an owner action. */
  proposeNearTransactions: (accountId: string, body: { title?: string; transactions: NearTransactionInput[] }) =>
    call<Action>(`/accounts/${enc(accountId)}/near-transactions`, { method: "POST", body: json(body), idempotent: true }),
  nearTransactions: (accountId: string) => call<{ data: OwnerNearTransaction[] }>(`/accounts/${enc(accountId)}/near-transactions?limit=20`),
  /** Ask the owners for a wallet: `near` is the account's NEAR address for apps. */
  requestWallet: (accountId: string, network: string) => call<Action>(`/accounts/${enc(accountId)}/wallets`, { method: "POST", body: json({ network }), idempotent: true }),
  upgradeVault: (accountId: string, codeHash: string) => call<Action>(`/accounts/${enc(accountId)}/version`, { method: "PUT", body: json({ code_hash: codeHash }), idempotent: true }),
  /** The protocol registry: this server's network (`own`), or every network's. */
  protocols: (scope: "own" | "all" = "own") => call<{ data: RegistryEntry[] }>(scope === "all" ? "/protocols?network=all" : "/protocols"),
  applyKit: (accountId: string, kitId: string, profile: string, parameters: Record<string, unknown>) => call<Action>(`/accounts/${enc(accountId)}/kits/${enc(kitId)}`, { method: "PUT", body: json({ profile, parameters }), idempotent: true }),
  payees: (accountId: string) => call<{ data: Payee[] }>(`/accounts/${enc(accountId)}/payees`),
  addPayee: (accountId: string, payee: Payee) => call<Action>(`/accounts/${enc(accountId)}/payees`, { method: "POST", body: json(payee), idempotent: true }),
  removePayee: (accountId: string, address: string) => call<Action>(`/accounts/${enc(accountId)}/payees/${enc(address)}`, { method: "DELETE", idempotent: true }),
  bank: (accountId: string) => call<Bank>(`/accounts/${enc(accountId)}/bank`),
  bankRails: (accountId: string) => call<{ data: BankRail[] }>(`/accounts/${enc(accountId)}/bank/rails`),
  startBankOnboarding: (accountId: string, holder: BankHolder) => call<{ hosted_url: string | null; verification: string }>(`/accounts/${enc(accountId)}/bank/onboarding`, { method: "POST", body: json(holder) }),
  openIban: (accountId: string, rail: "base" | "solana") => call<Bank>(`/accounts/${enc(accountId)}/bank/accounts`, { method: "POST", body: json({ rail }) }),
  simulateBankTransfer: (accountId: string, amount: string, rail: "base" | "solana") => call<{ deposit_id: string }>(`/accounts/${enc(accountId)}/bank/simulate`, { method: "POST", body: json({ amount, rail }) }),
  enableBankPayouts: (accountId: string) => call<Action>(`/accounts/${enc(accountId)}/bank/payouts`, { method: "POST", body: "{}", idempotent: true }),
  addBankPayee: (accountId: string, payee: SealedPayee) => call<Action>(`/accounts/${enc(accountId)}/bank/payees`, { method: "POST", body: json(payee), idempotent: true }),
  removeBankPayee: (accountId: string, id: number) => call<Action>(`/accounts/${enc(accountId)}/bank/payees/${id}`, { method: "DELETE", idempotent: true }),
  owners: (accountId: string) => call<Owners>(`/accounts/${enc(accountId)}/owners`),
  removeOwner: (accountId: string, ownerId: string) => call<Action>(`/accounts/${enc(accountId)}/owners/${enc(ownerId)}`, { method: "DELETE", idempotent: true }),
  setThreshold: (accountId: string, threshold: number) => call<Action>(`/accounts/${enc(accountId)}/threshold`, { method: "PUT", body: json({ threshold }), idempotent: true }),
  setOwnerDelay: (accountId: string, seconds: number) => call<Action>(`/accounts/${enc(accountId)}/owner-delay`, { method: "PUT", body: json({ seconds }), idempotent: true }),
  recovery: (accountId: string) => call<Recovery>(`/accounts/${enc(accountId)}/recovery`),
  setRecovery: (accountId: string, recovery: { guardians: Array<{ kind: "key"; public_key: string } | { kind: "email"; identity: string }>; threshold: number; delay_seconds: number }) =>
    call<Action>(`/accounts/${enc(accountId)}/recovery`, { method: "PUT", body: json(recovery), idempotent: true }),
  removeRecovery: (accountId: string) => call<Action>(`/accounts/${enc(accountId)}/recovery`, { method: "DELETE", idempotent: true }),
  emailGuardian: (accountId: string) =>
    call<{ to: string; subject: string; contract: string; proved: { identity: string; domain: string; proved_at: string } | null }>(`/accounts/${enc(accountId)}/recovery/email-guardian`),
  cancelRecovery: (accountId: string) => call<Action>(`/accounts/${enc(accountId)}/recovery/cancel`, { method: "POST", body: "{}", idempotent: true }),
  operations: (accountId?: string) => call<{ data: Operation[]; next_cursor: string | null }>(`/operations?limit=50${accountId ? `&account_id=${enc(accountId)}` : ""}`),
  webhooks: () => call<{ data: Webhook[] }>("/webhooks"),
  addWebhook: (url: string, events: string[]) => call<Webhook & { secret?: string }>("/webhooks", { method: "POST", body: json({ url, events }), idempotent: true }),
  removeWebhook: (id: string) => call<unknown>(`/webhooks/${enc(id)}`, { method: "DELETE" }),
  keys: () => api<{ data: ApiKey[] }>("/v1/console/api-keys"),
  createKey: (name: string, rights: string[], expiresInDays: number) => api<ApiKey & { secret: string }>("/v1/console/api-keys", { method: "POST", body: json({ name, rights, expires_in_days: expiresInDays }) }),
  revokeKey: (id: string) => fetchNoBody(`/v1/console/api-keys/${enc(id)}`),
};

async function fetchNoBody(path: string): Promise<void> {
  const { API_BASE } = await import("../api.js");
  const response = await fetch(`${API_BASE}${path}`, { method: "DELETE", credentials: "include", headers: { "content-type": "application/json" } });
  if (!response.ok && response.status !== 204) throw new Error(`The key could not be revoked (${response.status})`);
}

/** Holds the action an owner change or a rule change became, until the owners sign it in Requests. */
export function proposed(action: Action): string {
  return action.status === "awaiting_signatures"
    ? `Proposed: “${action.summary}”. It waits for ${action.threshold} owner signature${action.threshold > 1 ? "s" : ""} in Requests.`
    : `“${action.summary}”: ${action.status.replace("_", " ")}.`;
}
