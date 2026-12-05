import { relayedCall, type DelegateKey, type DelegateRelay, type RelayOutcome } from "./meta-tx.js";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Account, actions, KeyPair, type KeyPairString, type Signer } from "near-api-js";

import type { SignerSocket } from "./signer-socket.js";

export { SignerError, SignerSocket, SocketNearSigner } from "./signer-socket.js";
/** A NEAR transaction signer, as `NearVaultGateway.connect` takes it (near-api-js's, the SDK's version). */
export type { Signer as NearSigner } from "near-api-js";
import { bytesToHex, encodeFunctionData, getAddress, hexToBytes, keccak256, stringToHex, type Hex } from "viem";

/**
 * The vault methods an agent's NEAR key may call. Every chain but EVM goes
 * through `execute` (and `check`, a view); EVM through `prepare` and `authorize`. Before version
 * 22 each chain had its own methods: an agent paired before it is paired again.
 */
export const AGENT_FUNCTION_CALL_METHODS = [
  "prepare",
  "prepare_with_approval",
  "authorize",
  "cancel_nonce",
  "settle",
  "settle_cancellation",
  "release_unconfirmed",
  "execute_queued_operation",
  "cancel_prepared",
  "renounce_role",
  "execute",
  "settle_solana",
  "start_owner_bitcoin_input",
] as const;

export const AGENT_GAS = {
  prepare: "30000000000000",
  prepareWithApproval: "60000000000000",
  authorize: "50000000000000",
} as const;

/**
 * NEAR account of an agent. With an organization id, a short tag derived from
 * it keeps two companies' "Treasury bot" from claiming the same account.
 */
export function proposedAgentAccountId(name: string, parent: string, organizationId?: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  if (slug.length < 2) throw new Error("agent name must produce at least a two-character account slug");
  const tag = organizationId ? `-${keccak256(stringToHex(organizationId)).slice(2, 8)}` : "";
  const accountId = `${slug}${tag}-agent.${parent}`;
  if (accountId.length > 64) throw new Error("proposed agent account exceeds NEAR's 64-character limit");
  return accountId;
}


export interface PaymentIntent {
  token: number[];
  recipient: number[];
  amount: string;
  reference: string;
  gas_limit: string;
  max_fee_per_gas: string;
  max_priority_fee_per_gas: string;
}
export type PaymentRequest = Omit<
  PaymentIntent,
  "gas_limit" | "max_fee_per_gas" | "max_priority_fee_per_gas"
> & Partial<Pick<PaymentIntent, "gas_limit" | "max_fee_per_gas" | "max_priority_fee_per_gas">>;

export interface VaultOperationRequest {
  chain_id: number;
  target: number[];
  value: string;
  calldata: number[];
  allowance_amount: string;
  reference: string;
  gas_limit: string;
  max_fee_per_gas: string;
  max_priority_fee_per_gas: string;
}

/**
 * A token the call's target may take, for this call only (a swap's input). With sponsored gas
 * (EIP-7702) the wallet runs approve(target, amount), the call and approve(target, 0) as one
 * transaction: no approval is left behind.
 */
export interface TokenApproval {
  token: number[];
  amount: string;
}

export interface AgentGasQuote {
  gas: {
    gasLimit: string;
    maxFeePerGas: string;
    maxPriorityFeePerGas: string;
    sufficientBalance: boolean;
  };
  warnings: string[];
}

export interface PreparedOperation {
  op_id: number[];
  state: string;
  [key: string]: unknown;
}




export interface InvoiceContext {
  text?: string;
  claimedRecipient?: Hex;
}

export interface VaultGateway {
  /** `role`: the role to act under (Zodiac's execTransactionWithRole); default the gateway's. */
  prepare(intent: PaymentIntent, role?: string): Promise<PreparedOperation>;
  /** Any call the role allows (not only a token transfer). */
  prepareRequest?(request: VaultOperationRequest, approval?: TokenApproval, role?: string): Promise<PreparedOperation>;
  authorize(opId: number[]): Promise<string>;
  cancelNonce(opId: number[]): Promise<string>;
  /** Release a prepared operation `pay` refused, so the wallet is free again. */
  cancelPrepared?(opId: number[]): Promise<string>;
}

export interface AgentApiGateway {
  preflightInvoice?(request: VaultOperationRequest, invoice?: InvoiceContext): Promise<void>;
  gasQuote(input: Pick<PaymentIntent, "token" | "recipient" | "amount">, role?: string): Promise<AgentGasQuote>;
  /** The API's checks before a payment (invoice, reused reference, supplier). Advisory: the vault decides. */
  checkPayment(opId: number[], invoice?: InvoiceContext): Promise<{ status: number; body: Record<string, unknown> }>;
  recordAuthorization(opId: number[], nearTransactionHash: string): Promise<Record<string, unknown>>;
  recordCancellation(opId: number[], nearTransactionHash: string): Promise<Record<string, unknown>>;
  status(opId: number[]): Promise<Record<string, unknown>>;
  /** Dry run: the vault's verdict, then the API's checks. Nothing is reserved. */
  check?(request: VaultOperationRequest, role?: string): Promise<OperationCheckResult>;
  /** Tells the API about an operation signed on chain without it, so the relayer sends it now. */
  announce?(opId: number[]): Promise<void>;
  /** Tells the API this agent just acted on its vault without it, so the vault is read now. */
  wake?(): Promise<void>;
  /** Before a heavy call the agent signs itself: the API tops its NEAR for gas up, and answers once done. */
  gas?(): Promise<void>;
  /** Asks Euthyna's tank for the SOL the company's Solana wallet needs to pay a transfer's fee. */
  solanaFuel?(): Promise<{ status: string; signature?: string }>;
  /** The agent's role, what is left of its budgets, and the recipients `pay` accepts. */
  mandate?(): Promise<Record<string, unknown>>;
  /** The bridge call that sends `amountWei` of revenue to the company's shareholders. */
  shareRevenue?(amountWei: string): Promise<ShareRevenueOperation>;
}

/** ETH to the company's shares contract on NEAR, through the Omni Bridge. */
export interface ShareRevenueOperation {
  chainId: number;
  to: Hex;
  data: Hex;
  value: string;
  allowanceAmount: string;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  recipient: string;
  bridgeFee: string;
  sharesAccountId: string;
}

export interface OperationCheckResult {
  allowed: boolean;
  /** "vault" (on-chain rule) or "api" (the API's checks: suppliers, reused reference). */
  refusedBy: "vault" | "api" | null;
  reason: string | null;
  explanation: string | null;
  requires_delay: boolean;
  requires_cosign: boolean;
  wallet_busy?: boolean;
  /** The role the answer is for: the one to prepare under. */
  role?: string | null;
}

/** An operation id as the API writes it in a path: 64 lowercase hex characters. */
function operationPathId(opId: number[]): string {
  return operationIdHex(opId).slice(2).toLowerCase();
}

/** Any call from the company wallet; `allowanceAmount` is the budget it consumes. */
export interface CallRequest {
  chainId: number;
  to: Hex;
  value?: string;
  data?: Hex;
  reference: string;
  allowanceAmount?: string;
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === "number");
}

export function operationIdHex(opId: number[]): Hex {
  if (opId.length !== 32) throw new Error("operation id must contain 32 bytes");
  return bytesToHex(Uint8Array.from(opId));
}

export function operationIdBytes(opId: Hex): number[] {
  if (!/^0x[0-9a-fA-F]{64}$/.test(opId)) throw new Error("operation id must be 32-byte hex");
  return Array.from(hexToBytes(opId));
}

export function evmAddressBytes(address: Hex): number[] {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("EVM address must contain 20 bytes");
  return Array.from(hexToBytes(address));
}
export function callRequestBody(request: VaultOperationRequest) {
  return {
    kind: "call" as const,
    network: `eip155:${request.chain_id}`,
    to: bytesToHex(Uint8Array.from(request.target)),
    data: bytesToHex(Uint8Array.from(request.calldata)),
    value: request.value,
    allowance_amount: request.allowance_amount,
    reference: request.reference,
    gas_limit: request.gas_limit,
    max_fee_per_gas: request.max_fee_per_gas,
    max_priority_fee_per_gas: request.max_priority_fee_per_gas,
  };
}

const invoiceBody = (invoice?: InvoiceContext) =>
  invoice ? { invoice: { ...(invoice.text !== undefined ? { text: invoice.text } : {}), ...(invoice.claimedRecipient ? { claimed_recipient: invoice.claimedRecipient } : {}) } } : {};

/** The API's error (`{ error: { code, message } }`) as a sentence. */
function apiError(body: Record<string, unknown>, fallback: string): string {
  const error = body.error as { code?: string; message?: string } | string | undefined;
  if (error && typeof error === "object") return String(error.message ?? error.code ?? fallback);
  return String(body.message ?? error ?? fallback);
}

export class HttpAgentApi implements AgentApiGateway {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async preflightInvoice(request: VaultOperationRequest, invoice?: InvoiceContext): Promise<void> {
    let response: { status: number; body: Record<string, unknown> };
    try { response = await this.request("/v1/operations/check", { method: "POST", body: JSON.stringify({ ...callRequestBody(request), ...invoiceBody(invoice), advisory_only: true }), signal: AbortSignal.timeout(5_000) }); }
    catch { return; }
    if (response.status === 200 && response.body.allowed === false) throw new Error(`Invoice refused: ${String(response.body.reason)}`);
  }

  /** Submits the operation the agent prepared: 200 once the API's checks pass, else its refusal. */
  async checkPayment(opId: number[], invoice?: InvoiceContext): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await this.request("/v1/operations", {
      method: "POST",
      body: JSON.stringify({ operation_id: operationPathId(opId), ...invoiceBody(invoice) }),
    });
    if (response.status === 202) return { status: 200, body: response.body };
    const error = response.body.error as { code?: string; message?: string; details?: { reasons?: string[] } } | undefined;
    return { status: response.status, body: { error: error?.code ?? "payment_refused", message: error?.message ?? "payment refused", ...(error?.details?.reasons ? { reasons: error.details.reasons } : {}) } };
  }

  async gasQuote(input: Pick<PaymentIntent, "token" | "recipient" | "amount">, role?: string): Promise<AgentGasQuote> {
    const result = await this.request("/v1/operations/gas-quote", {
      method: "POST",
      body: JSON.stringify({
        token: bytesToHex(Uint8Array.from(input.token)),
        recipient: bytesToHex(Uint8Array.from(input.recipient)),
        amount: input.amount,
        ...(role ? { role } : {}),
      }),
    });
    if (result.status !== 200) throw new Error(String(result.body.message ?? result.body.error ?? "gas quote failed"));
    const gas = result.body.gas;
    if (!gas || typeof gas !== "object") throw new Error("gas quote response is missing gas fields");
    const warnings = Array.isArray(result.body.warnings)
      ? result.body.warnings.filter((warning): warning is string => typeof warning === "string")
      : [];
    if (
      !("gasLimit" in gas) ||
      !("maxFeePerGas" in gas) ||
      !("maxPriorityFeePerGas" in gas) ||
      !("sufficientBalance" in gas)
    ) {
      throw new Error("gas quote response is incomplete");
    }
    return {
      gas: {
        gasLimit: String(gas.gasLimit),
        maxFeePerGas: String(gas.maxFeePerGas),
        maxPriorityFeePerGas: String(gas.maxPriorityFeePerGas),
        sufficientBalance: gas.sufficientBalance === true,
      },
      warnings,
    };
  }

  async wake(): Promise<void> {
    await this.request("/v1/agent/wake", { method: "POST", body: "{}", signal: AbortSignal.timeout(5_000) });
  }

  async gas(): Promise<void> {
    await this.request("/v1/agent/gas", { method: "POST", body: "{}", signal: AbortSignal.timeout(20_000) });
  }

  /** Has the relayer send a signed delegate and pay its gas; null when it does not (off, quota): the agent sends it. */
  async relay(signedDelegate: string): Promise<RelayOutcome | null> {
    const response = await this.request("/v1/agent/relay", { method: "POST", body: JSON.stringify({ signedDelegate }), signal: AbortSignal.timeout(90_000) });
    if (response.status === 200 && response.body.outcome) return response.body.outcome as RelayOutcome;
    if (response.status === 503 || response.status === 429 || response.status === 404) return null;
    throw new Error(`relay refused: ${String(response.body.error ?? response.status)} ${String(response.body.message ?? "")}`.trim());
  }

  async solanaFuel(): Promise<{ status: string; signature?: string }> {
    const response = await this.request("/v1/agent/solana/fuel", { method: "POST", body: "{}", signal: AbortSignal.timeout(30_000) });
    return { status: String(response.body.status ?? response.status), ...(typeof response.body.signature === "string" ? { signature: response.body.signature } : {}) };
  }

  async announce(opId: number[]): Promise<void> {
    const response = await this.request(`/v1/operations/${operationIdHex(opId)}/announce`, { method: "POST", body: "{}", signal: AbortSignal.timeout(10_000) });
    if (response.status >= 300) throw new Error(`announce refused: ${String(response.body.error ?? response.status)}`);
  }

  async recordAuthorization(opId: number[], nearTransactionHash: string): Promise<Record<string, unknown>> {
    const result = await this.request(`/v1/operations/${operationPathId(opId)}/authorization`, {
      method: "PUT",
      body: JSON.stringify({ transaction: nearTransactionHash }),
    });
    if (result.status !== 200) throw new Error(apiError(result.body, "authorization registration failed"));
    return result.body;
  }

  async recordCancellation(opId: number[], nearTransactionHash: string): Promise<Record<string, unknown>> {
    const result = await this.request(`/v1/operations/${operationPathId(opId)}/cancellation`, {
      method: "PUT",
      body: JSON.stringify({ transaction: nearTransactionHash }),
    });
    if (result.status !== 200 && result.status !== 202) throw new Error(apiError(result.body, "cancellation registration failed"));
    return result.body;
  }

  async status(opId: number[]): Promise<Record<string, unknown>> {
    const result = await this.request(`/v1/operations/${operationPathId(opId)}`, { method: "GET" });
    if (result.status !== 200) throw new Error(apiError(result.body, "status lookup failed"));
    return result.body;
  }

  async check(request: VaultOperationRequest, role?: string): Promise<OperationCheckResult> {
    const result = await this.request("/v1/operations/check", { method: "POST", body: JSON.stringify({ ...callRequestBody(request), ...(role ? { role } : {}) }) });
    if (result.status !== 200) throw new Error(apiError(result.body, "check failed"));
    const body = result.body;
    return {
      allowed: body.allowed === true,
      refusedBy: body.refused_by === "vault" || body.refused_by === "api" ? body.refused_by : null,
      reason: typeof body.reason === "string" ? body.reason : null,
      explanation: typeof body.explanation === "string" ? body.explanation : null,
      requires_delay: body.requires_delay === true,
      requires_cosign: body.requires_cosign === true,
      wallet_busy: body.wallet_busy === true,
      role: typeof body.role === "string" ? body.role : null,
    };
  }

  async mandate(): Promise<Record<string, unknown>> {
    const result = await this.request("/v1/agent/mandate", { method: "GET" });
    if (result.status !== 200) throw new Error(String(result.body.message ?? result.body.error ?? "mandate lookup failed"));
    return result.body;
  }

  async shareRevenue(amountWei: string): Promise<ShareRevenueOperation> {
    const result = await this.request(`/v1/agent/share-revenue?amountWei=${encodeURIComponent(amountWei)}`, { method: "GET" });
    if (result.status !== 200) throw new Error(String(result.body.message ?? result.body.error ?? "revenue transfer could not be prepared"));
    return result.body as unknown as ShareRevenueOperation;
  }


  protected async request(path: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await this.fetcher(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        ...(init.headers ?? {}),
      },
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { status: response.status, body };
  }
}

/**
 * The agent API through euthyna-signer: the signer holds the agent's API key
 * and forwards only the agent endpoints, so this process has no secret.
 */
export class SignerAgentApi extends HttpAgentApi {
  constructor(private readonly socket: SignerSocket, private readonly agentAccountId: string) {
    super("", "");
  }

  protected override async request(path: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) as unknown : undefined;
    const reply = await this.socket.call({ op: "api", agent: this.agentAccountId, method, path, ...(body === undefined ? {} : { body }) });
    return { status: Number(reply.status), body: (reply.body ?? {}) as Record<string, unknown> };
  }
}

export interface AgentKeyFile {
  networkId: string;
  accountId: string;
  publicKey: string;
  privateKey: string;
}

export class FileAgentKeyStore {
  constructor(readonly path: string) {}

  async loadOrCreate(networkId: string, accountId: string): Promise<AgentKeyFile> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as AgentKeyFile;
      if (parsed.networkId !== networkId || parsed.accountId !== accountId) {
        throw new Error("stored agent key belongs to another network or account");
      }
      const keyPair = KeyPair.fromString(parsed.privateKey as `ed25519:${string}`);
      if (keyPair.getPublicKey().toString() !== parsed.publicKey) {
        throw new Error("stored agent public/private key mismatch");
      }
      await chmod(this.path, 0o600);
      return parsed;
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
    }
    const keyPair = KeyPair.fromRandom("ed25519");
    const created: AgentKeyFile = {
      networkId,
      accountId,
      publicKey: keyPair.getPublicKey().toString(),
      privateKey: keyPair.toString(),
    };
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(created)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
    await chmod(this.path, 0o600);
    return created;
  }
}

export interface AgentNearAccount {
  functionCall(input: {
    contractId: string;
    methodName: string;
    args: Record<string, unknown>;
    gas: string;
    attachedDeposit: string;
  }): Promise<{ transaction_outcome: { id: string } }>;
}

const erc20TransferAbi = [{
  type: "function",
  name: "transfer",
  stateMutability: "nonpayable",
  inputs: [
    { name: "recipient", type: "address" },
    { name: "amount", type: "uint256" },
  ],
  outputs: [{ type: "bool" }],
}] as const;

export function vaultPaymentRequest(
  intent: PaymentIntent,
  chainId: number,
): VaultOperationRequest {
  const token = getAddress(bytesToHex(Uint8Array.from(intent.token)));
  const recipient = getAddress(bytesToHex(Uint8Array.from(intent.recipient)));
  const calldata = encodeFunctionData({
    abi: erc20TransferAbi,
    functionName: "transfer",
    args: [recipient, BigInt(intent.amount)],
  });
  return {
    chain_id: chainId,
    target: evmAddressBytes(token),
    value: "0",
    calldata: Array.from(hexToBytes(calldata)),
    allowance_amount: intent.amount,
    reference: intent.reference,
    gas_limit: intent.gas_limit,
    max_fee_per_gas: intent.max_fee_per_gas,
    max_priority_fee_per_gas: intent.max_priority_fee_per_gas,
  };
}

export function decodeNearSuccessValue(outcome: unknown): unknown {
  if (!outcome || typeof outcome !== "object" || !("status" in outcome)) return null;
  const status = outcome.status;
  if (!status || typeof status !== "object" || !("SuccessValue" in status) || typeof status.SuccessValue !== "string") {
    return null;
  }
  const decoded = Buffer.from(status.SuccessValue, "base64").toString("utf8");
  return decoded ? JSON.parse(decoded) : null;
}

export class NearVaultGateway implements VaultGateway {
  private constructor(
    private readonly account: Account,
    private readonly vaultAccountId: string,
    private readonly role: string,
    private readonly chainId: number,
    /** With a key file and the agent API: calls relayed (NEP-366), Euthyna pays the gas. */
    private readonly relayed?: { keyPair: DelegateKey; rpcUrl: string; relay: DelegateRelay },
  ) {}

  static async connect(input: {
    networkId: string;
    rpcUrl: string;
    accountId: string;
    vaultAccountId: string;
    role: string;
    chainId: number;
    relay?: DelegateRelay | undefined;
  } & ({ privateKey: string; signer?: undefined } | { signer: Signer; privateKey?: undefined })): Promise<NearVaultGateway> {
    // With a signer the key lives in euthyna-signer and this process only gets signatures.
    const account = new Account(input.accountId, input.rpcUrl, input.signer ?? (input.privateKey as KeyPairString));
    return new NearVaultGateway(
      account,
      input.vaultAccountId,
      input.role,
      input.chainId,
      input.relay && input.privateKey
        ? { keyPair: KeyPair.fromString(input.privateKey as KeyPairString), rpcUrl: input.rpcUrl, relay: input.relay }
        : undefined,
    );
  }

  async prepare(intent: PaymentIntent, role?: string): Promise<PreparedOperation> {
    return this.prepareRequest(vaultPaymentRequest(intent, this.chainId), undefined, role);
  }

  async prepareRequest(request: VaultOperationRequest, approval?: TokenApproval, role = this.role): Promise<PreparedOperation> {
    const outcome = approval
      ? await this.call("prepare_with_approval", { role, request, approval }, AGENT_GAS.prepareWithApproval)
      : await this.call("prepare", { role, request }, AGENT_GAS.prepare);
    const operation = decodeNearSuccessValue(outcome);
    if (
      !operation ||
      typeof operation !== "object" ||
      !("op_id" in operation) ||
      !isNumberArray(operation.op_id) ||
      !("state" in operation) ||
      typeof operation.state !== "string"
    ) {
      throw new Error("the vault's prepare returned no operation");
    }
    return { ...operation, op_id: operation.op_id, state: operation.state };
  }

  async authorize(opId: number[]): Promise<string> {
    const outcome = await this.call("authorize", { op_id: opId }, AGENT_GAS.authorize);
    return outcome.transaction_outcome.id;
  }

  async cancelPrepared(opId: number[]): Promise<string> {
    const outcome = await this.call("cancel_prepared", { op_id: opId }, AGENT_GAS.prepare);
    return outcome.transaction_outcome.id;
  }

  async cancelNonce(opId: number[]): Promise<string> {
    const outcome = await this.call("cancel_nonce", {
      op_id: opId,
    }, AGENT_GAS.authorize);
    return outcome.transaction_outcome.id;
  }

  async renounceRole(): Promise<string> {
    const outcome = await this.call("renounce_role", { role: this.role }, AGENT_GAS.prepare);
    return outcome.transaction_outcome.id;
  }

  async view<T>(methodName: string, args: Record<string, unknown> = {}): Promise<T> {
    return this.account.provider.callFunction({ contractId: this.vaultAccountId, method: methodName, args, blockQuery: { finality: "optimistic" } }) as Promise<T>;
  }
  async action(methodName: string, args: Record<string, unknown>, gas = "70000000000000"): Promise<string> {
    const result = await this.call(methodName, args, gas);
    return result.transaction_outcome.id;
  }

  /** The call and every receipt's logs: the vault logs the id of the operation it opened. */
  async actionLogs(methodName: string, args: Record<string, unknown>, gas = "70000000000000"): Promise<{ hash: string; logs: string[]; failure: string | null }> {
    const result = await this.call(methodName, args, gas) as unknown as { transaction_outcome: { id: string }; receipts_outcome: Array<{ outcome: { logs: string[]; status: unknown } }> };
    const failed = result.receipts_outcome.map((receipt) => receipt.outcome.status as { Failure?: unknown }).find((status) => status && typeof status === "object" && "Failure" in status);
    return { hash: result.transaction_outcome.id, logs: result.receipts_outcome.flatMap((receipt) => receipt.outcome.logs), failure: failed ? JSON.stringify(failed.Failure).slice(0, 300) : null };
  }
  identity() { return { member: this.account.accountId, role: this.role, chain_id: this.chainId }; }

  private async call(methodName: string, args: Record<string, unknown>, gas: string) {
    if (this.relayed) {
      const outcome = await relayedCall({
        ...this.relayed, senderId: this.account.accountId, receiverId: this.vaultAccountId, methodName, args, gas: BigInt(gas),
      });
      if (outcome) return outcome as unknown as Awaited<ReturnType<Account["signAndSendTransaction"]>>;
    }
    return this.account.signAndSendTransaction({
      receiverId: this.vaultAccountId,
      actions: [actions.functionCall(methodName, args, BigInt(gas), 0n)],
      waitUntil: "FINAL",
    });
  }
}


export { OnchainAgentClient, publicRpc, heldStatus, type HeldStatus } from "./onchain.js";
export { relayedCall, callOutcome, type DelegateKey, type DelegateRelay, type RelayOutcome } from "./meta-tx.js";
export * from "./solana.js";
export * from "./bitcoin.js";
export * from "./psbt.js";
export * from "./vault-types.js";
