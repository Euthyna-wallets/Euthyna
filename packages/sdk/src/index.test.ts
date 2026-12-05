import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AGENT_FUNCTION_CALL_METHODS,
  decodeNearSuccessValue,
  FileAgentKeyStore,
  HttpAgentApi,
  vaultPaymentRequest,
  proposedAgentAccountId,
  type AgentApiGateway,
  type PaymentIntent,
  type VaultGateway,
} from "./index.js";

const opId = Array(32).fill(1) as number[];
const intent: PaymentIntent = {
  token: Array(20).fill(2),
  recipient: Array(20).fill(3),
  amount: "1000000",
  reference: "INV-1",
  gas_limit: "200000",
  max_fee_per_gas: "20000000000",
  max_priority_fee_per_gas: "1000000000",
};


describe("NEAR results", () => {
  it("decodes the NEAR SuccessValue returned by prepare", () => {
    const prepared = { op_id: opId, state: "Prepared" };
    expect(decodeNearSuccessValue({
      status: { SuccessValue: Buffer.from(JSON.stringify(prepared)).toString("base64") },
    })).toEqual(prepared);
  });});

describe("FileAgentKeyStore", () => {
  it("creates and reuses a client-side ed25519 key file with owner-only permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mandateos-sdk-"));
    const path = join(directory, "agent-key.json");
    const store = new FileAgentKeyStore(path);
    const created = await store.loadOrCreate("testnet", "agent.testnet");
    const loaded = await store.loadOrCreate("testnet", "agent.testnet");
    expect(loaded).toEqual(created);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ publicKey: created.publicKey });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

describe("OmniRoles SDK", () => {
  it("derives the account id and exposes only member-authorized FunctionCall methods", () => {
    expect(proposedAgentAccountId("Compta Bot", "mandateos.testnet")).toBe("compta-bot-agent.mandateos.testnet");
    const first = proposedAgentAccountId("Compta Bot", "mandateos.testnet", "org-1");
    expect(first).toMatch(/^compta-bot-[0-9a-f]{6}-agent\.mandateos\.testnet$/);
    expect(proposedAgentAccountId("Compta Bot", "mandateos.testnet", "org-2")).not.toBe(first);
    expect(AGENT_FUNCTION_CALL_METHODS).toEqual([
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
    ]);
  });

  it("encodes a direct ERC-20 transfer from the shared chain wallet", () => {
    const request = vaultPaymentRequest(intent, 84_532);
    expect(request).toMatchObject({
      chain_id: 84_532,
      target: intent.token,
      value: "0",
      allowance_amount: intent.amount,
      reference: intent.reference,
    });
    expect(request.calldata.slice(0, 4)).toEqual([0xa9, 0x05, 0x9c, 0xbb]);
    expect(request.calldata.slice(16, 36)).toEqual(intent.recipient);
    expect(BigInt(`0x${Buffer.from(request.calldata.slice(36)).toString("hex")}`)).toBe(1_000_000n);
  });
});

describe("HttpAgentApi and the public API", () => {
  const opId = Array(32).fill(1);
  const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("submits a prepared operation and reads a refusal in the contract's error shape", async () => {
    const accepted = new HttpAgentApi("http://api", "k", reply(202, { id: "01".repeat(32), status: "prepared" }) as typeof fetch);
    expect((await accepted.checkPayment(opId)).status).toBe(200);
    const refused = new HttpAgentApi("http://api", "k", reply(422, { error: { code: "recipient_refused", message: "not a supplier", details: { reasons: ["not a supplier"] } } }) as typeof fetch);
    expect(await refused.checkPayment(opId)).toEqual({ status: 422, body: { error: "recipient_refused", message: "not a supplier", reasons: ["not a supplier"] } });
  });

  it("checks a call as the contract's OperationRequest", async () => {
    let sent: unknown;
    const api = new HttpAgentApi("http://api", "k", (async (_url: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ allowed: false, reason: "ERR_TARGET", refused_by: "vault", requires_delay: false, requires_cosign: false, wallet_busy: false }), { status: 200 });
    }) as typeof fetch);
    const verdict = await api.check({ chain_id: 84532, target: Array(20).fill(17), value: "0", calldata: [0xa9, 0x05], allowance_amount: "5", reference: "r1", gas_limit: "0", max_fee_per_gas: "0", max_priority_fee_per_gas: "0" });
    expect(sent).toEqual({ kind: "call", network: "eip155:84532", to: `0x${"11".repeat(20)}`, data: "0xa905", value: "0", allowance_amount: "5", reference: "r1", gas_limit: "0", max_fee_per_gas: "0", max_priority_fee_per_gas: "0" });
    expect(verdict).toMatchObject({ allowed: false, refusedBy: "vault", reason: "ERR_TARGET" });
  });
});
