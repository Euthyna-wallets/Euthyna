/**
 * Requests: the one inbox. Two kinds, one place: what a member asked for (an operation waiting for
 * a co-signature or its delay), and what would change who holds authority (owner actions waiting
 * for the owners' signatures, applied after the account's delay).
 */
import { PersonName } from "../people.js";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";

import { useWallets } from "../../lib/wallet-context.js";
import { signVaultCall } from "../../wallets.js";
import { useAccounts } from "../account-context.js";
import { consoleApi, type Action, type HeldOperation, type Operation } from "../api.js";
import { useRequests } from "../pending.js";
import type { SignerKind } from "../identity.js";
import { SignDialog } from "../SignDialog.js";
import { actionInClear, signOwnerAction } from "../sign.js";
import { Button, Card, Empty, ErrorLine, KpiStrip, Loading, PageHead, Tag, Verdict, when } from "../ui.js";

/** The vault's operation id, as its methods take it: 32 bytes. */
export function opIdBytes(id: string): number[] {
  const hex = id.replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("not an operation id");
  return Array.from({ length: 32 }, (_, index) => parseInt(hex.slice(index * 2, index * 2 + 2), 16));
}

function ChangeRow({ action, accountName }: { action: Action; accountName: string }) {
  const queryClient = useQueryClient();
  const [signing, setSigning] = useState(false);
  const lines = actionInClear(action);
  async function sign(kind: SignerKind) {
    await signOwnerAction(action, undefined, undefined, kind);
    await queryClient.invalidateQueries({ queryKey: ["c-actions", action.account_id] });
  }
  return (
    <li>
      <span className="kl-text">
        <span className="kl-row">
          <Verdict kind="ink">{`${action.signatures.length} of ${action.threshold}`}</Verdict>
          <strong>{action.summary}</strong>
        </span>
        <span className="kl-sub">{`${accountName} · proposed ${when(action.created_at)} · expires ${when(action.expires_at)}`}</span>
        {action.signatures.length ? (
          <span className="kl-row kl-small">
            <span className="kl-muted">Signed by</span>
            {action.signatures.map((signature) => <PersonName key={signature.owner_id} address={signature.owner_id} />)}
          </span>
        ) : null}
        {lines.length ? (
          <span className="kl-small kl-muted" aria-label="The action in clear">
            {lines.join(" · ")}
          </span>
        ) : null}
      </span>
      {signing ? <SignDialog title={action.summary} lines={lines} onSign={sign} onClose={() => setSigning(false)} /> : null}
      {action.owner_action ? (
        <Button variant="primary" size="small" onClick={() => setSigning(true)}>
          Sign
        </Button>
      ) : (
        <span className="kl-label" title="Accounts owned by a DAO are not managed in this console">Owned by a DAO</span>
      )}
    </li>
  );
}

function AskRow({ operation, accountName, vault, agentName }: { operation: Operation; accountName: string; vault: string; agentName: string | null }) {
  const wallets = useWallets();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<"co_sign" | "veto_operation" | null>(null);
  const [error, setError] = useState<unknown>(null);
  async function decide(method: "co_sign" | "veto_operation") {
    setBusy(method);
    setError(null);
    try {
      if (!wallets.nearAccountId) throw new Error("Connect your wallet first: the vault checks who decides.");
      await signVaultCall(wallets.nearAccountId, vault, method, { op_id: opIdBytes(operation.id) });
      await queryClient.invalidateQueries({ queryKey: ["c-operations", operation.account_id] });
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(null);
    }
  }
  return (
    <li>
      <span className="kl-text">
        <span className="kl-row">
          <Verdict kind="hold">{operation.status === "queued" ? "Delay" : "Waiting"}</Verdict>
          <strong>{operation.reference || operation.kind || "Operation"}</strong>
        </span>
        <span className="kl-row kl-small kl-muted">
          <span>{agentName ?? "A member"}</span>
          {operation.agent_id ? <Tag>Agent</Tag> : null}
          <span>{`· ${accountName}${operation.network ? ` · ${operation.network}` : ""} · ${when(operation.created_at)}`}</span>
        </span>
        <span className="kl-small kl-muted">
          {operation.status === "queued" ? "Runs when its delay ends, unless it is vetoed." : "Waits for a co-signature if its role asks for one; a member of the co-signing role decides."}
        </span>
        <ErrorLine error={error} />
      </span>
      <span className="kl-row">
        {operation.status === "prepared" ? (
          <Button variant="primary" size="small" disabled={busy !== null} onClick={() => void decide("co_sign")}>
            {busy === "co_sign" ? "Signing…" : "Co-sign"}
          </Button>
        ) : null}
        <Button variant="danger" size="small" disabled={busy !== null} onClick={() => void decide("veto_operation")}>
          {busy === "veto_operation" ? "Vetoing…" : "Veto"}
        </Button>
      </span>
    </li>
  );
}

const HELD_KINDS: Record<HeldOperation["kind"], string> = {
  typed_data: "EIP-712 signature",
  hyperliquid: "Hyperliquid action",
  near_transfer: "NEAR transfer",
  near_call: "NEAR call",
  solana: "Solana transfer",
  solana_program: "Solana program call",
  unknown: "Operation",
};

/**
 * An agent's operation its role holds. The owners co-sign it with an owner action (one owner who is
 * a person signs, any wallet); a member of the co-signing role with a NEAR account may co-sign on
 * the vault directly. Euthyna starts it once due.
 */
function HeldRow({ hold, accountId, accountName, vault }: { hold: HeldOperation; accountId: string; accountName: string; vault: string }) {
  const wallets = useWallets();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [action, setAction] = useState<Action | null>(null);
  async function coSign() {
    setBusy(true);
    setError(null);
    try {
      setAction(await consoleApi.coSign(accountId, hold.id));
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }
  async function coSignWithNear() {
    setBusy(true);
    setError(null);
    try {
      if (!wallets.nearAccountId) throw new Error("Connect a NEAR wallet first: the vault checks who co-signs.");
      await signVaultCall(wallets.nearAccountId, vault, "co_sign_held", { op_id: opIdBytes(hold.id) });
      await queryClient.invalidateQueries({ queryKey: ["c-holds"] });
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }
  async function sign(kind: SignerKind) {
    if (!action) return;
    await signOwnerAction(action, undefined, undefined, kind);
    setAction(null);
    await queryClient.invalidateQueries({ queryKey: ["c-holds"] });
    await queryClient.invalidateQueries({ queryKey: ["c-actions", accountId] });
  }
  const waiting = hold.waiting_for.includes("co-signature")
    ? "Waits for a co-signature: one owner, or a member of the co-signing role."
    : hold.waiting_for.includes("delay")
      ? `Starts after ${when(hold.release_after)}, unless the agent is suspended.`
      : "Due: Euthyna starts it within a minute.";
  return (
    <li>
      <span className="kl-text">
        <span className="kl-row">
          <Verdict kind="hold">{hold.waiting_for.includes("co-signature") ? "Co-sign" : "Delay"}</Verdict>
          <strong>{HELD_KINDS[hold.kind]}</strong>
        </span>
        <span className="kl-row kl-small kl-muted">
          <PersonName address={hold.member} />
          <Tag>{hold.role}</Tag>
          <span>{`· ${accountName} · expires ${when(hold.expires_at)}`}</span>
        </span>
        <span className="kl-small kl-muted">{hold.cosigned_by ? `Co-signed by ${hold.cosigned_by === vault ? "the owners" : hold.cosigned_by}. ${waiting}` : waiting}</span>
        <ErrorLine error={error} />
      </span>
      {action ? <SignDialog title={action.summary} lines={actionInClear(action)} onSign={sign} onClose={() => setAction(null)} /> : null}
      {hold.waiting_for.includes("co-signature") ? (
        <span className="kl-row">
          <Button variant="primary" size="small" disabled={busy} onClick={() => void coSign()}>
            {busy ? "Preparing…" : "Co-sign"}
          </Button>
          {wallets.nearAccountId ? (
            <Button size="small" disabled={busy} onClick={() => void coSignWithNear()}>
              With NEAR
            </Button>
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

export function RequestsPage() {
  const { accounts } = useAccounts();
  const requests = useRequests();
  const agents = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-agents", account.id], queryFn: () => consoleApi.agents(account.id), staleTime: 60_000 })) });
  const agentNames = new Map(agents.flatMap((query) => query.data?.data ?? []).map((agent) => [agent.id, agent.name]));
  const accountById = new Map(accounts.map((account) => [account.id, account]));
  const agentCount = agents.reduce((sum, query) => sum + (query.data?.data.filter((agent) => agent.status !== "revoked").length ?? 0), 0);
  const waiting = requests.changes.length + requests.asks.length + requests.holds.length;
  return (
    <>
      <PageHead eyebrow="Work" title="Requests" lead="What members asked for, and what would change who holds authority. You decide here." />
      <KpiStrip
        items={[
          { label: "Waiting", value: String(waiting), ink: waiting > 0, note: waiting ? `oldest ${when(requests.asks[0]?.operation.created_at ?? requests.changes[0]?.action.created_at)}` : "nothing to decide" },
          { label: "Accounts", value: String(accounts.length) },
          { label: "Agents", value: String(agentCount), note: "not revoked" },
        ]}
      />
      {requests.errors.length ? <ErrorLine error={requests.errors[0]} /> : null}
      {requests.unreadable ? <p className="kl-notice">{`${requests.unreadable} owner action${requests.unreadable > 1 ? "s" : ""} could not be read on chain just now and ${requests.unreadable > 1 ? "are" : "is"} not shown.`}</p> : null}
      <Card title={`A member asks · ${requests.asks.length}`} raised={requests.asks.length > 0}>
        {requests.isLoading ? <Loading /> : requests.asks.length === 0 ? <Empty>No operation waits for a person.</Empty> : (
          <ul className="kl-rows">
            {requests.asks.map(({ account, operation }) => (
              <AskRow key={operation.id} operation={operation} accountName={account.name} vault={account.vault} agentName={operation.agent_id ? agentNames.get(operation.agent_id) ?? null : null} />
            ))}
          </ul>
        )}
      </Card>
      {requests.holds.length ? (
        <Card title={`Held by a role · ${requests.holds.length}`} meta="Above a role's threshold · nothing is signed before" raised>
          <ul className="kl-rows">
            {requests.holds.map(({ account, hold }) => (
              <HeldRow key={hold.id} hold={hold} accountId={account.id} accountName={account.name} vault={account.vault} />
            ))}
          </ul>
        </Card>
      ) : null}
      <Card title={`Authority changes · ${requests.changes.length}`} meta="Signed by owners · applied after the account's delay">
        {requests.isLoading ? <Loading /> : requests.changes.length === 0 ? <Empty>No change waits for the owners.</Empty> : (
          <ul className="kl-rows">
            {requests.changes.map(({ action }) => (
              <ChangeRow key={action.id} action={action} accountName={accountById.get(action.account_id)?.name ?? action.account_id} />
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
