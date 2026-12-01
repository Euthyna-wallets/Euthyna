/**
 * A passkey shows nothing of what it signs, so a passkey owner signs in a separate window,
 * sign.euthyna.io: a small page served apart from this console that reads the action from the
 * vault, shows it, then asks the passkey (apps/sign). This console only hands over the action and
 * the request; it never asks the passkey for an owner action itself. Messages are taken only from
 * that window, at its origin, and sent only to it.
 */
import type { OwnerActionInClear, SignRequest } from "@euthyna/sdk/owner-actions";

import type { Signed } from "./identity.js";

export const SIGN_ORIGIN: string = import.meta.env.VITE_SIGN_ORIGIN ?? "https://sign.euthyna.io";

type WebAuthnRequest = Extract<SignRequest, { kind: "webauthn" }>;

export type SignWindowAsk = { owner_action: OwnerActionInClear; signer: string; request: WebAuthnRequest; credential?: string | undefined };

type Opener = (url: string, target: string, features: string) => Window | null;

/** Opens the signing window and resolves with the passkey's signature, or rejects if it is closed or cancelled. */
export function signInWindow(ask: SignWindowAsk, open: Opener = (url, target, features) => window.open(url, target, features), host: Window = window, timeoutMs = 10 * 60_000): Promise<Omit<Signed, "signer"> & { signer: string }> {
  const popup = open(`${SIGN_ORIGIN}/`, "euthyna-sign", "popup,width=480,height=680");
  if (!popup) return Promise.reject(new Error("Your browser blocked the signing window. Allow pop-ups for this site, then sign again."));
  return new Promise((resolve, reject) => {
    let sent = false;
    const finish = (error?: Error) => {
      host.removeEventListener("message", onMessage);
      clearInterval(watch);
      clearTimeout(timer);
      if (error) reject(error);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== SIGN_ORIGIN || event.source !== popup) return;
      const data = event.data as { type?: string; signer?: unknown; signature?: unknown; authenticator_data?: unknown; client_data_json?: unknown } | null;
      if (data?.type === "euthyna:sign-ready" && !sent) {
        sent = true;
        const message: Record<string, unknown> = { type: "euthyna:sign", version: 1, owner_action: ask.owner_action, signer: ask.signer, request: ask.request };
        if (ask.credential) message.credential = ask.credential;
        popup.postMessage(message, SIGN_ORIGIN);
      } else if (data?.type === "euthyna:signed") {
        if (data.signer !== ask.signer || typeof data.signature !== "string" || typeof data.authenticator_data !== "string" || typeof data.client_data_json !== "string") {
          finish(new Error("The signing window answered for another signer. Nothing was sent."));
          return;
        }
        finish();
        resolve({ signer: ask.signer, signature: data.signature, authenticator_data: data.authenticator_data, client_data_json: data.client_data_json });
      } else if (data?.type === "euthyna:cancelled") {
        finish(new Error("Not signed: the signing window was cancelled or refused this action."));
      }
    };
    host.addEventListener("message", onMessage);
    const watch = setInterval(() => popup.closed && finish(new Error("The signing window was closed before signing.")), 500);
    const timer = setTimeout(() => {
      finish(new Error("The signing window timed out."));
      popup.close();
    }, timeoutMs);
  });
}
