/**
 * Every chain the API reads or writes is reached through a list of endpoints, tried in order:
 * the first one that answers serves the call, one that is down, refuses for its rate or does not
 * answer in time is skipped for the next. A chain error (a revert, an unknown account) is the
 * answer, from any endpoint.
 *
 * Lists come from the environment, comma separated, best first. On testnet the free public
 * endpoints below follow them. On mainnet nothing is built in: a chain the API uses needs its
 * list, and the API does not start without it (docs/rpc.md lists free endpoints, with or without
 * a free key, and their limits).
 */
import { fallback, http, type Transport } from "viem";

/** A comma separated list of URLs, in order, without duplicates. */
export function urlList(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(",").map((url) => url.trim()).filter(Boolean))];
}

/** Free public endpoints, testnets only, each checked on 2026-12-01 (docs/rpc.md, with sources). */
export const TESTNET_PUBLIC: Record<string, string[]> = {
  near: ["https://rpc.testnet.fastnear.com", "https://near-testnet.drpc.org", "https://testnet-rpc.intea.rs", "https://archival-rpc.testnet.near.org"],
  "eip155:84532": ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com", "https://base-sepolia.drpc.org"],
  "eip155:11155111": ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.drpc.org"],
  "eip155:421614": ["https://sepolia-rollup.arbitrum.io/rpc", "https://arbitrum-sepolia-rpc.publicnode.com"],
  "eip155:97": ["https://bsc-testnet-rpc.publicnode.com", "https://bsc-testnet.drpc.org"],
  "eip155:43113": ["https://api.avax-test.network/ext/bc/C/rpc", "https://avalanche-fuji-c-chain-rpc.publicnode.com", "https://avalanche-fuji.drpc.org"],
  "solana:devnet": ["https://api.devnet.solana.com", "https://solana-devnet.drpc.org"],
};

export type Network = "testnet" | "mainnet";

/**
 * The endpoints of one chain: the configured ones, then (testnet only) the public ones. Mainnet
 * with nothing configured throws: the API never falls back to a public endpoint on its own there.
 */
export function endpointsFor(chain: string, configured: Array<string | undefined>, network: Network): string[] {
  const urls = urlList(configured.filter(Boolean).join(","));
  const all = network === "testnet" ? [...new Set([...urls, ...(TESTNET_PUBLIC[chain] ?? [])])] : urls;
  if (!all.length) throw new Error(`no RPC endpoint for ${chain} on ${network}: set it in the environment (docs/rpc.md)`);
  for (const url of all) {
    if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) throw new Error(`${chain}: ${new URL(url).host} is not https`);
  }
  return all;
}

/** How long one endpoint may take before the next one is tried, and how often one is retried. */
export const RPC_TIMEOUT_MS = 10_000;
export const RPC_RETRIES = 1;

/**
 * An EVM transport over a list: viem's fallback moves to the next endpoint on a network error,
 * a timeout or an HTTP error, never on a revert. A signed transaction sent twice is the same
 * transaction (same hash): resending it to the next endpoint cannot pay twice.
 */
export function evmTransport(urls: string | string[]): Transport {
  const list = Array.isArray(urls) ? urls : urlList(urls);
  if (!list.length) throw new Error("no EVM RPC endpoint");
  if (list.length === 1) return http(list[0], { timeout: RPC_TIMEOUT_MS, retryCount: RPC_RETRIES });
  return fallback(list.map((url) => http(url, { timeout: RPC_TIMEOUT_MS, retryCount: RPC_RETRIES })), { retryCount: 0 });
}

/** Solana endpoints: the configured list, then (devnet only) the public ones. */
export function solanaEndpoints(env: { NEAR_NETWORK_ID: string; SOLANA_RPC_URL: string }): string[] {
  return env.NEAR_NETWORK_ID === "mainnet" ? endpointsFor("solana:mainnet", [env.SOLANA_RPC_URL], "mainnet") : endpointsFor("solana:devnet", [env.SOLANA_RPC_URL], "testnet");
}
