"""Test vectors from the official SDK (hyperliquid-python-sdk, pinned in requirements.txt).

Run: python -I gen.py > vectors.json. Every value is computed by the SDK's own functions:
msgpack of the action, action_hash, the EIP-712 digests eth_account signs, float_to_wire,
and a signature by a fixed test key, so the Rust crate can be checked byte for byte.
"""

import json
import sys

import msgpack
from eth_account import Account
from eth_account.messages import _hash_eip191_message, encode_typed_data
from eth_utils import to_hex

from hyperliquid.utils import signing as s

KEY = "0x" + "11" * 32
WALLET = Account.from_key(KEY)
VAULT = "0x1719884eb866cb12b2287399b15f7db5e7d775ea"
DEST = "0x5e9ee1089755c3435139848e47e6635505d5a13a"


def digest(data):
    return to_hex(_hash_eip191_message(encode_typed_data(full_message=data)))


def order_wire(asset, is_buy, px, sz, reduce_only, order_type, cloid=None):
    wire = {
        "a": asset,
        "b": is_buy,
        "p": s.float_to_wire(px),
        "s": s.float_to_wire(sz),
        "r": reduce_only,
        "t": s.order_type_to_wire(order_type),
    }
    if cloid is not None:
        wire["c"] = cloid
    return wire


L1 = [
    ("order_limit_gtc", s.order_wires_to_order_action([order_wire(0, True, 100000.0, 0.001, False, {"limit": {"tif": "Gtc"}})])),
    ("order_ioc_reduce_cloid", s.order_wires_to_order_action([order_wire(4, False, 3456.7, 1.25, True, {"limit": {"tif": "Ioc"}}, "0x00000000000000000000000000000001")])),
    ("order_spot_alo", s.order_wires_to_order_action([order_wire(10000, True, 0.30000000000000004, 1000.0, False, {"limit": {"tif": "Alo"}})])),
    ("order_trigger_tp", s.order_wires_to_order_action([order_wire(1, False, 2000.0, 0.5, True, {"trigger": {"triggerPx": 2100.5, "isMarket": True, "tpsl": "tp"}})], grouping="normalTpsl")),
    ("order_two_builder", s.order_wires_to_order_action([
        order_wire(0, True, 95000.0, 0.01, False, {"limit": {"tif": "Gtc"}}),
        order_wire(0, False, 105000.0, 0.01, True, {"trigger": {"triggerPx": 104000.0, "isMarket": False, "tpsl": "sl"}}),
    ], builder={"b": DEST, "f": 10}, grouping="positionTpsl")),
    ("order_big_asset_small_size", s.order_wires_to_order_action([order_wire(170000, True, 0.00001234, 123456789.12345678, False, {"limit": {"tif": "Gtc"}})])),
    ("cancel_two", {"type": "cancel", "cancels": [{"a": 0, "o": 91490942}, {"a": 10001, "o": 18446744073709551615}]}),
    ("update_leverage_cross", {"type": "updateLeverage", "asset": 3, "isCross": True, "leverage": 10}),
    ("update_leverage_isolated", {"type": "updateLeverage", "asset": 300, "isCross": False, "leverage": 40}),
]

NONCES = [(1733011200000, None, None), (1733011200000, VAULT, None), (1733011200123, None, 1733011260000), (1733011200123, VAULT, 1733011260000)]

USER = [
    ("usdSend", s.USD_SEND_SIGN_TYPES, "HyperliquidTransaction:UsdSend", {"destination": DEST, "amount": "1250.5", "time": 1733011200000, "type": "usdSend"}),
    ("spotSend", s.SPOT_TRANSFER_SIGN_TYPES, "HyperliquidTransaction:SpotSend", {"destination": DEST, "amount": "0.1", "token": "PURR:0xc4bf3f870c0e9465323c0b6ed28096c2", "time": 1733011200001, "type": "spotSend"}),
    ("withdraw3", s.WITHDRAW_SIGN_TYPES, "HyperliquidTransaction:Withdraw", {"destination": DEST, "amount": "10", "time": 1733011200002, "type": "withdraw3"}),
    ("usdClassTransfer", s.USD_CLASS_TRANSFER_SIGN_TYPES, "HyperliquidTransaction:UsdClassTransfer", {"type": "usdClassTransfer", "amount": "250", "toPerp": True, "nonce": 1733011200003}),
]

out = {"sdk": "hyperliquid-python-sdk 0.24.1", "signer": WALLET.address.lower(), "l1": [], "user": [], "float_to_wire": []}

for name, action in L1:
    for nonce, vault, expires in NONCES:
        h = s.action_hash(action, vault, nonce, expires)
        entry = {"name": name, "action": action, "nonce": nonce, "vault": vault, "expires_after": expires, "msgpack": msgpack.packb(action).hex(), "action_hash": to_hex(h)}
        for mainnet in (True, False):
            data = s.l1_payload(s.construct_phantom_agent(h, mainnet))
            sig = s.sign_l1_action(WALLET, action, vault, nonce, expires, mainnet)
            entry["mainnet" if mainnet else "testnet"] = {"digest": digest(data), "signature": sig}
        out["l1"].append(entry)

for name, types, primary, action in USER:
    for mainnet in (True, False):
        a = dict(action)
        sig = s.sign_user_signed_action(WALLET, a, types, primary, mainnet)
        out["user"].append({"name": name, "mainnet": mainnet, "action": a, "digest": digest(s.user_signed_payload(primary, types, a)), "signature": sig})

for x in [0.0, -0.0, 1.0, 100.0, 0.1, 0.30000000000000004, 1e-8, 1234.5678, 123456789.12345678, 0.00001234, 2100.5, 1e20, 1.5e-7]:
    out["float_to_wire"].append({"input": repr(x), "wire": s.float_to_wire(x)})
for x in [1e-9, 0.123456789]:
    try:
        s.float_to_wire(x)
        raise SystemExit(f"expected rounding error for {x}")
    except ValueError:
        out["float_to_wire"].append({"input": repr(x), "wire": None})

json.dump(out, sys.stdout, indent=1)
sys.stdout.write("\n")
