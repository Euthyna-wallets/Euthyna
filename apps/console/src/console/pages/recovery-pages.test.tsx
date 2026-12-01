// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../identity.js", () => ({
  currentSigner: vi.fn(async () => "evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb"),
  signRequestWith: vi.fn(async () => ({ signer: "evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb", signature: `0x${"11".repeat(65)}` })),
}));

import { KeepersPage, MailboxGuardian, RecoverPage } from "./RecoveryPages.js";

const wrap = (node: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("recovery by email", () => {
  it("names a proved mailbox as a guardian, beside the guardians the account has", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ to: "proof@recover.euthyna.io", subject: "euthyna guardian vault:acme.euthyna-accounts.near", contract: "c", proved: { identity: "ab".repeat(32), domain: "gmail.com", proved_at: new Date().toISOString() } })));
    const propose = vi.fn();
    wrap(<MailboxGuardian accountId="acc" busy={false} propose={propose} recovery={{ guardians: [{ kind: "key", public_key: "ed25519:x" }], threshold: 1, delay_seconds: 86_400, nonce: 0, pending: null }} />);
    fireEvent.click(screen.getByText("Add a mailbox guardian"));
    expect(await screen.findByText("euthyna guardian vault:acme.euthyna-accounts.near")).toBeTruthy();
    fireEvent.click(await screen.findByText("Propose it as a guardian"));
    expect(propose).toHaveBeenCalledWith({ guardians: [{ kind: "key", public_key: "ed25519:x" }, { kind: "email", identity: "ab".repeat(32) }], threshold: 1, delay_seconds: 86_400 });
  });

  it("asks the guardians for the new owners, then follows the request", async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return json({ to: "proof@recover.euthyna.io", subject: "euthyna recovery vault:acme.euthyna-accounts.near 0123456789abcdef", code: "0123456789abcdef" }, 201);
      expect(url).toContain("/v1/recovery/vaults/acme.euthyna-accounts.near/requests/0123456789abcdef");
      return json({ vault: "acme.euthyna-accounts.near", code: "0123456789abcdef", asked_at: "", state: "waiting_for_email", transaction: null, error: null, vault_recovery: null, approvals: 0 });
    });
    vi.stubGlobal("fetch", fetcher);
    wrap(<RecoverPage />);
    fireEvent.change(screen.getByPlaceholderText("acme.euthyna-accounts.near"), { target: { value: "acme.euthyna-accounts.near" } });
    fireEvent.click(screen.getByText("Connect"));
    await screen.findByText(/^evm:0x1d69/);
    fireEvent.click(screen.getByText("Ask the guardians"));
    expect(await screen.findByText("Waiting for a guardian's email")).toBeTruthy();
    const body = JSON.parse(String(fetcher.mock.calls[0]![1]!.body));
    expect(body).toEqual({ owners: { owners: ["evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb"], threshold: 1 } });
  });

  it("has the keeper sign the change the API prepared, then relays it", async () => {
    const overview = { contract: "euthyna-recovery-v7.testnet", keepers: { keepers: ["evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb"], threshold: 1, nonce: "0" }, keys: [{ domain: "gmail.com", usable: ["aa".repeat(32)] }], pending: [] };
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/recovery/dkim")) return json(overview);
      if (url.endsWith("/v1/recovery/dkim/request")) return json({ request: { contract: "c", action: "a", nonce: "0", expires_at: "9", challenge: "0x" }, typed_data: {} });
      if (url.endsWith("/v1/recovery/dkim/act")) return json({ ...overview, transaction: "TX111111111111" });
      throw new Error(`unexpected ${url} ${init?.method}`);
    });
    vi.stubGlobal("fetch", fetcher);
    wrap(<KeepersPage />);
    fireEvent.click(await screen.findByText("Remove"));
    await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/act"))).toBe(true));
    const act = fetcher.mock.calls.find(([url]) => String(url).endsWith("/act"))!;
    expect(JSON.parse(String(act[1]!.body))).toEqual({ changes: [{ RemoveKey: { domain: "gmail.com", key_hash: "aa".repeat(32) } }], nonce: "0", expires_at: "9", approvals: [{ signer: "evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb", signature: `0x${"11".repeat(65)}` }] });
  });
});
