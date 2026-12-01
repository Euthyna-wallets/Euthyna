/**
 * An owner signs an action of a vault that is its own multisig: the SDK first checks that the
 * request the API asks to sign is exactly this action's challenge in that owner's form (computed
 * here from the action in clear), then the owner's wallet signs it (NEP-413 for a NEAR key, EIP-712
 * for an EVM wallet, a text for Solana, WebAuthn for a key on a device), and the API relays it.
 * Euthyna never signs for an owner.
 */
import { checkOwnerPayload, describeOwnerAction, ownerActionText, ownerChallenge, signRequest, toHex, type SignRequest } from "@euthyna/sdk/owner-actions";

import { signNearMessage } from "../wallets.js";
import { consoleApi, type Action } from "./api.js";
import { currentSigner, deviceCredential, lastKind, signRequestWith, type SignerKind } from "./identity.js";
import { signInWindow } from "./sign-window.js";

/**
 * The action in words: the vault's own text (audit A-04), what the wallet shows and the signature
 * covers, shown as it is once the SDK found it to be this action's; for a vault older than it, the
 * action described from itself rather than from Euthyna's summary.
 */
export function actionInClear(action: Action): string[] {
  if (!action.owner_action) return [];
  try {
    const text = action.owner_action.text;
    if (text !== undefined) {
      if (text !== ownerActionText(action.owner_action)) throw new Error("the vault's text given is not this action's: do not sign");
      return text.split("\n");
    }
    return describeOwnerAction(action.owner_action.action);
  } catch (error) {
    return [`This action could not be read: ${error instanceof Error ? error.message : String(error)}`];
  }
}

/** The message inside a request, as the API built it from the action. */
function messageOf(request: SignRequest): string {
  switch (request.kind) {
    case "message":
      return request.message;
    case "typed_data":
      return String((request.typed_data.message as { action: string }).action);
    case "solana_message":
      return request.text.slice(request.text.indexOf("\n\n") + 2);
    case "webauthn":
      return "";
  }
}

/** Throws unless `request` asks `owner` to sign exactly this action's challenge, in its form. */
export function checkRequest(action: Action, owner: string, request: SignRequest): void {
  if (!action.owner_action) throw new Error("This action is not an owner action");
  const challenge = toHex(ownerChallenge(action.owner_action));
  const text = action.owner_action.text;
  // With the vault's text, the wallet shows that text and nothing else (a passkey shows none).
  if (text !== undefined && request.kind !== "webauthn" && messageOf(request) !== text) throw new Error("the wallet would not show the vault's text: do not sign");
  const expected = signRequest(owner, action.owner_action.vault, challenge, messageOf(request));
  if (JSON.stringify(expected) !== JSON.stringify(request)) throw new Error("the request to sign is not this action's challenge: do not sign");
}

export async function signOwnerAction(action: Action, sign = signNearMessage, relay = consoleApi.sign, kind: SignerKind = lastKind() ?? "near"): Promise<Action> {
  if (!action.owner_action) throw new Error("This account's owners decide through a DAO, which this console does not manage.");
  if (kind !== "near") {
    const owner = await currentSigner(kind);
    const found = action.payloads.find((item) => item.owner_id === owner);
    if (!found || found.kind === "delegate") throw new Error(`${owner} is not an owner of this account, or it has signed already.`);
    const { owner_id: _owner, ...request } = found;
    checkRequest(action, owner, request as SignRequest);
    const asked = request as SignRequest;
    // A passkey shows nothing: it signs in the separate window, which shows the action from the vault.
    const { signer: _signer, ...signed } =
      asked.kind === "webauthn"
        ? await signInWindow({ owner_action: action.owner_action, signer: owner, request: asked, credential: deviceCredential(owner) })
        : await signRequestWith(asked, owner);
    return relay(action.id, owner, signed);
  }
  const payload = action.payloads.find((item) => item.kind === "message");
  if (!payload || payload.kind !== "message") throw new Error("Every owner has signed this action already.");
  // Throws when the message is not this action's: nothing is signed then.
  checkOwnerPayload(action.owner_action, { message: payload.message, recipient: payload.recipient, nonce: payload.nonce });
  const signed = await sign({ message: payload.message, recipient: payload.recipient, nonceBase64: payload.nonce });
  if (!action.payloads.some((item) => item.owner_id === signed.publicKey)) {
    throw new Error(`The key that signed (${signed.publicKey}) is not an owner of this account, or it has signed already.`);
  }
  return relay(action.id, signed.publicKey, signed.signature);
}
