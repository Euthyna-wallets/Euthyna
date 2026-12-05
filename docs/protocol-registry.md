# The protocol registry

`packages/core/src/protocols.ts` lists well-known protocols a role can be given without writing its
permissions by hand. It is data: each address was read from the protocol's own deployment page or
repository (`source`, pinned to a commit when it is a repository) and checked on chain
(`packages/core/scripts/verify-registry.ts`): code present; for an upgradeable contract, the
implementation and its code hash, pinned in `protocols-pinned.ts`; a NEAR account's code hash; a
Solana program's last deployment slot; each token's decimals. `.github/workflows/registry.yml` runs
the check every Monday and on each change: when a protocol upgrades a contract, the job fails until
someone reviews the change and pins it again (`pnpm --filter @euthyna/sdk registry:pin`).

An action compiles into ordinary role blocks (`evm-call`, `near-call`, `solana-program`), which the
vault checks like any other: the registry saves writing them and grants nothing by itself. Amounts
the role may spend come back to the account: deposits are made on its behalf, withdrawals and
redemptions pay it, swaps send their output to it. A protocol that is not here is still reachable:
the console's "Call an EVM contract" reads a verified contract's functions from Sourcify and lets the
owners set a check per argument; NEAR calls and Solana instructions are written by hand the same way.

## How the protocols were chosen

DefiLlama's TVL per chain (`api.llama.fi/protocols`, `chainTvls`, read 2026-12-01), without
exchanges and canonical bridges; HyperEVM is DefiLlama's "Hyperliquid L1". For each of the largest,
the registry has an entry when our engines can serve it with a check that holds; otherwise the reason
is below.

| Chain | Largest by TVL | In the registry | Not yet, and why |
|---|---|---|---|
| Ethereum | Lido, Aave V3, SSV Network, LayerZero V2, Binance staked ETH, Ethena USDe, EigenCloud, Morpho Blue, USDT0, ether.fi Stake, Sky Lending, SparkLend | Lido (stake, wrap, unwrap), Aave V3, Sky Savings (sUSDS), Spark Savings (sUSDC), Fluid, Compound V3, Uniswap V3 | SSV (validator operations), LayerZero and USDT0 (bridges: messages with fees and options, not checked yet), Binance staked ETH, Ethena, EigenCloud and ether.fi (not entered yet), Morpho Blue markets (by hand: a curator's ERC-4626 vault takes the same checks as Spark Savings), SparkLend (not entered yet) |
| Arbitrum | Aave V3, Spark Savings, GMX, USD AI, Morpho Blue, Fluid, Uniswap V3, Hyperliquid Bridge, Steakhouse, LayerZero V2 | Aave V3, Spark Savings, Fluid, Uniswap V3, Compound V3 | GMX (orders go through `multicall(bytes[])`, which `evm-call` cannot check argument by argument), USD AI (not entered yet), Morpho and its curators (by hand, ERC-4626), Hyperliquid Bridge (a USDC transfer to the bridge: a payment to a payee), LayerZero |
| Base | Morpho Blue, Steakhouse, Gauntlet, Aave V3, Uniswap V3, Grove, Aero Slipstream, Uniswap V4, Aera V3 | Aave V3, Uniswap V3, Spark Savings, Fluid, Compound V3 | Morpho and its curators (by hand), Grove and Aera (not entered yet), Aerodrome (its routes are an array of structs: `evm-call` checks static types only), Uniswap V4 (the Universal Router takes encoded commands as `bytes`, which `evm-call` cannot check) |
| HyperEVM | Hyperliquid Bridge, Hyperliquid Earn, Kinetiq kHYPE, HyperLend, stHYPE, Hyperliquid HLP, Hyperliquid Spot, Morpho Blue | Kinetiq (stake, unstake, claim) | Hyperliquid itself is the `hyperliquid` block (trading and transfers on HyperCore); Earn and HLP deposits are HyperCore actions the `hyperliquid` block does not check yet; HyperLend (no deployment page of its own found), stHYPE (not entered yet), Morpho (by hand) |
| Solana | Sanctum, Kamino Lend, Jupiter Lend, Raydium AMM, Jito, Binance Staked SOL, Jupiter Perps, Jupiter Staked SOL | Jito (open the JitoSOL account, stake SOL) | Sanctum, Jupiter and Raydium (not entered yet; a transaction that needs address lookup tables is refused by the vault in v1); Kamino and Jupiter Lend (not entered yet); Binance Staked SOL (not entered yet) |
| NEAR | Rhea Lend, NEAR Intents, Meta Pool, Rhea LST, LiNEAR, Rhea DEX | Meta Pool, LiNEAR, Rhea LST (stake, unstake, withdraw) | Rhea Lend (no contract page of its own found), NEAR Intents (not entered yet), Rhea DEX (its swap message format still to be confirmed from its own docs) |

## Sources

| Protocol | Source of its addresses |
|---|---|
| Aave V3 | bgd-labs/aave-address-book `f5ef7cd635da` (Aave's address book) |
| Compound V3 | compound-finance/comet `f766f51583c2`, `deployments/<chain>/usdc/roots.json` |
| Lido | lidofinance/docs `73708f79949c`, `docs/deployed-contracts/index.md` |
| Spark and Sky Savings | sparkdotfi/spark-address-registry `28a6ef4eccb4` |
| Fluid | Instadapp/fluid-contracts-public `404d73f91e68`, `deployments/deployments.md` |
| Uniswap V3 | Uniswap/docs `54f3200b76e2`, `content/protocols/v3/deployments/` |
| Kinetiq | kinetiq.xyz/docs/integration |
| Meta Pool, LiNEAR, Rhea LST | docs.near.org/primitives/liquid-staking |
| Jito | go.jito.network/docs/jitosol/deployed-programs; JitoSOL's mint read from the pool account; DepositSol from solana-program/stake-pool `8b1892608371`; CreateIdempotent from solana-program/associated-token-account `6df5f27a328e` |
