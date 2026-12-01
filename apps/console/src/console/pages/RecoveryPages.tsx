/**
 * Recovery by email: a mailbox becomes a guardian of an account by sending one email, and approves a
 * recovery by sending another. The emails go to the recovery address; Euthyna proves them (ZK Email)
 * and the chain decides. The keepers' page lists the DKIM keys the proofs rely on.
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { api } from "../../api.js";
import { consoleApi, type Recovery } from "../api.js";
import { currentSigner, signRequestWith, type SignerKind } from "../identity.js";
import { Button, Card, Empty, ErrorLine, Field, Loading, PageHead, Verdict, duration, short, when } from "../ui.js";
import { findPerson, nameOf } from "../people.js";
import { peopleApi, personTitle, type Person } from "./SettingsPage.js";

const post = <T,>(path: string, body: unknown) => api<T>(path, { method: "POST", body: JSON.stringify(body) });

type Guardian = { kind: "key"; public_key: string } | { kind: "email"; identity: string };
type Draft = { guardians: Guardian[]; threshold: number; delay_seconds: number };
const DAY = 86_400;

/** A mailbox shown as c***@acme.com: kept in this browser only, never sent to Euthyna. */
const MAILBOXES = "euthyna:guardian-mailboxes";
function mailboxes(): Record<string, string> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(MAILBOXES) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}
function rememberMailbox(identity: string, masked: string) {
  try {
    globalThis.localStorage?.setItem(MAILBOXES, JSON.stringify({ ...mailboxes(), [identity.toLowerCase()]: masked }));
  } catch { /* shown as "a mailbox" then */ }
}
export function maskEmail(address: string): string {
  const [local = "", domain = ""] = address.trim().toLowerCase().split("@");
  return `${local.slice(0, 1)}***@${domain}`;
}

/** The person a key or an address belongs to, by their linked wallets (the console's people). */
export function personOf(signer: string, people: Person[]): Person | undefined {
  return findPerson(signer, people) ?? undefined;
}
/** A person's key as a guardian: their EVM or Solana wallet (a NEAR account is not a key). */
function personKey(person: Person): string | null {
  const wallet = person.wallets.find((item) => item.kind === "evm") ?? person.wallets.find((item) => item.kind === "solana");
  return wallet ? `${wallet.kind}:${wallet.kind === "evm" ? wallet.id.toLowerCase() : wallet.id}` : null;
}

export function guardianLabel(guardian: Guardian, people: Person[]): { title: string; sub: string; code: boolean } {
  if (guardian.kind === "email") {
    const masked = mailboxes()[guardian.identity.toLowerCase()];
    return { title: masked ?? "A mailbox", sub: "Email", code: false };
  }
  const person = personOf(guardian.public_key, people);
  if (person) return { title: nameOf(person) ?? personTitle(person).text, sub: "A person of the organization", code: false };
  const kind = guardian.public_key.split(":")[0];
  return { title: short(guardian.public_key, 12), sub: kind === "evm" ? "EVM wallet" : kind === "solana" ? "Solana wallet" : kind === "passkey" ? "Passkey" : "NEAR key", code: true };
}

export function recoverySentence(draft: Pick<Draft, "threshold" | "delay_seconds"> & { count: number }): string {
  return `${draft.threshold} of ${draft.count} guardian${draft.count === 1 ? "" : "s"}, then ${duration(draft.delay_seconds)} during which any owner can cancel.`;
}

/** Owners & recovery › Recovery: who may name new owners if every owner's key is lost. */
export function RecoveryCard({ accountId, recovery, propose, remove, busy }: { accountId: string; recovery: Recovery | undefined; propose: (next: Draft) => void; remove: () => void; busy: boolean }) {
  const people = useQuery({ queryKey: ["people"], queryFn: peopleApi.list, staleTime: 60_000 });
  const current: Guardian[] = recovery?.guardians.map((guardian) => (guardian.kind === "key" ? { kind: "key", public_key: guardian.public_key } : { kind: "email", identity: guardian.identity })) ?? [];
  const [draft, setDraft] = useState<Guardian[] | null>(null);
  const [threshold, setThreshold] = useState<number | null>(null);
  const [days, setDays] = useState<string | null>(null);
  const [adding, setAdding] = useState<null | "person" | "email" | "wallet">(null);
  const list = draft ?? current;
  const need = Math.min(Math.max(1, threshold ?? recovery?.threshold ?? 1), Math.max(1, list.length));
  const delay = Math.round(Number(days ?? String((recovery?.guardians.length ? recovery.delay_seconds : 7 * DAY) / DAY)) * DAY);
  const changed = draft !== null || threshold !== null || days !== null;
  const add = (guardian: Guardian) => {
    const key = guardian.kind === "key" ? guardian.public_key.toLowerCase() : guardian.identity.toLowerCase();
    if (list.some((item) => (item.kind === "key" ? item.public_key.toLowerCase() : item.identity.toLowerCase()) === key)) return;
    setDraft([...list, guardian]);
    setAdding(null);
  };
  const everyone = people.data?.data ?? [];
  return (
    <Card title="Recovery" meta={list.length ? recoverySentence({ threshold: need, delay_seconds: delay, count: list.length }) : "No guardian"}>
      <p className="kl-small kl-muted" style={{ margin: 0, padding: "14px 22px 0" }}>If every owner loses their key, the guardians can name new owners. Guardians are people: never an agent.</p>
      {list.length ? (
        <ul className="kl-rows">
          {list.map((guardian, index) => {
            const label = guardianLabel(guardian, everyone);
            return (
              <li key={index}>
                <span className="kl-text"><strong className={label.code ? "kl-code" : undefined}>{label.title}</strong><span className="kl-sub">{label.sub}</span></span>
                <Button size="small" variant="danger" disabled={busy} onClick={() => setDraft(list.filter((_, at) => at !== index))}>Remove</Button>
              </li>
            );
          })}
        </ul>
      ) : <Empty>No guardian yet.</Empty>}
      <div className="kl-card-body" style={{ borderTop: "1px solid var(--border)", display: "grid", gap: 12 }}>
        {adding === null ? (
          <span className="kl-row"><span className="kl-small">Add a guardian:</span>
            <Button size="small" onClick={() => setAdding("person")}>A person of the organization</Button>
            <Button size="small" onClick={() => setAdding("email")}>An email</Button>
            <Button size="small" onClick={() => setAdding("wallet")}>A wallet address</Button>
          </span>
        ) : null}
        {adding === "person" ? <PickPerson people={everyone} onPick={add} onCancel={() => setAdding(null)} /> : null}
        {adding === "email" ? <EnrollMailbox accountId={accountId} known={list.flatMap((item) => (item.kind === "email" ? [item.identity.toLowerCase()] : []))} onProved={add} onCancel={() => setAdding(null)} /> : null}
        {adding === "wallet" ? <EnterWallet onAdd={add} onCancel={() => setAdding(null)} /> : null}
        {list.length ? (
          <div className="kl-fields">
            <Field label="Guardians needed"><select value={need} onChange={(event) => setThreshold(Number(event.target.value))}>{list.map((_, index) => <option key={index} value={index + 1}>{`${index + 1} of ${list.length}`}</option>)}</select></Field>
            <Field label="Then wait (days)" hint="Any owner can cancel during this time."><input value={days ?? String(delay / DAY)} inputMode="decimal" onChange={(event) => setDays(event.target.value)} /></Field>
          </div>
        ) : null}
        <span className="kl-row">
          {changed && list.length ? <Button size="small" variant="primary" disabled={busy || !(delay > 0)} onClick={() => propose({ guardians: list, threshold: need, delay_seconds: delay })}>Propose this recovery</Button> : null}
          {changed ? <Button size="small" disabled={busy} onClick={() => { setDraft(null); setThreshold(null); setDays(null); }}>Undo</Button> : null}
          {!list.length && current.length ? <Button size="small" variant="danger" disabled={busy} onClick={remove}>Propose no recovery</Button> : null}
        </span>
        {changed ? <span className="kl-small kl-muted">The owners sign the change, as any change of this account.</span> : null}
      </div>
    </Card>
  );
}

function PickPerson({ people, onPick, onCancel }: { people: Person[]; onPick: (guardian: Guardian) => void; onCancel: () => void }) {
  const [chosen, setChosen] = useState("");
  const person = people.find((item) => item.id === chosen);
  const key = person ? personKey(person) : null;
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <Field label="Person" hint="Their key is taken from the wallets linked to them in Settings › People.">
        <select value={chosen} onChange={(event) => setChosen(event.target.value)}>
          <option value="">Choose…</option>
          {people.map((item) => <option key={item.id} value={item.id}>{personTitle(item).text}</option>)}
        </select>
      </Field>
      {person && !key ? <span className="kl-small">{`${personTitle(person).text} has no EVM or Solana wallet linked: link one, or add their wallet address.`}</span> : null}
      <span className="kl-row">
        <Button size="small" variant="primary" disabled={!key} onClick={() => key && onPick({ kind: "key", public_key: key })}>Add</Button>
        <Button size="small" onClick={onCancel}>Cancel</Button>
      </span>
    </div>
  );
}

function EnterWallet({ onAdd, onCancel }: { onAdd: (guardian: Guardian) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const value = text.trim();
  const signer = /^0x[0-9a-fA-F]{40}$/.test(value) ? `evm:${value.toLowerCase()}`
    : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) ? `solana:${value}`
    : /^ed25519:[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(value) ? value
    : /^(evm|solana|passkey):/.test(value) ? value : null;
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <Field label="Wallet address" hint="An EVM address (0x…), a Solana address, or a NEAR public key (ed25519:…). A NEAR account name is not a key.">
        <input value={text} onChange={(event) => setText(event.target.value)} spellCheck={false} placeholder="0x…" />
      </Field>
      <span className="kl-row">
        <Button size="small" variant="primary" disabled={!signer} onClick={() => signer && onAdd({ kind: "key", public_key: signer })}>Add</Button>
        <Button size="small" onClick={onCancel}>Cancel</Button>
      </span>
    </div>
  );
}

/** The proof `latest` when it came after `baseline` (the proof there when the form opened), else null. */
export function freshProof<T extends { proved_at: string }>(latest: T | null, baseline: string | null | undefined): T | null {
  if (!latest || baseline === undefined) return null;
  return baseline === null || Date.parse(latest.proved_at) > Date.parse(baseline) ? latest : null;
}

/** The email a mailbox sends to become a guardian, and following it until it is proved. */
function EnrollMailbox({ accountId, known, onProved, onCancel }: { accountId: string; known: string[]; onProved: (guardian: Guardian) => void; onCancel: () => void }) {
  const [address, setAddress] = useState("");
  const [sent, setSent] = useState(false);
  const status = useQuery({ queryKey: ["c-email-guardian", accountId], queryFn: () => consoleApi.emailGuardian(accountId), refetchInterval: sent ? 10_000 : false, retry: false, gcTime: 0, staleTime: 0 });
  // The proof already there when this was opened is an earlier mailbox's: only a later one is this one.
  const [baseline, setBaseline] = useState<string | null | undefined>(undefined);
  if (baseline === undefined && status.data) setBaseline(status.data.proved?.proved_at ?? null);
  const valid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address.trim());
  const proved = freshProof(sent ? status.data?.proved ?? null : null, baseline);
  const already = proved ? known.includes(proved.identity.toLowerCase()) : false;
  const domainMatches = proved ? address.trim().toLowerCase().endsWith(`@${proved.domain.toLowerCase()}`) : false;
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <ErrorLine error={status.error} />
      <Field label="The guardian's email" hint="Only for showing it here as c***@domain: it stays in this browser and is never sent to Euthyna.">
        <input value={address} onChange={(event) => setAddress(event.target.value)} type="email" spellCheck={false} placeholder="name@example.com" disabled={sent} />
      </Field>
      {status.data && valid ? (
        <>
          <span className="kl-small">{`From ${address.trim()}, the guardian sends an email (any text) to:`}</span>
          <div className="kl-kv"><span>To</span><b className="kl-code">{status.data.to}</b></div>
          <div className="kl-kv"><span>Subject</span><b className="kl-code" style={{ overflowWrap: "anywhere" }}>{status.data.subject}</b></div>
          <a className="kl-small" href={`mailto:${status.data.to}?subject=${encodeURIComponent(status.data.subject)}`}>Open in the mail app</a>
          <span className="kl-small kl-muted">Euthyna proves the email and forgets it: the account keeps only a salted hash of the address.</span>
        </>
      ) : status.isLoading ? <Loading /> : null}
      {!sent ? (
        <span className="kl-row">
          <Button size="small" variant="primary" disabled={!valid || !status.data} onClick={() => setSent(true)}>The email is sent</Button>
          <Button size="small" onClick={onCancel}>Cancel</Button>
        </span>
      ) : proved ? (
        <div className="kl-row" style={{ alignItems: "center" }}>
          <Verdict kind="allow">Proved</Verdict>
          <span className="kl-small">{`A mailbox at ${proved.domain}, ${when(proved.proved_at)}`}</span>
          {already ? <span className="kl-small">This mailbox is already a guardian.</span> : !domainMatches ? <span className="kl-small">{`Not from ${address.trim()}'s domain: check who sent it.`}</span> : null}
          {already ? <Button size="small" onClick={onCancel}>Close</Button> : <Button size="small" variant="primary" onClick={() => { rememberMailbox(proved.identity, maskEmail(address)); onProved({ kind: "email", identity: proved.identity }); }}>Add</Button>}
        </div>
      ) : (
        <span className="kl-row"><span className="kl-small kl-muted">Waiting for the email… (a minute after it is sent)</span><Button size="small" onClick={onCancel}>Cancel</Button></span>
      )}
    </div>
  );
}

type RecoveryAsk = { to: string; subject: string; code: string };
type RecoveryStatus = { vault: string; code: string; asked_at: string; state: "waiting_for_email" | "proving" | "approved" | "refused"; transaction: string | null; error: string | null; vault_recovery: unknown; approvals: number | null };

const STATE_LABEL: Record<RecoveryStatus["state"], string> = {
  waiting_for_email: "Waiting for a guardian's email",
  proving: "Proving the email",
  approved: "Approved on chain",
  refused: "Refused",
};

/** The page someone who lost an account's keys opens: new owners, then the guardians' emails. */
export function RecoverPage() {
  const [vault, setVault] = useState("");
  const [owners, setOwners] = useState<string[]>([]);
  const [kind, setKind] = useState<SignerKind>("evm");
  const [asked, setAsked] = useState<(RecoveryAsk & { vault: string }) | null>(null);
  const addOwner = useMutation({ mutationFn: () => currentSigner(kind), onSuccess: (signer) => setOwners((list) => (list.includes(signer) ? list : [...list, signer])) });
  const ask = useMutation({
    mutationFn: () => post<RecoveryAsk>(`/v1/recovery/vaults/${encodeURIComponent(vault.trim().toLowerCase())}/requests`, { owners: { owners, threshold: 1 } }),
    onSuccess: (answer) => setAsked({ ...answer, vault: vault.trim().toLowerCase() }),
  });
  const status = useQuery({
    queryKey: ["recovery-status", asked?.vault, asked?.code],
    queryFn: () => api<RecoveryStatus>(`/v1/recovery/vaults/${encodeURIComponent(asked!.vault)}/requests/${asked!.code}`),
    enabled: Boolean(asked),
    refetchInterval: 10_000,
  });
  return (
    <div className="kl kl-page" style={{ maxWidth: 760, margin: "0 auto", padding: "44px 22px", display: "grid", gap: 22 }}>
      <PageHead eyebrow="Recovery" title="Recover an account" lead="When every owner's key is lost, the account's guardians name new owners. They do it by email if the account has mailbox guardians; the new owners take over after the account's delay, and any remaining owner can cancel until then." />
      {!asked ? (
        <Card title="1 · New owners">
          <div className="kl-card-body" style={{ display: "grid", gap: 14 }}>
            <Field label="Account address" hint="The account's vault on NEAR, as shown in its console (….euthyna-accounts.near).">
              <input value={vault} onChange={(event) => setVault(event.target.value)} spellCheck={false} placeholder="acme.euthyna-accounts.near" />
            </Field>
            <Field label="The new owner" hint="The wallet that will own the account. Connect it here: only its public key is sent.">
              <span className="kl-row">
                <select value={kind} onChange={(event) => setKind(event.target.value as SignerKind)}>
                  <option value="evm">An Ethereum wallet</option>
                  <option value="solana">A Solana wallet</option>
                  <option value="near">A NEAR wallet</option>
                </select>
                <Button size="small" type="button" disabled={addOwner.isPending} onClick={() => addOwner.mutate()}>Connect</Button>
              </span>
            </Field>
            {owners.map((owner) => <div key={owner} className="kl-kv"><span>Owner</span><b className="kl-code">{short(owner, 14)}</b></div>)}
            <ErrorLine error={addOwner.error ?? ask.error} />
            <span className="kl-row"><Button variant="primary" disabled={!vault.trim() || !owners.length || ask.isPending} onClick={() => ask.mutate()}>Ask the guardians</Button></span>
          </div>
        </Card>
      ) : (
        <Card title="2 · Each guardian mailbox sends this email">
          <div className="kl-card-body" style={{ display: "grid", gap: 10 }}>
            <div className="kl-kv"><span>To</span><b className="kl-code">{asked.to}</b></div>
            <div className="kl-kv"><span>Subject</span><b className="kl-code" style={{ overflowWrap: "anywhere" }}>{asked.subject}</b></div>
            <a className="kl-small" href={`mailto:${asked.to}?subject=${encodeURIComponent(asked.subject)}`}>Open in my mail app</a>
            <span className="kl-small kl-muted">The subject binds the email to these new owners: it approves nothing else. Send it from the guardian mailbox itself.</span>
            <ErrorLine error={status.error} />
            {status.data ? (
              <>
                <div className="kl-kv"><span>State</span><b>{STATE_LABEL[status.data.state]}</b></div>
                {status.data.approvals !== null ? <div className="kl-kv"><span>Guardians who approved</span><b>{status.data.approvals}</b></div> : null}
                {status.data.transaction ? <div className="kl-kv"><span>Transaction</span><b className="kl-code">{short(status.data.transaction, 10)}</b></div> : null}
                {status.data.error ? <p className="kl-notice">{status.data.error}</p> : null}
              </>
            ) : <Loading />}
          </div>
        </Card>
      )}
    </div>
  );
}

type KeepersOverview = {
  contract: string;
  keepers: { keepers: string[]; threshold: number; nonce: string };
  keys: Array<{ domain: string; usable: string[] }>;
  pending: Array<{ domain: string; key_hash: string; usable_at: string; waiting: boolean }>;
};
type KeeperChange = { AddKey: { domain: string; modulus_hex: string } } | { RemoveKey: { domain: string; key_hash: string } };
type KeeperRequest = { request: { contract: string; action: string; nonce: string; expires_at: string; challenge: string }; typed_data: unknown };

/** The DKIM keys of the recovery contract, for anyone to read and for its keepers to change. */
export function KeepersPage() {
  const overview = useQuery({ queryKey: ["dkim-keepers"], queryFn: () => api<KeepersOverview>("/v1/recovery/dkim") });
  const [domain, setDomain] = useState("");
  const [selector, setSelector] = useState("");
  const found = useMutation({ mutationFn: () => api<{ domain: string; selector: string; keys: Array<{ modulus_hex: string; key_hash: string }> }>(`/v1/recovery/dkim/dns?domain=${encodeURIComponent(domain.trim())}&selector=${encodeURIComponent(selector.trim())}`) });
  const change = useMutation({
    mutationFn: async (changes: KeeperChange[]) => {
      const asked = await post<KeeperRequest>("/v1/recovery/dkim/request", { changes });
      const signed = await signRequestWith({ kind: "typed_data", typed_data: asked.typed_data } as Parameters<typeof signRequestWith>[0]);
      return post<KeepersOverview & { transaction: string }>("/v1/recovery/dkim/act", { changes, nonce: asked.request.nonce, expires_at: asked.request.expires_at, approvals: [{ signer: signed.signer, signature: signed.signature }] });
    },
    onSuccess: () => void overview.refetch(),
  });
  const data = overview.data;
  return (
    <div className="kl kl-page" style={{ maxWidth: 960, margin: "0 auto", padding: "44px 22px", display: "grid", gap: 22 }}>
      <PageHead eyebrow="Recovery" title="DKIM keys" lead="The mail providers' public keys the recovery contract checks email proofs with. Its keepers change them by signing in their wallet; an added key waits 7 days, visible here, before any proof may use it." />
      <ErrorLine error={overview.error} />
      {data ? (
        <>
          <Card title="Keepers" meta={`${data.keepers.threshold} of ${data.keepers.keepers.length} sign`}>
            {data.keepers.keepers.map((keeper) => <div key={keeper} className="kl-kv"><span>Keeper</span><b className="kl-code">{short(keeper, 14)}</b></div>)}
            <div className="kl-kv"><span>Contract</span><b className="kl-code">{data.contract}</b></div>
          </Card>
          <Card title="Waiting 7 days">
            {data.pending.length ? data.pending.map((key) => (
              <div key={`${key.domain}${key.key_hash}`} className="kl-kv">
                <span>{`${key.domain} · ${short(key.key_hash, 10)}`}</span>
                <span className="kl-row">
                  <b>{key.waiting ? `usable ${when(key.usable_at)}` : "usable"}</b>
                  <Button size="small" variant="danger" disabled={change.isPending} onClick={() => change.mutate([{ RemoveKey: { domain: key.domain, key_hash: key.key_hash } }])}>Cancel</Button>
                </span>
              </div>
            )) : <Empty>No key is waiting.</Empty>}
          </Card>
          <Card title="Usable keys">
            {data.keys.map((item) => item.usable.map((hash) => (
              <div key={`${item.domain}${hash}`} className="kl-kv">
                <span>{`${item.domain} · ${short(hash, 10)}`}</span>
                <Button size="small" variant="danger" disabled={change.isPending} onClick={() => change.mutate([{ RemoveKey: { domain: item.domain, key_hash: hash } }])}>Remove</Button>
              </div>
            )))}
          </Card>
          <Card title="Add a key from DNS">
            <form className="kl-card-body" style={{ display: "grid", gap: 12 }} onSubmit={(event) => { event.preventDefault(); found.mutate(); }}>
              <div className="kl-fields">
                <Field label="Domain"><input value={domain} onChange={(event) => setDomain(event.target.value)} placeholder="gmail.com" spellCheck={false} /></Field>
                <Field label="Selector" hint="The s= of the provider's DKIM-Signature header."><input value={selector} onChange={(event) => setSelector(event.target.value)} placeholder="20251104" spellCheck={false} /></Field>
              </div>
              <span className="kl-row"><Button size="small" type="submit" disabled={!domain.trim() || !selector.trim() || found.isPending}>Look it up</Button></span>
              <ErrorLine error={found.error} />
              {found.data ? (found.data.keys.length ? found.data.keys.map((key) => (
                <div key={key.key_hash} className="kl-kv">
                  <span className="kl-code">{short(key.key_hash, 12)}</span>
                  <Button size="small" variant="primary" disabled={change.isPending} onClick={() => change.mutate([{ AddKey: { domain: found.data!.domain, modulus_hex: key.modulus_hex } }])}>Sign to add it</Button>
                </div>
              )) : <Empty>No 2048-bit RSA key at this selector.</Empty>) : null}
            </form>
          </Card>
          <ErrorLine error={change.error} />
          {change.data ? <p className="kl-notice">{`Done on chain: ${short(change.data.transaction, 10)}`}</p> : null}
        </>
      ) : <Loading />}
    </div>
  );
}
