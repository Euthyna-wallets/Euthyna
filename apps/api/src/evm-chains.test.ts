import { afterEach, describe, expect, it, vi } from "vitest";

const load = async (network: string | undefined) => {
  vi.resetModules();
  if (network === undefined) delete process.env.NEAR_NETWORK_ID;
  else process.env.NEAR_NETWORK_ID = network;
  return import("./evm-chains.js");
};
const before = process.env.NEAR_NETWORK_ID;
afterEach(() => {
  if (before === undefined) delete process.env.NEAR_NETWORK_ID;
  else process.env.NEAR_NETWORK_ID = before;
});

describe("the chains a server serves", () => {
  it("are the test networks unless the process is told mainnet", async () => {
    const chains = await load(undefined);
    expect([chains.SERVER_NET, chains.BASE_CHAIN_ID, chains.ETHEREUM_CHAIN_ID]).toEqual(["testnet", 84532, 11155111]);
    expect(chains.BASE_PROFILE.name).toBe("Base Sepolia");
    expect(chains.BASE_EXECUTOR).toBe("0x76bb5c47b0759af0300afeea954fa837a96675ed");
    expect(chains.evmExplorer(84532)).toBe("https://sepolia.basescan.org");
  });

  it("are Base and Ethereum on mainnet, with Circle's tokens and the executor deployed there", async () => {
    const chains = await load("mainnet");
    expect([chains.SERVER_NET, chains.BASE_CHAIN_ID, chains.ETHEREUM_CHAIN_ID]).toEqual(["mainnet", 8453, 1]);
    expect(chains.BASE_PROFILE.chainId).toBe(8453);
    expect(Object.fromEntries(chains.BASE_PROFILE.tokens.map((token) => [token.symbol, token.address]))).toEqual({
      USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      WETH: "0x4200000000000000000000000000000000000006",
      EURC: "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42",
    });
    expect(chains.BASE_EXECUTOR).toBe("0xad20b890eabbf6087bde1deea68dba7201d3ac22");
    expect(chains.VIEM_CHAINS[chains.BASE_CHAIN_ID]!.name).toBe("Base");
    expect(chains.nearExplorer()).toBe("https://nearblocks.io");
  });

  it("offers wallets on the chains NEAR MPC attests: all of them on testnet but Polygon, on mainnet those with endpoints", async () => {
    const chains = await load(undefined);
    // Polygon Amoy has no `safe` block, which the vault asks MPC for on testnet.
    expect(chains.servedEvmChains({})).toEqual([84532, 11155111, 421614, 97, 43113]);
    expect(chains.servedEvmChains({ NEAR_NETWORK_ID: "mainnet" })).toEqual([8453, 1]);
    expect(chains.servedEvmChains({ NEAR_NETWORK_ID: "mainnet", EVM_RPC_URLS_137: "https://polygon.example", EVM_RPC_URLS_42161: "https://arbitrum.example" })).toEqual([8453, 1, 42161, 137]);
    expect(chains.evmExplorer(43113)).toBe("https://testnet.snowtrace.io");
    expect(chains.VIEM_CHAINS[97]!.nativeCurrency.symbol).toBe("tBNB");
  });
});
