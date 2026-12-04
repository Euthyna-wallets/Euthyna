// Every entry point of the vault reads its arguments as it did with serde's derive: the same
// comparison as tests/tests/json_arguments.rs, on testnet, for hosts where the NEAR sandbox
// cannot start (it needs a file descriptor limit of 65535).
//
// Deploys the two builds on two new accounts under PAYER, calls every method that takes
// arguments on both (each call made by the contract itself, without deposit, so that private
// methods read their arguments too), compares whether the arguments were read, then deletes the
// accounts back into PAYER. About 35 NEAR are locked while it runs.
//
// SERDE_ACCOUNT and LEAN_ACCOUNT name accounts a stopped run left, to use them again.
// KEYS calls run at once (6); KEY_DIR keeps each account's key
// until it is deleted.
//
//   PAYER=acct.testnet PAYER_KEY_FILE=…json SERDE_WASM=… LEAN_WASM=… ABI=…/vault_abi.json \
//   NEAR_API_JS=…/node_modules/near-api-js node json-arguments-testnet.cjs
const fs = require("fs");
const n = require(process.env.NEAR_API_JS || "near-api-js");

const { PAYER, PAYER_KEY_FILE, SERDE_WASM, LEAN_WASM, ABI } = process.env;
// Public endpoints limit their callers: the calls go to each in turn, one RPC request a call.
const RPCS = (process.env.NEAR_RPCS || "https://rpc.testnet.fastnear.com,https://test.rpc.fastnear.com,https://rpc.testnet.near.org").split(",");
const RPC = RPCS[0];
const KEYS = Number(process.env.KEYS || 6);
const KEY_DIR = process.env.KEY_DIR || require("os").tmpdir();
// Enough to read any arguments, and little enough for many calls in a block: what a method does
// after reading them is not compared, running out of gas there is as good as running.
const GAS = 30n * 10n ** 12n;
const NOT_READ = "Failed to deserialize input from JSON";
const provider = new n.JsonRpcProvider({ url: RPC });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A value the schema describes; `turn` picks among alternatives. */
function instance(schema, definitions, depth, turn) {
  if (depth > 12) return null;
  if (schema.$ref) {
    const name = schema.$ref.split("/").pop();
    // What these read is a text, whatever their schema says of the bytes inside.
    if (name === "Base64VecU8") return "AAAA";
    if (name === "PublicKey" || name === "Signer") return "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp";
    return instance(definitions[name], definitions, depth + 1, turn);
  }
  for (const key of ["oneOf", "anyOf"]) {
    if (Array.isArray(schema[key])) {
      const real = schema[key].filter((option) => option.type !== "null");
      return instance(real[turn % real.length], definitions, depth + 1, Math.floor(turn / real.length));
    }
  }
  if (Array.isArray(schema.allOf)) return instance(schema.allOf[0], definitions, depth + 1, turn);
  if (Array.isArray(schema.enum)) return schema.enum[turn % schema.enum.length];
  const kind = Array.isArray(schema.type) ? schema.type.find((type) => type !== "null") ?? "null" : schema.type ?? "string";
  if (kind === "string") return "1000";
  if (kind === "integer" || kind === "number") return 7;
  if (kind === "boolean") return true;
  if (kind === "array") {
    if (Array.isArray(schema.items)) return schema.items.map((item) => instance(item, definitions, depth + 1, turn));
    if (!schema.items) return [];
    return Array.from({ length: schema.minItems ?? 1 }, () => instance(schema.items, definitions, depth + 1, turn));
  }
  if (kind === "object") return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, property]) => [name, instance(property, definitions, depth + 1, turn)]));
  return null;
}

/** The calls made for one method: a label, the arguments as sent, whether they are an array. */
function calls(names, base) {
  const out = [
    ["as written", JSON.stringify(base), false],
    ["none", "{}", false],
    ["nothing", "", false],
    ["not an object", "7", false],
    ["an empty array", "[]", true],
    ["in order, as an array", JSON.stringify(names.map((name) => base[name])), true],
    ["an unknown one added", JSON.stringify({ ...base, zz_unknown: { a: [1, null] } }), false],
    // The first argument twice: written by hand, JSON.stringify would keep one.
    [`${names[0]} twice`, `${JSON.stringify(base).slice(0, -1)},${JSON.stringify(names[0])}:${JSON.stringify(base[names[0]])}}`, false],
  ];
  for (const name of names.slice(0, 6)) {
    const without = { ...base };
    delete without[name];
    out.push([`without ${name}`, JSON.stringify(without), false]);
    out.push([`${name} null`, JSON.stringify({ ...base, [name]: null }), false]);
    out.push([`${name} of another kind`, JSON.stringify({ ...base, [name]: { zz: true } }), false]);
  }
  return out;
}

/** One JSON-RPC call, on the endpoints in turn; an endpoint that limits its callers rests. */
const resting = new Map();
let turn = 0;
async function rpc(method, params) {
  for (let attempt = 0; ; attempt += 1) {
    const url = RPCS[(turn += 1) % RPCS.length];
    const wait = (resting.get(url) ?? 0) - Date.now();
    if (wait > 0) {
      if (RPCS.every((other) => (resting.get(other) ?? 0) > Date.now())) await sleep(500);
      continue;
    }
    try {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(60_000) });
      const body = await response.json();
      if (body.result !== undefined) return body.result;
      const error = JSON.stringify(body.error ?? body);
      if (/InvalidNonce|InvalidTransaction|UNKNOWN_ACCESS_KEY/.test(error)) throw Object.assign(new Error(error.slice(0, 300)), { final: true });
      throw new Error(error.slice(0, 200));
    } catch (error) {
      if (error.final || attempt >= 40) throw error;
      if (process.env.VERBOSE) console.log(`  again on ${url}: ${String(error.message).slice(0, 120)}`);
      resting.set(url, Date.now() + (/429|limit/i.test(String(error.message)) ? 20_000 : 3_000));
    }
  }
}

/**
 * Whether the contract read its arguments. Only the chain answers: a transaction is signed once
 * and sent until an endpoint says how it ran, so asking again never runs it twice.
 */
async function read(key, hash, method, text) {
  key.nonce += 1n;
  const transaction = n.createTransaction(key.account, key.pair.getPublicKey(), key.account, key.nonce, [n.actions.functionCall(method, Buffer.from(text), GAS, 0n)], hash);
  const { signedTransaction } = await key.signer.signTransaction(transaction);
  const outcome = await rpc("send_tx", { signed_tx_base64: Buffer.from(n.encodeTransaction(signedTransaction)).toString("base64"), wait_until: "EXECUTED_OPTIMISTIC" });
  if (outcome.status?.SuccessValue !== undefined) return true;
  if (outcome.status?.Failure) return !JSON.stringify(outcome.status.Failure).includes(NOT_READ);
  throw new Error(`${method}: ${JSON.stringify(outcome.status).slice(0, 200)}`);
}

/** The keys of an account, each with the nonce the chain holds for it. */
async function ready(account, pairs) {
  return Promise.all(pairs.map(async (pair) => {
    const state = await rpc("query", { request_type: "view_access_key", finality: "optimistic", account_id: account, public_key: pair.getPublicKey().toString() });
    return { account, pair, signer: n.KeyPairSigner.fromSecretKey(pair.toString()), nonce: BigInt(state.nonce) };
  }));
}

(async () => {
  const abi = JSON.parse(fs.readFileSync(ABI, "utf8"));
  const definitions = abi.body.root_schema.definitions;
  const work = [];
  let methods = 0;
  for (const fn of abi.body.functions) {
    const args = fn.params?.args ?? [];
    if (args.length === 0) continue;
    methods += 1;
    const names = args.map((arg) => arg.name);
    for (let turn = 0; turn < 3; turn += 1) {
      const base = Object.fromEntries(args.map((arg) => [arg.name, instance(arg.type_schema, definitions, 0, turn)]));
      for (const [label, text, array] of calls(names, base)) {
        if (turn > 0 && label !== "as written") continue;
        work.push({ method: fn.name, label: `${label} (turn ${turn})`, text, array });
      }
    }
  }
  console.log(`${work.length} calls on ${methods} methods`);

  const payerKey = JSON.parse(fs.readFileSync(PAYER_KEY_FILE, "utf8")).private_key;
  const payer = new n.Account(PAYER, provider, n.KeyPairSigner.fromSecretKey(payerKey));
  const stamp = Date.now().toString(36);
  const made = [];
  const deploy = async (label, wasmPath) => {
    // An account a stopped run left (its key still in KEY_DIR) is used again.
    const left = process.env[`${label.toUpperCase()}_ACCOUNT`];
    if (left) {
      const account = new n.Account(left, provider, n.KeyPairSigner.fromSecretKey(JSON.parse(fs.readFileSync(`${KEY_DIR}/${left}.json`, "utf8")).private_key));
      made.push(account);
      const keys = Array.from({ length: KEYS }, () => n.KeyPair.fromRandom("ed25519"));
      await account.signAndSendTransaction({ receiverId: left, actions: keys.map((key) => n.actions.addFullAccessKey(key.getPublicKey())) });
      console.log(`${label}: ${left}, deployed by an earlier run`);
      await sleep(3000);
      return ready(left, keys);
    }
    const id = `jd-${label}-${stamp}.${PAYER}`;
    const master = n.KeyPair.fromRandom("ed25519");
    // Kept until the account is deleted: without it a run that stops leaves its NEAR locked.
    fs.writeFileSync(`${KEY_DIR}/${id}.json`, JSON.stringify({ account_id: id, private_key: master.toString() }), { mode: 0o600 });
    const code = fs.readFileSync(wasmPath);
    // The code's storage (1 NEAR per 100 kB) and what the calls burn.
    const amount = BigInt(Math.ceil(code.length / 100_000) + 3) * 10n ** 24n;
    await payer.signAndSendTransaction({ receiverId: id, actions: [n.actions.createAccount(), n.actions.transfer(amount), n.actions.addFullAccessKey(master.getPublicKey())] });
    const account = new n.Account(id, provider, n.KeyPairSigner.fromSecretKey(master.toString()));
    made.push(account);
    const keys = Array.from({ length: KEYS }, () => n.KeyPair.fromRandom("ed25519"));
    await account.signAndSendTransaction({ receiverId: id, actions: [n.actions.deployContract(code), ...keys.map((key) => n.actions.addFullAccessKey(key.getPublicKey()))] });
    console.log(`${label}: ${id}, ${code.length} bytes`);
    await sleep(3000);
    return ready(id, keys);
  };
  let failed = null;
  try {
    const serde = await deploy("serde", SERDE_WASM);
    const lean = await deploy("lean", LEAN_WASM);
    const hash = n.baseDecode((await rpc("block", { finality: "final" })).header.hash);
    const results = new Array(work.length);
    let next = 0;
    await Promise.all(Array.from({ length: KEYS }, async (_, worker) => {
      for (;;) {
        const at = next;
        next += 1;
        if (at >= work.length) return;
        const item = work[at];
        const [before, after] = await Promise.all([read(serde[worker], hash, item.method, item.text), read(lean[worker], hash, item.method, item.text)]);
        results[at] = { ...item, before, after };
        if (at % 50 === 0) console.log(`  ${at}/${work.length}`);
      }
    }));
    const differences = [];
    let expected = 0;
    const asWritten = new Map();
    for (const result of results) {
      if (result.label.startsWith("as written")) asWritten.set(result.method, (asWritten.get(result.method) ?? false) || result.before);
      if (result.before === result.after) continue;
      // An array where an object is expected: serde's derive may read it, the vault does not.
      if (result.array && result.before && !result.after) expected += 1;
      else differences.push(`${result.method}: ${result.label}: serde's derive ${result.before ? "read it" : "refused it"}, the vault ${result.after ? "read it" : "refused it"}`);
    }
    const reached = [...asWritten.values()].filter(Boolean).length;
    const refusedBoth = results.filter((result) => !result.before && !result.after).length;
    const readBoth = results.filter((result) => result.before && result.after).length;
    console.log(`${results.length} calls on ${methods} methods: ${readBoth} read by both, ${refusedBoth} refused by both, ${expected} arrays read by serde's derive only, ${differences.length} other differences`);
    console.log(`${reached} of ${methods} methods read arguments written from the ABI; the others are compared on refusals only: ${[...asWritten].filter(([, read]) => !read).map(([method]) => method).join(", ") || "none"}`);
    for (const difference of differences) console.log(`DIFFERENT ${difference}`);
    if (differences.length > 0) failed = `${differences.length} differences`;
  } catch (error) {
    failed = String(error).slice(0, 400);
  } finally {
    for (const account of made) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await account.deleteAccount(PAYER);
          fs.rmSync(`${KEY_DIR}/${account.accountId}.json`, { force: true });
          console.log(`deleted ${account.accountId}`);
          break;
        } catch (error) {
          if (attempt >= 10) {
            console.log(`NOT DELETED ${account.accountId} (its key is in ${KEY_DIR}): ${String(error).slice(0, 120)}`);
            break;
          }
          await sleep(5000 * (attempt + 1));
        }
      }
    }
  }
  if (failed) {
    console.error(`FAILED: ${failed}`);
    process.exit(1);
  }
  console.log("PASS");
})();
