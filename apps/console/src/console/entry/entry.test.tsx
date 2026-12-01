// @vitest-environment jsdom
import { evmSigner, ownerActionText, ownerChallenge, signRequest, toHex, type OwnerActionInClear } from "@euthyna/sdk/owner-actions";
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

import { actionInClear, checkRequest } from "../sign.js";
import type { Action } from "../api.js";
import { otherWallets, personTitle, SettingsPage } from "../pages/SettingsPage.js";
import { networkName, short } from "../ui.js";
import { eip712DomainFields, deviceRpId } from "../identity.js";
import { checkSetupRequest, kitParameters, Onboarding, setupActionId, slugOf, STEPS } from "./Onboarding.js";
import { NO_PASSKEY } from "../identity.js";
import { discoverEvm, missingRegistryIds, registryLogos, safeIcon, walletOptions, withRegistryLogos, type WalletOption } from "../wallet-discovery.js";
import { SignIn } from "./SignIn.js";
import { afterSignUp, forgetInvitation, pendingInvitation, rememberInvitation } from "../invite.js";
import { WalletPicker } from "./WalletPicker.js";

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

const OPTIONS: WalletOption[] = [
  { network: "evm", id: "io.rabby", name: "Rabby", icon: "data:image/svg+xml;base64,PHN2Zy8+", installed: true, installUrl: null },
  { network: "evm", id: "io.metamask", name: "MetaMask", icon: null, installed: false, installUrl: "https://support.metamask.io/start/getting-started-with-metamask/" },
  { network: "solana", id: "Phantom", name: "Phantom", icon: "data:image/png;base64,AAAA", installed: true, installUrl: null },
  { network: "near", id: "meteor-wallet", name: "Meteor Wallet", icon: "data:image/png;base64,AAAA", installed: true, installUrl: null },
];

describe("sign-in", () => {
  it("offers a passkey or a wallet, and an account with an email for a first time", () => {
    wrap(<SignIn />);
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Sign in with a passkey", "Connect a wallet", "Create an account with your email"]);
    expect(document.querySelector(".kl.kl-entry")).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/assembly|DAO|Atlantis|testnet/i);
  });

  it("says in one line how to get a passkey when this device has none", async () => {
    wrap(<SignIn passkey={async () => { throw new Error(NO_PASSKEY); }} />);
    fireEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(NO_PASSKEY));
    expect(NO_PASSKEY).toMatch(/create an account with your email/);
  });

  it("creates an account with an email: a code, then the passkey, then the setup", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, pathname: "/" });
    const steps = {
      sendCode: vi.fn(async () => undefined),
      verifyCode: vi.fn(async () => "signed-token"),
      createPasskey: vi.fn(async () => undefined),
    };
    wrap(<SignIn signUp={steps} />);
    fireEvent.click(screen.getByRole("button", { name: "Create an account with your email" }));
    expect(screen.getByRole("heading", { name: "Create an account" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: " ana@acme.com " } });
    fireEvent.click(screen.getByRole("button", { name: "Send a code" }));
    await screen.findByRole("heading", { name: "Check your email" });
    expect(steps.sendCode).toHaveBeenCalledWith("ana@acme.com");
    expect(document.body.textContent).toContain("ana@acme.com");
    const input = screen.getByLabelText("Code");
    fireEvent.change(input, { target: { value: "12a3-456" } });
    expect((input as HTMLInputElement).value).toBe("123456");
    fireEvent.click(screen.getByRole("button", { name: "Create my passkey" }));
    await waitFor(() => expect(steps.createPasskey).toHaveBeenCalledWith("signed-token"));
    expect(steps.verifyCode).toHaveBeenCalledWith("ana@acme.com", "123456");
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/onboarding"));
  });

  it("shows a wrong code as an error and keeps the person on the code step", async () => {
    const steps = {
      sendCode: vi.fn(async () => undefined),
      verifyCode: vi.fn(async () => { throw new Error("That code is wrong or has expired. Ask for a new one."); }),
      createPasskey: vi.fn(async () => undefined),
    };
    wrap(<SignIn signUp={steps} />);
    fireEvent.click(screen.getByRole("button", { name: "Create an account with your email" }));
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "bo@acme.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send a code" }));
    fireEvent.change(await screen.findByLabelText("Code"), { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "Create my passkey" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/wrong or has expired/));
    expect(steps.createPasskey).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send a new code" }));
    await screen.findByText("A new code is on its way.");
    expect(steps.sendCode).toHaveBeenCalledTimes(2);
  });

  it("lists the wallets by network, detected first, with their own icons, and signs in with the one picked", async () => {
    const wallet = vi.fn(async () => { throw new Error("stop"); });
    wrap(<SignIn wallet={wallet} loadWallets={async () => OPTIONS} />);
    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect a wallet" });
    expect([...dialog.querySelectorAll("section")].map((section) => section.getAttribute("aria-label"))).toEqual(["Ethereum and EVM networks", "Solana", "NEAR"]);
    // Each icon is the wallet's own, shown as an image (never inline SVG).
    expect(dialog.querySelector('img[src^="data:image/svg+xml"]')).not.toBeNull();
    expect(dialog.querySelector("svg")).toBeNull();
    const install = screen.getByRole("link", { name: /MetaMask/ });
    expect(install.getAttribute("href")).toBe("https://support.metamask.io/start/getting-started-with-metamask/");
    expect(install.getAttribute("rel")).toBe("noopener noreferrer");
    fireEvent.click(screen.getByRole("button", { name: /Phantom/ }));
    await waitFor(() => expect(wallet).toHaveBeenCalledWith({ network: "solana", id: "Phantom", name: "Phantom" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("stop"));
  });
});

describe("wallet discovery", () => {
  it("merges the wallets announced with the known ones, the detected first, and keeps only image data URIs", () => {
    const options = walletOptions({
      evm: [{ info: { uuid: "u", name: "Rabby Wallet", icon: "data:image/svg+xml;base64,PHN2Zy8+", rdns: "io.rabby" }, provider: { request: async () => null } }],
      solana: [{ name: "Phantom", icon: "javascript:alert(1)" as never }],
      near: [{ id: "hot-wallet", name: "HOT Wallet", iconUrl: "https://storage.herewallet.app/logo.png", available: false, downloadUrl: "https://hot-labs.org/wallet" }],
    });
    expect(options.filter((option) => option.network === "evm").map((option) => [option.name, option.installed])).toEqual([["Rabby Wallet", true], ["MetaMask", false], ["Coinbase Wallet", false]]);
    expect(options.find((option) => option.name === "Phantom")!.icon).toBeNull();
    expect(options.filter((option) => option.network === "solana").map((option) => option.name)).toEqual(["Phantom", "Solflare", "Backpack"]);
    expect(options.find((option) => option.name === "HOT Wallet")).toMatchObject({ installed: false, installUrl: "https://hot-labs.org/wallet" });
    expect(safeIcon("data:text/html;base64,AAAA")).toBeNull();
  });

  it("listens for EIP-6963 announcements after asking for them", async () => {
    const asked = vi.fn();
    window.addEventListener("eip6963:requestProvider", asked);
    const found = discoverEvm(10);
    window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "u", name: "Rabby Wallet", icon: "data:image/png;base64,AA", rdns: "io.rabby" }, provider: { request: async () => null } } }));
    expect((await found).map((detail) => detail.info.rdns)).toContain("io.rabby");
    expect(asked).toHaveBeenCalled();
  });

  const RABBY = "18388be9ac2d02726dbac9777c96efaac06d744b2f6d580fccdd4127a6d01fd1";
  const METAMASK = "c57ca95b47569778a828d19178114f4db188b89b763c899ba0be274e97267d96";
  const SOLFLARE = "1ca0bdd4747578705b1939af023d120677c64fe6ca76add81fda36e350605e79";

  it("gives the wallets not installed the registry's logo, and keeps each detected wallet's own icon", async () => {
    const options = walletOptions({
      evm: [{ info: { uuid: "u", name: "Rabby Wallet", icon: "data:image/svg+xml;base64,PHN2Zy8+", rdns: "io.rabby" }, provider: { request: async () => null } }],
      solana: [],
      near: [],
    });
    const ids = missingRegistryIds(options);
    expect(ids).toContain(METAMASK);
    expect(ids).toContain(SOLFLARE);
    expect(ids).not.toContain(RABBY);
    const fetchImpl = vi.fn(async (_url: string) =>
      Response.json({
        listings: {
          [METAMASK]: { image_id: "eebe4a7f-7166-402f-92e0-1f64ca2aa800" },
          [SOLFLARE]: { image_id: "javascript:alert(1)" },
          [RABBY]: { image_id: "255e6ba2-8dfd-43ad-e88e-57cbb98f6800" },
        },
      }),
    );
    const logos = await registryLogos(ids, fetchImpl as unknown as typeof fetch);
    const asked = new URL(fetchImpl.mock.calls[0]![0]);
    expect(asked.origin + asked.pathname).toBe("https://explorer-api.walletconnect.com/v3/all");
    expect(asked.searchParams.get("projectId")).toBe("86f97e20631df63b75cf9218c47a4e4c");
    expect(asked.searchParams.get("ids")!.split(",")).toEqual(ids);
    const shown = withRegistryLogos(options, logos);
    expect(shown.find((option) => option.name === "MetaMask")!.icon).toBe("https://explorer-api.walletconnect.com/v3/logo/sm/eebe4a7f-7166-402f-92e0-1f64ca2aa800?projectId=86f97e20631df63b75cf9218c47a4e4c");
    // An image id that is not one is ignored; a detected wallet keeps the icon it announced.
    expect(shown.find((option) => option.name === "Solflare")!.icon).toBeNull();
    expect(shown.find((option) => option.name === "Rabby Wallet")!.icon).toBe("data:image/svg+xml;base64,PHN2Zy8+");
  });

  it("shows the wallet's initial when its logo does not load", async () => {
    const logo = "https://explorer-api.walletconnect.com/v3/logo/sm/eebe4a7f-7166-402f-92e0-1f64ca2aa800?projectId=86f97e20631df63b75cf9218c47a4e4c";
    wrap(<WalletPicker onPick={() => {}} onClose={() => {}} load={async () => [{ network: "evm", id: "io.metamask", name: "MetaMask", icon: logo, installed: false, installUrl: "https://support.metamask.io/" }]} />);
    const link = await screen.findByRole("link", { name: /MetaMask/ });
    const img = link.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(logo);
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    fireEvent.error(img);
    await waitFor(() => expect(link.querySelector("img")).toBeNull());
    expect(link.querySelector(".kl-mono")!.textContent).toBe("M");
  });

  it("leaves the initials when the registry does not answer", async () => {
    const down = vi.fn(async () => { throw new TypeError("network"); });
    expect((await registryLogos([METAMASK], down as unknown as typeof fetch)).size).toBe(0);
    const refused = vi.fn(async () => new Response("no", { status: 403 }));
    expect((await registryLogos([METAMASK], refused as unknown as typeof fetch)).size).toBe(0);
    const never = vi.fn();
    expect((await registryLogos(["not-an-id"], never as unknown as typeof fetch)).size).toBe(0);
    expect(never).not.toHaveBeenCalled();
  });
});

describe("first setup", () => {
  it("has four steps and starts by naming the organization", async () => {
    auth.organizations = [];
    stubApi({});
    expect([...STEPS]).toEqual(["Organization", "Kit", "Account", "Agent"]);
    wrap(<Onboarding />, "/onboarding");
    fireEvent.change(screen.getByPlaceholderText("Acme"), { target: { value: "Acme SAS" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Start from a kit" })).toBeTruthy());
    expect(auth.created[0]!.name).toBe("Acme SAS");
    expect(auth.created[0]!.slug).toMatch(/^acme-sas-[a-z0-9]+$/);
  });

  it("opens the account with the kit chosen, in one signature, with the API's real calls", async () => {
    auth.organizations = [{ id: "org-1", name: "Acme" }];
    const calls = stubApi({
      "POST /accounts/creation-challenge": { challenge: "c".repeat(44), expires_at: "2026-12-01T00:10:00.000Z" },
      "POST /accounts": { id: "acc-1", name: "Treasury", status: "creating", vault: "treasury.v", multisig: "treasury.v", code_hash: null, wallets: [], created_at: "2026-12-01T00:00:00.000Z", setup_action_id: "act-setup" },
      "GET /accounts/acc-1": { id: "acc-1", name: "Treasury", status: "creating" },
      "GET /kits": { data: [{ id: "payments", name: "Payments", description: "Pay suppliers", networks: ["base"], roles: [], parameters: {} }] },
    });
    localStorage.setItem("euthyna:wallet", JSON.stringify({ network: "evm", id: "io.rabby", name: "Rabby" }));
    const prove = vi.fn(async () => ({ kind: "signer" as const, signer: "evm:0x00000000000000000000000000000000000000aa", signature: "0x01" }));
    wrap(<Onboarding prove={prove} />, "/onboarding");
    // The kit first: it is part of what the account opens with.
    fireEvent.click(await screen.findByRole("radio", { name: /Payments/ }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.change(await screen.findByPlaceholderText("Treasury"), { target: { value: "Treasury" } });
    fireEvent.click(screen.getByRole("radio", { name: "Rabby" }));
    expect(screen.getByText(/You sign once/).textContent).toMatch(/applies the kit Payments/);
    fireEvent.click(screen.getByRole("button", { name: "Open the account" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Add your first agent" })).toBeTruthy());
    const setup = { networks: ["base", "solana"], kit: { id: "payments", profile: "payments", parameters: { budget: { amount: "100000000", period_seconds: 86_400 } } } };
    expect(prove).toHaveBeenCalledTimes(1);
    expect(prove).toHaveBeenCalledWith("evm", "Treasury", "c".repeat(44), "Treasury owner", setup);
    const created = calls.find((call) => call.method === "POST" && call.path === "/accounts")!;
    expect(created.body).toEqual({ name: "Treasury", challenge: "c".repeat(44), owners: [{ kind: "signer", signer: "evm:0x00000000000000000000000000000000000000aa", signature: "0x01" }], threshold: 1, networks: ["base", "solana"], proof: "setup", kit: setup.kit });
    // No second signature: nothing proposes the kit after the account.
    expect(calls.some((call) => call.path.includes("/kits/"))).toBe(false);
    expect(screen.getByRole("status").textContent).toMatch(/being made on chain/);
  });

  it("signs only the setup it asked for, bound to this creation", async () => {
    const { evmSigner, ownerChallenge, signRequest, toHex } = await import("@euthyna/sdk/owner-actions");
    const challenge = "c".repeat(44);
    const signer = evmSigner("0x00000000000000000000000000000000000000aa");
    const setup = { networks: ["base", "solana"], kit: { id: "payments", profile: "payments", parameters: {} } };
    const call = (method: string) => ({ method, args: "e30=", gas_tgas: 20 });
    const bare: OwnerActionInClear = { vault: "treasury.v", action_id: await setupActionId(challenge), expires_at_ns: "1800000000000000000", action: { Calls: { calls: [call("request_wallet"), call("request_solana_wallet"), call("queue_rule_change")] } } };
    // The vault's own text (audit A-04): what the wallet shows and the challenge covers.
    const action: OwnerActionInClear = { ...bare, text: ownerActionText(bare) };
    const request = signRequest(signer, action.vault, toHex(ownerChallenge(action)).replace(/^0x/, ""), action.text!);
    await expect(checkSetupRequest({ request, owner_action: action }, signer, challenge, setup)).resolves.toEqual(action);
    // A wallet asked to show another text, a text that is not the action's, or no text: refused.
    const lying = signRequest(signer, action.vault, toHex(ownerChallenge(action)).replace(/^0x/, ""), "Set up the account");
    await expect(checkSetupRequest({ request: lying, owner_action: action }, signer, challenge, setup)).rejects.toThrow(/vault's text/);
    await expect(checkSetupRequest({ request, owner_action: { ...action, text: "Set up the account" } }, signer, challenge, setup)).rejects.toThrow(/do not sign/);
    await expect(checkSetupRequest({ request, owner_action: bare }, signer, challenge, setup)).rejects.toThrow(/vault's text/);
    // Another creation's id, roles where no kit was chosen, or a request for another action: refused.
    await expect(checkSetupRequest({ request, owner_action: { ...action, action_id: "ab".repeat(32) } }, signer, challenge, setup)).rejects.toThrow(/not bound/);
    await expect(checkSetupRequest({ request, owner_action: action }, signer, challenge, { networks: setup.networks })).rejects.toThrow(/not the one asked/);
    const other = { ...bare, expires_at_ns: "1900000000000000000", text: ownerActionText({ ...bare, expires_at_ns: "1900000000000000000" }) };
    await expect(checkSetupRequest({ request, owner_action: other }, signer, challenge, setup)).rejects.toThrow(/do not sign/);
  });

  it("turns a budget into a kit's parameters, in USDC base units", () => {
    expect(kitParameters("payments", "100", 1)).toEqual({ budget: { amount: "100000000", period_seconds: 86_400 } });
    expect(kitParameters("defi", "2.5", 7)).toEqual({ swap: { budget: { amount: "2500000", period_seconds: 604_800 } } });
    expect(slugOf("Société Générale!")).toBe("societe-generale");
  });
});

describe("settings", () => {
  it("keeps the organization, the profile and the security; people are in Members", async () => {
    const calls = stubApi({
      "GET /v1/console/people": { data: [{ id: "m1", name: "Ana", role: "owner", wallets: [{ kind: "evm", id: "0xAbC0000000000000000000000000000000000001" }], device_keys: 1, signed_in: true, you: true }] },
    });
    wrap(<SettingsPage />, "/settings");
    // Her name is hers to change, from Settings.
    await waitFor(() => expect((screen.getByPlaceholderText("Ana Ruiz") as HTMLInputElement).value).toBe("Ana"));
    expect(screen.getByText("MacBook")).toBeTruthy();
    expect(screen.queryByText("People")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add person" })).toBeNull();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });
});

describe("invitation links", () => {
  it("names the invitation on the sign-in page and resumes it after an email sign-up", () => {
    const token = "A".repeat(43);
    rememberInvitation("not a token");
    expect(pendingInvitation()).toBeNull();
    expect(afterSignUp()).toBe("/onboarding");
    rememberInvitation(token);
    expect(afterSignUp()).toBe(`/invite/${token}`);
    forgetInvitation();
    expect(pendingInvitation()).toBeNull();
    wrap(<SignIn invitation="You are invited to join Acme as a member of its console." />);
    expect(screen.getByText("You are invited to join Acme as a member of its console.")).toBeTruthy();
    expect(screen.getByText("New to Euthyna? Create your account, then accept the invitation.")).toBeTruthy();
  });
});

describe("addresses and networks as people read them", () => {
  it("names a person once: their name, else their address in short, never both the same", () => {
    const address = "0x1D69000000000000000000000000000000000Fceb";
    const byAddress = { name: address, wallets: [{ kind: "evm" as const, id: address }] };
    expect(personTitle(byAddress)).toEqual({ text: address, address: true });
    expect(otherWallets(byAddress)).toEqual([]);
    expect(personTitle({ name: "Ana", wallets: [{ kind: "evm", id: address }] })).toEqual({ text: "Ana", address: false });
    expect(personTitle({ name: "ana.near", wallets: [{ kind: "near", id: "ana.near" }] })).toEqual({ text: "ana.near", address: false });
    expect(short(address)).toBe("0x1D69…Fceb");
  });

  it("names the account's networks instead of their CAIP-2 ids", () => {
    expect(networkName("near:testnet")).toBe("NEAR testnet");
    expect(networkName("eip155:84532")).toBe("Base Sepolia");
    expect(networkName("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1")).toBe("Solana devnet");
    expect(networkName("eip155:999999")).toBe("eip155:999999");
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

  it("shows the vault's own text and signs only a request that shows it (audit A-04)", () => {
    const withText: OwnerActionInClear = { ...inClear, text: ownerActionText(inClear) };
    const current = { id: "act-1", owner_action: withText } as unknown as Action;
    expect(actionInClear(current)).toEqual(["Euthyna vault acme.vault.testnet", "Owner changes wait 172800 s", `Action ${"ab".repeat(32)}, valid until 1800000000000000000 ns`]);
    const challenge = toHex(ownerChallenge(withText));
    expect(() => checkRequest(current, owner, signRequest(owner, inClear.vault, challenge, withText.text!))).not.toThrow();
    expect(() => checkRequest(current, owner, signRequest(owner, inClear.vault, challenge, "Pause the agents"))).toThrow(/vault's text/);
    // A text that is not the action's is never shown as if it were.
    const forged = { id: "act-1", owner_action: { ...inClear, text: "Euthyna vault acme.vault.testnet\nPause the agents" } } as unknown as Action;
    expect(actionInClear(forged)[0]).toMatch(/could not be read.*do not sign/);
  });
});

describe("identity helpers", () => {
  it("makes device keys for the parent domain and types EIP-712 domains as given", () => {
    expect(deviceRpId("app.euthyna.io")).toBe("euthyna.io");
    expect(deviceRpId("localhost")).toBe("localhost");
    expect(eip712DomainFields({ name: "Euthyna", version: "1" }).map((field) => field.name)).toEqual(["name", "version"]);
  });
});

describe("sign-in errors", () => {
  it("says Euthyna could not be reached for a network failure or a 5xx, and keeps a refusal's own words", async () => {
    const { signInError, UNREACHABLE } = await import("../identity.js");
    expect(signInError(undefined, undefined).message).toBe(UNREACHABLE);
    expect(signInError(502, "Bad Gateway").message).toBe(UNREACHABLE);
    expect(signInError(401, "Invalid signature").message).toBe("Invalid signature");
    expect(signInError(400, undefined).message).toBe("Sign-in refused");
  });
});
