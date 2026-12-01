/** Payees, and Owners & recovery: who an account may pay, who decides for it, and how it is recovered. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";

import { useAccounts } from "../account-context.js";
import { consoleApi, proposed, type Action, type Payee, type Role } from "../api.js";
import { PersonName } from "../people.js";
import { Address, Attention, Button, Card, Empty, ErrorLine, Field, Loading, PageHead, Verdict, duration, short, when } from "../ui.js";
import { MailboxGuardian } from "./RecoveryPages.js";

function useProposal(accountId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation<Action, Error, () => Promise<Action>>({
    mutationFn: (work) => work(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-actions", accountId] }),
  });
}

type Destination = "evm" | "solana" | "near" | "bank";

/** Payees as people read them: one name, its destinations. EVM payees are the account's list on its vault; Solana and NEAR ones are named in the roles that pay them. */
export function payeeGroups(evm: Payee[], roles: Role[]): Array<{ name: string; destinations: Array<{ kind: "EVM" | "Solana" | "NEAR"; address: string; via: string | null }> }> {
  const groups = new Map<string, Array<{ kind: "EVM" | "Solana" | "NEAR"; address: string; via: string | null }>>();
  for (const payee of evm) groups.set(payee.label, [...(groups.get(payee.label) ?? []), { kind: "EVM", address: payee.address, via: null }]);
  const byRole = new Map<string, { kind: "Solana" | "NEAR"; roles: string[] }>();
  for (const role of roles) {
    for (const rule of role.solana) for (const recipient of rule.recipients) byRole.set(recipient, { kind: "Solana", roles: [...(byRole.get(recipient)?.roles ?? []), role.name] });
    for (const rule of role.near) for (const receiver of rule.receivers) byRole.set(receiver, { kind: "NEAR", roles: [...(byRole.get(receiver)?.roles ?? []), role.name] });
  }
  const named = [...groups.entries()].map(([name, destinations]) => ({ name, destinations }));
  // A Solana or NEAR recipient has no name on chain: it is shown by its network.
  const unnamed = [...byRole.entries()].map(([address, entry]) => ({ name: `${entry.kind} wallet`, destinations: [{ kind: entry.kind, address, via: [...new Set(entry.roles)].join(", ") }] }));
  return [...named, ...unnamed];
}

export function PayeesPage() {
  const { account } = useAccounts();
  const payees = useQuery({ queryKey: ["c-payees", account?.id], queryFn: () => consoleApi.payees(account!.id), enabled: Boolean(account) });
  const roles = useQuery({ queryKey: ["c-roles", account?.id], queryFn: () => consoleApi.roles(account!.id), enabled: Boolean(account) });
  const proposal = useProposal(account?.id);
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  const [destination, setDestination] = useState<Destination>("evm");
  if (!account) return <Empty>No account yet.</Empty>;
  const groups = payeeGroups(payees.data?.data ?? [], roles.data?.data ?? []);
  return (
    <>
      <PageHead eyebrow={`Authority / ${account.name}`} title="Payees" lead="Who this account's agents may pay. Adding or removing a payee is an owners' decision." />
      <div className="kl-split">
        <Card title={`Payees · ${payees.isLoading ? "…" : groups.length}`}>
          {payees.isLoading ? <Loading /> : groups.length ? (
            <ul className="kl-rows">
              {groups.map((group) => (
                <li key={`${group.name}:${group.destinations[0]?.address ?? ""}`}>
                  <span className="kl-text">
                    <strong className="kl-ellipsis" title={group.name}>{group.name}</strong>
                    {group.destinations.map((destination) => (
                      <span key={`${destination.kind}:${destination.address}`} className="kl-kv-line">
                        <span className="kl-label">{destination.kind === "EVM" ? "EVM · every chain" : destination.kind}</span>
                        <span className="kl-row" style={{ gap: 8, minWidth: 0 }}>
                          <Address value={destination.address} />
                          {destination.via ? <span className="kl-small kl-muted">{`in ${destination.via}`}</span> : null}
                        </span>
                      </span>
                    ))}
                  </span>
                  {group.destinations.some((destination) => destination.kind === "EVM") ? (
                    <Button size="small" variant="danger" disabled={proposal.isPending} onClick={() => proposal.mutate(() => consoleApi.removePayee(account.id, group.destinations.find((destination) => destination.kind === "EVM")!.address))}>Remove</Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : <Empty>No payee yet.</Empty>}
          <ErrorLine error={payees.error ?? roles.error} />
        </Card>
        <Card title="Add a payee" raised>
          <form className="kl-card-body" onSubmit={(event) => { event.preventDefault(); proposal.mutate(() => consoleApi.addPayee(account.id, { address, label })); }}>
            <Field label="Name"><input value={label} onChange={(event) => setLabel(event.target.value)} required maxLength={64} placeholder="Hetzner" /></Field>
            <Field label="Paid on">
              <select value={destination} onChange={(event) => setDestination(event.target.value as Destination)}>
                <option value="evm">EVM (Ethereum, Base, Arbitrum…)</option>
                <option value="solana">Solana</option>
                <option value="near">NEAR</option>
                <option value="bank">Bank account (IBAN)</option>
              </select>
            </Field>
            {destination === "evm" ? (
              <>
                <Field label="Address" hint="The same address receives on every EVM chain."><input value={address} onChange={(event) => setAddress(event.target.value)} required pattern="^0x[0-9a-fA-F]{40}$" spellCheck={false} placeholder="0x…" /></Field>
                <span className="kl-row"><Button type="submit" variant="primary" size="small" disabled={proposal.isPending}>Propose</Button></span>
              </>
            ) : destination === "bank" ? (
              <p className="kl-notice">Paying a bank account is coming soon for these accounts. Until then, agents pay wallets only.</p>
            ) : (
              <p className="kl-notice">
                {`On ${destination === "solana" ? "Solana" : "NEAR"}, a payee is named in the role that pays it: add it in `}
                <Link to="/authority/roles">Roles &amp; kits</Link>.
              </p>
            )}
          </form>
        </Card>
      </div>
      <ErrorLine error={proposal.error} />
      {proposal.data ? <p className="kl-notice">{proposed(proposal.data)}</p> : null}
    </>
  );
}

const HOUR = 3_600;

/** What an owner signs with, in words. */
export function ownerKind(address: string): string {
  if (address.startsWith("evm:")) return "EVM wallet";
  if (address.startsWith("solana:")) return "Solana wallet";
  if (address.startsWith("passkey:")) return "Passkey";
  return /^ed25519:/.test(address) ? "Key" : "NEAR account";
}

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
                    <span className="kl-text"><PersonName address={owner.address} label={owner.label} /><span className="kl-sub">{multisig ? ownerKind(owner.address) : "NEAR account in the DAO"}</span></span>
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
                <span className="kl-small kl-muted">A guardian approves a recovery with its own key, or a guardian mailbox by sending the email the recovery page gives (app.euthyna.io/recover).</span>
              </form>
              <MailboxGuardian accountId={account.id} recovery={recovery.data} busy={proposal.isPending} propose={(next) => proposal.mutate(() => consoleApi.setRecovery(account.id, next))} />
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
