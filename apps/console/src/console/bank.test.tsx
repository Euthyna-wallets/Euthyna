// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Account, Bank, Role } from "./api.js";
import { BankCard, HolderDialog } from "./pages/BankCard.js";
import { bankPayoutLine, newBlock } from "./pages/RolesPage.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const account: Account = {
  id: "a1",
  name: "Acme",
  status: "active",
  vault: "acme.euthyna-accounts.testnet",
  multisig: "acme.euthyna-accounts.testnet",
  code_hash: null,
  created_at: "2026-12-01T00:00:00Z",
  wallets: [{ network: "eip155:84532", chain_id: 84532, address: "0x8b22000000000000000000000000000000009de6", label: null, status: "active" }],
} as unknown as Account;

function wrap(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>);
}

function stubFetch(routes: Record<string, unknown>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null });
    const body = routes[`${method} ${url.pathname}`];
    return new Response(JSON.stringify(body ?? { error: { code: "not_found", message: url.pathname } }), { status: body === undefined ? 404 : 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}

const base = (over: Partial<Extract<Bank, { configured: true }>>): Bank => ({
  configured: true,
  sandbox: true,
  verification: "none",
  accounts: [],
  transfers: [],
  payouts: { supported: true, enabled: false, signer_current: true, box_key: "b".repeat(64), beneficiaries: [], history: [] },
  ...over,
});

describe("the bank account", () => {
  it("asks whether a person or a company holds it, then sends them to Noah", async () => {
    const calls = stubFetch({
      "GET /v1/console/api/accounts/a1/bank": base({}),
      "POST /v1/console/api/accounts/a1/bank/onboarding": { hosted_url: "https://onboarding.sandbox.noah.com/x", verification: "pending" },
    });
    const opened: string[] = [];
    wrap(<BankCard account={account} open={(url) => opened.push(url)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Start" }));
    expect(screen.getByRole("dialog", { name: "Who holds this bank account?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Business/ }));
    fireEvent.change(screen.getByLabelText("Company name"), { target: { value: "Acme SAS" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue to Noah" }));
    await waitFor(() => expect(opened).toEqual(["https://onboarding.sandbox.noah.com/x"]));
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ holder: "business", company_name: "Acme SAS", country: "FR" });
  });

  it("sandbox: simulates the verification of a fictitious holder, asking nothing else", async () => {
    const calls = stubFetch({
      "GET /v1/console/api/accounts/a1/bank": base({ verification_mode: "simulated" }),
      "POST /v1/console/api/accounts/a1/bank/onboarding": { hosted_url: null, verification: "approved" },
    });
    const opened: string[] = [];
    wrap(<BankCard account={account} open={(url) => opened.push(url)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Simulate verification" }));
    fireEvent.click(screen.getByRole("radio", { name: /Individual/ }));
    expect(screen.queryByLabelText(/Your e-mail/)).toBeNull();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Simulate verification" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST")?.body).toEqual({ holder: "individual" }));
    expect(opened).toEqual([]);
  });

  it("asks a person for an e-mail only", () => {
    const started: unknown[] = [];
    render(<HolderDialog busy={false} onClose={() => undefined} onStart={(holder) => started.push(holder)} />);
    fireEvent.click(screen.getByRole("radio", { name: /Individual/ }));
    expect(screen.queryByLabelText("Company name")).toBeNull();
    fireEvent.change(screen.getByLabelText(/Your e-mail/), { target: { value: "ana@acme.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue to Noah" }));
    expect(started).toEqual([{ holder: "individual", email: "ana@acme.com" }]);
  });

  it("shows the IBAN, where its euros settle, and the transfers", async () => {
    stubFetch({
      "GET /v1/console/api/accounts/a1/bank": base({
        verification: "approved",
        accounts: [{ rail: "base", iban: "DE89370400440532013000", bic: "NOAHBIC", bank_name: "Partner bank", holder: "Acme SAS", currency: "EUR", settles_as: "EURC_TEST", network: "BaseTestSepolia", destination: "0x8b22000000000000000000000000000000009de6" }],
        transfers: [{ id: "t1", created: "2026-12-01T10:00:00Z", status: "Settled", direction: "in", amount: "25", currency: "EURC_TEST", network: "BaseTestSepolia", tx: "0xab", explorer: "https://sepolia.basescan.org/tx/0xab" }],
      }),
    });
    wrap(<BankCard account={account} />);
    expect(await screen.findByText("DE89 3704 0044 0532 0130 00")).toBeTruthy();
    expect(screen.getByText("Verified")).toBeTruthy();
    expect(screen.getByRole("link", { name: "25 EURC_TEST" }).getAttribute("href")).toBe("https://sepolia.basescan.org/tx/0xab");
    expect(screen.getByRole("button", { name: "Propose turning them on" })).toBeTruthy();
    expect(screen.getByText("Simulate a transfer in (sandbox)")).toBeTruthy();
  });

  it("says when the server has no bank partner", async () => {
    stubFetch({ "GET /v1/console/api/accounts/a1/bank": { configured: false } });
    wrap(<BankCard account={account} />);
    expect(await screen.findByText("No bank partner on this server.")).toBeTruthy();
  });
});

describe("the bank payout block", () => {
  it("starts with a monthly euro budget and a ceiling per payout", () => {
    expect(newBlock("bank-payout")).toEqual({ kind: "bank-payout", budget: { amount: "1000", periodDays: 30 }, maxPerPayout: "500" });
  });

  it("reads a role's right in euros", () => {
    const role = {
      bank: { allowance: "0xab", max_per_payout: "200000000" },
      allowances: [{ key: "0xAB", balance: "500000000", refill: "500000000", max_refill: "500000000", period_seconds: 30 * 86_400, reserved: "0" }],
    } as unknown as Role;
    expect(bankPayoutLine(role)).toMatch(/^500 EUR per .+ · at most 200 EUR per payout$/);
  });
});
