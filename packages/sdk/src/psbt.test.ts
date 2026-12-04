import { describe, expect, it } from "vitest";

import { ownerActionText } from "./owner-actions.js";
import { addressOfScript, builtTransactionOf, builtTransactionText, combinePsbts, extractTransaction, parsePsbt, psbtOfBuilt, scriptOfAddress, serializePsbt, signPsbt } from "./psbt.js";

const unhex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

// Built and signed by @scure/btc-signer 2.4.1 on testnet (the account's key: 32 bytes of 7):
// version 2, lock time 500, a Taproot output, 11 bytes of data, the change; `mixed` has another
// party's input between the account's two. The vault's own tests use the same transactions.
const OWN = "tb1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j20l03x8";
const TAPROOT = "tb1pngylwuvf9ud79em6cvp0lzx48t7ujn36670kdfsxt08ngvmc59xsuh0yev";
const KEY = unhex("02989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f");
const VECTORS = {
  "mixed": {
    "unsigned": "cHNidP8BAOUCAAAAAwGqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAAAAAD+////A8zMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMwHAAAAAP////8Cu7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7uwMAAAAA/f///wPA1AEAAAAAACJRIJoJ93GJLxvi53rDAv+I1Tr9yU46159mpgZbzzQzeKFNAAAAAAAAAAANagtoZWxsbyB3b3JsZOAiAgAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkr0AQAAAAEBH/BJAgAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkoAAQEfcBEBAAAAAAAWABRnDKp55R147QxYO4n/OdnEm3GZ5wABAR9QwwAAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZKAAAAAA==",
    "partial": "cHNidP8BAOUCAAAAAwGqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAAAAAD+////A8zMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMwHAAAAAP////8Cu7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7uwMAAAAA/f///wPA1AEAAAAAACJRIJoJ93GJLxvi53rDAv+I1Tr9yU46159mpgZbzzQzeKFNAAAAAAAAAAANagtoZWxsbyB3b3JsZOAiAgAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkr0AQAAAAEBH/BJAgAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkoiAgKYnAt2y1Y5cf3JvvMewGw1YPMknW7p5dg8V2JVluBfb0cwRAIgN4HVoTnifTeqJNIHE+9uw/tkCKY20HBoewwiYd6h44kCIANdvsP/Q5Q7rToeetAqLYTeufQauRUKIPm4zwMqk7vZAQABAR9wEQEAAAAAABYAFGcMqnnlHXjtDFg7if852cSbcZnnAAEBH1DDAAAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkoiAgKYnAt2y1Y5cf3JvvMewGw1YPMknW7p5dg8V2JVluBfb0cwRAIgPEQbj21CcLziGJF+6RqJ+L0GocuueEIZIWp681KWu7sCIBabyag0jHcVO/Vj6ZclQwxSO6rHL+O0HC7dFjlDeTNyAQAAAAA=",
    "sigs": [
      {
        "index": 0,
        "signature": "304402203781d5a139e27d37aa24d20713ef6ec3fb6408a636d070687b0c2261dea1e3890220035dbec3ff43943bad3a1e7ad02a2d84deb9f41ab9150a20f9b8cf032a93bbd901"
      },
      {
        "index": 2,
        "signature": "304402203c441b8f6d4270bce218917ee91a89f8bd06a1cbae784219216a7af35296bbbb0220169bc9a8348c77153bf563e99725430c523baac72fe3b41c2edd16394379337201"
      }
    ],
    "raw": "0200000000010301aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000feffffff03cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc0700000000ffffffff02bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0300000000fdffffff03c0d40100000000002251209a09f771892f1be2e77ac302ff88d53afdc94e3ad79f66a6065bcf343378a14d00000000000000000d6a0b68656c6c6f20776f726c64e022020000000000160014a3c6b1ee4a49d9f2af3b3802974744fba924164a0247304402203781d5a139e27d37aa24d20713ef6ec3fb6408a636d070687b0c2261dea1e3890220035dbec3ff43943bad3a1e7ad02a2d84deb9f41ab9150a20f9b8cf032a93bbd9012102989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f02483045022100c11f9a9fa4526cb04d6dfe1f193aff3f841269cc3f0c888a1576e58d5b6175a702200b2f23a3addb5c650c606f6e8d06de351e8fff5dfe2965b8bf28b58697ac332d01210256b328b30c8bf5839e24058747879408bdb36241dc9c2e7c619faa12b29209670247304402203c441b8f6d4270bce218917ee91a89f8bd06a1cbae784219216a7af35296bbbb0220169bc9a8348c77153bf563e99725430c523baac72fe3b41c2edd163943793372012102989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6ff4010000",
    "txid": "d63d68fb6b4f5329ed3138d0d71d2de043416d08ba82c100ba89e0a786e4c6b7",
    "final": "cHNidP8BAOUCAAAAAwGqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAAAAAD+////A8zMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMwHAAAAAP////8Cu7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7uwMAAAAA/f///wPA1AEAAAAAACJRIJoJ93GJLxvi53rDAv+I1Tr9yU46159mpgZbzzQzeKFNAAAAAAAAAAANagtoZWxsbyB3b3JsZOAiAgAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkr0AQAAAAEBH/BJAgAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkoBCGsCRzBEAiA3gdWhOeJ9N6ok0gcT727D+2QIpjbQcGh7DCJh3qHjiQIgA12+w/9DlDutOh560CothN659Bq5FQog+bjPAyqTu9kBIQKYnAt2y1Y5cf3JvvMewGw1YPMknW7p5dg8V2JVluBfbwABAR9wEQEAAAAAABYAFGcMqnnlHXjtDFg7if852cSbcZnnAQhsAkgwRQIhAMEfmp+kUmywTW3+Hxk6/z+EEmnMPwyIihV25Y1bYXWnAiALLyOjrdtcZQxgb26NBt41Ho//Xf4pZbi/KLWGl6wzLQEhAlazKLMMi/WDniQFh0eHlAi9s2JB3JwufGGfqhKykglnAAEBH1DDAAAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkoBCGsCRzBEAiA8RBuPbUJwvOIYkX7pGon4vQahy654QhkhanrzUpa7uwIgFpvJqDSMdxU79WPplyVDDFI7qscv47QcLt0WOUN5M3IBIQKYnAt2y1Y5cf3JvvMewGw1YPMknW7p5dg8V2JVluBfbwAAAAA="
  },
  "own": {
    "unsigned": "cHNidP8BALwCAAAAAgGqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAAAAAD+////Aru7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7sDAAAAAP3///8DwNQBAAAAAAAiUSCaCfdxiS8b4ud6wwL/iNU6/clOOtefZqYGW880M3ihTQAAAAAAAAAADWoLaGVsbG8gd29ybGSYNAEAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZK9AEAAAABAR/wSQIAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZKAAEBH1DDAAAAAAAAFgAUo8ax7kpJ2fKvOzgCl0dE+6kkFkoAAAAA",
    "partial": "cHNidP8BALwCAAAAAgGqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAAAAAD+////Aru7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7sDAAAAAP3///8DwNQBAAAAAAAiUSCaCfdxiS8b4ud6wwL/iNU6/clOOtefZqYGW880M3ihTQAAAAAAAAAADWoLaGVsbG8gd29ybGSYNAEAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZK9AEAAAABAR/wSQIAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZKIgICmJwLdstWOXH9yb7zHsBsNWDzJJ1u6eXYPFdiVZbgX29HMEQCICNHdRMFNk4gCwfD8AnHpz4v4m7oYO3uHoVUaqwWYAH+AiBg/u/K2TOUHUzRoFXGoyiqbJLC7eG4v6vfKB5qzNqgkAEAAQEfUMMAAAAAAAAWABSjxrHuSknZ8q87OAKXR0T7qSQWSiICApicC3bLVjlx/cm+8x7AbDVg8ySdbunl2DxXYlWW4F9vRzBEAiBD9HdTvUFjkWo1Cej54Vr/727sLGdlYuDA7wQF5rrMogIgDl8MN1N0zjUPdx31brgeBfhe4eCNCsEEhd+P9fyxxIYBAAAAAA==",
    "sigs": [
      {
        "index": 0,
        "signature": "304402202347751305364e200b07c3f009c7a73e2fe26ee860edee1e85546aac166001fe022060feefcad933941d4cd1a055c6a328aa6c92c2ede1b8bfabdf281e6accdaa09001"
      },
      {
        "index": 1,
        "signature": "3044022043f47753bd4163916a3509e8f9e15affef6eec2c676562e0c0ef0405e6bacca202200e5f0c375374ce350f771df56eb81e05f85ee1e08d0ac10485df8ff5fcb1c48601"
      }
    ],
    "raw": "0200000000010201aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000feffffff02bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0300000000fdffffff03c0d40100000000002251209a09f771892f1be2e77ac302ff88d53afdc94e3ad79f66a6065bcf343378a14d00000000000000000d6a0b68656c6c6f20776f726c649834010000000000160014a3c6b1ee4a49d9f2af3b3802974744fba924164a0247304402202347751305364e200b07c3f009c7a73e2fe26ee860edee1e85546aac166001fe022060feefcad933941d4cd1a055c6a328aa6c92c2ede1b8bfabdf281e6accdaa090012102989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f02473044022043f47753bd4163916a3509e8f9e15affef6eec2c676562e0c0ef0405e6bacca202200e5f0c375374ce350f771df56eb81e05f85ee1e08d0ac10485df8ff5fcb1c486012102989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6ff4010000",
    "txid": "c3a0f8ca8ca3045e64d51b7cf25ce743ee8af4ecd0a7079c4b33b56e76e8a169",
    "final": "cHNidP8BALwCAAAAAgGqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAAAAAD+////Aru7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7sDAAAAAP3///8DwNQBAAAAAAAiUSCaCfdxiS8b4ud6wwL/iNU6/clOOtefZqYGW880M3ihTQAAAAAAAAAADWoLaGVsbG8gd29ybGSYNAEAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZK9AEAAAABAR/wSQIAAAAAABYAFKPGse5KSdnyrzs4ApdHRPupJBZKAQhrAkcwRAIgI0d1EwU2TiALB8PwCcenPi/ibuhg7e4ehVRqrBZgAf4CIGD+78rZM5QdTNGgVcajKKpsksLt4bi/q98oHmrM2qCQASECmJwLdstWOXH9yb7zHsBsNWDzJJ1u6eXYPFdiVZbgX28AAQEfUMMAAAAAAAAWABSjxrHuSknZ8q87OAKXR0T7qSQWSgEIawJHMEQCIEP0d1O9QWORajUJ6PnhWv/vbuwsZ2Vi4MDvBAXmusyiAiAOXww3U3TONQ93HfVuuB4F+F7h4I0KwQSF34/1/LHEhgEhApicC3bLVjlx/cm+8x7AbDVg8ySdbunl2DxXYlWW4F9vAAAAAA=="
  }
} as const;

describe("Bitcoin addresses", () => {
  it("reads and writes each kind, on both networks, as the vault does", () => {
    // BIP-173 and BIP-350's own examples, and the legacy forms.
    const cases: Array<[string, string, boolean]> = [
      ["bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "0014751e76e8199196d454941c45d1b3a323f1433bd6", true],
      ["tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", "0014751e76e8199196d454941c45d1b3a323f1433bd6", false],
      ["tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7", "00201863143c14c5166804bd19203356da136c985678cd4d27a1b8c6329604903262", false],
      ["bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0", "512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", true],
      [TAPROOT, "51209a09f771892f1be2e77ac302ff88d53afdc94e3ad79f66a6065bcf343378a14d", false],
      ["1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2", "76a91477bff20c60e522dfaa3350c39b030a5d004e839a88ac", true],
      ["3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy", "a914b472a266d0bd89c13706a4132ccfb16f7c3b9fcb87", true],
    ];
    for (const [address, script, mainnet] of cases) {
      const read = scriptOfAddress(address);
      expect(read && hex(read.script), address).toBe(script);
      expect(read?.mainnet, address).toBe(mainnet);
      expect(addressOfScript(unhex(script), mainnet), address).toBe(address);
    }
    // A testnet legacy address goes to its script and back.
    const legacy = scriptOfAddress("mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd")!;
    expect(legacy.mainnet).toBe(false);
    expect(hex(legacy.script)).toMatch(/^76a914[0-9a-f]{40}88ac$/);
    expect(addressOfScript(legacy.script, false)).toBe("mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd");
    // A wrong checksum, mixed case, a version 1 address with version 0's checksum, not an address.
    for (const bad of ["tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsy", "tb1Qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd", "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN3", "0x1111111111111111111111111111111111111111", ""]) {
      expect(scriptOfAddress(bad), bad).toBeNull();
    }
    // Data and bare scripts have no address.
    expect(addressOfScript(unhex("6a0b68656c6c6f20776f726c64"), false)).toBeNull();
    expect(addressOfScript(unhex("51"), false)).toBeNull();
  });
});

describe("a PSBT", () => {
  const account = { chainId: 84532, address: OWN };

  it("is read into the transaction the vault signs: the account's inputs with their amounts, the others without", () => {
    const mixed = builtTransactionOf(parsePsbt(VECTORS.mixed.unsigned), account);
    expect(mixed).toEqual({
      chain_id: 84532, account: OWN, version: 2, locktime: 500,
      inputs: [
        { txid: `${"aa".repeat(31)}01`, vout: 0, sequence: 0xfffffffe, value: "150000" },
        { txid: `${"cc".repeat(31)}03`, vout: 7, sequence: 0xffffffff, value: null },
        { txid: `${"bb".repeat(31)}02`, vout: 3, sequence: 0xfffffffd, value: "50000" },
      ],
      outputs: [
        { address: TAPROOT, script: null, value: "120000" },
        { address: null, script: "6a0b68656c6c6f20776f726c64", value: "0" },
        { address: OWN, script: null, value: "140000" },
      ],
    });
    // A PSBT is written back as it came.
    expect(serializePsbt(parsePsbt(VECTORS.mixed.unsigned))).toBe(VECTORS.mixed.unsigned);
    expect(serializePsbt(parsePsbt(VECTORS.own.final))).toBe(VECTORS.own.final);
  });

  it("reads to the owners exactly as the vault writes it", () => {
    // The strings of contracts/vault/src/bitcoin_built.rs.
    const own = builtTransactionOf(parsePsbt(VECTORS.own.unsigned), account);
    expect(builtTransactionText(own)).toBe(`Sign a Bitcoin transaction built elsewhere, with the account's coins:\n- 0.00120000 BTC to ${TAPROOT}\n- 0.00000000 BTC as data 0x6a0b68656c6c6f20776f726c64\n- 0.00079000 BTC back to the account\nSpends 2 coins of the account worth 0.00200000 BTC\nNetwork fee 0.00001000 BTC\nNot valid before block 500`);
    const mixed = builtTransactionOf(parsePsbt(VECTORS.mixed.unsigned), account);
    const text = `Sign a Bitcoin transaction built elsewhere, with the account's coins:\n- 0.00120000 BTC to ${TAPROOT}\n- 0.00000000 BTC as data 0x6a0b68656c6c6f20776f726c64\n- 0.00140000 BTC back to the account\nSpends 2 coins of the account worth 0.00200000 BTC\nand 1 input of others, whose amounts the account cannot check: the fee is unknown, the account pays 0.00060000 BTC at most\nNot valid before block 500`;
    expect(builtTransactionText(mixed)).toBe(text);
    const args = Buffer.from(JSON.stringify({ transactions: [mixed] })).toString("base64");
    const action = ownerActionText({ vault: "v.testnet", action_id: "00".repeat(32), expires_at_ns: "1", action: { Calls: { calls: [{ method: "submit_bitcoin_built_transactions", args, gas_tgas: 100 }] } } });
    expect(action).toContain(text);
    expect(action).not.toContain("submit_bitcoin_built_transactions {");
  });

  it("comes back with the account's signatures: partial ones, or final for a transaction it signs alone", () => {
    const der = (vector: { sigs: ReadonlyArray<{ signature: string }> }) => vector.sigs.map((sig) => unhex(sig.signature));
    // Every input the account's: finalized, it is scure's own final PSBT and transaction.
    const own = parsePsbt(VECTORS.own.unsigned);
    const final = signPsbt(own, builtTransactionOf(own, account), der(VECTORS.own), KEY);
    expect(serializePsbt(final)).toBe(VECTORS.own.final);
    expect(extractTransaction(final)).toEqual({ raw: VECTORS.own.raw, txid: VECTORS.own.txid });
    // Not finalized: scure's PSBT after it signed.
    expect(serializePsbt(signPsbt(own, builtTransactionOf(own, account), der(VECTORS.own), KEY, false))).toBe(VECTORS.own.partial);
    // With another party's input: the account's two are signed, the transaction is not complete.
    const mixed = parsePsbt(VECTORS.mixed.unsigned);
    const built = builtTransactionOf(mixed, account);
    expect(serializePsbt(signPsbt(mixed, built, der(VECTORS.mixed), KEY, false))).toBe(VECTORS.mixed.partial);
    expect(extractTransaction(signPsbt(mixed, built, der(VECTORS.mixed), KEY))).toBeNull();
    // Once the other party has signed too, it is the transaction scure extracts.
    expect(extractTransaction(parsePsbt(VECTORS.mixed.final))).toEqual({ raw: VECTORS.mixed.raw, txid: VECTORS.mixed.txid });
    expect(() => signPsbt(mixed, built, der(VECTORS.own).slice(0, 1), KEY)).toThrow(/one signature per input/);
    expect(() => signPsbt(own, built, der(VECTORS.mixed), KEY)).toThrow();
  });

  it("is rebuilt from what the vault keeps, and merged with what the other party holds", () => {
    // The vault keeps the transaction, not the PSBT: rebuilt, it is the same transaction, with the
    // account's coins and nothing of the other party's input.
    const original = parsePsbt(VECTORS.mixed.unsigned);
    const built = builtTransactionOf(original, account);
    const rebuilt = psbtOfBuilt(built);
    expect(builtTransactionOf(rebuilt, account)).toEqual(built);
    expect(rebuilt.inputMaps[1]).toEqual([]);
    expect(hex(rebuilt.global[0]!.value)).toBe(hex(original.global[0]!.value));
    // Signed by the account from the rebuilt one, then combined with the original (which knows the
    // other input's coin): what scure holds after the account signed.
    const der = VECTORS.mixed.sigs.map((sig) => unhex(sig.signature));
    const signed = signPsbt(rebuilt, built, der, KEY, false);
    expect(serializePsbt(combinePsbts(original, signed))).toBe(VECTORS.mixed.partial);
    // Combined with the other party's finished PSBT, the account's final inputs complete it.
    const mine = signPsbt(rebuilt, built, der, KEY);
    const complete = combinePsbts(mine, parsePsbt(VECTORS.mixed.final));
    expect(extractTransaction(complete)).toEqual({ raw: VECTORS.mixed.raw, txid: VECTORS.mixed.txid });
    expect(() => combinePsbts(original, parsePsbt(VECTORS.own.unsigned))).toThrow(/different transactions/);
  });

  it("refuses what the vault does not sign", () => {
    expect(() => parsePsbt("AAAAAAAAAAAA")).toThrow(/not a PSBT/);
    expect(() => parsePsbt("not base64 !")).toThrow();
    // None of the account's coins.
    expect(() => builtTransactionOf(parsePsbt(VECTORS.mixed.unsigned), { chainId: 84532, address: TAPROOT })).toThrow(/native SegWit/);
    expect(() => builtTransactionOf(parsePsbt(VECTORS.mixed.unsigned), { chainId: 84532, address: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx" })).toThrow(/none of the account's coins/);
    // A signature hash type other than ALL on one of the account's inputs (0x83: SINGLE | ANYONECANPAY).
    const psbt = parsePsbt(VECTORS.own.unsigned);
    psbt.inputMaps[0]!.push({ key: Uint8Array.of(0x03), value: Uint8Array.of(0x83, 0, 0, 0) });
    expect(() => builtTransactionOf(psbt, account)).toThrow(/SIGHASH_ALL/);
    // Version 2 (BIP-370).
    const v2 = parsePsbt(VECTORS.own.unsigned);
    v2.global.push({ key: Uint8Array.of(0xfb), value: Uint8Array.of(2, 0, 0, 0) });
    expect(() => parsePsbt(serializePsbt(v2))).toThrow(/version 2/);
  });
});
