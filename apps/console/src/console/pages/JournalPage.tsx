/** Journal: what members and agents did with each account, as the API records it. */
import { useQueries } from "@tanstack/react-query";

import { useAccounts } from "../account-context.js";
import { consoleApi, type Operation } from "../api.js";
import { Card, Empty, ErrorLine, Loading, PageHead, Tag, Verdict, type VerdictKind, when } from "../ui.js";

export function verdictOf(status: Operation["status"]): { kind: VerdictKind; label: string } {
  switch (status) {
    case "confirmed":
      return { kind: "allow", label: "Done" };
    case "refused":
    case "reverted":
    case "failed":
      return { kind: "deny", label: status };
    case "prepared":
    case "queued":
      return { kind: "hold", label: status === "queued" ? "Delay" : "Waiting" };
    case "signed":
    case "sent":
      return { kind: "ink", label: status };
    default:
      return { kind: "outline", label: status };
  }
}

export function JournalPage() {
  const { accounts } = useAccounts();
  const pages = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-operations", account.id], queryFn: () => consoleApi.operations(account.id) })) });
  const agents = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-agents", account.id], queryFn: () => consoleApi.agents(account.id), staleTime: 60_000 })) });
  const names = new Map(agents.flatMap((query) => query.data?.data ?? []).map((agent) => [agent.id, agent.name]));
  const rows = accounts
    .flatMap((account, index) => (pages[index]?.data?.data ?? []).map((operation) => ({ account, operation })))
    .sort((a, b) => b.operation.created_at.localeCompare(a.operation.created_at));
  const error = pages.find((query) => query.error)?.error;
  return (
    <>
      <PageHead eyebrow="Work" title="Journal" lead="Every operation members and agents asked for, newest first, with what the account answered." />
      <ErrorLine error={error} />
      <Card title="Operations" meta={`${rows.length} shown`}>
        {pages.some((query) => query.isLoading) ? <Loading /> : rows.length === 0 ? <Empty>Nothing yet.</Empty> : (
          <ul className="kl-rows">
            {rows.map(({ account, operation }) => {
              const verdict = verdictOf(operation.status);
              return (
                <li key={operation.id}>
                  <span className="kl-code" style={{ width: 140 }}>{when(operation.created_at)}</span>
                  <Verdict kind={verdict.kind}>{verdict.label}</Verdict>
                  <span className="kl-text">
                    <strong>{operation.reference || operation.kind || "Operation"}</strong>
                    <span className="kl-row kl-small kl-muted">
                      {operation.agent_id ? <><span>{names.get(operation.agent_id) ?? "Agent"}</span><Tag>Agent</Tag></> : null}
                      <span>{[account.name, operation.network, operation.refusal].filter(Boolean).join(" · ")}</span>
                    </span>
                  </span>
                  {operation.transaction ? <span className="kl-code">{operation.transaction.slice(0, 12)}…</span> : null}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </>
  );
}
