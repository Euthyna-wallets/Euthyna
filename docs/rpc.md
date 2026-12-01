# RPC endpoints

The API reaches every chain through a list of endpoints, tried in order (`apps/api/src/endpoints.ts`):

- **EVM**: viem's `fallback` transport moves to the next endpoint on a network error, an HTTP error
  or a timeout (10 s, one retry), never on a revert. A signed transaction resent is the same
  transaction: it cannot pay twice.
- **NEAR**: the pool (`rpc-pool.ts`) sets aside an endpoint that refuses for its rate or quota, and,
  for reads only, one that is down (connection refused, 5xx). A transaction send that failed is
  never resent elsewhere by the pool: it may have reached the chain.
- **Solana** (`@euthyna/sdk` `solanaRpc`): the next endpoint on a network error, a timeout (15 s),
  a 429 or a 5xx. A JSON-RPC error is the chain's answer.

On **testnet**, the free public endpoints listed in `TESTNET_PUBLIC` follow the configured ones.
On **mainnet**, nothing is built in: the API does not start without `NEAR_RPC_URL` (a mainnet
endpoint) and `SOLANA_RPC_URL`, and an EVM chain the API is asked to use needs its
`EVM_RPC_URLS_<chain id>` (1, 42161, 8453, 999).

Every setting takes a comma separated list, best first:

| Chain | Setting |
|---|---|
| NEAR | `NEAR_RPC_URL`, then `NEAR_RPC_URLS`, then `NEAR_RPC_FALLBACK_URL` |
| Base Sepolia / Ethereum Sepolia | `BASE_SEPOLIA_RPC_URL`, `ETHEREUM_SEPOLIA_RPC_URL` |
| Ethereum, Arbitrum, Base, HyperEVM | `EVM_RPC_URLS_1`, `EVM_RPC_URLS_42161`, `EVM_RPC_URLS_8453`, `EVM_RPC_URLS_999` |
| Solana | `SOLANA_RPC_URL` |

The API does not call Hyperliquid's API itself: the vault signs actions, and the caller sends them.

## Free endpoints (checked 2026-12-01)

The official public endpoints all say they are not meant for production. Free tiers that need a
free account give a key, which goes in the URL: keep those URLs in Fly secrets, never in the repository.

| Chain | No account | Free account (key) |
|---|---|---|
| NEAR | FastNEAR `rpc.mainnet.fastnear.com` (500K credits, once), dRPC `near.drpc.org` (about 2,100 CU/s), Intear `rpc.intea.rs`, ZAN `api.zan.top/near-mainnet` (about 20 req/s), NEAR `archival-rpc.mainnet.near.org` (severely rate limited) [1] | BlockPI, GetBlock, NodeReal, NOWNodes (key in the URL) [1] |
| Ethereum, Arbitrum, Base | Base `mainnet.base.org` and Arbitrum `arb1.arbitrum.io/rpc`: rate limited, no guarantee, not for production [2][3]; dRPC public nodes; PublicNode | Alchemy: 30M compute units a month, 300 CU/s per app [4]; dRPC: 50M CU per 30 days [5] |
| Solana | `api.mainnet.solana.com`: 100 requests / 10 s per IP, 40 per method, not for production [6] | Helius: 1M credits a month, 10 RPC requests/s [7]; Alchemy [4] |
| Hyperliquid | API: 1,200 weight a minute per IP; HyperEVM `rpc.hyperliquid.xyz/evm`: 100 requests a minute [8] | |

To set up before mainnet (each a free account, made by a person): **Alchemy** (EVM, Solana),
**Helius** (Solana), **dRPC** (EVM, NEAR). With them and the endpoints without account above,
each chain has at least three endpoints of different providers.

Sources:
1. [NEAR, RPC providers](https://docs.near.org/api/rpc/providers)
2. [Base, connecting to Base](https://docs.base.org/base-chain/quickstart/connecting-to-base)
3. [Arbitrum, RPC endpoints and providers](https://docs.arbitrum.io/build-decentralized-apps/reference/node-providers)
4. [Alchemy, what is included in the free tier](https://support.alchemy.com/articles/5827006872-what-is-included-in-the-free-tier)
5. [dRPC, free vs paid](https://drpc.org/docs/pricing/requests)
6. [Solana, clusters and public RPC endpoints](https://solana.com/docs/references/clusters)
7. [Helius, plans](https://www.helius.dev/docs/billing/plans)
8. [Hyperliquid, rate limits and user limits](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits)
