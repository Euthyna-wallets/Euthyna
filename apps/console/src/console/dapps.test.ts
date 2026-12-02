import { describe, expect, it } from "vitest";

import { askedEvmChains, chainsOf, hostOf, describeRequest, evmAccountsOf, isPairingUri, sentTransaction, sessionAccounts, transactionOf } from "./dapps.js";

const from = "0xC243D89B52699392629da5120eECef08a71780e1";

describe("WalletConnect for the account's wallets", () => {
  it("offers the account's EVM wallets only, as CAIP-10", () => {
    expect(evmAccountsOf([
      { network: "near:testnet", chain_id: null, address: "acme.testnet", label: null, status: "active" },
      { network: "eip155:84532", chain_id: 84532, address: from, label: null, status: "active" },
      { network: "eip155:11155111", chain_id: 11155111, address: null, label: null, status: "requested" },
      { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", chain_id: null, address: "7xKp", label: null, status: "active" },
    ] as never)).toEqual([`eip155:84532:${from.toLowerCase()}`]);
  });

  it("knows a pairing link", () => {
    expect(isPairingUri(`wc:${"a".repeat(64)}@2?relay-protocol=irn&symKey=${"b".repeat(64)}`)).toBe(true);
    expect(isPairingUri("https://example.com")).toBe(false);
    expect(isPairingUri(`wc:${"a".repeat(64)}@1?bridge=x`)).toBe(false);
  });

  it("reads the dApp's transaction as the API takes it, and refuses what it cannot send", () => {
    expect(transactionOf("eip155:84532", [{ from, to: "0x1111111111111111111111111111111111111111", value: "0x0", data: "0xa9059cbb00" }], from)).toEqual({ network: "eip155:84532", to: "0x1111111111111111111111111111111111111111", data: "0xa9059cbb00" });
    expect(transactionOf("eip155:84532", [{ to: "0x1111111111111111111111111111111111111111", value: "0x10", input: "0x", gas: "0x5208" }], from)).toEqual({ network: "eip155:84532", to: "0x1111111111111111111111111111111111111111", value: "0x10", gas: "0x5208" });
    expect(() => transactionOf("eip155:84532", [{ from: "0x2222222222222222222222222222222222222222", to: "0x1111111111111111111111111111111111111111" }], from)).toThrow("another account");
    expect(() => transactionOf("eip155:84532", [{ data: "0x60806040" }], from)).toThrow("creates a contract");
    expect(() => transactionOf("eip155:84532", [{ to: "0x1111111111111111111111111111111111111111", data: "0xabc" }], from)).toThrow("not hex");
    expect(() => transactionOf("eip155:84532", [{ to: "0x1111111111111111111111111111111111111111", value: "1e18" }], from)).toThrow("value");
    expect(() => transactionOf("eip155:84532", [], from)).toThrow("no transaction");
  });

  it("says a signature will be refused, and what a transaction does", () => {
    expect(describeRequest("personal_sign", null)[0]).toContain("will be refused");
    expect(describeRequest("eth_sendTransaction", { network: "eip155:84532", to: "0x1111111111111111111111111111111111111111", data: "0xa9059cbb0000" })).toContain("Calls 0xa9059cbb (6 bytes of data)");
  });

  it("finds the transaction the owners' action sent: an owner one, on that network, made after it", () => {
    const op = (reference: string, network: string, created_at: string, transaction: string | null = "0xhash") => ({ reference, network, created_at, transaction, status: "sent" });
    const operations = [op("dao:3", "eip155:84532", "2026-12-02T10:05:00Z", "0xlater"), op("dao:2", "eip155:84532", "2026-12-02T10:01:00Z"), op("agent-1", "eip155:84532", "2026-12-02T10:02:00Z"), op("dao:1", "eip155:84532", "2026-12-02T09:00:00Z"), op("dao:4", "eip155:1", "2026-12-02T10:03:00Z")];
    expect(sentTransaction(operations, "eip155:84532", "2026-12-02T10:00:00Z", new Set())?.reference).toBe("dao:2");
    expect(sentTransaction(operations, "eip155:84532", "2026-12-02T10:00:00Z", new Set(["dao:2"]))?.reference).toBe("dao:3");
    expect(sentTransaction(operations, "eip155:8453", "2026-12-02T10:00:00Z", new Set())).toBeNull();
  });
});

describe("a dApp asking for other chains than the account's", () => {
  const wallets = [
    { network: "near:testnet", chain_id: null, address: "acme.testnet", label: null, status: "active" },
    { network: "eip155:84532", chain_id: 84532, address: from, label: null, status: "active" },
  ] as never;
  it("reads the EVM chains a dApp asks for, required or optional, in either form", () => {
    expect(askedEvmChains({ optionalNamespaces: { eip155: { chains: ["eip155:1", "eip155:8453"] }, solana: { chains: ["solana:x"] } }, requiredNamespaces: { "eip155:42161": {} } })).toEqual(["eip155:42161", "eip155:1", "eip155:8453"]);
    expect(askedEvmChains({})).toEqual([]);
  });
  it("offers the account's one EVM address on every chain asked, and on its own", () => {
    // Aave asks for mainnets only; the account's wallet is on Base Sepolia.
    expect(sessionAccounts(wallets, ["eip155:1", "eip155:8453"])).toEqual([`eip155:1:${from.toLowerCase()}`, `eip155:8453:${from.toLowerCase()}`, `eip155:84532:${from.toLowerCase()}`]);
    expect(sessionAccounts([] as never, ["eip155:1"])).toEqual([]);
  });
});

describe("how a connected dApp is shown", () => {
  it("names its host and the chains it was given", () => {
    expect(hostOf("https://app.aave.com/markets")).toBe("app.aave.com");
    expect(hostOf("not a url")).toBe("not a url");
    expect(chainsOf(["eip155:1:0xa", "eip155:8453:0xa", "eip155:84532:0xa", "eip155:999999:0xa"])).toEqual(["Ethereum", "Base", "Base Sepolia", "Chain 999999"]);
  });
});
