import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AGENT_FUNCTION_CALL_METHODS,
  decodeNearSuccessValue,
  FileAgentKeyStore,
  HttpAgentApi,
  MandateAgentClient,
  omniRolesPaymentRequest,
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

function fixture(apiStatus = 200) {
  const calls: string[] = [];
  const vault: VaultGateway = {
    prepare: async () => {
      calls.push("prepare");
      return { op_id: opId, state: "Prepared" };
    },
    authorize: async () => {
      calls.push("authorize");
      return "near-authorize-hash";
    },
    cancelPrepared: async () => {
      calls.push("cancel_prepared");
      return "near-cancel-prepared";
    },
    cancelNonce: async () => {
      calls.push("cancel_nonce");
      return "near-cancel-hash";
    },
  };
  const api: AgentApiGateway = {
    // Gas is quoted only when callers omit EIP-1559 fields.
    gasQuote: async () => {
      calls.push("gas_quote");
      return {
        gas: {
          gasLimit: "200000",
          maxFeePerGas: "20000000000",
          maxPriorityFeePerGas: "1000000000",
          sufficientBalance: true,
        },
        warnings: [],
      };
    },
    checkPayment: async () => {
      calls.push("check");
      if (apiStatus === 200) return { status: 200, body: { ok: true } };
      if (apiStatus === 202) return { status: 202, body: { escalationId: "esc-1", reasons: ["bank details changed"] } };
      return { status: 422, body: { error: "recipient_not_allowed", message: "recipient not allowed" } };
    },
    recordAuthorization: async (_operation, hash) => {
      calls.push(`record_authorization:${hash}`);
      return {};
    },
    recordCancellation: async (_operation, hash) => {
      calls.push(`record_cancellation:${hash}`);
      return {};
    },
    status: async () => ({ status: "Confirmed" }),
  };
  return { client: new MandateAgentClient(vault, api), calls };
}

describe("MandateAgentClient", () => {
  it("automatically registers the finalized authorize transaction hash", async () => {
    const { client, calls } = fixture();
    await expect(client.pay(intent)).resolves.toMatchObject({
      outcome: "authorized",
      nearTransactionHash: "near-authorize-hash",
    });
    expect(calls).toEqual([
      "prepare",
      "check",
      "authorize",
      "record_authorization:near-authorize-hash",
    ]);
  });


  it("quotes Base gas before prepare when the caller omits EIP-1559 fields", async () => {
    const { client, calls } = fixture();
    await client.pay({
      token: intent.token,
      recipient: intent.recipient,
      amount: intent.amount,
      reference: intent.reference,
    });
    expect(calls).toEqual([
      "gas_quote",
      "prepare",
      "check",
      "authorize",
      "record_authorization:near-authorize-hash",
    ]);
  });
  it("prepares under the role the dry run found, as Zodiac's execTransactionWithRole", async () => {
    const roles: Array<string | undefined> = [];
    const asked: Array<string | undefined> = [];
    const vault = {
      prepare: async (_intent: unknown, role?: string) => { roles.push(role); return { op_id: Array(32).fill(7), state: "Prepared" }; },
      authorize: async () => "near-tx",
      cancelNonce: async () => "x",
    };
    const api = {
      gasQuote: async (_input: unknown, role?: string) => { asked.push(role); return { gas: { gasLimit: "1", maxFeePerGas: "1", maxPriorityFeePerGas: "1", sufficientBalance: true }, warnings: [] } as never; },
      check: async (_request: unknown, role?: string) => ({ allowed: true, refusedBy: null, reason: null, explanation: null, requires_delay: false, requires_cosign: false, role: role ?? "ops-base" }),
      checkPayment: async () => ({ status: 200, body: {} }),
      recordAuthorization: async () => ({}),
      recordCancellation: async () => ({}),
      status: async () => ({}),
    };
    const client = new MandateAgentClient(vault, api);
    await client.pay({ token: intent.token, recipient: intent.recipient, amount: intent.amount, reference: intent.reference });
    await client.pay(intent, undefined, { role: "ops-solana" });
    expect(asked).toEqual(["ops-base"]);
    expect(roles).toEqual(["ops-base", "ops-solana"]);
  });

  it("does not authorize a refusal and releases the prepared operation", async () => {
    const refused = fixture(422);
    await expect(refused.client.pay(intent)).resolves.toMatchObject({ outcome: "refused" });
    expect(refused.calls).toEqual(["prepare", "check", "cancel_prepared"]);
  });

  it("lets the agent call cancel_nonce and registers its NEAR hash", async () => {
    const { client, calls } = fixture();
    await expect(client.cancel(opId)).resolves.toMatchObject({ nearTransactionHash: "near-cancel-hash" });
    expect(calls).toEqual(["cancel_nonce", "record_cancellation:near-cancel-hash"]);
  });

  it("puts authorization and cancellation transactions on their operation, as the contract writes them", async () => {
    const requests: Array<{ url: string; method: string | undefined; body: unknown }> = [];
    const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) as unknown });
      return new Response(JSON.stringify({ state: "PossiblySigned" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const api = new HttpAgentApi("http://localhost:3000", "agent-key", fetcher as typeof fetch);
    await api.recordAuthorization(opId, "near-authorize");
    await api.recordCancellation(opId, "near-cancel");
    expect(requests).toEqual([
      {
        url: `http://localhost:3000/v1/operations/${"01".repeat(32)}/authorization`,
        method: "PUT",
        body: { transaction: "near-authorize" },
      },
      {
        url: `http://localhost:3000/v1/operations/${"01".repeat(32)}/cancellation`,
        method: "PUT",
        body: { transaction: "near-cancel" },
      },
    ]);
  });

  it("decodes the NEAR SuccessValue returned by prepare", () => {
    const prepared = { op_id: opId, state: "Prepared" };
    expect(decodeNearSuccessValue({
      status: { SuccessValue: Buffer.from(JSON.stringify(prepared)).toString("base64") },
    })).toEqual(prepared);
  });
});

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
      "execute_solana",
      "settle_solana",
      "release_solana_unconfirmed",
      "execute_near",
      "release_near_unconfirmed",
      "request_bank_payout",
      "execute_near_call",
      "release_near_call_unconfirmed",
      "execute_solana_program",
      "settle_solana_program",
      "release_solana_program_unconfirmed",
      "execute_hyperliquid",
      "sign_typed_data",
      "execute_bitcoin",
      "start_owner_bitcoin_input",
    ]);
  });

  it("encodes a direct ERC-20 transfer from the shared chain wallet", () => {
    const request = omniRolesPaymentRequest(intent, 84_532);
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

describe("revenue sharing by an agent", () => {
  it("prepares exactly the bridge call the API built, then asks the Guard and authorizes", async () => {
    const prepared: unknown[] = [];
    const vault = {
      prepare: async () => { throw new Error("not a transfer"); },
      prepareRequest: async (request: unknown) => { prepared.push(request); return { op_id: Array(32).fill(7), state: "Prepared" }; },
      authorize: async () => "near-tx",
      cancelNonce: async () => "x",
    };
    const api = {
      gasQuote: async () => { throw new Error("unused"); },
      checkPayment: async () => ({ status: 200, body: { ok: true } }),
      recordAuthorization: async () => ({}),
      recordCancellation: async () => ({}),
      status: async () => ({}),
      shareRevenue: async (amountWei: string) => ({
        chainId: 84532,
        to: "0xa56b860017152cD296ad723E8409Abd6e5D86d4d" as const,
        data: "0xdeb915b8" as const,
        value: (BigInt(amountWei) + 10n).toString(),
        allowanceAmount: (BigInt(amountWei) + 10n).toString(),
        gasLimit: "500000",
        maxFeePerGas: "1000000",
        maxPriorityFeePerGas: "1000",
        recipient: "near:acme-shares.testnet",
        bridgeFee: "10",
        sharesAccountId: "acme-shares.testnet",
      }),
    };
    const result = await new MandateAgentClient(vault, api).shareRevenue("1000", "REV-1");
    expect(result).toMatchObject({ outcome: "authorized", recipient: "near:acme-shares.testnet", bridgeFee: "10" });
    expect(prepared[0]).toMatchObject({ chain_id: 84532, value: "1010", allowance_amount: "1010", reference: "REV-1", calldata: [0xde, 0xb9, 0x15, 0xb8] });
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
