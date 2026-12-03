/** Accounts: each company account, its wallets, owners and agents. */
import { DappsCard } from "../dapps.js";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";

import { useAccounts } from "../account-context.js";
import { consoleApi, type Account, type VaultVersion } from "../api.js";
import { PersonName } from "../people.js";
import { Address, Button, Card, Empty, ErrorLine, Loading, PageHead, Verdict, duration, networkName, when } from "../ui.js";
import { BankCard } from "./BankCard.js";
import { BitcoinCard } from "./BitcoinCard.js";

function status(account: Account) {
  return account.status === "active" ? <Verdict kind="pass">Active</Verdict> : account.status === "paused" ? <Verdict kind="deny">Paused</Verdict> : <Verdict kind="outline">{account.status}</Verdict>;
}

/** The account's wallets as people read them: every EVM chain shares one address, so they are one line. */
type WalletLine = { key: string; name: string; note: string | null; address: string | null; status: string };

/**
 * One line per address. On NEAR there are two: the vault itself (it holds the account's NEAR and
 * tokens, and roles act from it) and, once added, the address for dApps (labelled `apps`).
 */
export function walletLines(wallets: Account["wallets"]): WalletLine[] {
  const evm = wallets.filter((wallet) => wallet.network.startsWith("eip155:"));
  const others = wallets.filter((wallet) => !wallet.network.startsWith("eip155:"));
  const lines: WalletLine[] = [];
  if (evm.length) {
    const address = evm.find((wallet) => wallet.address)?.address ?? null;
    lines.push({ key: "evm", name: "EVM", note: `Same address on ${evm.map((wallet) => networkName(wallet.network)).join(", ")} and every EVM chain`, address, status: address ? "active" : "requested" });
  }
  const nearApps = others.some((wallet) => wallet.network.startsWith("near:") && wallet.label === "apps");
  for (const wallet of others) {
    const near = wallet.network.startsWith("near:");
    const apps = near && wallet.label === "apps";
    lines.push({
      key: `${wallet.network}:${wallet.label ?? ""}`,
      name: apps ? `${networkName(wallet.network)} · dApps` : wallet.label ?? networkName(wallet.network),
      note: apps
        ? "Signs in to NEAR dApps (WalletConnect); its key is derived by NEAR MPC, each transaction signed by the owners"
        : near && nearApps ? "The vault itself: it holds the account's NEAR and tokens, roles act from it" : null,
      address: wallet.address,
      status: wallet.status,
    });
  }
  return lines;
}

/** The account's code against the published versions: which one it runs, if any. */
export function versionOf(codeHash: string | null, versions: VaultVersion[] | undefined): { known: VaultVersion | null; latest: boolean; newest: VaultVersion | null } {
  if (!codeHash || !versions?.length) return { known: null, latest: false, newest: null };
  const known = versions.find((version) => version.code_hash === codeHash) ?? null;
  const newest = versions.reduce((best, version) => (version.number > best.number ? version : best), versions[0]!);
  return { known, latest: Boolean(known && known.number === newest.number), newest };
}

const SOURCE = "https://github.com/Euthyna-wallets/euthyna/tree/main/contracts/vault";

function VersionLine({ accountId, codeHash, canUpgrade }: { accountId: string; codeHash: string | null; canUpgrade: boolean }) {
  const versions = useQuery({ queryKey: ["c-vault-versions"], queryFn: consoleApi.vaultVersions, staleTime: 600_000, retry: false });
  const { known, latest, newest } = versionOf(codeHash, versions.data?.data);
  const queryClient = useQueryClient();
  const upgrade = useMutation({
    mutationFn: (hash: string) => consoleApi.upgradeVault(accountId, hash),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-actions", accountId] }),
  });
  return (
    <div className="kl-kv">
      <span>Version</span>
      <b className="kl-stack" style={{ gap: 6 }}>
        {!codeHash ? <span className="kl-muted">Not read yet</span> : known ? (
          <span className="kl-row">
            <span>{`Version ${known.number} · ${when(known.published_at)}`}</span>
            <Verdict kind="pass">Verified</Verdict>
            {latest ? null : <Verdict kind="outline">A newer version exists</Verdict>}
          </span>
        ) : (
          <span className="kl-row"><span>Unknown version</span><Verdict kind="deny">Not a published build</Verdict></span>
        )}
        {known?.notes ? <span className="kl-small kl-muted">{known.notes}</span> : null}
        {known && !latest && newest && canUpgrade ? (
          upgrade.data ? (
            <span className="kl-small">{`Proposed: the owners sign it in Requests, then it waits the account's delay. `}<Link to="/requests">Open Requests</Link></span>
          ) : (
            <span className="kl-stack" style={{ gap: 4 }}>
              <span className="kl-row">
                <Button size="small" variant="primary" disabled={upgrade.isPending} onClick={() => upgrade.mutate(newest.code_hash)}>{`Move to version ${newest.number}`}</Button>
              </span>
              {newest.notes ? <span className="kl-small kl-muted">{newest.notes}</span> : null}
              <ErrorLine error={upgrade.error} />
            </span>
          )
        ) : null}
        <span className="kl-small"><a href={SOURCE} target="_blank" rel="noreferrer">Source code</a>{" · built reproducibly: the same source gives the same code"}</span>
        {codeHash ? (
          <details className="kl-details">
            <summary>Code hash</summary>
            <span className="kl-code" style={{ overflowWrap: "anywhere" }}>{codeHash}</span>
          </details>
        ) : null}
      </b>
    </div>
  );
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
          <div className="kl-kv">
            <span>{owners.data ? `Owners · ${owners.data.threshold} of ${owners.data.owners.length} sign` : "Owners"}</span>
            <b className="kl-stack" style={{ gap: 6 }}>
              {!multisig ? <>A DAO, not managed in this console</> : owners.data?.owners.length ? owners.data.owners.map((owner) => (
                <span key={owner.id}><PersonName address={owner.address} label={owner.label} /></span>
              )) : owners.isLoading ? "…" : "Not read"}
            </b>
          </div>
          {owners.data?.owner_change_delay_seconds !== undefined ? <div className="kl-kv"><span>Owner change delay</span><b>{duration(owners.data.owner_change_delay_seconds)}</b></div> : null}
          <VersionLine accountId={data.id} codeHash={data.code_hash} canUpgrade={multisig} />
          <div className="kl-kv"><span>Created</span><b>{when(data.created_at)}</b></div>
        </Card>
        <Card title="Wallets">
          {data.wallets.length === 0 ? <Empty>No wallet requested yet.</Empty> : walletLines(data.wallets).map((line) => (
            <div key={line.key} className="kl-kv">
              <span className="kl-stack" style={{ gap: 4 }}>
                <span>{line.name}</span>
                {line.note ? <span className="kl-small kl-muted">{line.note}</span> : null}
              </span>
              <b>{line.address ? <Address value={line.address} full /> : line.status === "requested" ? "Being made" : line.status}</b>
            </div>
          ))}
        </Card>
        {multisig ? (
          <Card title="Apps">
            <DappsCard account={data} />
          </Card>
        ) : null}
        <BitcoinCard account={data} canSend={multisig} />
        <BankCard account={data} />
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
