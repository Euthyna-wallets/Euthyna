/**
 * An account's bank account against Noah's sandbox, end to end through AccountBank (the API's own
 * code), with the account's vault and Base wallet given on the command line:
 *
 *   NOAH_API_KEY=… VAULT=<x.euthyna-accounts.testnet> WALLET=0x… HOLDER=business|individual \
 *     pnpm --filter @euthyna/api exec tsx scripts/bank-v2-sandbox-e2e.ts
 *
 * 1. Noah's hosted KYB (or KYC) for the vault's customer: the script prints Noah's page; in the
 *    sandbox, complete it with Noah's test documents, then run the script again.
 * 2. Once approved: the IBAN into WALLET (EURC_TEST on Base Sepolia), a simulated SEPA transfer of
 *    25 EUR, and the transfer as Noah reports it until it settles.
 * 3. The payout rails as the account sees them (limits, delay, rate, fee on 100).
 *
 * The payout itself is the vault's and the bank signer's: `bank-signer/scripts/sandbox-twice.mjs`
 * pays each rail twice from the enclave's code against the same sandbox.
 * The sandbox business must run Noah's Standard model (`POST /sandbox/verification-model`): with
 * STANDARD=1 the script switches it first. Customers made before keep their model.
 */
import { NoahClient } from "../src/bank/noah.js";
import { AccountBank } from "../src/public-api/bank.js";

const { NOAH_API_KEY, VAULT, WALLET, HOLDER = "business", STANDARD } = process.env;
if (!NOAH_API_KEY || !VAULT || !WALLET) throw new Error("usage: see the header");
const apiUrl = process.env.NOAH_API_URL ?? "https://api.sandbox.noah.com/v1";
if (!new URL(apiUrl).hostname.includes("sandbox")) throw new Error("the sandbox only");
const noah = new NoahClient({ apiUrl, apiKey: NOAH_API_KEY });

if (STANDARD === "1") {
  const answer = await fetch(`${apiUrl}/sandbox/verification-model`, { method: "POST", headers: { "X-Api-Key": NOAH_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ VerificationModel: "Standard" }) });
  console.log(`verification model: HTTP ${answer.status}`);
}

const rows: Array<Record<string, unknown>> = [];
const db = {
  bankAccount: {
    findFirst: async ({ where }: { where: { provider: string } }) => rows.find((row) => row.provider === where.provider) ?? null,
    findMany: async ({ where }: { where: { provider: { in: string[] } } }) => rows.filter((row) => where.provider.in.includes(String(row.provider))),
    create: async ({ data }: { data: Record<string, unknown> }) => (rows.push(data), data),
  },
};
const bank = new AccountBank({
  db: db as never,
  noah,
  signer: null,
  consoleOrigin: "https://console.euthyna.io",
  account: async () => ({ vault: VAULT, evm: WALLET, solana: null }),
  view: async <T,>() => null as T,
});

const view = await bank.view("e2e", "e2e");
if (!view.configured) throw new Error("not configured");
console.log(`holder verification: ${view.verification}`);
if (view.verification !== "approved") {
  const session = await bank.startOnboarding("e2e", "e2e", HOLDER === "individual"
    ? { holder: "individual", email: process.env.EMAIL ?? "e2e@example.com" }
    : { holder: "business", company_name: process.env.COMPANY ?? "Euthyna E2E SAS", country: process.env.COUNTRY ?? "FR" });
  console.log(`Noah's hosted onboarding (${HOLDER}): ${session.hosted_url ?? "no page: nothing left to collect"} (verification ${session.verification})`);
  process.exit(0);
}

const opened = await bank.openIban("e2e", "e2e", "base");
if (!opened.configured || !opened.accounts[0]) throw new Error("no IBAN");
console.log(`IBAN ${opened.accounts[0].iban.slice(0, 4)}… settles as ${opened.accounts[0].settles_as} in ${opened.accounts[0].destination}`);
const deposit = await bank.simulateDeposit("e2e", "e2e", "base", "25");
console.log(`simulated transfer ${deposit.deposit_id}`);
for (let attempt = 0; attempt < 40; attempt += 1) {
  const now = await bank.view("e2e", "e2e");
  const transfer = now.configured ? now.transfers[0] : undefined;
  if (transfer) console.log(`transfer ${transfer.status}: ${transfer.amount} ${transfer.currency} ${transfer.explorer ?? ""}`);
  if (transfer?.status === "Settled" || transfer?.status === "Failed") break;
  await new Promise((resolve) => setTimeout(resolve, 15_000));
}
for (const rail of await bank.rails("e2e", "e2e")) {
  console.log(`${rail.id}: ${rail.channel_id ? `min ${rail.minimum} max ${rail.maximum}, ${rail.seconds}s, rate ${rail.rate}, fee on 100 ${rail.fee_per_100}` : "not offered"}`);
}
