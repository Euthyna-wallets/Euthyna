import { describe, expect, it } from "vitest";

import { endpointsFor, solanaEndpoints, TESTNET_PUBLIC, urlList } from "./endpoints.js";
import { loadEnv } from "./env.js";
import { isDown } from "./rpc-pool.js";
import { rpcEndpoints } from "./near.js";

describe("endpoint lists", () => {
  it("reads a comma separated list in order, without duplicates", () => {
    expect(urlList(" https://a.example/ , https://b.example/,https://a.example/,")).toEqual(["https://a.example/", "https://b.example/"]);
  });

  it("puts the public endpoints after the configured ones on testnet", () => {
    expect(endpointsFor("eip155:84532", ["https://mine.example/rpc"], "testnet")).toEqual(["https://mine.example/rpc", ...TESTNET_PUBLIC["eip155:84532"]!]);
  });

  it("builds nothing in on mainnet, and refuses to start without a list", () => {
    expect(endpointsFor("eip155:8453", ["https://mine.example/rpc,https://other.example/rpc"], "mainnet")).toEqual(["https://mine.example/rpc", "https://other.example/rpc"]);
    expect(() => endpointsFor("eip155:8453", [undefined], "mainnet")).toThrow(/no RPC endpoint for eip155:8453 on mainnet/);
  });

  it("refuses a plain http endpoint other than this machine", () => {
    expect(() => endpointsFor("eip155:1", ["http://rpc.example/"], "mainnet")).toThrow(/not https/);
    expect(endpointsFor("eip155:1", ["http://127.0.0.1:8545/"], "mainnet")).toEqual(["http://127.0.0.1:8545/"]);
  });

  it("adds the public NEAR endpoints on testnet only", () => {
    expect(rpcEndpoints({ NEAR_RPC_URL: "https://mine.example", NEAR_NETWORK_ID: "testnet" })).toEqual(["https://mine.example", ...TESTNET_PUBLIC.near!]);
    expect(rpcEndpoints({ NEAR_RPC_URL: "https://mine.example", NEAR_NETWORK_ID: "mainnet" })).toEqual(["https://mine.example"]);
  });

  it("uses devnet's public Solana endpoints on testnet only", () => {
    expect(solanaEndpoints({ NEAR_NETWORK_ID: "testnet", SOLANA_RPC_URL: "https://api.devnet.solana.com" })).toEqual(TESTNET_PUBLIC["solana:devnet"]);
    expect(solanaEndpoints({ NEAR_NETWORK_ID: "mainnet", SOLANA_RPC_URL: "https://a.example,https://b.example" })).toEqual(["https://a.example", "https://b.example"]);
  });
});

describe("NEAR reads move on when an endpoint is down", () => {
  it("moves a read on a refused connection or a 5xx, never a transaction send", () => {
    expect(isDown("query", "TypeError: fetch failed")).toBe(true);
    expect(isDown("block", "Server error 502 Bad Gateway")).toBe(true);
    expect(isDown("broadcast_tx_commit", "TypeError: fetch failed")).toBe(false);
    expect(isDown("send_tx", "503 Service Unavailable")).toBe(false);
    expect(isDown("query", "Account foo.testnet does not exist")).toBe(false);
  });
});

describe("mainnet configuration", () => {
  const base = { NEAR_RELAYER_ACCOUNT_ID: "relayer.near", NEAR_RELAYER_PRIVATE_KEY: "ed25519:x", DATABASE_URL: "postgres://x", BETTER_AUTH_SECRET: "x".repeat(32) };
  it("does not start on a built-in or testnet NEAR endpoint", () => {
    expect(() => loadEnv({ ...base, NEAR_NETWORK_ID: "mainnet", SOLANA_RPC_URL: "https://solana.example" })).toThrow(/NEAR_RPC_URL/);
    expect(() => loadEnv({ ...base, NEAR_NETWORK_ID: "mainnet", NEAR_RPC_URL: "https://rpc.testnet.fastnear.com", SOLANA_RPC_URL: "https://solana.example" })).toThrow(/NEAR_RPC_URL/);
  });
  it("names every chain's mainnet endpoints and every contract's mainnet account", () => {
    const chains = { NEAR_NETWORK_ID: "mainnet", NEAR_RPC_URL: "https://rpc.mainnet.fastnear.com", SOLANA_RPC_URL: "https://solana.example" };
    const accounts = { NOMOS_ID: "accounts.euthyna.near", MPC_CONTRACT_ID: "v1.signer", DAO_FACTORY_ID: "sputnik-dao.near" };
    const btc = { BITCOIN_API_URL: "https://btc.example/api" };
    expect(() => loadEnv({ ...base, ...chains, ...btc, ...accounts })).toThrow(/BASE_RPC_URL/);
    expect(() => loadEnv({ ...base, ...chains, ...btc, ...accounts, BASE_RPC_URL: "https://sepolia.base.org", ETHEREUM_RPC_URL: "https://eth.example" })).toThrow(/BASE_RPC_URL/);
    expect(() => loadEnv({ ...base, ...chains, ...btc, ...accounts, BASE_RPC_URL: "https://base.example" })).toThrow(/ETHEREUM_RPC_URL/);
    const evm = { BASE_RPC_URL: "https://base.example", ETHEREUM_RPC_URL: "https://eth.example" };
    // Bitcoin's default is testnet4: mainnet names its own.
    expect(() => loadEnv({ ...base, ...chains, ...evm, ...accounts })).toThrow(/BITCOIN_API_URL/);
    expect(() => loadEnv({ ...base, ...chains, ...evm, ...accounts, BITCOIN_API_URL: "https://mempool.space/testnet4/api" })).toThrow(/BITCOIN_API_URL/);
    const rpc = { ...evm, ...btc };
    // The defaults are testnet accounts: each is named for mainnet.
    expect(() => loadEnv({ ...base, ...chains, ...rpc })).toThrow(/NOMOS_ID \(euthyna-accounts\.testnet\) is a testnet account/);
    expect(() => loadEnv({ ...base, ...chains, ...rpc, ...accounts, MPC_CONTRACT_ID: undefined })).toThrow(/MPC_CONTRACT_ID/);
    const env = loadEnv({ ...base, ...chains, ...rpc, ...accounts });
    // The rest of the server reads one name per chain.
    expect(env.BASE_SEPOLIA_RPC_URL).toBe("https://base.example");
    expect(env.ETHEREUM_SEPOLIA_RPC_URL).toBe("https://eth.example");
  });
  it("does not start on the devnet Solana default", () => {
    expect(() => loadEnv({ ...base, NEAR_NETWORK_ID: "mainnet", NEAR_RPC_URL: "https://rpc.mainnet.fastnear.com" })).toThrow(/SOLANA_RPC_URL/);
  });
});
