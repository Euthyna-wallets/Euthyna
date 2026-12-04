import { sha256 } from "viem";

import { builtTransactionText, type BitcoinBuiltTransaction } from "./psbt.js";
import { canonicalSigner, eip712Approval, signerBorsh, solanaApprovalMessage, toBase64, toBase64Url, toHex, parseSigner, type SignRequest } from "./signers.js";

/** An EIP-712 message of a known type, as the vault takes it (version 14, typed_roles.rs). */
export type KnownTypedData =
  | { Permit2Single: { chain_id: number; token: number[]; amount: string; expiration: number; nonce: number; spender: number[]; sig_deadline: number } }
  | { CowOrder: { chain_id: number; sell_token: number[]; buy_token: number[]; sell_amount: string; buy_amount: string; valid_to: number; app_data: number[]; fee_amount: string; kind: "Sell" | "Buy"; partially_fillable: boolean } }
  | { Permit: { chain_id: number; token: number[]; name: string; version: string; spender: number[]; value: string; nonce: string; deadline: string } };

const hex0x = (bytes: number[]) => `0x${bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;

/** The line an owner reads for a known message: exactly the vault's (`known_typed_data_text`). */
export function knownTypedDataText(message: KnownTypedData): string {
  if ("Permit2Single" in message) {
    const m = message.Permit2Single;
    return `Sign a Permit2 approval on chain ${m.chain_id}: ${hex0x(m.spender)} may move ${BigInt(m.amount)} of token ${hex0x(m.token)} until ${m.expiration}; signature valid until ${m.sig_deadline}; nonce ${m.nonce}`;
  }
  if ("CowOrder" in message) {
    const m = message.CowOrder;
    return `Sign a CoW order on chain ${m.chain_id}: ${m.kind === "Sell" ? "sell" : "buy"} order, sell ${BigInt(m.sell_amount)} of ${hex0x(m.sell_token)} for ${BigInt(m.buy_amount)} of ${hex0x(m.buy_token)}, fee ${BigInt(m.fee_amount)}, paid to the account, valid until ${m.valid_to}, appData ${hex0x(m.app_data)}, ${m.partially_fillable ? "partially fillable" : "fill or kill"}`;
  }
  const m = message.Permit;
  return `Sign an EIP-2612 permit on chain ${m.chain_id}: ${hex0x(m.spender)} may spend ${BigInt(m.value)} of token ${hex0x(m.token)} (${m.name} version ${m.version}) until ${BigInt(m.deadline)}; nonce ${BigInt(m.nonce)}`;
}

/** A Bitcoin transaction as the vault takes it (version 17): the account's coins spent, where each amount goes. Amounts in satoshis, as text. */
export type BitcoinTransactionRequest = {
  /** The EVM wallet whose key signs. */
  chain_id: number;
  inputs: Array<{ txid: string; vout: number; value: string }>;
  outputs: Array<{ address: string; value: string }>;
};

const btc = (sats: bigint) => `${sats / 100_000_000n}.${(sats % 100_000_000n).toString().padStart(8, "0")} BTC`;

/** What an owner reads for a Bitcoin transaction: exactly the vault's (`bitcoin_transaction_text`). */
export function bitcoinTransactionText(request: BitcoinTransactionRequest): string {
  const totalIn = request.inputs.reduce((sum, input) => sum + BigInt(input.value), 0n);
  const totalOut = request.outputs.reduce((sum, output) => sum + BigInt(output.value), 0n);
  const fee = totalIn > totalOut ? totalIn - totalOut : 0n;
  return [
    "Send bitcoin from the account:",
    ...request.outputs.map((output) => `- ${btc(BigInt(output.value))} to ${output.address}`),
    `Network fee ${btc(fee)}, from ${request.inputs.length} coin${request.inputs.length === 1 ? "" : "s"} worth ${btc(totalIn)}`,
  ].join("\n");
}

/** A message for `personal_sign` (EIP-191), as the vault takes it (version 15): its bytes in base64. */
export type PersonalMessage = { chain_id: number; message: string };

/** A `personal_sign` message from its text, or from its bytes. */
export function personalMessage(chainId: number, message: string | Uint8Array): PersonalMessage {
  const bytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
  return { chain_id: chainId, message: toBase64(bytes) };
}

/** What an owner reads for a personal message: exactly the vault's (`personal_message_text`), each line quoted. */
export function personalMessageText(message: PersonalMessage, bitcoin = false): string {
  const bytes = fromBase64(message.message);
  // Signed by the account's Bitcoin address (BIP-322, version 18) or by its EVM address (EIP-191).
  const by = bitcoin ? "the account's Bitcoin address" : `the account's address (chain ${message.chain_id})`;
  let text: string | null;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    text = null;
  }
  // As Rust's `char::is_control` (Cc), a line feed apart; a byte order mark is refused as text too.
  if (text !== null && !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ufeff]/.test(text)) {
    return `Sign this message with ${by}:\n${text.split("\n").map((line) => `| ${line}`).join("\n")}`;
  }
  return `Sign these bytes with ${by}: 0x${toHex(bytes)}`;
}

export * from "./signers.js";

/**
 * Owner actions of a vault that is its own multisig (contracts/vault/src/owners.rs), checked on
 * the owner's side before signing: the challenge is computed here from the action in clear and
 * compared with the nonce the owner is asked to sign.
 *
 * A vault since audit A-04 writes the text a wallet shows itself (`owner_action_text`): its
 * challenge covers that text and it checks every signature against it. The API then gives the text
 * with the action (`text`); `ownerActionText` derives it here again from the action, and the
 * checks below refuse a text, a challenge or a request that does not match. An older vault gives
 * no text: its challenge is the former one and the message binds nothing.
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
  /** The vault's own text for the action (audit A-04); absent for a vault older than it. */
  text?: string;
}

export interface MessagePayload {
  message: string;
  recipient: string;
  /** base64, 32 bytes. */
  nonce: string;
}

const DOMAIN = "euthyna:vault-owners:v1";
const DOMAIN_V2 = "euthyna:vault-owners:v2";
const VETO_DOMAIN_V2 = "euthyna:vault-owner-veto:v2";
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

const hexOf = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** The owners as one line, as the vault writes it (signers in their canonical form). */
export function ownersText(owners: { owners: string[]; threshold: number }, agents: string[] = []): string {
  const agentKeys = agents.map(canonicalSigner);
  const list = owners.owners.map(canonicalSigner).map((owner) => (agentKeys.includes(owner) ? `${owner} (agent)` : owner));
  return `Owners become ${list.join(", ")}; ${owners.threshold} of ${owners.owners.length} decide`;
}

/**
 * What an owner reads and signs for an action, exactly as the vault derives it (owners.rs,
 * `owner_action_text`): the vault, each change in words (a call: its method and its arguments),
 * the action's id and expiry. Throws when a call's arguments are not text, as the vault does.
 */
export function ownerActionText(input: OwnerActionInClear): string {
  const id = fromHex(input.action_id);
  if (id.length !== 32) throw new Error("action_id: 32 bytes, hex");
  const lines = [`Euthyna vault ${input.vault}`];
  const value = input.action;
  if (value === "CancelRecovery") lines.push("Cancel the recovery waiting for its delay");
  else if ("Calls" in value) {
    for (const call of value.Calls.calls) {
      let args: string;
      try {
        args = new TextDecoder("utf-8", { fatal: true }).decode(fromBase64(call.args));
      } catch {
        throw new Error(`${call.method}: its arguments are not text`);
      }
      // A known EIP-712 message reads in words, one line each (vault version 14, audit F4).
      if (call.method === "submit_known_typed_data") {
        const known = JSON.parse(args) as { messages: KnownTypedData[] };
        for (const message of known.messages) lines.push(knownTypedDataText(message));
        continue;
      }
      // A personal message reads as its text (version 15).
      if (call.method === "submit_bitcoin_built_transactions") {
        const built = JSON.parse(args) as { transactions: BitcoinBuiltTransaction[] };
        for (const transaction of built.transactions) lines.push(builtTransactionText(transaction));
        continue;
      }
      if (call.method === "submit_bitcoin_transactions") {
        const bitcoin = JSON.parse(args) as { transactions: BitcoinTransactionRequest[] };
        for (const transaction of bitcoin.transactions) lines.push(bitcoinTransactionText(transaction));
        continue;
      }
      if (call.method === "submit_personal_messages" || call.method === "submit_bitcoin_messages") {
        const personal = JSON.parse(args) as { messages: PersonalMessage[] };
        for (const message of personal.messages) lines.push(personalMessageText(message, call.method === "submit_bitcoin_messages"));
        continue;
      }
      lines.push(`${call.method} ${args}`);
    }
  } else if ("SetOwners" in value) lines.push(ownersText(value.SetOwners.owners));
  else if ("SetOwnersWithAgents" in value) {
    const { owners, agents } = value.SetOwnersWithAgents;
    lines.push(ownersText(owners, agents.agents) + (agents.agents_alone ? "; the agents may decide alone (owner changes wait 72 h, a person may veto)" : ""));
  } else if ("SetOwnerDelay" in value) {
    const seconds = BigInt(value.SetOwnerDelay.seconds);
    lines.push(seconds === 0n ? "Owner changes apply at once" : `Owner changes wait ${seconds} s`);
  } else {
    const recovery = value.SetRecovery.recovery;
    if (!recovery) lines.push("Remove the guardians: no recovery");
    else {
      const names = recovery.guardians.map((guardian) => ("Key" in guardian ? canonicalSigner(guardian.Key.public_key) : `the mailbox ${guardian.Email.identity} (ZK Email, ${guardian.Email.contract})`));
      lines.push(`Guardians: ${names.join(", ")}; ${recovery.threshold} of ${names.length} may replace the owners after ${BigInt(recovery.delay_seconds)} s`);
    }
  }
  lines.push(`Action ${hexOf(id)}, valid until ${BigInt(input.expires_at_ns)} ns`);
  return lines.join("\n");
}

/**
 * The 32-byte challenge the vault checks: what each owner signs, in its wallet's form (`signRequest`).
 * With the vault's `text` (audit A-04), the challenge covers it, after checking that it is the
 * action's; without, the former challenge of an older vault.
 */
export function ownerChallenge(input: OwnerActionInClear): Uint8Array {
  const writer = new Writer();
  const text = input.text;
  if (text !== undefined && text !== ownerActionText(input)) throw new Error("the text given is not this action's: do not sign");
  writer.string(text === undefined ? DOMAIN : DOMAIN_V2);
  writer.string(input.vault);
  const id = fromHex(input.action_id);
  if (id.length !== 32) throw new Error("action_id: 32 bytes, hex");
  writer.bytes(id);
  writer.u64(BigInt(input.expires_at_ns));
  action(writer, input.action);
  if (text !== undefined) writer.string(text);
  return fromHex(sha256(writer.done()).slice(2));
}

/**
 * Throws unless `payload` asks the owner to sign exactly `inClear`: the nonce is its challenge and
 * the recipient its vault. Run it before showing the message to sign.
 */
export function checkOwnerPayload(inClear: OwnerActionInClear, payload: MessagePayload, challenge?: Uint8Array): void {
  if (payload.recipient !== inClear.vault) throw new Error(`the message is for ${payload.recipient}, not the vault ${inClear.vault}`);
  if (inClear.text !== undefined && payload.message !== inClear.text) throw new Error("the message is not the vault's text for this action: do not sign");
  const expected = challenge ?? ownerChallenge(inClear);
  const nonce = fromBase64(payload.nonce);
  if (nonce.length !== 32 || nonce.some((byte, index) => byte !== expected[index])) {
    throw new Error("the nonce to sign is not this action's challenge: do not sign");
  }
}

/** What a person owner reads and signs to veto a queued owner change, as the vault writes it. */
export function ownerVetoText(vault: string, queueId: Uint8Array | number[], expiresAtNs: bigint | number | string): string {
  const id = Uint8Array.from(queueId);
  if (id.length !== 32) throw new Error("queue_id: 32 bytes");
  return `Euthyna vault ${vault}\nVeto the queued owner change ${hexOf(id)}\nValid until ${BigInt(expiresAtNs)} ns`;
}

/**
 * What a person owner signs to veto a queued owner change alone (`human_veto`); with `withText`,
 * a vault's since audit A-04, whose challenge covers `ownerVetoText`.
 */
export function ownerVetoChallenge(vault: string, queueId: Uint8Array | number[], expiresAtNs: bigint | number | string, withText = false): Uint8Array {
  const writer = new Writer();
  writer.string(withText ? VETO_DOMAIN_V2 : VETO_DOMAIN);
  writer.string(vault);
  const id = Uint8Array.from(queueId);
  if (id.length !== 32) throw new Error("queue_id: 32 bytes");
  writer.bytes(id);
  writer.u64(BigInt(expiresAtNs));
  if (withText) writer.string(ownerVetoText(vault, id, expiresAtNs));
  return fromHex(sha256(writer.done()).slice(2));
}

/** What a key guardian reads and signs to make `owners` the owners, as the vault writes it. */
export function recoveryText(vault: string, nonce: bigint | number | string, owners: { owners: string[]; threshold: number }): string {
  return `Euthyna vault ${vault}\nRecovery ${BigInt(nonce)}: ${ownersText(owners)}`;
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
export function checkSignRequest(signer: string, vault: string, challenge: Uint8Array, request: SignRequest, text?: string): void {
  // With the vault's text (audit A-04), what the wallet shows is that text and nothing else.
  if (text !== undefined) {
    const hexText = hexOf(challenge);
    const shown =
      request.kind === "message" ? request.message
      : request.kind === "typed_data" ? request.typed_data.message.action
      : request.kind === "solana_message" ? (request.text === solanaApprovalMessage(vault, hexText, text) ? text : null)
      : text;
    if (shown !== text) throw new Error("the wallet would not show the vault's text: do not sign");
  }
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
