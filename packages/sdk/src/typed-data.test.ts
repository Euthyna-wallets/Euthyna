import { privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress } from "viem";
import { describe, expect, it } from "vitest";

import { COW_SETTLEMENT, PERMIT2, readTypedData, TypedDataRefused, typedDataSignatureHex, vaultTypedIntent } from "./typed-data.js";

const ACCOUNT = "0xC243D89B52699392629da5120eECef08a71780e1";
const NOW = new Date("2026-12-02T12:00:00Z");
const in_days = (days: number) => String(Math.floor(NOW.getTime() / 1000) + days * 86_400);

// EIP-712's own example.
const mail = {
  domain: { name: "Ether Mail", version: "1", chainId: 1, verifyingContract: "0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC" },
  types: {
    EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }],
    Person: [{ name: "name", type: "string" }, { name: "wallet", type: "address" }],
    Mail: [{ name: "from", type: "Person" }, { name: "to", type: "Person" }, { name: "contents", type: "string" }],
  },
  primaryType: "Mail",
  message: { from: { name: "Cow", wallet: "0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826" }, to: { name: "Bob", wallet: "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB" }, contents: "Hello, Bob!" },
};

const permit2 = (expiration: string, amount: string) => ({
  domain: { name: "Permit2", chainId: 8453, verifyingContract: PERMIT2 },
  types: {
    PermitDetails: [{ name: "token", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }],
    PermitSingle: [{ name: "details", type: "PermitDetails" }, { name: "spender", type: "address" }, { name: "sigDeadline", type: "uint256" }],
  },
  primaryType: "PermitSingle",
  message: { details: { token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount, expiration, nonce: "0" }, spender: "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD", sigDeadline: in_days(0) },
});

const cow = (receiver: string, validTo: number) => ({
  domain: { name: "Gnosis Protocol", version: "v2", chainId: 8453, verifyingContract: COW_SETTLEMENT },
  types: {
    Order: [
      { name: "sellToken", type: "address" }, { name: "buyToken", type: "address" }, { name: "receiver", type: "address" }, { name: "sellAmount", type: "uint256" },
      { name: "buyAmount", type: "uint256" }, { name: "validTo", type: "uint32" }, { name: "appData", type: "bytes32" }, { name: "feeAmount", type: "uint256" },
      { name: "kind", type: "string" }, { name: "partiallyFillable", type: "bool" }, { name: "sellTokenBalance", type: "string" }, { name: "buyTokenBalance", type: "string" },
    ],
  },
  primaryType: "Order",
  message: {
    sellToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", buyToken: "0x4200000000000000000000000000000000000006", receiver, sellAmount: "1000000", buyAmount: "300000000000000",
    validTo, appData: `0x${"00".repeat(32)}`, feeAmount: "0", kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20",
  },
});

describe("EIP-712 messages the account signs", () => {
  it("gives the specification's hashes for its own example, from JSON or an object", () => {
    const read = readTypedData(JSON.stringify(mail), ACCOUNT, NOW);
    expect(read.domainSeparator).toBe("0xf2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f");
    expect(read.structHash).toBe("0xc52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e");
    expect(read.digest).toBe("0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2");
    expect(read.chainId).toBe(1);
    expect(readTypedData(mail, ACCOUNT, NOW).digest).toBe(read.digest);
  });

  it("says what a Permit2 approval allows, and refuses one that runs too long", () => {
    const read = readTypedData(permit2(in_days(30), (2n ** 160n - 1n).toString()), ACCOUNT, NOW);
    expect(read.title).toContain("Permit2: allow 0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD");
    expect(read.details[0]).toContain("an unlimited amount");
    expect(() => readTypedData(permit2(in_days(40), "5"), ACCOUNT, NOW)).toThrow(TypedDataRefused);
  });

  it("refuses a CoW order paying another address, and one with no chain", () => {
    expect(readTypedData(cow("0x0000000000000000000000000000000000000000", Number(in_days(1))), ACCOUNT, NOW).title).toContain("CoW Swap: sell 1000000");
    expect(readTypedData(cow(ACCOUNT, Number(in_days(1))), ACCOUNT, NOW).chainId).toBe(8453);
    expect(() => readTypedData(cow("0x000000000000000000000000000000000000dEaD", Number(in_days(1))), ACCOUNT, NOW)).toThrow("another address");
    const { chainId: _chainId, ...domain } = mail.domain;
    expect(() => readTypedData({ ...mail, domain, types: { ...mail.types, EIP712Domain: mail.types.EIP712Domain.filter((field) => field.name !== "chainId") } }, ACCOUNT, NOW)).toThrow("names no chain");
    expect(() => readTypedData({ ...mail, primaryType: "EIP712Domain" }, ACCOUNT, NOW)).toThrow(TypedDataRefused);
    expect(() => readTypedData("{", ACCOUNT, NOW)).toThrow("not JSON");
  });

  it("a signature of the vault's digest is the one the dApp's signer recovers", async () => {
    const key = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
    const read = readTypedData(permit2(in_days(30), "5"), key.address, NOW);
    const signature = await key.sign({ hash: read.digest });
    const base64 = btoa(String.fromCharCode(...Buffer.from(signature.slice(2), "hex")));
    const hex = typedDataSignatureHex(base64);
    const input = permit2(in_days(30), "5");
    expect(await recoverTypedDataAddress({ ...input, signature: hex } as never)).toBe(key.address);
  });
});

describe("an agent's EIP-712 intent for the vault", () => {
  it("reads Permit2 and CoW messages into the vault's fields, refuses the rest", () => {
    const permit = vaultTypedIntent(permit2(in_days(1), "5"));
    expect(permit).toMatchObject({ Permit2Single: { chain_id: 8453, amount: "5", nonce: 0 } });
    expect((permit as { Permit2Single: { spender: number[] } }).Permit2Single.spender).toHaveLength(20);
    const order = vaultTypedIntent(cow("0x0000000000000000000000000000000000000000", Number(in_days(1))));
    expect(order).toMatchObject({ CowOrder: { chain_id: 8453, sell_amount: "1000000", kind: "Sell", partially_fillable: false } });
    expect(() => vaultTypedIntent(cow(ACCOUNT, Number(in_days(1))))).toThrow("receiver zero");
    expect(() => vaultTypedIntent(mail)).toThrow("Permit2 approvals");
  });
});
