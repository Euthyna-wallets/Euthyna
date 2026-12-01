import { ApiError } from "./errors.js";

/** The networks a server serves, by CAIP-2 id (`namespace:reference`). */
export type ServerNetwork = "mainnet" | "testnet";

/** Each chain Euthyna serves, by name, as its CAIP-2 id on each network. */
export const CHAINS: Record<string, Record<ServerNetwork, string>> = {
  near: { mainnet: "near:mainnet", testnet: "near:testnet" },
  base: { mainnet: "eip155:8453", testnet: "eip155:84532" },
  ethereum: { mainnet: "eip155:1", testnet: "eip155:11155111" },
  arbitrum: { mainnet: "eip155:42161", testnet: "eip155:421614" },
  polygon: { mainnet: "eip155:137", testnet: "eip155:80002" },
  bnb: { mainnet: "eip155:56", testnet: "eip155:97" },
  avalanche: { mainnet: "eip155:43114", testnet: "eip155:43113" },
  solana: { mainnet: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", testnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" },
  bitcoin: { mainnet: "bip122:000000000019d6689c085ae165831e93", testnet: "bip122:000000000933ea01ad0ee984209779ba" },
};

const CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;

/** The chains this server serves, by CAIP-2 id. */
export function servedNetworks(network: ServerNetwork): string[] {
  return Object.values(CHAINS).map((chain) => chain[network]);
}

/**
 * A network as a request names it, read as this server's: a CAIP-2 id it
 * serves, or a chain's name, which means that chain on this server's network.
 * Anything else is refused, never mapped to another chain.
 */
export function resolveNetwork(input: string, network: ServerNetwork): string {
  const named = CHAINS[input];
  if (named) return named[network];
  if (CAIP2.test(input) && servedNetworks(network).includes(input)) return input;
  throw new ApiError(400, "network_unsupported", `This server does not serve ${JSON.stringify(input.slice(0, 64))}`, {
    served: servedNetworks(network),
  });
}

/** The CAIP-2 id of an EVM chain id, when this server serves it. */
export function evmNetwork(chainId: number, network: ServerNetwork): string | null {
  const id = `eip155:${chainId}`;
  return servedNetworks(network).includes(id) ? id : null;
}
