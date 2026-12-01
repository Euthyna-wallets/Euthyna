import { describe, expect, it } from "vitest";

import { checkOwnerPayload, describeOwnerAction, ownerChallenge, type MultisigAction, type OwnerActionInClear } from "./owner-actions.js";

const vault = "acmemsmx3xnz4a.euthyna-accounts.testnet";
const b64 = (text: string) => Buffer.from(text).toString("base64");
const calls: MultisigAction = { Calls: { calls: [{ method: "queue_rule_change", args: b64('{"change":{"RemoveRole":{"role":"x"}}}'), gas_tgas: 20 }, { method: "request_wallet", args: b64('{"chain_id":84532}'), gas_tgas: 60 }] } };
const setOwners: MultisigAction = { SetOwners: { owners: { owners: ["ed25519:BKLYnvXBWDBGzN3mQu9c5sw8EnepES7hMPsehSTSKArR", "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp"], threshold: 2 } } };
const setDelay: MultisigAction = { SetOwnerDelay: { seconds: "86400" } };
const inClear = (action: MultisigAction): OwnerActionInClear => ({ vault, action_id: "ab".repeat(32), expires_at_ns: "1800000000000000000", action });
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("an owner's check before signing", () => {
  // Read from the vault on testnet (owner_challenge on the version FCcoVE2Y…) for these actions.
  it("computes the vault's own challenge for each kind of action", () => {
    expect(hex(ownerChallenge(inClear(calls)))).toBe("2ec73edc219ac79333d90e5dac0e5a55dee728ababac84482e538d9c414af86a");
    expect(hex(ownerChallenge(inClear(setOwners)))).toBe("0b2c70b8f8d520afb82aa46cd2968d2496a1de45c0fc7527a0a72b4b5bb7c372");
    expect(hex(ownerChallenge(inClear(setDelay)))).toBe("96d138affd5b6dfd1099bc78c47e616325dac89be61a5346e18b3e43f5604278");
  });

  it("refuses a payload whose nonce is another action's, or for another vault", () => {
    const nonce = Buffer.from(ownerChallenge(inClear(calls))).toString("base64");
    expect(() => checkOwnerPayload(inClear(calls), { message: "anything", recipient: vault, nonce })).not.toThrow();
    // Euthyna shows one action and asks to sign another: refused.
    expect(() => checkOwnerPayload(inClear(setOwners), { message: "Add a payee", recipient: vault, nonce })).toThrow(/do not sign/);
    expect(() => checkOwnerPayload(inClear(calls), { message: "anything", recipient: "other.testnet", nonce })).toThrow(/not the vault/);
  });

  it("describes the action from the action itself", () => {
    expect(describeOwnerAction(setOwners)).toEqual(["Owners become ed25519:BKLYnvXBWDBGzN3mQu9c5sw8EnepES7hMPsehSTSKArR, ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp; 2 of 2 decide"]);
    expect(describeOwnerAction(calls)[1]).toBe('request_wallet {"chain_id":84532}');
  });

  // Read from a sandbox vault (chkmx44i5kx.test.near) on the version with guardians.
  it("computes the vault's challenge for guardians and a cancelled recovery", () => {
    const at = (action: MultisigAction) => hex(ownerChallenge({ vault: "chkmx44i5kx.test.near", action_id: "ab".repeat(32), expires_at_ns: "1800000000000000000", action }));
    const guardians: MultisigAction = { SetRecovery: { recovery: { guardians: [{ Key: { public_key: "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp" } }, { Email: { contract: "euthyna-recovery-v7.testnet", identity: "11".repeat(32) } }], threshold: 2, delay_seconds: "259200" } } };
    expect(at(guardians)).toBe("ed81f713da45484bda9ac067e72f94df4d3f8eaf098d9174697a96dc424be78e");
    expect(at({ SetRecovery: { recovery: null } })).toBe("98a15290c44aeb58882ead734e354ae51f5ddea4a9f3b160aa395897d854db2d");
    expect(at("CancelRecovery")).toBe("454f60f7d2083376f2922ac2aeab4a23ea5535597646aba853b501a6b4b05dfe");
    expect(describeOwnerAction(guardians)[0]).toMatch(/2 of 2 may replace the owners after 259200 s/);
  });
});

