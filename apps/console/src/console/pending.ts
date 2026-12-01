/**
 * What waits for a person, across the organization's accounts: owner actions still short of their
 * signatures, and operations a member asked for that wait for a co-signature or their delay.
 * Read from the API each time; the console keeps no state of its own about them.
 */
import { useQueries } from "@tanstack/react-query";

import { useAccounts } from "./account-context.js";
import { consoleApi, type Account, type Action, type Operation } from "./api.js";

export type Requests = {
  changes: Array<{ account: Account; action: Action }>;
  asks: Array<{ account: Account; operation: Operation }>;
  unreadable: number;
  isLoading: boolean;
  errors: unknown[];
};

/** An operation a person can still act on: prepared (a co-signature may be missing) or queued (its delay runs). */
export const WAITING_OPERATIONS: ReadonlySet<Operation["status"]> = new Set(["prepared", "queued"]);

export function useRequests(): Requests {
  const { accounts } = useAccounts();
  const actions = useQueries({
    queries: accounts.map((account) => ({ queryKey: ["c-actions", account.id], queryFn: () => consoleApi.actions(account.id), refetchInterval: 30_000 })),
  });
  const operations = useQueries({
    queries: accounts.map((account) => ({ queryKey: ["c-operations", account.id], queryFn: () => consoleApi.operations(account.id), refetchInterval: 30_000 })),
  });
  const changes: Requests["changes"] = [];
  const asks: Requests["asks"] = [];
  let unreadable = 0;
  accounts.forEach((account, index) => {
    const page = actions[index]?.data;
    unreadable += page?.unreadable ?? 0;
    for (const action of page?.data ?? []) if (action.status === "awaiting_signatures") changes.push({ account, action });
    for (const operation of operations[index]?.data?.data ?? []) if (WAITING_OPERATIONS.has(operation.status)) asks.push({ account, operation });
  });
  changes.sort((a, b) => a.action.created_at.localeCompare(b.action.created_at));
  asks.sort((a, b) => a.operation.created_at.localeCompare(b.operation.created_at));
  return {
    changes,
    asks,
    unreadable,
    isLoading: actions.some((query) => query.isLoading) || operations.some((query) => query.isLoading),
    errors: [...actions, ...operations].map((query) => query.error).filter(Boolean),
  };
}

export function usePendingCount(): number {
  const requests = useRequests();
  return requests.changes.length + requests.asks.length;
}
