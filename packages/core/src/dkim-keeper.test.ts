import { hashTypedData } from "viem";
import { describe, expect, it } from "vitest";

import { dkimKeeperTypedData, guardianSalt, readRecoverySubject, vaultRecoverySubject } from "./email-proof.js";

describe("DKIM keepers", () => {
  it("builds the typed data whose digest the contract computes (contracts/email-recovery keepers::tests::eip712_vector)", () => {
    const typed = dkimKeeperTypedData({ contract: "recovery.testnet", action: "Remove the DKIM key 00 of gmail.com", nonce: "1", expires_at: "2", challenge: "07".repeat(32), digest: "" });
    const { EIP712Domain: _, ...types } = typed.types;
    expect(hashTypedData({ ...typed, types, message: { ...typed.message, nonce: 1n, expiresAt: 2n, challenge: typed.message.challenge as `0x${string}` } }))
      .toBe("0x6c61654baf1f47225c01d83e2622298565f17fe69a35f7c3c73f6e3f87fa53d9");
  });
});

describe("mailbox guardians", () => {
  it("derives one salt per vault, below the field modulus", async () => {
    const a = await guardianSalt("a.euthyna-accounts.testnet");
    expect(a).toMatch(/^0x[0-9a-f]{62}$/);
    expect(a).toBe(await guardianSalt("a.euthyna-accounts.testnet"));
    expect(a).not.toBe(await guardianSalt("b.euthyna-accounts.testnet"));
  });
  it("reads what an email asks from its subject", () => {
    expect(readRecoverySubject(" Euthyna Guardian vault:Acme.euthyna-accounts.testnet ")).toEqual({ kind: "guardian", vault: "acme.euthyna-accounts.testnet" });
    expect(readRecoverySubject(vaultRecoverySubject("acme.testnet", "0123456789ABCDEF0011"))).toEqual({ kind: "recovery", vault: "acme.testnet", code: "0123456789abcdef" });
    expect(readRecoverySubject("Re: euthyna guardian vault:acme.testnet")).toBeNull();
    expect(readRecoverySubject("euthyna recovery vault:acme.testnet 0123")).toBeNull();
  });
});
