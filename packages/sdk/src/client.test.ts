import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { Account, callsOf, checkRequest, checkTransactions, Euthyna, evmOwner } from "./client.js";
import { ownerActionText, ownerChallenge, signRequest, toHex, type OwnerActionInClear } from "./owner-actions.js";

const key = privateKeyToAccount(`0x${"11".repeat(32)}`);
const owner = evmOwner(key);
const VAULT = "acme.euthyna-accounts.testnet";
const DEAD = "0x000000000000000000000000000000000000dEaD";

function action(method: string, args: unknown, id = "ab".repeat(32)): OwnerActionInClear {
  const inClear: OwnerActionInClear = {
    vault: VAULT,
    action_id: id,
    expires_at_ns: "1797012783658000000",
    action: { Calls: { calls: [{ method, args: Buffer.from(JSON.stringify(args)).toString("base64"), gas_tgas: 100 }] } },
  };
  return { ...inClear, text: ownerActionText(inClear) };
}
const transfer = (value: string, target = DEAD) => ({ chain_id: 84532, target: [...Buffer.from(target.slice(2), "hex")], value, calldata: [], gas_limit: "27300", max_fee_per_gas: "50000000", max_priority_fee_per_gas: "1000000" });
const payload = (inClear: OwnerActionInClear, text = inClear.text!) => ({ owner_id: owner.id, ...signRequest(owner.id, inClear.vault, toHex(ownerChallenge(inClear)), text) });

/** An API that holds one action and one account, and records what it is sent. */
function fakeApi(inClear: OwnerActionInClear, shown = payload(inClear)) {
  const sent: Array<{ path: string; body: unknown }> = [];
  let status = "awaiting_signatures";
  const fetcher = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace("/v1", "") + new URL(url).search;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (init?.method && init.method !== "GET") sent.push({ path, body });
    const json = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code });
    if (path.startsWith("/accounts/a1/transactions")) return json({ id: "act1" });
    if (path.startsWith("/actions/act1/signatures")) {
      status = "executed";
      return json({});
    }
    if (path.startsWith("/actions/act1")) return json({ id: "act1", kind: "account.transactions", summary: "Send", status, failure: null, owner_action: inClear, payloads: status === "executed" ? [] : [shown] });
    if (path.startsWith("/operations")) return json({ data: status === "executed" ? [{ id: "op1", status: "sent", network: "eip155:84532", transaction: "0xabc", refusal: null, created_at: new Date().toISOString() }] : [] });
    return json({ error: { code: "not_found", message: path } }, 404);
  }) as typeof fetch;
  const client = new Euthyna({ apiKey: "eut_test", owner, fetch: fetcher, timeoutSeconds: 5 });
  const account = new Account(client, { id: "a1", vault: VAULT, status: "active", wallets: [{ network: "eip155:84532", chain_id: 84532, address: "0x5b3e000000000000000000000000000000009641", status: "active" }] });
  return { account, client, sent };
}

describe("the client", () => {
  it("sends a transaction in one call: proposes, signs what the vault asks, returns the operation", async () => {
    const inClear = action("submit_transactions", { transactions: [transfer("7")] });
    const { account, sent } = fakeApi(inClear);
    const operations = await account.send({ network: "base", to: DEAD, value: 7n });
    expect(operations.map((operation) => [operation.id, operation.transaction])).toEqual([["op1", "0xabc"]]);
    expect(sent.map((call) => call.path)).toEqual(["/accounts/a1/transactions", "/actions/act1/signatures"]);
    expect(sent[0]!.body).toEqual({ transactions: [{ network: "eip155:84532", to: DEAD, value: "7" }] });
    expect(sent[1]!.body).toMatchObject({ owner_id: owner.id, signature: expect.stringMatching(/^0x[0-9a-f]{130}$/) });
  });

  it("signs nothing when the action is not the transaction asked for", async () => {
    // The API answers with an action that sends more, or elsewhere: the owner's key stays out of it.
    for (const args of [{ transactions: [transfer("8")] }, { transactions: [transfer("7", `0x${"22".repeat(20)}`)] }, { transactions: [transfer("7"), transfer("7")] }]) {
      const { account, sent } = fakeApi(action("submit_transactions", args));
      await expect(account.send({ network: "base", to: DEAD, value: 7n })).rejects.toThrow(/not signed/);
      expect(sent.map((call) => call.path)).toEqual(["/accounts/a1/transactions"]);
    }
  });

  it("signs nothing when the request is not the vault's text or challenge for the action", async () => {
    const inClear = action("submit_transactions", { transactions: [transfer("7")] });
    const other = action("submit_transactions", { transactions: [transfer("7000")] }, "cd".repeat(32));
    // Another action's challenge under this action's text, then a text of the API's own.
    for (const shown of [{ ...payload(other, inClear.text!), owner_id: owner.id }, payload(inClear, "Send 7 wei")]) {
      const { account, sent } = fakeApi(inClear, shown);
      await expect(account.send({ network: "base", to: DEAD, value: 7n })).rejects.toThrow(/not signed/);
      expect(sent).toHaveLength(1);
    }
    expect(() => checkRequest(inClear, owner.id, signRequest(owner.id, VAULT, toHex(ownerChallenge(inClear)), inClear.text!))).not.toThrow();
  });

  it("reads an action's calls and compares transactions field by field", () => {
    const inClear = action("submit_transactions", { transactions: [transfer("7")] });
    expect(callsOf(inClear)[0]!.method).toBe("submit_transactions");
    expect(() => checkTransactions(inClear, [{ chainId: 84532, to: DEAD, value: 7n }])).not.toThrow();
    expect(() => checkTransactions(inClear, [{ chainId: 84532, to: DEAD, value: 7n, data: "0x00" }])).toThrow(/not signed/);
    expect(() => checkTransactions(inClear, [{ chainId: 8453, to: DEAD, value: 7n }])).toThrow(/not signed/);
    expect(() => checkTransactions(action("set_owner_delay", {}), [{ chainId: 84532, to: DEAD, value: 7n }])).toThrow(/not signed/);
  });
});
