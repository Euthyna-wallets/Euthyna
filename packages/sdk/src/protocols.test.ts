import { getAddress } from "viem";
import { describe, expect, it } from "vitest";

import { CHAINS, compileRegistryAction, REGISTRY, registryView } from "./protocols.js";
import { aaveSupplySheet, allowanceKey, BASE_SEPOLIA, compileRole, evmCallSheet, uniswapV3Sheet, type RoleBlock, type RuleChange } from "./roles.js";

const compile = (blocks: RoleBlock[]) => compileRole({ name: "treasury", blocks, members: [] }, BASE_SEPOLIA);
const permissionsOf = (changes: RuleChange[]) =>
  (changes.find((change) => "SetRole" in change) as { SetRole: { config: { permissions: Array<{ chain_id: number; allow_value: boolean; conditions: unknown[]; selector: number[] }> } } }).SetRole.config.permissions;

const POOL = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

describe("evm-call blocks", () => {
  const key = allowanceKey("treasury", "evm-call-1");

  it("check each argument as the hand-written sheets do", () => {
    const supply = evmCallSheet({ kind: "evm-call", chainId: 1, target: POOL, signature: "supply(address,uint256,address,uint16)", args: [{ oneOf: [USDC] }, "budget", "vault", "pass"], budget: { amount: "1", periodDays: 1 }, budgetDecimals: 6 }, key);
    expect(supply.sheet).toEqual(aaveSupplySheet(POOL, [USDC], key));
    expect(supply.allowValue).toBe(false);
  });

  it("check a tuple's fields, in the order the vault reads them", () => {
    const router = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
    const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
    const swap = evmCallSheet({
      kind: "evm-call", chainId: 1, target: router,
      signature: "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))",
      args: [{ tuple: [{ oneOf: [USDC] }, { oneOf: [WETH] }, "pass", "vault", "budget", { gt: "0" }, "pass"] }],
      budget: { amount: "1", periodDays: 1 }, budgetDecimals: 6,
    }, key);
    expect(swap.sheet).toEqual(uniswapV3Sheet(router, USDC, [WETH], key));
  });

  it("draw a payable call's value from the budget", () => {
    const stake = evmCallSheet({ kind: "evm-call", chainId: 999, target: "0x393D0B87Ed38fc779FD9611144aE649BA6082109", signature: "stake()", args: [], value: "budget", budget: { amount: "1", periodDays: 1 } }, key);
    expect(stake.allowValue).toBe(true);
    expect(stake.sheet.conditions).toHaveLength(2);
    expect(stake.sheet.conditions[1]).toMatchObject({ parent: 0, paramType: 6, operator: 28 });
  });

  it("refuse what they cannot check", () => {
    const base = { kind: "evm-call" as const, chainId: 1, target: POOL as `0x${string}` };
    expect(() => evmCallSheet({ ...base, signature: "multicall(bytes[])", args: ["pass"] }, null)).toThrow(/static/);
    expect(() => evmCallSheet({ ...base, signature: "withdraw(address,uint256,address)", args: ["pass", "pass"] }, null)).toThrow(/3 arguments/);
    expect(() => evmCallSheet({ ...base, signature: "withdraw(address,uint256,address)", args: ["vault", "vault", "vault"] }, null)).toThrow(/address/);
    expect(() => evmCallSheet({ ...base, signature: "withdraw(address,uint256,address)", args: ["pass", "budget", "vault"] }, null)).toThrow(/budget/);
    expect(() => compile([{ ...base, signature: "withdraw(address,uint256,address)", args: ["pass", "pass", "vault"], budget: { amount: "1", periodDays: 1 } }])).toThrow(/not drawn on/);
  });

  it("compile on their own chain, with an approval capped at the budget", () => {
    const changes = compile([{ kind: "evm-call", chainId: 1, target: POOL, signature: "supply(address,uint256,address,uint16)", args: [{ oneOf: [USDC] }, "budget", "vault", "pass"], budget: { amount: "250", periodDays: 7 }, budgetDecimals: 6, approve: USDC }]);
    const permissions = permissionsOf(changes);
    expect(permissions.map((item) => item.chain_id)).toEqual([1, 1]);
    const allowance = changes.find((change) => "SetAllowance" in change) as { SetAllowance: { balance: string } };
    expect(allowance.SetAllowance.balance).toBe("250000000");
  });
});

describe("the registry", () => {
  it("names every address in its checksummed form, with a source and a check date", () => {
    for (const entry of REGISTRY) {
      for (const deployment of entry.deployments) {
        expect(CHAINS[deployment.chain]).toBeDefined();
        for (const contract of deployment.contracts) {
          if (deployment.chain.startsWith("eip155:")) expect(contract.address).toBe(getAddress(contract.address));
          expect(contract.source.url).toMatch(/^https:\/\//);
          expect(contract.verified).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        }
        for (const token of deployment.tokens) if (deployment.chain.startsWith("eip155:")) expect(token.address).toBe(getAddress(token.address));
      }
    }
  });

  it("pins what each upgradeable EVM contract runs", () => {
    for (const entry of REGISTRY) for (const deployment of entry.deployments) {
      if (!deployment.chain.startsWith("eip155:")) continue;
      for (const contract of deployment.contracts) expect(contract.codeHash, `${entry.id} ${contract.address}`).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });

  it("compiles every action into blocks the vault accepts", () => {
    for (const entry of REGISTRY) for (const deployment of entry.deployments) for (const action of deployment.actions) {
      const tokens = action.kind === "evm-call" ? action.tokens?.slice(0, 1) : undefined;
      const tokensOut = action.kind === "evm-call" ? action.tokensOut?.filter((symbol) => symbol !== tokens?.[0]).slice(0, 1) : undefined;
      const blocks = compileRegistryAction(entry.id, deployment.chain, action.id, { ...(tokens ? { tokens } : {}), ...(tokensOut ? { tokensOut } : {}), ...(action.budget === "none" ? {} : { budget: { amount: "1", periodDays: 1 } }) });
      expect(blocks.length, `${entry.id} ${action.id}`).toBeGreaterThan(0);
      expect(() => compile(blocks), `${entry.id} ${deployment.chain} ${action.id}`).not.toThrow();
    }
  });

  it("give the NEAR deposit and the SOL staked as budgets", () => {
    const [near] = compileRegistryAction("meta-pool", "near:mainnet", "stake", { budget: { amount: "10", periodDays: 1 } });
    expect(near).toMatchObject({ kind: "near-call", contract: "meta-pool.near", method: "deposit_and_stake", maxDeposit: "10000000000000000000000000", chargeFrom: "deposit" });
    const [sol] = compileRegistryAction("jito", "solana:mainnet", "stake", { budget: { amount: "2.5", periodDays: 7 } });
    expect(sol).toMatchObject({ kind: "solana-program", program: "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy", discriminator: "0x0e", budget: { amount: "2500000000" }, chargeOffset: 1 });
  });

  it("refuse a token the action does not offer", () => {
    expect(() => compileRegistryAction("compound-v3", "eip155:1", "supply", { tokens: ["WETH"], budget: { amount: "1", periodDays: 1 } })).toThrow(/no token WETH|not offered/);
    expect(() => compileRegistryAction("aave-v3", "eip155:999", "supply", {})).toThrow(/no supply/);
  });

  it("serves each network's deployments", () => {
    expect(registryView("testnet")).toEqual([]);
    expect(registryView("mainnet").map((entry) => entry.id)).toContain("jito");
  });
});
