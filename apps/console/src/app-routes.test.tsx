// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ current: { isPending: true, data: null } as { isPending: boolean; data: unknown } }));

vi.mock("./auth.js", () => ({
  authClient: {
    useSession: () => session.current,
    organization: { list: async () => ({ data: [] }) },
  },
}));

import { AppRoutes } from "./App.js";

afterEach(cleanup);

const at = (path: string) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("app.euthyna.io", () => {
  it("opens the console at its root, behind the sign-in gate", () => {
    session.current = { isPending: true, data: null };
    at("/");
    expect(screen.getByText("Opening the console…")).toBeTruthy();
  });

  it("asks a signed-out person to sign in, on every path, the old public pages included", () => {
    session.current = { isPending: false, data: null };
    for (const path of ["/", "/requests", "/atlantis", "/rob", "/market", "/governance"]) {
      at(path);
      expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
      cleanup();
    }
  });

  it("opens the recovery pages without signing in: whoever lost the keys cannot sign in", () => {
    session.current = { isPending: false, data: null };
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    at("/recover");
    expect(screen.getByRole("heading", { name: "Recover an account" })).toBeTruthy();
    cleanup();
    at("/recovery/keys");
    expect(screen.getByRole("heading", { name: "DKIM keys" })).toBeTruthy();
    vi.unstubAllGlobals();
  });
});
