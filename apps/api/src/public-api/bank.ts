import { createHash } from "node:crypto";
import type { PrismaClient } from "@euthyna/db";
import { type BankConfig, type RuleChange } from "@euthyna/core/roles";

import { BASE_PROFILE as BASE_SEPOLIA } from "../evm-chains.js";
import { z } from "zod";

import { type NoahBusiness, type NoahClient, NoahError, type NoahIndividual } from "../bank/noah.js";
import { ApiError } from "./errors.js";

/**
 * An account's bank account at Noah (docs.noah.com), the regulated partner that holds the fiat:
 *
 * - Noah runs the KYC (a person) or the KYB (a company) in its own hosted session: Euthyna sends
 *   only an e-mail or a company name to prefill it, and reads back the verification status.
 * - Once approved, an IBAN whose euros settle as EURC in the account's own wallet, on Base or on
 *   Solana. The address is read from the account's vault, never taken from a request.
 * - Paying a bank account: the owners vote a payee sealed in their browser (the IBAN never
 *   reaches this server nor the chain) and a role's euro budget; an agent then asks the vault,
 *   which asks the bank signer enclave for the partner's single-use deposit address and sends the
 *   EURC there. No agent ever names an address.
 */

/** The partner's customer of a vault: the bank signer derives it the same way (bank-signer/src/main.rs). */
export const customerIdOf = (vaultAccountId: string) => `eut-${createHash("sha256").update(vaultAccountId).digest("hex").slice(0, 38)}`;

/** Where euros settle, per rail. Sandbox: Noah's test euro; production: EURC. */
const RAILS = {
  base: { sandbox: { network: "BaseTestSepolia", crypto: "EURC_TEST", chainId: 84532 }, production: { network: "Base", crypto: "EURC", chainId: 8453 } },
  solana: { sandbox: { network: "SolanaDevnet", crypto: "EURC_TEST", chainId: 0 }, production: { network: "Solana", crypto: "EURC", chainId: 0 } },
} as const;
export type Rail = keyof typeof RAILS;
const RAIL_EXPLORER = {
  base: { sandbox: "https://sepolia.basescan.org/tx/", production: "https://basescan.org/tx/" },
  solana: { sandbox: (tx: string) => `https://explorer.solana.com/tx/${tx}?cluster=devnet`, production: (tx: string) => `https://explorer.solana.com/tx/${tx}` },
} as const;

/**
 * One row per account and rail. The table keeps one row per organization and provider, so the
 * provider names the account too: `noah:<account id>` (Base), `noah-solana:<account id>`.
 */
const providerOf = (accountId: string, rail: Rail) => `${rail === "base" ? "noah" : "noah-solana"}:${accountId}`;

/** The transfer's gas on Base, within the vault's gas policy (as the earlier console set it). */
const BANK_TRANSFER_GAS = { gas_limit: "120000", max_fee_per_gas: "500000000", max_priority_fee_per_gas: "10000000" };

export type BankSigner = { outlayerId: string; signerUrl: string; signerHash: string; secretsOwner: string; secretsProfile: string; boxKey: string; project?: string | undefined };

export type BankAccountDeps = {
  db: PrismaClient;
  noah: NoahClient | null;
  signer: BankSigner | null;
  /** The account's vault and its wallets, read from the vault (never from the request). */
  account: (organizationId: string, accountId: string) => Promise<{ vault: string; evm: string | null; solana: string | null } | null>;
  view: <T>(account: string, method: string, args?: Record<string, unknown>) => Promise<T>;
  /** Where the person comes back to after Noah's hosted session. */
  consoleOrigin: string;
  /**
   * `hosted` (default): Noah's own KYC/KYB page. `reliance`, sandbox only: the holder is created
   * verified from fictitious data (`sandboxHolder`), never a person's own.
   */
  verification?: "hosted" | "reliance";
};

/**
 * The fictitious holder of a sandbox account under the reliance model: test data derived from the
 * customer id, never a real person's or company's. Noah's sandbox verifies it at once.
 */
export function sandboxHolder(customerId: string, holder: "individual" | "business"): { individual: NoahIndividual } | { business: NoahBusiness } {
  const tag = customerId.slice(4, 12).toUpperCase();
  const address = { street: "1 Rue du Bac a Sable", city: "Nantes", postCode: "44000", state: "Loire-Atlantique", country: "FR" };
  return holder === "individual"
    ? { individual: { firstName: "Sandbox", lastName: `Tester ${tag}`, dateOfBirth: "1990-01-01", nationality: "FR", idNumber: `SANDBOX${tag}`, idType: "NationalIDCard", ...address } }
    : { business: { registeredName: `Sandbox Test Company ${tag}`, registrationNumber: `SANDBOX-${tag}`, entityType: "LimitedLiabilityCompany", incorporationDate: "2020-01-01", taxId: `SANDBOX-TAX-${tag}`, ...address } };
}

export const onboardingSchema = z.strictObject({
  holder: z.enum(["individual", "business"]),
  email: z.string().email().max(160).optional(),
  company_name: z.string().trim().min(1).max(120).optional(),
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
});

export const beneficiarySchema = z.strictObject({
  label: z.string().trim().min(1).max(32).regex(/^[ -~]+$/, "printable ASCII"),
  commitment: z.string().regex(/^[0-9a-fA-F]{64}$/),
  sealed_for_signer: z.string().min(16).max(2048).regex(/^[A-Za-z0-9+/=]+$/),
  sealed_for_members: z.string().min(16).max(8192).regex(/^[A-Za-z0-9+/=]+$/),
});

type SealedBeneficiary = { id: number; label: string; commitment: string; sealed_for_members: string };
type BankPayout = {
  op_id: number[];
  created_at_ns: string;
  member: string;
  role: string;
  beneficiary_id: number;
  beneficiary_label: string;
  amount: string;
  fiat_amount: string | null;
  reference: string;
  state: string;
  error: string | null;
};

const hex = (bytes: number[]) => `0x${Buffer.from(bytes).toString("hex")}`;
const IBAN_LIKE = /[A-Z]{2}\d{2}[A-Z0-9]{11,30}/i;

export class AccountBank {
  constructor(private readonly deps: BankAccountDeps) {
    if (deps.verification === "reliance" && deps.noah && !deps.noah.sandbox) throw new Error("The reliance verification is for Noah's sandbox only");
  }

  private reliance(): boolean {
    return this.deps.verification === "reliance" && this.noah().sandbox;
  }

  private noah(): NoahClient {
    if (!this.deps.noah) throw new ApiError(404, "not_found", "No bank partner is configured on this server");
    return this.deps.noah;
  }

  private async accountOf(organizationId: string, accountId: string) {
    const account = await this.deps.account(organizationId, accountId);
    if (!account) throw new ApiError(404, "not_found", "No such account");
    return account;
  }

  private mode() {
    return this.noah().sandbox ? "sandbox" as const : "production" as const;
  }

  /** Noah's verification of the account's holder: none until a session was started. */
  private async verification(customerId: string): Promise<"none" | "pending" | "approved" | "declined"> {
    try {
      const customer = await this.noah().customer(customerId);
      const status = customer.Verifications?.Status;
      return status === "Approved" ? "approved" : status === "Declined" ? "declined" : "pending";
    } catch (error) {
      if (error instanceof NoahError && error.status === 404) return "none";
      throw error;
    }
  }

  async view(organizationId: string, accountId: string) {
    if (!this.deps.noah) return { configured: false as const };
    const account = await this.accountOf(organizationId, accountId);
    const customerId = customerIdOf(account.vault);
    const mode = this.mode();
    const [verification, rows] = await Promise.all([
      this.verification(customerId).catch(() => "pending" as const),
      this.deps.db.bankAccount.findMany({ where: { organizationId, provider: { in: [providerOf(accountId, "base"), providerOf(accountId, "solana")] } } }),
    ]);
    const ibans = rows.map((row) => ({
      rail: row.provider.startsWith("noah-solana") ? "solana" as const : "base" as const,
      iban: row.iban,
      bic: row.bic,
      bank_name: row.bankName,
      holder: row.accountHolder,
      currency: row.fiatCurrency,
      settles_as: row.cryptoCurrency,
      network: row.network,
      destination: row.destinationAddress,
    }));
    const items = rows.length ? (await this.noah().transactions(customerId).catch(() => ({ Items: [] }))).Items ?? [] : [];
    const transfers = items.map((item) => {
      const solana = /^Solana/.test(item.Network ?? "");
      const tx = item.PublicID && (solana ? /^[1-9A-HJ-NP-Za-km-z]{64,90}$/ : /^0x[0-9a-fA-F]{64}$/).test(item.PublicID) ? item.PublicID : null;
      return {
        id: item.ID,
        created: item.Created,
        status: item.Status,
        direction: item.Direction === "Out" ? "out" as const : "in" as const,
        amount: item.Amount,
        currency: item.CryptoCurrency,
        network: item.Network,
        tx,
        explorer: tx ? (solana ? RAIL_EXPLORER.solana[mode](tx) : `${RAIL_EXPLORER.base[mode]}${tx}`) : null,
      };
    });
    return {
      configured: true as const,
      sandbox: mode === "sandbox",
      verification,
      verification_mode: this.reliance() ? "simulated" as const : "hosted" as const,
      accounts: ibans,
      transfers,
      payouts: await this.payouts(account.vault, customerId),
    };
  }

  /** What the vault holds for bank payouts: its settings, the sealed payees, each role's euro budget. */
  private async payouts(vault: string, customerId: string) {
    const config = await this.deps.view<BankConfig | null>(vault, "get_bank_config").catch(() => undefined);
    if (config === undefined) return { supported: false as const };
    const [beneficiaries, count, boxKey] = await Promise.all([
      this.deps.view<SealedBeneficiary[]>(vault, "list_bank_beneficiaries").catch(() => [] as SealedBeneficiary[]),
      this.deps.view<number>(vault, "count_bank_payouts").catch(() => 0),
      this.deps.view<string | null>(vault, "get_bank_box_key").catch(() => null),
    ]);
    const history = count ? await this.deps.view<BankPayout[]>(vault, "list_bank_payouts", { from_index: Math.max(0, count - 50), limit: 50 }).catch(() => []) : [];
    return {
      supported: true as const,
      enabled: Boolean(config && config.customer_id === customerId),
      // The enclave version the vault runs, and whether it is the one this server deploys.
      signer_current: config && this.deps.signer ? config.signer_hash === this.deps.signer.signerHash : null,
      box_key: boxKey,
      beneficiaries: beneficiaries.map((entry) => ({ id: entry.id, label: entry.label, commitment: entry.commitment, sealed_for_members: entry.sealed_for_members })),
      history: [...history].reverse().map((payout) => ({
        op_id: hex(payout.op_id),
        at: new Date(Number(BigInt(payout.created_at_ns) / 1_000_000n)).toISOString(),
        member: payout.member,
        role: payout.role,
        beneficiary: { id: payout.beneficiary_id, label: payout.beneficiary_label },
        amount: payout.amount,
        fiat_amount: payout.fiat_amount,
        reference: payout.reference,
        state: payout.state,
        error: payout.error,
      })),
    };
  }

  /**
   * Starts Noah's hosted KYC (a person) or KYB (a company) for the account's holder: Noah collects
   * the documents, Euthyna only prefills an e-mail or a company name.
   */
  async startOnboarding(organizationId: string, accountId: string, input: z.output<typeof onboardingSchema>): Promise<{ hosted_url: string | null; verification: string }> {
    const account = await this.accountOf(organizationId, accountId);
    const customerId = customerIdOf(account.vault);
    const noah = this.noah();
    if (this.reliance()) {
      // Sandbox: fictitious test data, verified at once; nothing the person typed is sent.
      const holder = sandboxHolder(customerId, input.holder);
      try {
        await ("individual" in holder ? noah.upsertIndividual(customerId, holder.individual) : noah.upsertBusiness(customerId, holder.business));
      } catch (error) {
        if (error instanceof NoahError) throw new ApiError(error.status >= 500 ? 502 : 400, "partner_refused", error.message);
        throw error;
      }
      return { hosted_url: null, verification: await this.verification(customerId) };
    }
    if (input.holder === "individual" ? !input.email : !(input.company_name && input.country)) {
      throw new ApiError(400, "invalid_request", "individual: email; business: company_name and country");
    }
    try {
      await noah.prefill(customerId, input.holder === "individual"
        ? { Type: "IndividualCustomerPrefill", Email: input.email! }
        : { Type: "BusinessCustomerPrefill", CompanyName: input.company_name!, RegistrationCountry: input.country! });
      const session = await noah.onboarding(customerId, { returnUrl: `${this.deps.consoleOrigin.replace(/\/$/, "")}/accounts/${encodeURIComponent(accountId)}?bank=done`, fiat: ["EUR"], customerType: input.holder === "individual" ? "Individual" : "Business" });
      return { hosted_url: session.HostedURL ?? null, verification: await this.verification(customerId) };
    } catch (error) {
      if (error instanceof NoahError) throw new ApiError(error.status >= 500 ? 502 : 400, "partner_refused", error.message);
      throw error;
    }
  }

  /** The IBAN of a rail, once Noah approved the holder. Its euros settle only in the account's wallet. */
  async openIban(organizationId: string, accountId: string, rail: Rail) {
    const account = await this.accountOf(organizationId, accountId);
    const customerId = customerIdOf(account.vault);
    const provider = providerOf(accountId, rail);
    if (await this.deps.db.bankAccount.findFirst({ where: { organizationId, provider } })) return this.view(organizationId, accountId);
    if ((await this.verification(customerId)) !== "approved") throw new ApiError(409, "verification_pending", "Noah has not approved this account's holder yet");
    const address = rail === "base" ? account.evm : account.solana;
    if (!address) throw new ApiError(409, "wallet_missing", rail === "base" ? "Request this account's EVM wallet first: euros settle into it" : "Request this account's Solana wallet first: euros settle into it");
    const settlement = RAILS[rail][this.mode()];
    try {
      const created = await this.noah().bankDepositToAddress({ customerId, cryptoCurrency: settlement.crypto, network: settlement.network, address });
      const same = rail === "base" ? created.DestinationAddress.Address.toLowerCase() === address.toLowerCase() : created.DestinationAddress.Address === address;
      if (!same) throw new ApiError(502, "destination_mismatch", "The partner returned another settlement address; nothing was saved");
      await this.deps.db.bankAccount.create({
        data: {
          organizationId,
          provider,
          sandbox: this.noah().sandbox,
          customerId,
          virtualAccountId: created.VirtualAccountID,
          paymentMethodId: created.PaymentMethodID,
          iban: created.AccountNumber,
          bic: created.BankCode,
          bankName: created.BankName,
          accountHolder: created.AccountHolderName,
          fiatCurrency: "EUR",
          cryptoCurrency: created.CryptoCurrency,
          network: created.Network,
          destinationAddress: address,
          chainId: settlement.chainId,
        },
      });
    } catch (error) {
      if (error instanceof NoahError) throw new ApiError(error.status >= 500 ? 502 : 400, "partner_refused", error.message);
      throw error;
    }
    return this.view(organizationId, accountId);
  }

  /**
   * The partner's payout rails from this account's euros: limits, delay, rate, and the fee Noah
   * prices for 100 units of the rail's currency. With the account's customer once it exists, so
   * only rails it may use are offered.
   */
  async rails(organizationId: string, accountId: string): Promise<Array<{ id: string; country: string; currency: string; method: string; channel_id: string | null; minimum: string | null; maximum: string | null; seconds: number | null; rate: string | null; fee_per_100: string | null }>> {
    const account = await this.accountOf(organizationId, accountId);
    const noah = this.noah();
    const customerId = customerIdOf(account.vault);
    const customer = (await this.verification(customerId).catch(() => "none")) === "approved" ? { customerId } : {};
    const crypto = noah.sandbox ? "EURC_TEST" : "EURC";
    const wanted = [["sepa", "FR", "EUR", "BankSepa"], ["ach", "US", "USD", "BankAch"], ["uk", "GB", "GBP", "BankLocal"], ["pix", "BR", "BRL", "IdentifierPix"]] as const;
    return Promise.all(wanted.map(async ([id, country, currency, method]) => {
      const channel = (await noah.sellChannels({ country, fiatCurrency: currency, cryptoCurrency: crypto, fiatAmount: "100", ...customer }).catch(() => ({ Items: [] }))).Items?.find((item) => item.PaymentMethodType === method);
      return { id, country, currency, method, channel_id: channel?.ID ?? null, minimum: channel?.Limits?.MinLimit ?? null, maximum: channel?.Limits?.MaxLimit ?? null, seconds: channel?.ProcessingSeconds ?? null, rate: channel?.Rate ?? null, fee_per_100: channel?.Calculated?.TotalFee ?? null };
    }));
  }

  /**
   * The owners' rule changes that turn bank payouts on: the vault runs the bank signer this server
   * deploys, for this account's customer at the partner, settling from its Base wallet.
   */
  async enableChanges(organizationId: string, accountId: string): Promise<RuleChange[]> {
    const signer = this.deps.signer;
    if (!signer) throw new ApiError(404, "not_found", "No bank signer is deployed for this server");
    const account = await this.accountOf(organizationId, accountId);
    const row = await this.deps.db.bankAccount.findFirst({ where: { organizationId, provider: providerOf(accountId, "base") } });
    if (!row) throw new ApiError(409, "bank_account_missing", "Open this account's euro IBAN on Base first: payouts leave from that wallet");
    const token = BASE_SEPOLIA.tokens.find((item) => item.symbol === "EURC");
    if (!token || row.chainId !== BASE_SEPOLIA.chainId) throw new ApiError(409, "no_euro_token", "No euro token for this chain on this server");
    const config: BankConfig = {
      outlayer_id: signer.outlayerId,
      signer_url: signer.signerUrl,
      signer_hash: signer.signerHash,
      secrets_owner: signer.secretsOwner,
      secrets_profile: signer.secretsProfile,
      customer_id: customerIdOf(account.vault),
      network: row.network,
      crypto: row.cryptoCurrency,
      chain_id: row.chainId,
      token: Array.from(Buffer.from(token.address.slice(2), "hex")),
      decimals: token.decimals,
      ...BANK_TRANSFER_GAS,
    };
    return [
      { SetBankConfig: { config } },
      { SetBankBoxKey: { key: signer.boxKey } },
      ...(signer.project ? [{ SetBankSignerSource: { project: signer.project, follow: true } } as RuleChange] : []),
    ] as RuleChange[];
  }

  /** A payee's bank destination, sealed in the owner's browser: only its commitment and envelopes come here. */
  beneficiaryChanges(input: z.output<typeof beneficiarySchema>): RuleChange[] {
    if (IBAN_LIKE.test(input.label.replace(/\s+/g, ""))) throw new ApiError(400, "invalid_request", "label: it is public, never an IBAN");
    return [{ AddSealedBankBeneficiary: { label: input.label, commitment: input.commitment.toLowerCase(), sealed_for_signer: input.sealed_for_signer, sealed_for_members: input.sealed_for_members } }] as RuleChange[];
  }

  /** Sandbox only: a SEPA transfer arrives on the account's IBAN. */
  async simulateDeposit(organizationId: string, accountId: string, rail: Rail, amount: string): Promise<{ deposit_id: string }> {
    const row = await this.deps.db.bankAccount.findFirst({ where: { organizationId, provider: providerOf(accountId, rail) } });
    if (!row) throw new ApiError(404, "not_found", "This account has no IBAN on that rail");
    if (!row.sandbox || !this.noah().sandbox) throw new ApiError(400, "invalid_request", "Transfers are simulated only in the partner's sandbox");
    try {
      const result = await this.noah().simulateDeposit(row.paymentMethodId, amount);
      return { deposit_id: result.FiatDepositID };
    } catch (error) {
      if (error instanceof NoahError) throw new ApiError(error.status >= 500 ? 502 : 400, "partner_refused", error.message);
      throw error;
    }
  }
}
