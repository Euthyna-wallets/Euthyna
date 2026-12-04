# Vendored Rust crates

## ultrahonk-no-std (from [zkVerify/ultrahonk_verifier](https://github.com/zkVerify/ultrahonk_verifier) v0.4.0, commit `610d689`, MIT/Apache-2.0)

A Rust port of Noir's UltraHonk Solidity verifier, used by `contracts/email-recovery` to verify
ZK Email proofs on chain. One change, behind the `near` feature: the final pairing check calls
NEAR's `alt_bn128_pairing_check` host function on the same two pairs instead of computing the
pairing in WebAssembly (about 150 Tgas cheaper). The multi-scalar multiplication goes through the
crate's own `CurveHooks`, which `contracts/email-recovery` implements with
`alt_bn128_g1_multiexp`. Diff: `diff -ru <upstream v0.4.0> contracts/vendor/ultrahonk-no-std`,
or search `Euthyna patch` in `src/lib.rs` and `near` in `Cargo.toml`.

## near-sdk-macros (from crates.io, 5.30.2, MIT/Apache-2.0)

The macros of near-sdk, as published, with one change in two places (`src/lib.rs`, the derive
`#[near(serializers = [json])]` gives a type; `src/core_impl/code_generator/attr_sig_info.rs`, the
derive a method's arguments get): for the crates `lean_json_crate` names (the vault) they derive
`lean_json::Deserialize` (`contracts/lean-json`) instead of serde's. Every other crate is built as
with upstream. `contracts/Cargo.toml` puts it in place of the published crate
(`[patch.crates-io]`). Diff: `diff -ru <near-sdk-macros 5.30.2> contracts/vendor/near-sdk-macros`,
or search `Euthyna patch`. `contracts/scripts/json-differential.sh` and
`contracts/scripts/json-arguments-testnet.cjs` compare the two derives.
