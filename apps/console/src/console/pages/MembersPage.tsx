/**
 * Members: people and agents under the same roles and rules. An agent carries the Agent tag; what a
 * member may decide (approve as a co-signer, own an account) is read from the accounts themselves.
 */
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";

import { peopleApi, type Person } from "./SettingsPage.js";
import { AddPersonDialog, ConsoleRolePanel, InvitationsCard, isConsoleAdmin } from "./people-admin.js";
import { PersonDetails, identityKeys, nameOf } from "../people.js";
import { useAccounts } from "../account-context.js";
import { consoleApi, proposed, type Account, type Agent, type Check, type Role } from "../api.js";
import { Address, Button, Card, Empty, ErrorLine, Field, Loading, PageHead, Tabs, Tag, Verdict, networkName, short, when } from "../ui.js";

export type Member = {
  key: string;
  name: string;
  agent: boolean;
  /** The member's NEAR account: what the vaults name in memberships. */
  address: string | null;
  sub: string;
  /** Per account: the roles it holds there. */
  roles: Array<{ account: Account; role: string }>;
  authority: string[];
  agentRecord?: { account: Account; agent: Agent };
  person?: Person;
};

/** Who holds what, from the accounts' roles and owners: nothing here is the console's own record. */
/** How the vault and roles name a person: their NEAR account, else their EVM or Solana signer. */
export function personAddress(person: Pick<Person, "wallets">): string | null {
  const wallet = person.wallets[0];
  if (!wallet) return null;
  return wallet.kind === "near" ? wallet.id : wallet.kind === "evm" ? `evm:${wallet.id.toLowerCase()}` : `solana:${wallet.id}`;
}

export function buildMembers(input: {
  people: Array<{ id: string; nearAccountId: string | null; name: string | null; role: string; addresses?: string[]; person?: Person }>;
  accounts: Array<{ account: Account; agents: Agent[]; roles: Role[]; owners: string[] }>;
}): Member[] {
  const holders = new Map<string, Array<{ account: Account; role: string }>>();
  const approvers = new Map<string, Set<string>>();
  for (const { account, roles } of input.accounts) {
    const coSigners = new Set(roles.map((role) => role.co_sign?.role).filter((name): name is string => Boolean(name)));
    for (const role of roles) {
      for (const member of role.members) {
        if (!member.active) continue;
        holders.set(member.account, [...(holders.get(member.account) ?? []), { account, role: role.name }]);
        if (coSigners.has(role.name)) approvers.set(member.account, new Set([...(approvers.get(member.account) ?? []), account.name]));
      }
    }
  }
  const authorityOf = (address: string | string[] | null) => {
    const addresses = (Array.isArray(address) ? address : address ? [address] : []).map((item) => (item.startsWith("evm:") ? item.toLowerCase() : item));
    if (!addresses.length) return [];
    const lines: string[] = [];
    const owned = input.accounts.filter(({ owners }) => owners.some((owner) => addresses.includes(owner.startsWith("evm:") ? owner.toLowerCase() : owner))).map(({ account }) => account.name);
    if (owned.length) lines.push(`Owner · ${owned.join(", ")}`);
    const approves = new Set(addresses.flatMap((item) => [...(approvers.get(item) ?? [])]));
    if (approves.size) lines.push(`Co-signs · ${[...approves].join(", ")}`);
    return lines;
  };
  const people: Member[] = input.people.map((person) => ({
    key: `person:${person.id}`,
    name: person.name ?? person.nearAccountId ?? "Member",
    agent: false,
    address: person.nearAccountId,
    sub: person.role,
    roles: (person.addresses ?? (person.nearAccountId ? [person.nearAccountId] : [])).flatMap((address) => holders.get(address) ?? []),
    authority: authorityOf(person.addresses ?? person.nearAccountId),
    ...(person.person ? { person: person.person } : {}),
  }));
  const agents: Member[] = input.accounts.flatMap(({ account, agents }) =>
    agents.map((agent) => ({
      key: `agent:${agent.id}`,
      name: agent.name,
      agent: true,
      address: agent.address,
      sub: agent.status === "active" ? account.name : `${account.name} · ${agent.status}`,
      roles: holders.get(agent.address) ?? [],
      authority: authorityOf(agent.address),
      agentRecord: { account, agent },
    })),
  );
  return [...people, ...agents];
}

export function TryCall({ account, agent }: { account: Account; agent: Agent }) {
  const networks = account.wallets.filter((wallet) => wallet.status === "active" && wallet.network.startsWith("eip155:"));
  const [network, setNetwork] = useState(networks[0]?.network ?? "");
  const [to, setTo] = useState("");
  const [data, setData] = useState("0x");
  const [value, setValue] = useState("0");
  const check = useMutation<Check>({ mutationFn: () => consoleApi.check(account.id, agent.id, { kind: "call", network, to, data, value, reference: "Console: try a call" }) });
  if (!networks.length) return <p className="kl-small kl-muted">This account has no EVM wallet yet: there is no call to try.</p>;
  return (
    <form
      className="kl-stack"
      onSubmit={(event) => {
        event.preventDefault();
        check.mutate();
      }}
    >
      <div className="kl-fields">
        <Field label="Network">
          <select value={network} onChange={(event) => setNetwork(event.target.value)}>
            {networks.map((wallet) => (
              <option key={wallet.network} value={wallet.network}>{networkName(wallet.network)}</option>
            ))}
          </select>
        </Field>
        <Field label="To">
          <input value={to} onChange={(event) => setTo(event.target.value)} placeholder="0x…" spellCheck={false} required pattern="^0x[0-9a-fA-F]{40}$" />
        </Field>
        <Field label="Value (wei)">
          <input value={value} onChange={(event) => setValue(event.target.value)} inputMode="numeric" pattern="^\d{1,78}$" />
        </Field>
      </div>
      <Field label="Calldata">
        <textarea rows={3} value={data} onChange={(event) => setData(event.target.value)} spellCheck={false} />
      </Field>
      <span className="kl-row">
        <Button type="submit" size="small" disabled={check.isPending}>
          {check.isPending ? "Asking the account…" : "Try the call"}
        </Button>
        <span className="kl-small kl-muted">Nothing is reserved or sent.</span>
      </span>
      <ErrorLine error={check.error} />
      {check.data ? (
        <span className="kl-row kl-small">
          <Verdict kind={check.data.allowed ? "allow" : "deny"}>{check.data.allowed ? "Allowed" : "Refused"}</Verdict>
          <span>
            {check.data.allowed
              ? [check.data.role ? `under ${check.data.role}` : null, check.data.requires_cosign ? "needs a co-signature" : null, check.data.requires_delay ? "waits for the role's delay" : null].filter(Boolean).join(" · ") || "goes through now"
              : check.data.reason ?? "refused"}
          </span>
        </span>
      ) : null}
    </form>
  );
}

/** The EIP-712 signatures the agent obtained that may still be used: suspending it revokes them. */
function LiveSignatures({ account, agent }: { account: Account; agent: Agent }) {
  const live = useQuery({ queryKey: ["c-live", account.id, agent.id], queryFn: () => consoleApi.liveSignatures(account.id, agent.id).catch(() => ({ data: [] })), staleTime: 30_000 });
  const items = live.data?.data ?? [];
  if (!items.length) return null;
  return (
    <div className="kl-card-body" style={{ borderTop: "1px solid var(--border)" }}>
      <span className="kl-label">{`Signatures still usable · ${items.length}`}</span>
      {items.map((item) => (
        <span key={item.id} className="kl-row kl-small">
          {item.kind === "cow_order" ? (
            <span>{`CoW order · ${item.side} ${item.sell_amount} of ${short(item.sell_token)} for ${short(item.buy_token)} · chain ${item.chain_id}`}</span>
          ) : item.kind === "permit2" ? (
            <span>{`Permit2 · ${item.amount} of ${short(item.token)} to ${short(item.spender)} · chain ${item.chain_id}`}</span>
          ) : (
            <span>Signature</span>
          )}
          <span className="kl-muted">{`until ${when(item.valid_until)}`}</span>
        </span>
      ))}
      <span className="kl-small kl-muted">Suspending the agent revokes them: its CoW orders get a cancellation signed by the account; its Permit2 approvals are listed for a lockdown.</span>
    </div>
  );
}

function AgentPanel({ account, agent, roles }: { account: Account; agent: Agent; roles: Role[] }) {
  const queryClient = useQueryClient();
  const [grant, setGrant] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (work: () => Promise<Parameters<typeof proposed>[0]>) => work(),
    onSuccess: async (action) => {
      setMessage(proposed(action));
      await queryClient.invalidateQueries({ queryKey: ["c-actions", account.id] });
    },
  });
  const free = roles.map((role) => role.name).filter((name) => !agent.roles.includes(name));
  return (
    <>
      <div className="kl-card-body">
        <span className="kl-label">{`Roles · ${account.name}`}</span>
        {agent.roles.length === 0 ? <span className="kl-small kl-muted">No role yet: it can do nothing with this account.</span> : null}
        {agent.roles.map((role) => (
          <span key={role} className="kl-row" style={{ justifyContent: "space-between" }}>
            <span className="kl-chip">{role}</span>
            <Button size="small" variant="danger" disabled={run.isPending} onClick={() => run.mutate(() => consoleApi.revoke(account.id, agent.id, role))}>
              Take away
            </Button>
          </span>
        ))}
        {free.length ? (
          <span className="kl-row">
            <select className="kl-select" style={{ flex: 1 }} aria-label="Role to give" value={grant} onChange={(event) => setGrant(event.target.value)}>
              <option value="">Give a role…</option>
              {free.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
            <Button size="small" disabled={!grant || run.isPending} onClick={() => run.mutate(() => consoleApi.grant(account.id, agent.id, grant))}>
              Propose
            </Button>
          </span>
        ) : null}
        <span className="kl-small kl-muted">Giving or taking a role is an owners' decision: it waits in Requests.</span>
      </div>
      <LiveSignatures account={account} agent={agent} />
      <div className="kl-card-body" style={{ borderTop: "1px solid var(--border)" }}>
        <span className="kl-label">Try a call</span>
        <TryCall account={account} agent={agent} />
      </div>
      <div className="kl-card-body" style={{ borderTop: "1px solid var(--border)" }}>
        <span className="kl-row">
          <Button size="small" variant="danger" disabled={run.isPending || agent.status === "revoked"} onClick={() => run.mutate(() => consoleApi.suspend(account.id, agent.id))}>
            Suspend on this account
          </Button>
        </span>
        <span className="kl-small kl-muted">One owner suspends it, at once, and its signatures still usable are revoked. Giving its roles back needs the owners and the rule delay.</span>
        {message ? <p className="kl-notice">{message}</p> : null}
        <ErrorLine error={run.error} />
      </div>
    </>
  );
}

type Filter = "all" | "people" | "agents" | "authority";

export function MembersPage() {
  const { accounts } = useAccounts();
  const people = useQuery({ queryKey: ["people"], queryFn: peopleApi.list, staleTime: 60_000 });
  const agents = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-agents", account.id], queryFn: () => consoleApi.agents(account.id) })) });
  const roles = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-roles", account.id], queryFn: () => consoleApi.roles(account.id) })) });
  const owners = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-owners", account.id], queryFn: () => consoleApi.owners(account.id), retry: false })) });
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const admin = isConsoleAdmin(people.data?.data);
  const members = useMemo(
    () =>
      buildMembers({
        people: (people.data?.data ?? []).map((person) => ({ id: person.id, nearAccountId: personAddress(person), name: nameOf(person) ?? (person.wallets[0] ? short(person.wallets[0].id, 6) : person.name), role: person.role, addresses: identityKeys(person), person })),
        accounts: accounts.map((account, index) => ({
          account,
          agents: agents[index]?.data?.data ?? [],
          roles: roles[index]?.data?.data ?? [],
          owners: (owners[index]?.data?.owners ?? []).map((owner) => owner.address),
        })),
      }),
    [people.data, accounts, agents, roles, owners],
  );
  const shown = members.filter((member) => (filter === "people" ? !member.agent : filter === "agents" ? member.agent : filter === "authority" ? member.authority.length > 0 : true));
  const current = members.find((member) => member.key === selected) ?? null;
  const loading = people.isLoading || agents.some((query) => query.isLoading);
  const error = people.error ?? agents.find((query) => query.error)?.error ?? roles.find((query) => query.error)?.error;
  return (
    <>
      <PageHead
        eyebrow="Work"
        title="Members"
        lead="People and agents, under the same roles and rules. Approving and owning an account are rights the owners give."
        actions={
          <>
            {admin ? <Button onClick={() => setAdding(true)}>Add a person</Button> : null}
            <Link className="kl-btn kl-btn-primary" to="/members/new-agent">Add an agent</Link>
          </>
        }
      />
      <Tabs<Filter>
        label="Member filters"
        value={filter}
        onChange={setFilter}
        items={[
          { id: "all", label: "All", count: members.length },
          { id: "people", label: "People", count: members.filter((member) => !member.agent).length },
          { id: "agents", label: "Agents", count: members.filter((member) => member.agent).length },
          { id: "authority", label: "With authority", count: members.filter((member) => member.authority.length > 0).length },
        ]}
      />
      <ErrorLine error={error} />
      {adding ? <AddPersonDialog onClose={() => setAdding(false)} /> : null}
      <InvitationsCard admin={admin} />
      <div className="kl-split">
        <Card>
          {loading ? <Loading /> : shown.length === 0 ? <Empty>No member here yet.</Empty> : (
            <div className="kl-scroll">
              <table className="kl-table">
                <thead>
                  <tr>
                    <th>Member</th>
                    <th>Roles</th>
                    <th>Authority</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((member) => (
                    <tr key={member.key} style={member.key === selected ? { background: "var(--accent-soft)" } : undefined}>
                      <td>
                        <button type="button" onClick={() => setSelected(member.key)} style={{ all: "unset", cursor: "pointer", display: "flex", flexDirection: "column", gap: 4 }}>
                          <span className="kl-row">
                            <strong className="kl-ellipsis" title={member.name} style={{ fontWeight: 500, color: "var(--text)", maxWidth: 320 }}>{member.name}</strong>
                            {member.agent ? <Tag>Agent</Tag> : null}
                            {member.person?.you ? <Tag>You</Tag> : null}
                          </span>
                          <span className="kl-sub">{member.sub}</span>
                        </button>
                      </td>
                      <td>{member.roles.length ? member.roles.map((held) => <span key={`${held.account.id}:${held.role}`} className="kl-chip">{accounts.length > 1 ? `${held.account.name} · ${held.role}` : held.role}</span>) : <span className="kl-muted">—</span>}</td>
                      <td className="kl-small">{member.authority.length ? member.authority.join(" · ") : <span className="kl-muted">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <Card title={current ? current.name : "Member"} raised={Boolean(current)} meta={current?.agent ? "Agent" : current ? "Person" : undefined}>
          {!current ? (
            <Empty>Select a member to see what it may do.</Empty>
          ) : current.agentRecord ? (
            <>
              <div className="kl-card-body" style={{ borderBottom: "1px solid var(--border)" }}>
                {current.address ? <Address value={current.address} keep={8} /> : null}
                <span className="kl-small kl-muted">{`Added ${when(current.agentRecord.agent.created_at)} · ${current.agentRecord.agent.status}`}</span>
              </div>
              <AgentPanel account={current.agentRecord.account} agent={current.agentRecord.agent} roles={roles[accounts.indexOf(current.agentRecord.account)]?.data?.data ?? []} />
            </>
          ) : (
            <div className="kl-card-body">
              <PersonDetails person={current.person ?? null} {...(current.address ? { address: current.address } : {})} />
              <span className="kl-label">Roles</span>
              {current.roles.length ? current.roles.map((held) => <span key={`${held.account.id}:${held.role}`} className="kl-chip">{`${held.account.name} · ${held.role}`}</span>) : <span className="kl-small kl-muted">No role: this person acts through the owners only.</span>}
              <span className="kl-label">Authority</span>
              <span className="kl-small">{current.authority.length ? current.authority.join(" · ") : "None"}</span>
              {current.person ? <ConsoleRolePanel person={current.person} admin={admin} onRemoved={() => setSelected(null)} /> : null}
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
