/**
 * An owner signs an action of a vault that is its own multisig: the SDK first checks that the
 * message the API asks to sign is exactly this action's challenge (computed here from the action
 * in clear), then the owner's NEAR wallet signs it (NEP-413), and the API relays the signature.
 * Euthyna never signs for an owner.
 */
import { checkOwnerPayload, describeOwnerAction } from "@euthyna/sdk/owner-actions";

import { signNearMessage } from "../wallets.js";
import { consoleApi, type Action } from "./api.js";

/** The action in words, from the action itself rather than from Euthyna's summary. */
export function actionInClear(action: Action): string[] {
  if (!action.owner_action) return [];
  try {
    return describeOwnerAction(action.owner_action.action);
  } catch (error) {
    return [`This action could not be read: ${error instanceof Error ? error.message : String(error)}`];
  }
}

export async function signOwnerAction(action: Action, sign = signNearMessage, relay = consoleApi.sign): Promise<Action> {
  if (!action.owner_action) throw new Error("This account's owners decide through its DAO: sign it under the account's DAO votes.");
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
