import type { PrismaClient } from "@euthyna/db";
import { compileRole, euroPayoutBudgetKey, BASE_SEPOLIA, type RoleBlock, type RuleChange } from "@euthyna/core/roles";
import { describe, expect, it } from "vitest";

import { NoahError, type NoahClient } from "../bank/noah.js";
import { AccountBank, customerIdOf, onboardingSchema, sandboxHolder, type BankAccountDeps } from "./bank.js";
import { ApiError } from "./errors.js";
import { roleBlocksChanges, roleBlocksSchema } from "./role-blocks.js";

const VAULT = "acme.euthyna-accounts.testnet";
const EVM = "0x8b22000000000000000000000000000000009de6";

type Row = Record<string, unknown> & { organizationId: string; provider: string };

function fakeNoah(status: string | null) {
  const calls: Array<[string, unknown]> = [];
  const noah = {
    sandbox: true,
    async customer(id: string) {
      calls.push(["customer", id]);
      if (!status) throw new NoahError(404, "not found");
      return { Verifications: { Status: status } };
    },
    async upsertIndividual(id: string, person: unknown) {
      calls.push(["upsertIndividual", { id, person }]);
      return {};
    },
    async upsertBusiness(id: string, business: unknown) {
      calls.push(["upsertBusiness", { id, business }]);
      return {};
    },
    async prefill(id: string, body: unknown) {
      calls.push(["prefill", { id, body }]);
      return {};
    },
    async onboarding(id: string, input: unknown) {
      calls.push(["onboarding", { id, input }]);
      return { HostedURL: "https://onboarding.sandbox.noah.com/x", OnboardingStatus: "Pending" };
    },
    async bankDepositToAddress(input: { address: string; network: string; cryptoCurrency: string }) {
      calls.push(["bankDepositToAddress", input]);
      return { AccountHolderName: "Acme", AccountNumber: "DE00TEST", BankCode: "BIC", BankName: "Bank", PaymentMethodID: "pm-1", VirtualAccountID: "va-1", CryptoCurrency: input.cryptoCurrency, Network: input.network, DestinationAddress: { Address: input.address } };
    },
    async transactions() {
      return { Items: [{ ID: "t1", PublicID: `0x${"a".repeat(64)}`, Created: "2026-12-01T00:00:00Z", Status: "Settled", Direction: "In", Amount: "10", CryptoCurrency: "EURC_TEST", Network: "BaseTestSepolia" }] };
    },
    async sellChannels() {
      return { Items: [{ ID: "ch-sepa", PaymentMethodType: "BankSepa", Limits: { MinLimit: "1", MaxLimit: "10000" }, ProcessingSeconds: 3600, Rate: "1", Calculated: { TotalFee: "0.5" } }] };
    },
    async simulateDeposit(paymentMethodId: string, amount: string) {
      calls.push(["simulateDeposit", { paymentMethodId, amount }]);
      return { FiatDepositID: "dep-1" };
    },
  };
  return { noah: noah as unknown as NoahClient, calls };
}

function fakeDb(rows: Row[] = []) {
  return {
    rows,
    db: {
      bankAccount: {
        async findFirst({ where }: { where: { organizationId: string; provider: string } }) {
          return rows.find((row) => row.organizationId === where.organizationId && row.provider === where.provider) ?? null;
        },
        async findMany({ where }: { where: { organizationId: string; provider: { in: string[] } } }) {
          return rows.filter((row) => row.organizationId === where.organizationId && where.provider.in.includes(row.provider));
        },
        async create({ data }: { data: Row }) {
          rows.push(data);
          return data;
        },
      },
    } as unknown as PrismaClient,
  };
}

function bank(status: string | null, overrides: Partial<BankAccountDeps> = {}, rows: Row[] = []) {
  const { noah, calls } = fakeNoah(status);
  const store = fakeDb(rows);
  const views: Record<string, unknown> = { get_bank_config: null, list_bank_beneficiaries: [], count_bank_payouts: 0, get_bank_box_key: null };
  const service = new AccountBank({
    db: store.db,
    noah,
    signer: { outlayerId: "outlayer.testnet", signerUrl: "https://test.fastfs.io/x.wasm", signerHash: "9".repeat(64), secretsOwner: "euthyna-bank.testnet", secretsProfile: "noah", boxKey: "b".repeat(64), project: "euthyna-bank.testnet/bank-signer" },
    account: async (organizationId, accountId) => (organizationId === "org" && accountId === "a1" ? { vault: VAULT, evm: EVM, solana: null } : null),
    view: async <T,>(_account: string, method: string) => views[method] as T,
    consoleOrigin: "https://console.euthyna.io/",
    ...overrides,
  });
  return { service, calls, rows: store.rows, views };
}

describe("an account's bank account", () => {
  it("names the partner's customer as the bank signer does", () => {
    expect(customerIdOf(VAULT)).toMatch(/^eut-[0-9a-f]{38}$/);
    expect(customerIdOf(VAULT)).not.toBe(customerIdOf("other.euthyna-accounts.testnet"));
  });

  it("asks a person for an e-mail and a company for its name and country (hosted)", async () => {
    expect(onboardingSchema.safeParse({ holder: "individual", email: "a@b.co" }).success).toBe(true);
    expect(onboardingSchema.safeParse({ holder: "business", company_name: "Acme", country: "fr" }).success).toBe(false);
    const { service, calls } = bank(null);
    await expect(service.startOnboarding("org", "a1", { holder: "individual" })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(service.startOnboarding("org", "a1", { holder: "business", company_name: "Acme" })).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls.filter(([name]) => name === "prefill")).toEqual([]);
  });

  it("sandbox reliance: creates a fictitious holder, verified at once, and sends nothing the person typed", async () => {
    const { service, calls } = bank("Approved", { verification: "reliance" });
    const started = await service.startOnboarding("org", "a1", { holder: "business", company_name: "Real Name SAS", country: "DE" });
    expect(started).toEqual({ hosted_url: null, verification: "approved" });
    const sent = calls.find(([name]) => name === "upsertBusiness")![1] as { id: string; business: Record<string, string> };
    expect(sent.id).toBe(customerIdOf(VAULT));
    expect(sent.business).toEqual((sandboxHolder(customerIdOf(VAULT), "business") as { business: unknown }).business);
    expect(JSON.stringify(sent)).not.toContain("Real Name");
    expect(sent.business.registeredName).toMatch(/^Sandbox Test Company /);
    expect(calls.some(([name]) => name === "prefill" || name === "onboarding")).toBe(false);
    await service.startOnboarding("org", "a1", { holder: "individual" });
    expect((calls.find(([name]) => name === "upsertIndividual")![1] as { person: { firstName: string; idNumber: string } }).person).toMatchObject({ firstName: "Sandbox", idNumber: expect.stringMatching(/^SANDBOX/) });
    expect(await service.view("org", "a1")).toMatchObject({ verification_mode: "simulated" });
  });

  it("keeps Noah's hosted page by default, and refuses reliance outside the sandbox", async () => {
    expect(await bank(null).service.view("org", "a1")).toMatchObject({ verification_mode: "hosted" });
    const { noah } = fakeNoah(null);
    const production = Object.assign(Object.create(noah as object), { sandbox: false }) as NoahClient;
    expect(() => bank(null, { noah: production, verification: "reliance" })).toThrow(/sandbox only/);
  });

  it("starts Noah's hosted KYC for a person, coming back to the account's page", async () => {
    const { service, calls } = bank(null);
    const started = await service.startOnboarding("org", "a1", { holder: "individual", email: "a@b.co" });
    expect(started.hosted_url).toBe("https://onboarding.sandbox.noah.com/x");
    expect(calls.find(([name]) => name === "prefill")![1]).toEqual({ id: customerIdOf(VAULT), body: { Type: "IndividualCustomerPrefill", Email: "a@b.co" } });
    expect(calls.find(([name]) => name === "onboarding")![1]).toEqual({ id: customerIdOf(VAULT), input: { returnUrl: "https://console.euthyna.io/accounts/a1?bank=done", fiat: ["EUR"], customerType: "Individual" } });
  });

  it("starts the KYB for a company", async () => {
    const { service, calls } = bank(null);
    await service.startOnboarding("org", "a1", { holder: "business", company_name: "Acme SAS", country: "FR" });
    expect((calls.find(([name]) => name === "prefill")![1] as { body: unknown }).body).toEqual({ Type: "BusinessCustomerPrefill", CompanyName: "Acme SAS", RegistrationCountry: "FR" });
    expect((calls.find(([name]) => name === "onboarding")![1] as { input: { customerType: string } }).input.customerType).toBe("Business");
  });

  it("refuses an IBAN before Noah approved the holder", async () => {
    const { service } = bank("Pending");
    await expect(service.openIban("org", "a1", "base")).rejects.toMatchObject({ code: "verification_pending" });
  });

  it("opens the IBAN into the account's own Base wallet, and only there", async () => {
    const { service, calls, rows } = bank("Approved");
    const view = await service.openIban("org", "a1", "base");
    expect(calls.find(([name]) => name === "bankDepositToAddress")![1]).toMatchObject({ address: EVM, network: "BaseTestSepolia", cryptoCurrency: "EURC_TEST" });
    expect(rows[0]).toMatchObject({ provider: "noah:a1", iban: "DE00TEST", destinationAddress: EVM, chainId: 84532, customerId: customerIdOf(VAULT) });
    expect(view).toMatchObject({ configured: true, sandbox: true, verification: "approved", accounts: [{ rail: "base", iban: "DE00TEST" }] });
    expect((view as { transfers: unknown[] }).transfers[0]).toMatchObject({ direction: "in", amount: "10", explorer: `https://sepolia.basescan.org/tx/0x${"a".repeat(64)}` });
  });

  it("refuses a Solana IBAN without the account's Solana wallet", async () => {
    const { service } = bank("Approved");
    await expect(service.openIban("org", "a1", "solana")).rejects.toMatchObject({ code: "wallet_missing" });
  });

  it("saves nothing when the partner names another settlement address", async () => {
    const { noah } = fakeNoah("Approved");
    (noah as unknown as { bankDepositToAddress: unknown }).bankDepositToAddress = async () => ({ DestinationAddress: { Address: "0x0000000000000000000000000000000000000bad" } });
    const store = fakeDb();
    const service = new AccountBank({ db: store.db, noah, signer: null, account: async () => ({ vault: VAULT, evm: EVM, solana: null }), view: async <T,>() => null as T, consoleOrigin: "https://c" });
    await expect(service.openIban("org", "a1", "base")).rejects.toMatchObject({ code: "destination_mismatch" });
    expect(store.rows).toEqual([]);
  });

  it("is not found for another organization's account", async () => {
    const { service } = bank("Approved");
    await expect(service.startOnboarding("other", "a1", { holder: "individual", email: "a@b.co" })).rejects.toMatchObject({ status: 404 });
  });

  it("turns payouts on with the bank signer this server deploys, for this vault's customer", async () => {
    const { service } = bank("Approved");
    await expect(service.enableChanges("org", "a1")).rejects.toMatchObject({ code: "bank_account_missing" });
    await service.openIban("org", "a1", "base");
    const changes = await service.enableChanges("org", "a1");
    expect(changes.map((change) => Object.keys(change)[0])).toEqual(["SetBankConfig", "SetBankBoxKey", "SetBankSignerSource"]);
    const config = (changes[0] as { SetBankConfig: { config: Record<string, unknown> } }).SetBankConfig.config;
    expect(config).toMatchObject({ customer_id: customerIdOf(VAULT), secrets_owner: "euthyna-bank.testnet", chain_id: 84532, crypto: "EURC_TEST", decimals: 6 });
  });

  it("takes a sealed payee, never a label that reads like an IBAN", () => {
    const { service } = bank("Approved");
    const sealed = { commitment: "c".repeat(64), sealed_for_signer: "A".repeat(40), sealed_for_members: "B".repeat(40) };
    expect(service.beneficiaryChanges({ label: "Supplier A", ...sealed })).toEqual([{ AddSealedBankBeneficiary: { label: "Supplier A", ...sealed } }]);
    expect(() => service.beneficiaryChanges({ label: "FR7630006000011234567890189", ...sealed })).toThrow(ApiError);
  });

  it("simulates a transfer in the sandbox only", async () => {
    const { service, calls } = bank("Approved");
    await expect(service.simulateDeposit("org", "a1", "base", "10")).rejects.toMatchObject({ status: 404 });
    await service.openIban("org", "a1", "base");
    expect(await service.simulateDeposit("org", "a1", "base", "10")).toEqual({ deposit_id: "dep-1" });
    expect(calls.find(([name]) => name === "simulateDeposit")![1]).toEqual({ paymentMethodId: "pm-1", amount: "10" });
  });

  it("shows the payout rails with their limits, delay, rate and fee", async () => {
    const { service } = bank("Approved");
    const rails = await service.rails("org", "a1");
    expect(rails.find((rail) => rail.id === "sepa")).toEqual({ id: "sepa", country: "FR", currency: "EUR", method: "BankSepa", channel_id: "ch-sepa", minimum: "1", maximum: "10000", seconds: 3600, rate: "1", fee_per_100: "0.5" });
    expect(rails.find((rail) => rail.id === "ach")).toMatchObject({ channel_id: null });
  });

  it("shows the vault's payees and payouts", async () => {
    const { service, views } = bank("Approved");
    views.get_bank_config = { customer_id: customerIdOf(VAULT), signer_hash: "9".repeat(64) };
    views.list_bank_beneficiaries = [{ id: 1, label: "Supplier A", commitment: "c".repeat(64), sealed_for_signer: "x", sealed_for_members: "y" }];
    views.count_bank_payouts = 1;
    views.list_bank_payouts = [{ op_id: [1, 2], created_at_ns: "1764547200000000000", member: "agent.testnet", role: "ap", beneficiary_id: 1, beneficiary_label: "Supplier A", amount: "5000000", fiat_amount: "5.00", reference: "INV-1", state: "Transferring", error: null }];
    const view = await service.view("org", "a1") as { payouts: { enabled: boolean; signer_current: boolean; beneficiaries: unknown[]; history: unknown[] } };
    expect(view.payouts).toMatchObject({ enabled: true, signer_current: true, beneficiaries: [{ id: 1, label: "Supplier A" }], history: [{ op_id: "0x0102", amount: "5000000", state: "Transferring", beneficiary: { id: 1, label: "Supplier A" } }] });
  });
});

describe("the bank payout block", () => {
  const block = { kind: "bank-payout", budget: { amount: "500", periodDays: 30 }, maxPerPayout: "200" } as const;
  const find = (changes: RuleChange[], kind: string) => changes.filter((change) => kind in change);

  it("gives the role a euro budget and a ceiling per payout", () => {
    const changes = roleBlocksChanges("ap", roleBlocksSchema.parse({ blocks: [block] }), "testnet");
    const [budget] = find(changes, "SetAllowance") as Array<{ SetAllowance: { key: number[]; balance: string; period_ns: number } }>;
    expect(budget!.SetAllowance).toMatchObject({ key: euroPayoutBudgetKey("ap"), balance: "500000000", period_ns: 30 * 86_400_000_000_000 });
    expect(find(changes, "SetBankPermission")).toEqual([{ SetBankPermission: { role: "ap", permission: { allowance: euroPayoutBudgetKey("ap"), max_per_payout: "200000000" } } }]);
    // After the role it names.
    expect(changes.findIndex((change) => "SetRole" in change)).toBeLessThan(changes.findIndex((change) => "SetBankPermission" in change));
  });

  it("is refused without a budget, or with a ceiling above it", () => {
    expect(roleBlocksSchema.safeParse({ blocks: [{ kind: "bank-payout", maxPerPayout: "10" }] }).success).toBe(false);
    expect(() => roleBlocksChanges("ap", roleBlocksSchema.parse({ blocks: [{ ...block, maxPerPayout: "501" }] }), "testnet")).toThrow(/at most its budget/);
  });

  it("keeps the other blocks' budget keys, wherever it is placed", () => {
    const payments = { kind: "payments", token: "0x623ef90571256F905B2Fde947dC33098BdD8F4d8", recipients: [{ address: "0x1111111111111111111111111111111111111111", label: "x" }], budget: { amount: "10", periodDays: 30 } } as const;
    const first = roleBlocksChanges("ap", roleBlocksSchema.parse({ blocks: [block, payments] }), "testnet");
    const alone = compileRole({ name: "ap", blocks: [payments as unknown as RoleBlock], members: [] }, BASE_SEPOLIA);
    expect(find(first, "SetAllowance").map((change) => (change as { SetAllowance: { key: number[] } }).SetAllowance.key)).toContainEqual((alone[0] as { SetAllowance: { key: number[] } }).SetAllowance.key);
  });

  it("is removed from a role that no longer pays bank payees", () => {
    const payments = { kind: "wrap", budget: { amount: "1", periodDays: 30 } } as const;
    const changes = roleBlocksChanges("ap", roleBlocksSchema.parse({ blocks: [payments], clear_bank_payout: true }), "testnet");
    expect(find(changes, "SetBankPermission")).toEqual([{ SetBankPermission: { role: "ap", permission: null } }]);
  });

  it("is usable on mainnet: it names no Base Sepolia contract", () => {
    expect(() => roleBlocksChanges("ap", roleBlocksSchema.parse({ blocks: [block] }), "mainnet")).not.toThrow();
  });
});
