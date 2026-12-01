/** Accounts: each company account, its wallets, owners and agents. */
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";

import { useAccounts } from "../account-context.js";
import { consoleApi, type Account } from "../api.js";
import { Address, Card, Empty, ErrorLine, Loading, PageHead, Verdict, duration, networkName, short, when } from "../ui.js";

function status(account: Account) {
  return account.status === "active" ? <Verdict kind="pass">Active</Verdict> : account.status === "paused" ? <Verdict kind="deny">Paused</Verdict> : <Verdict kind="outline">{account.status}</Verdict>;
}

export function AccountsPage() {
  const { accounts, isLoading, error } = useAccounts();
  const owners = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-owners", account.id], queryFn: () => consoleApi.owners(account.id), retry: false })) });
  const agents = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-agents", account.id], queryFn: () => consoleApi.agents(account.id) })) });
  return (
    <>
      <PageHead
        eyebrow="Authority"
        title="Accounts"
        lead="Each account holds its own money and rules; its owners decide every change to it."
        actions={<Link className="kl-btn kl-btn-primary" to="/onboarding">Open an account</Link>}
      />
      <ErrorLine error={error} />
      <Card>
        {isLoading ? <Loading /> : accounts.length === 0 ? <Empty>No account yet.</Empty> : (
          <div className="kl-scroll">
            <table className="kl-table">
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Owners</th>
                  <th>Agents</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((account, index) => (
                  <tr key={account.id}>
                    <td>
                      <Link to={`/accounts/${account.id}`} style={{ fontWeight: 500 }}>{account.name}</Link>
                      <div className="kl-sub">{account.multisig === account.vault ? "Vault multisig" : "DAO owners"}</div>
                    </td>
                    <td>{owners[index]?.data ? `${owners[index]!.data!.threshold} of ${owners[index]!.data!.owners.length}` : "—"}</td>
                    <td>{agents[index]?.data ? agents[index]!.data!.data.filter((agent) => agent.status !== "revoked").length : "—"}</td>
                    <td>{status(account)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

export function AccountPage() {
  const { id = "" } = useParams();
  const account = useQuery({ queryKey: ["c-account", id], queryFn: () => consoleApi.account(id) });
  const owners = useQuery({ queryKey: ["c-owners", id], queryFn: () => consoleApi.owners(id), retry: false });
  const roles = useQuery({ queryKey: ["c-roles", id], queryFn: () => consoleApi.roles(id) });
  const agents = useQuery({ queryKey: ["c-agents", id], queryFn: () => consoleApi.agents(id) });
  const { select } = useAccounts();
  if (account.isLoading) return <Loading />;
  if (!account.data) return <ErrorLine error={account.error ?? new Error("No such account")} />;
  const data = account.data;
  const multisig = data.multisig === data.vault;
  return (
    <>
      <PageHead
        eyebrow="Authority / Accounts"
        title={data.name}
        lead={owners.data ? `${owners.data.threshold} of ${owners.data.owners.length} owners sign any change to this account.` : undefined}
        actions={
          <>
            <Link className="kl-btn" to="/authority/roles" onClick={() => select(data.id)}>Roles</Link>
            <Link className="kl-btn kl-btn-primary" to="/authority/owners" onClick={() => select(data.id)}>Owners & recovery</Link>
          </>
        }
      />
      <div className="kl-grid-2">
        <Card title="Account">
          <div className="kl-kv"><span>Status</span><b>{data.status}</b></div>
          <div className="kl-kv"><span>Vault</span><b className="kl-code">{data.vault}</b></div>
          <div className="kl-kv"><span>Owners</span><b>{multisig ? "The vault's own multisig" : <>A DAO: <span className="kl-code">{data.multisig}</span>, not managed in this console</>}</b></div>
          {owners.data?.owner_change_delay_seconds !== undefined ? <div className="kl-kv"><span>Owner change delay</span><b>{duration(owners.data.owner_change_delay_seconds)}</b></div> : null}
          <div className="kl-kv"><span>Code</span><b className="kl-code">{data.code_hash ?? "not read"}</b></div>
          <div className="kl-kv"><span>Created</span><b>{when(data.created_at)}</b></div>
        </Card>
        <Card title="Wallets">
          {data.wallets.length === 0 ? <Empty>No wallet requested yet.</Empty> : data.wallets.map((wallet) => (
            <div key={wallet.network} className="kl-kv">
              <span title={wallet.network}>{wallet.label ?? networkName(wallet.network)}</span>
              <b>{wallet.address ? <Address value={wallet.address} /> : wallet.status}</b>
            </div>
          ))}
        </Card>
        <Card title={`Roles · ${roles.data?.data.length ?? "…"}`}>
          {roles.data?.data.length ? roles.data.data.map((role) => (
            <div key={role.name} className="kl-kv"><span>{role.name}</span><b>{`${role.members.filter((member) => member.active).length} holder(s)${role.enabled ? "" : " · disabled"}`}</b></div>
          )) : <Empty>No role yet.</Empty>}
        </Card>
        <Card title={`Agents · ${agents.data?.data.length ?? "…"}`}>
          {agents.data?.data.length ? agents.data.data.map((agent) => (
            <div key={agent.id} className="kl-kv"><span>{agent.name}</span><b>{agent.roles.join(", ") || agent.status}</b></div>
          )) : <Empty>No agent yet.</Empty>}
        </Card>
      </div>
    </>
  );
}
