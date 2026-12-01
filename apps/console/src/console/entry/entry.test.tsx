// @vitest-environment jsdom
import { evmSigner, ownerChallenge, signRequest, toHex, type OwnerActionInClear } from "@euthyna/sdk/owner-actions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  session: { data: { user: { id: "u1", name: "Ana" }, session: { activeOrganizationId: "org-1" } } as unknown, isPending: false, refetch: async () => undefined },
  organizations: [] as Array<{ id: string; name: string }>,
  created: [] as Array<{ name: string; slug: string }>,
}));

vi.mock("../../auth.js", () => ({
  authClient: {
    useSession: () => auth.session,
    organization: {
      list: async () => ({ data: auth.organizations }),
      create: async (input: { name: string; slug: string }) => {
        auth.created.push(input);
        return { data: { id: "org-new", name: input.name } };
      },
      setActive: async () => ({ data: null }),
      update: async () => ({ data: null }),
    },
    passkey: { listUserPasskeys: async () => ({ data: [{ id: "k1", name: "MacBook", createdAt: "2026-12-01T00:00:00.000Z" }] }), addPasskey: async () => ({}), deletePasskey: async () => ({}) },
    signIn: { passkey: async () => ({}) },
    siwe: { nonce: async () => ({ data: { nonce: "abc" } }), verify: async () => ({}) },
  },
}));

import { checkRequest } from "../sign.js";
import type { Action } from "../api.js";
import { SettingsPage } from "../pages/SettingsPage.js";
import { eip712DomainFields, deviceRpId } from "../identity.js";
import { kitParameters, Onboarding, slugOf, STEPS } from "./Onboarding.js";
import { SIGN_IN_METHODS, SignIn } from "./SignIn.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  auth.created.length = 0;
});

function stubApi(routes: Record<string, unknown>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, "http://console.test");
    const method = init.method ?? "GET";
    const path = url.pathname.replace(/^\/v1\/console\/api/, "");
    calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : null });
    const found = routes[`${method} ${path}`];
    if (found === undefined) return new Response(JSON.stringify({ error: { code: "not_found", message: `no stub for ${method} ${path}` } }), { status: 404 });
    return new Response(JSON.stringify(found), { status: 200, headers: { "content-type": "application/json" } });
  }));
  return calls;
}

const wrap = (element: React.ReactElement, path = "/") =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>{element}</MemoryRouter>
    </QueryClientProvider>,
  );

describe("sign-in", () => {
  it("offers each wallet and a device key, in the design system", () => {
    wrap(<SignIn />);
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(SIGN_IN_METHODS.map((method) => method.title)).toEqual(["MetaMask or Rabby", "Phantom", "NEAR wallet", "Key on this device"]);
    for (const method of SIGN_IN_METHODS) expect(screen.getByText(method.title)).toBeTruthy();
    expect(document.querySelector(".kl.kl-entry")).not.toBeNull();
    // No word of the old screens.
    expect(document.body.textContent).not.toMatch(/assembly|DAO|Atlantis|testnet|passkey/i);
  });

  it("says what failed, and signs nothing else", async () => {
    const evm = vi.fn(async () => {
      throw new Error("No EVM wallet in this browser. Install MetaMask or Rabby, then try again.");
    });
    wrap(<SignIn signIn={{ evm }} />);
    fireEvent.click(screen.getByText("MetaMask or Rabby"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/No EVM wallet/));
    expect(evm).toHaveBeenCalledTimes(1);
  });
});

describe("first setup", () => {
  it("has four steps and starts by naming the organization", async () => {
    auth.organizations = [];
    stubApi({});
    expect([...STEPS]).toEqual(["Organization", "Account", "Kit", "Agent"]);
    wrap(<Onboarding />, "/onboarding");
    fireEvent.change(screen.getByPlaceholderText("Acme"), { target: { value: "Acme SAS" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Open the first account" })).toBeTruthy());
    expect(auth.created[0]!.name).toBe("Acme SAS");
    expect(auth.created[0]!.slug).toMatch(/^acme-sas-[a-z0-9]+$/);
  });

  it("opens the account owned by the wallet the person proves, with the API's real calls", async () => {
    auth.organizations = [{ id: "org-1", name: "Acme" }];
    const calls = stubApi({
      "POST /accounts/creation-challenge": { challenge: "c".repeat(44), expires_at: "2026-12-01T00:10:00.000Z" },
      "POST /accounts": { id: "acc-1", name: "Treasury", status: "creating", vault: "treasury.v", multisig: "treasury.v", code_hash: null, wallets: [], created_at: "2026-12-01T00:00:00.000Z", setup_action_id: "act-w" },
      "GET /accounts/acc-1": { id: "acc-1", name: "Treasury", status: "creating" },
      "GET /kits": { data: [] },
    });
    const prove = vi.fn(async () => ({ kind: "signer" as const, signer: "evm:0x00000000000000000000000000000000000000aa", signature: "0x01" }));
    wrap(<Onboarding prove={prove} />, "/onboarding");
    fireEvent.change(await screen.findByPlaceholderText("Treasury"), { target: { value: "Treasury" } });
    fireEvent.click(screen.getByRole("radio", { name: "MetaMask or Rabby" }));
    fireEvent.click(screen.getByRole("button", { name: "Open the account" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Start from a kit" })).toBeTruthy());
    expect(prove).toHaveBeenCalledWith("evm", "Treasury", "c".repeat(44), "Treasury owner");
    const created = calls.find((call) => call.method === "POST" && call.path === "/accounts")!;
    expect(created.body).toEqual({ name: "Treasury", challenge: "c".repeat(44), owners: [{ kind: "signer", signer: "evm:0x00000000000000000000000000000000000000aa", signature: "0x01" }], threshold: 1, networks: ["base", "solana"] });
    // A kit waits for the account to exist on chain.
    expect(screen.getByRole("status").textContent).toMatch(/being made on chain/);
  });

  it("turns a budget into a kit's parameters, in USDC base units", () => {
    expect(kitParameters("payments", "100", 1)).toEqual({ budget: { amount: "100000000", period_seconds: 86_400 } });
    expect(kitParameters("defi", "2.5", 7)).toEqual({ swap: { budget: { amount: "2500000", period_seconds: 604_800 } } });
    expect(slugOf("Société Générale!")).toBe("societe-generale");
  });
});

describe("settings", () => {
  it("lists the people by their wallets and adds one", async () => {
    const calls = stubApi({
      "GET /v1/console/people": { data: [{ id: "m1", name: "Ana", role: "owner", wallets: [{ kind: "evm", id: "0xAbC0000000000000000000000000000000000001" }], device_keys: 1, signed_in: true, you: true }] },
      "POST /v1/console/people": { data: [] },
    });
    wrap(<SettingsPage />, "/settings");
    await waitFor(() => expect(screen.getByText(/EVM 0xAbC0000000000000000000000000000000000001/)).toBeTruthy());
    expect(screen.getByText("MacBook")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("0x… · name.near · Solana address"), { target: { value: "lina.near" } });
    fireEvent.click(screen.getByRole("button", { name: "Add person" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/v1/console/people")).toBe(true));
    expect(calls.find((call) => call.method === "POST")!.body).toEqual({ wallet: "lina.near", role: "member" });
  });
});

describe("signing an owner action with a wallet that is not NEAR", () => {
  const inClear: OwnerActionInClear = { vault: "acme.vault.testnet", action_id: "ab".repeat(32), expires_at_ns: "1800000000000000000", action: { SetOwnerDelay: { seconds: "172800" } } };
  const owner = evmSigner("0x00000000000000000000000000000000000000aa");
  const action = { id: "act-1", owner_action: inClear } as unknown as Action;

  it("accepts the request built for this action's challenge", () => {
    const request = signRequest(owner, inClear.vault, toHex(ownerChallenge(inClear)), "Euthyna: Wait 48 h");
    expect(() => checkRequest(action, owner, request)).not.toThrow();
  });

  it("refuses a request for another challenge or another vault", () => {
    const other = signRequest(owner, inClear.vault, "00".repeat(32), "Euthyna: Wait 48 h");
    expect(() => checkRequest(action, owner, other)).toThrow(/do not sign/);
    const elsewhere = signRequest(owner, "evil.vault.testnet", toHex(ownerChallenge(inClear)), "Euthyna: Wait 48 h");
    expect(() => checkRequest(action, owner, elsewhere)).toThrow(/do not sign/);
  });
});

describe("identity helpers", () => {
  it("makes device keys for the parent domain and types EIP-712 domains as given", () => {
    expect(deviceRpId("app.euthyna.io")).toBe("euthyna.io");
    expect(deviceRpId("localhost")).toBe("localhost");
    expect(eip712DomainFields({ name: "Euthyna", version: "1" }).map((field) => field.name)).toEqual(["name", "version"]);
  });
});
