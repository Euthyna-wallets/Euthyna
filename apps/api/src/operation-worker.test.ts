import { describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";

import {
  OperationWorker,
  type WorkerBaseGateway,
  type WorkerConfig,
  type WorkerNearGateway,
  type WorkerOperationRecord,
  type WorkerOperationUpdate,
  type WorkerStore,
} from "./operation-worker.js";
import type { MpcSignature, VaultOperation } from "./types.js";
import type { NearTransactionStatus } from "./near.js";
import { attesterOf } from "./attestation.js";

const opId = `0x${"01".repeat(32)}`;
const originalHash = `0x${"11".repeat(32)}` as Hex;
const cancellationHash = `0x${"22".repeat(32)}` as Hex;
const nowStart = new Date("2026-01-01T00:00:00.000Z");

function operation(overrides: Partial<VaultOperation> = {}): VaultOperation {
  return {
    op_id: Array(32).fill(1),
    client_id: "acme",
    member: "agent.testnet",
    role: "researcher",
    request: {
      chain_id: 84532,
      target: Array(20).fill(3),
      value: "0",
      calldata: [],
      allowance_amount: "100",
      reference: "INV-1",
      gas_limit: "200000",
      max_fee_per_gas: "20",
      max_priority_fee_per_gas: "10",
    },
    permission_index: 0,
    consumptions: [],
    measured_value: null,
    policy_version: 1,
    registry_version: 1,
    evm_nonce: 0,
    transaction: {
      chain_id: 84532,
      nonce: 0,
      to: Array(20).fill(3),
      value: "0",
      input: [],
      gas_limit: "200000",
      max_fee_per_gas: "20",
      max_priority_fee_per_gas: "10",
    },
    tx_digest: Array(32).fill(4),
    created_at_ns: "1000000000",
    expires_at_ns: "50000000000",
    execute_after_ns: null,
    authorized: true,
    cosigned_by: null,
    possibly_signed_at_ns: "10000000000",
    state: "PossiblySigned",
    signature: { big_r: [2, ...Array(32).fill(1)], s: Array(32).fill(2), recovery_id: 0 },
    signed_transaction: [2, 1],
    cancellation: null,
    ...overrides,
  };
}

function record(overrides: Partial<WorkerOperationRecord> = {}): WorkerOperationRecord {
  return {
    organizationId: "org-1",
    opId,
    agentId: "agent-1",
    agentNearAccountId: "agent.testnet",
    agentEvmAddress: null,
    vaultAccountId: "vault.testnet",
    reference: "INV-1",
    state: "PossiblySigned",
    txHash: null,
    cancellationTxHash: null,
    nearAuthorizationTxHash: null,
    nearCancellationTxHash: null,
    receiptBlock: null,
    broadcastAt: null,
    cancellationRequestedAt: null,
    cancellationBroadcastAt: null,
    nextAttemptAt: null,
    lastError: null,
    attempts: 0,
    ...overrides,
  };
}

class FakeStore implements WorkerStore {
  leased = true;
  released: string[] = [];
  updates: WorkerOperationUpdate[] = [];
  syncedAgentAddresses: string[] = [];

  constructor(readonly operation: WorkerOperationRecord) {}

  acquireLease(): Promise<boolean> {
    return Promise.resolve(this.leased);
  }

  listReady(now: Date): Promise<WorkerOperationRecord[]> {
    const next = this.operation.nextAttemptAt;
    return Promise.resolve(!next || next <= now ? [this.operation] : []);
  }

  update(_operation: WorkerOperationRecord, data: WorkerOperationUpdate): Promise<void> {
    this.updates.push(data);
    Object.assign(this.operation, data);
    return Promise.resolve();
  }

  syncAgentEvmAddress(_operation: WorkerOperationRecord, evmAddress: string): Promise<void> {
    this.syncedAgentAddresses.push(evmAddress);
    return Promise.resolve();
  }

  releaseReference(_operation: WorkerOperationRecord, terminalState: "Cancelled" | "Expired" | "Failed" | "Vetoed"): Promise<void> {
    this.released.push(terminalState);
    this.operation.state = terminalState;
    return Promise.resolve();
  }
}

class FakeNear implements WorkerNearGateway {
  timestampNs = 20_000_000_000n;
  submitted: MpcSignature[] = [];
  settlements = 0;
  cancellations = 0;
  queuedExecutions = 0;
  settleFailsAfterCommit = false;
  status: NearTransactionStatus = {};
  walletState: Record<string, unknown> = { address: Array(20).fill(0x11) };
  gasBalanceYocto = "100000000000000000000000";

  constructor(public operation: VaultOperation) {}
  getAccount(): Promise<{ amount: string }> {
    return Promise.resolve({ amount: this.gasBalanceYocto });
  }

  getOperation(): Promise<VaultOperation> {
    return Promise.resolve(this.operation);
  }


  currentBlockTimestampNs(): Promise<bigint> {
    return Promise.resolve(this.timestampNs);
  }

  executeQueuedOperation(): Promise<string> {
    this.queuedExecutions += 1;
    this.operation = { ...this.operation, state: "PossiblySigned" };
    return Promise.resolve("near-execute-queued");
  }

  transactionStatus(): Promise<NearTransactionStatus> {
    return Promise.resolve(this.status);
  }

  submitSignature(_vault: string, _opId: number[], signature: MpcSignature): Promise<string> {
    this.submitted.push(signature);
    this.operation = { ...this.operation, signature, signed_transaction: [2, 1] };
    return Promise.resolve("near-submit-signature");
  }

  settle(_vault: string, _opId: number[], _blockHash: Hex, cancellation = false): Promise<string> {
    this.settlements += 1;
    this.operation = { ...this.operation, state: cancellation ? "Cancelled" : "Confirmed" };
    if (this.settleFailsAfterCommit) return Promise.reject(new Error("connection lost after commit"));
    return Promise.resolve("near-settle");
  }
  releaseUnconfirmed(): Promise<string> { this.operation = { ...this.operation, state: "Unconfirmed" }; return Promise.resolve("near-timeout"); }
  reportStatus(_vault: string, signedReport: unknown): Promise<string> {
    this.settlements += 1;
    const failed =
      signedReport !== null &&
      typeof signedReport === "object" &&
      "report" in signedReport &&
      signedReport.report !== null &&
      typeof signedReport.report === "object" &&
      "kind" in signedReport.report &&
      signedReport.report.kind === "Failed";
    this.operation = { ...this.operation, state: failed ? "Failed" : "Confirmed" };
    if (this.settleFailsAfterCommit) return Promise.reject(new Error("connection lost after commit"));
    return Promise.resolve("near-report");
  }

  expireOperation(): Promise<string> {
    this.operation = { ...this.operation, state: "Expired" };
    return Promise.resolve("near-expire");
  }

  cancelNonce(
    _vault: string,
    _opId: number[],
  ): Promise<string> {
    this.cancellations += 1;

    this.operation = {
      ...this.operation,
      cancellation: {
        transaction: {
          ...this.operation.transaction,
          to: Array(20).fill(9),
          input: [],
          gas_limit: "21000",
          max_fee_per_gas: "40",
          max_priority_fee_per_gas: "20",
        },
        tx_digest: Array(32).fill(8),
        signature: null,
        signed_transaction: null,
        requested_at_ns: this.timestampNs.toString(),
        request_count: this.cancellations,
      },
    };
    return Promise.resolve(`near-cancel-${this.cancellations}`);
  }

  /** What a vault of version 21 answers for the operation's chain; "absent" is an older vault, without the view. */
  evmSettlement: "absent" | null | { name: string; tag: number; finality: string } = "absent";

  viewFunction<T>(_accountId: string, methodName: string): Promise<T> {
    if (methodName === "get_evm_settlement") {
      return this.evmSettlement === "absent" ? Promise.reject(new Error("wasm execution failed with error: MethodResolveError(MethodNotFound)")) : Promise.resolve(this.evmSettlement as T);
    }
    if (methodName === "get_settlement_config") return Promise.resolve({ cancel_after_ns: "10000000000", unconfirmed_after_ns: "21600000000000" } as T);
    if (methodName === "get_sponsored_operation") return Promise.resolve(null as T);
    if (methodName === "is_paused") return Promise.resolve(true as T);
    if (methodName === "get_wallet") return Promise.resolve(this.walletState as T);
    if (methodName === "get_role") {
      return Promise.resolve({
        config: {
          gas_limit: "200000",
          max_fee_per_gas: "100",
          max_priority_fee_per_gas: "50",
          max_total_fee: "10000000",
        },
      } as T);
    }
    throw new Error(`unexpected view ${methodName}`);
  }
}

class FakeBase implements WorkerBaseGateway {
  broadcasts: Array<number[] | null> = [];
  receipts = new Map<Hex, { status: "success" | "reverted"; blockNumber: bigint } | null>();
  head = 104n;
  finalized = 104n;

  rawTransactionHash(raw: number[] | null): Hex {
    return raw?.[0] === 9 ? cancellationHash : originalHash;
  }

  broadcastRaw(raw: number[] | null): Promise<Hex> {
    this.broadcasts.push(raw);
    return Promise.resolve(this.rawTransactionHash(raw));
  }

  receipt(hash: Hex): Promise<{ status: "success" | "reverted"; blockNumber: bigint; blockHash?: Hex } | null> {
    const receipt = this.receipts.get(hash);
    return Promise.resolve(receipt ? { ...receipt, blockHash: `0x${"09".repeat(32)}` as Hex } : null);
  }

  finalizedBlockNumber(): Promise<bigint> { return Promise.resolve(this.finalized); }

  blockNumber(): Promise<bigint> {
    return Promise.resolve(this.head);
  }
}

const config: WorkerConfig = {
  pollIntervalMs: 1_000,
  confirmations: 5,
  leaseMs: 10_000,
  stuckBlocks: 5,
  broadcastTimeoutMs: 5_000,
  retryBaseMs: 100,
  retryMaxMs: 10_000,
  cancellationSenderAccountId: "mandateos.testnet",
  agentGasLowYocto: "50000000000000000000000",
};

function harness(overrides: Partial<VaultOperation> = {}, extra: Partial<WorkerConfig> = {}) {
  let now = new Date(nowStart);
  const store = new FakeStore(record());
  const near = new FakeNear(operation(overrides));
  const base = new FakeBase();
  const report = async (
    current: VaultOperation,
    hash: Hex,
    blockNumber: bigint,
    kind: "Confirmed" | "Failed",
  ) => ({
    report: {
      client_id: current.client_id,
      op_id: current.op_id,
      kind,
      tx_hash: Array.from(Buffer.from(hash.slice(2), "hex")),
      report_nonce: 7,
      block_number: Number(blockNumber),
    },
    signature: "signed-report",
  });
  const guard = {
    confirmationReport: (current: VaultOperation, hash: Hex, blockNumber: bigint) =>
      report(current, hash, blockNumber, "Confirmed"),
    failureReport: (current: VaultOperation, hash: Hex, blockNumber: bigint) =>
      report(current, hash, blockNumber, "Failed"),
  };
  const createWorker = () => new OperationWorker(store, near, base, { ...config, ...extra }, () => now);
  return {
    store,
    near,
    base,
    createWorker,
    advance(milliseconds: number) {
      now = new Date(now.getTime() + milliseconds);
    },
  };
}

function mpcStatus(): NearTransactionStatus {
  const response = {
    scheme: "Secp256k1",
    big_r: { affine_point: `02${"11".repeat(32)}` },
    s: { scalar: "22".repeat(32) },
    recovery_id: 1,
  };
  return {
    receipts_outcome: [{
      outcome: { status: { SuccessValue: Buffer.from(JSON.stringify(response)).toString("base64") } },
    }],
  };
}

describe("OperationWorker", () => {
  it("broadcasts once, then a restarted worker confirms the successful receipt", async () => {
    const test = harness();
    await test.createWorker().tick();
    expect(test.base.broadcasts).toEqual([[2, 1]]);
    expect(test.store.operation).toMatchObject({ state: "Broadcast", txHash: originalHash });

    test.base.receipts.set(originalHash, { status: "success", blockNumber: 99n });
    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.base.broadcasts).toHaveLength(1);
    expect(test.near.settlements).toBe(1);
    expect(test.store.operation).toMatchObject({ state: "Confirmed", receiptBlock: 99n });
  });

  it("asks the vault whether MPC attests the chain: a chain its owners named settles on MPC's proof, not on the attester's word", async () => {
    const attester = attesterOf("07".repeat(32));
    // A chain no vault knew before: by the static list it would go to the attester.
    const test = harness({ request: { ...operation().request, chain_id: 36900 } }, { attester });
    test.near.evmSettlement = { name: "Adi", tag: 14, finality: "Finalized" };
    let attested = 0;
    (test.near as unknown as { settleAttested: WorkerNearGateway["settleAttested"] }).settleAttested = () => {
      attested += 1;
      return Promise.resolve("near-settle-attested");
    };
    await test.createWorker().tick();
    test.base.receipts.set(originalHash, { status: "success", blockNumber: 99n });
    test.advance(1_000);
    await test.createWorker().tick();
    expect(attested).toBe(0);
    expect(test.near.settlements).toBe(1);
  });

  it("a vault that says MPC does not attest the chain settles on the attester's word, whatever the static list says", async () => {
    const attester = attesterOf("07".repeat(32));
    const test = harness({ request: { ...operation().request, chain_id: 84532 } }, { attester });
    test.near.evmSettlement = null;
    let attested = 0;
    (test.near as unknown as { settleAttested: WorkerNearGateway["settleAttested"] }).settleAttested = () => {
      attested += 1;
      test.near.operation = { ...test.near.operation, state: "Confirmed" };
      return Promise.resolve("near-settle-attested");
    };
    await test.createWorker().tick();
    test.base.receipts.set(originalHash, { status: "success", blockNumber: 99n });
    test.advance(1_000);
    await test.createWorker().tick();
    expect(attested).toBe(1);
    expect(test.near.settlements).toBe(0);
  });

  it("on a chain MPC does not attest, settles on the attester's signature and asks MPC for nothing", async () => {
    const attester = attesterOf("07".repeat(32));
    const ethereum = { ...operation().request, chain_id: 11155111 };
    const test = harness({ request: ethereum }, { attester });
    const attested: Array<{ signature: string; cancellation: boolean }> = [];
    (test.near as unknown as { settleAttested: WorkerNearGateway["settleAttested"] }).settleAttested = (_vault: string, _opId: number[], signature: string, cancellation = false) => {
      attested.push({ signature, cancellation });
      test.near.operation = { ...test.near.operation, state: "Confirmed" };
      return Promise.resolve("near-settle-attested");
    };
    await test.createWorker().tick();
    test.base.receipts.set(originalHash, { status: "reverted", blockNumber: 99n });
    test.advance(1_000);
    await test.createWorker().tick();
    // Included, even reverted: attested, with the vault's own message.
    expect(attested).toEqual([{ signature: attester.attest(test.store.operation.vaultAccountId, Uint8Array.from(Buffer.from(test.store.operation.opId.replace(/^0x/, ""), "hex")), 11155111, Buffer.from(originalHash.slice(2), "hex"), false), cancellation: false }]);
    expect(test.near.settlements).toBe(0);
    expect(test.store.operation).toMatchObject({ state: "Confirmed", receiptBlock: 99n });

    // Without an attester the chain waits as before: nothing is attested, and MPC is not asked on Base's behalf.
    const plain = harness({ request: ethereum });
    await plain.createWorker().tick();
    plain.base.receipts.set(originalHash, { status: "reverted", blockNumber: 99n });
    plain.advance(1_000);
    await plain.createWorker().tick();
    expect(plain.store.operation.state).toBe("Broadcast");
  });

  it("does not report a receipt before WORKER_CONFIRMATIONS depth", async () => {
    const test = harness();
    test.store.operation.txHash = originalHash;
    test.store.operation.broadcastAt = new Date(nowStart);
    test.base.receipts.set(originalHash, { status: "success", blockNumber: 99n });
    test.base.head = 102n;
    await test.createWorker().tick();
    expect(test.near.settlements).toBe(0);
    expect(test.store.operation).toMatchObject({
      state: "Broadcast",
      txHash: originalHash,
      receiptBlock: 99n,
      lastError: "waiting for confirmations 4/5",
    });
  });

  it("recovers after settle committed but its RPC response was lost", async () => {
    const test = harness();
    test.store.operation.txHash = originalHash;
    test.store.operation.broadcastAt = new Date(nowStart);
    test.base.receipts.set(originalHash, { status: "success", blockNumber: 99n });
    test.near.settleFailsAfterCommit = true;
    await test.createWorker().tick();
    expect(test.near.operation.state).toBe("Confirmed");
    expect(test.store.operation.state).not.toBe("Confirmed");

    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.store.operation.state).toBe("Confirmed");
    expect(test.store.operation.txHash).toBe(originalHash);
    expect(test.near.settlements).toBe(1);
  });

  it("extracts a published MPC response and calls submit_signature before broadcast", async () => {
    const test = harness({ signature: null, signed_transaction: null });
    test.store.operation.nearAuthorizationTxHash = "near-authorize";
    test.near.status = mpcStatus();
    await test.createWorker().tick();
    expect(test.near.submitted).toHaveLength(1);
    expect(test.near.submitted[0]).toMatchObject({ recovery_id: 1 });
    expect(test.base.broadcasts).toEqual([[2, 1]]);
  });


  it("synchronizes the shared ACME wallet while processing an operation", async () => {
    const test = harness();
    test.near.walletState = { address: Array(20).fill(0x11) };
    await test.createWorker().tick();
    expect(test.store.syncedAgentAddresses).toEqual(["0x1111111111111111111111111111111111111111"]);
  });
  it("requests and broadcasts a same-nonce cancellation, then releases only after on-chain confirmation", async () => {
    const test = harness({ signature: null, signed_transaction: null });
    test.near.timestampNs = 20_000_000_000n;
    await test.createWorker().tick();
    expect(test.near.cancellations).toBe(1);
    expect(test.store.operation).toMatchObject({
      state: "CancellationRequested",
      nearCancellationTxHash: "near-cancel-1",
    });


    test.near.operation.cancellation!.signature = {
      big_r: [2, ...Array(32).fill(3)],
      s: Array(32).fill(4),
      recovery_id: 0,
    };
    test.near.operation.cancellation!.signed_transaction = [9, 1];
    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.base.broadcasts).toEqual([[9, 1]]);
    expect(test.store.operation.state).toBe("CancellationBroadcast");

    test.base.receipts.set(cancellationHash, { status: "success", blockNumber: 100n });
    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.store.operation.state).toBe("CancellationMined");
    expect(test.store.released).toEqual([]);

    test.near.operation = { ...test.near.operation, state: "Cancelled" };
    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.store.released).toEqual(["Cancelled"]);
  });

  it("replaces the nonce of a signed transaction no node can decode, once the cancellation delay passed", async () => {
    const test = harness();
    test.base.broadcastRaw = () => Promise.reject(new Error("failed to decode signed transaction"));
    test.near.timestampNs = 20_000_000_000n;
    await test.createWorker().tick();
    expect(test.near.cancellations).toBe(1);
    expect(test.store.operation).toMatchObject({ state: "CancellationRequested" });
  });

  it("warns without blocking when the agent NEAR gas balance is low", async () => {
    const test = harness();
    test.near.gasBalanceYocto = "10000000000000000000000";
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await test.createWorker().tick();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("\"event\":\"agent.gas_balance_low\""));
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("send a simple NEAR transfer to agent.testnet"));
    warning.mockRestore();
  });

  it("expires Prepared operations and releases their references", async () => {
    const test = harness({
      state: "Prepared",
      possibly_signed_at_ns: null,
      signature: null,
      signed_transaction: null,
      expires_at_ns: "10000000000",
    });
    test.near.timestampNs = 11_000_000_000n;
    await test.createWorker().tick();
    expect(test.store.released).toEqual(["Expired"]);
  });

  it("executes a delayed operation only after its on-chain waiting period", async () => {
    const before = harness({
      state: "Queued",
      signed_transaction: null,
      signature: null,
      execute_after_ns: "25000000000",
    });
    await before.createWorker().tick();
    expect(before.near.queuedExecutions).toBe(0);
    expect(before.store.operation.state).toBe("Queued");

    const ready = harness({
      state: "Queued",
      signed_transaction: null,
      signature: null,
      execute_after_ns: "15000000000",
    });
    await ready.createWorker().tick();
    expect(ready.near.queuedExecutions).toBe(1);
    expect(ready.store.operation.state).toBe("PossiblySigned");
    expect(ready.store.operation.nearAuthorizationTxHash).toBe("near-execute-queued");
  });

  it("keeps a reverted original reserved until the conservative timeout", async () => {
    const test = harness();
    test.store.operation.txHash = originalHash;
    test.store.operation.broadcastAt = new Date(nowStart);
    test.base.receipts.set(originalHash, { status: "reverted", blockNumber: 42n });
    await test.createWorker().tick();
    expect(test.near.operation.state).toBe("PossiblySigned");
    expect(test.store.released).toEqual([]);
    expect(test.near.settlements).toBe(0);
    test.near.timestampNs = 22_000_000_000_000n;
    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.near.operation.state).toBe("Unconfirmed");
  });

  it("does no work while another process holds the lease", async () => {
    const test = harness();
    test.store.leased = false;
    await expect(test.createWorker().tick()).resolves.toEqual({ leased: false, processed: 0, adopted: 0 });
    expect(test.base.broadcasts).toEqual([]);
  });

});



describe("worker finality", () => {
  it("waits for finalized state before asking MPC to verify a receipt", async () => {
    const test=harness();test.store.operation.txHash=originalHash;test.store.operation.broadcastAt=new Date(nowStart);
    test.base.receipts.set(originalHash,{status:"success",blockNumber:99n});test.base.finalized=98n;
    await test.createWorker().tick();expect(test.near.settlements).toBe(0);
    expect(test.store.operation.lastError).toBe("waiting for foreign-chain finality");
    test.base.finalized=99n;test.advance(1_000);await test.createWorker().tick();expect(test.near.settlements).toBe(1);
  });
});

it("waits for cancellation finality before asking MPC", async () => {
  const test=harness();
  await test.near.cancelNonce("vault.testnet",Array(32).fill(1));
  test.near.operation.cancellation!.signature={big_r:[2,...Array(32).fill(3)],s:Array(32).fill(4),recovery_id:0};
  test.near.operation.cancellation!.signed_transaction=[9,1];
  test.store.operation.cancellationTxHash=cancellationHash;
  test.base.receipts.set(cancellationHash,{status:"success",blockNumber:100n});test.base.finalized=99n;
  await test.createWorker().tick();expect(test.near.settlements).toBe(0);
  expect(test.store.operation.lastError).toBe("waiting for foreign-chain finality");
  test.base.finalized=100n;test.advance(1_000);await test.createWorker().tick();expect(test.near.settlements).toBe(1);
});

/** A store that also lists vaults: the worker scans them for signed operations it has no record of. */
class ScanningStore extends FakeStore {
  vaultCalls = 0;
  adopted: string[] = [];
  failingVaults = new Set<string>();

  constructor(readonly vaults: Array<{ organizationId: string; vaultAccountId: string; chainIds: number[] }>, readonly known = new Set<string>()) {
    // No record yet: listReady returns what adopt creates.
    super(record({ state: "Confirmed", nextAttemptAt: new Date("2999-01-01T00:00:00.000Z") }));
  }

  listVaults() {
    this.vaultCalls += 1;
    return Promise.resolve(this.vaults);
  }

  tracked(_organizationId: string, opIds: string[]) {
    return Promise.resolve(new Set(opIds.filter((id) => this.known.has(id))));
  }

  adopt(operation: { organizationId: string; vaultAccountId: string; opId: string; reference: string }, now: Date) {
    if (this.failingVaults.has(operation.vaultAccountId)) return Promise.reject(new Error("db down"));
    this.adopted.push(`${operation.vaultAccountId}:${operation.opId}`);
    this.known.add(operation.opId);
    Object.assign(this.operation, record({ organizationId: operation.organizationId, opId: operation.opId, vaultAccountId: operation.vaultAccountId, agentId: null, agentNearAccountId: null, reference: operation.reference, nextAttemptAt: now }));
    return Promise.resolve(true);
  }
}

function scanning(vaults = [{ organizationId: "org-1", vaultAccountId: "vault.testnet", chainIds: [84532] }], known = new Set<string>()) {
  const store = new ScanningStore(vaults, known);
  const near = new FakeNear(operation());
  near.walletState = { address: Array(20).fill(0x11), in_flight: [Array(32).fill(1)] };
  const base = new FakeBase();
  const guard = { confirmationReport: vi.fn(), failureReport: vi.fn() };
  let now = new Date(nowStart);
  return {
    store, near, base,
    worker: new OperationWorker(store, near, base, { ...config, discoverIntervalMs: 60_000 }, () => now),
    advance(milliseconds: number) { now = new Date(now.getTime() + milliseconds); },
  };
}

describe("operations an agent signed but never settled", () => {
  it("are found in the vault's queue, adopted and settled once final on Base", async () => {
    const test = scanning();
    test.base.receipts.set(originalHash, { status: "success", blockNumber: 99n });
    const result = await test.worker.tick();
    expect(result.adopted).toBe(1);
    expect(test.store.adopted).toEqual([`vault.testnet:${opId}`]);
    expect(test.near.settlements).toBe(1);
    expect(test.store.operation.state).toBe("Confirmed");
  });

  it("are found on the next tick when a block touched the vault, without waiting for the round", async () => {
    const test = scanning();
    test.near.walletState = { address: Array(20).fill(0x11), in_flight: [] };
    test.worker.withNotices(() => true);
    expect((await test.worker.tick()).adopted).toBe(0);
    const rounds = test.store.vaultCalls;
    // Nothing touched, round not due: the vaults are not even listed.
    test.advance(5_000);
    await test.worker.tick();
    expect(test.store.vaultCalls).toBe(rounds);
    // An agent signs: the block reports the vault.
    test.near.walletState = { address: Array(20).fill(0x11), in_flight: [Array(32).fill(1)] };
    test.worker.notice("vault.testnet");
    test.advance(5_000);
    expect((await test.worker.tick()).adopted).toBe(1);
  });

  it("look at a touched vault a second time a little later, then leave it alone", async () => {
    const test = scanning();
    test.near.walletState = { address: Array(20).fill(0x11), in_flight: [] };
    test.worker.withNotices(() => true);
    await test.worker.tick();
    test.worker.notice("vault.testnet");
    test.advance(5_000);
    await test.worker.tick(); // the RPC node's final block is behind: nothing in flight yet
    test.near.walletState = { address: Array(20).fill(0x11), in_flight: [Array(32).fill(1)] };
    test.advance(11_000);
    expect((await test.worker.tick()).adopted).toBe(1);
    const rounds = test.store.vaultCalls;
    test.advance(30_000);
    await test.worker.tick();
    expect(test.store.vaultCalls).toBe(rounds);
  });

  it("leave alone what the worker already follows", async () => {
    const test = scanning(undefined, new Set([opId]));
    const result = await test.worker.tick();
    expect(result.adopted).toBe(0);
    expect(test.store.adopted).toEqual([]);
  });

  it("skip an operation that is no longer in flight on the vault", async () => {
    const test = scanning();
    test.near.operation = { ...test.near.operation, state: "Confirmed" };
    expect((await test.worker.tick()).adopted).toBe(0);
  });

  it("are released after the window when the Base transaction reverted", async () => {
    const test = scanning();
    test.base.receipts.set(originalHash, { status: "reverted", blockNumber: 99n });
    test.near.timestampNs = 10_000_000_000n + 21_600_000_000_000n;
    await test.worker.tick();
    expect(test.near.operation.state).toBe("Unconfirmed");
  });

  it("are scanned at most once per interval", async () => {
    const test = scanning();
    await test.worker.tick();
    await test.worker.tick();
    expect(test.store.vaultCalls).toBe(1);
    test.advance(60_000);
    await test.worker.tick();
    expect(test.store.vaultCalls).toBe(2);
  });

  it("do not stop the scan when one vault fails", async () => {
    const test = scanning([
      { organizationId: "org-1", vaultAccountId: "broken.testnet", chainIds: [84532] },
      { organizationId: "org-2", vaultAccountId: "vault.testnet", chainIds: [84532] },
    ]);
    test.store.failingVaults.add("broken.testnet");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await test.worker.tick();
    errors.mockRestore();
    expect(result.adopted).toBe(1);
    expect(test.store.adopted).toEqual([`vault.testnet:${opId}`]);
  });
});

describe("sponsored execution (EIP-7702)", () => {
  const relayHash = `0x${"33".repeat(32)}` as Hex;
  function sponsored(deadline = 1_000) {
    const test = harness();
    const near = test.near as FakeNear & { settleSponsored: (...a: unknown[]) => Promise<string> };
    const view = near.viewFunction.bind(near);
    const settledLogs: unknown[] = [];
    near.viewFunction = (<T>(id: string, method: string) => method === "get_sponsored_operation" ? Promise.resolve({ deadline } as T)
      : method === "get_evm_executor" ? Promise.resolve(`0x${"cc".repeat(20)}` as T)
      : method === "get_wallet_delegation" ? Promise.resolve(null as T)
      : view<T>(id, method)) as typeof near.viewFunction;
    near.settleSponsored = (_v: unknown, _op: unknown, log: unknown) => { settledLogs.push(log); near.operation = { ...near.operation, state: "Confirmed" }; return Promise.resolve("near-settle-sponsored"); };
    const base = test.base as FakeBase & { relay: (w: Hex, raw: number[] | null) => Promise<Hex>; executedLog: () => Promise<unknown> };
    const relayed: Array<[Hex, number[] | null]> = [];
    base.relay = (w, raw) => { relayed.push([w, raw]); return Promise.resolve(relayHash); };
    base.executedLog = () => Promise.resolve({ blockHash: `0x${"09".repeat(32)}`, blockNumber: 99n, transactionIndex: 2, logIndex: 5 });
    return { ...test, relayed, settledLogs };
  }

  it("relays the signed execute call instead of broadcasting it, then settles on the Executed log once final", async () => {
    const test = sponsored();
    await test.createWorker().tick();
    expect(test.base.broadcasts).toEqual([]);
    expect(test.relayed).toEqual([[`0x${"11".repeat(20)}`, [2, 1]]]);
    expect(test.store.operation).toMatchObject({ state: "Broadcast", txHash: relayHash });

    test.base.receipts.set(relayHash, { status: "success", blockNumber: 99n });
    test.base.finalized = 98n;
    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.settledLogs).toHaveLength(0);
    expect(test.store.operation.lastError).toBe("waiting for foreign-chain finality");

    test.base.finalized = 99n;
    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.settledLogs).toEqual([{ txHash: relayHash, blockHash: `0x${"09".repeat(32)}`, blockNumber: 99n, transactionIndex: 2, logIndex: 5 }]);
    expect(test.store.operation.state).toBe("Confirmed");
  });

  it("sends the wallet's signed authorization along with the first call", async () => {
    const test = sponsored();
    const near = test.near as FakeNear;
    const view = near.viewFunction.bind(near);
    near.viewFunction = (<T>(id: string, method: string) => method === "get_evm_executor" ? Promise.resolve(`0x${"cc".repeat(20)}` as T)
      : method === "get_wallet_delegation" ? Promise.resolve({ executor: Array(20).fill(0xcc), nonce: 1, signature: { big_r: [2, ...Array(32).fill(5)], s: Array(32).fill(6), recovery_id: 0 } } as T)
      : view<T>(id, method)) as typeof near.viewFunction;
    const base = test.base as FakeBase & { code: () => Promise<Hex>; relay: (w: Hex, raw: number[] | null, auth?: unknown) => Promise<Hex> };
    base.code = () => Promise.resolve("0x");
    const auths: unknown[] = [];
    base.relay = (_w, _raw, auth) => { auths.push(auth); return Promise.resolve(relayHash); };
    await test.createWorker().tick();
    expect(auths).toEqual([{ chainId: 84532, address: `0x${"cc".repeat(20)}`, nonce: 1, r: `0x${"05".repeat(32)}`, s: `0x${"06".repeat(32)}`, yParity: 0 }]);
  });

  it("does not relay to a wallet with no code and no authorization to send", async () => {
    const test = sponsored();
    const base = test.base as FakeBase & { code: () => Promise<Hex> };
    base.code = () => Promise.resolve("0x");
    await test.createWorker().tick();
    expect(test.relayed).toEqual([]);
    expect(test.store.operation.lastError).toBe("waiting for the wallet's EIP-7702 delegation");
    base.code = () => Promise.resolve(`0xef0100${"cc".repeat(20)}` as Hex);
    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.relayed).toHaveLength(1);
  });

  it("sends the call again when it was mined but ran nothing", async () => {
    const test = sponsored();
    test.store.operation.txHash = relayHash;
    test.store.operation.broadcastAt = new Date(nowStart);
    test.base.receipts.set(relayHash, { status: "success", blockNumber: 99n });
    (test.base as unknown as { executedLog: () => Promise<null> }).executedLog = () => Promise.resolve(null);
    await test.createWorker().tick();
    expect(test.settledLogs).toEqual([]);
    expect(test.store.operation).toMatchObject({ txHash: null, lastError: `no Executed log in ${relayHash}, sending again` });
    test.advance(1_000);
    await test.createWorker().tick();
    expect(test.relayed).toHaveLength(1);
  });

  it("does not relay after the deadline", async () => {
    const test = sponsored(10); // 10 s; the NEAR block is at 20 s
    await test.createWorker().tick();
    expect(test.relayed).toEqual([]);
    expect(test.store.operation.state).not.toBe("Broadcast");
  });

  it("does not resend or settle a reverted call", async () => {
    const test = sponsored();
    test.store.operation.txHash = relayHash;
    test.store.operation.broadcastAt = new Date(nowStart);
    test.base.receipts.set(relayHash, { status: "reverted", blockNumber: 99n });
    await test.createWorker().tick();
    expect(test.relayed).toEqual([]);
    expect(test.settledLogs).toEqual([]);
    expect(test.store.operation.lastError).toContain("reverted");
  });
});
