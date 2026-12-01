/**
 * A kit as a guided form: what its roles will let an agent do, in words, with a budget typed as an
 * amount and a period, and the roles it creates read back as sentences before anything is proposed.
 * No JSON and no network ids: the API's kit parameters are built here from the form.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";

import { consoleApi, proposed, type Account, type Kit } from "../api.js";
import { Button, Card, ErrorLine, Field, networkName } from "../ui.js";

export const PERIODS = [
  { days: 1, words: "every day" },
  { days: 7, words: "every week" },
  { days: 30, words: "every 30 days" },
] as const;

/** An amount people type ("12.5") in a token's base units, or null when it is not a positive amount. */
export function toBaseUnits(text: string, decimals: number): string | null {
  const value = text.trim();
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".") as [string, string?];
  if (fraction.length > decimals) return null;
  const units = BigInt(whole + fraction.padEnd(decimals, "0"));
  return units > 0n ? units.toString() : null;
}

export type Budget = { amount: string; days: number };
const periodWords = (days: number) => PERIODS.find((period) => period.days === days)?.words ?? `every ${days} days`;

export type PaymentsForm = { token: "USDC" | "EURC"; budget: Budget; solana: Array<{ address: string; label: string }> };
export type DefiForm = { swap: Budget | null; wrap: Budget | null; yield: Budget | null };

/** The API's parameters for the payments kit (`payments` in GET /v1/kits). */
export function paymentsParameters(form: PaymentsForm): Record<string, unknown> | null {
  const amount = toBaseUnits(form.budget.amount, 6);
  if (!amount) return null;
  return {
    token: form.token,
    budget: { amount, period_seconds: form.budget.days * 86_400 },
    solana_recipients: form.solana.filter((recipient) => recipient.address.trim()).map((recipient) => ({ address: recipient.address.trim(), label: recipient.label.trim() || "Solana payee" })),
  };
}

const DEFI_UNITS = { swap: { token: "USDC", decimals: 6 }, wrap: { token: "ETH", decimals: 18 }, yield: { token: "WETH", decimals: 18 } } as const;

/** The API's parameters for the DeFi kit (`defi`), from the parts ticked. */
export function defiParameters(form: DefiForm): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const part of ["swap", "wrap", "yield"] as const) {
    const budget = form[part];
    if (!budget) continue;
    const amount = toBaseUnits(budget.amount, DEFI_UNITS[part].decimals);
    if (!amount) return null;
    out[part] = { budget: { amount, period_seconds: budget.days * 86_400 } };
  }
  return Object.keys(out).length ? out : null;
}

/** What the kit will create, in sentences: one per role. */
export function kitPreview(kitId: string, prefix: string, form: PaymentsForm | DefiForm, payees: string[]): string[] {
  if (kitId === "payments") {
    const payments = form as PaymentsForm;
    const budget = `${payments.budget.amount || "…"} ${payments.token} ${periodWords(payments.budget.days)}`;
    const lines = [
      `${prefix}-base: pays the account's payees on Base${payees.length ? ` (${payees.join(", ")})` : " (none yet: add them under Payees)"}, up to ${budget}.`,
    ];
    const solana = payments.solana.filter((recipient) => recipient.address.trim());
    if (solana.length) lines.push(`${prefix}-solana: pays ${solana.map((recipient) => recipient.label.trim() || "a Solana wallet").join(", ")} on Solana, up to ${budget}.`);
    return lines;
  }
  const defi = form as DefiForm;
  const lines: string[] = [];
  if (defi.swap) lines.push(`${prefix}-swap: swaps USDC for WETH on Uniswap, up to ${defi.swap.amount || "…"} USDC ${periodWords(defi.swap.days)}; what it buys comes back to the account.`);
  if (defi.wrap) lines.push(`${prefix}-wrap: wraps ETH into WETH and back, up to ${defi.wrap.amount || "…"} ETH ${periodWords(defi.wrap.days)}.`);
  if (defi.yield) lines.push(`${prefix}-yield: lends WETH on Aave, up to ${defi.yield.amount || "…"} WETH ${periodWords(defi.yield.days)}, and withdraws it to the account only.`);
  return lines;
}

function BudgetFields({ label, unit, value, onChange }: { label: string; unit: string; value: Budget; onChange: (budget: Budget) => void }) {
  return (
    <div className="kl-fields">
      <Field label={`${label} (${unit})`}>
        <input inputMode="decimal" value={value.amount} onChange={(event) => onChange({ ...value, amount: event.target.value })} placeholder="100" />
      </Field>
      <Field label="Refills">
        <select value={value.days} onChange={(event) => onChange({ ...value, days: Number(event.target.value) })}>
          {PERIODS.map((period) => <option key={period.days} value={period.days}>{period.words}</option>)}
        </select>
      </Field>
    </div>
  );
}

const KIT_PLAIN: Record<string, string> = {
  payments: "Lets an agent pay the account's suppliers, within a budget.",
  defi: "Lets an agent put the account's idle money to work, everything coming back to the account.",
};

export function KitCard({ account, kit }: { account: Account; kit: Kit }) {
  const queryClient = useQueryClient();
  const payees = useQuery({ queryKey: ["c-payees", account.id], queryFn: () => consoleApi.payees(account.id), enabled: kit.id === "payments" });
  const [prefix, setPrefix] = useState(kit.id);
  const [payments, setPayments] = useState<PaymentsForm>({ token: "USDC", budget: { amount: "100", days: 7 }, solana: [] });
  const [defi, setDefi] = useState<DefiForm>({ swap: { amount: "100", days: 7 }, wrap: null, yield: null });
  const known = kit.id === "payments" || kit.id === "defi";
  const parameters = kit.id === "payments" ? paymentsParameters(payments) : kit.id === "defi" ? defiParameters(defi) : null;
  const validPrefix = /^[a-z0-9_-]{1,32}$/.test(prefix);
  const apply = useMutation({
    mutationFn: () => consoleApi.applyKit(account.id, kit.id, prefix, parameters!),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-actions", account.id] }),
  });
  const payeeNames = (payees.data?.data ?? []).map((payee) => payee.label);
  const preview = known ? kitPreview(kit.id, prefix || kit.id, kit.id === "payments" ? payments : defi, payeeNames) : [];
  const toggle = (part: keyof DefiForm) => setDefi((current) => ({ ...current, [part]: current[part] ? null : { amount: "1", days: 7 } }));
  return (
    <Card title={kit.name} meta={kit.networks.map(networkName).join(" · ")}>
      <div className="kl-card-body">
        <span>{KIT_PLAIN[kit.id] ?? kit.description}</span>
        {!known ? (
          <span className="kl-small kl-muted">This kit is set through the API for now.</span>
        ) : kit.id === "payments" ? (
          <>
            <Field label="Token">
              <select value={payments.token} onChange={(event) => setPayments({ ...payments, token: event.target.value as PaymentsForm["token"] })}>
                <option value="USDC">USDC (dollar)</option>
                <option value="EURC">EURC (euro)</option>
              </select>
            </Field>
            <BudgetFields label="Budget" unit={payments.token} value={payments.budget} onChange={(budget) => setPayments({ ...payments, budget })} />
            <span className="kl-small">
              {`On Base it pays the account's payees: ${payeeNames.length ? payeeNames.join(", ") : "none yet"}. `}
              <Link to="/authority/payees">Manage payees</Link>
            </span>
            <span className="kl-label">Solana payees (optional)</span>
            {payments.solana.map((recipient, index) => (
              <div key={index} className="kl-fields">
                <Field label="Name"><input value={recipient.label} onChange={(event) => setPayments({ ...payments, solana: payments.solana.map((item, at) => (at === index ? { ...item, label: event.target.value } : item)) })} /></Field>
                <Field label="Solana address"><input value={recipient.address} spellCheck={false} onChange={(event) => setPayments({ ...payments, solana: payments.solana.map((item, at) => (at === index ? { ...item, address: event.target.value } : item)) })} /></Field>
              </div>
            ))}
            <span className="kl-row">
              <Button size="small" onClick={() => setPayments({ ...payments, solana: [...payments.solana, { address: "", label: "" }] })}>Add a Solana payee</Button>
            </span>
          </>
        ) : (
          <>
            {(["swap", "wrap", "yield"] as const).map((part) => (
              <div key={part} className="kl-stack" style={{ gap: 8 }}>
                <label className="kl-row" style={{ gap: 8 }}>
                  <input type="checkbox" checked={Boolean(defi[part])} onChange={() => toggle(part)} />
                  <span>{part === "swap" ? "Swap USDC for WETH (Uniswap)" : part === "wrap" ? "Wrap and unwrap ETH" : "Lend WETH on Aave"}</span>
                </label>
                {defi[part] ? <BudgetFields label="Up to" unit={DEFI_UNITS[part].token} value={defi[part]!} onChange={(budget) => setDefi({ ...defi, [part]: budget })} /> : null}
              </div>
            ))}
          </>
        )}
        {known ? (
          <>
            <Field label="Role names start with" hint="Optional: the roles are named after it.">
              <input value={prefix} onChange={(event) => setPrefix(event.target.value.toLowerCase())} maxLength={32} />
            </Field>
            <div className="kl-preview" aria-label="What this kit creates">
              <span className="kl-label">What it creates</span>
              {preview.length ? preview.map((line) => <span key={line} className="kl-small">{line}</span>) : <span className="kl-small kl-muted">Tick at least one thing the agent may do.</span>}
            </div>
            <span className="kl-row">
              <Button size="small" variant="primary" disabled={apply.isPending || !parameters || !validPrefix} onClick={() => apply.mutate()}>
                Propose this kit
              </Button>
              {!parameters ? <span className="kl-small kl-muted">Enter a budget above zero.</span> : !validPrefix ? <span className="kl-small kl-muted">Lowercase letters, digits, - and _ only.</span> : null}
            </span>
          </>
        ) : null}
        <ErrorLine error={apply.error} />
        {apply.data ? <p className="kl-notice">{proposed(apply.data)}</p> : null}
      </div>
    </Card>
  );
}
