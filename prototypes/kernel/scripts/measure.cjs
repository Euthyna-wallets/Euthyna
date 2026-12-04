// Measures what moving a rule out of the vault into an adapter contract costs, on testnet, with
// the real NEAR MPC: the same request through `execute` (kernel -> adapter -> kernel -> MPC) and
// through `execute_inline` (kernel -> MPC), N times each, in turn.
//
//   PAYER=acct.testnet PAYER_KEY_FILE=…json KEY_DIR=… OUT=…/kernel-out NEAR_API_JS=…/near-api-js \
//   N=10 node measure.cjs
const fs = require("fs");
const n = require(process.env.NEAR_API_JS || "near-api-js");
const { PAYER, PAYER_KEY_FILE, OUT } = process.env;
const KEY_DIR = process.env.KEY_DIR || require("os").tmpdir();
const N = Number(process.env.N || 10);
const MPC = process.env.MPC || "v1.signer-prod.testnet";
const RPCS = (process.env.NEAR_RPCS || "https://rpc.testnet.fastnear.com,https://test.rpc.fastnear.com").split(",");
const provider = new n.JsonRpcProvider({ url: RPCS[0] });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let turn = 0;
async function rpc(method, params) {
  for (let attempt = 0; ; attempt += 1) {
    const url = RPCS[(turn += 1) % RPCS.length];
    try {
      const body = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(90_000) })).json();
      if (body.result !== undefined) return body.result;
      throw new Error(JSON.stringify(body.error).slice(0, 300));
    } catch (error) {
      if (attempt >= 20 || /InvalidNonce|InvalidTransaction/.test(error.message)) throw error;
      await sleep(1500 * (attempt + 1));
    }
  }
}
const view = async (account, method, args) => JSON.parse(Buffer.from((await rpc("query", { request_type: "call_function", finality: "optimistic", account_id: account, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") })).result).toString());
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const hex20 = (byte) => Array(20).fill(byte);

(async () => {
  const payerKey = JSON.parse(fs.readFileSync(PAYER_KEY_FILE, "utf8")).private_key;
  const payer = new n.Account(PAYER, provider, n.KeyPairSigner.fromSecretKey(payerKey));
  const stamp = Date.now().toString(36);
  const made = [];
  const deploy = async (label, wasm, init) => {
    const id = `k-${label}-${stamp}.${PAYER}`;
    const key = n.KeyPair.fromRandom("ed25519");
    fs.writeFileSync(`${KEY_DIR}/${id}.json`, JSON.stringify({ account_id: id, private_key: key.toString() }), { mode: 0o600 });
    const code = fs.readFileSync(wasm);
    const amount = BigInt(Math.ceil(code.length / 100_000) + 2) * 10n ** 24n;
    await payer.signAndSendTransaction({ receiverId: id, actions: [n.actions.createAccount(), n.actions.transfer(amount), n.actions.addFullAccessKey(key.getPublicKey())] });
    const account = new n.Account(id, provider, n.KeyPairSigner.fromSecretKey(key.toString()));
    made.push(account);
    await account.signAndSendTransaction({ receiverId: id, actions: [n.actions.deployContract(code), ...(init ? [n.actions.functionCall("new", init, 30n * 10n ** 12n, 0n)] : [])] });
    console.log(`${label}: ${id}, ${code.length} bytes`);
    return id;
  };
  let failed = null;
  try {
    const adapter = await deploy("adapter", `${OUT}/adapter.wasm`, null);
    const lean = await deploy("lean", `${OUT}/kernel.wasm`, { owner: PAYER, mpc: MPC });
    const inline = await deploy("inline", `${OUT}/kernel-inline.wasm`, { owner: PAYER, mpc: MPC });
    const params = { chain_id: 84532, token: hex20(0x11), recipients: [hex20(0x22), hex20(0x33)], max_per_transaction: "1000000", gas_limit: "100000", max_fee_per_gas: "1000000000" };
    const role = { agent: PAYER, adapter, params: JSON.stringify(params), chain_id: 84532, budget: String(1_000_000 * (N + 1)), spent: "0" };
    for (const kernel of [lean, inline]) await payer.signAndSendTransaction({ receiverId: kernel, actions: [n.actions.functionCall("put_role", { name: "pay", role }, 30n * 10n ** 12n, 0n)] });
    await sleep(3000);

    // One call, timed from its sending to the last of its receipts, with what it burnt.
    let nonce = BigInt((await rpc("query", { request_type: "view_access_key", finality: "optimistic", account_id: PAYER, public_key: n.KeyPair.fromString(payerKey).getPublicKey().toString() })).nonce);
    const signer = n.KeyPairSigner.fromSecretKey(payerKey);
    const call = async (kernel, method, request) => {
      nonce += 1n;
      const hash = n.baseDecode((await rpc("block", { finality: "final" })).header.hash);
      const transaction = n.createTransaction(PAYER, n.KeyPair.fromString(payerKey).getPublicKey(), kernel, nonce, [n.actions.functionCall(method, { role: "pay", request: JSON.stringify(request) }, 300n * 10n ** 12n, 0n)], hash);
      const { signedTransaction } = await signer.signTransaction(transaction);
      const started = Date.now();
      const outcome = await rpc("send_tx", { signed_tx_base64: Buffer.from(n.encodeTransaction(signedTransaction)).toString("base64"), wait_until: "EXECUTED_OPTIMISTIC" });
      const seconds = (Date.now() - started) / 1000;
      const all = [outcome.transaction_outcome, ...outcome.receipts_outcome];
      return {
        seconds,
        gas: all.reduce((sum, item) => sum + BigInt(item.outcome.gas_burnt), 0n),
        tokens: all.reduce((sum, item) => sum + BigInt(item.outcome.tokens_burnt), 0n),
        receipts: outcome.receipts_outcome.length,
        blocks: [...new Set(all.map((item) => item.block_hash))],
        ok: outcome.status.SuccessValue !== undefined,
        failure: outcome.status.Failure ? JSON.stringify(outcome.status.Failure).slice(0, 160) : null,
      };
    };
    const heights = new Map();
    const span = async (hashes) => {
      for (const hash of hashes) if (!heights.has(hash)) heights.set(hash, (await rpc("block", { block_id: hash })).header.height);
      const all = hashes.map((hash) => heights.get(hash));
      return Math.max(...all) - Math.min(...all);
    };
    const request = (index) => ({ to: hex20(index % 2 ? 0x22 : 0x33), amount: String(1000 + index), max_fee_per_gas: "50000000", max_priority_fee_per_gas: "1000000" });
    const runs = { adapter: [], inline: [] };
    for (let index = 0; index < N; index += 1) {
      for (const [mode, kernel, method] of [["adapter", lean, "execute"], ["inline", inline, "execute_inline"]]) {
        const run = await call(kernel, method, request(index));
        run.span = await span(run.blocks);
        runs[mode].push(run);
        console.log(`  ${mode} ${index}: ${run.seconds.toFixed(1)} s, ${run.span} blocks, ${run.receipts} receipts, ${(Number(run.gas) / 1e12).toFixed(1)} Tgas${run.ok ? "" : ` FAILED ${run.failure}`}`);
      }
    }
    // Both kernels must have signed the same thing, operation by operation.
    let same = 0;
    for (let index = 0; index < N; index += 1) {
      const [a, b] = await Promise.all([view(lean, "get_operation", { id: index }), view(inline, "get_operation", { id: index })]);
      if (a.state === "Signed" && b.state === "Signed" && JSON.stringify(a.digest) === JSON.stringify(b.digest) && a.nonce === b.nonce && a.spend === b.spend) same += 1;
      else console.log(`  DIFFERENT at ${index}: ${a.state} ${b.state}`);
    }
    // Refusals through the adapter: a recipient not listed, then more than the budget.
    const refusedRecipient = await call(lean, "execute", { ...request(0), to: hex20(0x44) });
    const afterRecipient = await view(lean, "get_operation", { id: N });
    const roleNow = await view(lean, "get_role", { name: "pay" });
    await payer.signAndSendTransaction({ receiverId: lean, actions: [n.actions.functionCall("put_role", { name: "tight", role: { ...role, budget: "1500" } }, 30n * 10n ** 12n, 0n)] });
    nonce = BigInt((await rpc("query", { request_type: "view_access_key", finality: "optimistic", account_id: PAYER, public_key: n.KeyPair.fromString(payerKey).getPublicKey().toString() })).nonce);
    const tight = async (amount) => {
      nonce += 1n;
      const hash = n.baseDecode((await rpc("block", { finality: "final" })).header.hash);
      const transaction = n.createTransaction(PAYER, n.KeyPair.fromString(payerKey).getPublicKey(), lean, nonce, [n.actions.functionCall("execute", { role: "tight", request: JSON.stringify({ ...request(1), amount }) }, 300n * 10n ** 12n, 0n)], hash);
      const { signedTransaction } = await signer.signTransaction(transaction);
      await rpc("send_tx", { signed_tx_base64: Buffer.from(n.encodeTransaction(signedTransaction)).toString("base64"), wait_until: "EXECUTED_OPTIMISTIC" });
    };
    await tight("1000");
    await tight("1000");
    const [first, second] = await Promise.all([view(lean, "get_operation", { id: N + 1 }), view(lean, "get_operation", { id: N + 2 })]);
    const tightRole = await view(lean, "get_role", { name: "tight" });

    const line = (mode) => {
      const list = runs[mode].filter((run) => run.ok);
      return `${mode}: ${list.length}/${runs[mode].length} signed; median ${median(list.map((run) => run.seconds)).toFixed(1)} s (min ${Math.min(...list.map((run) => run.seconds)).toFixed(1)}, max ${Math.max(...list.map((run) => run.seconds)).toFixed(1)}); median ${median(list.map((run) => run.span))} blocks; ${list[0].receipts} receipts; median ${(median(list.map((run) => Number(run.gas))) / 1e12).toFixed(2)} Tgas, ${(median(list.map((run) => Number(run.tokens))) / 1e24).toFixed(5)} NEAR burnt`;
    };
    console.log(line("adapter"));
    console.log(line("inline"));
    console.log(`same digest, nonce and spend in both kernels: ${same}/${N}`);
    console.log(`a recipient the rule does not list: ${afterRecipient.state} ${afterRecipient.refusal}; budget spent unchanged: ${roleNow.spent === String(Array.from({ length: N }, (_, index) => 1000 + index).reduce((a, b) => a + b, 0))}; ${refusedRecipient.seconds.toFixed(1)} s`);
    console.log(`budget 1500, two requests of 1000: ${first.state}, then ${second.state} ${second.refusal}; spent ${tightRole.spent}`);
    if (same !== N || afterRecipient.state !== "Refused" || first.state !== "Signed" || second.state !== "Refused" || tightRole.spent !== "1000") failed = "a check did not hold";
  } catch (error) {
    failed = String(error.stack ?? error).slice(0, 600);
  } finally {
    for (const account of made) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await account.deleteAccount(PAYER);
          fs.rmSync(`${KEY_DIR}/${account.accountId}.json`, { force: true });
          console.log(`deleted ${account.accountId}`);
          break;
        } catch (error) {
          if (attempt >= 8) {
            console.log(`NOT DELETED ${account.accountId} (its key is in ${KEY_DIR}): ${String(error).slice(0, 120)}`);
            break;
          }
          await sleep(4000 * (attempt + 1));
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
