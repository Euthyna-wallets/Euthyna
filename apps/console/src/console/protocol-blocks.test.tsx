// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { BlockEditor, blockInputs, newBlock, type BlockDraft } from "./pages/RolesPage.js";
const blockInput = (block: BlockDraft) => blockInputs(block)[0];
import { parseNearConditions, parseSolanaAccounts, parseSolanaData, protocolBlockInput, type ProtocolDraft } from "./pages/protocol-blocks.js";

afterEach(cleanup);

describe("NEAR call conditions as typed", () => {
  it("read each operator", () => {
    expect(parseNearConditions('receiver_id = "v2.ref-finance.near"\namount <= 5000000\nmsg.@json.actions.0.token_out in "wrap.near", "a,b.near"\nmemo absent\naccount_id is vault\n# a comment')).toEqual([
      { path: ["receiver_id"], check: { op: "eq", value: '"v2.ref-finance.near"' } },
      { path: ["amount"], check: { op: "lte", value: "5000000" } },
      { path: ["msg", "@json", "actions", "0", "token_out"], check: { op: "one_of", value: ['"wrap.near"', '"a,b.near"'] } },
      { path: ["memo"], check: { op: "absent" } },
      { path: ["account_id"], check: { op: "is_vault" } },
    ]);
  });

  it("say what is wrong", () => {
    expect(() => parseNearConditions("receiver_id = wrap.near")).toThrow(/strings take quotes/);
    expect(() => parseNearConditions("amount < 5")).toThrow(/not understood/);
    expect(() => parseNearConditions("amount <= five")).toThrow(/integer/);
  });
});

describe("Solana rules as typed", () => {
  it("read accounts and data fields", () => {
    expect(parseSolanaAccounts("0 vault token Mint1111111111111111111111111111111111\n1 one of A, B\n2 vault")).toEqual([
      { index: 0, is: { vaultTokenAccount: "Mint1111111111111111111111111111111111" } },
      { index: 1, is: { oneOf: ["A", "B"] } },
      { index: 2, is: "vault" },
    ]);
    expect(parseSolanaData("1 u64_le <= 5000000\n9 address is vault\n0 u8 = 0x03")).toEqual([
      { offset: 1, field: "u64_le", check: { lte: "5000000" } },
      { offset: 9, field: "address", check: "is_vault" },
      { offset: 0, field: "u8", check: { eq: "0x03" } },
    ]);
  });
});

describe("protocol blocks sent to the API", () => {
  it("carry a budget only when one is given", () => {
    const near = { ...(newBlock("near-call") as ProtocolDraft & { kind: "near-call" }), contract: "usdc.near", conditions: "amount <= 5" };
    expect(protocolBlockInput(near)).not.toHaveProperty("budget");
    expect(protocolBlockInput({ ...near, budget: "5000000" })).toMatchObject({ budget: { amount: "5000000", periodDays: 1 }, chargeFrom: { arg: ["amount"] } });
    const hl = { ...(newBlock("hyperliquid") as ProtocolDraft & { kind: "hyperliquid" }), assets: "0, 3", maxSize: "0.5", maxNotionalUsd: "5000", side: "sell" as const };
    expect(protocolBlockInput(hl)).toMatchObject({ kind: "hyperliquid", assets: [0, 3], side: "sell", reduceOnly: false, maxLeverage: 1 });
    expect(blockInput(newBlock("wrap"))).toEqual(newBlock("wrap"));
  });
});

describe("the block editor", () => {
  it("edits a Hyperliquid block in place", () => {
    function Host() {
      const [block, setBlock] = useState<BlockDraft>(newBlock("hyperliquid"));
      return (
        <>
          <BlockEditor block={block} payees={[]} onChange={setBlock} onRemove={() => {}} />
          <output data-testid="out">{JSON.stringify(block)}</output>
        </>
      );
    }
    render(<Host />);
    expect(screen.getByText("Trade on Hyperliquid")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Assets/), { target: { value: "0" } });
    fireEvent.click(screen.getByLabelText("Reduce-only"));
    const out = JSON.parse(screen.getByTestId("out").textContent!);
    expect(out).toMatchObject({ assets: "0", reduceOnly: true });
  });
});
