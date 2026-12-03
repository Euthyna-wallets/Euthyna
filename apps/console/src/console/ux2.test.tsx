// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Account, Kit, Role } from "./api.js";
import { walletLines, versionOf } from "./pages/AccountsPage.js";
import { ownerKind, payeeGroups } from "./pages/AuthorityPages.js";
import { blockInputs, newBlock } from "./pages/RolesPage.js";
import { KitCard, defiParameters, kitPreview, paymentsParameters, toBaseUnits } from "./pages/kit-form.js";
import { PersonName, bareAddress, findPerson, identityKeys, nameOf } from "./people.js";
import type { Person } from "./pages/SettingsPage.js";

afterEach(cleanup);

const ana: Person = { id: "m1", name: "Ana", role: "owner", wallets: [{ kind: "evm", id: "0x1D693a4425bf7eD10FE7775E2b65b072019FFceb" }, { kind: "solana", id: "5WyBKfS2pWqUe9mYpU9Ehm3E7mxrj3nJSBpNe7GVUG2u" }], device_keys: 2, signed_in: true, you: true, email: "ana@acme.com" };
const unnamed: Person = { id: "m2", name: "0xAbC0000000000000000000000000000000000001", role: "member", wallets: [{ kind: "evm", id: "0xAbC0000000000000000000000000000000000001" }], device_keys: 0, signed_in: false, you: false, email: null };

function wrap(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function stubFetch(routes: Record<string, unknown>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null });
    const key = `${method} ${url.pathname}`;
    const body = routes[key];
    return new Response(JSON.stringify(body ?? { error: { code: "not_found", message: key } }), { status: body === undefined ? 404 : 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}

describe("people by name", () => {
  it("finds a person from any form a vault names them by", () => {
    expect(identityKeys(ana)).toContain("evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb");
    expect(findPerson("evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb", [ana, unnamed])?.id).toBe("m1");
    expect(findPerson("0x1D693A4425BF7ED10FE7775E2B65B072019FFCEB", [ana])?.id).toBe("m1");
    expect(findPerson("solana:5WyBKfS2pWqUe9mYpU9Ehm3E7mxrj3nJSBpNe7GVUG2u", [ana])?.id).toBe("m1");
    expect(findPerson("evm:0x0000000000000000000000000000000000000002", [ana])).toBeNull();
    expect(bareAddress("evm:0xabc")).toBe("0xabc");
  });

  it("takes a name the person gave, never their address standing in for one", () => {
    expect(nameOf(ana)).toBe("Ana");
    expect(nameOf(unnamed)).toBeNull();
  });

  it("shows the name, and on a click what the person is linked to", async () => {
    stubFetch({ "GET /v1/console/people": { data: [ana, unnamed] } });
    wrap(<PersonName address="evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Ana" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Ana" }));
    expect(screen.getByRole("dialog", { name: "About Ana" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy 0x1D693a4425bf7eD10FE7775E2b65b072019FFceb" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy 5WyBKfS2pWqUe9mYpU9Ehm3E7mxrj3nJSBpNe7GVUG2u" })).toBeTruthy();
    expect(screen.getByText("ana@acme.com")).toBeTruthy();
  });

  it("shows an address no one holds in short, with a note", async () => {
    stubFetch({ "GET /v1/console/people": { data: [ana] } });
    wrap(<PersonName address="evm:0x0000000000000000000000000000000000000002" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "0x0000…0002" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "0x0000…0002" }));
    expect(screen.getByText("Not a person of this organization.")).toBeTruthy();
  });
});

describe("the account card", () => {
  const wallets: Account["wallets"] = [
    { network: "near:testnet", chain_id: null, address: "supermoney.euthyna-accounts.testnet", label: null, status: "active" },
    { network: "eip155:84532", chain_id: 84532, address: "0x31DAb20c00000000000000000000000000009770", label: null, status: "active" },
    { network: "eip155:421614", chain_id: 421614, address: "0x31DAb20c00000000000000000000000000009770", label: null, status: "active" },
    { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", chain_id: null, address: "5WyBKfS2pWqUe9mYpU9Ehm3E7mxrj3nJSBpNe7GVUG2u", label: null, status: "active" },
  ];

  it("shows every EVM chain as one wallet: the vault has one key for all of them", () => {
    const lines = walletLines(wallets);
    expect(lines.map((line) => line.name)).toEqual(["EVM", "NEAR testnet", "Solana devnet"]);
    expect(lines[0]).toMatchObject({ note: "Same address on Base Sepolia, Arbitrum Sepolia and every EVM chain", address: "0x31DAb20c00000000000000000000000000009770" });
    expect(lines[1]!.note).toBeNull();
  });

  it("tells the vault from the NEAR address for dApps", () => {
    const lines = walletLines([...wallets, { network: "near:testnet", chain_id: null, address: "ab".repeat(32), label: "apps", status: "active" }]);
    expect(lines.map((line) => line.name)).toEqual(["EVM", "NEAR testnet", "Solana devnet", "NEAR testnet · dApps"]);
    expect(new Set(lines.map((line) => line.key)).size).toBe(lines.length);
    expect(lines[1]!.note).toContain("The vault itself");
    expect(lines[3]!.note).toContain("NEAR dApps");
  });

  it("reads the vault's code as a published version, or says it is not one", () => {
    const versions = [
      { number: 2, code_hash: "6HBBi1kx", size: 1, notes: "reproducible", published_at: "2026-12-01T11:00:00.000Z" },
      { number: 1, code_hash: "54n3Tt1x", size: 1, notes: "", published_at: "2026-11-30T11:00:00.000Z" },
    ];
    expect(versionOf("6HBBi1kx", versions)).toMatchObject({ known: { number: 2 }, latest: true });
    expect(versionOf("54n3Tt1x", versions)).toMatchObject({ known: { number: 1 }, latest: false, newest: { number: 2 } });
    expect(versionOf("unknown", versions).known).toBeNull();
    expect(versionOf(null, versions).known).toBeNull();
  });
});

describe("payees", () => {
  const role = (name: string, solana: string[], near: string[]): Role =>
    ({ name, solana: solana.length ? [{ asset: "USDC", recipients: solana, allowance: "a" }] : [], near: near.length ? [{ token: "usdc", receivers: near, allowance: "b", min_per_transfer: "0", max_per_transfer: "1" }] : [] }) as unknown as Role;

  it("names each payee once, with its destinations on every network", () => {
    const groups = payeeGroups(
      [{ label: "Hetzner", address: "0x00000000000000000000000000000000000000aa" }],
      [role("payments-solana", ["5WyBKfS2pWqUe9mYpU9Ehm3E7mxrj3nJSBpNe7GVUG2u"], []), role("payments-near", [], ["bob.near"])],
    );
    expect(groups.map((group) => group.name)).toEqual(["Hetzner", "Solana wallet", "NEAR wallet"]);
    expect(groups[1]!.destinations[0]).toMatchObject({ kind: "Solana", via: "payments-solana" });
  });

  it("lists the Bitcoin addresses a role may pay, and has a block to write them", () => {
    const paying = { name: "btc-payouts", solana: [], near: [], bitcoin: [{ recipients: ["tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh"], allowance: "c", max_fee_sats: "3000" }] } as unknown as Role;
    expect(payeeGroups([], [paying])).toEqual([{ name: "Bitcoin wallet", destinations: [{ kind: "Bitcoin", address: "tb1qvux25709r4uw6rzc8wyl7wwecjdhrx0873q8sh", via: "btc-payouts" }] }]);
    // The block goes to the API as it is: amounts in BTC.
    expect(blockInputs(newBlock("bitcoin-transfer"))).toEqual([{ kind: "bitcoin-transfer", recipients: [], budget: { amount: "0.01", periodDays: 7 }, maxFee: "0.0001" }]);
  });

  it("says what an owner signs with", () => {
    expect(ownerKind("evm:0xabc")).toBe("EVM wallet");
    expect(ownerKind("solana:5Wy")).toBe("Solana wallet");
    expect(ownerKind("ana.near")).toBe("NEAR account");
  });
});

describe("kits as a form", () => {
  it("turns amounts people type into base units, refusing what is not an amount", () => {
    expect(toBaseUnits("12.5", 6)).toBe("12500000");
    expect(toBaseUnits("1", 18)).toBe("1000000000000000000");
    expect(toBaseUnits("0", 6)).toBeNull();
    expect(toBaseUnits("1.1234567", 6)).toBeNull();
    expect(toBaseUnits("ten", 6)).toBeNull();
  });

  it("builds the kits' parameters from the form", () => {
    expect(paymentsParameters({ token: "USDC", budget: { amount: "100", days: 7 }, solana: [{ address: " 5Wy ", label: "" }, { address: "", label: "x" }] })).toEqual({
      token: "USDC",
      budget: { amount: "100000000", period_seconds: 604_800 },
      solana_recipients: [{ address: "5Wy", label: "Solana payee" }],
    });
    expect(defiParameters({ swap: { amount: "50", days: 1 }, wrap: null, yield: { amount: "0.5", days: 30 } })).toEqual({
      swap: { budget: { amount: "50000000", period_seconds: 86_400 } },
      yield: { budget: { amount: "500000000000000000", period_seconds: 2_592_000 } },
    });
    expect(defiParameters({ swap: null, wrap: null, yield: null })).toBeNull();
  });

  it("reads back what it will create in sentences", () => {
    const lines = kitPreview("payments", "ops", { token: "EURC", budget: { amount: "200", days: 30 }, solana: [{ address: "5Wy", label: "Freelancer" }] }, ["Hetzner"]);
    expect(lines).toEqual([
      "ops-base: pays the account's payees on Base (Hetzner), up to 200 EURC every 30 days.",
      "ops-solana: pays Freelancer on Solana, up to 200 EURC every 30 days.",
    ]);
  });

  it("proposes the kit with the parameters built, no JSON typed", async () => {
    const calls = stubFetch({
      "GET /v1/console/api/accounts/a1/payees": { data: [{ label: "Hetzner", address: "0x00000000000000000000000000000000000000aa" }] },
      "PUT /v1/console/api/accounts/a1/kits/payments": { id: "x", summary: "Apply the kit", status: "awaiting_signatures", threshold: 1 },
    });
    const kit: Kit = { id: "payments", name: "Supplier payments", description: "", networks: ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"], roles: [], parameters: {} };
    wrap(<KitCard account={{ id: "a1" } as Account} kit={kit} />);
    expect(screen.getByText("Base Sepolia · Solana devnet")).toBeTruthy();
    expect(screen.queryByText(/JSON/)).toBeNull();
    await waitFor(() => expect(screen.getByText(/payees on Base \(Hetzner\)/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Propose this kit" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect(calls.find((call) => call.method === "PUT")!.body).toEqual({ profile: "payments", parameters: { token: "USDC", budget: { amount: "100000000", period_seconds: 604_800 }, solana_recipients: [] } });
  });
});
