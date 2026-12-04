# Kernel and adapter: a measure

A prototype, apart from `contracts/`. It answers one question: what does it cost to move a rule out
of the vault into a contract of its own?

- `kernel`: owner, agents, each role's budget, each chain's nonce, and the request to NEAR MPC. It
  reads neither the role's parameters nor the agent's request: it passes both to the role's adapter.
- `adapter-evm`: one rule (a transfer of the chain's coin or of one token to a listed recipient,
  under a ceiling), no state, one method. It answers the digest to sign, the amount to count and
  the unsigned transaction, or fails.
- `rule`: that rule as a function. Built with `--features inline`, the kernel runs it itself
  (`execute_inline`): the vault as it is built today, and the baseline.

The budget stays in the kernel: whatever an adapter answers, a role never spends more than its
budget. What an adapter does decide is the bytes signed, so a kernel for accounts would take
adapters only by code hash, published as vault versions are, and enabled by the owners after their
delay. The prototype names its adapter by account and has one owner, named by its NEAR account.

## Measured on testnet, 4 December 2026

`scripts/measure.cjs`, with the real NEAR MPC (`v1.signer-prod.testnet`), the same ten requests
through each path in turn, timed from sending to the last receipt.

| | Through the adapter | Inline |
| --- | --- | --- |
| Signed | 10 of 10 | 10 of 10 |
| Time, median (min, max) | 7.7 s (7.1, 8.4) | 6.6 s (5.8, 7.1) |
| Blocks, median | 11 | 9 |
| Receipts | 11 | 7 |
| Gas burnt, median | 18.25 Tgas | 14.15 Tgas |
| NEAR burnt, median | 0.00171 | 0.00135 |

Both kernels signed the same digest, with the same nonce and the same amount counted, for each of
the ten requests. Through the adapter: a recipient the rule does not list is refused and its nonce
and budget are untouched; with a budget of 1,500, a first request of 1,000 is signed and a second
is refused by the kernel.

Sizes (not reproducible builds): kernel 181,041 bytes, adapter 106,225, kernel with the rule inline
211,512. The vault, version 20, is 1,237,475 bytes with every chain and protocol inside.

Not measured: a kernel with the vault's owners (passkeys, wallets, thresholds), delays, holds and
recovery, which would be larger than this one; settlement, which an adapter would also read.

## Run it

```bash
(cd adapter-evm && cargo near build non-reproducible-wasm --no-embed-abi)
(cd kernel && cargo near build non-reproducible-wasm --no-embed-abi)             # kernel.wasm
(cd kernel && cargo near build non-reproducible-wasm --no-embed-abi --features inline)  # kernel-inline.wasm
PAYER=you.testnet PAYER_KEY_FILE=… OUT=<dir with the three wasm> KEY_DIR=<a private dir> node scripts/measure.cjs
```

It creates three accounts under `PAYER` (about 9 NEAR locked) and deletes them at the end.
