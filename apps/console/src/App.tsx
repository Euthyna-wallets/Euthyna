import { QueryClientProvider } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";

import { authClient } from "./auth.js";
import { Shell } from "./console/Shell.js";
import { AccountPage, AccountsPage } from "./console/pages/AccountsPage.js";
import { OwnersPage, PayeesPage } from "./console/pages/AuthorityPages.js";
import { KeysPage, WebhooksPage } from "./console/pages/DeveloperPages.js";
import { JournalPage } from "./console/pages/JournalPage.js";
import { MembersPage } from "./console/pages/MembersPage.js";
import { RequestsPage } from "./console/pages/RequestsPage.js";
import { RoleEditorPage, RolesPage as RolesV2Page } from "./console/pages/RolesPage.js";
import { queryClient } from "./lib/query.js";
import { AgentsPage } from "./routes/AgentsPage.js";
import { GovernancePage } from "./routes/GovernancePage.js";
import { SharesPage } from "./routes/SharesPage.js";
import { OnboardingScreen } from "./routes/OnboardingPage.js";
import { SignIn } from "./routes/SignIn.js";
import { WalletPage } from "./routes/WalletPage.js";
import { SuppliersPage } from "./routes/SuppliersPage.js";
import { SettingsPage } from "./routes/SettingsPage.js";
import { CompanyPublicPage } from "./routes/public/CompanyPublicPage.js";
import { ExplorePage } from "./routes/public/ExplorePage.js";
import { AtlantisLanding } from "./routes/public/atlantis/AtlantisLanding.js";
import { WhitepaperPage } from "./routes/public/atlantis/WhitepaperPage.js";
import { MarketPage } from "./routes/public/MarketPage.js";
import { MarketTaskPage } from "./routes/public/MarketTaskPage.js";
import { RobPage } from "./routes/public/RobPage.js";
import { MarketConsolePage } from "./routes/MarketConsolePage.js";
import { RecoverPage } from "./routes/public/RecoverPage.js";

/** While the session loads: the night with the mark, never a blank or legacy screen. */
function Splash({ error }: { error?: string }) {
  return (
    <div className="kl" role={error ? "alert" : "status"} aria-busy={!error} style={{ minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12 }}>
      <b style={{ font: "500 20px/1 var(--font-sans)", letterSpacing: "-0.03em", color: "var(--text)" }}>Euthyna</b>
      <span className="kl-muted">{error ? `Could not reach the console: ${error}` : "Opening the console…"}</span>
    </div>
  );
}

function Gate() {
  const session = authClient.useSession();
  const location = useLocation();
  const organizations = useQuery({
    queryKey: ["organizations"],
    queryFn: async () => (await authClient.organization.list()).data as Array<{ id: string }> | null,
    enabled: Boolean(session.data),
  });
  if (session.isPending) return <Splash />;
  if (!session.data) return <SignIn />;
  if (organizations.isLoading) return <Splash />;
  if (organizations.error) return <Splash error={organizations.error.message} />;
  // One setup path since 31 October: a member without a company goes straight to it.
  if (!organizations.data?.length && location.pathname !== "/onboarding") {
    return <Navigate to="/onboarding" replace />;
  }
  return <Outlet />;
}

/** A new page opens at its top. React Router keeps the scroll of the previous page; a URL with a #section is left to the header. */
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
          {/* Public pages: read from NEAR, no sign-in. */}
          {/* app.euthyna.io opens the console: the gate signs the person in first. */}
          <Route path="/" element={<Navigate to="/requests" replace />} />
          <Route path="/atlantis" element={<AtlantisLanding />} />
          <Route path="/whitepaper" element={<WhitepaperPage />} />
          <Route path="/explore" element={<ExplorePage />} />
          <Route path="/c/:dao" element={<CompanyPublicPage />} />
          <Route path="/market" element={<MarketPage />} />
          <Route path="/market/task/:id" element={<MarketTaskPage />} />
          <Route path="/rob" element={<RobPage />} />
          {/* Signed in, but not a member yet: the new account of a founder. */}
          <Route path="/recover" element={<RecoverPage />} />
          <Route element={<Gate />}>
            <Route path="/choose-path" element={<Navigate to="/onboarding" replace />} />
            {/* Setup is a full screen of its own (design-handoff/app 07 and 17), outside the console shell. */}
            <Route path="/onboarding" element={<OnboardingScreen />} />
            <Route element={<Shell />}>
              {/* Work: every day. */}
              <Route path="/requests" element={<RequestsPage />} />
              <Route path="/members" element={<MembersPage />} />
              <Route path="/journal" element={<JournalPage />} />
              {/* Authority: what owners decide, signed. */}
              <Route path="/accounts" element={<AccountsPage />} />
              <Route path="/accounts/:id" element={<AccountPage />} />
              <Route path="/authority/roles" element={<RolesV2Page />} />
              <Route path="/authority/roles/:name" element={<RoleEditorPage />} />
              <Route path="/authority/payees" element={<PayeesPage />} />
              <Route path="/authority/owners" element={<OwnersPage />} />
              <Route path="/developers/keys" element={<KeysPage />} />
              <Route path="/developers/webhooks" element={<WebhooksPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              {/* Accounts still owned by a DAO, and agent pairing: the earlier screens, kept as they work. */}
              <Route path="/agents" element={<AgentsPage />} />
              <Route path="/wallet" element={<WalletPage />} />
              <Route path="/selling" element={<MarketConsolePage />} />
              <Route path="/governance" element={<GovernancePage />} />
              <Route path="/shares" element={<SharesPage />} />
              <Route path="/suppliers" element={<SuppliersPage />} />
              <Route path="/overview" element={<Navigate to="/requests" replace />} />
              <Route path="/activity" element={<Navigate to="/journal" replace />} />
              <Route path="/roles" element={<Navigate to="/authority/roles" replace />} />
              <Route path="/mandate" element={<Navigate to="/authority/roles" replace />} />
              <Route path="/payments" element={<Navigate to="/journal" replace />} />
              <Route path="/decisions" element={<Navigate to="/governance" replace />} />
              <Route path="*" element={<Navigate to="/requests" replace />} />
            </Route>
          </Route>
        </Routes>
  );
}
