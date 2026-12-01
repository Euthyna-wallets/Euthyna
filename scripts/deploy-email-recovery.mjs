#!/usr/bin/env node
/**
 * Deploys the email-recovery contract with no access key: a sub-account of the signer is made,
 * funded, deployed and initialised, and its only key deleted, in one transaction. Nobody can
 * change its code afterwards; its keepers change its DKIM keys by signing (EIP-712), and an added
 * key waits its delay.
 *
 *   node scripts/deploy-email-recovery.mjs <account> <wasm> <keepers,...> <threshold> <delay seconds> <keys.json>
 *
 * keys.json: [{ "domain": "gmail.com", "modulus_hex": "…" }], the providers' keys as DNS serves
 * them (usable at once: they are the starting set). SIGNER and SIGNER_KEY (ed25519:…) from the
 * environment, never the command line; NETWORK (testnet | mainnet) and NEAR_RPC_URL.
 */
import { readFileSync } from "node:fs";
import { KeyPair, connect, keyStores, transactions, utils } from "near-api-js";

const network = process.env.NETWORK ?? "testnet";
const signer = process.env.SIGNER;
const signerKey = process.env.SIGNER_KEY;
if (!signer || !signerKey) throw new Error("SIGNER and SIGNER_KEY: the account that pays, and its key");
const rpc = process.env.NEAR_RPC_URL ?? (network === "mainnet" ? undefined : "https://rpc.testnet.fastnear.com");
if (!rpc) throw new Error("NEAR_RPC_URL: a mainnet endpoint (docs/rpc.md)");

const [target, wasm, keeperList, threshold, delay, keysFile] = process.argv.slice(2);
if (!keysFile) throw new Error("<account> <wasm> <keepers,...> <threshold> <delay seconds> <keys.json>");
if (!target.endsWith(`.${signer}`)) throw new Error(`${target} must be a sub-account of ${signer}`);
const keepers = keeperList.split(",").map((keeper) => keeper.trim().toLowerCase());
if (!keepers.every((keeper) => /^evm:0x[0-9a-f]{40}$/.test(keeper))) throw new Error("keepers: evm:0x… addresses");
const keys = JSON.parse(readFileSync(keysFile, "utf8"));

const keyStore = new keyStores.InMemoryKeyStore();
await keyStore.setKey(network, signer, KeyPair.fromString(signerKey));
const near = await connect({ networkId: network, nodeUrl: rpc, keyStore });
const account = await near.account(signer);

const code = readFileSync(wasm);
const key = KeyPair.fromRandom("ed25519");
const TGAS = 10n ** 12n;
// Storage: the code, and the keys' state (about 300 bytes each), at 1 NEAR per 100 kB, with room.
const deposit = BigInt(utils.format.parseNearAmount(String(Math.ceil((code.length + keys.length * 400) / 100_000) + 1)));
const args = { keepers, threshold: Number(threshold), delay_seconds: String(delay), keys };
const outcome = await account.signAndSendTransaction({
  receiverId: target,
  actions: [
    transactions.createAccount(),
    transactions.transfer(deposit),
    transactions.addKey(key.getPublicKey(), transactions.fullAccessKey()),
    transactions.deployContract(code),
    transactions.functionCall("new", Buffer.from(JSON.stringify(args)), 200n * TGAS, 0n),
    transactions.deleteKey(key.getPublicKey()),
  ],
});
const failure = outcome.status?.Failure ?? outcome.receipts_outcome.find((receipt) => receipt.outcome.status.Failure)?.outcome.status.Failure;
if (failure) throw new Error(`${target}: ${JSON.stringify(failure)}`);
// The account is final a block or two after the transaction: wait for it before reading its keys.
let access = null;
for (let attempt = 0; attempt < 10 && !access; attempt += 1) {
  access = await near.connection.provider.query({ request_type: "view_access_key_list", finality: "final", account_id: target }).catch(() => null);
  if (!access) await new Promise((resolve) => setTimeout(resolve, 2_000));
}
if (!access) throw new Error(`${target}: deployed (${outcome.transaction.hash}) but its keys could not be read`);
console.log(JSON.stringify({ account: target, keepers, threshold: Number(threshold), delay_seconds: Number(delay), keys: keys.length, access_keys: access.keys.length, transaction: outcome.transaction.hash }));
