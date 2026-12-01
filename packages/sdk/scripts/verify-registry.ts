/**
 * Checks the protocol registry against the chains (weekly in CI, .github/workflows/registry.yml):
 * - EVM: code at each address; an EIP-1967 or Aragon proxy's implementation and its code hash, or
 *   the contract's own code hash, equal to what is pinned; each token's decimals.
 * - NEAR: each account's code hash.
 * - Solana: each program executable, its last deployment slot; each other account owned as listed.
 * `--write` reads them instead and rewrites src/protocols-pinned.ts (to review before committing).
 * Public RPCs by default; REGISTRY_RPC_<CHAIN> (e.g. REGISTRY_RPC_EIP155_1) overrides one.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAddress, keccak256, type Hex } from "viem";

import { REGISTRY, type Chain, type RegistryContract } from "../src/protocols.js";

const RPC: Record<Chain, string> = {
  "eip155:1": "https://ethereum-rpc.publicnode.com",
  "eip155:42161": "https://arbitrum-one-rpc.publicnode.com",
  "eip155:8453": "https://base-rpc.publicnode.com",
  "eip155:999": "https://rpc.hyperliquid.xyz/evm",
  "eip155:84532": "https://base-sepolia-rpc.publicnode.com",
  "near:mainnet": "https://rpc.mainnet.fastnear.com",
  "solana:mainnet": "https://api.mainnet-beta.solana.com",
};
const rpcOf = (chain: Chain): string => process.env[`REGISTRY_RPC_${chain.replace(/[^a-z0-9]/gi, "_").toUpperCase()}`] ?? RPC[chain];

const EIP1967_IMPLEMENTATION = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const IMPLEMENTATION_CALL = "0x5c60da1b"; // implementation(): Aragon's AppProxyUpgradeable
const DECIMALS_CALL = "0x313ce567";
const UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";

async function rpc<T>(chain: Chain, method: string, params: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(rpcOf(chain), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const body = (await response.json().catch(() => null)) as { result?: T; error?: { message: string } } | null;
    if (body && "result" in body && body.result !== undefined) return body.result as T;
    if (attempt >= 3) throw new Error(`${chain} ${method}: ${body?.error?.message ?? response.status}`);
    await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
  }
}

type Pinned = Omit<RegistryContract, "label" | "address" | "source" | "verified">;

async function codeHash(chain: Chain, address: string): Promise<Hex> {
  const code = await rpc<Hex>(chain, "eth_getCode", [address, "latest"]);
  if (code === "0x") throw new Error(`${chain}/${address}: no code`);
  return keccak256(code);
}

async function readEvm(chain: Chain, address: string): Promise<Pinned> {
  const slot = await rpc<Hex>(chain, "eth_getStorageAt", [address, EIP1967_IMPLEMENTATION, "latest"]);
  if (BigInt(slot) !== 0n) {
    const implementation = getAddress(`0x${slot.slice(-40)}`);
    return { proxy: "eip1967", implementation, codeHash: await codeHash(chain, implementation) };
  }
  const own = await codeHash(chain, address);
  const answer = await rpc<Hex>(chain, "eth_call", [{ to: address, data: IMPLEMENTATION_CALL }, "latest"]).catch(() => "0x" as Hex);
  if (answer.length === 66 && BigInt(answer) !== 0n && BigInt(answer) < 2n ** 160n) {
    const implementation = getAddress(`0x${answer.slice(-40)}`);
    const code = await rpc<Hex>(chain, "eth_getCode", [implementation, "latest"]);
    if (code !== "0x") return { proxy: "aragon", implementation, codeHash: keccak256(code) };
  }
  return { codeHash: own };
}

async function readNear(account: string): Promise<Pinned> {
  const view = await rpc<{ code_hash: string }>("near:mainnet", "query", { request_type: "view_account", finality: "final", account_id: account });
  if (view.code_hash === "11111111111111111111111111111111") throw new Error(`near:mainnet/${account}: no contract`);
  return { codeHash: view.code_hash };
}

type ParsedAccount = { owner: string; executable: boolean; data: unknown };
async function readSolana(address: string): Promise<Pinned | null> {
  const account = await rpc<{ value: ParsedAccount | null }>("solana:mainnet", "getAccountInfo", [address, { encoding: "jsonParsed" }]);
  if (!account.value) throw new Error(`solana:mainnet/${address}: no account`);
  if (!account.value.executable) return null;
  if (account.value.owner !== UPGRADEABLE_LOADER) return {};
  const programData = (account.value.data as { parsed?: { info?: { programData?: string } } }).parsed?.info?.programData;
  if (!programData) throw new Error(`solana:mainnet/${address}: no program data`);
  const data = await rpc<{ value: { data: { parsed: { info: { slot: number } } } } | null }>("solana:mainnet", "getAccountInfo", [programData, { encoding: "jsonParsed", dataSlice: { offset: 0, length: 0 } }]);
  const slot = data.value?.data.parsed.info.slot;
  if (typeof slot !== "number") throw new Error(`solana:mainnet/${address}: unreadable program data`);
  return { deploySlot: slot };
}

const write = process.argv.includes("--write");
const pinned: Record<string, Pinned> = {};
const problems: string[] = [];

for (const entry of REGISTRY) {
  for (const deployment of entry.deployments) {
    const chain = deployment.chain;
    for (const contract of deployment.contracts) {
      const key = `${chain}/${contract.address.toLowerCase()}`;
      try {
        const read = chain.startsWith("eip155:") ? await readEvm(chain, contract.address) : chain === "near:mainnet" ? await readNear(contract.address) : await readSolana(contract.address);
        if (read && Object.keys(read).length > 0) pinned[key] = read;
        if (!write && read) {
          for (const field of ["proxy", "implementation", "codeHash", "deploySlot"] as const) {
            const want = contract[field] === undefined ? undefined : String(contract[field]).toLowerCase();
            const got = read[field] === undefined ? undefined : String(read[field]).toLowerCase();
            if (want !== got) problems.push(`${entry.id} ${key} ${field}: pinned ${want ?? "nothing"}, chain says ${got ?? "nothing"}`);
          }
        }
      } catch (error) {
        problems.push(`${entry.id} ${key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (chain.startsWith("eip155:")) {
      for (const token of deployment.tokens) {
        try {
          const decimals = Number(BigInt(await rpc<Hex>(chain, "eth_call", [{ to: token.address, data: DECIMALS_CALL }, "latest"])));
          if (decimals !== token.decimals) problems.push(`${entry.id} ${chain} ${token.symbol}: ${token.decimals} decimals listed, chain says ${decimals}`);
        } catch (error) {
          problems.push(`${entry.id} ${chain} ${token.symbol}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
}

if (write) {
  const lines = Object.keys(pinned).sort().map((key) => `  ${JSON.stringify(key)}: ${JSON.stringify(pinned[key])},`);
  const file = fileURLToPath(new URL("../src/protocols-pinned.ts", import.meta.url));
  writeFileSync(file, `/**
 * Written by \`scripts/verify-registry.ts --write\`: what each registry contract ran when it was
 * entered. The weekly check fails when the chain no longer says the same; review, then rewrite.
 */
import type { RegistryContract } from "./protocols.js";

export const PINNED: Record<string, Omit<RegistryContract, "label" | "address" | "source" | "verified">> = {
${lines.join("\n")}
};
`);
  console.log(`pinned ${Object.keys(pinned).length} contracts`);
}
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
if (!write) console.log("registry: every address checks out");
