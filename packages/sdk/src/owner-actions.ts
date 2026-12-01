import { sha256 } from "viem";
import { eip712Approval, signerBorsh, solanaApprovalMessage, toBase64Url, parseSigner, type SignRequest } from "./signers.js";

export * from "./signers.js";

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
  | "CancelRecovery"
  | { SetOwnersWithAgents: { owners: { owners: string[]; threshold: number }; agents: OwnerAgents } };

/**
 * Which owners are agents, as declared (the vault cannot tell a person's key from an agent's).
 * When they alone reach the threshold: `agents_alone`, a person among the owners and owner changes
 * behind 72 hours, which that person may veto alone (`human_veto`).
 */
export interface OwnerAgents {
  agents: string[];
  agents_alone: boolean;
}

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
const RECOVERY_DOMAIN = "euthyna:vault-recovery:v1";
const VETO_DOMAIN = "euthyna:vault-owner-veto:v1";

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

function fromHex(text: string): Uint8Array {
  if (!/^([0-9a-f]{2})+$/i.test(text)) throw new Error("not hex");
  return Uint8Array.from(text.match(/../g)!.map((byte) => parseInt(byte, 16)));
}

/** A signer in the vault's Borsh (a NEAR key exactly as near-sdk's PublicKey). */
function publicKey(writer: Writer, key: string) {
  writer.bytes(signerBorsh(key));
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
  } else if ("SetOwnersWithAgents" in value) {
    writer.u8(5);
    const { owners, agents } = value.SetOwnersWithAgents;
    writer.u32(owners.owners.length);
    for (const key of owners.owners) publicKey(writer, key);
    writer.u32(owners.threshold);
    writer.u32(agents.agents.length);
    for (const key of agents.agents) publicKey(writer, key);
    writer.u8(agents.agents_alone ? 1 : 0);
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

/** The 32-byte challenge the vault checks: what each owner signs, in its wallet's form (`signRequest`). */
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
export function checkOwnerPayload(inClear: OwnerActionInClear, payload: MessagePayload, challenge?: Uint8Array): void {
  if (payload.recipient !== inClear.vault) throw new Error(`the message is for ${payload.recipient}, not the vault ${inClear.vault}`);
  const expected = challenge ?? ownerChallenge(inClear);
  const nonce = fromBase64(payload.nonce);
  if (nonce.length !== 32 || nonce.some((byte, index) => byte !== expected[index])) {
    throw new Error("the nonce to sign is not this action's challenge: do not sign");
  }
}

/** What a person owner signs to veto a queued owner change alone (`human_veto`). */
export function ownerVetoChallenge(vault: string, queueId: Uint8Array | number[], expiresAtNs: bigint | number | string): Uint8Array {
  const writer = new Writer();
  writer.string(VETO_DOMAIN);
  writer.string(vault);
  const id = Uint8Array.from(queueId);
  if (id.length !== 32) throw new Error("queue_id: 32 bytes");
  writer.bytes(id);
  writer.u64(BigInt(expiresAtNs));
  return fromHex(sha256(writer.done()).slice(2));
}

/** The challenge guardians approve to make `owners` the owners, at the vault's recovery `nonce`. */
export function recoveryChallenge(vault: string, nonce: bigint | number | string, owners: { owners: string[]; threshold: number }): Uint8Array {
  const writer = new Writer();
  writer.string(RECOVERY_DOMAIN);
  writer.string(vault);
  writer.u64(BigInt(nonce));
  writer.u32(owners.owners.length);
  for (const key of owners.owners) publicKey(writer, key);
  writer.u32(owners.threshold);
  return fromHex(sha256(writer.done()).slice(2));
}

/**
 * Throws unless `request` asks `signer` to sign exactly `challenge` for `vault`, in its wallet's
 * form. Run it before handing the request to the wallet.
 */
export function checkSignRequest(signer: string, vault: string, challenge: Uint8Array, request: SignRequest): void {
  const hex = Array.from(challenge, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const parsed = parseSigner(signer);
  const fail = (why: string) => {
    throw new Error(`${why}: do not sign`);
  };
  if (parsed.kind === "near") {
    if (request.kind !== "message") return fail("a NEAR key signs a NEP-413 message");
    const nonce = fromBase64(request.nonce);
    if (request.recipient !== vault || nonce.length !== 32 || nonce.some((byte, index) => byte !== challenge[index])) fail("the message is not this vault's challenge");
    return;
  }
  if (parsed.kind === "evm") {
    if (request.kind !== "typed_data") return fail("an EVM wallet signs typed data");
    const expected = eip712Approval(vault, request.typed_data.message.action, hex);
    if (JSON.stringify(expected) !== JSON.stringify(request.typed_data)) fail("the typed data is not this vault's challenge");
    return;
  }
  if (parsed.kind === "solana") {
    if (request.kind !== "solana_message") return fail("a Solana wallet signs a text message");
    const prefix = solanaApprovalMessage(vault, hex, "");
    if (!request.text.startsWith(prefix)) fail("the text is not this vault's challenge");
    return;
  }
  if (request.kind !== "webauthn" || request.rp_id !== parsed.rpId || request.challenge !== toBase64Url(challenge)) fail("the passkey request is not this vault's challenge");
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
  if ("SetOwnersWithAgents" in value) {
    const { owners, agents } = value.SetOwnersWithAgents;
    const who = owners.owners.map((owner) => (agents.agents.includes(owner) ? `${owner} (agent)` : owner));
    return [`Owners become ${who.join(", ")}; ${owners.threshold} of ${owners.owners.length} decide${agents.agents_alone ? "; the agents may decide alone (owner changes wait 72 h, a person may veto)" : ""}`];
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
