import { serializeNep413 } from "@near-wallet-selector/core";
import { describe, expect, it } from "vitest";

import { selectorTransactions } from "./wallets.js";

describe("Wallet Selector 10", () => {
  it("receives near-api-js actions, converted from the console's own", async () => {
    const sent: unknown[] = [];
    const wallet = selectorTransactions({
      signAndSendTransaction: async (input) => {
        sent.push(input);
        return { transaction_outcome: { id: "tx" } };
      },
      signAndSendTransactions: async (input) => {
        sent.push(input);
        return [{ transaction_outcome: { id: "tx" } }];
      },
    });
    const outcome = await wallet.signAndSendTransaction({
      signerId: "ana.testnet",
      receiverId: "vault.testnet",
      actions: [{ type: "FunctionCall", params: { methodName: "pause", args: {}, gas: "50000000000000", deposit: "0" } }],
    });
    expect(outcome.transaction_outcome.id).toBe("tx");
    const action = (sent[0] as { actions: Array<{ functionCall?: { methodName: string; gas: bigint; deposit: bigint } }> }).actions[0];
    expect(action?.functionCall?.methodName).toBe("pause");
    expect(action?.functionCall?.gas).toBe(50_000_000_000_000n);
    expect(action?.functionCall?.deposit).toBe(0n);

    await wallet.signAndSendTransactions({
      transactions: [{ signerId: "ana.testnet", receiverId: "vault.testnet", actions: [{ type: "Transfer", params: { deposit: "1" } }] }],
    });
    const transfer = (sent[1] as { transactions: Array<{ actions: Array<{ transfer?: { deposit: bigint } }> }> }).transactions[0]?.actions[0];
    expect(transfer?.transfer?.deposit).toBe(1n);
  });

  it("serializes a NEP-413 sign-in message as before", () => {
    const nonce = Buffer.alloc(32, 7);
    const bytes = serializeNep413({ message: "Sign in to Euthyna", recipient: "app.euthyna.io", nonce });
    // NEP-413: the payload is prefixed by 2^31 + 413, little endian.
    expect(Array.from(bytes.subarray(0, 4))).toEqual([0x9d, 0x01, 0x00, 0x80]);
    expect(bytes.length).toBeGreaterThan(4 + 32);
  });
});
