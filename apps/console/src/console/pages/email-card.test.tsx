// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../auth.js", () => ({ authClient: { useSession: () => ({ data: null, isPending: false }) } }));

import { linkedEmail } from "../identity.js";
import { EmailCard } from "./SettingsPage.js";

afterEach(cleanup);

const show = (current: string | null, steps: { send: (email: string) => Promise<void>; link: (email: string, code: string) => Promise<string> }) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <EmailCard current={current} steps={steps} />
    </QueryClientProvider>,
  );

describe("Settings › Email", () => {
  it("links a verified email to a wallet's account: code sent, code back, address shown", async () => {
    const steps = { send: vi.fn(async () => undefined), link: vi.fn(async (email: string) => email) };
    show(null, steps);
    expect(screen.getByText(/No email yet/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: " Ana@Acme.com " } });
    fireEvent.click(screen.getByRole("button", { name: "Send a code" }));
    await waitFor(() => expect(steps.send).toHaveBeenCalledWith("ana@acme.com"));
    await screen.findByText(/We sent a six-digit code to ana@acme.com/);
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "12a3456" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(steps.link).toHaveBeenCalledWith("ana@acme.com", "123456"));
    await screen.findByText("ana@acme.com");
    expect(screen.getByText("Verified")).toBeTruthy();
  });

  it("changes the email through a new verification, and shows a wrong code", async () => {
    const steps = { send: vi.fn(async () => undefined), link: vi.fn(async () => { throw new Error("That code is wrong or has expired. Ask for a new one."); }) };
    show("old@acme.com", steps);
    expect(screen.getByText("old@acme.com")).toBeTruthy();
    expect(screen.queryByLabelText("New email")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.change(screen.getByLabelText("New email"), { target: { value: "new@acme.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send a code" }));
    await screen.findByLabelText("Code");
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await screen.findByText(/wrong or has expired/);
    expect(screen.getByText("old@acme.com")).toBeTruthy();
  });

  it("never shows a wallet's placeholder address as an email", () => {
    expect(linkedEmail({ email: "0xabc@siwe.placeholder.invalid", emailVerified: true })).toBeNull();
    expect(linkedEmail({ email: "ana.near@near.mandateos.invalid", emailVerified: true })).toBeNull();
    expect(linkedEmail({ email: "ana@acme.com", emailVerified: false })).toBeNull();
    expect(linkedEmail({ email: "ana@acme.com", emailVerified: true })).toBe("ana@acme.com");
  });
});
