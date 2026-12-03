import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { hashTypedData, sha256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { bitcoinTransactionText, checkSignRequest, describeOwnerAction, ownerActionText, ownerChallenge, personalMessage, personalMessageText, ownerVetoChallenge, recoveryChallenge, type MultisigAction } from "./owner-actions.js";
import {
  androidPasskeySigner,
  canonicalSigner,
  eip712Approval,
  eip712Digest,
  evmSignature,
  evmSigner,
  fromHex,
  passkeyApproval,
  passkeySigner,
  signRequest,
  signerBorsh,
  solanaApprovalMessage,
  solanaSigner,
  toBase58,
  toBase64,
  toBase64Url,
  verifyApproval,
  type Approval,
} from "./signers.js";

const vault = "acme.euthyna-accounts.testnet";
const seed = (byte: number) => new Uint8Array(32).fill(byte);
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
// The keys of contracts/vault/src/signer_tests.rs: NEAR 1, Phantom 2, MetaMask 3, passkey 4.
const near = `ed25519:${toBase58(ed25519.getPublicKey(seed(1)))}`;
const phantom = solanaSigner(toBase58(ed25519.getPublicKey(seed(2))));
const metamask = privateKeyToAccount(`0x${"03".repeat(32)}`);
const passkey = passkeySigner("euthyna.xyz", p256.getPublicKey(seed(4), false));
const owners: MultisigAction = { SetOwners: { owners: { owners: [near, evmSigner(metamask.address), phantom, passkey], threshold: 2 } } };

describe("signers, as the vault reads them", () => {
  it("names each kind of key as the vault does", () => {
    expect(near).toBe("ed25519:AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9");
    expect(evmSigner(metamask.address)).toBe("evm:0x3325a78425f17a7e487eb5666b2bfd93abb06c70");
    expect(phantom).toBe("solana:9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu");
    expect(passkey).toBe("passkey:euthyna.xyz:AnMQPsMLPM9X2q4I6TU0rvFEo1lAz2u7oSoM98vV1lpk");
    // A NEAR key is stored as near-sdk's PublicKey: 33 bytes, curve 0.
    expect(hex(signerBorsh(near).slice(0, 5))).toBe("2100000000");
    expect(() => signerBorsh("evm:0x12")).toThrow(/not a signer/);
    expect(() => signerBorsh("passkey:Euthyna.xyz:AnMQPsMLPM9X2q4I6TU0rvFEo1lAz2u7oSoM98vV1lpk")).toThrow(/not a signer/);
  });

  // Vectors from contracts/vault/src/signer_tests.rs (vectors_for_the_sdk).
  it("computes the vault's challenges and EIP-712 digest", () => {
    expect(hex(ownerChallenge({ vault, action_id: "ab".repeat(32), expires_at_ns: "1800000000000000000", action: owners }))).toBe("b0f882d331c909391864974365f05a3d200e34e76dcd915fd83a06b2fce0d019");
    expect(hex(recoveryChallenge(vault, 0, { owners: [evmSigner(metamask.address), passkey], threshold: 1 }))).toBe("cd244c0361e66029bb26c74f003893b344657520a49947a0a776285e6b2c882d");
    const agents: MultisigAction = { SetOwnersWithAgents: { owners: { owners: [near, evmSigner(metamask.address)], threshold: 1 }, agents: { agents: [evmSigner(metamask.address)], agents_alone: true } } };
    expect(hex(ownerChallenge({ vault, action_id: "ab".repeat(32), expires_at_ns: "1800000000000000000", action: agents }))).toBe("13931f0bd07ef18c091cf1e79acd7748b5450eec54da27e36ccd868ec5ef07c0");
    expect(describeOwnerAction(agents)[0]).toMatch(/0x3325.* \(agent\); 1 of 2 decide; the agents may decide alone/);
    expect(hex(ownerVetoChallenge(vault, new Array(32).fill(5), "1800000000000000000"))).toBe("66d2445d81a485d1e0b9989806a010446f84949c64865dc598b674002a8b9611");
    const challenge = "07".repeat(32);
    expect(hex(eip712Digest(vault, "Approve", challenge))).toBe("86cb95543e65eb834caae5229147cfb140e28134f4debf81228ae17df28fbde5");
    // What MetaMask hashes (eth_signTypedData_v4) is the same digest.
    expect(hashTypedData(eip712Approval(vault, "Approve", challenge))).toBe(`0x86cb95543e65eb834caae5229147cfb140e28134f4debf81228ae17df28fbde5`);
  });
});

describe("approvals, checked as the vault checks them", () => {
  const challenge = "5a".repeat(32);
  const message = "Euthyna: approve \"Add a payee\"";

  it("an EVM wallet's typed-data signature, v 27/28 and low s only", async () => {
    const signature = await metamask.signTypedData(eip712Approval(vault, message, challenge));
    const approval: Approval = { public_key: evmSigner(metamask.address), message, signature: evmSignature(signature) };
    expect(verifyApproval(approval, challenge, vault)).toBe(true);
    expect(verifyApproval(approval, challenge, "other.testnet")).toBe(false);
    expect(verifyApproval({ ...approval, message: "Something else" }, challenge, vault)).toBe(false);
    expect(verifyApproval(approval, "5b".repeat(32), vault)).toBe(false);
    // v as 0/1 (some hardware wallets) becomes 27/28.
    const bytes = fromHex(signature);
    bytes[64] = bytes[64]! - 27;
    expect(evmSignature(`0x${hex(bytes)}`)).toBe(approval.signature);
    // The same signature with the high s: refused.
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const high = fromHex(signature);
    const s = BigInt(`0x${hex(high.slice(32, 64))}`);
    high.set(fromHex((n - s).toString(16).padStart(64, "0")), 32);
    high[64] = high[64] === 27 ? 28 : 27;
    expect(verifyApproval({ ...approval, signature: toBase64(high) }, challenge, vault)).toBe(false);
    expect(signRequest(approval.public_key, vault, challenge, message)).toEqual({ kind: "typed_data", typed_data: eip712Approval(vault, message, challenge) });
  });

  it("a Solana wallet's signed text", () => {
    const text = solanaApprovalMessage(vault, challenge, message);
    expect(text.split("\n").slice(0, 3)).toEqual(["euthyna:vault-approval:v1", `vault: ${vault}`, `challenge: ${challenge}`]);
    const approval: Approval = { public_key: phantom, message, signature: toBase64(ed25519.sign(new TextEncoder().encode(text), seed(2))) };
    expect(verifyApproval(approval, challenge, vault)).toBe(true);
    expect(verifyApproval(approval, challenge, "other.testnet")).toBe(false);
    // Phantom's key named as a NEAR key: another form, refused.
    expect(verifyApproval({ ...approval, public_key: `ed25519:${phantom.slice("solana:".length)}` }, challenge, vault)).toBe(false);
  });

  it("a passkey's assertion, from its relying party with a verified user", () => {
    const assertion = (origin: string, flags: number, forChallenge = challenge) => {
      const authenticatorData = new Uint8Array([...fromHex(sha256(new TextEncoder().encode("euthyna.xyz"))), flags, 0, 0, 0, 9]);
      const clientDataJSON = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge: toBase64Url(fromHex(forChallenge)), origin, crossOrigin: false }));
      const signed = new Uint8Array([...authenticatorData, ...fromHex(sha256(clientDataJSON))]);
      // What a browser returns: DER, and not necessarily low-S.
      const signature = p256.sign(signed, seed(4), { format: "der", lowS: false });
      return passkeyApproval(passkey, { authenticatorData, clientDataJSON, signature });
    };
    expect(verifyApproval(assertion("https://console.euthyna.xyz", 0x05), challenge, vault)).toBe(true);
    expect(verifyApproval(assertion("https://euthyna.xyz", 0x05), challenge, vault)).toBe(true);
    expect(verifyApproval(assertion("https://evil.example", 0x05), challenge, vault)).toBe(false);
    expect(verifyApproval(assertion("https://euthyna.xyz.evil.example", 0x05), challenge, vault)).toBe(false);
    expect(verifyApproval(assertion("https://euthyna.xyz", 0x01), challenge, vault)).toBe(false);
    expect(verifyApproval(assertion("https://euthyna.xyz", 0x05, "5b".repeat(32)), challenge, vault)).toBe(false);
    const request = signRequest(passkey, vault, challenge, message);
    expect(request).toMatchObject({ kind: "webauthn", rp_id: "euthyna.xyz", challenge: toBase64Url(fromHex(challenge)) });
    expect(() => checkSignRequest(passkey, vault, fromHex(challenge), request)).not.toThrow();
    expect(() => checkSignRequest(passkey, vault, fromHex("5b".repeat(32)), request)).toThrow(/do not sign/);
  });

  it("a passkey a native Android app uses signs under the app's certificate, and on the web", () => {
    const certificate = "AB:".repeat(31) + "AB";
    const signer = androidPasskeySigner("euthyna.xyz", p256.getPublicKey(seed(4), false), certificate);
    const hash = toBase64Url(new Uint8Array(32).fill(0xab));
    expect(signer).toBe(`passkey-android:euthyna.xyz:AnMQPsMLPM9X2q4I6TU0rvFEo1lAz2u7oSoM98vV1lpk:${hash}`);
    expect(canonicalSigner(signer)).toBe(signer);
    // Tag 0x13, the key, the certificate's hash, the relying party.
    const borsh = signerBorsh(signer);
    expect(borsh[4]).toBe(0x13);
    expect(borsh.length).toBe(4 + 1 + 33 + 32 + "euthyna.xyz".length);
    expect(() => canonicalSigner(`${signer.slice(0, -2)}`)).toThrow(/not a signer/);
    const assertion = (origin: string) => {
      const authenticatorData = new Uint8Array([...fromHex(sha256(new TextEncoder().encode("euthyna.xyz"))), 0x05, 0, 0, 0, 9]);
      const clientDataJSON = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge: toBase64Url(fromHex(challenge)), origin, androidPackageName: "io.euthyna.app" }));
      const signed = new Uint8Array([...authenticatorData, ...fromHex(sha256(clientDataJSON))]);
      return passkeyApproval(signer, { authenticatorData, clientDataJSON, signature: p256.sign(signed, seed(4), { format: "der", lowS: false }) });
    };
    expect(verifyApproval(assertion(`android:apk-key-hash:${hash}`), challenge, vault)).toBe(true);
    expect(verifyApproval(assertion("https://euthyna.xyz"), challenge, vault)).toBe(true);
    expect(verifyApproval(assertion(`android:apk-key-hash:${toBase64Url(new Uint8Array(32).fill(0xac))}`), challenge, vault)).toBe(false);
    // The web-only signer of the same key refuses the app's origin.
    expect(verifyApproval({ ...assertion(`android:apk-key-hash:${hash}`), public_key: passkey }, challenge, vault)).toBe(false);
  });

  it("a Bitcoin transaction reads as the vault writes it", () => {
    // The vector of contracts/vault/src/bitcoin.rs.
    const request = {
      chain_id: 84532,
      inputs: [{ txid: `${"aa".repeat(31)}01`, vout: 0, value: "150000" }, { txid: `${"bb".repeat(31)}02`, vout: 3, value: "50000" }],
      outputs: [
        { address: "tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh", value: "100000" },
        { address: "tb1pngylwuvf9ud79em6cvp0lzx48t7ujn36670kdfsxt08ngvmc59xsuh0yev", value: "30000" },
        { address: "mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd", value: "20000" },
        { address: "2Mz13zXi614NdVTDQctKzDi2Bezm6ip3x74", value: "10000" },
        { address: "tb1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j20l03x8", value: "38000" },
      ],
    };
    const text = [
      "Send bitcoin from the account:",
      "- 0.00100000 BTC to tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh",
      "- 0.00030000 BTC to tb1pngylwuvf9ud79em6cvp0lzx48t7ujn36670kdfsxt08ngvmc59xsuh0yev",
      "- 0.00020000 BTC to mmVEKH61BZbLbnVEmk9VmojreB4G4PmBPd",
      "- 0.00010000 BTC to 2Mz13zXi614NdVTDQctKzDi2Bezm6ip3x74",
      "- 0.00038000 BTC to tb1q50rtrmj2f8vl9tem8qpfw36ylw5jg9j20l03x8",
      "Network fee 0.00002000 BTC, from 2 coins worth 0.00200000 BTC",
    ].join("\n");
    expect(bitcoinTransactionText(request)).toBe(text);
    const args = Buffer.from(JSON.stringify({ transactions: [request] })).toString("base64");
    const action = ownerActionText({ vault, action_id: "00".repeat(32), expires_at_ns: "1", action: { Calls: { calls: [{ method: "submit_bitcoin_transactions", args, gas_tgas: 100 }] } } });
    expect(action.split("\n").slice(1, 8).join("\n")).toBe(text);
  });

  it("a personal message reads as the vault writes it, each line quoted", () => {
    // The vectors of contracts/vault/src/owner_txs.rs.
    expect(personalMessageText(personalMessage(8453, "hello\nAction 00, valid until 1 ns"))).toBe("Sign this message with the account's address (chain 8453):\n| hello\n| Action 00, valid until 1 ns");
    expect(personalMessageText(personalMessage(1, Uint8Array.of(0xff, 0x00)))).toBe("Sign these bytes with the account's address (chain 1): 0xff00");
    // A control character or a byte order mark is shown as bytes, as Rust's `is_control` decides.
    expect(personalMessageText(personalMessage(1, "a\rb"))).toBe("Sign these bytes with the account's address (chain 1): 0x610d62");
    expect(personalMessageText(personalMessage(1, "\ufeffa"))).toBe("Sign these bytes with the account's address (chain 1): 0xefbbbf61");
    const args = Buffer.from(JSON.stringify({ messages: [personalMessage(8453, "hello")] })).toString("base64");
    const text = ownerActionText({ vault, action_id: "00".repeat(32), expires_at_ns: "1", action: { Calls: { calls: [{ method: "submit_personal_messages", args, gas_tgas: 100 }] } } });
    expect(text.split("\n").slice(1, 3)).toEqual(["Sign this message with the account's address (chain 8453):", "| hello"]);
  });

  it("refuses a request for another vault or challenge, for every kind", () => {
    for (const signer of [near, evmSigner(metamask.address), phantom]) {
      const request = signRequest(signer, vault, challenge, message);
      expect(() => checkSignRequest(signer, vault, fromHex(challenge), request)).not.toThrow();
      expect(() => checkSignRequest(signer, vault, fromHex("5b".repeat(32)), request)).toThrow(/do not sign/);
      expect(() => checkSignRequest(signer, "other.testnet", fromHex(challenge), request)).toThrow(/do not sign|not the vault/);
    }
  });
});
