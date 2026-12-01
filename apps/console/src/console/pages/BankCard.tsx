/**
 * An account's bank account: Noah (the regulated partner) verifies the holder in its own page,
 * then gives an IBAN whose euros arrive as EURC in the account's own wallet.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { consoleApi, proposed, type Account, type Bank, type BankHolder } from "../api.js";
import { Address, Button, Card, Empty, ErrorLine, Field, Loading, Verdict, when } from "../ui.js";

const VERIFICATION: Record<string, { label: string; kind: "pass" | "deny" | "outline" }> = {
  none: { label: "Not started", kind: "outline" },
  pending: { label: "Being checked by Noah", kind: "outline" },
  approved: { label: "Verified", kind: "pass" },
  declined: { label: "Declined by Noah", kind: "deny" },
};

/** Where the euros of each rail settle, in words. */
export const RAIL_NAMES = { base: "EURC on Base", solana: "EURC on Solana" } as const;

/** Who holds the account: a person (KYC) or a company (KYB). Noah collects the documents itself. */
export function HolderDialog({ onStart, onClose, busy, simulated = false }: { onStart: (holder: BankHolder) => void; onClose: () => void; busy: boolean; simulated?: boolean }) {
  const [kind, setKind] = useState<"individual" | "business" | null>(null);
  const [email, setEmail] = useState("");
  const [company, setCompany] = useState("");
  const [country, setCountry] = useState("FR");
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panel.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="kl kl-dialog" role="presentation" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="kl-dialog-panel" role="dialog" aria-modal="true" aria-labelledby="bank-holder-title" tabIndex={-1} ref={panel}>
        <div className="kl-dialog-head">
          <h2 id="bank-holder-title">Who holds this bank account?</h2>
          <button type="button" className="kl-btn kl-btn-small" onClick={onClose}>Close</button>
        </div>
        <form
          className="kl-card-body kl-stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (kind && simulated) onStart({ holder: kind });
            else if (kind === "individual") onStart({ holder: "individual", email });
            else if (kind === "business") onStart({ holder: "business", company_name: company, country });
          }}
        >
          <fieldset className="kl-stack" style={{ border: 0, padding: 0, margin: 0, gap: 8 }}>
            <legend className="kl-label">Holder</legend>
            <label className="kl-row"><input type="radio" name="holder" checked={kind === "individual"} onChange={() => setKind("individual")} /> <span><strong>Individual</strong><span className="kl-small kl-muted">{" · Noah checks your identity (KYC)"}</span></span></label>
            <label className="kl-row"><input type="radio" name="holder" checked={kind === "business"} onChange={() => setKind("business")} /> <span><strong>Business</strong><span className="kl-small kl-muted">{" · Noah checks the company and its owners (KYB)"}</span></span></label>
          </fieldset>
          {kind === "individual" && !simulated ? (
            <Field label="Your e-mail" hint="Noah writes to it about the checks."><input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required maxLength={160} /></Field>
          ) : null}
          {kind === "business" && !simulated ? (
            <>
              <Field label="Company name"><input value={company} onChange={(event) => setCompany(event.target.value)} required maxLength={120} /></Field>
              <Field label="Country of registration" hint="Two letters, such as FR or DE."><input value={country} onChange={(event) => setCountry(event.target.value.toUpperCase())} required pattern="^[A-Z]{2}$" maxLength={2} /></Field>
            </>
          ) : null}
          {simulated ? (
            <p className="kl-small kl-muted">Sandbox: Noah verifies a fictitious test holder at once. No document and nothing about you is sent.</p>
          ) : (
            <p className="kl-small kl-muted">Noah, the regulated partner that holds the euros, collects the documents in its own page. Euthyna keeps none of them.</p>
          )}
          <span className="kl-row"><Button type="submit" variant="primary" disabled={!kind || busy}>{simulated ? "Simulate verification" : "Continue to Noah"}</Button></span>
        </form>
      </div>
    </div>
  );
}

function hours(seconds: number | null) {
  if (seconds === null) return "—";
  return seconds < 3_600 ? `${Math.round(seconds / 60)} min` : seconds < 86_400 ? `${Math.round(seconds / 3_600)} h` : (() => { const days = Math.round(seconds / 86_400); return `${days} day${days === 1 ? "" : "s"}`; })();
}

export function BankCard({ account, open = (url: string) => window.location.assign(url) }: { account: Account; open?: (url: string) => void }) {
  const queryClient = useQueryClient();
  const bank = useQuery({ queryKey: ["c-bank", account.id], queryFn: () => consoleApi.bank(account.id), retry: false });
  const [choosing, setChoosing] = useState(false);
  const [amount, setAmount] = useState("25");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["c-bank", account.id] });
  const onboarding = useMutation({
    mutationFn: (holder: BankHolder) => consoleApi.startBankOnboarding(account.id, holder),
    onSuccess: (session) => { if (session.hosted_url) open(session.hosted_url); else void refresh(); },
  });
  const iban = useMutation({ mutationFn: (rail: "base" | "solana") => consoleApi.openIban(account.id, rail), onSuccess: () => refresh() });
  const simulate = useMutation({ mutationFn: (rail: "base" | "solana") => consoleApi.simulateBankTransfer(account.id, amount, rail), onSuccess: () => setTimeout(() => void refresh(), 4_000) });
  const payouts = useMutation({ mutationFn: () => consoleApi.enableBankPayouts(account.id), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-actions", account.id] }) });

  if (bank.isLoading) return <Card title="Bank account"><Loading /></Card>;
  const data: Bank | undefined = bank.data;
  if (!data || !data.configured) return <Card title="Bank account"><Empty>No bank partner on this server.</Empty><ErrorLine error={bank.error} /></Card>;
  const verdict = VERIFICATION[data.verification] ?? VERIFICATION.none!;
  const has = (rail: "base" | "solana") => data.accounts.some((item) => item.rail === rail);
  const wallet = (rail: "base" | "solana") => account.wallets.some((item) => (rail === "base" ? item.network.startsWith("eip155:") : item.network.startsWith("solana:")) && item.address);
  return (
    <Card title="Bank account" meta={data.sandbox ? <Verdict kind="outline">Sandbox</Verdict> : undefined}>
      <div className="kl-kv"><span>Holder verified by Noah</span><b className="kl-row"><Verdict kind={verdict.kind}>{verdict.label}</Verdict></b></div>
      {data.verification === "none" || data.verification === "declined" ? (
        <div className="kl-kv"><span>Open a bank account</span><b><Button size="small" variant="primary" onClick={() => setChoosing(true)}>{data.verification_mode === "simulated" ? "Simulate verification" : "Start"}</Button></b></div>
      ) : data.verification === "pending" ? (
        <div className="kl-kv"><span>Noah's checks</span><b className="kl-row"><Button size="small" onClick={() => setChoosing(true)}>Continue at Noah</Button><Button size="small" onClick={() => void refresh()}>Refresh</Button></b></div>
      ) : null}
      {data.accounts.map((item) => (
        <div key={item.rail} className="kl-kv">
          <span className="kl-stack" style={{ gap: 4 }}>
            <span>{`IBAN · ${RAIL_NAMES[item.rail]}`}</span>
            <span className="kl-small kl-muted">{`${item.bank_name} · BIC ${item.bic} · holder ${item.holder}`}</span>
          </span>
          <b className="kl-stack" style={{ gap: 4 }}>
            <span className="kl-code">{item.iban.replace(/(.{4})/g, "$1 ").trim()}</span>
            <span className="kl-small kl-muted">Settles in <Address value={item.destination} /></span>
          </b>
        </div>
      ))}
      {data.verification === "approved" ? (["base", "solana"] as const).filter((rail) => !has(rail)).map((rail) => (
        <div key={rail} className="kl-kv">
          <span>{`IBAN for ${RAIL_NAMES[rail]}`}</span>
          <b>{wallet(rail) ? <Button size="small" disabled={iban.isPending} onClick={() => iban.mutate(rail)}>Get the IBAN</Button> : <span className="kl-small kl-muted">{`Request the account's ${rail === "base" ? "EVM" : "Solana"} wallet first`}</span>}</b>
        </div>
      )) : null}
      {data.sandbox && data.accounts.length ? (
        <form className="kl-kv" onSubmit={(event) => { event.preventDefault(); simulate.mutate(data.accounts[0]!.rail); }}>
          <span>Simulate a transfer in (sandbox)</span>
          <b className="kl-row"><input aria-label="Amount in EUR" value={amount} onChange={(event) => setAmount(event.target.value)} pattern="^\d{1,7}(\.\d{1,2})?$" style={{ width: 90 }} /> EUR <Button size="small" type="submit" disabled={simulate.isPending}>Send</Button></b>
        </form>
      ) : null}
      {data.payouts.supported && data.accounts.some((item) => item.rail === "base") ? (
        <div className="kl-kv">
          <span>Bank payouts by agents</span>
          <b className="kl-row">
            {data.payouts.enabled ? <Verdict kind="pass">On</Verdict> : <Button size="small" disabled={payouts.isPending} onClick={() => payouts.mutate()}>Propose turning them on</Button>}
            {data.payouts.enabled && data.payouts.signer_current === false ? <Verdict kind="outline">A newer bank signer exists</Verdict> : null}
          </b>
        </div>
      ) : null}
      {data.transfers.length ? (
        <div className="kl-scroll">
          <table className="kl-table">
            <thead><tr><th>Date</th><th>Direction</th><th>Amount</th><th>Status</th></tr></thead>
            <tbody>
              {data.transfers.map((transfer) => (
                <tr key={transfer.id}>
                  <td>{when(transfer.created)}</td>
                  <td>{transfer.direction === "in" ? "In" : "Out"}</td>
                  <td>{transfer.explorer ? <a href={transfer.explorer} target="_blank" rel="noreferrer">{`${transfer.amount} ${transfer.currency}`}</a> : `${transfer.amount} ${transfer.currency}`}</td>
                  <td>{transfer.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : data.accounts.length ? <Empty>No transfer yet.</Empty> : null}
      <ErrorLine error={onboarding.error ?? iban.error ?? simulate.error ?? payouts.error ?? bank.error} />
      {payouts.data ? <p className="kl-notice">{proposed(payouts.data)}</p> : null}
      {choosing ? <HolderDialog busy={onboarding.isPending} simulated={data.verification_mode === "simulated"} onClose={() => setChoosing(false)} onStart={(holder) => onboarding.mutate(holder, { onSuccess: () => setChoosing(false) })} /> : null}
    </Card>
  );
}

const RAIL_TITLES: Record<string, string> = { sepa: "SEPA (euro area)", ach: "ACH (United States)", uk: "Faster Payments (UK)", pix: "Pix (Brazil)" };

/** The partner's payout rails from the account's euros: minimum, maximum, delay, rate. */
export function BankRailsCard({ accountId }: { accountId: string }) {
  const rails = useQuery({ queryKey: ["c-bank-rails", accountId], queryFn: () => consoleApi.bankRails(accountId), retry: false, staleTime: 600_000 });
  if (rails.isLoading) return <Loading />;
  if (!rails.data?.data.length) return <ErrorLine error={rails.error} />;
  return (
    <div className="kl-scroll">
      <table className="kl-table">
        <thead><tr><th>Rail</th><th>Currency</th><th>Min · max</th><th>Delay</th><th>Rate (per EURC)</th><th>Fee on 100</th></tr></thead>
        <tbody>
          {rails.data.data.map((rail) => (
            <tr key={rail.id}>
              <td>{RAIL_TITLES[rail.id] ?? rail.method}</td>
              <td>{rail.currency}</td>
              <td>{rail.channel_id ? `${rail.minimum ?? "—"} · ${rail.maximum ?? "—"}` : "Not offered"}</td>
              <td>{hours(rail.seconds)}</td>
              <td>{rail.rate ?? "—"}</td>
              <td>{rail.fee_per_100 ? `${rail.fee_per_100} ${rail.currency}` : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
