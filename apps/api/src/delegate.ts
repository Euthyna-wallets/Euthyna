/**
 * NEP-366 signed delegates, as an agent sends them to be relayed: decoded (every field as signed,
 * the signature checked) and rebuilt as the action the relayer sends. Nothing here moves funds.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

import { transactions, utils } from "near-api-js";

// The delegate classes and borsh schema live in near-api-js's own transactions package.
const nearRequire = createRequire(createRequire(import.meta.url).resolve("near-api-js"));
const nearTransactions = nearRequire("@near-js/transactions") as {
  SCHEMA: { SignedDelegate: unknown };
  SignedDelegate: new (input: unknown) => unknown;
  encodeDelegateAction(delegateAction: unknown): Uint8Array;
};

export class DelegateError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export type SignedDelegateCall = {
  senderId: string;
  receiverId: string;
  publicKey: string;
  nonce: bigint;
  maxBlockHeight: bigint;
  methodName: string;
  args: unknown;
  /** The args exactly as signed (utf-8), for the canonical-form check. */
  argsText: string | null;
  gas: bigint;
  deposit: bigint;
  actionCount: number;
  /** sha256 of the signed message (NEP-461 prefix + delegate action): the replay key. */
  delegateHash: string;
  signatureValid: boolean;
  signedDelegateB64: string;
};

type BorshDelegate = {
  delegateAction: {
    senderId: string;
    receiverId: string;
    actions: Array<Record<string, { methodName?: string; args?: Uint8Array | number[]; gas?: bigint; deposit?: bigint }>>;
    nonce: bigint;
    maxBlockHeight: bigint;
    publicKey: { ed25519Key?: { data: Uint8Array | number[] } };
  };
  signature: { ed25519Signature?: { data: Uint8Array | number[] } };
};

/** The first action of a signed delegate (base64 borsh). Malformed input is a DelegateError. */
export function decodeSignedDelegate(signedDelegateB64: string): SignedDelegateCall {
  let decoded: BorshDelegate;
  try {
    decoded = utils.serialize.deserialize(nearTransactions.SCHEMA.SignedDelegate as never, Buffer.from(signedDelegateB64, "base64")) as BorshDelegate;
  } catch {
    throw new DelegateError("delegate_malformed", "signedDelegateAction is not a borsh SignedDelegate");
  }
  const action = decoded.delegateAction;
  const keyBytes = action.publicKey.ed25519Key?.data;
  const signatureBytes = decoded.signature.ed25519Signature?.data;
  if (!keyBytes || !signatureBytes) throw new DelegateError("delegate_key_type", "only ed25519 keys are accepted");
  const publicKey = new utils.PublicKey({ keyType: 0, data: Uint8Array.from(keyBytes) });
  // The signed message: sha256 of the NEP-461-prefixed delegate action, as wallets sign it.
  const message = createHash("sha256").update(nearTransactions.encodeDelegateAction(action)).digest();
  const signatureValid = publicKey.verify(message, Uint8Array.from(signatureBytes));
  const first = action.actions[0] ?? {};
  const functionCall = first.functionCall;
  let args: unknown = null;
  const argsText = functionCall?.args ? Buffer.from(Uint8Array.from(functionCall.args)).toString("utf8") : null;
  if (argsText !== null) {
    try {
      args = JSON.parse(argsText);
    } catch {
      args = null;
    }
  }
  return {
    senderId: action.senderId,
    receiverId: action.receiverId,
    publicKey: publicKey.toString(),
    nonce: BigInt(action.nonce),
    maxBlockHeight: BigInt(action.maxBlockHeight),
    methodName: functionCall?.methodName ?? Object.keys(first)[0] ?? "",
    args,
    argsText,
    gas: BigInt(functionCall?.gas ?? 0n),
    deposit: BigInt(functionCall?.deposit ?? 0n),
    actionCount: action.actions.length,
    delegateHash: message.toString("hex"),
    signatureValid,
    signedDelegateB64,
  };
}

/** Rebuilds the near-api-js action that relays a signed delegate. */
export function relayAction(signedDelegateB64: string): InstanceType<typeof transactions.Action> {
  const decoded = utils.serialize.deserialize(nearTransactions.SCHEMA.SignedDelegate as never, Buffer.from(signedDelegateB64, "base64"));
  return new transactions.Action({ signedDelegate: new nearTransactions.SignedDelegate(decoded) } as never);
}
