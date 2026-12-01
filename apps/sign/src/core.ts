/**
 * sign.euthyna.io: the window a passkey owner signs in. A passkey shows nothing of what it signs,
 * so this page, deployed apart from the console and kept small, shows it instead. The console only
 * hands over the action and the request to sign; this page trusts neither: it computes the
 * challenge from the action itself, asks the vault on NEAR for the same challenge and for the text
 * the vault derives from the action (audit A-04), checks the signer is one of the vault's owners,
 * and only then asks the passkey. What the person reads is what the passkey signs.
 */
import { describeOwnerAction, ownerActionText, ownerChallenge, signRequest, toBase64Url, toHex, type OwnerActionInClear } from "@euthyna/sdk/owner-actions";

/** The consoles allowed to open this window. Anything else is ignored. */
export const OPENERS: readonly string[] = ["https://app.euthyna.io"];

export type WebAuthnRequest = { kind: "webauthn"; rp_id: string; challenge: string; allow_credential_key: string };

export type SignAsk = {
  type: "euthyna:sign";
  version: 1;
  owner_action: OwnerActionInClear;
  signer: string;
  request: WebAuthnRequest;
  /** The credential id (base64url) the console knows for this signer, to skip the browser's choice. */
  credential?: string;
};

export type SignResult =
  | { type: "euthyna:signed"; signer: string; signature: string; authenticator_data: string; client_data_json: string }
  | { type: "euthyna:cancelled" };

const HEX32 = /^[0-9a-f]{64}$/;
const ACCOUNT = /^(?=.{2,64}$)[a-z0-9]+([-_][a-z0-9]+)*(\.[a-z0-9]+([-_][a-z0-9]+)*)*$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The ask, if `origin` is an allowed console and `data` is exactly an ask; otherwise an error. */
export function parseAsk(origin: string, data: unknown, openers: readonly string[] = OPENERS): SignAsk {
  if (!openers.includes(origin)) throw new Error(`a message from ${origin} is ignored`);
  if (!isObject(data) || data.type !== "euthyna:sign" || data.version !== 1) throw new Error("not a signing request");
  const action = data.owner_action;
  const request = data.request;
  if (!isObject(action) || typeof action.vault !== "string" || !ACCOUNT.test(action.vault)) throw new Error("owner_action.vault: a NEAR account");
  if (typeof action.action_id !== "string" || !HEX32.test(action.action_id)) throw new Error("owner_action.action_id: 32 bytes, hex");
  if (typeof action.expires_at_ns !== "string" || !/^\d{1,20}$/.test(action.expires_at_ns)) throw new Error("owner_action.expires_at_ns: nanoseconds");
  if (!isObject(action.action)) throw new Error("owner_action.action: an action");
  if (typeof data.signer !== "string" || !data.signer.startsWith("passkey:")) throw new Error("signer: a passkey");
  if (!isObject(request) || request.kind !== "webauthn") throw new Error("request: a WebAuthn request");
  for (const key of ["rp_id", "challenge", "allow_credential_key"] as const) {
    if (typeof request[key] !== "string") throw new Error(`request.${key}: text`);
  }
  if (data.credential !== undefined && (typeof data.credential !== "string" || !/^[A-Za-z0-9_-]{16,512}$/.test(data.credential))) throw new Error("credential: base64url");
  const ask: SignAsk = {
    type: "euthyna:sign",
    version: 1,
    owner_action: { vault: action.vault, action_id: action.action_id, expires_at_ns: action.expires_at_ns, action: action.action as OwnerActionInClear["action"] },
    signer: data.signer,
    request: { kind: "webauthn", rp_id: request.rp_id as string, challenge: request.challenge as string, allow_credential_key: request.allow_credential_key as string },
  };
  if (typeof data.credential === "string") ask.credential = data.credential;
  return ask;
}

/** NEAR RPC endpoints this page may reach (the CSP allows these only). */
export function rpcFor(vault: string): string {
  return vault.endsWith(".testnet") ? "https://rpc.testnet.near.org" : "https://rpc.mainnet.near.org";
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ json(): Promise<unknown> }>;

export class ViewError extends Error {
  constructor(message: string, readonly missing: "method" | "account" | null) {
    super(message);
  }
}

/** A view call on the vault, read at final finality. */
export async function view(fetchFn: Fetch, vault: string, method: string, args: unknown): Promise<unknown> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: "sign",
    method: "query",
    params: { request_type: "call_function", finality: "final", account_id: vault, method_name: method, args_base64: btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(args)))) },
  });
  const answer = (await (await fetchFn(rpcFor(vault), { method: "POST", headers: { "content-type": "application/json" }, body })).json()) as {
    result?: { result?: number[]; error?: string };
    error?: { cause?: { name?: string }; data?: string; message?: string };
  };
  const failure = answer.error ? JSON.stringify(answer.error) : answer.result?.error;
  if (failure) {
    const missing = /MethodNotFound|CodeDoesNotExist|wasm execution failed with error: MethodResolveError/.test(failure) ? "method" : /UNKNOWN_ACCOUNT|does not exist/.test(failure) ? "account" : null;
    throw new ViewError(`the vault answered ${method} with an error`, missing);
  }
  if (!answer.result?.result) throw new ViewError(`the vault gave no answer to ${method}`, null);
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(answer.result.result)));
}

export type Checked = {
  /** What the person reads. */
  text: string[];
  /** Where the text comes from: the vault (A-04) or, for a vault older than it, this page's own reading of the action. */
  source: "vault" | "page";
  /** Whether the signer is one of the vault's owners; null when the vault does not exist yet (a new account). */
  owner: boolean | null;
};

/**
 * Throws unless the request asks this passkey to sign exactly this action's challenge, as this page
 * and the vault compute it. Returns what to show.
 */
export async function checkAsk(ask: SignAsk, fetchFn: Fetch): Promise<Checked> {
  const { owner_action: action } = ask;
  const args = { action_id: action.action_id, expires_at_ns: action.expires_at_ns, action: action.action };
  // The text the owner reads: the vault's own (audit A-04). A vault older than it has none; an
  // account not created yet gets the current version, whose text is derived here by its rules.
  let exists = true;
  let text: string | null = null;
  try {
    const fromVault = await view(fetchFn, action.vault, "owner_action_text", args);
    if (typeof fromVault !== "string" || !fromVault.length) throw new Error("The vault gave no text for this action. Nothing was signed.");
    text = fromVault;
  } catch (error) {
    if (!(error instanceof ViewError) || error.missing === null) throw error;
    if (error.missing === "account") exists = false;
  }
  if (!exists) text = ownerActionText(action);
  // With a text, the challenge covers it; ownerChallenge refuses a text that is not the action's.
  const inClear: OwnerActionInClear = text === null ? action : { ...action, text };
  const challenge = toHex(ownerChallenge(inClear));
  const expected = signRequest(ask.signer, action.vault, challenge, "");
  if (JSON.stringify(expected) !== JSON.stringify(ask.request)) throw new Error("The request is not this action's challenge. Nothing was signed.");
  let owner: boolean | null = null;
  if (exists) {
    const fromVault = await view(fetchFn, action.vault, "owner_challenge", args);
    if (fromVault !== challenge) throw new Error("The vault computes another challenge for this action. Nothing was signed.");
    const owners = (await view(fetchFn, action.vault, "get_owners", {})) as { owners?: string[] } | null;
    owner = Boolean(owners?.owners?.includes(ask.signer));
    if (!owner) throw new Error("This passkey is not an owner of this vault. Nothing was signed.");
  }
  const lines = text === null ? describeOwnerAction(action.action) : text.split("\n").filter((line) => line.trim().length);
  return { text: lines, source: exists && text !== null ? "vault" : "page", owner };
}

/** The challenge, as bytes, for `navigator.credentials.get`. */
export function challengeBytes(request: WebAuthnRequest): Uint8Array {
  const base64 = request.challenge.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export { toBase64Url };
