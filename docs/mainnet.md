# Opening mainnet

A server serves one network. The mainnet server is a second deployment (its own Fly apps, its own
database), configured as below. Nothing here has run on mainnet yet: the code paths are the
testnet ones, selected by `NEAR_NETWORK_ID=mainnet`, and are covered by unit tests only.

## What was checked on chain (3 December 2026)

| | Result |
| --- | --- |
| NEAR MPC `v1.signer` | Same code as `v1.signer-prod.testnet` (hash `GyLc4x4iNZ9cKNPeJE1DD5knt6i5YKmvmEDHY8GZgUjE`), same domains: 0 ECDSA, 1 Ed25519, 3 ForeignTx. The vault needs no change |
| Chains MPC attests (`get_available_foreign_chains`) | Solana, Base, Bnb, Arbitrum, Polygon, Avalanche, and others. **Not Ethereum, not Bitcoin** |
| Base tokens and routers | USDC, EURC, WETH, SwapRouter02, Uniswap V2 router: addresses from Circle's and Uniswap's documentation, read back on Base (symbol, decimals, WETH9, factory) |

Ethereum is not attested by MPC. From vault version 16 the vault settles there on Euthyna's
attestation (`settle_attested`): the worker signs that the transaction the vault signed was mined,
with `ATTESTER_PRIVATE_KEY`, and the vault checks it against the key Nomos names
(`set_attester_key`, owner only). It never returns a budget: a wrong attestation frees a wallet too
early, nothing else, and `release_unconfirmed` (6 h) still works without it. Mainnet's Nomos must be
deployed from the current `contracts/res/nomos.wasm` (the first testnet one has no `attester_key`,
hence `euthyna-attester.testnet` there), and its owner sets the key once.

## What the server does differently on mainnet

- Chains: Base (8453) and Ethereum (1) instead of Base Sepolia and Sepolia (`src/evm-chains.ts`).
- New vaults are created with `settlement_config.mainnet = true`: the vault then asks MPC for
  `Finalized` blocks and the mainnet chain ids.
- It refuses to start unless `NEAR_RPC_URL`, `SOLANA_RPC_URL`, `BASE_RPC_URL`, `ETHEREUM_RPC_URL`
  and `BITCOIN_API_URL` (an Esplora API, e.g. `https://mempool.space/api`) name mainnet endpoints and `NOMOS_ID`, `MPC_CONTRACT_ID`, `DAO_FACTORY_ID` and the relayer are
  mainnet accounts. No public endpoint is used as a fallback.
- Delegated mode (EIP-7702) uses `EuthynaExecutor` on Base, `0xAD20b890eABbF6087Bde1deEa68DbA7201D3Ac22`
  (deployed on 3 December 2026, transaction `0x5b1539da1e01d5ccd467cd328cc3d860a6597e0efcfbef968b5ef4a0508540a2`;
  its code equals the executor tested on Base Sepolia).
- Kits and the token-named role blocks stay testnet-only: mainnet roles are written with contract
  calls (`evm-call`, `near-call`, `solana-program`, `evm-signatures`, `hyperliquid`).
- The gas tank runs when `BASE_GAS_TANK_PRIVATE_KEY` is set: it then gives **real ETH** to wallets,
  capped by `BASE_GAS_TANK_PER_WALLET_DAY_WEI`. Leave the key unset to make wallets pay their own gas.

## Steps, in order

Costs are paid by the operator.

1. **NEAR accounts.** The relayer (it is also the parent of every vault: `NEAR_ACCOUNT_PARENT` must
   be the relayer) and the Nomos account, both with full-access keys kept offline after setup.
2. **Nomos.** Deploy `contracts/res/nomos.wasm` on the Nomos account (`new` with its owner), then
   publish the vault: `node nomos-publish.cjs contracts/res/vault.wasm "<notes>"`. The hash must be
   `86kQkbibScqEajp64YJ95nh8uEDhTeZ3JKr57FdPfUZx` (version 15, sha256 `697acbba…`): the build is
   reproducible, so the testnet and mainnet versions are the same bytes. Publishing costs the
   storage of 1.4 MB as a global contract: about 140 NEAR on testnet.
3. **Executor** (optional, for delegated mode). One transaction, about 985,000 gas on Base:
   `RPC_URL=<base> DEPLOYER_KEY=0x… tsx apps/api/scripts/deploy-executor.mts contracts/evm/executor/creation.hex`.
   It goes through the deterministic deployment proxy (CREATE2), so the address is
   `0xAD20b890eABbF6087Bde1deEa68DbA7201D3Ac22` on every chain, and any funded key can send it.
   `creation.hex` is the creation code of `contracts/evm/executor` (solc 0.8.38, as foundry.toml);
   its runtime code is byte for byte the executor tested on Base Sepolia (`0x76bb…75ed`). Done on
   Base Sepolia on 3 December 2026 from an account's own wallet: same address, same code.
   **Done on Base on 3 December 2026.**
4. **Endpoints.** Paid RPC for NEAR, Base, Ethereum and Solana (docs/rpc.md).
5. **Server.** New Fly apps and PostgreSQL. Secrets:

   ```
   NEAR_NETWORK_ID=mainnet
   NEAR_RPC_URL=…            NEAR_RPC_URLS=…
   NEAR_RELAYER_ACCOUNT_ID=… NEAR_RELAYER_PRIVATE_KEY=…
   NOMOS_ID=…                MPC_CONTRACT_ID=v1.signer
   DAO_FACTORY_ID=sputnik-dao.near
   BASE_RPC_URL=…            ETHEREUM_RPC_URL=…         SOLANA_RPC_URL=…
   BITCOIN_API_URL=https://mempool.space/api
   OMNIROLES_RULE_DELAY_SECONDS=86400
   ATTESTER_PRIVATE_KEY=…    (Ed25519 seed, hex; its public key goes to Nomos)
   BASE_GAS_TANK_PRIVATE_KEY=…   (optional)
   ```

   plus the secrets every server has (database, auth, webhooks, mail). Build the console with
   `VITE_NEAR_NETWORK=mainnet`.
6. **Fund** the relayer (it pays every owner action and agent call) and, if used, the gas tank.
7. **Prove it.** Run `examples/quickstart` and the end-to-end campaign against the mainnet API
   with small amounts before opening it.

## Not done

- The bank rail, email recovery, Omni Bridge fees and the shares contracts still default to testnet
  accounts: each is off or must be named for mainnet before use.
- No Aave pool and no bridge in the Base profile: neither address was checked against its issuer.
- No third-party audit.
