import { afterEach, describe, expect, it, vi } from "vitest";

import { solanaRpc } from "./solana.js";

afterEach(() => vi.unstubAllGlobals());

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("solanaRpc over a list", () => {
  it("moves to the next endpoint when one is down, limited or failing", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(url);
      if (url === "https://a.example") throw new TypeError("fetch failed");
      if (url === "https://b.example") return answer(429, {});
      return answer(200, { jsonrpc: "2.0", id: 1, result: 42 });
    });
    await expect(solanaRpc("https://a.example,https://b.example,https://c.example")<number>("getSlot", [])).resolves.toBe(42);
    expect(seen).toEqual(["https://a.example", "https://b.example", "https://c.example"]);
  });

  it("takes a chain error as the answer, from the first endpoint", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(url);
      return answer(200, { jsonrpc: "2.0", id: 1, error: { message: "Transaction simulation failed" } });
    });
    await expect(solanaRpc(["https://a.example", "https://b.example"])("sendTransaction", [])).rejects.toThrow(/simulation failed/);
    expect(seen).toEqual(["https://a.example"]);
  });

  it("fails when no endpoint answers", async () => {
    vi.stubGlobal("fetch", async () => answer(503, {}));
    await expect(solanaRpc(["https://a.example", "https://b.example"])("getSlot", [])).rejects.toThrow(/503/);
  });
});
