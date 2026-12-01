#!/usr/bin/env node
/**
 * The keeper of the email-recovery contract's DKIM keys, as a Sputnik DAO.
 *
 * The keeper is the only account that adds or removes a DKIM key (`add_dkim_key`,
 * `remove_dkim_key`); it cannot touch enrollments, recoveries or vaults. On mainnet it is a DAO
 * whose council votes each key, never one person's account.
 *
 *   node scripts/dkim-keeper-dao.mjs create-dao   <dao name> <member,member,...> <threshold>
 *   node scripts/dkim-keeper-dao.mjs deploy       <recovery account> <dao account> <delay seconds> <wasm>
 *   node scripts/dkim-keeper-dao.mjs propose-key  <dao account> <recovery account> <domain> <modulus hex>
 *   node scripts/dkim-keeper-dao.mjs vote         <dao account> <proposal id>
 *
 * NETWORK (testnet | mainnet), SIGNER (the account that signs), and its key in
 * ~/.near-credentials/<network>/<signer>.json (near-cli's legacy keychain). Mainnet:
 * the factory is sputnik-dao.near; the recovery account is made by a funded account that then
 * holds no key on it (deploy + new + delete key in one transaction).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { KeyPair, connect, keyStores, transactions, utils } from "near-api-js";

const network = process.env.NETWORK ?? "testnet";
const signer = process.env.SIGNER;
if (!signer) throw new Error("SIGNER: the account that signs");
const FACTORY = network === "mainnet" ? "sputnik-dao.near" : "sputnikv2.testnet";
const RPC = process.env.NEAR_RPC_URL ?? (network === "mainnet" ? undefined : "https://rpc.testnet.fastnear.com");
if (!RPC) throw new Error("NEAR_RPC_URL: a mainnet endpoint (docs/rpc.md)");
const TGAS = 10n ** 12n;

const keyFile = join(process.env.NEAR_CREDENTIALS ?? join(homedir(), ".near-credentials"), network, `${signer}.json`);
const keyStore = new keyStores.InMemoryKeyStore();
await keyStore.setKey(network, signer, KeyPair.fromString(JSON.parse(readFileSync(keyFile, "utf8")).private_key));
const near = await connect({ networkId: network, nodeUrl: RPC, keyStore });
const account = await near.account(signer);

const [command, ...args] = process.argv.slice(2);
const json = (value) => Buffer.from(JSON.stringify(value));

async function call(receiverId, actions) {
  const outcome = await account.signAndSendTransaction({ receiverId, actions });
  const failure = outcome.status?.Failure ?? outcome.receipts_outcome.find((r) => r.outcome.status.Failure)?.outcome.status.Failure;
  if (failure) throw new Error(`${receiverId}: ${JSON.stringify(failure)}`);
  return outcome;
}

if (command === "create-dao") {
  const [name, members, threshold] = args;
  const council = members.split(",");
  const policy = {
    roles: [{ name: "council", kind: { Group: council }, permissions: ["*:AddProposal", "*:VoteApprove", "*:VoteReject", "*:VoteRemove", "*:Finalize"], vote_policy: {} }],
    default_vote_policy: { weight_kind: "RoleWeight", quorum: "0", threshold: [Number(threshold), council.length] },
    proposal_bond: utils.format.parseNearAmount("0.1"),
    proposal_period: String(7n * 86_400n * 10n ** 9n),
    bounty_bond: utils.format.parseNearAmount("0.1"),
    bounty_forgiveness_period: String(86_400n * 10n ** 9n),
  };
  const daoArgs = { config: { name, purpose: "Keeps the DKIM keys of Euthyna's email recovery", metadata: "" }, policy };
  const outcome = await call(FACTORY, [
    transactions.functionCall("create", json({ name, args: Buffer.from(JSON.stringify(daoArgs)).toString("base64") }), 150n * TGAS, BigInt(utils.format.parseNearAmount("6"))),
  ]);
  console.log(JSON.stringify({ dao: `${name}.${FACTORY}`, transaction: outcome.transaction.hash }));
} else if (command === "deploy") {
  const [recovery, dao, delay, wasm] = args;
  const code = readFileSync(wasm);
  const key = KeyPair.fromRandom("ed25519");
  // A sub-account of the signer: made, funded, deployed and initialised, then its key deleted, at once.
  if (!recovery.endsWith(`.${signer}`)) throw new Error(`${recovery} must be a sub-account of ${signer}`);
  const deposit = BigInt(utils.format.parseNearAmount(String(Math.ceil(code.length / 100_000) + 1)));
  const outcome = await call(recovery, [
    transactions.createAccount(),
    transactions.transfer(deposit),
    transactions.addKey(key.getPublicKey(), transactions.fullAccessKey()),
    transactions.deployContract(code),
    transactions.functionCall("new", json({ keeper_id: dao, delay_seconds: delay }), 30n * TGAS, 0n),
    transactions.deleteKey(key.getPublicKey()),
  ]);
  console.log(JSON.stringify({ recovery, keeper: dao, transaction: outcome.transaction.hash }));
} else if (command === "propose-key") {
  const [dao, recovery, domain, modulus] = args;
  const outcome = await call(dao, [
    transactions.functionCall("add_proposal", json({
      proposal: {
        description: `DKIM key of ${domain} for ${recovery}`,
        kind: { FunctionCall: { receiver_id: recovery, actions: [{ method_name: "add_dkim_key", args: Buffer.from(JSON.stringify({ domain, modulus_hex: modulus })).toString("base64"), deposit: "0", gas: String(30n * TGAS) }] } },
      },
    }), 50n * TGAS, BigInt(utils.format.parseNearAmount("0.1"))),
  ]);
  const id = Buffer.from(outcome.status.SuccessValue, "base64").toString();
  console.log(JSON.stringify({ proposal: Number(id), transaction: outcome.transaction.hash }));
} else if (command === "vote") {
  const [dao, id] = args;
  const proposal = await account.viewFunction({ contractId: dao, methodName: "get_proposal", args: { id: Number(id) } });
  const outcome = await call(dao, [
    transactions.functionCall("act_proposal", json({ id: Number(id), action: "VoteApprove", proposal: proposal.kind }), 200n * TGAS, 0n),
  ]);
  const after = await account.viewFunction({ contractId: dao, methodName: "get_proposal", args: { id: Number(id) } });
  console.log(JSON.stringify({ proposal: Number(id), status: after.status, transaction: outcome.transaction.hash }));
} else {
  throw new Error("create-dao | deploy | propose-key | vote");
}
