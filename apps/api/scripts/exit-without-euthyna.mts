/**
 * The way out: an owner sends an EVM transaction from the account's wallet without any Euthyna
 * server. No API, no relayer, no console: only the vault on NEAR, NEAR MPC, a NEAR RPC and an EVM RPC.
 *
 * What it needs:
 *   VAULT            the account's vault (a NEAR account id)
 *   OWNER_EVM_KEY    the private key of an owner that is an EVM wallet (threshold 1; for more owners,
 *                    collect one approval each, they are plain data)
 *   PAYER_ID / PAYER_KEY   any NEAR account with a little NEAR: it pays the gas of the calls. It
 *                    gets no right on the vault: the vault checks the owners' signatures only.
 *   CHAIN_ID, TO, VALUE (wei), DATA (hex)   the transaction
 *   NEAR_RPC, EVM_RPC   any public RPC
 *
 * The wallet pays its own EVM gas here (it needs the chain's coin): sponsored gas is Euthyna's relayer.
 *
 *   npx tsx scripts/exit-without-euthyna.mts
 */
import { randomBytes } from "node:crypto";

import { ownerActionText, ownerChallenge, eip712Approval, evmSignature, evmSigner, type MultisigAction } from "@euthyna/sdk/owner-actions";
import { Account, KeyPair, connect, keyStores } from "near-api-js";
import { createPublicClient, http, keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name}`);
  return value;
};
const VAULT = need("VAULT");
const NEAR_RPC = process.env.NEAR_RPC ?? "https://rpc.testnet.near.org";
const NETWORK = VAULT.endsWith(".testnet") ? "testnet" : "mainnet";
const chainId = Number(need("CHAIN_ID"));
const owner = privateKeyToAccount(need("OWNER_EVM_KEY") as Hex);
const evm = createPublicClient({ transport: http(need("EVM_RPC")) });
const bytes = (hex: string) => Array.from(Buffer.from(hex.replace(/^0x/, ""), "hex"));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const keyStore = new keyStores.InMemoryKeyStore();
await keyStore.setKey(NETWORK, need("PAYER_ID"), KeyPair.fromString(need("PAYER_KEY") as never));
const near = await connect({ networkId: NETWORK, nodeUrl: NEAR_RPC, keyStore });
const payer: Account = await near.account(need("PAYER_ID"));
const view = <T,>(method: string, args: Record<string, unknown> = {}) => payer.viewFunction({ contractId: VAULT, methodName: method, args }) as Promise<T>;
const call = (method: string, args: Record<string, unknown>, tgas: number) => payer.functionCall({ contractId: VAULT, methodName: method, args, gas: BigInt(tgas) * 10n ** 12n, attachedDeposit: 0n });

// 1. The wallet and the transaction's fees, from the chains themselves.
const wallet = await view<{ address: number[] | null }>("get_wallet", { chain_id: chainId });
if (!wallet?.address) throw new Error(`the vault has no wallet on chain ${chainId}`);
const from = `0x${Buffer.from(wallet.address).toString("hex")}` as Hex;
const to = need("TO") as Hex;
const value = BigInt(process.env.VALUE ?? "0");
const data = (process.env.DATA ?? "0x") as Hex;
const [gas, fees] = await Promise.all([evm.estimateGas({ account: from, to, value, data }), evm.estimateFeesPerGas()]);
const transaction = {
  chain_id: chainId, target: bytes(to), value: value.toString(), calldata: bytes(data),
  gas_limit: ((gas * 12n) / 10n).toString(),
  max_fee_per_gas: (fees.maxFeePerGas * 3n).toString(),
  max_priority_fee_per_gas: fees.maxPriorityFeePerGas.toString(),
};
console.log(`wallet ${from} → ${to}, ${value} wei, gas ${transaction.gas_limit}`);

// 2. The owner action, read back from the vault in the words the owner signs, and signed.
const action: MultisigAction = { Calls: { calls: [{ method: "submit_transactions", args: Buffer.from(JSON.stringify({ transactions: [transaction] })).toString("base64"), gas_tgas: 100 }] } };
const action_id = randomBytes(32).toString("hex");
const expires_at_ns = (BigInt(Date.now() + 3_600_000) * 1_000_000n).toString();
const text = await view<string>("owner_action_text", { action_id, expires_at_ns, action });
const challenge = await view<string>("owner_challenge", { action_id, expires_at_ns, action });
const inClear = { vault: VAULT, action_id, expires_at_ns, action, text };
if (text !== ownerActionText(inClear) || challenge !== Buffer.from(ownerChallenge(inClear)).toString("hex")) throw new Error("the vault's text or challenge is not this action's: nothing signed");
console.log(`the owner signs:\n${text}\n`);
const typed = eip712Approval(VAULT, text, challenge);
const { EIP712Domain: _domain, ...types } = typed.types;
const signature = await owner.signTypedData({ domain: typed.domain, types, primaryType: typed.primaryType, message: typed.message });
const approvals = [{ public_key: evmSigner(owner.address), message: text, signature: evmSignature(signature) }];

// 3. Anyone sends the approvals: the vault checks them (`owner_act`), then waits its rule delay.
const acted = await call("owner_act", { action_id, expires_at_ns, action, approvals }, 300);
console.log(`owner_act: ${acted.transaction_outcome.id}`);
type Operation = { op_id: number[]; state: string; execute_after_ns: string | null; signed_transaction: number[] | null; request: { reference: string } };
const mine = async () => (await view<Operation[]>("list_dao_transactions", { before: null, limit: 5 }))[0]!;
let operation = await mine();
const due = Number(BigInt(operation.execute_after_ns ?? "0") / 1_000_000n);
console.log(`queued as ${operation.request.reference}; the vault signs it after ${new Date(due).toISOString()}`);
while (Date.now() < due + 5_000) await wait(5_000);

// 4. Anyone starts it once due: NEAR MPC signs for the wallet. Then it is sent, by anyone.
for (let attempt = 0; attempt < 30 && operation.state === "Scheduled"; attempt += 1) {
  await call("start_dao_transaction", { chain_id: chainId }, 300).catch((error: unknown) => console.log(`not started yet: ${String(error).match(/ERR_[A-Z_]+/)?.[0] ?? String(error).slice(0, 80)}`));
  await wait(5_000);
  operation = (await view<Operation>("get_operation", { op_id: operation.op_id }))!;
}
for (let attempt = 0; attempt < 30 && !operation.signed_transaction; attempt += 1) {
  await wait(3_000);
  operation = (await view<Operation>("get_operation", { op_id: operation.op_id }))!;
}
if (!operation.signed_transaction) throw new Error(`no signature yet (state ${operation.state}): run again later, the operation is kept by the vault`);
const raw = `0x${Buffer.from(operation.signed_transaction).toString("hex")}` as Hex;
const hash = await evm.sendRawTransaction({ serializedTransaction: raw }).catch((error: unknown) => {
  if (/already known|nonce too low/i.test(String(error))) return keccak256(raw);
  throw error;
});
const receipt = await evm.waitForTransactionReceipt({ hash, timeout: 120_000 });
console.log(`sent ${hash}: ${receipt.status} in block ${receipt.blockNumber}`);
