// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { SIGN_ORIGIN, signInWindow, type SignWindowAsk } from "./sign-window.js";

const ask: SignWindowAsk = {
  owner_action: { vault: "acme.euthyna-accounts.testnet", action_id: "11".repeat(32), expires_at_ns: "1", action: "CancelRecovery" },
  signer: "passkey:euthyna.io:AAAA",
  request: { kind: "webauthn", rp_id: "euthyna.io", challenge: "abc", allow_credential_key: "AAAA" },
};

function fakePopup() {
  return { closed: false, postMessage: vi.fn(), close: vi.fn() } as unknown as Window & { postMessage: ReturnType<typeof vi.fn> };
}

function deliver(host: EventTarget, data: unknown, origin: string, source: unknown) {
  const event = new MessageEvent("message", { data, origin });
  Object.defineProperty(event, "source", { value: source });
  host.dispatchEvent(event);
}

afterEach(() => vi.useRealTimers());

describe("signInWindow", () => {
  it("sends the ask only to the signing window, once it is ready, and takes its signature", async () => {
    const popup = fakePopup();
    const host = new EventTarget() as unknown as Window;
    const opened: string[] = [];
    const done = signInWindow(ask, (url) => (opened.push(url), popup), host);
    expect(opened).toEqual([`${SIGN_ORIGIN}/`]);
    deliver(host, { type: "euthyna:sign-ready" }, SIGN_ORIGIN, popup);
    expect(popup.postMessage).toHaveBeenCalledTimes(1);
    expect(popup.postMessage.mock.calls[0]![1]).toBe(SIGN_ORIGIN);
    expect(popup.postMessage.mock.calls[0]![0]).toMatchObject({ type: "euthyna:sign", version: 1, signer: ask.signer });
    deliver(host, { type: "euthyna:signed", signer: ask.signer, signature: "s", authenticator_data: "a", client_data_json: "c" }, SIGN_ORIGIN, popup);
    await expect(done).resolves.toEqual({ signer: ask.signer, signature: "s", authenticator_data: "a", client_data_json: "c" });
  });

  it("ignores messages from another origin or another window", async () => {
    const popup = fakePopup();
    const host = new EventTarget() as unknown as Window;
    const done = signInWindow(ask, () => popup, host);
    deliver(host, { type: "euthyna:signed", signer: ask.signer, signature: "forged", authenticator_data: "a", client_data_json: "c" }, "https://evil.example", popup);
    deliver(host, { type: "euthyna:signed", signer: ask.signer, signature: "forged", authenticator_data: "a", client_data_json: "c" }, SIGN_ORIGIN, {});
    deliver(host, { type: "euthyna:cancelled" }, SIGN_ORIGIN, popup);
    await expect(done).rejects.toThrow(/cancelled/);
  });

  it("refuses an answer for another signer", async () => {
    const popup = fakePopup();
    const host = new EventTarget() as unknown as Window;
    const done = signInWindow(ask, () => popup, host);
    deliver(host, { type: "euthyna:signed", signer: "passkey:euthyna.io:BBBB", signature: "s", authenticator_data: "a", client_data_json: "c" }, SIGN_ORIGIN, popup);
    await expect(done).rejects.toThrow(/another signer/);
  });

  it("says so when the browser blocks the window", async () => {
    await expect(signInWindow(ask, () => null)).rejects.toThrow(/blocked/);
  });
});
