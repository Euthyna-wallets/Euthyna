import { describe, expect, it } from "vitest";

import { knownTypedDataText } from "./owner-actions.js";
import { knownTypedData } from "./typed-data.js";

const ACCOUNT = `0x${"ab".repeat(20)}`;
const permit = {
  domain: { name: "USD Coin", version: "2", chainId: 84532, verifyingContract: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
  types: {
    EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }],
    Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
  },
  primaryType: "Permit",
  message: { owner: ACCOUNT, spender: `0x${"44".repeat(20)}`, value: "5000000", nonce: "0", deadline: "1800000000" },
};

describe("known EIP-712 messages (vault version 14)", () => {
  it("reads an EIP-2612 permit by the account and words it as the vault does", () => {
    const known = knownTypedData(permit, ACCOUNT);
    expect(known).toMatchObject({ Permit: { chain_id: 84532, name: "USD Coin", version: "2", value: "5000000" } });
    // The same line the vault writes (typed_roles.rs, an_eip2612_permit_hashes_as_viem_does_and_reads_in_words).
    expect(knownTypedDataText(known!)).toBe("Sign an EIP-2612 permit on chain 84532: 0x4444444444444444444444444444444444444444 may spend 5000000 of token 0x036cbd53842c5426634e7929541ec2318f3dcf7e (USD Coin version 2) until 1800000000; nonce 0");
  });

  it("leaves a permit for another owner, or with other types, to the hashes", () => {
    expect(knownTypedData({ ...permit, message: { ...permit.message, owner: `0x${"cd".repeat(20)}` } }, ACCOUNT)).toBeNull();
    expect(knownTypedData({ ...permit, types: { ...permit.types, Permit: [...permit.types.Permit, { name: "extra", type: "uint256" }] }, message: { ...permit.message, extra: "1" } }, ACCOUNT)).toBeNull();
  });
});
