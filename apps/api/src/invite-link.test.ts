import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";

import { buildAuthOptions, type AuthEnvironment } from "./auth.js";
import { INVALID_INVITATION, type Invitations } from "./invitations.js";

const authEnv: AuthEnvironment = {
  BETTER_AUTH_SECRET: "0123456789012345678901234567890123456789",
  BETTER_AUTH_URL: "http://api.example.com",
  CONSOLE_ORIGIN: "https://app.example.com",
};
const TOKEN = "a".repeat(43);

async function instance() {
  const accepted: string[] = [];
  const fake: Pick<Invitations, "preview" | "accept"> = {
    preview: async (token) => (token === TOKEN ? { organization: "Acme", role: "member", name: null } : null),
    accept: async (token, userId) => {
      if (token !== TOKEN || accepted.length) return null;
      accepted.push(userId);
      return "org-1";
    },
  };
  const { auth } = await getTestInstance(
    { ...buildAuthOptions(authEnv, undefined, undefined, undefined, fake), emailAndPassword: { enabled: true } },
    { port: 3001 },
  );
  const jar = new Map<string, string>();
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const headers: Record<string, string> = { origin: authEnv.CONSOLE_ORIGIN };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (jar.size) headers.cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await auth.handler(new Request(`${authEnv.BETTER_AUTH_URL}/api/auth${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) }));
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const index = pair!.indexOf("=");
      jar.set(pair!.slice(0, index), pair!.slice(index + 1));
    }
    return response;
  };
  return { auth, call, accepted };
}

describe("invitation links (better-auth plugin)", () => {
  it("previews a working link, and answers every other one the same way", async () => {
    const { call } = await instance();
    expect(await (await call("GET", `/invitation/preview?token=${TOKEN}`)).json()).toEqual({ organization: "Acme", role: "member", name: null });
    for (const token of ["b".repeat(43), "x"]) {
      const response = await call("GET", `/invitation/preview?token=${token}`);
      expect(response.status).toBe(404);
      expect((await response.json()).message).toBe(INVALID_INVITATION);
    }
  });

  it("needs a session, spends the link once and makes its organization the active one", async () => {
    const { call, accepted } = await instance();
    expect((await call("POST", "/invitation/accept-link", { token: TOKEN })).status).toBe(401);
    expect((await call("POST", "/sign-up/email", { email: "ana@example.com", password: "a long enough password", name: "Ana" })).status).toBe(200);
    const response = await call("POST", "/invitation/accept-link", { token: TOKEN });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ organizationId: "org-1" });
    expect(accepted).toHaveLength(1);
    const session = await (await call("GET", "/get-session")).json();
    expect(session.session.activeOrganizationId).toBe("org-1");
    expect((await call("POST", "/invitation/accept-link", { token: TOKEN })).status).toBe(404);
  });

  it("closes the organization plugin's own invitations, accepted by id", async () => {
    const { call } = await instance();
    for (const path of ["/organization/accept-invitation", "/organization/invite-member"]) {
      expect((await call("POST", path, { invitationId: "x" })).status).toBe(404);
    }
    expect((await call("GET", "/organization/get-invitation?id=x")).status).toBe(404);
  });
});
