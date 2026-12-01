import { ownerActionText, ownerChallenge, passkeySigner, signRequest, toHex, type OwnerActionInClear } from "@euthyna/sdk/owner-actions";
import { p256 } from "@noble/curves/nist.js";
import { describe, expect, it } from "vitest";

import { checkAsk, parseAsk, type Fetch, type SignAsk } from "./core.js";

const CONSOLE = "https://app.euthyna.io";
const vault = "acme.euthyna-accounts.testnet";
const signer = passkeySigner("euthyna.io", p256.getPublicKey(p256.utils.randomSecretKey(), true));
const other = passkeySigner("euthyna.io", p256.getPublicKey(p256.utils.randomSecretKey(), true));

const action: OwnerActionInClear = {
  vault,
  action_id: "11".repeat(32),
  expires_at_ns: "1800000000000000000",
  action: { SetOwners: { owners: { owners: [other], threshold: 1 } } },
};
/** The vault's own text (audit A-04), and the challenge that covers it; the former one for an older vault. */
const text = ownerActionText(action);
const challenge = toHex(ownerChallenge({ ...action, text }));
const legacy = toHex(ownerChallenge(action));

function ask(overrides: Partial<Record<string, unknown>> = {}, over = challenge): Record<string, unknown> {
  return { type: "euthyna:sign", version: 1, owner_action: action, signer, request: signRequest(signer, vault, over, ""), ...overrides };
}

type Views = Partial<Record<"owner_challenge" | "owner_action_text" | "get_owners", unknown | "missing-method" | "missing-account">>;

function chain(views: Views): Fetch {
  return async (_url, init) => {
    const method = (JSON.parse(init.body) as { params: { method_name: keyof Views } }).params.method_name;
    const answer = views[method];
    if (answer === "missing-method") return { json: async () => ({ result: { error: "wasm execution failed with error: MethodResolveError(MethodNotFound)" } }) };
    if (answer === "missing-account" || answer === undefined) return { json: async () => ({ error: { cause: { name: "UNKNOWN_ACCOUNT" }, data: "account does not exist" } }) };
    return { json: async () => ({ result: { result: [...new TextEncoder().encode(JSON.stringify(answer))] } }) };
  };
}

const honest = chain({
  owner_challenge: challenge,
  owner_action_text: text,
  get_owners: { owners: [signer], threshold: 1 },
});

describe("parseAsk", () => {
  it("ignores a message from another origin", () => {
    expect(() => parseAsk("https://evil.example", ask())).toThrow(/ignored/);
    expect(() => parseAsk("https://docs.euthyna.io", ask())).toThrow(/ignored/);
  });

  it("keeps nothing the console adds: no text of its own reaches the page", () => {
    const parsed = parseAsk(CONSOLE, ask({ text: ["Pause the account"], summary: "Pause" }));
    expect(Object.keys(parsed).sort()).toEqual(["owner_action", "request", "signer", "type", "version"]);
  });

  it("refuses what is not a passkey request", () => {
    expect(() => parseAsk(CONSOLE, ask({ signer: "evm:0x0000000000000000000000000000000000000001" }))).toThrow(/passkey/);
    expect(() => parseAsk(CONSOLE, ask({ owner_action: { ...action, action_id: "zz" } }))).toThrow(/action_id/);
  });
});

describe("checkAsk", () => {
  it("shows the vault's text, not the console's", async () => {
    const checked = await checkAsk(parseAsk(CONSOLE, ask({ text: ["Pause the account"] })), honest);
    expect(checked).toEqual({ text: text.split("\n"), source: "vault", owner: true });
  });

  it("refuses a vault text that is not the action's", async () => {
    const fetchFn = chain({ owner_challenge: challenge, owner_action_text: `Euthyna vault ${vault}\nPause the account`, get_owners: { owners: [signer], threshold: 1 } });
    await expect(checkAsk(parseAsk(CONSOLE, ask()), fetchFn)).rejects.toThrow(/not this action's/);
  });

  it("refuses a request whose challenge is not this action's", async () => {
    const forged = signRequest(signer, vault, "22".repeat(32), "");
    await expect(checkAsk(parseAsk(CONSOLE, ask({ request: forged })), honest)).rejects.toThrow(/not this action's challenge/);
  });

  it("refuses when the vault computes another challenge", async () => {
    const fetchFn = chain({ owner_challenge: "33".repeat(32), owner_action_text: text, get_owners: { owners: [signer], threshold: 1 } });
    await expect(checkAsk(parseAsk(CONSOLE, ask()) as SignAsk, fetchFn)).rejects.toThrow(/another challenge/);
  });

  it("refuses a passkey that is not an owner", async () => {
    const fetchFn = chain({ owner_challenge: challenge, owner_action_text: text, get_owners: { owners: [other], threshold: 1 } });
    await expect(checkAsk(parseAsk(CONSOLE, ask()), fetchFn)).rejects.toThrow(/not an owner/);
  });

  it("reads the action itself for a vault older than the text view", async () => {
    const fetchFn = chain({ owner_challenge: legacy, owner_action_text: "missing-method", get_owners: { owners: [signer], threshold: 1 } });
    const checked = await checkAsk(parseAsk(CONSOLE, ask({}, legacy)), fetchFn);
    expect(checked.source).toBe("page");
    expect(checked.text.length).toBeGreaterThan(0);
    expect(checked.text.join(" ")).not.toMatch(/Pause/);
  });

  it("for an account not created yet, signs without an owner list", async () => {
    // The new vault runs the current version: the text is derived by its rules, its challenge covers it.
    const checked = await checkAsk(parseAsk(CONSOLE, ask()), chain({}));
    expect(checked).toMatchObject({ text: text.split("\n"), source: "page", owner: null });
  });
});
