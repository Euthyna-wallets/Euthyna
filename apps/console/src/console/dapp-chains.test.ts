import { KeyPair, transactions, utils } from "near-api-js";
import { hashMessage } from "viem";
import { describe, expect, it } from "vitest";

import {
  base58, bufferJson, bytesOf, describeNear, nearAppsWalletOf, nearRequestOf, nearTransactionOf, sameNearTransaction, sameSolanaMessage,
  solanaMessageOfWire, solanaRequestOf, solanaWalletOf, toBase64, withOtherSignatures,
} from "./dapp-chains.js";
import { immediateAnswer, nearAnswer, planOf, solanaAnswer, supportedNamespacesOf } from "./dapps.js";

const key = new Uint8Array(32).fill(6);
const implicit = Buffer.from(key).toString("hex");
const payer = new Uint8Array(32).fill(7);
const SOLANA = base58(payer);
const wallets = [
  { network: "near:testnet", chain_id: null, address: "acme.testnet", label: null, status: "active" },
  { network: "eip155:84532", chain_id: 84532, address: "0xC243D89B52699392629da5120eECef08a71780e1", label: null, status: "active" },
  { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", chain_id: null, address: SOLANA, label: null, status: "active" },
  { network: "near:testnet", chain_id: null, address: implicit, label: "apps", status: "active" },
] as never;

// A legacy message: the payer, a recipient, the System program; a transfer of 1000 lamports.
const message = (fee = payer, signers = 1) => Uint8Array.from([
  signers, 0, 1, 3, ...fee, ...new Uint8Array(32).fill(8), ...new Uint8Array(32), ...new Uint8Array(32).fill(9),
  1, 2, 2, 0, 1, 12, 2, 0, 0, 0, 0xe8, 0x03, 0, 0, 0, 0, 0, 0,
]);
const wire = (bytes: Uint8Array) => toBase64(Uint8Array.from([1, ...new Uint8Array(64), ...bytes]));

/** What a NEAR dApp sends: near-api-js's own encoding (Reown: `transactions.Transaction.encode()`). */
function nearTx(signer: string, actions: InstanceType<typeof transactions.Action>[]) {
  const publicKey = utils.PublicKey.fromString(`ed25519:${base58(key)}`);
  return transactions.createTransaction(signer, publicKey, "wrap.testnet", 77, actions, new Uint8Array(32).fill(3)).encode();
}

describe("Solana and NEAR dApps", () => {
  it("offers each namespace the dApp asks for, where the account has its address", () => {
    const asked = { requiredNamespaces: { solana: { chains: ["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"] } }, optionalNamespaces: { near: { chains: ["near:testnet"] } } };
    const namespaces = supportedNamespacesOf(wallets, asked);
    expect(Object.keys(namespaces).sort()).toEqual(["near", "solana"]);
    expect(namespaces.solana!.accounts).toEqual([`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:${SOLANA}`]);
    expect(namespaces.near!.accounts).toEqual([`near:testnet:${implicit}`]);
    expect(namespaces.near!.methods).toContain("near_signTransactions");
    // The vault is not the NEAR address offered: only the address for apps.
    expect(nearAppsWalletOf((wallets as Array<{ label: string | null }>).filter((wallet) => wallet.label !== "apps") as never)).toBeNull();
    expect(solanaWalletOf(wallets)?.address).toBe(SOLANA);
  });

  it("answers about the account at once, and refuses to add a key", () => {
    expect(immediateAnswer("solana_getAccounts", SOLANA)).toEqual({ result: [{ pubkey: SOLANA }] });
    expect(immediateAnswer("near_getAccounts", implicit)).toEqual({ result: [{ accountId: implicit, publicKey: `ed25519:${base58(key)}` }] });
    expect(immediateAnswer("near_signIn", implicit)).toMatchObject({ code: 4200 });
    expect(immediateAnswer("near_signOut", implicit)).toEqual({ result: null });
    expect(immediateAnswer("solana_signAndSendTransaction", SOLANA)).toBeNull();
  });

  it("reads a Solana request paid by the account alone", () => {
    expect(solanaRequestOf("solana_signAndSendTransaction", { transaction: wire(message()) }, SOLANA)).toEqual([wire(message())]);
    expect(solanaRequestOf("solana_signAllTransactions", { transactions: [wire(message()), wire(message())] }, SOLANA)).toHaveLength(2);
    expect(() => solanaRequestOf("solana_signTransaction", { transaction: wire(message(new Uint8Array(32).fill(5))) }, SOLANA)).toThrow("paid by another account");
    // One of several signers (vault version 15): signed as it is and returned, never sent from here.
    const co = Uint8Array.from([2, ...new Uint8Array(64).fill(3), ...new Uint8Array(64), ...message(new Uint8Array(32).fill(8), 2)]);
    co.set(payer, 1 + 128 + 4 + 32);
    expect(solanaRequestOf("solana_signTransaction", { transaction: toBase64(co) }, SOLANA)).toHaveLength(1);
    expect(() => solanaRequestOf("solana_signAndSendTransaction", { transaction: toBase64(co) }, SOLANA)).toThrow("other signers");
    expect(() => solanaRequestOf("solana_signTransaction", { transaction: wire(message(new Uint8Array(32).fill(5), 2)) }, SOLANA)).toThrow("not signed by this account");
    // The vault fills the account's slot; the co-signer's signature stays as the dApp sent it.
    const fromVault = Uint8Array.from([2, ...new Uint8Array(64), ...new Uint8Array(64).fill(9), ...co.subarray(129)]);
    const merged = withOtherSignatures(co, fromVault);
    expect(Array.from(merged.subarray(1, 65))).toEqual(Array(64).fill(3));
    expect(Array.from(merged.subarray(65, 129))).toEqual(Array(64).fill(9));
    // With several signers the blockhash is the dApp's: a message with another one is not the one asked.
    const other = Uint8Array.from(co.subarray(129));
    other.set(new Uint8Array(32).fill(4), 4 + 96);
    expect(sameSolanaMessage(co.subarray(129), other)).toBe(false);
    const signed = message();
    signed.set(new Uint8Array(32).fill(4), 100);
    expect(sameSolanaMessage(message(), signed)).toBe(true);
    signed[142] = 0; // the lamports, after the blockhash
    expect(sameSolanaMessage(message(), signed)).toBe(false);
    expect(solanaMessageOfWire(Uint8Array.from([1, ...new Uint8Array(64), 9]))).toEqual(Uint8Array.from([9]));
  });

  it("answers Solana as Reown's reference says", () => {
    const done = [{ signature: "Sig1", signed_transaction: "AQID" }];
    expect(solanaAnswer("solana_signAndSendTransaction", done)).toEqual({ signature: "Sig1" });
    expect(solanaAnswer("solana_signTransaction", done)).toEqual({ signature: "Sig1", transaction: "AQID" });
    expect(solanaAnswer("solana_signAllTransactions", done)).toEqual({ transactions: ["AQID"] });
  });

  it("reads near-api-js transactions from the account's NEAR address: calls and transfers only", () => {
    const encoded = nearTx(implicit, [
      transactions.functionCall("near_deposit", Buffer.from("{}"), 30_000_000_000_000n, 10n ** 24n),
      transactions.transfer(5n),
    ]);
    const read = nearTransactionOf(encoded, implicit);
    expect(read).toEqual({
      receiver_id: "wrap.testnet",
      actions: [
        { type: "FunctionCall", method_name: "near_deposit", args: toBase64(new TextEncoder().encode("{}")), gas: "30000000000000", deposit: "1000000000000000000000000" },
        { type: "Transfer", deposit: "5" },
      ],
    });
    // As WalletConnect carries it: a Buffer's JSON.
    const asJson = JSON.parse(JSON.stringify({ transactions: [Buffer.from(encoded)] })) as unknown;
    expect(nearRequestOf("near_signTransactions", asJson, implicit)).toEqual([read]);
    expect(nearRequestOf("near_signTransaction", { transaction: bufferJson(encoded) }, implicit)).toEqual([read]);
    expect(planOf({ method: "near_signTransaction", chainId: "near:testnet", params: { transaction: bufferJson(encoded) }, from: implicit })).toEqual({ chain: "near", transactions: [read] });
    expect(() => nearTransactionOf(nearTx("acme.testnet", [transactions.transfer(1n)]), implicit)).toThrow("not this account's NEAR address");
    const addKey = nearTx(implicit, [transactions.addKey(KeyPair.fromRandom("ed25519").getPublicKey(), transactions.fullAccessKey())]);
    expect(() => nearTransactionOf(addKey, implicit)).toThrow("AddKey");
    expect(sameNearTransaction(read, { receiver_id: "wrap.testnet", actions: JSON.parse(JSON.stringify(read.actions)) })).toBe(true);
    expect(describeNear([read])).toEqual([
      "To wrap.testnet",
      "  · calls near_deposit, attaching 1 NEAR",
      "  · sends 0.000000000000000000000005 NEAR",
      "The owners sign it, then it is signed from the account's NEAR address and sent.",
    ]);
  });

  it("gives NEAR dApps the signed transactions as Buffers", () => {
    expect(nearAnswer("near_signTransaction", ["AQID"])).toEqual({ type: "Buffer", data: [1, 2, 3] });
    expect(nearAnswer("near_signTransactions", ["AQID", "BA=="])).toEqual([{ type: "Buffer", data: [1, 2, 3] }, { type: "Buffer", data: [4] }]);
    expect(bytesOf({ 0: 1, 1: 2 })).toEqual(Uint8Array.from([1, 2]));
    expect(() => bytesOf({ data: [300] })).toThrow("cannot be read");
  });
});

describe("EIP-712 from an EVM dApp", () => {
  const address = "0xC243D89B52699392629da5120eECef08a71780e1";
  const order = (receiver: string) => JSON.stringify({
    domain: { name: "Gnosis Protocol", version: "v2", chainId: 8453, verifyingContract: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41" },
    types: { Order: [{ name: "sellToken", type: "address" }, { name: "buyToken", type: "address" }, { name: "receiver", type: "address" }, { name: "sellAmount", type: "uint256" }, { name: "buyAmount", type: "uint256" }, { name: "validTo", type: "uint32" }, { name: "appData", type: "bytes32" }, { name: "feeAmount", type: "uint256" }, { name: "kind", type: "string" }, { name: "partiallyFillable", type: "bool" }, { name: "sellTokenBalance", type: "string" }, { name: "buyTokenBalance", type: "string" }] },
    primaryType: "Order",
    message: { sellToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", buyToken: "0x4200000000000000000000000000000000000006", receiver, sellAmount: "1000000", buyAmount: "1", validTo: Math.floor(Date.now() / 1000) + 600, appData: `0x${"00".repeat(32)}`, feeAmount: "0", kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20" },
  });
  it("reads eth_signTypedData_v4 for this account, refuses another address or a bad order", () => {
    const plan = planOf({ method: "eth_signTypedData_v4", chainId: "eip155:8453", params: [address.toLowerCase(), order("0x0000000000000000000000000000000000000000")], from: address });
    expect(plan).toMatchObject({ chain: "typed" });
    expect((plan as { read: { title: string } }).read.title).toContain("CoW Swap: sell 1000000");
    expect(() => planOf({ method: "eth_signTypedData_v4", chainId: "eip155:8453", params: ["0x000000000000000000000000000000000000dEaD", order("0x0000000000000000000000000000000000000000")], from: address })).toThrow("another address");
    expect(() => planOf({ method: "eth_signTypedData_v4", chainId: "eip155:8453", params: [address, order("0x000000000000000000000000000000000000dEaD")], from: address })).toThrow("another address");
    expect(planOf({ method: "eth_sign", chainId: "eip155:8453", params: [address, `0x${"00".repeat(32)}`], from: address })).toBeNull();
  });
  it("reads personal_sign as the owners' wallets will show it, text or bytes", () => {
    const hex = `0x${Buffer.from("Sign in to example.com\nNonce: 1").toString("hex")}`;
    const plan = planOf({ method: "personal_sign", chainId: "eip155:8453", params: [hex, address.toLowerCase()], from: address });
    expect(plan).toMatchObject({
      chain: "personal",
      chainId: 8453,
      lines: ["Sign this message with the account's address (chain 8453):", "| Sign in to example.com", "| Nonce: 1"],
      // viem's hashMessage of the same text.
      digest: hashMessage("Sign in to example.com\nNonce: 1"),
    });
    expect(() => planOf({ method: "personal_sign", chainId: "eip155:8453", params: [hex, "0x000000000000000000000000000000000000dEaD"], from: address })).toThrow("another address");
  });
});
