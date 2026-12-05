/**
 * The EVM chains this server serves. A server serves one network, named by NEAR_NETWORK_ID when
 * the process starts: the test networks on testnet, the main ones on mainnet (`servedEvmChains`).
 */
import { BASE, BASE_SEPOLIA, EUTHYNA_EXECUTORS, type ChainProfile } from "@euthyna/core/roles";
import type { Chain, Hex } from "viem";
import { arbitrum, arbitrumSepolia, avalanche, avalancheFuji, base, baseSepolia, bsc, bscTestnet, mainnet, polygon, polygonAmoy, sepolia } from "viem/chains";

export type ServerNet = "mainnet" | "testnet";

export const netOf = (env: { NEAR_NETWORK_ID?: string }): ServerNet => (env.NEAR_NETWORK_ID === "mainnet" ? "mainnet" : "testnet");

export const BASE_CHAIN_IDS: Record<ServerNet, number> = { testnet: 84532, mainnet: 8453 };
export const ETHEREUM_CHAIN_IDS: Record<ServerNet, number> = { testnet: 11155111, mainnet: 1 };

/**
 * The other EVM chains a wallet can act on: those NEAR MPC attests transactions of
 * (`get_available_foreign_chains` on v1.signer and v1.signer-prod.testnet, read on 4 December
 * 2026), so the vault settles there on MPC's proof, as on Base.
 *
 * `testnet` is null where the vault cannot settle on the test network: it asks MPC for a `Safe`
 * block there, and Polygon Amoy has none (`safe block not found`); on mainnet it asks `Finalized`.
 */
export const MORE_EVM_CHAINS: Array<{ name: string; mainnet: Chain; testnet: Chain | null }> = [
  { name: "arbitrum", mainnet: arbitrum, testnet: arbitrumSepolia },
  { name: "bnb", mainnet: bsc, testnet: bscTestnet },
  { name: "avalanche", mainnet: avalanche, testnet: avalancheFuji },
  { name: "polygon", mainnet: polygon, testnet: null },
];
export const VIEM_CHAINS: Record<number, Chain> = Object.fromEntries(
  [baseSepolia, sepolia, base, mainnet, ...MORE_EVM_CHAINS.flatMap((chain) => [chain.mainnet, ...(chain.testnet ? [chain.testnet] : [])])].map((chain) => [chain.id, chain]),
);

/**
 * The EVM chains this server offers wallets on, Base first. On testnet: every chain with a test
 * network the vault settles on (its public endpoints are built in). On mainnet: Base, Ethereum,
 * and each other chain whose endpoints are configured (`EVM_RPC_URLS_<chain id>`): none is built in.
 */
export function servedEvmChains(env: Record<string, string | undefined> = process.env): number[] {
  const net = netOf(env);
  const more = MORE_EVM_CHAINS.flatMap((chain) => {
    const served = chain[net];
    return served && (net === "testnet" || env[`EVM_RPC_URLS_${served.id}`]) ? [served.id] : [];
  });
  return [BASE_CHAIN_IDS[net], ETHEREUM_CHAIN_IDS[net], ...more];
}


/** This process's network and chains. */
export const SERVER_NET: ServerNet = netOf(process.env);
export const BASE_CHAIN_ID = BASE_CHAIN_IDS[SERVER_NET];
export const ETHEREUM_CHAIN_ID = ETHEREUM_CHAIN_IDS[SERVER_NET];
/** Base's tokens and protocols on this network. */
export const BASE_PROFILE: ChainProfile = SERVER_NET === "mainnet" ? BASE : BASE_SEPOLIA;
/** The executor wallets delegate to on this network's Base, or null where it is not deployed. */
export const BASE_EXECUTOR: Hex | null = EUTHYNA_EXECUTORS[BASE_CHAIN_ID] ?? null;

const EXPLORERS: Record<number, string> = {
  84532: "https://sepolia.basescan.org", 8453: "https://basescan.org", 11155111: "https://sepolia.etherscan.io", 1: "https://etherscan.io",
  // The explorer viem names for each of the other chains.
  ...Object.fromEntries(MORE_EVM_CHAINS.flatMap((chain) => [chain.mainnet, ...(chain.testnet ? [chain.testnet] : [])]).flatMap((chain) => (chain.blockExplorers ? [[chain.id, chain.blockExplorers.default.url]] : []))),
};
export const evmExplorer = (chainId: number) => EXPLORERS[chainId] ?? "https://basescan.org";
export const nearExplorer = () => (SERVER_NET === "mainnet" ? "https://nearblocks.io" : "https://testnet.nearblocks.io");
