/** Payees, and Owners & recovery: who an account may pay, who decides for it, and how it is recovered. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { useAccounts } from "../account-context.js";
import { consoleApi, proposed, type Action } from "../api.js";
import { Attention, Button, Card, Empty, ErrorLine, Field, Loading, PageHead, Verdict, duration, short, when } from "../ui.js";

function useProposal(accountId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation<Action, Error, () => Promise<Action>>({
    mutationFn: (work) => work(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-actions", accountId] }),
  });
}

export function PayeesPage() {
  const { account } = useAccounts();
  const payees = useQuery({ queryKey: ["c-payees", account?.id], queryFn: () => consoleApi.payees(account!.id), enabled: Boolean(account) });
  const proposal = useProposal(account?.id);
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  if (!account) return <Empty>No account yet.</Empty>;
  return (
    <>
      <PageHead eyebrow={`Authority / ${account.name}`} title="Payees" lead="The addresses this account's payment roles may pay. Adding or removing one is an owners' decision." />
      <div className="kl-split">
        <Card title={`Payees · ${payees.data?.data.length ?? "…"}`}>
          {payees.isLoading ? <Loading /> : payees.data?.data.length ? (
            <ul className="kl-rows">
              {payees.data.data.map((payee) => (
                <li key={payee.address}>
                  <span className="kl-text"><strong>{payee.label}</strong><span className="kl-code">{payee.address}</span></span>
                  <Button size="small" variant="danger" disabled={proposal.isPending} onClick={() => proposal.mutate(() => consoleApi.removePayee(account.id, payee.address))}>Remove</Button>
                </li>
              ))}
            </ul>
          ) : <Empty>No payee yet.</Empty>}
          <ErrorLine error={payees.error} />
        </Card>
        <Card title="Add a payee" raised>
          <form className="kl-card-body" onSubmit={(event) => { event.preventDefault(); proposal.mutate(() => consoleApi.addPayee(account.id, { address, label })); }}>
            <Field label="Name"><input value={label} onChange={(event) => setLabel(event.target.value)} required maxLength={64} /></Field>
            <Field label="Address (EVM)"><input value={address} onChange={(event) => setAddress(event.target.value)} required pattern="^0x[0-9a-fA-F]{40}$" spellCheck={false} /></Field>
            <span className="kl-row"><Button type="submit" variant="primary" size="small" disabled={proposal.isPending}>Propose</Button></span>
          </form>
        </Card>
      </div>
      <ErrorLine error={proposal.error} />
      {proposal.data ? <p className="kl-notice">{proposed(proposal.data)}</p> : null}
    </>
  );
}

const HOUR = 3_600;

export function OwnersPage() {
  const { account } = useAccounts();
  const owners = useQuery({ queryKey: ["c-owners", account?.id], queryFn: () => consoleApi.owners(account!.id), enabled: Boolean(account), retry: false });
  const recovery = useQuery({ queryKey: ["c-recovery", account?.id], queryFn: () => consoleApi.recovery(account!.id), enabled: Boolean(account), retry: false });
  const proposal = useProposal(account?.id);
  const [threshold, setThreshold] = useState("");
  const [delayHours, setDelayHours] = useState("");
  const [guardians, setGuardians] = useState("");
  const [guardianThreshold, setGuardianThreshold] = useState("1");
  const [recoveryDays, setRecoveryDays] = useState("7");
  if (!account) return <Empty>No account yet.</Empty>;
  const multisig = account.multisig === account.vault;
  const data = owners.data;
  const pending = recovery.data?.pending && recovery.data.pending.state === "queued" ? recovery.data.pending : null;
  return (
    <>
      <PageHead
        eyebrow={`Authority / ${account.name}`}
        title="Owners & recovery"
        lead={data ? `${data.threshold} of ${data.owners.length} owners sign any change to this account.` : "Who decides for this account, and how it is recovered."}
      />
      {pending ? (
        <Attention
          title="A recovery is waiting for its delay"
          detail={`New owners take over after ${when(pending.execute_after)}, unless an owner cancels it.`}
          action={<Button size="small" disabled={proposal.isPending} onClick={() => proposal.mutate(() => consoleApi.cancelRecovery(account.id))}>Cancel it</Button>}
        />
      ) : null}
      <ErrorLine error={owners.error} />
      <div className="kl-split">
        <div className="kl-stack">
          <Card title={data ? `Owners · ${data.threshold} of ${data.owners.length}` : "Owners"} raised>
            {owners.isLoading ? <Loading /> : data?.owners.length ? (
              <ul className="kl-rows">
                {data.owners.map((owner) => (
                  <li key={owner.id}>
                    <span className="kl-text"><strong className="kl-code">{multisig ? short(owner.address, 16) : owner.address}</strong><span className="kl-sub">{multisig ? "Key" : "NEAR account in the DAO"}</span></span>
                    <Verdict kind="pass">Active</Verdict>
                    {multisig && data.owners.length > 1 ? (
                      <Button size="small" variant="danger" disabled={proposal.isPending} onClick={() => proposal.mutate(() => consoleApi.removeOwner(account.id, owner.id))}>Remove</Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : <Empty>No owner could be read.</Empty>}
            {!multisig ? <p className="kl-notice" style={{ margin: 14 }}>This account's owners are a DAO. Moving it to the vault's own multisig is done through the API (POST /accounts/{"{id}"}/multisig).</p> : null}
          </Card>
          {multisig ? (
            <Card title={`Recovery · ${recovery.data?.guardians.length ? `${recovery.data.threshold} of ${recovery.data.guardians.length} guardians` : "none"}`}>
              <ErrorLine error={recovery.error} />
              {recovery.data?.guardians.map((guardian, index) => (
                <div key={index} className="kl-kv">
                  <span>{guardian.kind === "key" ? "Key" : "Email (proved by a zk-email proof)"}</span>
                  <b className="kl-code">{guardian.kind === "key" ? short(guardian.public_key, 16) : short(guardian.identity, 12)}</b>
                </div>
              ))}
              {recovery.data?.guardians.length ? <div className="kl-kv"><span>Takes effect after</span><b>{duration(recovery.data.delay_seconds)}</b></div> : null}
              <form
                className="kl-card-body"
                style={{ borderTop: "1px solid var(--border)" }}
                onSubmit={(event) => {
                  event.preventDefault();
                  const list = guardians.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => (/^[0-9a-fA-F]{64}$/.test(line) ? { kind: "email" as const, identity: line } : { kind: "key" as const, public_key: line }));
                  proposal.mutate(() => consoleApi.setRecovery(account.id, { guardians: list, threshold: Number(guardianThreshold), delay_seconds: Math.round(Number(recoveryDays) * 86_400) }));
                }}
              >
                <Field label="Guardians (one per line)" hint="A key (ed25519:…), or an email guardian's identity (64 hex characters, from its zk-email proof). Guardians are people: never an agent's key.">
                  <textarea rows={3} value={guardians} onChange={(event) => setGuardians(event.target.value)} spellCheck={false} />
                </Field>
                <div className="kl-fields">
                  <Field label="Guardians needed"><input value={guardianThreshold} inputMode="numeric" onChange={(event) => setGuardianThreshold(event.target.value)} /></Field>
                  <Field label="Delay (days)"><input value={recoveryDays} inputMode="decimal" onChange={(event) => setRecoveryDays(event.target.value)} /></Field>
                </div>
                <span className="kl-row">
                  <Button type="submit" size="small" disabled={proposal.isPending || !guardians.trim()}>Propose these guardians</Button>
                  {recovery.data?.guardians.length ? <Button size="small" variant="danger" disabled={proposal.isPending} onClick={() => proposal.mutate(() => consoleApi.removeRecovery(account.id))}>Propose removing them</Button> : null}
                </span>
                <span className="kl-small kl-muted">A guardian approves a recovery with its own key or by proving its email; proving an email from this console is not available yet: the guardian proves it with the API (POST /accounts/{"{id}"}/recovery/approvals).</span>
              </form>
            </Card>
          ) : null}
        </div>
        <div className="kl-stack">
          <Card title="Signatures needed">
            <form className="kl-card-body" onSubmit={(event) => { event.preventDefault(); proposal.mutate(() => consoleApi.setThreshold(account.id, Number(threshold))); }}>
              <Field label={`Owners who must sign (1 to ${data?.owners.length ?? "…"})`}><input value={threshold} placeholder={String(data?.threshold ?? "")} inputMode="numeric" onChange={(event) => setThreshold(event.target.value)} /></Field>
              <span className="kl-row"><Button type="submit" size="small" disabled={proposal.isPending || !threshold}>Propose</Button></span>
            </form>
          </Card>
          {multisig ? (
            <Card title="Delay before an owner change">
              <form className="kl-card-body" onSubmit={(event) => { event.preventDefault(); proposal.mutate(() => consoleApi.setOwnerDelay(account.id, Math.round(Number(delayHours) * HOUR))); }}>
                <span className="kl-small">{`Now: ${duration(data?.owner_change_delay_seconds ?? 0)}. Any owner can cancel a change while it waits.`}</span>
                <Field label="Hours"><input value={delayHours} inputMode="decimal" onChange={(event) => setDelayHours(event.target.value)} /></Field>
                <span className="kl-row"><Button type="submit" size="small" disabled={proposal.isPending || delayHours === ""}>Propose</Button></span>
              </form>
            </Card>
          ) : null}
          <ErrorLine error={proposal.error} />
          {proposal.data ? <p className="kl-notice">{proposed(proposal.data)}</p> : null}
        </div>
      </div>
    </>
  );
}
