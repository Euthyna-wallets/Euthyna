# hyperliquid

HyperCore actions as the vault will sign them. This crate only reads, serialises and hashes; it holds no key and is not wired into the vault yet.

## What it does

- `Action::parse`: reads an agent's action, strictly. It refuses:
  - a duplicated key, a float, a negative number or an unknown field;
  - a decimal not in the SDK's wire form;
  - a non-lowercase address;
  - `hyperliquidChain` and `signatureChainId`, which the vault sets itself.
- `L1Action::msgpack` and `action_hash`: the bytes and the hash the official SDK computes (`msgpack.packb(action)`, then the nonce, the vault marker and the expiry).
- `l1_digest`: the EIP-712 "phantom agent" (`Agent(string source,bytes32 connectionId)`, domain `Exchange`, chain 1337). `source` is `a` on mainnet, `b` on testnet.
- `user_signed_digest`: `HyperliquidTransaction:UsdSend`, `SpotSend`, `Withdraw` and `UsdClassTransfer`, domain `HyperliquidSignTransaction`, signing chain `0x66eee` as the SDK uses it.
- `Action::to_json`: the action as the exchange endpoint takes it.
- Typed fields for a role to check: asset, side, price, size, reduce-only, order type, leverage, destination, amount, and `Order::notional`.

| Kind | Actions |
| --- | --- |
| L1 (trading) | `order` (limit and trigger, grouping, optional builder fee), `cancel`, `updateLeverage` |
| User-signed (funds) | `usdSend`, `spotSend`, `withdraw3`, `usdClassTransfer` |

## Refused by design

- **`approveAgent`.** An API ("agent") wallet can trade for the account with no role in between. The vault signs every action itself instead.
- **Not supported yet:**
  - sub-accounts in `usdClassTransfer`;
  - sub-builders (`s`) in a builder fee;
  - the cancel `f` flag;
  - every other action type.

## Reference and tests

The reference is Hyperliquid's official Python SDK, `hyperliquid-python-sdk` 0.24.1 (`hyperliquid/utils/signing.py`, `exchange.py`), together with the exchange endpoint page of the official documentation.

`vectors/gen.py` builds `vectors/vectors.json` with that SDK, pinned in `vectors/requirements.txt`. It contains:
- 9 L1 actions, each with 4 combinations of nonce, vault and expiry, on mainnet and testnet;
- 4 user-signed actions, on mainnet and testnet;
- `float_to_wire` cases;
- a signature from a fixed test key for every action.

`tests/vectors.rs` replays all of it byte for byte: the msgpack, the action hash, both digests and the address each signature recovers to.

To regenerate:

```
python3 -m venv /tmp/hl && /tmp/hl/bin/pip install -r vectors/requirements.txt
/tmp/hl/bin/python -I vectors/gen.py > vectors/vectors.json
```

One quirk of the SDK: `float_to_wire(-0.0)` returns `"-0"`, because its `rounded == "-0"` test compares against `"-0.00000000"` and never matches. This crate accepts no sign at all, so `-0` is refused.
