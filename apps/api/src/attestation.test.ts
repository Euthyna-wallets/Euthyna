import { createPublicKey, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import { attestationMessage, attesterOf, mpcAttests } from "./attestation.js";

describe("the attestation of a mined transaction", () => {
  it("is the message the vault rebuilds (vector of contracts/vault/src/foreign.rs)", () => {
    const message = attestationMessage("acme.euthyna-accounts.testnet", new Uint8Array(32).fill(7), 11155111, new Uint8Array(32).fill(9), true);
    expect(message.toString("hex")).toBe(
      "65757468796e612d736574746c652f310a1d00000061636d652e65757468796e612d6163636f756e74732e746573746e65740707070707070707070707070707070707070707070707070707070707070707a736aa0000000000090909090909090909090909090909090909090909090909090909090909090901",
    );
  });

  it("is signed by the key Nomos names", () => {
    const attester = attesterOf("07".repeat(32));
    // ed25519-dalek's key for the same seed (the vault's test).
    expect(attester.publicKey).toMatch(/^[0-9a-f]{64}$/);
    const signature = Buffer.from(attester.attest("v.testnet", new Uint8Array(32), 1, new Uint8Array(32), false), "base64");
    expect(signature).toHaveLength(64);
    const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(attester.publicKey, "hex")]), format: "der", type: "spki" });
    expect(verify(null, attestationMessage("v.testnet", new Uint8Array(32), 1, new Uint8Array(32), false), key, signature)).toBe(true);
    expect(verify(null, attestationMessage("v.testnet", new Uint8Array(32), 1, new Uint8Array(32), true), key, signature)).toBe(false);
    expect(() => attesterOf("zz")).toThrow(/32 bytes/);
  });

  it("is for the chains MPC does not attest", () => {
    expect([8453, 84532, 42161].every(mpcAttests)).toBe(true);
    expect([1, 11155111, 10].some(mpcAttests)).toBe(false);
  });
});
