/**
 * The window itself: say ready to the console that opened it, take one ask, check it against the
 * vault, show what will be signed, ask the passkey, hand the signature back, close.
 */
import { challengeBytes, checkAsk, parseAsk, toBase64, type SignAsk, type SignResult } from "./core.js";

const OPENERS: readonly string[] = import.meta.env.VITE_EXTRA_OPENER ? ["https://app.euthyna.io", import.meta.env.VITE_EXTRA_OPENER] : ["https://app.euthyna.io"];

const $ = (id: string) => document.getElementById(id)!;

function show(state: "waiting" | "ready" | "done" | "error", text?: string) {
  for (const id of ["waiting", "ready", "done", "error"]) $(id).hidden = id !== state;
  if (state === "error" && text) $("error-text").textContent = text;
  if (state === "done" && text) $("done-text").textContent = text;
}

function reply(origin: string, result: SignResult) {
  window.opener?.postMessage(result, origin);
}

function render(ask: SignAsk, text: string[], source: "vault" | "page") {
  $("vault").textContent = ask.owner_action.vault;
  const list = $("text");
  list.replaceChildren(...text.map((line) => Object.assign(document.createElement("li"), { textContent: line })));
  $("source").textContent =
    source === "vault" ? "Read from the vault on NEAR, not from the console" : "Read by this page from the action itself; this vault is older than the text it can give";
  $("source").className = source === "vault" ? "kl-source kl-ok" : "kl-source";
  const expires = new Date(Number(BigInt(ask.owner_action.expires_at_ns) / 1_000_000n));
  $("expires").textContent = `Valid until ${expires.toLocaleString()}`;
}

async function sign(ask: SignAsk, origin: string) {
  const button = $("sign") as HTMLButtonElement;
  button.disabled = true;
  button.textContent = "Waiting for your passkey…";
  try {
    const credential = (await navigator.credentials.get({
      publicKey: {
        challenge: challengeBytes(ask.request) as BufferSource,
        rpId: ask.request.rp_id,
        userVerification: "required",
        allowCredentials: ask.credential ? [{ type: "public-key", id: Uint8Array.from(atob(ask.credential.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(ask.credential.length / 4) * 4, "=")), (c) => c.charCodeAt(0)) }] : [],
      },
    })) as PublicKeyCredential | null;
    if (!credential) throw new Error("Your device gave no signature.");
    const response = credential.response as AuthenticatorAssertionResponse;
    reply(origin, {
      type: "euthyna:signed",
      signer: ask.signer,
      signature: toBase64(new Uint8Array(response.signature)),
      authenticator_data: toBase64(new Uint8Array(response.authenticatorData)),
      client_data_json: toBase64(new Uint8Array(response.clientDataJSON)),
    });
    show("done", "Signed. You can go back to the console.");
    window.setTimeout(() => window.close(), 800);
  } catch (error) {
    button.disabled = false;
    button.textContent = "Sign with passkey";
    $("sign-error").textContent = error instanceof Error ? error.message : String(error);
  }
}

let taken = false;
window.addEventListener("message", (event: MessageEvent) => {
  // One ask, from the window that opened this one, sent by an allowed console.
  if (taken || !window.opener || event.source !== window.opener) return;
  let ask: SignAsk;
  try {
    ask = parseAsk(event.origin, event.data, OPENERS);
  } catch {
    return;
  }
  taken = true;
  const origin = event.origin;
  void checkAsk(ask, (url, init) => fetch(url, init))
    .then(({ text, source }) => {
      render(ask, text, source);
      show("ready");
      $("sign").onclick = () => void sign(ask, origin);
      $("cancel").onclick = () => {
        reply(origin, { type: "euthyna:cancelled" });
        window.close();
      };
    })
    .catch((error: unknown) => {
      reply(origin, { type: "euthyna:cancelled" });
      show("error", error instanceof Error ? error.message : String(error));
    });
});

if (!window.opener) {
  show("error", "Open this window from the Euthyna console.");
} else {
  show("waiting");
  for (const origin of OPENERS) window.opener.postMessage({ type: "euthyna:sign-ready" }, origin);
}

