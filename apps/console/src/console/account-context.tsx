/**
 * The organization's accounts and the one the console is looking at. The choice is kept per
 * organization in this browser only: it decides what is shown, never what is allowed.
 */
import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import { consoleApi, type Account } from "./api.js";

type AccountContextValue = {
  accounts: Account[];
  account: Account | null;
  select: (id: string) => void;
  isLoading: boolean;
  error: unknown;
};

const AccountContext = createContext<AccountContextValue>({ accounts: [], account: null, select: () => {}, isLoading: false, error: null });

const storageKey = (organizationId: string) => `euthyna.account.${organizationId}`;

function remembered(organizationId: string): string | null {
  try {
    return localStorage.getItem(storageKey(organizationId));
  } catch {
    return null;
  }
}

export function AccountProvider({ organizationId, children }: { organizationId: string; children: ReactNode }) {
  const accounts = useQuery({ queryKey: ["c-accounts", organizationId], queryFn: consoleApi.accounts, enabled: Boolean(organizationId) });
  const [selected, setSelected] = useState<string | null>(() => remembered(organizationId));
  useEffect(() => setSelected(remembered(organizationId)), [organizationId]);
  const value = useMemo<AccountContextValue>(() => {
    const list = accounts.data?.data ?? [];
    const account = list.find((item) => item.id === selected) ?? list[0] ?? null;
    return {
      accounts: list,
      account,
      isLoading: accounts.isLoading,
      error: accounts.error,
      select: (id) => {
        setSelected(id);
        try {
          localStorage.setItem(storageKey(organizationId), id);
        } catch {
          // Private browsing: the choice lasts for this page only.
        }
      },
    };
  }, [accounts.data, accounts.isLoading, accounts.error, selected, organizationId]);
  return <AccountContext.Provider value={value}>{children}</AccountContext.Provider>;
}

export function useAccounts(): AccountContextValue {
  return useContext(AccountContext);
}
