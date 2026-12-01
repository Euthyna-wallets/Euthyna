// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../identity.js")>()),
  currentSigner: vi.fn(async () => "evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb"),
  signRequestWith: vi.fn(async () => ({ signer: "evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb", signature: `0x${"11".repeat(65)}` })),
}));

import { KeepersPage, RecoverPage, RecoveryCard, freshProof, maskEmail } from "./RecoveryPages.js";

const wrap = (node: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("recovery by email", () => {
  it("shows guardians in words, adds a mailbox once proved, and proposes the whole recovery", async () => {
    localStorage.clear();
    const people = { data: [{ id: "p1", name: "Camille", role: "admin", wallets: [{ kind: "evm", id: "0xAbC0000000000000000000000000000000000001" }], device_keys: 0, signed_in: true, you: true }] };
    // A mailbox proved earlier is there when the form opens; this one's proof comes after.
    let proved: { identity: string; domain: string; proved_at: string } | null = { identity: "cd".repeat(32), domain: "acme.com", proved_at: new Date(Date.now() - 60_000).toISOString() };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).endsWith("/v1/console/people")) return json(people);
      return json({ to: "proof@recover.euthyna.io", subject: "euthyna guardian vault:acme.euthyna-accounts.near", contract: "c", proved });
    }));
    const propose = vi.fn();
    wrap(<RecoveryCard accountId="acc" busy={false} propose={propose} remove={vi.fn()} recovery={{ guardians: [{ kind: "key", public_key: "evm:0xabc0000000000000000000000000000000000001" }], threshold: 1, delay_seconds: 7 * 86_400, nonce: 0, pending: null }} />);
    expect(await screen.findByText("Camille")).toBeTruthy();
    expect(screen.getByText("1 of 1 guardian, then 7 days during which any owner can cancel.")).toBeTruthy();
    fireEvent.click(screen.getByText("An email"));
    fireEvent.change(screen.getByPlaceholderText("name@example.com"), { target: { value: "camille@acme.com" } });
    const sent = (await screen.findByText("The email is sent")) as HTMLButtonElement;
    await waitFor(() => expect(sent.disabled).toBe(false));
    proved = { identity: "ab".repeat(32), domain: "acme.com", proved_at: new Date().toISOString() };
    fireEvent.click(sent);
    expect(screen.queryByText("Add")).toBeNull();
    fireEvent.click(await screen.findByText("Add", {}, { timeout: 15_000 }));
    expect(await screen.findByText("c***@acme.com")).toBeTruthy();
    expect(screen.getByText("1 of 2 guardians, then 7 days during which any owner can cancel.")).toBeTruthy();
    fireEvent.click(screen.getByText("Propose this recovery"));
    expect(propose).toHaveBeenCalledWith({ guardians: [{ kind: "key", public_key: "evm:0xabc0000000000000000000000000000000000001" }, { kind: "email", identity: "ab".repeat(32) }], threshold: 1, delay_seconds: 7 * 86_400 });
    expect(JSON.stringify(localStorage)).not.toContain("camille@");
  }, 30_000);

  it("adds a wallet address as a key, and masks an address to its first letter and domain", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ data: [] })));
    const propose = vi.fn();
    wrap(<RecoveryCard accountId="acc" busy={false} propose={propose} remove={vi.fn()} recovery={{ guardians: [], threshold: 0, delay_seconds: 0, nonce: 0, pending: null }} />);
    fireEvent.click(screen.getByText("A wallet address"));
    fireEvent.change(screen.getByPlaceholderText("0x…"), { target: { value: "0x1D693a4425bf7eD10FE7775E2b65b072019FFceb" } });
    fireEvent.click(screen.getByText("Add"));
    fireEvent.click(await screen.findByText("Propose this recovery"));
    expect(propose).toHaveBeenCalledWith({ guardians: [{ kind: "key", public_key: "evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb" }], threshold: 1, delay_seconds: 7 * 86_400 });
    expect(maskEmail("Camille.Martin@Acme.com")).toBe("c***@acme.com");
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
    const overview = { contract: "email-recovery-2.mandateos.testnet", keepers: { keepers: ["evm:0x1d693a4425bf7ed10fe7775e2b65b072019ffceb"], threshold: 1, nonce: "0" }, keys: [{ domain: "gmail.com", usable: ["aa".repeat(32)] }], pending: [] };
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

describe("freshProof", () => {
  const proof = { identity: "ab".repeat(32), domain: "gmail.com", proved_at: "2026-12-01T18:00:00.000Z" };
  it("ignores the proof that was there when the form opened", () => {
    expect(freshProof(proof, proof.proved_at)).toBeNull();
    expect(freshProof(proof, undefined)).toBeNull();
  });
  it("takes a proof made after the form opened", () => {
    expect(freshProof(proof, null)).toBe(proof);
    expect(freshProof(proof, "2026-12-01T17:59:00.000Z")).toBe(proof);
  });
});
