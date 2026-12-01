// @vitest-environment jsdom
import { ownerChallenge, type OwnerActionInClear } from "@euthyna/sdk/owner-actions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountProvider } from "./account-context.js";

vi.mock("../lib/wallet-context.js", () => ({
  WalletProvider: ({ children }: { children: unknown }) => children,
  useWallets: () => ({ nearAccountId: "ana.testnet", nearConnected: true, connecting: false, connectNear: async () => {}, refresh: async () => {} }),
}));
import type { Account, Action, Agent, Role } from "./api.js";
import { actionVerdictOf, verdictOf } from "./pages/JournalPage.js";
import { buildMembers, MembersPage } from "./pages/MembersPage.js";
import { opIdBytes, RequestsPage } from "./pages/RequestsPage.js";
import { RoleEditorPage, newBlock, safeguardsInput } from "./pages/RolesPage.js";
import { NAV } from "./Shell.js";
import { signOwnerAction } from "./sign.js";

const account = (id: string, name: string): Account => ({
  id,
  name,
  status: "active",
  vault: `${id}.vault.testnet`,
  multisig: `${id}.vault.testnet`,
  code_hash: null,
  wallets: [{ network: "eip155:84532", chain_id: 84532, address: "0x00000000000000000000000000000000000000aa", label: "Base", status: "active" }],
  created_at: "2026-11-01T00:00:00.000Z",
});
const role = (name: string, members: Array<[string, "agent" | "human"]>, coSign: string | null = null): Role => ({
  name,
  enabled: true,
  members: members.map(([address, kind]) => ({ account: address, kind, active: true, starts_at: null, ends_at: null, max_uses: null, used_uses: 0, reserved_uses: 0 })),
  evm: [],
  solana: [],
  near: [],
  bank: null,
  delay: null,
  co_sign: coSign ? { above: "1", role: coSign } : null,
  velocity: null,
  evm_fees: { gas_limit: "1", max_fee_per_gas: "1", max_priority_fee_per_gas: "1", max_total_fee: "1" },
  allowances: [],
});
const agent = (id: string, name: string, address: string, roles: string[]): Agent => ({ id, name, address, status: "active", roles, created_at: "2026-11-02T00:00:00.000Z" });

const inClear: OwnerActionInClear = {
  vault: "a1.vault.testnet",
  action_id: "11".repeat(32),
  expires_at_ns: "1800000000000000000",
  action: { SetOwnerDelay: { seconds: "172800" } },
};
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const multisigAction = (overrides: Partial<Action> = {}): Action => ({
  id: "act-1",
  account_id: "a1",
  kind: "owners.delay",
  summary: "Wait 48 h before an owner change",
  status: "awaiting_signatures",
  threshold: 2,
  multisig: "a1.vault.testnet",
  proposal_id: null,
  payloads: [
    { owner_id: "ed25519:Owner1", kind: "message", message: "Euthyna: Wait 48 h", recipient: inClear.vault, nonce: base64(ownerChallenge(inClear)) },
    { owner_id: "ed25519:Owner2", kind: "message", message: "Euthyna: Wait 48 h", recipient: inClear.vault, nonce: base64(ownerChallenge(inClear)) },
  ],
  signatures: [],
  rule_change: null,
  transactions: [],
  failure: null,
  owner_action: inClear,
  created_at: "2026-12-01T08:00:00.000Z",
  expires_at: "2026-12-08T08:00:00.000Z",
  ...overrides,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** The API as these screens reach it, answered from a table of paths. */
function stubApi(routes: Record<string, unknown>) {
  const calls: Array<{ method: string; path: string; body: unknown; headers: Record<string, string> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, "http://console.test");
    const path = `${url.pathname}${url.search}`.replace(/^\/v1\/console\/api/, "");
    const method = init.method ?? "GET";
    calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : null, headers: (init.headers ?? {}) as Record<string, string> });
    const key = `${method} ${path}`;
    const found = Object.entries(routes).find(([pattern]) => pattern === key || (pattern.endsWith("*") && key.startsWith(pattern.slice(0, -1))));
    if (!found) return new Response(JSON.stringify({ error: { code: "not_found", message: `no stub for ${key}` } }), { status: 404 });
    return new Response(JSON.stringify(found[1]), { status: 200, headers: { "content-type": "application/json" } });
  }));
  return calls;
}

function renderAt(path: string, routes: Array<[string, ReactElement]>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AccountProvider organizationId="org-1">
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            {routes.map(([pattern, element]) => <Route key={pattern} path={pattern} element={element} />)}
          </Routes>
        </MemoryRouter>
      </AccountProvider>
    </QueryClientProvider>,
  );
}

describe("the console's navigation", () => {
  it("has the two zones, then developers and settings", () => {
    expect(NAV.map((group) => group.label ?? "")).toEqual(["Work", "Authority", "Developers", ""]);
    expect(NAV[0]!.items.map((item) => item.label)).toEqual(["Requests", "Members", "Journal"]);
    expect(NAV[1]!.items.map((item) => item.label)).toEqual(["Accounts", "Roles & kits", "Payees", "Owners & recovery"]);
  });
});

describe("members: people and agents under one model", () => {
  it("reads roles, ownership and co-signing from the accounts, and tags agents", () => {
    const a1 = account("a1", "Treasury");
    const members = buildMembers({
      people: [{ id: "u1", nearAccountId: "ana.testnet", name: "Ana", role: "owner" }, { id: "u2", nearAccountId: null, name: "Lina", role: "member" }],
      accounts: [{
        account: a1,
        agents: [agent("g1", "billing-agent", "billing.agents.testnet", ["payments"]), agent("g2", "ops-agent", "ops.agents.testnet", ["finance"])],
        roles: [role("payments", [["billing.agents.testnet", "agent"], ["ana.testnet", "human"]], "finance"), role("finance", [["ops.agents.testnet", "agent"]])],
        owners: ["ana.testnet"],
      }],
    });
    const byName = Object.fromEntries(members.map((member) => [member.name, member]));
    expect(byName["Ana"]).toMatchObject({ agent: false, authority: ["Owner · Treasury"] });
    expect(byName["Ana"]!.roles.map((held) => held.role)).toEqual(["payments"]);
    expect(byName["Lina"]).toMatchObject({ agent: false, roles: [], authority: [] });
    expect(byName["billing-agent"]).toMatchObject({ agent: true, authority: [] });
    // ops-agent holds the role that co-signs payments: it approves, and it shows.
    expect(byName["ops-agent"]).toMatchObject({ agent: true, authority: ["Co-signs · Treasury"] });
  });

  it("lists people and agents together, the agents tagged", async () => {
    stubApi({
      "GET /accounts?limit=100": { data: [account("a1", "Treasury")], next_cursor: null },
      "GET /v1/console/people": { data: [{ id: "u1", name: "Ana Ruiz", role: "owner", wallets: [{ kind: "near", id: "ana.testnet" }], device_keys: 0, signed_in: true, you: true }] },
      "GET /accounts/a1/agents": { data: [agent("g1", "billing-agent", "billing.agents.testnet", ["payments"])] },
      "GET /accounts/a1/roles": { data: [role("payments", [["billing.agents.testnet", "agent"]])] },
      "GET /accounts/a1/owners": { multisig: "a1.vault.testnet", threshold: 1, owners: [{ id: "ed25519:K", kind: "wallet", label: "k", address: "ed25519:K" }] },
    });
    renderAt("/members", [["/members", <MembersPage />]]);
    expect(await screen.findByText("billing-agent")).toBeTruthy();
    expect(screen.getByText("Ana Ruiz")).toBeTruthy();
    expect(screen.getAllByText("Agent").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText("billing-agent"));
    expect(await screen.findByText("Try the call")).toBeTruthy();
  });
});

describe("members: adding people and their console role", () => {
  const base = {
    "GET /accounts?limit=100": { data: [account("a1", "Treasury")], next_cursor: null },
    "GET /v1/console/people": { data: [
      { id: "u1", name: "Ana Ruiz", role: "owner", wallets: [{ kind: "near", id: "ana.testnet" }], device_keys: 0, signed_in: true, you: true },
      { id: "u2", name: "Marc", role: "member", wallets: [{ kind: "near", id: "marc.testnet" }], device_keys: 0, signed_in: false, you: false },
    ] },
    "GET /accounts/a1/agents": { data: [] },
    "GET /accounts/a1/roles": { data: [] },
    "GET /accounts/a1/owners": { multisig: "a1.vault.testnet", threshold: 1, owners: [] },
  };

  it("invites by email or adds by wallet from one window, and says the console role gives no right on accounts", async () => {
    const calls = stubApi({ ...base, "GET /v1/console/invitations": { data: [] }, "POST /v1/console/invitations": { data: [] }, "POST /v1/console/people": { data: [] } });
    renderAt("/members", [["/members", <MembersPage />]]);
    fireEvent.click(await screen.findByRole("button", { name: "Add a person" }));
    const dialog = screen.getByRole("dialog", { name: "Add a person" });
    expect(dialog.textContent).toContain("gives no right on accounts");
    fireEvent.change(screen.getByPlaceholderText("Ana Ruiz"), { target: { value: "Lina" } });
    fireEvent.change(screen.getByPlaceholderText("ana@company.com · name.near · 0x…"), { target: { value: "Lina@Acme.com" } });
    expect(dialog.textContent).toContain("expires in 7 days");
    fireEvent.click(screen.getByRole("button", { name: "Send the invitation" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST" && call.path === "/v1/console/invitations")?.body).toEqual({ email: "lina@acme.com", name: "Lina", role: "member" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Add a person" }));
    fireEvent.change(screen.getByPlaceholderText("ana@company.com · name.near · 0x…"), { target: { value: "zoe.near" } });
    fireEvent.change(screen.getByDisplayValue("Member"), { target: { value: "admin" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST" && call.path === "/v1/console/people")?.body).toEqual({ wallet: "zoe.near", role: "admin" }));
  });

  it("lists pending invitations to resend or cancel, and changes a person's role from their panel", async () => {
    const calls = stubApi({
      ...base,
      "GET /v1/console/invitations": { data: [{ id: "i1", email: "lina@acme.com", name: "Lina", role: "admin", status: "pending", expires_at: "2026-12-08T10:00:00.000Z", created_at: "2026-12-01T10:00:00.000Z" }] },
      "POST /v1/console/invitations/i1/resend": { data: [] },
      "PUT /v1/console/people/u2/role": { data: [] },
    });
    renderAt("/members", [["/members", <MembersPage />]]);
    expect(await screen.findByText("Pending invitations")).toBeTruthy();
    expect(screen.getByText("Lina")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resend" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/v1/console/invitations/i1/resend")).toBe(true));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();

    fireEvent.click(screen.getByText("Marc"));
    fireEvent.change(await screen.findByLabelText("Console role of Marc"), { target: { value: "admin" } });
    await waitFor(() => expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ role: "admin" }));
    expect(screen.getByRole("button", { name: "Remove from the organization" })).toBeTruthy();
  });
});

describe("requests: one inbox, two kinds", () => {
  it("shows what members ask and what owners must sign, across accounts", async () => {
    stubApi({
      "GET /accounts?limit=100": { data: [account("a1", "Treasury")], next_cursor: null },
      "GET /accounts/a1/actions?limit=30": { data: [multisigAction(), multisigAction({ id: "act-2", status: "executed", summary: "Done already" })], unreadable: 0 },
      "GET /operations?limit=50&account_id=a1": {
        data: [
          { id: "ab".repeat(32), account_id: "a1", agent_id: "g1", kind: "transfer", status: "prepared", reference: "Pay 1,200 USDC to Hetzner", network: "eip155:84532", transaction: null, refusal: null, created_at: "2026-12-01T07:00:00.000Z", updated_at: "2026-12-01T07:00:00.000Z" },
          { id: "cd".repeat(32), account_id: "a1", agent_id: "g1", kind: "transfer", status: "confirmed", reference: "Paid OpenRouter", network: "eip155:84532", transaction: "0x1", refusal: null, created_at: "2026-12-01T06:00:00.000Z", updated_at: "2026-12-01T06:00:00.000Z" },
        ],
        next_cursor: null,
      },
      "GET /accounts/a1/agents": { data: [agent("g1", "billing-agent", "billing.agents.testnet", ["payments"])] },
    });
    renderAt("/requests", [["/requests", <RequestsPage />]]);
    expect(await screen.findByText("Pay 1,200 USDC to Hetzner")).toBeTruthy();
    expect(await screen.findByText("Wait 48 h before an owner change")).toBeTruthy();
    expect(screen.queryByText("Done already")).toBeNull();
    expect(screen.queryByText("Paid OpenRouter")).toBeNull();
    expect(screen.getByText("Co-sign")).toBeTruthy();
    expect(screen.getByText("Sign")).toBeTruthy();
    expect(screen.getByText("0 of 2")).toBeTruthy();
    // The action in clear, from the action itself.
    expect(screen.getByLabelText("The action in clear").textContent).toMatch(/172800 s/);
  });

  it("turns an operation id into the 32 bytes the vault takes", () => {
    expect(opIdBytes(`0x${"01".repeat(32)}`)).toEqual(Array(32).fill(1));
    expect(() => opIdBytes("nope")).toThrow();
  });
});

describe("an owner signs an action of the vault's multisig", () => {
  it("checks the challenge, signs with the owner's wallet and relays the signature", async () => {
    const sign = vi.fn(async () => ({ accountId: "ana.testnet", publicKey: "ed25519:Owner2", signature: "c2ln" }));
    const relay = vi.fn(async () => multisigAction({ signatures: [{ owner_id: "ed25519:Owner2", at: null }] }));
    await signOwnerAction(multisigAction(), sign, relay);
    expect(sign).toHaveBeenCalledWith({ message: "Euthyna: Wait 48 h", recipient: inClear.vault, nonceBase64: base64(ownerChallenge(inClear)) });
    expect(relay).toHaveBeenCalledWith("act-1", "ed25519:Owner2", "c2ln");
  });

  it("signs nothing when the message is not this action's", async () => {
    const sign = vi.fn();
    const forged = multisigAction();
    forged.payloads = forged.payloads.map((payload) => ({ ...payload, nonce: base64(new Uint8Array(32)) }));
    await expect(signOwnerAction(forged, sign as never, vi.fn() as never)).rejects.toThrow(/challenge/);
    expect(sign).not.toHaveBeenCalled();
  });

  it("refuses a key that is not an owner, and a DAO's action", async () => {
    const sign = vi.fn(async () => ({ accountId: "eve.testnet", publicKey: "ed25519:Eve", signature: "x" }));
    const relay = vi.fn();
    await expect(signOwnerAction(multisigAction(), sign, relay as never)).rejects.toThrow(/not an owner/);
    expect(relay).not.toHaveBeenCalled();
    await expect(signOwnerAction(multisigAction({ owner_action: null }), sign, relay as never)).rejects.toThrow(/DAO/);
  });
});

describe("the role editor", () => {
  it("writes blank safeguards as none, and hours as seconds", () => {
    expect(safeguardsInput({ delayAbove: "", delayHours: "", coSignAbove: "", coSignRole: "", velocityLimit: "", velocityHours: "" })).toEqual({ delay: null, co_sign: null, velocity: null });
    expect(safeguardsInput({ delayAbove: "10", delayHours: "24", coSignAbove: "5", coSignRole: "finance", velocityLimit: "20", velocityHours: "1" })).toEqual({
      delay: { above: "10", seconds: 86_400 },
      co_sign: { above: "5", role: "finance" },
      velocity: { limit: "20", window_seconds: 3_600 },
    });
  });

  it("starts a swap on Uniswap V3, its tokens coming back to the account", () => {
    expect(newBlock("swap")).toMatchObject({ kind: "swap", protocols: ["uniswap-v3"] });
    expect(newBlock("lending")).toMatchObject({ kind: "lending", protocol: "aave-v3" });
  });

  it("proposes the role as blocks, once, with an Idempotency-Key", async () => {
    const calls = stubApi({
      "GET /accounts?limit=100": { data: [account("a1", "Treasury")], next_cursor: null },
      "GET /accounts/a1/roles": { data: [] },
      "GET /accounts/a1/payees": { data: [] },
      "GET /accounts/a1/agents": { data: [] },
      "PUT /accounts/a1/roles/treasury-defi/blocks": multisigAction({ summary: "Set the role treasury-defi" }),
    });
    renderAt("/authority/roles/new", [["/authority/roles/:name", <RoleEditorPage />]]);
    fireEvent.change(await screen.findByLabelText(/Role name/), { target: { value: "treasury-defi" } });
    fireEvent.click(screen.getByText("Add: wrap"));
    fireEvent.click(screen.getByText("Propose changes"));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    const put = calls.find((call) => call.method === "PUT")!;
    expect(put.path).toBe("/accounts/a1/roles/treasury-defi/blocks");
    expect(put.body).toEqual({ blocks: [{ kind: "wrap", budget: { amount: "1", periodDays: 1 } }], delay: null, co_sign: null, velocity: null });
    expect(put.headers["idempotency-key"]).toMatch(/.+/);
    expect(await screen.findByText(/waits for 2 owner signatures in Requests/)).toBeTruthy();
  });
});

describe("the journal", () => {
  it("says what the account answered in one word", () => {
    expect(verdictOf("confirmed")).toEqual({ kind: "allow", label: "Done" });
    expect(verdictOf("refused").kind).toBe("deny");
    expect(verdictOf("queued")).toEqual({ kind: "hold", label: "Delay" });
    expect(actionVerdictOf({ status: "executed", rule_change: null })).toEqual({ kind: "allow", label: "Done" });
    expect(actionVerdictOf({ status: "relayed", rule_change: { state: "queued", execute_after: "2026-12-02T00:00:00Z" } })).toEqual({ kind: "hold", label: "Delay" });
    expect(actionVerdictOf({ status: "awaiting_signatures", rule_change: null }).kind).toBe("hold");
    expect(actionVerdictOf({ status: "expired", rule_change: null }).kind).toBe("deny");
  });
});
