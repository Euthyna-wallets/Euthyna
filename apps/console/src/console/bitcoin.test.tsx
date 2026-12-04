// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Account } from "./api.js";
import { BitcoinCard, btc, satsOf } from "./pages/BitcoinCard.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const account = {
  id: "a1",
  name: "Acme",
  status: "active",
  vault: "acme.euthyna-accounts.testnet",
  multisig: "acme.euthyna-accounts.testnet",
  code_hash: null,
  created_at: "2026-12-01T00:00:00Z",
  wallets: [{ network: "eip155:84532", chain_id: 84532, address: "0x8b22000000000000000000000000000000009de6", label: null, status: "active" }],
} as unknown as Account;
const ADDRESS = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";

function wrap(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>);
}

function stubFetch(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null });
    const route = routes[`${method} ${url.pathname}`];
    return new Response(JSON.stringify(route?.body ?? { error: { code: "not_found", message: url.pathname } }), { status: route ? route.status ?? 200 : 404, headers: { "content-type": "application/json" } });
  });
  return calls;
}

const BASE = "/v1/console/api/accounts/a1";

describe("amounts", () => {
  it("reads bitcoin as satoshis, to the satoshi", () => {
    expect(satsOf("0.001")).toBe("100000");
    expect(satsOf("1")).toBe("100000000");
    expect(satsOf("0,00000294")).toBe("294");
    expect(satsOf("0.000000001")).toBeNull();
    expect(satsOf("0")).toBeNull();
    expect(satsOf("1e3")).toBeNull();
    expect(btc("80000")).toBe("0.00080000");
    expect(btc("2100000000000000")).toBe("21000000.00000000");
  });
});

describe("BitcoinCard", () => {
  it("shows the address and the balance, and proposes a send in satoshis", async () => {
    const calls = stubFetch({
      [`GET ${BASE}/bitcoin`]: { body: { network: "bitcoin-testnet4", address: ADDRESS, balance_sats: "80000", unconfirmed_sats: "5000", coins: 2 } },
      [`GET ${BASE}/bitcoin-transactions`]: { body: { data: [{ sequence: 2, state: "signed", outputs: [{ address: "tb1qpayee000000000", value: "50000" }], fee_sats: "141", inputs: 1, inputs_signed: 1, txid: "cd".repeat(32), signed_transaction: "02", execute_after: "2026-12-03T00:00:00Z", expires_at: "2026-12-04T00:00:00Z" }], next_cursor: null } },
      [`POST ${BASE}/bitcoin-transactions`]: { status: 202, body: { id: "act1", status: "awaiting_signatures", summary: "Send", threshold: 1 } },
    });
    wrap(<BitcoinCard account={account} canSend />);
    await screen.findByText("0.00080000 BTC");
    expect(screen.getByText("0.00005000 BTC not confirmed yet")).toBeTruthy();
    expect(screen.getByText("testnet4")).toBeTruthy();
    const view = await screen.findByRole("link", { name: "View" });
    expect(view.getAttribute("href")).toBe(`https://mempool.space/testnet4/tx/${"cd".repeat(32)}`);
    // Nothing is proposed for an amount that is not one.
    const propose = screen.getByRole("button", { name: "Propose" }) as HTMLButtonElement;
    expect(propose.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Bitcoin address"), { target: { value: " tb1qpayee000000000 " } });
    fireEvent.change(screen.getByLabelText("Amount in BTC"), { target: { value: "0.0005" } });
    fireEvent.click(propose);
    await screen.findByText(/the owners sign it in Requests/);
    const posted = calls.find((call) => call.method === "POST");
    expect(posted?.body).toEqual({ payments: [{ to: "tb1qpayee000000000", amount_sats: "50000" }] });
  });

  it("proposes a message for the address to sign, and shows its BIP-322 signature once signed", async () => {
    const calls = stubFetch({
      [`GET ${BASE}/bitcoin`]: { body: { network: "bitcoin-testnet4", address: ADDRESS, balance_sats: "0", unconfirmed_sats: "0", coins: 0 } },
      [`GET ${BASE}/typed-data`]: { body: { data: [
        { sequence: 7, state: "signed", kind: "bitcoin_message", bip322_signature: "smpAkcwRAIg" },
        { sequence: 6, state: "signed", kind: "personal_message" },
        { sequence: 5, state: "scheduled", kind: "bitcoin_message", bip322_signature: null },
      ], next_cursor: null } },
      [`POST ${BASE}/bitcoin-messages`]: { status: 202, body: { id: "act2", status: "awaiting_signatures", summary: "Sign", threshold: 1 } },
    });
    wrap(<BitcoinCard account={account} canSend />);
    await screen.findByText("smpAkcwRAIg");
    expect(screen.getByText("Message 5")).toBeTruthy();
    // A personal_sign message is not a Bitcoin one.
    expect(screen.queryByText("Message 6")).toBeNull();
    fireEvent.change(screen.getByLabelText("Message to sign"), { target: { value: "Proof of address for Acme" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST")?.body).toEqual({ message: "Proof of address for Acme" }));
  });

  it("proposes a PSBT, and shows what it does and the signed PSBT", async () => {
    const calls = stubFetch({
      [`GET ${BASE}/bitcoin`]: { body: { network: "bitcoin-testnet4", address: ADDRESS, balance_sats: "0", unconfirmed_sats: "0", coins: 0 } },
      [`GET ${BASE}/bitcoin-transactions`]: { body: { data: [{ sequence: 9, state: "signed", built: true, outputs: [], fee_sats: "0", inputs: 1, inputs_signed: 1, txid: null, signed_transaction: null, execute_after: "2026-12-04T00:00:00Z", expires_at: "2026-12-05T00:00:00Z" }], next_cursor: null } },
      [`GET ${BASE}/bitcoin-psbts`]: { body: { data: [{ sequence: 9, state: "signed", text: "Sign a Bitcoin transaction built elsewhere, with the account's coins:\n- 0.00120000 BTC to tb1p…", inputs: 1, inputs_signed: 1, psbt: "cHNidP8BSIGNED", signed_transaction: null, txid: null }], next_cursor: null } },
      [`POST ${BASE}/bitcoin-psbts`]: { status: 202, body: { id: "act3", status: "awaiting_signatures", summary: "Sign", threshold: 1 } },
    });
    wrap(<BitcoinCard account={account} canSend />);
    await screen.findByText("cHNidP8BSIGNED");
    expect(screen.getByText(/0\.00120000 BTC to tb1p/)).toBeTruthy();
    expect(screen.getByText("Signed PSBT (the account's inputs)")).toBeTruthy();
    // One built elsewhere is not listed among the account's own sends.
    expect(screen.queryByText("Transaction 9")).toBeNull();
    fireEvent.change(screen.getByLabelText("PSBT"), { target: { value: " cHNidP8BAAAA \n" } });
    fireEvent.click(screen.getByRole("button", { name: "Read and propose" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST")?.body).toEqual({ psbt: "cHNidP8BAAAA" }));
  });

  it("says what is missing on an older vault, and shows no form to who cannot propose", async () => {
    stubFetch({ [`GET ${BASE}/bitcoin`]: { status: 409, body: { error: { code: "vault_outdated", message: "Bitcoin needs vault version 17: move the account to the latest version first" } } } });
    wrap(<BitcoinCard account={account} canSend />);
    await screen.findByText(/Bitcoin needs vault version 17/);
    expect(screen.queryByRole("button", { name: "Propose" })).toBeNull();
    cleanup();
    stubFetch({ [`GET ${BASE}/bitcoin`]: { body: { network: "bitcoin", address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", balance_sats: "0", unconfirmed_sats: "0", coins: 0 } } });
    wrap(<BitcoinCard account={account} canSend={false} />);
    await screen.findByText("0.00000000 BTC");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Propose" })).toBeNull());
    expect(screen.queryByText("testnet4")).toBeNull();
  });

  it("is absent without an EVM wallet", () => {
    const calls = stubFetch({});
    const { container } = wrap(<BitcoinCard account={{ ...account, wallets: [] } as unknown as Account} canSend />);
    expect(container.textContent).toBe("");
    expect(calls).toHaveLength(0);
  });
});
