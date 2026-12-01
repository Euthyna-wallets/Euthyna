// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear(), key: () => null, length: 0 },
  });
});

vi.mock("./auth.js", () => ({
  authClient: {
    useSession: () => ({ isPending: true, data: null }),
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
    at("/");
    expect(screen.getByText("Opening the console…")).toBeTruthy();
  });
});
