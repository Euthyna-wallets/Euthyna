#!/usr/bin/env bash
# The vault's builds: every feature alone, none, and all compile and pass clippy; the build
# without any feature ("core": owners, recovery, roles and budgets, EVM transactions and their
# settlement) exports exactly res/vault_core_exports.txt.
#
#   scripts/builds.sh          checks
#   scripts/builds.sh --write  rewrites res/vault_core_exports.txt from the core build
set -euo pipefail
cd "$(dirname "$0")/.."
features=$(sed -n '/^\[features\]/,/^$/p' vault/Cargo.toml | grep -E '^[a-z]+ = \[\]' | cut -d' ' -f1)
lint() { cargo clippy -q -p vault --target wasm32-unknown-unknown --lib "$@" -- -D warnings; }
lint
lint --no-default-features
for feature in $features; do lint --no-default-features --features "$feature"; done

(cd vault && cargo near build non-reproducible-wasm --no-embed-abi --no-default-features > /dev/null 2>&1)
core=target/near/vault/vault.wasm
exports=$(python3 - "$core" <<'PY'
import sys
b = open(sys.argv[1], "rb").read()
def leb(i):
    value = shift = 0
    while True:
        byte = b[i]; i += 1; value |= (byte & 0x7F) << shift; shift += 7
        if byte < 0x80: return value, i
i, names = 8, []
while i < len(b):
    section = b[i]; size, i = leb(i + 1)
    if section == 7:
        count, j = leb(i)
        for _ in range(count):
            length, j = leb(j); name = b[j:j + length].decode(); j += length
            kind = b[j]; _, j = leb(j + 1)
            if kind == 0: names.append(name)
    i += size
print("\n".join(sorted(names)))
PY
)
if [ "${1:-}" = "--write" ]; then echo "$exports" > res/vault_core_exports.txt; fi
diff <(echo "$exports") res/vault_core_exports.txt || { echo "the core build's entry points are not res/vault_core_exports.txt (--write to accept)" >&2; exit 1; }
echo "core: $(wc -c < "$core") bytes, $(echo "$exports" | wc -l) entry points (not a reproducible build)"
