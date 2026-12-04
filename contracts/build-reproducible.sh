#!/usr/bin/env bash
# Reproducible builds of the contracts (NEP-330, cargo near build reproducible-wasm).
#
#   build-reproducible.sh           build every contract at HEAD into res/ and record the commit in res/BUILD
#   build-reproducible.sh --verify  rebuild the commit res/BUILD names and require the same bytes as res/
#
# Each contract is built in the Docker image its Cargo.toml pins by digest
# ([package.metadata.near.reproducible_build]), from a clone of the commit, so
# the wasm embeds `contract_source_metadata` naming this repository and that
# commit. HEAD must be clean and pushed to the repository: cargo near checks it.
#
# The commit is part of the bytes, so res/ always records the commit it was
# built from. --verify also requires that nothing a contract is built from
# changed since that commit (exit 2 when one did, 1 when the bytes differ). CI runs it (.github/workflows/contracts-wasm.yml);
# Docker is needed locally.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

CONTRACTS=(vault nomos dao-factory mock-mpc test-ft leash shares registry email-recovery sealed-orders owner)
# Everything under contracts/ a wasm is built from: all but the built files, the
# sandbox tests, docs, these scripts and scripts/.
SOURCES=(. ':(exclude)res' ':(exclude)tests' ':(exclude)**/*.md' ':(exclude)build.sh' ':(exclude)build-reproducible.sh' ':(exclude)scripts' ':(exclude)hyperliquid/vectors')

wasm_name() { echo "${1//-/_}"; }

build_at() {
  local root=$1 out
  out=$(realpath -m "$2")
  mkdir -p "$out"
  for contract in "${CONTRACTS[@]}"; do
    (cd "$root/contracts" && cargo near build reproducible-wasm --manifest-path "$contract/Cargo.toml" --out-dir "$out")
  done
}

record() {
  local rev=$1
  {
    echo "# Built by build-reproducible.sh from this commit; each wasm names it in contract_source_metadata."
    echo "commit $rev"
    (cd res && for contract in "${CONTRACTS[@]}"; do sha256sum "$(wasm_name "$contract").wasm"; done)
  } > res/BUILD
}

if [ "${1:-}" = "--verify" ]; then
  # Exit 2: res/ is out of date (a source changed, or no build recorded); 1: res/ is not what it claims.
  rev=$(awk '$1 == "commit" { print $2 }' res/BUILD 2>/dev/null || true)
  [ -n "$rev" ] || { echo "res/BUILD names no commit" >&2; exit 2; }
  if ! git diff --quiet "$rev" HEAD -- "${SOURCES[@]}"; then
    echo "contracts changed since $rev, the commit res/ was built from:" >&2
    git diff --stat "$rev" HEAD -- "${SOURCES[@]}" >&2
    echo "rebuild them: commit the contract-wasm artifact contracts-wasm.yml builds for this branch" >&2
    exit 2
  fi
  (cd res && sed -n 's/^\([0-9a-f]\{64\}\)  /\1  /p' BUILD | sha256sum --check --quiet) || { echo "res/ does not match res/BUILD" >&2; exit 1; }
  workdir=$(mktemp -d)
  trap 'git worktree remove --force "$workdir/src" >/dev/null 2>&1 || true; rm -rf "$workdir"' EXIT
  git worktree add --detach "$workdir/src" "$rev" >/dev/null
  build_at "$workdir/src" "$workdir/out"
  status=0
  for contract in "${CONTRACTS[@]}"; do
    file=$(wasm_name "$contract").wasm
    if cmp -s "res/$file" "$workdir/out/$file"; then
      echo "same bytes  $file  $(sha256sum < "res/$file" | cut -c1-64)"
    else
      echo "DIFFERENT   $file  committed $(sha256sum < "res/$file" | cut -c1-64) built $(sha256sum < "$workdir/out/$file" | cut -c1-64)" >&2
      status=1
    fi
  done
  exit $status
fi

rev=$(git rev-parse HEAD)
# Built outside the repository: a file written into res/ would make the tree
# dirty, and cargo near refuses to build from a dirty tree.
out=$(mktemp -d)
build_at "$(git rev-parse --show-toplevel)" "$out"
for contract in "${CONTRACTS[@]}"; do cp "$out/$(wasm_name "$contract").wasm" res/; done
rm -rf "$out"
record "$rev"
cat res/BUILD
