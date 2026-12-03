/**
 * Deploys EuthynaExecutor at the same address on any chain, through the deterministic deployment
 * proxy (0x4e59…956C, CREATE2). The contract has no constructor argument, no owner and no
 * upgrade: its creation code is the same everywhere, so its address is too.
 *
 *   RPC_URL=https://mainnet.base.org DEPLOYER_KEY=0x… tsx scripts/deploy-executor.mts <creation.hex>
 *
 * Without DEPLOYER_KEY it only prints the address, the cost and whether it is deployed.
 * creation.hex: the creation code of contracts/evm/executor (solc 0.8.38, prague, optimizer 200,
 * no metadata, as foundry.toml says).
 */
import fs from "node:fs";

import { concat, createPublicClient, createWalletClient, formatEther, getCreate2Address, http, keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const PROXY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SALT = keccak256(new TextEncoder().encode("EuthynaExecutor v3"));

const creation = fs.readFileSync(process.argv[2] ?? "", "utf8").trim() as Hex;
const address = getCreate2Address({ from: PROXY, salt: SALT, bytecodeHash: keccak256(creation) });
const transport = http(process.env.RPC_URL);
const client = createPublicClient({ transport });
const chainId = await client.getChainId();
console.log(`chain ${chainId}: EuthynaExecutor at ${address}`);
const existing = await client.getCode({ address });
if (existing && existing !== "0x") {
  console.log(`already deployed (${(existing.length - 2) / 2} bytes, keccak ${keccak256(existing)})`);
  process.exit(0);
}
if (!(await client.getCode({ address: PROXY }))) throw new Error("the deterministic deployment proxy is not on this chain");
const data = concat([SALT, creation]);
const gas = await client.estimateGas({ to: PROXY, data, account: "0x000000000000000000000000000000000000dEaD" }).catch(() => 1_200_000n);
const fees = await client.estimateFeesPerGas();
console.log(`about ${gas} gas, at most ${formatEther(gas * fees.maxFeePerGas)} ETH at the current fee`);
if (!process.env.DEPLOYER_KEY) process.exit(0);
const account = privateKeyToAccount(process.env.DEPLOYER_KEY as Hex);
const wallet = createWalletClient({ account, transport, chain: null });
const hash = await wallet.sendTransaction({ to: PROXY, data, gas: (gas * 12n) / 10n, chain: null });
const receipt = await client.waitForTransactionReceipt({ hash });
const code = await client.getCode({ address });
console.log(`${receipt.status} in ${hash}; code ${code ? (code.length - 2) / 2 : 0} bytes, keccak ${code ? keccak256(code) : "none"}`);
