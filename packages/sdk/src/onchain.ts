import { base58Encode, broadcast, latestBlockhash, SOLANA_DEVNET, signatureStatus, solanaAddress, solanaAsset, solanaHoldings, solanaRpc, solanaShortfall, solanaTokenOf, type SolanaProfile, token2022Decimals } from "./solana.js";
import { BitcoinFundsError, layOut, type BitcoinApi } from "./bitcoin.js";
import { bytesToHex, encodeFunctionData, erc20Abi, getAddress, hexToBytes, type Hex } from "viem";
import { NEAR_TESTNET_TOKENS, Operator, type BankConfig, type BankPayout, type BankPermission, type SealedBeneficiary } from "./roles.js";
import { omniRolesPaymentRequest, operationIdBytes, operationIdHex, type NearVaultGateway, type PaymentRequest, type InvoiceContext, type CallRequest, type OperationCheckResult } from "./index.js";

export interface DirectVault {
  identity(): { member: string; role: string; chain_id: number };
  prepareRequest: NearVaultGateway["prepareRequest"];
  authorize: NearVaultGateway["authorize"];
  cancelNonce: NearVaultGateway["cancelNonce"];
  view<T>(method: string, args?: Record<string, unknown>): Promise<T>;
  action(method: string, args: Record<string, unknown>, gas?: string): Promise<string>;
  /** The call and the logs of every receipt it made: how an operation's id is read. */
  actionLogs?(method: string, args: Record<string, unknown>, gas?: string): Promise<{ hash: string; logs: string[]; failure: string | null }>;
}
export interface DirectOperation extends Record<string, unknown> {
  state: string; signed_transaction: number[] | null;
  cancellation: { signed_transaction: number[] | null } | null;
  possibly_signed_at_ns: string | null;
}
export type Rpc = <T>(method: string, params: unknown[]) => Promise<T>;
type NearPermissionView = { token: string; receivers: string[]; allowance: number[]; min_per_transfer: string; max_per_transfer: string };
type NearOperationView = { op_id: number[]; state: string; created_at_ns: string; request: { token: string; receiver_id: string; amount: string; memo: string | null; reference: string } };
/** `execute` of a NEAR transfer: 30 Tgas for ft_transfer, 10 for the callback, 10 for itself, plus margin. */
const NEAR_TRANSFER_GAS = "100000000000000";
/** OutLayer run (120 Tgas) + callback (40) + the vault's own checks. */
const BANK_PAYOUT_GAS = "200000000000000";
type BitcoinOperationView = { op_id: number[]; sequence: number; dropped: boolean };
type BitcoinTransactionView = { state: string; inputs: unknown[]; fee: string; signatures: Array<string | null>; asked_at_ns: string[]; signed_transaction: string | null; txid: string | null };
type SolanaOperationView = { op_id: number[]; state: string; signature: number[] | null; signed_transaction: number[] | null };
/** An operation its role holds (vault version 13): waiting for a co-signer and/or a delay. */
type HeldView = { needs_cosign: boolean; cosigned_by: string | null; release_after_ns: string; expires_at_ns: string };
/** What an agent is told of a held operation: nothing is signed until the role lets it start. */
export type HeldStatus = { state: "held"; waitingFor: Array<"co-signature" | "delay">; releaseAfter: string; expiresAt: string; cosignedBy: string | null };
const isoOfNs = (ns: string) => new Date(Number(BigInt(ns) / 1_000_000n)).toISOString();
export function heldStatus(hold: HeldView, nowMs = Date.now()): HeldStatus {
  const waitingFor: HeldStatus["waitingFor"] = [];
  if (hold.needs_cosign && !hold.cosigned_by) waitingFor.push("co-signature");
  if (BigInt(hold.release_after_ns) > BigInt(nowMs) * 1_000_000n) waitingFor.push("delay");
  return { state: "held", waitingFor, releaseAfter: isoOfNs(hold.release_after_ns), expiresAt: isoOfNs(hold.expires_at_ns), cosignedBy: hold.cosigned_by };
}
export function publicRpc(url: string): Rpc {
  return async <T>(method: string, params: unknown[]): Promise<T> => {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`EVM RPC HTTP ${response.status}`);
    const body = await response.json() as { result: T; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return body.result;
  };
}
const TRANSFER_SELECTOR = "a9059cbb";
/**
 * Who each ERC-20 transfer permission may pay: the addresses the role names itself (EqualTo on the recipient), and
 * whether it also accepts the vault's on-chain "suppliers" list. A role voted with one supplier names it inline, so
 * `suppliers` alone can be empty.
 */
function payeesOf(config: unknown) {
  const permissions = (config as { config?: { permissions?: Array<{ chain_id: number; target: number[]; selector: number[]; conditions: Array<{ operator: number; compValue: Hex }> }> } } | null)?.config?.permissions ?? [];
  return permissions
    .filter((permission) => bytesToHex(Uint8Array.from(permission.selector)).slice(2) === TRANSFER_SELECTOR)
    .map((permission) => ({
      chainId: permission.chain_id,
      token: getAddress(bytesToHex(Uint8Array.from(permission.target))),
      recipients: permission.conditions
        .filter((condition) => condition.operator === Operator.EqualTo && /^0x0{24}[0-9a-fA-F]{40}$/.test(condition.compValue))
        .map((condition) => getAddress(`0x${condition.compValue.slice(26)}`)),
      anySupplier: permission.conditions.some((condition) => condition.operator === Operator.InAddressList && condition.compValue.toLowerCase() === bytesToHex(new TextEncoder().encode("suppliers"))),
    }));
}

/** Direct NEAR authorization, public RPC broadcast and MPC settlement. No API credentials. */
/** The kinds `get_agent_operation` tags its answer with. */
export type AgentOperationKind = "Evm" | "Near" | "NearCall" | "Solana" | "SolanaProgram" | "Hyperliquid" | "TypedData" | "Bitcoin" | "Bank";

export class OnchainAgentClient {
  /** The hold on an operation, if its role holds it (vault version 13); null otherwise or before. */
  async held(opId: number[]): Promise<HeldStatus | null> {
    const hold = await this.vault.view<HeldView | null>("get_held_operation", { op_id: opId }).catch((error: unknown) => {
      if (/MethodNotFound|MethodResolveError/.test(String(error))) return null;
      throw error;
    });
    return hold ? heldStatus(hold) : null;
  }

  /** Calls the vault and reads the operation id it logged under `event`, and whether its role holds it. */
  private async opened(method: string, args: Record<string, unknown>, gas: string, event: string): Promise<{ hash: string; opId: number[]; held: HeldStatus | null }> {
    if (!this.vault.actionLogs) throw new Error(`${method} needs a vault gateway that returns logs (NearVaultGateway)`);
    const { hash, logs, failure } = await this.vault.actionLogs(method, args, gas);
    const hex = logs.map((log) => new RegExp(`^${event}:([0-9a-f]{64})`).exec(log)?.[1]).find(Boolean);
    if (!hex) throw new Error(`${method}: the vault opened no operation${failure ? `: ${failure}` : ""}`);
    const opId = Array.from(hexToBytes(`0x${hex}`));
    const heldLogged = logs.some((log) => log.startsWith(`OMNIROLES_OPERATION_HELD:${hex}`));
    return { hash, opId, held: heldLogged ? await this.waitHeld(opId) : null };
  }

  /** Views read final blocks: a hold just logged shows a few seconds later. */
  private async waitHeld(opId: number[]): Promise<HeldStatus> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const held = await this.held(opId);
      if (held) return held;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return { state: "held", waitingFor: [], releaseAfter: "", expiresAt: "", cosignedBy: null };
  }

  /**
   * An agent's operation of one kind, by its id or by the role and reference it was started with
   * (vault version 23: one view for every chain, its answer tagged by kind).
   */
  private async agentOperation<T>(kind: AgentOperationKind, args: { op_id: number[] } | { role: string; reference: string }): Promise<T | null> {
    const found = await this.vault.view<Partial<Record<AgentOperationKind, T>> | null>("op_id" in args ? "get_agent_operation" : "get_agent_operation_by_reference", args);
    return found?.[kind] ?? null;
  }

  private async poll<T>(read: () => Promise<T | null>, done: (value: T) => boolean, attempts = 40): Promise<T | null> {
    let value: T | null = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      value = await read().catch(() => null);
      if (value && done(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return value;
  }

  /**
   * An EIP-712 message for a dApp (a Permit2 \`PermitSingle\` or a CoW \`Order\`), signed by the
   * account's EVM address under the role (vault version 12). Held when above its role's thresholds.
   */
  async signTypedData(raw: unknown, reference: string) {
    const { role, member } = this.vault.identity();
    const { vaultTypedIntent } = await import("./typed-data.js");
    const request = { intent: vaultTypedIntent(raw), reference };
    const check = await this.agentCheck({ role, member, request: { TypedData: request } });
    if (!check.allowed) return { outcome: "refused" as const, reason: check.reason, refusedBy: "vault" as const };
    const { hash, opId, held } = await this.opened("execute", { role, request: { TypedData: request } }, "150000000000000", "OMNIROLES_TYPED_DATA_OPERATION");
    const id = bytesToHex(Uint8Array.from(opId));
    if (held) return { outcome: "held" as const, opId: id, nearTransactionHash: hash, ...held };
    return { outcome: "sent" as const, opId: id, nearTransactionHash: hash, ...(await this.typedDataStatus(id)) };
  }

  /** Where an EIP-712 signature stands: held, signed (with \`r ‖ s ‖ v\` as wallets return it) or waiting for MPC. */
  async typedDataStatus(opId: Hex): Promise<{ state: string; signature?: Hex } & Partial<Omit<HeldStatus, "state">>> {
    const id = Array.from(hexToBytes(opId));
    const held = await this.held(id);
    if (held) return held;
    type Signed = { signature: { r: number[]; s: number[]; v: number } | null };
    const op = await this.poll(() => this.agentOperation<Signed>("TypedData", { op_id: id }), (value) => Boolean(value.signature));
    if (!op?.signature) return { state: op ? "signing" : "unknown" };
    return { state: "signed", signature: bytesToHex(Uint8Array.from([...op.signature.r, ...op.signature.s, op.signature.v])) };
  }

  /** A function call from the vault's NEAR account to a contract the role lists. Held above its thresholds. */
  async nearCall(input: { contract: string; method: string; args: Record<string, unknown>; deposit?: string; gasTgas: number; reference: string }) {
    const { role, member } = this.vault.identity();
    const request = { contract: input.contract, method: input.method, args: JSON.stringify(input.args), deposit: input.deposit ?? "0", gas_tgas: input.gasTgas, reference: input.reference };
    const check = await this.agentCheck({ role, member, request: { NearCall: request } });
    if (!check.allowed) return { outcome: "refused" as const, reason: check.reason, refusedBy: "vault" as const };
    const gas = String(BigInt(input.gasTgas + 60) * 10n ** 12n);
    const { hash, opId, held } = await this.opened("execute", { role, request: { NearCall: request } }, gas, "OMNIROLES_NEAR_CALL");
    const id = bytesToHex(Uint8Array.from(opId));
    if (held) return { outcome: "held" as const, opId: id, nearTransactionHash: hash, ...held };
    return { outcome: "sent" as const, opId: id, nearTransactionHash: hash, ...(await this.nearCallStatus(id)) };
  }

  async nearCallStatus(opId: Hex): Promise<{ state: string } & Partial<Omit<HeldStatus, "state">>> {
    const id = Array.from(hexToBytes(opId));
    const held = await this.held(id);
    if (held) return held;
    const op = await this.poll(() => this.agentOperation<{ state: string }>("NearCall", { op_id: id }), (value) => value.state !== "Pending", 10);
    return { state: op?.state ?? "unknown" };
  }

  /**
   * Instructions to Solana programs the role lists, from the account's Solana address: the vault
   * builds the message and MPC signs it; \`send\` broadcasts it. Held above its thresholds (released
   * later with a fresh blockhash).
   */
  async solanaProgram(input: { instructions: unknown[]; reference: string; send?: boolean }, profile: SolanaProfile = SOLANA_DEVNET) {
    const { role, member } = this.vault.identity();
    const rpc = solanaRpc(profile.rpcUrl);
    const request = { instructions: input.instructions, recent_blockhash: await latestBlockhash(rpc), reference: input.reference };
    const check = await this.agentCheck({ role, member, request: { SolanaProgram: request } });
    if (!check.allowed) return { outcome: "refused" as const, reason: check.reason, refusedBy: "vault" as const };
    const { hash, opId, held } = await this.opened("execute", { role, request: { SolanaProgram: request } }, "150000000000000", "OMNIROLES_SOLANA_PROGRAM_OPERATION");
    const id = bytesToHex(Uint8Array.from(opId));
    if (held) return { outcome: "held" as const, opId: id, nearTransactionHash: hash, ...held };
    return { outcome: "sent" as const, opId: id, nearTransactionHash: hash, ...(await this.solanaProgramStatus(id, input.send ? profile : null)) };
  }

  async solanaProgramStatus(opId: Hex, sendWith: SolanaProfile | null = null): Promise<{ state: string; signature?: string; signedTransaction?: string } & Partial<Omit<HeldStatus, "state">>> {
    const id = Array.from(hexToBytes(opId));
    const held = await this.held(id);
    if (held) return held;
    type Op = { state: string; signature: number[] | null; signed_transaction: number[] | null };
    const op = await this.poll(() => this.agentOperation<Op>("SolanaProgram", { op_id: id }), (value) => Boolean(value.signed_transaction));
    if (!op?.signed_transaction || !op.signature) return { state: op?.state ?? "unknown" };
    const signedTransaction = Buffer.from(op.signed_transaction).toString("base64");
    if (sendWith) await broadcast(solanaRpc(sendWith.rpcUrl), op.signed_transaction).catch(() => undefined);
    return { state: op.state, signature: base58Encode(op.signature), signedTransaction };
  }

  /** A Hyperliquid action (\`order\`, \`cancel\`…) the role allows, signed by the account's EVM key. Held above its thresholds. */
  async hyperliquid(input: { action: Record<string, unknown>; nonce: number; reference: string }) {
    const { role, member } = this.vault.identity();
    const request = { action: JSON.stringify(input.action), nonce: String(input.nonce), reference: input.reference };
    const check = await this.agentCheck({ role, member, request: { Hyperliquid: request } });
    if (!check.allowed) return { outcome: "refused" as const, reason: check.reason, refusedBy: "vault" as const };
    const { hash, opId, held } = await this.opened("execute", { role, request: { Hyperliquid: request } }, "150000000000000", "OMNIROLES_HYPERLIQUID_OPERATION");
    const id = bytesToHex(Uint8Array.from(opId));
    if (held) return { outcome: "held" as const, opId: id, nearTransactionHash: hash, ...held };
    return { outcome: "sent" as const, opId: id, nearTransactionHash: hash, ...(await this.hyperliquidStatus(id)) };
  }

  async hyperliquidStatus(opId: Hex): Promise<{ state: string; signature?: { r: Hex; s: Hex; v: number }; action?: string } & Partial<Omit<HeldStatus, "state">>> {
    const id = Array.from(hexToBytes(opId));
    const held = await this.held(id);
    if (held) return held;
    type Op = { action: string; signature: { r: number[]; s: number[]; v: number } | null };
    const op = await this.poll(() => this.agentOperation<Op>("Hyperliquid", { op_id: id }), (value) => Boolean(value.signature));
    if (!op?.signature) return { state: op ? "signing" : "unknown" };
    return { state: "signed", action: op.action, signature: { r: bytesToHex(Uint8Array.from(op.signature.r)), s: bytesToHex(Uint8Array.from(op.signature.s)), v: op.signature.v } };
  }

  constructor(private readonly vault: DirectVault, private readonly rpc: Rpc, private readonly advisory?: { preflightInvoice: (request: import("./index.js").OmniRolesOperationRequest, invoice?: InvoiceContext) => Promise<void>; check?: (request: import("./index.js").OmniRolesOperationRequest) => Promise<OperationCheckResult>; shareRevenue?: (amountWei: string) => Promise<import("./index.js").ShareRevenueOperation>; announce?: (opId: number[]) => Promise<void>; wake?: () => Promise<void>; solanaFuel?: () => Promise<{ status: string; signature?: string }> }) {}

  /**
   * The vault's `check` (version 22): what it would answer `execute`, without changing anything.
   * A vault before 22 has no `check`: its role refuses, with the reason.
   */
  private async agentCheck(args: { role: string; member: string; request: Record<string, unknown> }): Promise<{ allowed: boolean; reason: string | null }> {
    return this.vault.view<{ allowed: boolean; reason: string | null }>("check", args).catch((error: unknown) => {
      if (/MethodNotFound|MethodResolveError/.test(String(error))) return { allowed: false, reason: "the vault predates version 22 (upgrade by vote)" };
      throw error;
    });
  }
  /**
   * This agent just acted on its vault without the API. When it has an API key, it says so: the
   * company's background jobs read the vault now instead of on their next round. Best effort.
   */
  private wake(): void {
    void this.advisory?.wake?.().catch(() => undefined);
  }
  private readonly announced = new Set<string>();
  async mandate(): Promise<Record<string, unknown>> {
    const { role, chain_id, member } = this.vault.identity();
    const [config, membership, suppliers, wallet, solanaWallet, solanaPermissions, nearPermissions, bankPermission, bankBeneficiaries, bankConfig] = await Promise.all([
      this.vault.view("get_role", { role }), this.vault.view("get_membership", { role, member }),
      this.vault.view("get_address_list", { list: "suppliers" }), this.vault.view("get_wallet", { chain_id }),
      // Vaults older than the Solana version do not have these views.
      this.vault.view<{ address: number[] | null } | null>("get_solana_wallet").catch(() => null),
      this.vault.view<Array<{ asset: unknown; recipients: number[][]; allowance: number[] }>>("get_solana_permissions", { role }).catch(() => []),
      // Vaults older than the NEAR-transfer version do not have this view.
      this.vault.view<NearPermissionView[]>("get_near_permissions", { role }).catch(() => []),
      // Vaults older than the euro-payout version do not have these views.
      this.vault.view<BankPermission | null>("get_bank_permission", { role }).catch(() => null),
      this.vault.view<SealedBeneficiary[]>("list_bank_beneficiaries").catch(() => []),
      this.vault.view<BankConfig | null>("get_bank_config").catch(() => null),
    ]);
    const permissions = (config as { config?: { permissions?: Array<{ conditions: Array<{ operator: number; compValue: Hex }> }> } } | null)?.config?.permissions ?? [];
    const keys = [...new Set(permissions.flatMap((p) => p.conditions.filter((c) => c.operator === 28 || c.operator === 30).map((c) => c.compValue)))];
    const allowances = await Promise.all(keys.map(async (key) => ({ key, allowance: await this.vault.view("get_allowance", { key: Array.from(hexToBytes(key)) }) })));
    const solanaAllowances = await Promise.all(solanaPermissions.map(async (permission) => ({ key: bytesToHex(Uint8Array.from(permission.allowance)), allowance: await this.vault.view("get_allowance", { key: permission.allowance }) })));
    const solana = solanaWallet?.address ? {
      wallet: base58Encode(solanaWallet.address),
      network: SOLANA_DEVNET.name,
      permissions: solanaPermissions.map((permission) => ({
        token: permission.asset === "Sol" ? "SOL" : base58Encode((permission.asset as { Spl: { mint: number[] } }).Spl.mint),
        recipients: permission.recipients.map((recipient) => base58Encode(recipient)),
        budget: bytesToHex(Uint8Array.from(permission.allowance)),
      })),
    } : null;
    const nearAllowances = await Promise.all(nearPermissions.map(async (permission) => ({ key: bytesToHex(Uint8Array.from(permission.allowance)), allowance: await this.vault.view("get_allowance", { key: permission.allowance }) })));
    const near = nearPermissions.length ? {
      permissions: nearPermissions.map((permission) => ({
        token: permission.token,
        symbol: NEAR_TESTNET_TOKENS.find((item) => item.accountId === permission.token)?.symbol ?? null,
        receivers: permission.receivers,
        minPerTransfer: permission.min_per_transfer,
        maxPerTransfer: permission.max_per_transfer,
        budget: bytesToHex(Uint8Array.from(permission.allowance)),
      })),
    } : null;
    const bankAllowance = bankPermission && bankConfig ? [{ key: bytesToHex(Uint8Array.from(bankPermission.allowance)), allowance: await this.vault.view("get_allowance", { key: bankPermission.allowance }) }] : [];
    const bank = bankPermission && bankConfig ? {
      currency: "EUR",
      settlesAs: bankConfig.crypto,
      decimals: bankConfig.decimals,
      maxPerPayout: bankPermission.max_per_payout,
      budget: bytesToHex(Uint8Array.from(bankPermission.allowance)),
      // The IBANs are sealed: the agent pays a beneficiary by its number, and never sees the IBAN.
      beneficiaries: bankBeneficiaries.map((entry) => ({ id: entry.id, label: entry.label })),
    } : null;
    return { config, membership, suppliers, payees: payeesOf(config), wallet, allowances: [...allowances, ...solanaAllowances, ...nearAllowances, ...bankAllowance], solana, near, bank };
  }

  /**
   * Pay a voted beneficiary in euros, by its number, under the role's bank permission. The vault
   * checks the beneficiary, the amount and the budget, and forwards the members' sealed envelope to
   * the bank signer (an OutLayer enclave), which opens it, checks it against the voted commitment
   * and asks the partner for a single-use rule; then the vault queues the EURC transfer it signs
   * itself. The IBAN never leaves the enclave. Amount in base units (1 EUR = 1000000).
   */
  async bankPayout(input: { beneficiary: number; amount: string; reference: string }) {
    const { role, member } = this.vault.identity();
    const beneficiary = input.beneficiary;
    const check = await this.agentCheck({ role, member, request: { Bank: { beneficiary, amount: input.amount, reference: input.reference } } });
    if (!check.allowed) return { outcome: "refused" as const, reason: await this.payoutRefusal(check.reason, role, beneficiary, input.amount), refusedBy: "vault" as const };
    if (await this.agentOperation("Bank", { role, reference: input.reference })) {
      return { outcome: "refused" as const, reason: "ERR_REFERENCE_ALREADY_USED", refusedBy: "vault" as const };
    }
    // The transaction ends only when the bank signer (an enclave) has answered the vault, which can
    // take a minute or more; an MCP client gives up on a tool call before that. So the answer comes
    // as soon as the vault holds the payout; the transaction finishes in the background.
    const sending = this.vault.action("execute", { role, request: { Bank: { beneficiary, amount: input.amount, reference: input.reference } } }, BANK_PAYOUT_GAS)
      .then((hash) => ({ hash }), (error: unknown) => ({ error }));
    const recorded = (async () => {
      const deadline = Date.now() + this.payoutWaitMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, this.payoutPollMs));
        if (await this.agentOperation("Bank", { role, reference: input.reference }).catch(() => null)) return { recorded: true as const };
      }
      return { recorded: false as const };
    })();
    const first = await Promise.race([sending, recorded]);
    const settled = "recorded" in first ? (first.recorded ? null : await sending) : first;
    if (settled && "error" in settled) {
      if (/MethodNameMismatch|method_name/i.test(String(settled.error))) {
        return { outcome: "refused" as const, reason: "this agent's key predates euro payouts: pair the agent again", refusedBy: "key" as const };
      }
      throw settled.error;
    }
    this.wake();
    return {
      outcome: "sent" as const,
      ...(settled ? { nearTransactionHash: settled.hash } : { note: "the vault holds the payout; the bank signer answers within a few minutes: follow it with bank_status" }),
      ...(await this.bankStatus(input.reference)),
    };
  }
  /**
   * The vault refuses any payout while one is pending, before it looks at the beneficiary or the
   * amount. A payout it would refuse anyway gets that reason instead (read from the same vault, in
   * the vault's order): waiting would not change it.
   */
  private async payoutRefusal(reason: string | null, role: string, beneficiary: number, amount: string): Promise<string | null> {
    if (reason !== "ERR_BANK_PAYOUT_PENDING") return reason;
    const [beneficiaries, permission] = await Promise.all([
      this.vault.view<Array<{ id: number }>>("list_bank_beneficiaries", {}).catch(() => null),
      this.vault.view<{ max_per_payout: string } | null>("get_bank_permission", { role }).catch(() => null),
    ]);
    if (beneficiaries && !beneficiaries.some((item) => item.id === beneficiary)) return "BeneficiaryNotAllowed";
    if (permission && BigInt(amount) > BigInt(permission.max_per_payout)) return "ERR_MAX_PER_PAYOUT";
    return reason;
  }
  /** How long `bankPayout` waits for the vault to hold the payout, and how often it looks. */
  payoutWaitMs = 45_000;
  payoutPollMs = 2_000;

  /** Where a euro payout stands: the signer's answer, then the EURC transfer's state. */
  async bankStatus(reference: string): Promise<{ state: string; opId?: Hex; beneficiary?: number; amount?: string; fiatAmount?: string | null; transfer?: { opId: Hex; state: string } | null; error?: string | null }> {
    const { role } = this.vault.identity();
    const payout = await this.agentOperation<BankPayout>("Bank", { role, reference });
    if (!payout) return { state: "unknown" };
    const transfer = payout.transfer_op_id
      ? await this.vault.view<{ state: string } | null>("get_operation", { op_id: payout.transfer_op_id }).then((op) => (op ? { opId: bytesToHex(Uint8Array.from(payout.transfer_op_id!)), state: op.state } : null)).catch(() => null)
      : null;
    return { state: payout.state, opId: bytesToHex(Uint8Array.from(payout.op_id)), beneficiary: payout.beneficiary_id, amount: payout.amount, fiatAmount: payout.fiat_amount, transfer, error: payout.error };
  }
  async pay(intent: PaymentRequest, _invoice?: InvoiceContext) {
    const { chain_id } = this.vault.identity();
    const network = await this.rpc<Hex>("eth_chainId", []);
    if (Number(BigInt(network)) !== chain_id) throw new Error("RPC chain does not match the vault wallet");
    const wallet = await this.vault.view<{ address: number[] | null }>("get_wallet", { chain_id });
    if (!wallet.address) throw new Error("Wallet not derived");
    // The vault's rules first (the same check prepare runs): a forbidden payment is refused for that
    // reason, before any fee is estimated from the company wallet (which may hold nothing yet).
    const early = await this.refusal(omniRolesPaymentRequest({ ...intent, gas_limit: "0", max_fee_per_gas: "0", max_priority_fee_per_gas: "0" }, chain_id));
    if (early) return early;
    const to = bytesToHex(Uint8Array.from(intent.token));
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [bytesToHex(Uint8Array.from(intent.recipient)), BigInt(intent.amount)] });
    const gas = intent.gas_limit ?? BigInt(await this.rpc<Hex>("eth_estimateGas", [{ from: bytesToHex(Uint8Array.from(wallet.address)), to, data }])).toString();
    const fee = intent.max_fee_per_gas ?? (2n * BigInt(await this.rpc<Hex>("eth_gasPrice", []))).toString();
    const tip = intent.max_priority_fee_per_gas ?? BigInt(await this.rpc<Hex>("eth_maxPriorityFeePerGas", [])).toString();
    const request = omniRolesPaymentRequest({ ...intent, gas_limit: gas, max_fee_per_gas: fee, max_priority_fee_per_gas: tip }, chain_id);
    await this.advisory?.preflightInvoice(request, _invoice);
    const refused = await this.refusal(request);
    if (refused) return refused;
    const prepared = await this.vault.prepareRequest(request);
    const nearTransactionHash = await this.vault.authorize(prepared.op_id);
    this.wake();
    const opId = operationIdHex(prepared.op_id);
    const operation = await this.status(opId);
    // Delayed operations remain queued; the caller can resume through status.
    return { outcome: "authorized" as const, opId, nearTransactionHash, state: operation.state };
  }
  async check(input: PaymentRequest | CallRequest, chainId = this.vault.identity().chain_id): Promise<OperationCheckResult> {
    const { role, member } = this.vault.identity();
    const request = "token" in input ? omniRolesPaymentRequest({ ...input, gas_limit: "0", max_fee_per_gas: "0", max_priority_fee_per_gas: "0" }, chainId)
      : { chain_id: input.chainId, target: Array.from(hexToBytes(input.to)), value: input.value ?? "0", calldata: Array.from(hexToBytes(input.data ?? "0x")), allowance_amount: input.allowanceAmount ?? "0", reference: input.reference, gas_limit: "0", max_fee_per_gas: "0", max_priority_fee_per_gas: "0" };
    const result = await this.vault.view<OperationCheckResult>("check_operation", { role, member, request });
    if (!result.allowed) await this.reportRefusal(request);
    return { ...result, refusedBy: result.allowed ? null : "vault" };
  }
  /**
   * The vault refuses on chain without telling the API. When this agent has an
   * API key, the API's own check runs the same vault check and logs the refusal,
   * so the members see it in Activity. Best effort: a refusal stays a refusal.
   */
  private async reportRefusal(request: import("./index.js").OmniRolesOperationRequest): Promise<void> {
    try { await this.advisory?.check?.(request); } catch { /* the API is optional here */ }
  }
  /** Refused before anything is reserved: the vault's verdict, reported to the API. */
  private async refusal(request: import("./index.js").OmniRolesOperationRequest) {
    const { role, member } = this.vault.identity();
    const result = await this.vault.view<OperationCheckResult>("check_operation", { role, member, request });
    if (result.allowed) return null;
    await this.reportRefusal(request);
    return { outcome: "refused" as const, reason: result.reason, refusedBy: "vault" as const };
  }
  async status(id: Hex): Promise<Record<string, unknown>> {
    const op_id = operationIdBytes(id);
    let op = await this.vault.view<DirectOperation>("get_operation", { op_id });
    if (op.state === "Queued") {
      // A premature resume is harmless and leaves the queued operation intact.
      try { await this.vault.action("execute_queued_operation", { op_id }); } catch { return op; }
      op = await this.vault.view<DirectOperation>("get_operation", { op_id });
    }
    if (op.state !== "PossiblySigned") return op;
    // Sponsored (EIP-7702): what the vault signed is the wallet's `execute` call, not a transaction.
    // Euthyna's relayer sends it and pays the gas; the worker settles it on the Executed log.
    const sponsored = await this.vault.view<{ deadline: number } | null>("get_sponsored_operation", { op_id }).catch(() => null);
    if (sponsored) {
      // Without this the relayer only finds the operation on its next discovery round (ten minutes).
      // Best effort: the API is optional here, and discovery still picks it up.
      if (this.advisory?.announce && !this.announced.has(id)) {
        try { await this.advisory.announce(op_id); this.announced.add(id); } catch { /* discovery will find it */ }
      }
      return { ...op, sponsored: true, relayedBy: "euthyna" };
    }
    const config = await this.vault.view<{ cancel_after_ns: string; unconfirmed_after_ns: string; mainnet?: boolean }>("get_settlement_config");
    const age = BigInt(Date.now()) * 1_000_000n - BigInt(op.possibly_signed_at_ns ?? "0");
    const candidates = [
      { raw: op.signed_transaction, cancellation: false },
      { raw: op.cancellation?.signed_transaction, cancellation: true },
    ].filter((candidate) => candidate.raw);
    const { keccak256 } = await import("viem");
    const inspected = await Promise.all(candidates.map(async (candidate) => {
      const raw = bytesToHex(Uint8Array.from(candidate.raw!));
      const hash = keccak256(raw);
      const receipt = await this.rpc<{ blockHash: Hex; status: Hex } | null>("eth_getTransactionReceipt", [hash]);
      return { ...candidate, raw, hash, receipt };
    }));
    // The original can win even after a cancellation has been signed.
    for (const candidate of inspected) {
      const receipt = candidate.receipt;
      if (receipt?.status !== "0x1") continue;
      // The block the vault's attestation asks for: `safe` on testnet, `finalized` on mainnet.
      const finalized = await this.rpc<{ number: Hex }>("eth_getBlockByNumber", [config.mainnet ? "finalized" : "safe", false]);
      const block = await this.rpc<{ number: Hex }>("eth_getBlockByHash", [receipt.blockHash, false]);
      if (BigInt(finalized.number) >= BigInt(block.number)) {
        await this.vault.action(candidate.cancellation ? "settle_cancellation" : "settle", { op_id, block_hash: Array.from(hexToBytes(receipt.blockHash)) });
        const updated = await this.vault.view<DirectOperation>("get_operation", { op_id });
        if (updated.state !== "PossiblySigned") return updated;
      }
    }
    // Broadcast the cancellation preferentially, but only after inspecting both receipts.
    const pending = inspected.find((candidate) => candidate.cancellation) ?? inspected[0];
    if (pending && !pending.receipt && !inspected.some((candidate) => candidate.receipt)) {
      try { await this.rpc("eth_sendRawTransaction", [pending.raw]); } catch (error) {
        const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
        if (age < BigInt(config.unconfirmed_after_ns) && !message.includes("already known") && !message.includes("already imported")) throw error;
      }
    }
    if (age >= BigInt(config.unconfirmed_after_ns)) await this.vault.action("release_unconfirmed", { op_id });
    return this.vault.view<DirectOperation>("get_operation", { op_id });
  }
  async cancel(id: Hex) {
    await this.vault.cancelNonce(operationIdBytes(id));
    this.wake();
    return this.status(id);
  }
  async call(request: import("./index.js").OmniRolesOperationRequest, approval?: import("./index.js").TokenApproval) {
    if (request.chain_id !== this.vault.identity().chain_id || Number(BigInt(await this.rpc<Hex>("eth_chainId", []))) !== request.chain_id) throw new Error("RPC chain does not match the vault wallet");
    const refused = await this.refusal(request);
    if (refused) return refused;
    const prepared = await this.vault.prepareRequest(request, approval);
    const nearTransactionHash = await this.vault.authorize(prepared.op_id);
    this.wake();
    const opId = operationIdHex(prepared.op_id);
    const operation = await this.status(opId);
    return { outcome: "authorized" as const, opId, nearTransactionHash, state: operation.state };
  }
  /**
   * Send SOL or an SPL token from the company's Solana wallet. The vault checks
   * the role, charges the budget and signs; this broadcasts, waits for
   * finality and asks MPC to attest it (settle_solana). Amount in base units.
   */
  async solanaTransfer(input: { token: string | null; to: string; amount: string; reference: string }, profile: SolanaProfile = SOLANA_DEVNET) {
    const { role } = this.vault.identity();
    const rpc = solanaRpc(profile.rpcUrl);
    const token = solanaTokenOf(profile, input.token);
    const request = { asset: solanaAsset(token), to: solanaAddress(input.to), amount: input.amount, recent_blockhash: await latestBlockhash(rpc), reference: input.reference };
    const check = await this.agentCheck({ role, member: this.vault.identity().member, request: { Solana: { request, token_2022_decimals: null } } });
    if (!check.allowed) return { outcome: "refused" as const, reason: check.reason, refusedBy: "vault" as const };
    // The vault cannot see the wallet's balance on Solana. Signed and never landed, a transfer
    // keeps the role reserved until its blockhash expires (no rule change on it): check first.
    const wallet = await this.vault.view<{ address: number[] | null } | null>("get_solana_wallet", {});
    if (wallet?.address) {
      const owner = base58Encode(wallet.address);
      let holdings = await solanaHoldings(rpc, owner, token);
      let shortfall = solanaShortfall(holdings, token, BigInt(input.amount));
      // Only the SOL for the fee is missing (a token transfer): Euthyna's tank pays it, so the
      // company never has to hold SOL. A SOL transfer needs the company's own SOL.
      const feeOnly = token.mint !== null && (holdings.tokenBalance ?? 0n) >= BigInt(input.amount);
      if (shortfall && feeOnly && this.advisory?.solanaFuel) {
        const fuel = await this.advisory.solanaFuel().catch(() => null);
        if (fuel?.status === "funded" || fuel?.status === "enough") {
          for (let attempt = 0; attempt < 20 && shortfall; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            holdings = await solanaHoldings(rpc, owner, token);
            shortfall = solanaShortfall(holdings, token, BigInt(input.amount));
          }
        } else if (fuel) {
          shortfall = `${shortfall}; Euthyna's SOL tank did not top it up (${fuel.status})`;
        }
      }
      if (shortfall) return { outcome: "refused" as const, reason: "WALLET_UNDERFUNDED", detail: shortfall, refusedBy: "wallet" as const };
    }
    // Builds the transaction (two PDA derivations for SPL) and asks MPC to sign.
    const token2022 = token.mint ? await token2022Decimals(rpc, token.mint) : null;
    const nearTransactionHash = await this.vault.action("execute", { role, request: { Solana: { request, token_2022_decimals: token2022 } } }, "150000000000000");
    this.wake();
    let op: SolanaOperationView | null = null;
    for (let attempt = 0; attempt < 20 && !op?.signed_transaction; attempt += 1) {
      op = await this.agentOperation<SolanaOperationView>("Solana", { role, reference: input.reference });
      if (!op?.signed_transaction) await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (op && !op.signed_transaction) {
      const held = await this.held(op.op_id);
      if (held) return { outcome: "held" as const, opId: bytesToHex(Uint8Array.from(op.op_id)), nearTransactionHash, ...held };
    }
    if (!op?.signed_transaction || !op.signature) throw new Error("the MPC signature did not come back; the budget stays reserved until release_unconfirmed");
    const signature = base58Encode(op.signature);
    await broadcast(rpc, op.signed_transaction).catch((error: unknown) => {
      if (!/already been processed/i.test(String(error))) throw error;
    });
    return { outcome: "sent" as const, token: token.symbol, signature, explorer: profile.explorer.replace("{tx}", signature), nearTransactionHash, ...(await this.solanaStatus(input.reference, profile)) };
  }

  /** Settles a Solana operation once finalized (MPC attestation). Safe to call again. */
  async solanaStatus(reference: string, profile: SolanaProfile = SOLANA_DEVNET, waitMs = 60_000) {
    const { role } = this.vault.identity();
    const rpc = solanaRpc(profile.rpcUrl);
    const op = await this.agentOperation<SolanaOperationView>("Solana", { role, reference });
    if (!op?.signature) return { state: op?.state ?? "unknown" };
    if (op.state !== "PossiblySigned") return { state: op.state };
    const signature = base58Encode(op.signature);
    const deadline = Date.now() + waitMs;
    let status = await signatureStatus(rpc, signature);
    while (!status?.finalized && !status?.failed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      status = await signatureStatus(rpc, signature);
    }
    if (status?.failed) return { state: "PossiblySigned", solana: "failed", error: status.err };
    if (!status?.finalized) return { state: "PossiblySigned", solana: status ? "confirmed, not finalized yet" : "not seen yet" };
    await this.vault.action("settle_solana", { op_id: op.op_id }, "100000000000000");
    const settled = await this.agentOperation<SolanaOperationView>("Solana", { role, reference });
    return { state: settled?.state ?? "unknown", solana: "finalized" };
  }

  /**
   * Pay a listed Bitcoin address from the account's native SegWit address (vault version 18). The
   * vault checks the role, charges the amount and the fee to its budget, and signs the coins one
   * by one; this picks the coins (confirmed ones, read from `api`), has each signed, and
   * broadcasts. Amount in satoshis. `chainId` names the EVM wallet whose key is the address's.
   * `inputs` and `change` replace the coins this would pick.
   */
  async bitcoinPayment(
    input: { to: string; amount: string; reference: string; chainId: number; feeRate?: number; inputs?: Array<{ txid: string; vout: number; value: string }>; change?: string },
    api: BitcoinApi,
    waitMs = 180_000,
  ) {
    const { role, member } = this.vault.identity();
    const view = <T>(method: string, args: Record<string, unknown>) => this.vault.view<T>(method, args);
    const address = await view<string | null>("get_bitcoin_address", { chain_id: input.chainId }).catch((error: unknown) => {
      if (/MethodNotFound|MethodResolveError/.test(String(error))) return null;
      throw error;
    });
    if (!address) return { outcome: "refused" as const, reason: "the account has no Bitcoin address: it needs vault version 18 and an EVM wallet", refusedBy: "vault" as const };
    let inputs = input.inputs;
    let change = input.change ?? "0";
    if (!inputs) {
      const [script, changeScript] = await Promise.all([view<string | null>("bitcoin_script", { address: input.to }), view<string | null>("bitcoin_script", { address })]);
      if (!script || !changeScript) return { outcome: "refused" as const, reason: "not a Bitcoin address of this network", refusedBy: "vault" as const };
      try {
        const laid = layOut(await api.utxos(address), [{ address: input.to, value: Number(input.amount), script }], address, changeScript, input.feeRate ?? (await api.feeRate()));
        inputs = laid.inputs.map((coin) => ({ txid: coin.txid, vout: coin.vout, value: String(coin.value) }));
        change = String(laid.change);
      } catch (error) {
        if (error instanceof BitcoinFundsError) return { outcome: "refused" as const, reason: "WALLET_UNDERFUNDED", detail: error.message, refusedBy: "wallet" as const };
        throw error;
      }
    }
    const request = { chain_id: input.chainId, inputs, to: input.to, amount: input.amount, change, reference: input.reference };
    const check = await this.agentCheck({ role, member, request: { Bitcoin: request } });
    if (!check.allowed) return { outcome: "refused" as const, reason: check.reason, refusedBy: "vault" as const };
    // `check` does not look at a Bitcoin payment's reference: a reused one would panic in `execute`.
    if (await this.agentOperation("Bitcoin", { role, reference: input.reference })) {
      return { outcome: "refused" as const, reason: "ERR_REFERENCE_ALREADY_USED", refusedBy: "vault" as const };
    }
    let nearTransactionHash: string;
    try {
      nearTransactionHash = await this.vault.action("execute", { role, request: { Bitcoin: request } }, "150000000000000");
    } catch (error) {
      if (/MethodNameMismatch|method_name/i.test(String(error))) {
        return { outcome: "refused" as const, reason: "this agent's NEAR key predates Bitcoin payments: pair the agent again", refusedBy: "key" as const };
      }
      throw error;
    }
    this.wake();
    const op = await this.agentOperation<BitcoinOperationView>("Bitcoin", { role, reference: input.reference });
    if (!op) throw new Error("the vault kept no Bitcoin operation for this reference");
    const opId = bytesToHex(Uint8Array.from(op.op_id));
    const held = await this.held(op.op_id);
    if (held) return { outcome: "held" as const, opId, sequence: op.sequence, nearTransactionHash, ...held };
    const read = () => view<BitcoinTransactionView | null>("get_owner_bitcoin_transaction", { sequence: op.sequence });
    const deadline = Date.now() + waitMs;
    let tx = await read();
    while (tx && tx.state !== "Signed" && Date.now() < deadline) {
      // The first coin went to MPC with the payment; anyone may send the others, and send one
      // again a minute later if no signature came back.
      const now = BigInt(Date.now()) * 1_000_000n;
      for (const [index, signature] of tx.signatures.entries()) {
        if (signature || (BigInt(tx.asked_at_ns[index] ?? "0") !== 0n && now - BigInt(tx.asked_at_ns[index]!) < 75_000_000_000n)) continue;
        await this.vault.action("start_owner_bitcoin_input", { sequence: op.sequence, index }, "100000000000000").catch((error: unknown) => {
          if (!/ERR_SIGNED_RECENTLY|ERR_ALREADY_SIGNED|MethodNameMismatch|method_name/i.test(String(error))) throw error;
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
      tx = await read();
    }
    if (!tx?.signed_transaction || !tx.txid) return { outcome: "signing" as const, opId, sequence: op.sequence, nearTransactionHash, signed: tx?.signatures.filter(Boolean).length ?? 0, inputs: tx?.inputs.length ?? 0 };
    const raw = bytesToHex(Uint8Array.from(atob(tx.signed_transaction), (c) => c.charCodeAt(0))).slice(2);
    // Euthyna's worker may have sent it already: sending it twice changes nothing.
    if (!(await api.status(tx.txid)).known) {
      await api.broadcast(raw).catch(async (error: unknown) => {
        if (!(await api.status(tx.txid!).catch(() => ({ known: false }))).known) throw error;
      });
    }
    return { outcome: "sent" as const, opId, sequence: op.sequence, txid: tx.txid, fee: tx.fee, rawTransaction: raw, nearTransactionHash };
  }

  /**
   * Send a NEP-141 token held by the vault account to a listed NEAR account
   * (a spending card, a supplier). The vault checks the role, charges the
   * budget and calls `ft_transfer`; its callback confirms or releases the
   * budget in the same NEAR transaction. Amount in base units.
   */
  async nearTransfer(input: { token: string; receiverId: string; amount: string; memo?: string; reference: string }) {
    const { role, member } = this.vault.identity();
    const request = { token: input.token, receiver_id: input.receiverId, amount: input.amount, memo: input.memo ?? null, reference: input.reference };
    const check = await this.agentCheck({ role, member, request: { Near: request } });
    if (!check.allowed) return { outcome: "refused" as const, reason: check.reason, refusedBy: "vault" as const };
    // `check` does not look at a NEAR transfer's reference: a reused one would panic in `execute`.
    if (await this.agentOperation("Near", { role, reference: input.reference })) {
      return { outcome: "refused" as const, reason: "ERR_REFERENCE_ALREADY_USED", refusedBy: "vault" as const };
    }
    let nearTransactionHash: string;
    try {
      nearTransactionHash = await this.vault.action("execute", { role, request: { Near: request } }, NEAR_TRANSFER_GAS);
    } catch (error) {
      // Agent keys paired before vault 22 cannot call `execute`.
      if (/MethodNameMismatch|method_name/i.test(String(error))) {
        return { outcome: "refused" as const, reason: "this agent's NEAR key predates vault 22: pair the agent again", refusedBy: "key" as const };
      }
      throw error;
    }
    this.wake();
    const status = await this.nearStatus(input.reference);
    return { outcome: status.state === "held" ? "held" as const : "sent" as const, nearTransactionHash, ...status };
  }

  /** State of a NEAR token transfer; frees a stuck one after the unconfirmed timeout. */
  async nearStatus(reference: string): Promise<{ state: string; opId?: Hex; receiverId?: string; amount?: string } & Partial<Omit<HeldStatus, "state">>> {
    const { role } = this.vault.identity();
    const read = () => this.agentOperation<NearOperationView>("Near", { role, reference });
    let op = await read();
    if (!op) return { state: "unknown" };
    if (op.state === "Pending") {
      // Held by its role: not started, nothing to free.
      const held = await this.held(op.op_id);
      if (held) return { ...held, opId: bytesToHex(Uint8Array.from(op.op_id)), receiverId: op.request.receiver_id, amount: op.request.amount };
      const config = await this.vault.view<{ unconfirmed_after_ns: string }>("get_settlement_config");
      if (BigInt(Date.now()) * 1_000_000n - BigInt(op.created_at_ns) >= BigInt(config.unconfirmed_after_ns)) {
        // Our clock may run ahead of the chain's: too early is not an error, just not yet.
        await this.vault.action("release_unconfirmed", { op_id: op.op_id }).catch((error: unknown) => {
          if (!/ERR_UNCONFIRMED_TOO_EARLY|ERR_NOT_PENDING|ERR_OPERATION_HELD/.test(String(error))) throw error;
        });
        op = (await read()) ?? op;
      }
    }
    return { state: op.state, opId: bytesToHex(Uint8Array.from(op.op_id)), receiverId: op.request.receiver_id, amount: op.request.amount };
  }

  async shareRevenue(amountWei: string, reference: string): Promise<Record<string, unknown>> {
    if (!this.advisory?.shareRevenue) throw new Error("Use execute_call with the bridge calldata when the optional revenue builder API is unavailable");
    const op = await this.advisory.shareRevenue(amountWei);
    const result = await this.call({ chain_id:op.chainId, target:Array.from(hexToBytes(op.to)), calldata:Array.from(hexToBytes(op.data)), value:op.value, allowance_amount:op.allowanceAmount, reference, gas_limit:op.gasLimit, max_fee_per_gas:op.maxFeePerGas, max_priority_fee_per_gas:op.maxPriorityFeePerGas });
    return { ...result, recipient:op.recipient, bridgeFee:op.bridgeFee };
  }
}
