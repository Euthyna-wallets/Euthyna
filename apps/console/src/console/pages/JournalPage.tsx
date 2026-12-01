/** Journal: what members and agents did with each account, as the API records it. */
import { useQueries } from "@tanstack/react-query";

import { useAccounts } from "../account-context.js";
import { consoleApi, type Action, type Operation } from "../api.js";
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

export function actionVerdictOf(action: Pick<Action, "status" | "rule_change">): { kind: VerdictKind; label: string } {
  if (action.rule_change?.state === "queued") return { kind: "hold", label: "Delay" };
  if (action.rule_change?.state === "vetoed") return { kind: "deny", label: "vetoed" };
  switch (action.status) {
    case "executed":
      return { kind: "allow", label: "Done" };
    case "failed":
    case "expired":
      return { kind: "deny", label: action.status };
    case "awaiting_signatures":
      return { kind: "hold", label: "Signatures" };
    default:
      return { kind: "ink", label: action.status };
  }
}

type Entry =
  | { type: "operation"; at: string; account: { id: string; name: string }; operation: Operation }
  | { type: "action"; at: string; account: { id: string; name: string }; action: Action };

export function JournalPage() {
  const { accounts } = useAccounts();
  const pages = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-operations", account.id], queryFn: () => consoleApi.operations(account.id) })) });
  const agents = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-agents", account.id], queryFn: () => consoleApi.agents(account.id), staleTime: 60_000 })) });
  const names = new Map(agents.flatMap((query) => query.data?.data ?? []).map((agent) => [agent.id, agent.name]));
  const changes = useQueries({ queries: accounts.map((account) => ({ queryKey: ["c-actions", account.id], queryFn: () => consoleApi.actions(account.id) })) });
  const rows: Entry[] = accounts
    .flatMap((account, index): Entry[] => [
      ...(pages[index]?.data?.data ?? []).map((operation): Entry => ({ type: "operation", at: operation.created_at, account, operation })),
      ...(changes[index]?.data?.data ?? []).map((action): Entry => ({ type: "action", at: action.created_at, account, action })),
    ])
    .sort((a, b) => b.at.localeCompare(a.at));
  const error = [...pages, ...changes].find((query) => query.error)?.error;
  return (
    <>
      <PageHead eyebrow="Work" title="Journal" lead="Every change the owners made and every operation members and agents asked for, newest first." />
      <ErrorLine error={error} />
      <Card title="Operations" meta={`${rows.length} shown`}>
        {[...pages, ...changes].some((query) => query.isLoading) ? <Loading /> : rows.length === 0 ? <Empty>Nothing yet.</Empty> : (
          <ul className="kl-rows">
            {rows.map((entry) => {
              if (entry.type === "action") {
                const { account, action } = entry;
                const verdict = actionVerdictOf(action);
                return (
                  <li key={`a-${action.id}`}>
                    <span className="kl-code" style={{ width: 140 }}>{when(action.created_at)}</span>
                    <Verdict kind={verdict.kind}>{verdict.label}</Verdict>
                    <span className="kl-text">
                      <strong>{action.summary || action.kind}</strong>
                      <span className="kl-row kl-small kl-muted">
                        <Tag>Owners</Tag>
                        <span>{[account.name, action.failure].filter(Boolean).join(" · ")}</span>
                      </span>
                    </span>
                    {action.transactions[0] ? <span className="kl-code">{action.transactions[0].slice(0, 12)}…</span> : null}
                  </li>
                );
              }
              const { account, operation } = entry;
              const verdict = verdictOf(operation.status);
              return (
                <li key={`o-${operation.id}`}>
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
