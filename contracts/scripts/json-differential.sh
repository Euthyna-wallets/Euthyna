#!/usr/bin/env bash
# The vault reads its JSON as serde's derive did: vault/src/json_differential.rs, run on both.
# Builds the vault's tests twice (about 3 GB of disk), in target/json-serde and target/json-lean.
set -euo pipefail
cd "$(dirname "$0")/.."
out="${JSON_DIFFERENTIAL_DIR:-$(mktemp -d)}"
mkdir -p "$out"

# Every JSON type of the vault is in the registry.
awk '
  /#\[near\(/ { attr = $0; open = 1 }
  open && !/#\[near\(/ { attr = attr $0 }
  open && /\)\]/ { open = 0; json = (attr ~ /serializers *= *\[[^]]*json/) }
  /^ *(pub(\([a-z]+\))? )?(struct|enum) / {
    if (json) { name = $0; sub(/^ *(pub(\([a-z]+\))? )?(struct|enum) /, "", name); sub(/[^A-Za-z0-9_].*/, "", name); print name }
    json = 0
  }' vault/src/*.rs | sort -u > "$out/sources.txt"
grep -o 'crate::[A-Za-z0-9_:]*' vault/src/json_differential_types.rs | sed 's/.*:://' | sort -u > "$out/registry.txt"
if ! diff "$out/sources.txt" "$out/registry.txt" > "$out/types.diff"; then
  echo "the registry (vault/src/json_differential_types.rs) and the sources disagree:" >&2
  cat "$out/types.diff" >&2
  exit 1
fi

run() { cargo test -q -p vault --lib --target-dir "target/json-$1" the_vault_reads_json_as_serdes_derive_does > "$out/$1.log" 2>&1 || { cat "$out/$1.log" >&2; exit 1; }; }
EUTHYNA_SERDE_DERIVE=1 JSON_CORPUS_WRITE="$out/corpus.tsv" JSON_CORPUS="$out/corpus.tsv" JSON_RESULTS="$out/serde.tsv" run serde
JSON_CORPUS="$out/corpus.tsv" JSON_RESULTS="$out/lean.tsv" run lean

# The one difference allowed: an object given as an array (kind as-array), read by serde's
# derive and refused by the vault.
paste -d '\n' "$out/serde.tsv" "$out/lean.tsv" | awk -F '\t' -v out="$out/differences.tsv" '
  NR % 2 { before = $0; verdict = $4; next }
  { total += 1
    if ($0 == before) next
    if ($2 ~ /^as-array/ && verdict ~ /^OK/ && $4 == "REFUSED") { arrays += 1; next }
    other += 1; print before "\n" $0 > out }
  END { printf "%d entries on %d types: %d arrays read by serde'"'"'s derive only, %d other differences\n", total, types, arrays, other; exit other > 0 }
' types="$(wc -l < "$out/registry.txt")"
if [ -s "$out/corpus.tsv.without" ]; then echo "compared on scalars only: $(tr '\n' ' ' < "$out/corpus.tsv.without")"; fi
