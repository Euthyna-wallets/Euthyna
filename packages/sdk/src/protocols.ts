/**
 * The protocol registry: well-known protocols, per chain, that a role can be given without writing
 * its permissions by hand. It is data: every address comes from the protocol's own deployment page
 * or repository (`source`), checked on chain (`scripts/verify-registry.ts`, weekly in CI): code
 * present, and for an upgradeable contract the implementation and its code hash pinned here. An
 * entry whose code changed fails the check until someone reviews it.
 *
 * An action compiles into ordinary role blocks (`evm-call`, `near-call`, `solana-program`), checked
 * by the vault like any other: the registry only saves writing them, it grants nothing by itself.
 * A protocol that is not here is still reachable with a contract call written by hand.
 */
import { getAddress, type Hex } from "viem";

import { PINNED } from "./protocols-pinned.js";
import type { Budget, EvmArg, RoleBlock } from "./roles.js";

export type Chain =
  | "eip155:1"
  | "eip155:42161"
  | "eip155:8453"
  | "eip155:999"
  | "eip155:84532"
  | "near:mainnet"
  | "solana:mainnet";

export const CHAINS: Record<Chain, { name: string; network: "mainnet" | "testnet"; chainId?: number }> = {
  "eip155:1": { name: "Ethereum", network: "mainnet", chainId: 1 },
  "eip155:42161": { name: "Arbitrum", network: "mainnet", chainId: 42161 },
  "eip155:8453": { name: "Base", network: "mainnet", chainId: 8453 },
  "eip155:999": { name: "HyperEVM", network: "mainnet", chainId: 999 },
  "eip155:84532": { name: "Base Sepolia", network: "testnet", chainId: 84532 },
  "near:mainnet": { name: "NEAR", network: "mainnet" },
  "solana:mainnet": { name: "Solana", network: "mainnet" },
};

export type Source = { url: string; commit?: string };

export type RegistryContract = {
  label: string;
  address: string;
  source: Source;
  /** The day the address was read from its source and checked on chain. */
  verified: string;
  /**
   * EVM: "eip1967" or "aragon" proxies keep their logic elsewhere: `implementation` is pinned.
   * NEAR: the account's contract code. Solana: an upgradeable program, its last deployment slot.
   */
  proxy?: "eip1967" | "aragon";
  implementation?: string;
  /** EVM: keccak256 of the runtime code (of the implementation for a proxy). NEAR: the code hash. */
  codeHash?: string;
  /** Solana: the slot the program was last deployed at (upgradeable loader). */
  deploySlot?: number;
};

export type RegistryToken = { symbol: string; address: string; decimals: number; source: Source };

/** An argument of a registry call: an `EvmArg`, or the token the person picks ("token"). */
export type RegistryArg = EvmArg | "token" | "token-out";

export type RegistryAction =
  | {
      id: string;
      label: string;
      description: string;
      kind: "evm-call";
      contract: string;
      signature: string;
      args: RegistryArg[];
      /** "token": the budget is in the picked token, approved to the contract. "native": the ETH sent. */
      budget: "token" | "native" | "none";
      tokens?: string[];
      tokensOut?: string[];
    }
  | {
      id: string;
      label: string;
      description: string;
      kind: "near-call";
      contract: string;
      method: string;
      /** yoctoNEAR the call may attach; with a budget, the deposit is drawn from it. */
      maxDeposit: string;
      maxGasTgas: number;
      budget: "native" | "none";
    }
  | {
      id: string;
      label: string;
      description: string;
      kind: "solana-program";
      contract: string;
      template: Omit<Extract<RoleBlock, { kind: "solana-program" }>, "kind" | "program" | "budget">;
      budget: "native" | "none";
    };

export type RegistryDeployment = {
  chain: Chain;
  contracts: RegistryContract[];
  tokens: RegistryToken[];
  actions: RegistryAction[];
};

export type RegistryEntry = {
  id: string;
  name: string;
  category: "lending" | "savings" | "liquid-staking" | "swap";
  deployments: RegistryDeployment[];
};

const VERIFIED = "2026-12-01";

const AAVE_BOOK = (file: string): Source => ({ url: `https://github.com/bgd-labs/aave-address-book/blob/f5ef7cd635da/src/${file}.sol`, commit: "f5ef7cd635da" });
const COMET = (net: string): Source => ({ url: `https://github.com/compound-finance/comet/blob/f766f51583c2/deployments/${net}/usdc/roots.json`, commit: "f766f51583c2" });
const SPARK = (file: string): Source => ({ url: `https://github.com/sparkdotfi/spark-address-registry/blob/28a6ef4eccb4/src/${file}.sol`, commit: "28a6ef4eccb4" });
const FLUID: Source = { url: "https://github.com/Instadapp/fluid-contracts-public/blob/404d73f91e68/deployments/deployments.md", commit: "404d73f91e68" };
const UNI = (net: string): Source => ({ url: `https://github.com/Uniswap/docs/blob/54f3200b76e2/content/protocols/v3/deployments/v3-${net}-deployments.mdx`, commit: "54f3200b76e2" });
const LIDO: Source = { url: "https://github.com/lidofinance/docs/blob/73708f79949c/docs/deployed-contracts/index.md", commit: "73708f79949c" };
const KINETIQ: Source = { url: "https://kinetiq.xyz/docs/integration" };
const NEAR_LST: Source = { url: "https://docs.near.org/primitives/liquid-staking" };
const JITO: Source = { url: "https://go.jito.network/docs/jitosol/deployed-programs" };
const SPL_STAKE_POOL: Source = { url: "https://github.com/solana-program/stake-pool/blob/8b1892608371/program/src/instruction.rs", commit: "8b1892608371" };
const SPL_ATA: Source = { url: "https://github.com/solana-program/associated-token-account/blob/6df5f27a328e/interface/src/instruction.rs", commit: "6df5f27a328e" };

const token = (symbol: string, address: string, decimals: number, source: Source): RegistryToken => ({ symbol, address, decimals, source });

// ERC-4626 deposit and redeem, the shares and the assets always the company's own.
const erc4626 = (asset: string): RegistryAction[] => [
  { id: "deposit", label: `Deposit ${asset}`, description: `Deposit ${asset} for shares held by the account.`, kind: "evm-call", contract: "Vault", signature: "deposit(uint256,address)", args: ["budget", "vault"], budget: "token", tokens: [asset] },
  { id: "redeem", label: "Redeem", description: `Redeem shares for ${asset}, paid to the account.`, kind: "evm-call", contract: "Vault", signature: "redeem(uint256,address,address)", args: ["pass", "vault", "vault"], budget: "none" },
];

const aaveActions = (tokens: string[]): RegistryAction[] => [
  { id: "supply", label: "Supply", description: "Supply a listed token on behalf of the account.", kind: "evm-call", contract: "Pool", signature: "supply(address,uint256,address,uint16)", args: ["token", "budget", "vault", "pass"], budget: "token", tokens },
  { id: "withdraw", label: "Withdraw", description: "Withdraw a listed token back to the account.", kind: "evm-call", contract: "Pool", signature: "withdraw(address,uint256,address)", args: ["token", "pass", "vault"], budget: "none", tokens },
];

const cometActions: RegistryAction[] = [
  { id: "supply", label: "Supply USDC", description: "Supply USDC to Compound's USDC market.", kind: "evm-call", contract: "Comet", signature: "supply(address,uint256)", args: ["token", "budget"], budget: "token", tokens: ["USDC"] },
  { id: "withdraw", label: "Withdraw USDC", description: "Withdraw USDC back to the account (Comet pays the caller).", kind: "evm-call", contract: "Comet", signature: "withdraw(address,uint256)", args: ["token", "pass"], budget: "none", tokens: ["USDC"] },
];

const swapV3 = (tokens: string[]): RegistryAction[] => [
  {
    id: "swap",
    label: "Swap",
    description: "Swap a listed token for another through SwapRouter02; what is bought comes back to the account.",
    kind: "evm-call",
    contract: "SwapRouter02",
    signature: "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))",
    args: [{ tuple: ["token", "token-out", "pass", "vault", "budget", { gt: "0" }, "pass"] } as unknown as EvmArg],
    budget: "token",
    tokens,
    tokensOut: tokens,
  },
];

const nearStaking = (contract: string): RegistryAction[] => [
  { id: "stake", label: "Stake NEAR", description: "deposit_and_stake: the NEAR attached is drawn from the budget.", kind: "near-call", contract, method: "deposit_and_stake", maxDeposit: "0", maxGasTgas: 50, budget: "native" },
  { id: "unstake", label: "Unstake all", description: "unstake_all: withdrawable after the unbonding delay.", kind: "near-call", contract, method: "unstake_all", maxDeposit: "0", maxGasTgas: 50, budget: "none" },
  { id: "withdraw", label: "Withdraw all", description: "withdraw_all: the NEAR comes back to the account.", kind: "near-call", contract, method: "withdraw_all", maxDeposit: "0", maxGasTgas: 50, budget: "none" },
];

const ETH = {
  USDC: token("USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6, AAVE_BOOK("AaveV3Ethereum")),
  USDT: token("USDT", "0xdAC17F958D2ee523a2206206994597C13D831ec7", 6, AAVE_BOOK("AaveV3Ethereum")),
  WETH: token("WETH", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", 18, AAVE_BOOK("AaveV3Ethereum")),
  wstETH: token("wstETH", "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", 18, LIDO),
  stETH: token("stETH", "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84", 18, LIDO),
  USDS: token("USDS", "0xdC035D45d973E3EC169d2276DDab16f1e407384F", 18, SPARK("Ethereum")),
};
const ARB = {
  USDC: token("USDC", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6, AAVE_BOOK("AaveV3Arbitrum")),
  USDT: token("USDT", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", 6, AAVE_BOOK("AaveV3Arbitrum")),
  WETH: token("WETH", "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", 18, AAVE_BOOK("AaveV3Arbitrum")),
  wstETH: token("wstETH", "0x5979D7b546E38E414F7E9822514be443A4800529", 18, AAVE_BOOK("AaveV3Arbitrum")),
};
const BASE = {
  USDC: token("USDC", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6, AAVE_BOOK("AaveV3Base")),
  WETH: token("WETH", "0x4200000000000000000000000000000000000006", 18, AAVE_BOOK("AaveV3Base")),
  wstETH: token("wstETH", "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452", 18, AAVE_BOOK("AaveV3Base")),
};

const contract = (label: string, address: string, source: Source, pinned: Omit<RegistryContract, "label" | "address" | "source" | "verified"> = {}): RegistryContract =>
  ({ label, address, source, verified: VERIFIED, ...pinned });

/** Code hashes and implementations, as `scripts/verify-registry.ts --write` read them. */
const pin = (chain: Chain, address: string): Omit<RegistryContract, "label" | "address" | "source" | "verified"> => PINNED[`${chain}/${address.toLowerCase()}`] ?? {};

export const REGISTRY: RegistryEntry[] = [
  {
    id: "aave-v3",
    name: "Aave V3",
    category: "lending",
    deployments: [
      { chain: "eip155:1", contracts: [contract("Pool", "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2", AAVE_BOOK("AaveV3Ethereum"), pin("eip155:1", "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2"))], tokens: [ETH.USDC, ETH.USDT, ETH.WETH, ETH.wstETH], actions: aaveActions(["USDC", "USDT", "WETH", "wstETH"]) },
      { chain: "eip155:42161", contracts: [contract("Pool", "0x794a61358D6845594F94dc1DB02A252b5b4814aD", AAVE_BOOK("AaveV3Arbitrum"), pin("eip155:42161", "0x794a61358D6845594F94dc1DB02A252b5b4814aD"))], tokens: [ARB.USDC, ARB.USDT, ARB.WETH, ARB.wstETH], actions: aaveActions(["USDC", "USDT", "WETH", "wstETH"]) },
      { chain: "eip155:8453", contracts: [contract("Pool", "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5", AAVE_BOOK("AaveV3Base"), pin("eip155:8453", "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5"))], tokens: [BASE.USDC, BASE.WETH, BASE.wstETH], actions: aaveActions(["USDC", "WETH", "wstETH"]) },
    ],
  },
  {
    id: "compound-v3",
    name: "Compound V3 (USDC)",
    category: "lending",
    deployments: [
      { chain: "eip155:1", contracts: [contract("Comet", "0xc3d688B66703497DAA19211EEdff47f25384cdc3", COMET("mainnet"), pin("eip155:1", "0xc3d688B66703497DAA19211EEdff47f25384cdc3"))], tokens: [ETH.USDC], actions: cometActions },
      { chain: "eip155:42161", contracts: [contract("Comet", "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf", COMET("arbitrum"), pin("eip155:42161", "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf"))], tokens: [ARB.USDC], actions: cometActions },
      { chain: "eip155:8453", contracts: [contract("Comet", "0xb125E6687d4313864e53df431d5425969c15Eb2F", COMET("base"), pin("eip155:8453", "0xb125E6687d4313864e53df431d5425969c15Eb2F"))], tokens: [BASE.USDC], actions: cometActions },
    ],
  },
  {
    id: "lido",
    name: "Lido",
    category: "liquid-staking",
    deployments: [
      {
        chain: "eip155:1",
        contracts: [
          contract("stETH", "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84", LIDO, pin("eip155:1", "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84")),
          contract("wstETH", "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", LIDO, pin("eip155:1", "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0")),
        ],
        tokens: [ETH.stETH],
        actions: [
          { id: "stake", label: "Stake ETH", description: "submit(referral = none): the ETH sent is drawn from the budget; stETH stays in the account.", kind: "evm-call", contract: "stETH", signature: "submit(address)", args: [{ eq: "0x0000000000000000000000000000000000000000" }], budget: "native" },
          { id: "wrap", label: "Wrap stETH", description: "wrap: stETH into wstETH, held by the account.", kind: "evm-call", contract: "wstETH", signature: "wrap(uint256)", args: ["budget"], budget: "token", tokens: ["stETH"] },
          { id: "unwrap", label: "Unwrap wstETH", description: "unwrap: wstETH back into stETH, held by the account.", kind: "evm-call", contract: "wstETH", signature: "unwrap(uint256)", args: ["pass"], budget: "none" },
        ],
      },
    ],
  },
  {
    id: "spark-savings",
    name: "Spark Savings (sUSDC)",
    category: "savings",
    deployments: [
      { chain: "eip155:1", contracts: [contract("Vault", "0xBc65ad17c5C0a2A4D159fa5a503f4992c7B545FE", SPARK("Ethereum"), pin("eip155:1", "0xBc65ad17c5C0a2A4D159fa5a503f4992c7B545FE"))], tokens: [ETH.USDC], actions: erc4626("USDC") },
      { chain: "eip155:42161", contracts: [contract("Vault", "0x940098b108fB7D0a7E374f6eDED7760787464609", SPARK("Arbitrum"), pin("eip155:42161", "0x940098b108fB7D0a7E374f6eDED7760787464609"))], tokens: [ARB.USDC], actions: erc4626("USDC") },
      { chain: "eip155:8453", contracts: [contract("Vault", "0x3128a0F7f0ea68E7B7c9B00AFa7E41045828e858", SPARK("Base"), pin("eip155:8453", "0x3128a0F7f0ea68E7B7c9B00AFa7E41045828e858"))], tokens: [BASE.USDC], actions: erc4626("USDC") },
    ],
  },
  {
    id: "sky-savings",
    name: "Sky Savings (sUSDS)",
    category: "savings",
    deployments: [
      { chain: "eip155:1", contracts: [contract("Vault", "0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD", SPARK("Ethereum"), pin("eip155:1", "0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD"))], tokens: [ETH.USDS], actions: erc4626("USDS") },
    ],
  },
  {
    id: "fluid-lending",
    name: "Fluid Lending",
    category: "lending",
    deployments: (["eip155:1", "eip155:42161", "eip155:8453"] as const).flatMap((chain) => {
      const at = {
        "eip155:1": { USDC: "0x9Fb7b4477576Fe5B32be4C1843aFB1e55F251B33", WETH: "0x90551c1795392094FE6D29B758EcCD233cFAa260", tokens: ETH },
        "eip155:42161": { USDC: "0x1A996cb54bb95462040408C06122D45D6Cdb6096", WETH: "0x45Df0656F8aDf017590009d2f1898eeca4F0a205", tokens: ARB },
        "eip155:8453": { USDC: "0xf42f5795D9ac7e9D757dB633D693cD548Cfd9169", WETH: "0x9272D6153133175175Bc276512B2336BE3931CE9", tokens: BASE },
      }[chain];
      return (["USDC", "WETH"] as const).map((asset): RegistryDeployment => ({
        chain,
        contracts: [contract("Vault", at[asset], FLUID, pin(chain, at[asset]))],
        tokens: [at.tokens[asset]],
        actions: erc4626(asset).map((action) => ({ ...action, id: `${action.id}-${asset.toLowerCase()}` })),
      }));
    }),
  },
  {
    id: "uniswap-v3",
    name: "Uniswap V3",
    category: "swap",
    deployments: [
      { chain: "eip155:1", contracts: [contract("SwapRouter02", "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45", UNI("ethereum"), pin("eip155:1", "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45"))], tokens: [ETH.USDC, ETH.USDT, ETH.WETH, ETH.wstETH], actions: swapV3(["USDC", "USDT", "WETH", "wstETH"]) },
      { chain: "eip155:42161", contracts: [contract("SwapRouter02", "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45", UNI("arbitrum"), pin("eip155:42161", "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45"))], tokens: [ARB.USDC, ARB.USDT, ARB.WETH, ARB.wstETH], actions: swapV3(["USDC", "USDT", "WETH", "wstETH"]) },
      { chain: "eip155:8453", contracts: [contract("SwapRouter02", "0x2626664c2603336E57B271c5C0b26F421741e481", UNI("base"), pin("eip155:8453", "0x2626664c2603336E57B271c5C0b26F421741e481"))], tokens: [BASE.USDC, BASE.WETH, BASE.wstETH], actions: swapV3(["USDC", "WETH", "wstETH"]) },
    ],
  },
  {
    id: "kinetiq",
    name: "Kinetiq (kHYPE)",
    category: "liquid-staking",
    deployments: [
      {
        chain: "eip155:999",
        contracts: [contract("StakingManager", "0x393D0B87Ed38fc779FD9611144aE649BA6082109", KINETIQ, pin("eip155:999", "0x393D0B87Ed38fc779FD9611144aE649BA6082109"))],
        tokens: [token("kHYPE", "0xfD739d4e423301CE9385c1fb8850539D657C296D", 18, KINETIQ)],
        actions: [
          { id: "stake", label: "Stake HYPE", description: "stake(): the HYPE sent is drawn from the budget; kHYPE comes to the account.", kind: "evm-call", contract: "StakingManager", signature: "stake()", args: [], budget: "native" },
          { id: "queue-withdrawal", label: "Request an unstake", description: "queueWithdrawal: burns the account's kHYPE, claimable after the delay.", kind: "evm-call", contract: "StakingManager", signature: "queueWithdrawal(uint256)", args: ["pass"], budget: "none" },
          { id: "confirm-withdrawal", label: "Claim an unstake", description: "confirmWithdrawal: the HYPE comes back to the account.", kind: "evm-call", contract: "StakingManager", signature: "confirmWithdrawal(uint256)", args: ["pass"], budget: "none" },
        ],
      },
    ],
  },
  {
    id: "meta-pool",
    name: "Meta Pool (stNEAR)",
    category: "liquid-staking",
    deployments: [{ chain: "near:mainnet", contracts: [contract("Staking", "meta-pool.near", NEAR_LST, pin("near:mainnet", "meta-pool.near"))], tokens: [], actions: nearStaking("Staking") }],
  },
  {
    id: "linear",
    name: "LiNEAR",
    category: "liquid-staking",
    deployments: [{ chain: "near:mainnet", contracts: [contract("Staking", "linear-protocol.near", NEAR_LST, pin("near:mainnet", "linear-protocol.near"))], tokens: [], actions: nearStaking("Staking") }],
  },
  {
    id: "rhea-lst",
    name: "Rhea LST (rNEAR)",
    category: "liquid-staking",
    deployments: [{ chain: "near:mainnet", contracts: [contract("Staking", "lst.rhealab.near", NEAR_LST, pin("near:mainnet", "lst.rhealab.near"))], tokens: [], actions: nearStaking("Staking") }],
  },
  {
    id: "jito",
    name: "Jito (JitoSOL)",
    category: "liquid-staking",
    deployments: [
      {
        chain: "solana:mainnet",
        contracts: [
          contract("Stake pool program", "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy", JITO, pin("solana:mainnet", "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy")),
          contract("JitoSOL pool", "Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb", JITO),
          contract("Associated token program", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", SPL_ATA, pin("solana:mainnet", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")),
        ],
        // The pool's mint, as the pool account on chain names it (pool_mint).
        tokens: [token("JitoSOL", "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", 9, JITO)],
        actions: [
          {
            id: "open-jitosol-account",
            label: "Open the JitoSOL account",
            description: "Create the account's JitoSOL token account if it does not exist (CreateIdempotent).",
            kind: "solana-program",
            contract: "Associated token program",
            template: {
              discriminator: "0x01",
              dataLen: 1,
              accountCount: 6,
              accounts: [
                { index: 0, is: "vault" },
                { index: 1, is: { vaultTokenAccount: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn" } },
                { index: 2, is: "vault" },
                { index: 3, is: { address: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn" } },
                { index: 4, is: { address: "11111111111111111111111111111111" } },
                { index: 5, is: { address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" } },
              ],
              writable: [0, 1],
              data: [],
            },
            budget: "none",
          },
          {
            id: "stake",
            label: "Stake SOL",
            description: "DepositSol into the JitoSOL pool: lamports drawn from the budget, JitoSOL to the account (referral fees to itself).",
            kind: "solana-program",
            contract: "Stake pool program",
            template: {
              discriminator: "0x0e",
              dataLen: 9,
              accountCount: 10,
              accounts: [
                { index: 0, is: { address: "Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb" } },
                { index: 3, is: "vault" },
                { index: 4, is: { vaultTokenAccount: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn" } },
                { index: 6, is: { vaultTokenAccount: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn" } },
                { index: 7, is: { address: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn" } },
                { index: 8, is: { address: "11111111111111111111111111111111" } },
                { index: 9, is: { address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" } },
              ],
              writable: [0, 2, 3, 4, 5, 6, 7],
              data: [],
              chargeOffset: 1,
            },
            budget: "native",
          },
        ],
      },
    ],
  },
];

/** Sources of each protocol's source of instruction layouts, for the docs and the console. */
export const LAYOUT_SOURCES: Record<string, Source> = { "jito/stake": SPL_STAKE_POOL, "jito/open-jitosol-account": SPL_ATA };

export function registryEntry(id: string): RegistryEntry {
  const entry = REGISTRY.find((item) => item.id === id);
  if (!entry) throw new Error(`no protocol ${id} in the registry`);
  return entry;
}

export type ActionChoice = {
  /** The token(s) the action may use, by symbol, among the action's own. */
  tokens?: string[];
  tokensOut?: string[];
  /** Amounts in the token's units ("5000"), or NEAR / SOL / ETH for a native budget. */
  budget?: Budget;
};

const NATIVE_DECIMALS: Record<string, number> = { evm: 18, near: 24, solana: 9 };

/** One action of a registry entry on one chain, as role blocks for `compileRole`. */
export function compileRegistryAction(id: string, chain: Chain, actionId: string, choice: ActionChoice = {}): RoleBlock[] {
  const entry = registryEntry(id);
  const deployment = entry.deployments.find((item) => item.chain === chain && item.actions.some((action) => action.id === actionId));
  if (!deployment) throw new Error(`${entry.name} has no ${actionId} on ${CHAINS[chain]?.name ?? chain}`);
  const action = deployment.actions.find((item) => item.id === actionId)!;
  const target = deployment.contracts.find((item) => item.label === action.contract);
  if (!target) throw new Error(`${entry.name}: no contract ${action.contract}`);
  const tokenBy = (symbol: string): RegistryToken => {
    const found = deployment.tokens.find((item) => item.symbol === symbol);
    if (!found) throw new Error(`${entry.name} on ${CHAINS[chain].name}: no token ${symbol}`);
    return found;
  };
  if (action.budget !== "none" && !choice.budget) throw new Error(`${action.label}: give a budget`);

  if (action.kind === "near-call") {
    const yocto = choice.budget ? decimalToUnits(choice.budget.amount, NATIVE_DECIMALS.near!) : 0n;
    return [{
      kind: "near-call",
      contract: target.address,
      method: action.method,
      conditions: [],
      maxDeposit: action.budget === "native" ? yocto.toString() : action.maxDeposit,
      maxGasTgas: action.maxGasTgas,
      ...(action.budget === "native" ? { budget: { amount: yocto.toString(), periodDays: choice.budget!.periodDays }, chargeFrom: "deposit" as const } : {}),
    }];
  }
  if (action.kind === "solana-program") {
    const lamports = choice.budget ? decimalToUnits(choice.budget.amount, NATIVE_DECIMALS.solana!) : 0n;
    return [{
      kind: "solana-program",
      program: target.address,
      ...action.template,
      ...(action.budget === "native" ? { budget: { amount: lamports.toString(), periodDays: choice.budget!.periodDays } } : {}),
    }];
  }

  const chainId = CHAINS[chain].chainId;
  if (!chainId) throw new Error(`${chain} is not an EVM chain`);
  const picked = (choice.tokens ?? action.tokens ?? []).map(tokenBy);
  if (action.tokens) for (const item of picked) if (!action.tokens.includes(item.symbol)) throw new Error(`${action.label}: ${item.symbol} is not offered`);
  const out = (choice.tokensOut ?? []).map(tokenBy);
  const usesToken = JSON.stringify(action.args).includes('"token"');
  if (usesToken && picked.length === 0) throw new Error(`${action.label}: pick a token`);
  if (action.budget === "token" && new Set(picked.map((item) => item.decimals)).size > 1) throw new Error(`${action.label}: one budget covers tokens of the same decimals only; add one block per token`);
  const resolve = (arg: RegistryArg): EvmArg => {
    if (arg === "token") return { oneOf: picked.map((item) => getAddress(item.address)) };
    if (arg === "token-out") {
      const outs = out.filter((item) => !picked.some((p) => p.address === item.address));
      if (outs.length === 0) throw new Error(`${action.label}: pick what to buy`);
      return { oneOf: outs.map((item) => getAddress(item.address)) };
    }
    if (typeof arg === "object" && "tuple" in arg) return { tuple: (arg.tuple as RegistryArg[]).map(resolve) };
    return arg;
  };
  const decimals = action.budget === "token" ? picked[0]!.decimals : 18;
  // A token budget is approved to the contract: one token per block, so each approval is exact.
  if (action.budget === "token" && picked.length > 1) {
    return picked.flatMap((item) => compileRegistryAction(id, chain, actionId, { ...choice, tokens: [item.symbol] }));
  }
  return [{
    kind: "evm-call",
    chainId,
    target: getAddress(target.address),
    signature: action.signature,
    args: action.args.map(resolve),
    ...(action.budget === "native" ? { value: "budget" as const } : {}),
    ...(choice.budget && action.budget !== "none" ? { budget: choice.budget, budgetDecimals: decimals } : {}),
    ...(action.budget === "token" ? { approve: getAddress(picked[0]!.address) } : {}),
  }];
}

function decimalToUnits(amount: string, decimals: number): bigint {
  if (!/^\d{1,30}(\.\d+)?$/.test(amount)) throw new Error(`${amount} is not an amount`);
  const [whole, fraction = ""] = amount.split(".");
  if (fraction.length > decimals) throw new Error(`${amount}: at most ${decimals} decimals`);
  return BigInt(whole! + fraction.padEnd(decimals, "0"));
}

/** The registry as the API serves it: no functions, only data. */
export function registryView(network: "mainnet" | "testnet" | "all" = "all"): Array<RegistryEntry & { chains: Chain[] }> {
  return REGISTRY.map((entry) => ({
    ...entry,
    deployments: entry.deployments.filter((deployment) => network === "all" || CHAINS[deployment.chain].network === network),
  }))
    .filter((entry) => entry.deployments.length > 0)
    .map((entry) => ({ ...entry, chains: [...new Set(entry.deployments.map((deployment) => deployment.chain))] }));
}

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item);

const sameAddress = (a: string, b: string): boolean => {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
};

/**
 * Whether a contract-call block is exactly one of the registry's reviewed actions that move no
 * value out of the account (`budget: "none"`: a withdrawal, a redemption, an unstake paid back to
 * it). Only those may go without a budget (audit A-05); `token` arguments may name any subset of
 * the action's own tokens.
 */
export function returnsToAccount(block: RoleBlock): boolean {
  for (const entry of REGISTRY) {
    for (const deployment of entry.deployments) {
      for (const action of deployment.actions) {
        if (action.budget !== "none" || action.kind !== block.kind) continue;
        const target = deployment.contracts.find((item) => item.label === action.contract);
        if (!target) continue;
        if (block.kind === "near-call" && action.kind === "near-call") {
          if (
            block.contract === target.address && block.method === action.method && block.maxDeposit === action.maxDeposit &&
            block.maxGasTgas === action.maxGasTgas && block.conditions.length === 0 && block.chargeFrom === undefined
          ) return true;
        }
        if (block.kind === "solana-program" && action.kind === "solana-program") {
          const { kind: _kind, program, budget: _budget, ...rest } = block;
          if (program === target.address && stable(rest) === stable(action.template)) return true;
        }
        if (block.kind === "evm-call" && action.kind === "evm-call") {
          const chainId = CHAINS[deployment.chain].chainId;
          if (block.chainId !== chainId || !sameAddress(block.target, target.address) || block.signature !== action.signature) continue;
          if (block.approve !== undefined || (block.value ?? "none") !== "none" || block.args.length !== action.args.length) continue;
          const offered = (symbols: string[] | undefined) =>
            (symbols ?? []).map((symbol) => deployment.tokens.find((item) => item.symbol === symbol)?.address).filter((a): a is string => !!a);
          const matches = (arg: unknown, expected: unknown): boolean => {
            if (expected === "token" || expected === "token-out") {
              const allowed = offered(expected === "token" ? action.tokens : action.tokensOut);
              return typeof arg === "object" && arg !== null && "oneOf" in arg && Array.isArray(arg.oneOf) && arg.oneOf.length > 0 &&
                arg.oneOf.every((item: unknown) => typeof item === "string" && allowed.some((a) => sameAddress(a, item)));
            }
            if (typeof expected === "object" && expected !== null && "tuple" in expected) {
              const inner = (expected as { tuple: unknown[] }).tuple;
              return typeof arg === "object" && arg !== null && "tuple" in arg && Array.isArray(arg.tuple) &&
                arg.tuple.length === inner.length && inner.every((item, i) => matches((arg.tuple as unknown[])[i], item));
            }
            return stable(arg) === stable(expected);
          };
          if (action.args.every((expected, i) => matches(block.args[i], expected))) return true;
        }
      }
    }
  }
  return false;
}
