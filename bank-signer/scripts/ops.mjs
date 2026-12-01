// The bank signer's OutLayer project, from nothing (docs/bank.md, "Deployment"). Written from the
// OutLayer contract and CLI (github.com/out-layer/outlayer, github.com/out-layer/outlayer-cli):
// the same calls, without running a downloaded binary.
//
//   node bank-signer/scripts/ops.mjs account euthyna-bank.testnet   1. the owner account (faucet)
//   node bank-signer/scripts/ops.mjs publish <wasm>                 2. upload, deploy, seed, keys
//      then in the Noah sandbox dashboard (API > Create new): a key with the printed P-256 public
//      key; put it in the ops file as NOAH_API_KEY=… (never on a command line)
//   node bank-signer/scripts/ops.mjs partner-key                    3. that key into the row
//   node bank-signer/scripts/ops.mjs lock <wasm>                    4. vaults only, this build only
//   node bank-signer/scripts/ops.mjs reader                         the setup reader (bank-signer/reader)
//   node bank-signer/scripts/ops.mjs pubkey                         the enclave's public keys (setup)
//
// The owner's key lives only in $OPS_ENV (default /home/claude/.ops.env, mode 0600): written and
// read here, never printed, never on a command line. Mainnet: the project's owner must be a
// keyless multisig vault or a Ledger account, never a key on a machine.
import { createCipheriv, createHash, diffieHellman, generateKeyPairSync, createPublicKey, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../apps/api/package.json", import.meta.url));
const { connect, keyStores, KeyPair, utils } = require("near-api-js");

const OPS_ENV = process.env.OPS_ENV ?? "/home/claude/.ops.env";
const OUTLAYER = "outlayer.testnet";
const API = "https://testnet-api.outlayer.ai";
const NODE_URL = process.env.NEAR_RPC_URL ?? "https://test.rpc.fastnear.com";
const NAME = "bank-signer";
const PROFILE = "noah";
const SEPA_CHANNEL = "831e59d9-4826-5d7b-8f91-07fd62ba5ad4";
/** The vaults' accounts, one label under a factory (bank-signer/src/main.rs, `is_vault`). */
const VAULTS = String.raw`[a-z0-9_-]+\.(euthyna-accounts|euthyna-nomos)\.testnet`;
const TGAS = 1_000_000_000_000n;
const NEAR = (amount) => BigInt(utils.format.parseNearAmount(amount));

function readOps() {
  if (!existsSync(OPS_ENV)) throw new Error(`${OPS_ENV} is missing: run "account" first`);
  if ((statSync(OPS_ENV).mode & 0o077) !== 0) throw new Error(`${OPS_ENV} must be readable by its owner only (chmod 600)`);
  const values = {};
  for (const line of readFileSync(OPS_ENV, "utf8").split("\n")) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2];
  }
  if (!values.OPS_ACCOUNT_ID || !values.OPS_PRIVATE_KEY) throw new Error(`${OPS_ENV} has no OPS_ACCOUNT_ID or OPS_PRIVATE_KEY`);
  return values;
}

async function owner() {
  const ops = readOps();
  const store = new keyStores.InMemoryKeyStore();
  const key = KeyPair.fromString(ops.OPS_PRIVATE_KEY);
  await store.setKey("testnet", ops.OPS_ACCOUNT_ID, key);
  const near = await connect({ networkId: "testnet", nodeUrl: NODE_URL, keyStore: store });
  return { ops, key, account: await near.account(ops.OPS_ACCOUNT_ID), project: `${ops.OPS_ACCOUNT_ID}/${NAME}` };
}
const view = async (account, method, args) => account.viewFunction({ contractId: OUTLAYER, methodName: method, args });
const call = (account, method, args, gasT, deposit) =>
  account.functionCall({ contractId: OUTLAYER, methodName: method, args, gas: BigInt(gasT) * TGAS, attachedDeposit: deposit });

async function api(path, body) {
  const answer = await fetch(`${API}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await answer.text();
  // The keystore's errors name no secret value; ours never print a request body.
  if (!answer.ok) throw new Error(`${path}: HTTP ${answer.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// --- Borsh, only what FastFS and NEP-413 need ---
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const str = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([u32(b.length), b]); };
const bytes = (b) => Buffer.concat([u32(b.length), b]);

/** ECIES v1 to the keystore's X25519 key: [0x01 | ephemeral(32) | nonce(12) | ciphertext | tag(16)]. */
function seal(pubkeyHex, plaintext) {
  const raw = Buffer.from(pubkeyHex, "hex");
  if (raw.length !== 32) throw new Error("the keystore key is not 32 bytes");
  const recipient = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]), format: "der", type: "spki" });
  const ephemeral = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), "outlayer-keystore-v1", 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  const ephemeralRaw = ephemeral.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return Buffer.concat([Buffer.from([1]), ephemeralRaw, nonce, body]).toString("base64");
}

/** NEP-413: sha256(borsh(2^31 + 413) || borsh({message, nonce, recipient, callback_url: None})). */
function nep413(key, message, recipient) {
  const nonce = randomBytes(32);
  const data = Buffer.concat([u32(2 ** 31 + 413), str(message), nonce, str(recipient), Buffer.from([0])]);
  const signature = key.sign(createHash("sha256").update(data).digest()).signature;
  return { signature: Buffer.from(signature).toString("base64"), public_key: key.getPublicKey().toString(), nonce: nonce.toString("base64") };
}

function wasmOf(path) {
  const content = readFileSync(path);
  return { content, hash: createHash("sha256").update(content).digest("hex") };
}

async function account(id) {
  if (!/^[a-z0-9_-]+\.testnet$/.test(id ?? "")) throw new Error("usage: account <name>.testnet");
  if (existsSync(OPS_ENV) && /^OPS_PRIVATE_KEY=/m.test(readFileSync(OPS_ENV, "utf8"))) throw new Error(`${OPS_ENV} already holds a key: not replaced`);
  const key = KeyPair.fromRandom("ed25519");
  // Kept before the account exists: a key lost after creation would lose the account.
  writeFileSync(OPS_ENV, `OPS_ACCOUNT_ID=${id}\nOPS_PRIVATE_KEY=${key.toString()}\n`, { mode: 0o600, flag: "a" });
  chmodSync(OPS_ENV, 0o600);
  const answer = await fetch("https://helper.testnet.near.org/account", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ newAccountId: id, newAccountPublicKey: key.getPublicKey().toString() }),
  });
  if (!answer.ok) throw new Error(`the faucet refused ${id}: HTTP ${answer.status}`);
  console.log(`created ${id}; its key is in ${OPS_ENV}`);
}

/** Who may open the row: a vault calling OutLayer itself, and during setup the owner (to read the keys). */
function accessFor(hash, reader) {
  const vaults = { AccountPattern: { pattern: VAULTS } };
  const callers = reader ? { Logic: { operator: "Or", conditions: [vaults, { Whitelist: { accounts: [reader] } }] } } : vaults;
  return { Logic: { operator: "And", conditions: [{ Predecessor: { condition: callers } }, { WasmHash: { hash } }] } };
}

async function publish(path) {
  const { ops, account: me, project } = await owner();
  const { content, hash } = wasmOf(path);
  const relative = `${hash}.wasm`;
  const url = `https://test.fastfs.io/${ops.OPS_ACCOUNT_ID}/${OUTLAYER}/${relative}`;
  // FastFS: the file rides in a call that fails by design (gas 1); the indexer reads its argument.
  if (content.length > 1 << 20) throw new Error("over 1 MiB: FastFS chunks are not written here");
  const payload = Buffer.concat([Buffer.from([0]), str(relative), Buffer.from([1]), str("application/wasm"), bytes(content)]);
  const { transactions } = require("near-api-js");
  await me.signAndSendTransaction({ receiverId: OUTLAYER, actions: [transactions.functionCall("__fastdata_fastfs", payload, 1n, 0n)] }).catch(() => undefined);
  for (let attempt = 0; ; attempt += 1) {
    const served = await fetch(url).then(async (r) => (r.ok ? Buffer.from(await r.arrayBuffer()) : null)).catch(() => null);
    if (served && createHash("sha256").update(served).digest("hex") === hash) break;
    if (attempt > 30) throw new Error(`FastFS does not serve ${url} yet`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  console.log(`uploaded: ${url}`);
  const source = { WasmUrl: { url, hash, build_target: "wasm32-wasip2" } };
  if (await view(me, "get_project", { project_id: project })) {
    await call(me, "add_version", { project_name: NAME, source, set_active: true }, 100, NEAR("0.1"));
  } else {
    await call(me, "create_project", { name: NAME, source }, 100, NEAR("0.1"));
  }
  console.log(`project ${project}: active version ${hash}`);
  // The seed is generated in the keystore's TEE, sealed with the other values, and never seen.
  const manual = { NOAH_API_URL: "https://api.sandbox.noah.com/v1", NOAH_SEPA_CHANNEL_ID: SEPA_CHANNEL };
  const accessor = { type: "Project", project_id: project };
  const pubkey = await api("/secrets/pubkey", { accessor, owner: ops.OPS_ACCOUNT_ID, profile: PROFILE, secrets_json: JSON.stringify(Object.fromEntries(Object.keys(manual).map((k) => [k, ""]))) });
  const generated = await api("/secrets/add_generated_secret", {
    accessor,
    owner: ops.OPS_ACCOUNT_ID,
    profile: PROFILE,
    encrypted_secrets_base64: seal(pubkey.pubkey, JSON.stringify(manual)),
    new_secrets: [{ name: "PROTECTED_NOAH_SEED", generation_type: "hex32" }],
  });
  await call(me, "store_secrets", {
    accessor: { Project: { project_id: project } },
    profile: PROFILE,
    encrypted_secrets_base64: generated.encrypted_data_base64,
    access: accessFor(hash, readerOf(ops)),
    vault_id: null,
  }, 50, NEAR("0.1"));
  console.log(`secrets ${project}:${PROFILE} stored (${generated.all_keys.join(", ")}), build ${hash.slice(0, 12)}…, readers: vaults + setup reader`);
  writeFileSync(new URL("../target/release.env", import.meta.url), `BANK_SIGNER_URL=${url}\nBANK_SIGNER_HASH=${hash}\nBANK_SIGNER_PROJECT=${project}\nBANK_SIGNER_SECRETS_OWNER=${ops.OPS_ACCOUNT_ID}\n`);
  console.log("next: reader, then pubkey");
}

const readerOf = (ops) => `reader.${ops.OPS_ACCOUNT_ID}`;

/**
 * The setup reader: the manifest refuses direct and HTTPS callers, so the owner reads the keys
 * through this keyless contract (bank-signer/reader), which only the owner may call.
 */
async function reader() {
  const { ops, account: me } = await owner();
  const path = new URL("../reader/target/wasm32-unknown-unknown/release/bank_signer_reader.wasm", import.meta.url);
  const code = readFileSync(path);
  const { transactions } = require("near-api-js");
  const outcome = await me.signAndSendTransaction({
    receiverId: readerOf(ops),
    actions: [transactions.createAccount(), transactions.transfer(NEAR("0.2")), transactions.deployContract(code)],
  });
  console.log(`${readerOf(ops)}: no access key, code ${createHash("sha256").update(code).digest("hex").slice(0, 12)}…: ${outcome.transaction.hash}`);
}

/** Who may open the row, now, for setup: the vaults and the setup reader, this build. */
async function setupAccess(path) {
  const { ops, account: me, project } = await owner();
  const { hash } = wasmOf(path);
  await call(me, "update_access", { accessor: { Project: { project_id: project } }, profile: PROFILE, new_access: accessFor(hash, readerOf(ops)) }, 100, NEAR("0.05"));
  console.log(`${project}:${PROFILE} opens for vaults and the setup reader, build ${hash.slice(0, 12)}…`);
}

/** The enclave's public keys, through an on-chain run by the setup reader. */
async function pubkey_() {
  const { ops, account: me, project } = await owner();
  const limits = { max_instructions: 1_000_000_000, max_memory_mb: 128, max_execution_seconds: 10 };
  const input = JSON.stringify({ op: "pubkey" });
  const cost = BigInt(String(await view(me, "estimate_execution_cost", { resource_limits: limits, input_len: input.length, output_len: 0 })).replace(/"/g, ""));
  const outcome = await me.functionCall({ contractId: readerOf(ops), methodName: "run", gas: 300n * TGAS, attachedDeposit: cost + NEAR("0.01"), args: {
    source: { Project: { project_id: project, version_key: null } },
    resource_limits: limits,
    input_data: input,
    secrets_ref: { profile: PROFILE, account_id: ops.OPS_ACCOUNT_ID },
    response_format: "Json",
    payer_account_id: null,
    params: null,
  } });
  const value = Buffer.from(outcome.status.SuccessValue ?? "", "base64").toString("utf8");
  const result = JSON.parse(value);
  const keys = typeof result === "string" ? JSON.parse(result) : result;
  if (!keys?.ok) throw new Error(`the enclave refused: ${keys.error ?? value.slice(0, 200)}`);
  writeFileSync(new URL("../target/pubkey.json", import.meta.url), JSON.stringify(keys, null, 2));
  console.log(`run ${outcome.transaction.hash}\nbox key (X25519): ${keys.box_public_key_hex}\nNoah request-signing public key (P-256):\n${keys.public_key_pem}`);
}

/** The partner's API key into the row, merged in the keystore: the seed and the condition stay. */
async function partnerKey() {
  const { ops, key, account: me, project } = await owner();
  if (!ops.NOAH_API_KEY) throw new Error(`NOAH_API_KEY is not in ${OPS_ENV}`);
  const row = await view(me, "get_secrets", { accessor: { Project: { project_id: project } }, profile: PROFILE, owner: ops.OPS_ACCOUNT_ID });
  if (!row?.access) throw new Error("no secrets row to update: run publish first");
  const message = `Update Outlayer secrets for ${ops.OPS_ACCOUNT_ID}:${PROFILE}\nkeys:NOAH_API_KEY`;
  const merged = await api("/secrets/update_user_secrets", {
    accessor: { type: "Project", project_id: project },
    profile: PROFILE,
    owner: ops.OPS_ACCOUNT_ID,
    mode: "append",
    secrets: { NOAH_API_KEY: ops.NOAH_API_KEY },
    generate_protected: [],
    signed_message: message,
    ...nep413(key, message, OUTLAYER),
    recipient: OUTLAYER,
  });
  await call(me, "store_secrets", {
    accessor: { Project: { project_id: project } },
    profile: PROFILE,
    encrypted_secrets_base64: merged.encrypted_secrets_base64,
    access: row.access,
    vault_id: null,
  }, 50, NEAR("0.1"));
  console.log(`partner key stored in ${project}:${PROFILE}`);
}

async function lock(path) {
  const { account: me, project } = await owner();
  const { hash } = wasmOf(path);
  const outcome = await call(me, "update_access", { accessor: { Project: { project_id: project } }, profile: PROFILE, new_access: accessFor(hash, null) }, 100, NEAR("0.05"));
  console.log(`${project}:${PROFILE} now opens for vaults only, build ${hash.slice(0, 12)}…: ${outcome.transaction.hash}`);
}

const [command, arg] = process.argv.slice(2);
const wasm = arg ?? new URL("../target/wasm32-wasip2/release/euthyna-bank-signer.wasm", import.meta.url).pathname;
if (command === "account") await account(arg);
else if (command === "publish") await publish(wasm);
else if (command === "reader") await reader();
else if (command === "setup-access") await setupAccess(wasm);
else if (command === "pubkey") await pubkey_();
else if (command === "partner-key") await partnerKey();
else if (command === "lock") await lock(wasm);
else throw new Error("usage: account <id> | publish [wasm] | pubkey | partner-key | lock [wasm]");
