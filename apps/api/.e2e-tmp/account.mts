// Creates an account through https://api.euthyna.io for two throwaway testnet owners, then has them approve its Base wallet.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { serializeNep413 } from "@near-wallet-selector/core";
import { KeyPair, transactions } from "near-api-js";
const nearRequire = createRequire(createRequire(import.meta.url).resolve("near-api-js"));
const t = nearRequire("@near-js/transactions");
const API = "https://api.euthyna.io/v1";
const key = readFileSync("/tmp/acct-e2e/key", "utf8").trim();
const owners = (JSON.parse(readFileSync("/tmp/acct-e2e/owners.json", "utf8")) as { name: string; id: string; secret: string }[]).map((o) => ({ ...o, key: KeyPair.fromString(o.secret as never) }));
const { tag } = JSON.parse(readFileSync("/tmp/acct-e2e/org.json", "utf8"));
const out: string[] = [];
const check = (name: string, ok: boolean, extra = "") => { out.push(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` (${extra})` : ""}`); console.log(out.at(-1)); };
const call = async (path: string, init: RequestInit & { idem?: string } = {}) => {
  const r = await fetch(API + path, { ...init, headers: { authorization: `Bearer ${key}`, ...(init.body ? { "content-type": "application/json" } : {}), ...(init.idem ? { "idempotency-key": init.idem } : {}) } });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const rpc = async (method: string, params: unknown) => (await (await fetch("https://rpc.testnet.near.org", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const name = `apie2e${tag}`;

let r = await call("/accounts/creation-challenge", { method: "POST" });
check("challenge", r.status === 200 && Buffer.from(r.body.challenge, "base64").length === 32);
const challenge = r.body.challenge as string;
const proof = (o: (typeof owners)[number], forName = name) => ({
  kind: "near", account_id: o.id, public_key: o.key.getPublicKey().toString(),
  signature: Buffer.from(o.key.sign(createHash("sha256").update(serializeNep413({ message: `Create the Euthyna account ${forName} with ${o.id} as an owner`, recipient: "api.euthyna.io", nonce: Buffer.from(challenge, "base64") })).digest()).signature).toString("base64"),
});
r = await call("/accounts", { method: "POST", idem: `e2e-bad-${tag}`, body: JSON.stringify({ name, challenge, owners: [proof(owners[0]!, "another"), proof(owners[1]!)], networks: ["base"] }) });
check("a proof for another name is refused", r.status === 400 && r.body.error.code === "invalid_proof");
const started = Date.now();
r = await call("/accounts", { method: "POST", idem: `e2e-${tag}`, body: JSON.stringify({ name, challenge, owners: owners.map((o) => proof(o)), networks: ["base"] }) });
check("account created", r.status === 202 && r.body.status === "creating" && typeof r.body.setup_action_id === "string", `${r.status} ${Math.round((Date.now() - started) / 1000)}s ${r.body?.vault ?? JSON.stringify(r.body?.error)}`);
const account = r.body;
r = await call("/accounts", { method: "POST", idem: `e2e-again-${tag}`, body: JSON.stringify({ name, challenge, owners: owners.map((o) => proof(o)), networks: ["base"] }) });
check("a second account is refused", r.status === 409 && r.body.error.code === "account_exists");

const [vaultKeys, daoKeys, vaultOwner] = await Promise.all([
  rpc("query", { request_type: "view_access_key_list", finality: "final", account_id: account.vault }),
  rpc("query", { request_type: "view_access_key_list", finality: "final", account_id: account.owner_contract }),
  rpc("query", { request_type: "call_function", finality: "final", account_id: account.vault, method_name: "owner_id", args_base64: "e30=" }),
]);
check("vault and multisig hold no access key; the multisig owns the vault", vaultKeys.keys.length === 0 && daoKeys.keys.length === 0 && JSON.parse(Buffer.from(vaultOwner.result).toString()) === account.owner_contract);
r = await call(`/accounts/${account.id}/owners`);
check("owners and threshold as asked", r.status === 200 && r.body.threshold === 2 && r.body.owners.map((o: { id: string }) => o.id).sort().join() === owners.map((o) => o.id).sort().join(), `threshold ${r.body.threshold}`);

const sign = async (o: (typeof owners)[number], payload: { receiver_id: string; actions: { method_name: string; args: object; gas: string; deposit: string }[] }) => {
  const access = await rpc("query", { request_type: "view_access_key", finality: "optimistic", account_id: o.id, public_key: o.key.getPublicKey().toString() });
  const block = await rpc("block", { finality: "final" });
  const delegateAction = t.buildDelegateAction({
    actions: payload.actions.map((a) => transactions.functionCall(a.method_name, a.args, BigInt(a.gas), BigInt(a.deposit))),
    maxBlockHeight: BigInt(block.header.height) + 600n, nonce: BigInt(access.nonce) + 1n, publicKey: o.key.getPublicKey(), receiverId: payload.receiver_id, senderId: o.id,
  });
  const { signedDelegateAction } = await t.signDelegateAction({ delegateAction, signer: { sign: async (m: Uint8Array) => o.key.sign(createHash("sha256").update(m).digest()).signature } });
  return Buffer.from(t.encodeSignedDelegate(signedDelegateAction)).toString("base64");
};
let action = (await call(`/actions/${account.setup_action_id}`)).body;
check("wallet action: both owners propose", action.payloads.length === 2 && action.payloads.every((p: { actions: { method_name: string }[] }) => p.actions[0]!.method_name === "add_proposal"));
for (const o of owners) {
  action = (await call(`/actions/${account.setup_action_id}`)).body;
  const payload = action.payloads.find((p: { owner_id: string }) => p.owner_id === o.id);
  r = await call(`/actions/${account.setup_action_id}/signatures`, { method: "POST", body: JSON.stringify({ owner_id: o.id, signed_delegate: await sign(o, payload) }) });
  check(`${o.name} signs`, r.status === 200, `${r.status} ${r.body?.status ?? JSON.stringify(r.body?.error)}`);
  await sleep(3000);
}
action = (await call(`/actions/${account.setup_action_id}`)).body;
check("the multisig ran it", action.status === "executed", action.status);
let base: { address: string | null } | undefined;
let status = "";
for (let i = 0; i < 20 && !(base?.address && status === "active"); i++) {
  await sleep(6000);
  const a = (await call(`/accounts/${account.id}`)).body;
  base = a.wallets.find((w: { network: string }) => w.network === "eip155:84532");
  status = a.status;
}
check("the Base wallet is derived and the account is active", Boolean(base?.address) && status === "active", `${status} ${base?.address}`);
console.log(JSON.stringify({ account: account.id, vault: account.vault, multisig: account.owner_contract }));
