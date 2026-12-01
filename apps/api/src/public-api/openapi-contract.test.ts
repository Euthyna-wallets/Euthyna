/**
 * The contract (api/openapi.yaml) names exactly the routes the server has: every documented
 * endpoint exists, and every endpoint of the public API is documented.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** `METHOD /path` for every operation of the spec, with `{param}` kept as is. */
function documented(): Set<string> {
  const lines = readFileSync(here("../../../../api/openapi.yaml"), "utf8").split("\n");
  const found = new Set<string>();
  let path: string | null = null;
  for (const line of lines) {
    const p = /^ {2}(\/v1\/\S+):\s*$/.exec(line);
    if (p) {
      path = p[1]!;
      continue;
    }
    if (/^ {2}\S/.test(line) || /^\S/.test(line)) path = null;
    const m = /^ {4}(get|post|put|delete|patch):\s*$/.exec(line);
    if (path && m) found.add(`${m[1]!.toUpperCase()} ${path}`);
  }
  return found;
}

/** `METHOD /path` for routes registered in a source file, `:param` written `{param}`. */
function registered(file: string, prefix: string): Set<string> {
  const source = readFileSync(here(file), "utf8");
  const found = new Set<string>();
  for (const match of source.matchAll(/app\.(get|post|put|delete|patch)\("([^"]+)"/g)) {
    const path = `${prefix}${match[2]!}`.replace(/:([a-zA-Z_]+)/g, "{$1}");
    if (path.startsWith("/v1/")) found.add(`${match[1]!.toUpperCase()} ${path}`);
  }
  return found;
}

describe("api/openapi.yaml", () => {
  const spec = documented();
  const publicApi = registered("./router.ts", "/v1");
  // Agents' routes under /v1/operations are mounted by the server itself.
  const server = registered("../app.ts", "");
  const normalize = (route: string) => route.replace(/\{[^}]+\}/g, "{}");
  const known = new Set([...publicApi, ...server].map(normalize));

  it("documents only routes the server has", () => {
    expect([...spec].filter((route) => !known.has(normalize(route)))).toEqual([]);
  });

  it("serves every public API route to API keys (mounted by the server)", () => {
    const source = readFileSync(here("../app.ts"), "utf8");
    const list = /for \(const path of (\[[^\]]+\])\) app\.use\(path, onlyPublicApi\)/.exec(source);
    expect(list).not.toBeNull();
    const mounts = [...(JSON.parse(list![1]!) as string[]), "/v1/operations", "/v1/operations/*"];
    const reached = (path: string) => mounts.some((mount) => (mount.endsWith("/*") ? path.startsWith(mount.slice(0, -1)) : path === mount));
    expect([...publicApi].map((route) => route.split(" ")[1]!).filter((path) => !reached(path))).toEqual([]);
  });

  it("documents every route of the public API", () => {
    const documentedRoutes = new Set([...spec].map(normalize));
    expect([...publicApi].filter((route) => !documentedRoutes.has(normalize(route)))).toEqual([]);
  });
});
