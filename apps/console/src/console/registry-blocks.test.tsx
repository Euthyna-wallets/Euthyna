// @vitest-environment jsdom
import { REGISTRY } from "@euthyna/core/protocols";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { evmCallBlockInput, loadFunctions, newEvmCall, RegistryPicker, registryBlockInputs, type RegistryDraft } from "./pages/registry-blocks.js";

afterEach(cleanup);

describe("registry blocks", () => {
  it("compile an action into the API's blocks, the approval with it", () => {
    const draft: RegistryDraft = { kind: "registry", entry: "aave-v3", name: "Aave V3 · Supply", chain: "eip155:8453", action: "supply", tokens: ["USDC"], tokensOut: [], budget: { amount: "500", periodDays: 7 } };
    const [block] = registryBlockInputs(draft) as Array<Record<string, unknown>>;
    expect(block).toMatchObject({ kind: "evm-call", chainId: 8453, target: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5", signature: "supply(address,uint256,address,uint16)", approve: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", budgetDecimals: 6, budget: { amount: "500", periodDays: 7 } });
  });

  it("say what is missing", () => {
    const draft: RegistryDraft = { kind: "registry", entry: "aave-v3", name: "", chain: "eip155:8453", action: "supply", tokens: ["USDC"], tokensOut: [], budget: { amount: "", periodDays: 7 } };
    expect(() => registryBlockInputs(draft)).toThrow(/budget/);
  });

  it("only let a role on this server's network be added", () => {
    const pick = vi.fn();
    const { rerender } = render(<RegistryPicker entries={REGISTRY} network="testnet" onPick={pick} onCancel={() => {}} />);
    expect(screen.getByText(/this server runs on testnet/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Add this action" }) as HTMLButtonElement).disabled).toBe(true);
    rerender(<RegistryPicker entries={REGISTRY} network="mainnet" onPick={pick} onCancel={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Add this action" }));
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({ kind: "registry", entry: REGISTRY[0]!.id }));
  });
});

describe("a contract call by hand", () => {
  it("is read argument by argument", () => {
    const draft = { ...newEvmCall(), chainId: "1", target: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2", signature: "withdraw(address,uint256,address)", args: [{ mode: "oneOf" as const, value: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" }, { mode: "pass" as const, value: "" }, { mode: "vault" as const, value: "" }] };
    expect(evmCallBlockInput(draft)).toEqual({ kind: "evm-call", chainId: 1, target: draft.target, signature: draft.signature, args: [{ oneOf: ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"] }, "pass", "vault"] });
    expect(() => evmCallBlockInput({ ...draft, args: draft.args.slice(0, 2) })).toThrow(/3 argument/);
    expect(() => evmCallBlockInput({ ...draft, chainId: "x" })).toThrow(/Chain id/);
  });

  it("finds a verified contract's functions on Sourcify, a proxy's in its implementation", async () => {
    const answers: Record<string, unknown> = {
      "0x0000000000000000000000000000000000000001": { abi: [], proxyResolution: { isProxy: true, implementations: [{ address: "0x0000000000000000000000000000000000000002" }] } },
      "0x0000000000000000000000000000000000000002": {
        abi: [
          { type: "function", name: "supply", stateMutability: "nonpayable", inputs: [{ name: "asset", type: "address" }, { name: "amount", type: "uint256" }] },
          { type: "function", name: "stake", stateMutability: "payable", inputs: [] },
          { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }] },
          { type: "function", name: "multicall", stateMutability: "nonpayable", inputs: [{ type: "bytes[]" }] },
          { type: "event", name: "Supplied", inputs: [] },
        ],
      },
    };
    const fetcher = vi.fn(async (url: string) => {
      const address = /\/1\/(0x[0-9a-f]{40})/.exec(url)![1]!;
      return new Response(JSON.stringify(answers[address]), { status: 200 });
    }) as unknown as typeof fetch;
    const functions = await loadFunctions(1, "0x0000000000000000000000000000000000000001", fetcher);
    expect(functions.map((item) => item.signature)).toEqual(["stake()", "supply(address,uint256)"]);
    expect(functions[0]!.payable).toBe(true);
    const missing = vi.fn(async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
    await expect(loadFunctions(1, "0x0000000000000000000000000000000000000003", missing)).rejects.toThrow(/not verified/);
  });
});
