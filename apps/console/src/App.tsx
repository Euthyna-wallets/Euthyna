import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { KeepersPage, RecoverPage } from "./console/pages/RecoveryPages.js";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";

import { authClient } from "./auth.js";
import { InvitePage, InviteSignIn } from "./console/entry/InvitePage.js";
import { Onboarding } from "./console/entry/Onboarding.js";
import { SignIn } from "./console/entry/SignIn.js";
import { Shell } from "./console/Shell.js";
import { AccountPage, AccountsPage } from "./console/pages/AccountsPage.js";
import { OwnersPage, PayeesPage } from "./console/pages/AuthorityPages.js";
import { KeysPage, WebhooksPage } from "./console/pages/DeveloperPages.js";
import { JournalPage } from "./console/pages/JournalPage.js";
import { MembersPage } from "./console/pages/MembersPage.js";
import { NewAgentPage } from "./console/pages/NewAgentPage.js";
import { RequestsPage } from "./console/pages/RequestsPage.js";
import { RoleEditorPage, RolesPage } from "./console/pages/RolesPage.js";
import { SettingsPage } from "./console/pages/SettingsPage.js";
import { queryClient } from "./lib/query.js";

/** While the session loads: the white page with the name, never a blank screen. */
function Splash({ error }: { error?: string }) {
  return (
    <div className="kl" role={error ? "alert" : "status"} aria-busy={!error} style={{ minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12 }}>
      <b style={{ font: "500 20px/1 var(--font-sans)", letterSpacing: "-0.03em", color: "var(--text)" }}>Euthyna</b>
      <span className="kl-muted">{error ? `Could not reach the console: ${error}` : "Opening the console…"}</span>
    </div>
  );
}

/** Signed in first; a person in no organization yet goes to the first setup. */
function Gate() {
  const session = authClient.useSession();
  const location = useLocation();
  const organizations = useQuery({
    queryKey: ["organizations"],
    queryFn: async () => (await authClient.organization.list()).data as Array<{ id: string }> | null,
    enabled: Boolean(session.data),
  });
  if (session.isPending) return <Splash />;
  const invitation = /^\/invite\/([^/]+)$/.exec(location.pathname)?.[1];
  if (!session.data) return invitation ? <InviteSignIn token={invitation} /> : <SignIn />;
  if (organizations.isLoading) return <Splash />;
  if (organizations.error) return <Splash error={organizations.error.message} />;
  if (!organizations.data?.length && location.pathname !== "/onboarding" && !invitation) return <Navigate to="/onboarding" replace />;
  return <Outlet />;
}

/** A new page opens at its top. */
function ScrollToTopOnNavigate() {
  const { pathname, hash } = useLocation();
  const previous = useRef(pathname);
  useEffect(() => {
    if (previous.current === pathname) return;
    previous.current = pathname;
    if (!hash) window.scrollTo(0, 0);
  }, [pathname, hash]);
  return null;
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ScrollToTopOnNavigate />
        <AppRoutes />
      </BrowserRouter>
    </QueryClientProvider>
  );
}

/** Every page of the console: app.euthyna.io serves them, the root included. */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/recover" element={<RecoverPage />} />
      <Route path="/recovery/keys" element={<KeepersPage />} />
      <Route element={<Gate />}>
        <Route path="/onboarding" element={<Onboarding />} />
        <Route path="/invite/:token" element={<InvitePage />} />
        <Route element={<Shell />}>
          {/* Work: every day. */}
          <Route path="/requests" element={<RequestsPage />} />
          <Route path="/members" element={<MembersPage />} />
          <Route path="/members/new-agent" element={<NewAgentPage />} />
          <Route path="/journal" element={<JournalPage />} />
          {/* Authority: what owners decide, signed. */}
          <Route path="/accounts" element={<AccountsPage />} />
          <Route path="/accounts/:id" element={<AccountPage />} />
          <Route path="/authority/roles" element={<RolesPage />} />
          <Route path="/authority/roles/:name" element={<RoleEditorPage />} />
          <Route path="/authority/payees" element={<PayeesPage />} />
          <Route path="/authority/owners" element={<OwnersPage />} />
          <Route path="/developers/keys" element={<KeysPage />} />
          <Route path="/developers/webhooks" element={<WebhooksPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/requests" replace />} />
        </Route>
      </Route>
    </Routes>
  );
}
