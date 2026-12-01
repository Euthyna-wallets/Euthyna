/**
 * The console shell: a white sidebar with the organization and the account, the navigation in two
 * zones (Work: what happens every day; Authority: what owners decide, rarely and signed), then
 * Developers and Settings. Visual reference: the Klaros Console design system.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NavLink, Outlet, useNavigate } from "react-router-dom";

import { authClient } from "../auth.js";
import { WalletProvider } from "../lib/wallet-context.js";
import { setDemoWalletScope } from "../lib/wallet-store.js";
import { AccountProvider, useAccounts } from "./account-context.js";
import { WalletPicker } from "./entry/WalletPicker.js";
import { chooseKind, chooseWallet, chosenWallet, lastKind, type SignerKind } from "./identity.js";
import { usePendingCount } from "./pending.js";
import { Button } from "./ui.js";

type Organization = { id: string; name: string };
const NEW_ORGANIZATION = "__new__";

export const NAV: Array<{ label?: string; items: Array<{ to: string; label: string; count?: "requests" }> }> = [
  { label: "Work", items: [{ to: "/requests", label: "Requests", count: "requests" }, { to: "/members", label: "Members" }, { to: "/journal", label: "Journal" }] },
  { label: "Authority", items: [{ to: "/accounts", label: "Accounts" }, { to: "/authority/roles", label: "Roles & kits" }, { to: "/authority/payees", label: "Payees" }, { to: "/authority/owners", label: "Owners & recovery" }] },
  { label: "Developers", items: [{ to: "/developers/keys", label: "API keys" }, { to: "/developers/webhooks", label: "Webhooks" }] },
  { items: [{ to: "/settings", label: "Settings" }] },
];

/** What owner actions are signed with: the wallet picked (by default the one signed in with) or a passkey. */
function WalletControl() {
  const [kind, setKind] = useState<SignerKind | null>(lastKind());
  const [wallet, setWallet] = useState(chosenWallet());
  const [picking, setPicking] = useState(false);
  return (
    <div className="kl-row" aria-label="Signing wallet">
      <span className="kl-label">Sign with</span>
      <span className="kl-code">{kind === "device" ? "A passkey of this device" : wallet ? wallet.name : "No wallet yet"}</span>
      <Button size="small" onClick={() => setPicking(true)}>
        Change
      </Button>
      {kind !== "device" ? (
        <Button size="small" onClick={() => { chooseKind("device"); setKind("device"); }}>
          Use a passkey
        </Button>
      ) : null}
      {picking ? (
        <WalletPicker
          title="Sign with"
          onClose={() => setPicking(false)}
          onPick={(option) => {
            chooseWallet({ network: option.network, id: option.id, name: option.name });
            setWallet(chosenWallet());
            setKind(option.network);
            setPicking(false);
          }}
        />
      ) : null}
    </div>
  );
}

function Navigation() {
  const pending = usePendingCount();
  return (
    <nav className="kl-nav" aria-label="Console">
      {NAV.map((group, index) => (
        <div key={group.label ?? index}>
          {group.label ? <span className="kl-nav-label">{group.label}</span> : <span style={{ display: "block", height: 14 }} />}
          {group.items.map((item) => (
            <NavLink key={item.to} to={item.to} className={({ isActive }) => (isActive ? "active" : "")}>
              {item.label}
              {item.count === "requests" && pending > 0 ? <span className="kl-n" title="Waiting for a decision">{pending}</span> : null}
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  );
}

function AccountSelect() {
  const { accounts, account, select } = useAccounts();
  if (!accounts.length) return null;
  return (
    <label className="kl-field">
      <span>Account</span>
      <select className="kl-select" value={account?.id ?? ""} onChange={(event) => select(event.target.value)}>
        {accounts.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Shell() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const session = authClient.useSession();
  const organizations = useQuery({ queryKey: ["organizations"], queryFn: async () => (await authClient.organization.list()).data as Organization[] });
  const activeId = session.data?.session.activeOrganizationId;
  const active = organizations.data?.find((organization) => organization.id === activeId) ?? organizations.data?.[0] ?? null;
  const ready = Boolean(active && activeId === active.id);

  useEffect(() => setDemoWalletScope(session.data?.user.id ?? null), [session.data?.user.id]);
  useEffect(() => {
    if (active && activeId !== active.id) void authClient.organization.setActive({ organizationId: active.id }).then(() => session.refetch());
  }, [active?.id, activeId]);

  return (
    <WalletProvider>
      <AccountProvider organizationId={ready && active ? active.id : ""}>
      <div className="kl kl-shell">
        <aside className="kl-side">
          <div className="kl-brand">
            <b>Euthyna</b>
            {active ? (
              <label className="kl-field">
                <span>Organization</span>
                <select
                  className="kl-select"
                  aria-label="Organization"
                  value={active.id}
                  onChange={(event) => {
                    if (event.target.value === NEW_ORGANIZATION) return navigate("/onboarding?new=1");
                    void authClient.organization.setActive({ organizationId: event.target.value }).then(async () => {
                      await organizations.refetch();
                      await session.refetch();
                      await queryClient.resetQueries();
                    });
                  }}
                >
                  {(organizations.data ?? []).map((organization) => (
                    <option key={organization.id} value={organization.id}>
                      {organization.name}
                    </option>
                  ))}
                  <option value={NEW_ORGANIZATION}>+ New organization</option>
                </select>
              </label>
            ) : null}
            {ready ? <AccountSelect /> : null}
          </div>
          {ready ? <Navigation /> : null}
          <div className="kl-side-foot">
            <span className="kl-muted">{session.data?.user.name ?? session.data?.user.email ?? ""}</span>
            <Button size="small" onClick={() => void authClient.signOut().then(() => navigate("/"))}>
              Sign out
            </Button>
          </div>
        </aside>
        <div className="kl-main">
          <div className="kl-topbar">
            <WalletControl />
          </div>
          {ready ? (
            <Outlet />
          ) : (
            <p className="kl-empty" role="status" aria-busy="true">
              Loading…
            </p>
          )}
        </div>
      </div>
      </AccountProvider>
    </WalletProvider>
  );
}
