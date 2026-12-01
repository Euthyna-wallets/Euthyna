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
import { Button, Card, Empty, ErrorLine, Field, Loading, PageHead, Verdict, short, when } from "../ui.js";

const post = <T,>(path: string, body: unknown) => api<T>(path, { method: "POST", body: JSON.stringify(body) });

/** In Owners & recovery: the email a mailbox sends to be named a guardian, then naming it. */
export function MailboxGuardian({ accountId, recovery, propose, busy }: { accountId: string; recovery: Recovery | undefined; propose: (next: { guardians: Array<{ kind: "key"; public_key: string } | { kind: "email"; identity: string }>; threshold: number; delay_seconds: number }) => void; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const status = useQuery({ queryKey: ["c-email-guardian", accountId], queryFn: () => consoleApi.emailGuardian(accountId), enabled: open, refetchInterval: open ? 10_000 : false, retry: false });
  if (!open) {
    return (
      <div className="kl-card-body" style={{ borderTop: "1px solid var(--border)" }}>
        <Button size="small" onClick={() => setOpen(true)}>Add a mailbox guardian</Button>
      </div>
    );
  }
  const proved = status.data?.proved ?? null;
  const known = recovery?.guardians.some((guardian) => guardian.kind === "email" && guardian.identity.toLowerCase() === proved?.identity.toLowerCase()) ?? false;
  const current = recovery?.guardians.map((guardian) => (guardian.kind === "key" ? { kind: "key" as const, public_key: guardian.public_key } : { kind: "email" as const, identity: guardian.identity })) ?? [];
  return (
    <div className="kl-card-body" style={{ borderTop: "1px solid var(--border)", display: "grid", gap: 10 }}>
      <ErrorLine error={status.error} />
      {status.data ? (
        <>
          <span className="kl-small">From the mailbox that will be the guardian, send an email (any text) to:</span>
          <div className="kl-kv"><span>To</span><b className="kl-code">{status.data.to}</b></div>
          <div className="kl-kv"><span>Subject</span><b className="kl-code" style={{ overflowWrap: "anywhere" }}>{status.data.subject}</b></div>
          <a className="kl-small" href={`mailto:${status.data.to}?subject=${encodeURIComponent(status.data.subject)}`}>Open in my mail app</a>
          <span className="kl-small kl-muted">Euthyna proves the email and forgets it: the account keeps only a salted hash of the address, never the address.</span>
          {proved ? (
            <div className="kl-row" style={{ alignItems: "center" }}>
              <Verdict kind="allow">Proved</Verdict>
              <span className="kl-small">{`A mailbox at ${proved.domain}, ${when(proved.proved_at)}`}</span>
              {known ? <span className="kl-small kl-muted">Already a guardian.</span> : (
                <Button size="small" variant="primary" disabled={busy} onClick={() => propose({ guardians: [...current, { kind: "email", identity: proved.identity }], threshold: Math.max(1, recovery?.threshold ?? 1), delay_seconds: recovery?.guardians.length ? recovery.delay_seconds : 7 * 86_400 })}>
                  Propose it as a guardian
                </Button>
              )}
            </div>
          ) : <span className="kl-small kl-muted">Waiting for the email…</span>}
        </>
      ) : <Loading />}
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
