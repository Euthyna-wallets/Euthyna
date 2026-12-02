import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak256, sha256 } from "viem";

/**
 * Who may sign for a multisig vault, as an owner or a guardian (contracts/vault/src/signers.rs):
 * a NEAR key, an EVM wallet (MetaMask, Rabby, a Ledger through them), a Solana wallet (Phantom)
 * or a passkey. Each signs the same 32-byte challenge in the form its wallet shows; the vault
 * checks every signature itself, and this module checks them the same way before relaying.
 *
 * A signer is a string: `ed25519:<base58>` (NEAR), `evm:0x<40 hex>`, `solana:<base58>`,
 * `passkey:<relying party id>:<base64url, SEC1 compressed P-256 key>`, or, for a passkey a native
 * Android app also uses, `passkey-android:<relying party id>:<key>:<base64url sha256 of the app's
 * signing certificate>` (Android gives `android:apk-key-hash:<that hash>` as the origin).
 */

export type SignerKind = "near" | "evm" | "solana" | "passkey";

export type ParsedSigner =
  | { kind: "near"; key: Uint8Array }
  | { kind: "evm"; address: Uint8Array }
  | { kind: "solana"; key: Uint8Array }
  | { kind: "passkey"; key: Uint8Array; rpId: string; android?: Uint8Array };

/** One signer's signature, as the vault reads it (`signers::Approval`). Bytes are base64. */
export interface Approval {
  public_key: string;
  /** What the wallet showed: the NEP-413 message, the EIP-712 `action`, the end of the Solana text. Empty for a passkey. */
  message: string;
  signature: string;
  authenticator_data?: string;
  client_data_json?: string;
}

/** What the signer's wallet is asked to sign. */
export type SignRequest =
  | { kind: "message"; message: string; recipient: string; nonce: string }
  | { kind: "typed_data"; typed_data: ReturnType<typeof eip712Approval> }
  | { kind: "solana_message"; text: string }
  | { kind: "webauthn"; rp_id: string; challenge: string; allow_credential_key: string };

export const SOLANA_HEADER = "euthyna:vault-approval:v1";
const TAGS = { near: 0, evm: 0x10, solana: 0x11, passkey: 0x12 } as const;
const TAG_APP_PASSKEY = 0x13;
const NEP413_TAG = 2_147_484_061;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// ---- Encodings ----

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function fromBase58(text: string): Uint8Array {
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
export function toBase58(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let out = "";
  while (value > 0n) {
    out = BASE58[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out;
}
export function fromHex(text: string): Uint8Array {
  const clean = text.startsWith("0x") ? text.slice(2) : text;
  if (!/^([0-9a-f]{2})*$/i.test(clean)) throw new Error("not hex");
  return Uint8Array.from(clean.match(/../g)?.map((byte) => parseInt(byte, 16)) ?? []);
}
export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}
export function fromBase64(text: string): Uint8Array {
  const standard = text.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(standard + "=".repeat((4 - (standard.length % 4)) % 4)), (char) => char.charCodeAt(0));
}
export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const hexBytes = (hex: `0x${string}`) => fromHex(hex);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const utf8 = (text: string) => new TextEncoder().encode(text);

// ---- Signers ----

const RP_ID = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Reads a signer string; throws when it is not one the vault accepts. */
export function parseSigner(text: string): ParsedSigner {
  const index = text.indexOf(":");
  const kind = text.slice(0, index);
  const value = text.slice(index + 1);
  if (index > 0 && (kind === "ed25519" || kind === "solana")) {
    const key = fromBase58(value);
    if (key.length === 32) return kind === "ed25519" ? { kind: "near", key } : { kind: "solana", key };
  }
  if (kind === "evm" && /^0x[0-9a-fA-F]{40}$/.test(value)) return { kind: "evm", address: fromHex(value) };
  if (kind === "passkey" || kind === "passkey-android") {
    const decode = (text: string) => {
      try {
        return /^[A-Za-z0-9_-]+$/.test(text) ? fromBase64(text) : null;
      } catch {
        return null;
      }
    };
    const last = value.lastIndexOf(":");
    const android = kind === "passkey-android" ? decode(value.slice(last + 1)) : undefined;
    const rest = kind === "passkey-android" ? value.slice(0, Math.max(last, 0)) : value;
    const split = rest.lastIndexOf(":");
    const rpId = rest.slice(0, split);
    const key = decode(rest.slice(split + 1));
    if (split > 0 && RP_ID.test(rpId) && key?.length === 33 && (key[0] === 2 || key[0] === 3)) {
      if (kind === "passkey") return { kind: "passkey", key, rpId };
      if (android?.length === 32) return { kind: "passkey", key, rpId, android };
    }
  }
  throw new Error(`not a signer: ${text.slice(0, 80)}`);
}

/** The signer's canonical string (an EVM address in lower case). */
export function formatSigner(signer: ParsedSigner): string {
  switch (signer.kind) {
    case "near":
      return `ed25519:${toBase58(signer.key)}`;
    case "solana":
      return `solana:${toBase58(signer.key)}`;
    case "evm":
      return `evm:0x${toHex(signer.address)}`;
    case "passkey":
      return signer.android
        ? `passkey-android:${signer.rpId}:${toBase64Url(signer.key)}:${toBase64Url(signer.android)}`
        : `passkey:${signer.rpId}:${toBase64Url(signer.key)}`;
  }
}

export const canonicalSigner = (text: string) => formatSigner(parseSigner(text));
export const signerKind = (text: string): SignerKind => parseSigner(text).kind;

/** A signer in the vault's Borsh: its tag and bytes, as one length-prefixed vector (a NEAR key as a NEAR public key). */
export function signerBorsh(text: string): Uint8Array {
  const signer = parseSigner(text);
  const body =
    signer.kind === "evm"
      ? concat(Uint8Array.of(TAGS.evm), signer.address)
      : signer.kind === "passkey"
        ? signer.android
          ? concat(Uint8Array.of(TAG_APP_PASSKEY), signer.key, signer.android, utf8(signer.rpId))
          : concat(Uint8Array.of(TAGS.passkey), signer.key, utf8(signer.rpId))
        : concat(Uint8Array.of(TAGS[signer.kind]), signer.key);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, body.length, true);
  return concat(length, body);
}

/** The signer of an EVM address (`0x…`), a Solana public key (base58) or a passkey. */
export const evmSigner = (address: string) => canonicalSigner(`evm:${address}`);
export const solanaSigner = (publicKey: string) => canonicalSigner(`solana:${publicKey}`);
/**
 * A passkey's signer from the public key the browser gives at registration
 * (`response.getPublicKey()`: SPKI DER), or a raw SEC1 point, compressed or not.
 */
export function passkeySigner(rpId: string, publicKey: Uint8Array): string {
  const raw = publicKey.length === 91 ? publicKey.slice(26) : publicKey;
  const point = p256.Point.fromBytes(raw);
  return canonicalSigner(`passkey:${rpId}:${toBase64Url(point.toBytes(true))}`);
}
/**
 * The same passkey when a native Android app signs with it too. `certificateSha256` is the SHA-256
 * of the app's signing certificate (32 bytes, or its hex with or without colons, as `keytool` and
 * the Play Console print it). The signer still signs on the web and on iOS.
 */
export function androidPasskeySigner(rpId: string, publicKey: Uint8Array, certificateSha256: Uint8Array | string): string {
  const hash = typeof certificateSha256 === "string" ? fromHex(certificateSha256.replace(/[:\s]/g, "")) : certificateSha256;
  if (hash.length !== 32) throw new Error("a certificate's SHA-256 is 32 bytes");
  const web = parseSigner(passkeySigner(rpId, publicKey));
  return formatSigner({ ...web, android: hash } as ParsedSigner);
}

// ---- What each wallet signs ----

/** The Solana text: the header, the vault, the challenge (hex), a blank line, the message. */
export function solanaApprovalMessage(vault: string, challengeHex: string, message: string): string {
  return `${SOLANA_HEADER}\nvault: ${vault}\nchallenge: ${challengeHex}\n\n${message}`;
}

/** The EIP-712 typed data an EVM wallet signs (`eth_signTypedData_v4`, viem's `signTypedData`). */
export function eip712Approval(vault: string, action: string, challengeHex: string) {
  return {
    domain: { name: "Euthyna", version: "1" },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
      ],
      VaultApproval: [
        { name: "vault", type: "string" },
        { name: "action", type: "string" },
        { name: "challenge", type: "bytes32" },
      ],
    } as const,
    primaryType: "VaultApproval" as const,
    message: { vault, action, challenge: `0x${challengeHex}` as `0x${string}` },
  };
}

/** The EIP-712 digest of `eip712Approval`. */
export function eip712Digest(vault: string, action: string, challengeHex: string): Uint8Array {
  const k = (bytes: Uint8Array) => hexBytes(keccak256(bytes));
  const domain = k(concat(k(utf8("EIP712Domain(string name,string version)")), k(utf8("Euthyna")), k(utf8("1"))));
  const struct = k(concat(k(utf8("VaultApproval(string vault,string action,bytes32 challenge)")), k(utf8(vault)), k(utf8(action)), fromHex(challengeHex)));
  return k(concat(Uint8Array.of(0x19, 0x01), domain, struct));
}

function nep413Hash(message: string, nonce: Uint8Array, recipient: string): Uint8Array {
  const string = (text: string) => {
    const bytes = utf8(text);
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, bytes.length, true);
    return concat(length, bytes);
  };
  const tag = new Uint8Array(4);
  new DataView(tag.buffer).setUint32(0, NEP413_TAG, true);
  return hexBytes(sha256(concat(tag, string(message), nonce, string(recipient), Uint8Array.of(0))));
}

/** What `signer` is asked to sign to approve `challengeHex` on `vault`, with `message` shown. */
export function signRequest(signer: string, vault: string, challengeHex: string, message: string): SignRequest {
  const parsed = parseSigner(signer);
  switch (parsed.kind) {
    case "near":
      return { kind: "message", message, recipient: vault, nonce: toBase64(fromHex(challengeHex)) };
    case "evm":
      return { kind: "typed_data", typed_data: eip712Approval(vault, message, challengeHex) };
    case "solana":
      return { kind: "solana_message", text: solanaApprovalMessage(vault, challengeHex, message) };
    case "passkey":
      return { kind: "webauthn", rp_id: parsed.rpId, challenge: toBase64Url(fromHex(challengeHex)), allow_credential_key: toBase64Url(parsed.key) };
  }
}

// ---- Signatures, from what wallets return ----

/** An EVM wallet's signature (hex, 65 bytes) as the vault reads it: base64, `v` 27 or 28. */
export function evmSignature(hex: string): string {
  const bytes = fromHex(hex);
  if (bytes.length !== 65) throw new Error("an EVM signature is 65 bytes");
  if (bytes[64]! < 2) bytes[64] = bytes[64]! + 27;
  return toBase64(bytes);
}

/** A WebAuthn signature (DER) as the vault reads it: `r || s`, low-S, base64. */
export function passkeySignature(der: Uint8Array): string {
  const signature = der.length === 64 ? p256.Signature.fromBytes(der, "compact") : p256.Signature.fromBytes(der, "der");
  const s = signature.s > P256_N / 2n ? P256_N - signature.s : signature.s;
  return toBase64(new p256.Signature(signature.r, s).toBytes("compact"));
}

/** A passkey's approval from the browser's assertion (`navigator.credentials.get`). */
export function passkeyApproval(signer: string, assertion: { authenticatorData: Uint8Array; clientDataJSON: Uint8Array; signature: Uint8Array }): Approval {
  return {
    public_key: canonicalSigner(signer),
    message: "",
    signature: passkeySignature(assertion.signature),
    authenticator_data: toBase64(assertion.authenticatorData),
    client_data_json: toBase64(assertion.clientDataJSON),
  };
}

// ---- Checking, as the vault does ----

function originOn(origin: string, rpId: string): boolean {
  if (!origin.startsWith("https://")) return false;
  const host = origin.slice("https://".length);
  return host === rpId || (host.endsWith(`.${rpId}`) && /^[a-z0-9.-]+$/.test(host));
}

/**
 * Whether `approval` is its signer's valid signature of `challengeHex` for `vault`, by the rules
 * the vault applies. Anyone relays only what passes here; the vault checks it again.
 */
export function verifyApproval(approval: Approval, challengeHex: string, vault: string): boolean {
  try {
    const signer = parseSigner(approval.public_key);
    const challenge = fromHex(challengeHex);
    if (challenge.length !== 32 || utf8(approval.message).length > 16_384) return false;
    const signature = fromBase64(approval.signature);
    switch (signer.kind) {
      case "near":
        return signature.length === 64 && ed25519.verify(signature, nep413Hash(approval.message, challenge, vault), signer.key);
      case "solana":
        return signature.length === 64 && ed25519.verify(signature, utf8(solanaApprovalMessage(vault, challengeHex, approval.message)), signer.key);
      case "evm": {
        if (signature.length !== 65 || (signature[64] !== 27 && signature[64] !== 28)) return false;
        const parsed = secp256k1.Signature.fromBytes(signature.slice(0, 64), "compact");
        if (parsed.s > SECP256K1_N / 2n) return false;
        const point = parsed.addRecoveryBit(signature[64]! - 27).recoverPublicKey(eip712Digest(vault, approval.message, challengeHex));
        const address = hexBytes(keccak256(point.toBytes(false).slice(1))).slice(12);
        return address.every((byte, index) => byte === signer.address[index]);
      }
      case "passkey": {
        if (!approval.authenticator_data || !approval.client_data_json || signature.length !== 64) return false;
        const data = fromBase64(approval.authenticator_data);
        const clientJson = fromBase64(approval.client_data_json);
        if (data.length < 37 || data.length > 1_024 || clientJson.length > 1_024) return false;
        const rpHash = hexBytes(sha256(utf8(signer.rpId)));
        if (!rpHash.every((byte, index) => byte === data[index])) return false;
        if ((data[32]! & 0x01) === 0 || (data[32]! & 0x04) === 0) return false;
        const client = JSON.parse(new TextDecoder().decode(clientJson)) as { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
        if (client.type !== "webauthn.get" || client.challenge !== toBase64Url(challenge)) return false;
        if (typeof client.origin !== "string" || client.crossOrigin === true) return false;
        const fromApp = signer.android !== undefined && client.origin === `android:apk-key-hash:${toBase64Url(signer.android)}`;
        if (!fromApp && !originOn(client.origin, signer.rpId)) return false;
        const signed = concat(data, hexBytes(sha256(clientJson)));
        return p256.verify(signature, signed, signer.key, { lowS: true });
      }
    }
  } catch {
    return false;
  }
}

/**
 * What a new owner or guardian signs to prove it holds its wallet before it is named (checked by
 * Euthyna before the owners are asked; the vault itself only counts the owners' approvals).
 */
export function signerProofChallenge(vault: string, signer: string): string {
  return sha256(utf8(`euthyna:signer-proof:v1\n${vault}\n${canonicalSigner(signer)}`)).slice(2);
}
