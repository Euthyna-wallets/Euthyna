/**
 * Has a vault forget its EVM operations that ended at least 30 days ago (vault version 15,
 * `purge`): the storage they used goes back to the vault's balance. Anyone may call it; the vault
 * decides what is old enough and leaves the rest. The ids come from Euthyna's own record of the
 * operations (the chain keeps their history either way).
 *
 *   DATABASE_URL=… VAULT=<vault account> CALLER_KEY=<near key json> tsx scripts/purge-vault.mts
 *
 * DRY_RUN=1 lists what it would ask without calling.
 */
import fs from "node:fs";

import { PrismaClient } from "@euthyna/db";

import { pooledAccount, RpcPool } from "../src/rpc-pool.js";

const vault = process.env.VAULT;
if (!vault) throw new Error("VAULT: the vault's account");
const ENDED = ["Confirmed", "Failed", "Cancelled", "Vetoed", "Expired"];
const before = new Date(Date.now() - 30 * 86_400_000);

const prisma = new PrismaClient();
try {
  const rows = await prisma.operation.findMany({
    where: { vaultAccountId: vault, state: { in: ENDED }, updatedAt: { lt: before } },
    select: { opId: true },
    orderBy: { updatedAt: "asc" },
    take: 5_000,
  });
  const ids = rows.map((row) => Array.from(Buffer.from(row.opId.replace(/^0x/, ""), "hex"))).filter((id) => id.length === 32);
  console.log(`${ids.length} ended operation(s) older than 30 days on ${vault}`);
  if (process.env.DRY_RUN === "1" || !ids.length) process.exit(0);
  const key = JSON.parse(fs.readFileSync(process.env.CALLER_KEY ?? "", "utf8")) as { account_id?: string; private_key: string };
      // A key file without its account is named after it.
      key.account_id ??= (process.env.CALLER_KEY ?? "").split("/").pop()!.replace(/\.json$/, "");
  const network = vault.endsWith(".testnet") ? "testnet" : "mainnet";
  const rpc = network === "testnet" ? ["https://rpc.testnet.fastnear.com", "https://rpc.testnet.near.org"] : ["https://rpc.mainnet.fastnear.com", "https://rpc.mainnet.near.org"];
  const caller = await pooledAccount(new RpcPool(rpc), network, key.account_id!, key.private_key);
  let forgotten = 0;
  for (let at = 0; at < ids.length; at += 100) {
    const outcome = await caller.functionCall({ contractId: vault, methodName: "purge", args: { kind: "Evm", ids: ids.slice(at, at + 100) }, gas: 300_000_000_000_000n, attachedDeposit: 0n });
    const value = (outcome.status as { SuccessValue?: string }).SuccessValue;
    forgotten += value ? Number(Buffer.from(value, "base64").toString()) : 0;
    console.log(`${Math.min(at + 100, ids.length)}/${ids.length}: ${forgotten} forgotten (${outcome.transaction.hash})`);
  }
} finally {
  await prisma.$disconnect();
}
