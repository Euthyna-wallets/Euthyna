/**
 * The EVM chains this server serves. A server serves one network, named by NEAR_NETWORK_ID when
 * the process starts: Base Sepolia and Sepolia on testnet, Base and Ethereum on mainnet.
 */
import { BASE, BASE_SEPOLIA, EUTHYNA_EXECUTORS, type ChainProfile } from "@euthyna/sdk/roles";
import type { Chain, Hex } from "viem";
import { base, baseSepolia, mainnet, sepolia } from "viem/chains";

export type ServerNet = "mainnet" | "testnet";

export const netOf = (env: { NEAR_NETWORK_ID?: string }): ServerNet => (env.NEAR_NETWORK_ID === "mainnet" ? "mainnet" : "testnet");

export const BASE_CHAIN_IDS: Record<ServerNet, number> = { testnet: 84532, mainnet: 8453 };
export const ETHEREUM_CHAIN_IDS: Record<ServerNet, number> = { testnet: 11155111, mainnet: 1 };
export const VIEM_CHAINS: Record<number, Chain> = { 84532: baseSepolia, 11155111: sepolia, 8453: base, 1: mainnet };

/** This process's network and chains. */
export const SERVER_NET: ServerNet = netOf(process.env);
export const BASE_CHAIN_ID = BASE_CHAIN_IDS[SERVER_NET];
export const ETHEREUM_CHAIN_ID = ETHEREUM_CHAIN_IDS[SERVER_NET];
/** Base's tokens and protocols on this network. */
export const BASE_PROFILE: ChainProfile = SERVER_NET === "mainnet" ? BASE : BASE_SEPOLIA;
/** The executor wallets delegate to on this network's Base, or null where it is not deployed. */
export const BASE_EXECUTOR: Hex | null = EUTHYNA_EXECUTORS[BASE_CHAIN_ID] ?? null;

const EXPLORERS: Record<number, string> = { 84532: "https://sepolia.basescan.org", 8453: "https://basescan.org", 11155111: "https://sepolia.etherscan.io", 1: "https://etherscan.io" };
export const evmExplorer = (chainId: number) => EXPLORERS[chainId] ?? "https://basescan.org";
export const nearExplorer = () => (SERVER_NET === "mainnet" ? "https://nearblocks.io" : "https://testnet.nearblocks.io");
