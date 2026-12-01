import { sha256 } from "viem";

/**
 * Owner actions of a vault that is its own multisig (contracts/vault/src/owners.rs), checked on
 * the owner's side before signing: the challenge is computed here from the action in clear and
 * compared with the nonce the owner is asked to sign. Euthyna writes the message a wallet shows;
 * what binds the owner is this challenge, so a client that checks it signs nothing it did not see.
 */

export type MultisigAction =
  | { Calls: { calls: { method: string; args: string; gas_tgas: number }[] } }
  | { SetOwners: { owners: { owners: string[]; threshold: number } } }
  | { SetOwnerDelay: { seconds: string } }
  | { SetRecovery: { recovery: RecoverySettings | null } }
  | "CancelRecovery";

/** Who may recover the owners of a multisig vault (contracts/vault/src/recovery.rs). */
export type Guardian = { Key: { public_key: string } } | { Email: { contract: string; identity: string } };
export interface RecoverySettings {
  guardians: Guardian[];
  threshold: number;
  /** Seconds, as a string (U64). */
  delay_seconds: string;
}

/** What an action's `owner_action` gives: the action in clear, as the vault will run it. */
export interface OwnerActionInClear {
  vault: string;
  action_id: string;
  expires_at_ns: string;
  action: MultisigAction;
}

export interface MessagePayload {
  message: string;
  recipient: string;
  /** base64, 32 bytes. */
  nonce: string;
}

const DOMAIN = "euthyna:vault-owners:v1";
const CURVE_ED25519 = 0;

class Writer {
  private parts: number[] = [];
  u8(value: number) {
    this.parts.push(value & 0xff);
  }
  u32(value: number) {
    for (let i = 0; i < 4; i++) this.parts.push((value >>> (8 * i)) & 0xff);
  }
  u64(value: bigint) {
    for (let i = 0n; i < 8n; i++) this.parts.push(Number((value >> (8n * i)) & 0xffn));
  }
  bytes(value: Uint8Array) {
    for (const byte of value) this.parts.push(byte);
  }
  vec(value: Uint8Array) {
    this.u32(value.length);
    this.bytes(value);
  }
  string(value: string) {
    this.vec(new TextEncoder().encode(value));
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function fromBase58(text: string): Uint8Array {
  let value = 0n;
  for (const char of text) {
    const digit = BASE58.indexOf(char);
    if (digit < 0) throw new Error("not base58");
    value = value * 58n + BigInt(digit);
  }
  const out: number[] = [];
  while (value > 0n) {
    out.unshift(Number(value & 0xffn));
    value >>= 8n;
  }
  for (const char of text) {
    if (char !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

function fromHex(text: string): Uint8Array {
  if (!/^([0-9a-f]{2})+$/i.test(text)) throw new Error("not hex");
  return Uint8Array.from(text.match(/../g)!.map((byte) => parseInt(byte, 16)));
}

/** near-sdk's PublicKey in borsh: its curve and key bytes, as one length-prefixed vector. */
function publicKey(writer: Writer, key: string) {
  const [curve, data] = key.split(":");
  if (curve !== "ed25519" || !data) throw new Error(`not an ed25519 key: ${key}`);
  const bytes = fromBase58(data);
  if (bytes.length !== 32) throw new Error(`not an ed25519 key: ${key}`);
  writer.vec(Uint8Array.from([CURVE_ED25519, ...bytes]));
}

function action(writer: Writer, value: MultisigAction) {
  if (typeof value !== "string" && "Calls" in value) {
    writer.u8(0);
    writer.u32(value.Calls.calls.length);
    for (const call of value.Calls.calls) {
      writer.string(call.method);
      writer.vec(fromBase64(call.args));
      writer.u64(BigInt(call.gas_tgas));
    }
  } else if (typeof value !== "string" && "SetOwners" in value) {
    writer.u8(1);
    writer.u32(value.SetOwners.owners.owners.length);
    for (const key of value.SetOwners.owners.owners) publicKey(writer, key);
    writer.u32(value.SetOwners.owners.threshold);
  } else if (value === "CancelRecovery") {
    writer.u8(4);
  } else if ("SetOwnerDelay" in value) {
    writer.u8(2);
    writer.u64(BigInt(value.SetOwnerDelay.seconds));
  } else {
    writer.u8(3);
    const recovery = value.SetRecovery.recovery;
    if (!recovery) {
      writer.u8(0);
      return;
    }
    writer.u8(1);
    writer.u32(recovery.guardians.length);
    for (const guardian of recovery.guardians) {
      if ("Key" in guardian) {
        writer.u8(0);
        publicKey(writer, guardian.Key.public_key);
      } else {
        writer.u8(1);
        writer.string(guardian.Email.contract);
        writer.string(guardian.Email.identity);
      }
    }
    writer.u32(recovery.threshold);
    writer.u64(BigInt(recovery.delay_seconds));
  }
}

/** The 32-byte challenge the vault checks: what each owner signs as the NEP-413 nonce. */
export function ownerChallenge(input: OwnerActionInClear): Uint8Array {
  const writer = new Writer();
  writer.string(DOMAIN);
  writer.string(input.vault);
  const id = fromHex(input.action_id);
  if (id.length !== 32) throw new Error("action_id: 32 bytes, hex");
  writer.bytes(id);
  writer.u64(BigInt(input.expires_at_ns));
  action(writer, input.action);
  return fromHex(sha256(writer.done()).slice(2));
}

/**
 * Throws unless `payload` asks the owner to sign exactly `inClear`: the nonce is its challenge and
 * the recipient its vault. Run it before showing the message to sign.
 */
export function checkOwnerPayload(inClear: OwnerActionInClear, payload: MessagePayload): void {
  if (payload.recipient !== inClear.vault) throw new Error(`the message is for ${payload.recipient}, not the vault ${inClear.vault}`);
  const expected = ownerChallenge(inClear);
  const nonce = fromBase64(payload.nonce);
  if (nonce.length !== 32 || nonce.some((byte, index) => byte !== expected[index])) {
    throw new Error("the nonce to sign is not this action's challenge: do not sign");
  }
}

/** The action in words, from the action itself (not from Euthyna's summary). */
export function describeOwnerAction(value: MultisigAction): string[] {
  if (value === "CancelRecovery") return ["Cancel the recovery waiting for its delay"];
  if ("SetRecovery" in value) {
    const recovery = value.SetRecovery.recovery;
    if (!recovery) return ["Remove the guardians: no recovery"];
    const names = recovery.guardians.map((guardian) => ("Key" in guardian ? guardian.Key.public_key : `the mailbox ${guardian.Email.identity.slice(0, 12)}… (ZK Email, ${guardian.Email.contract})`));
    return [`Guardians: ${names.join(", ")}; ${recovery.threshold} of ${names.length} may replace the owners after ${recovery.delay_seconds} s`];
  }
  if ("SetOwners" in value) {
    const { owners, threshold } = value.SetOwners.owners;
    return [`Owners become ${owners.join(", ")}; ${threshold} of ${owners.length} decide`];
  }
  if ("SetOwnerDelay" in value) {
    return [value.SetOwnerDelay.seconds === "0" ? "Owner changes apply at once" : `Owner changes wait ${value.SetOwnerDelay.seconds} s`];
  }
  return value.Calls.calls.map((call) => {
    const args = new TextDecoder().decode(fromBase64(call.args));
    return `${call.method} ${args}`;
  });
}
