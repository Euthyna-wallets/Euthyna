/**
 * The wallets and device keys a person signs with in the console: signing in, proving they hold a
 * wallet when an account is made for it, and signing an owner action. Each kind answers in its
 * own form (NEP-413, EIP-712 or EIP-4361, a Solana text, WebAuthn); the API and the vault check
 * every signature themselves.
 */
import {
  evmSigner,
  fromBase64,
  passkeySigner,
  solanaSigner,
  toBase64,
  toBase64Url,
  type SignRequest,
} from "@euthyna/sdk/owner-actions";
import { createSiweMessage } from "viem/siwe";

import { API_BASE } from "../api.js";
import { authClient } from "../auth.js";
import { connectNearWallet, nearAccounts, signNearMessage } from "../wallets.js";

export type SignerKind = "near" | "evm" | "solana" | "device";
/** What a wallet returned for a sign request, as the API takes it. */
export type Signed = { signer: string; signature: string; authenticator_data?: string; client_data_json?: string };

type Eip1193 = { request(input: { method: string; params?: unknown[] }): Promise<unknown> };
type SolanaProvider = {
  publicKey?: { toString(): string } | null;
  connect(): Promise<{ publicKey: { toString(): string } }>;
  signMessage(message: Uint8Array, display?: "utf8"): Promise<{ signature: Uint8Array } | Uint8Array>;
};

const LAST_KIND = "euthyna:sign-in-kind";
const DEVICE_KEYS = "euthyna:device-keys";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** How the person last signed in: the wallet the console asks to sign first. */
export function lastKind(): SignerKind | null {
  const kind = storage()?.getItem(LAST_KIND);
  return kind === "near" || kind === "evm" || kind === "solana" || kind === "device" ? kind : null;
}
/** Chooses the wallet the console asks to sign owner actions with. */
export function chooseKind(kind: SignerKind) {
  remember(kind);
}
function remember(kind: SignerKind) {
  storage()?.setItem(LAST_KIND, kind);
}

function ethereum(): Eip1193 {
  const provider = (globalThis as { ethereum?: Eip1193 }).ethereum;
  if (!provider) throw new Error("No EVM wallet in this browser. Install MetaMask or Rabby, then try again.");
  return provider;
}

function solana(): SolanaProvider {
  const scope = globalThis as { phantom?: { solana?: SolanaProvider }; solana?: SolanaProvider };
  const provider = scope.phantom?.solana ?? scope.solana;
  if (!provider) throw new Error("No Solana wallet in this browser. Install Phantom, then try again.");
  return provider;
}

async function evmAddress(): Promise<`0x${string}`> {
  const accounts = (await ethereum().request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts[0]) throw new Error("The wallet gave no address");
  return accounts[0] as `0x${string}`;
}

async function solanaAddress(): Promise<string> {
  const provider = solana();
  const connected = await provider.connect();
  return connected.publicKey.toString();
}

async function solanaSign(text: string): Promise<Uint8Array> {
  const result = await solana().signMessage(new TextEncoder().encode(text), "utf8");
  return result instanceof Uint8Array ? result : result.signature;
}

async function authPost<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${API_BASE}/api/auth${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as { message?: string } & T;
  if (!response.ok) throw new Error(payload.message ?? `Sign-in refused (${response.status})`);
  return payload;
}

export async function signInNear(): Promise<void> {
  const accounts = (await nearAccounts().catch(() => [])).length ? await nearAccounts() : await connectNearWallet();
  const accountId = accounts[0];
  if (!accountId) throw new Error("The NEAR wallet gave no account");
  const challenge = await authPost<{ message: string; nonceBase64: string; recipient: string }>("/near/challenge", { accountId });
  const signed = await signNearMessage(challenge);
  if (signed.accountId !== accountId) throw new Error(`The wallet signed as ${signed.accountId}, not ${accountId}`);
  await authPost("/sign-in/near", { accountId, publicKey: signed.publicKey, signature: signed.signature, nonceBase64: challenge.nonceBase64 });
  remember("near");
}

export async function signInEvm(): Promise<void> {
  const address = await evmAddress();
  const chainId = Number.parseInt(String(await ethereum().request({ method: "eth_chainId" })), 16) || 1;
  const nonce = await authClient.siwe.nonce({});
  if (nonce.error || !nonce.data) throw new Error(nonce.error?.message ?? "No sign-in nonce");
  const message = createSiweMessage({
    domain: window.location.host,
    address,
    uri: window.location.origin,
    version: "1",
    chainId,
    nonce: nonce.data.nonce,
    statement: "Sign in to Euthyna",
    issuedAt: new Date(),
  });
  const signature = (await ethereum().request({ method: "personal_sign", params: [message, address] })) as string;
  const verified = await authClient.siwe.verify({ message, signature });
  if (verified.error) throw new Error(verified.error.message ?? "Sign-in refused");
  remember("evm");
}

export async function signInSolana(): Promise<void> {
  const address = await solanaAddress();
  const challenge = await authPost<{ message: string; nonce: string }>("/solana/challenge", { address });
  const signature = await solanaSign(challenge.message);
  await authPost("/sign-in/solana", { address, nonce: challenge.nonce, signature: toBase64(signature) });
  remember("solana");
}

export async function signInDevice(): Promise<void> {
  const result = await authClient.signIn.passkey();
  if (result?.error) throw new Error(result.error.message ?? "This device has no key for Euthyna yet. Sign in with a wallet, then add one in Settings.");
  remember("device");
}

/** The relying party of device keys: the console's parent domain (as the API's), localhost as is. */
export function deviceRpId(hostname = window.location.hostname): string {
  const labels = hostname.split(".");
  return labels.length > 2 ? labels.slice(-2).join(".") : hostname;
}

type DeviceKey = { signer: string; credential: string };
function deviceKeys(): DeviceKey[] {
  try {
    return JSON.parse(storage()?.getItem(DEVICE_KEYS) ?? "[]") as DeviceKey[];
  } catch {
    return [];
  }
}

/** Makes a key on this device to own accounts with; the signer string the vault knows it by. */
export async function createDeviceKey(label: string): Promise<string> {
  const rpId = deviceRpId();
  const created = (await navigator.credentials.create({
    publicKey: {
      rp: { id: rpId, name: "Euthyna" },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: label, displayName: label },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
    },
  })) as PublicKeyCredential | null;
  if (!created) throw new Error("No key was made on this device");
  const response = created.response as AuthenticatorAttestationResponse;
  const spki = response.getPublicKey();
  if (!spki) throw new Error("This device did not give its key's public part");
  const signer = passkeySigner(rpId, new Uint8Array(spki));
  storage()?.setItem(DEVICE_KEYS, JSON.stringify([...deviceKeys().filter((key) => key.signer !== signer), { signer, credential: toBase64Url(new Uint8Array(created.rawId)) }]));
  return signer;
}

/** The signer the person signs with now, asking the wallet of that kind to connect. */
export async function currentSigner(kind: SignerKind): Promise<string> {
  switch (kind) {
    case "evm":
      return evmSigner(await evmAddress());
    case "solana":
      return solanaSigner(await solanaAddress());
    case "device": {
      const keys = deviceKeys();
      if (!keys.length) throw new Error("This device holds no owner key yet");
      return keys[keys.length - 1]!.signer;
    }
    case "near": {
      const accounts = (await nearAccounts().catch(() => [])).length ? await nearAccounts() : await connectNearWallet();
      if (!accounts[0]) throw new Error("The NEAR wallet gave no account");
      return accounts[0];
    }
  }
}

const fromB64Url = (text: string) => fromBase64(text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "="));

/**
 * Signs a request the API prepared, after the caller checked it is the action's own challenge.
 * The signer that answers is the wallet's own: the caller compares it with the owner expected.
 */
export async function signRequestWith(request: SignRequest, expected?: string): Promise<Signed> {
  switch (request.kind) {
    case "message": {
      const signed = await signNearMessage({ message: request.message, recipient: request.recipient, nonceBase64: request.nonce });
      return { signer: signed.publicKey, signature: signed.signature };
    }
    case "typed_data": {
      const address = await evmAddress();
      const typed = request.typed_data as { domain: unknown; types: Record<string, unknown>; primaryType: string; message: unknown };
      const signature = (await ethereum().request({
        method: "eth_signTypedData_v4",
        params: [address, JSON.stringify({ ...typed, types: { EIP712Domain: eip712DomainFields(typed.domain), ...typed.types } }, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))],
      })) as string;
      return { signer: evmSigner(address), signature };
    }
    case "solana_message": {
      const address = await solanaAddress();
      return { signer: solanaSigner(address), signature: toBase64(await solanaSign(request.text)) };
    }
    case "webauthn": {
      const known = deviceKeys().find((key) => key.signer === expected);
      const assertion = (await navigator.credentials.get({
        publicKey: {
          challenge: Uint8Array.from(fromB64Url(request.challenge)),
          rpId: request.rp_id,
          userVerification: "required",
          allowCredentials: known ? [{ type: "public-key", id: Uint8Array.from(fromB64Url(known.credential)) }] : [],
        },
      })) as PublicKeyCredential | null;
      if (!assertion) throw new Error("This device gave no signature");
      const response = assertion.response as AuthenticatorAssertionResponse;
      return {
        signer: expected ?? "",
        signature: toBase64(new Uint8Array(response.signature)),
        authenticator_data: toBase64(new Uint8Array(response.authenticatorData)),
        client_data_json: toBase64(new Uint8Array(response.clientDataJSON)),
      };
    }
  }
}

/** The EIP712Domain type for the fields a domain has, in the standard's order. */
export function eip712DomainFields(domain: unknown): Array<{ name: string; type: string }> {
  const fields: Array<{ name: string; type: string }> = [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
    { name: "salt", type: "bytes32" },
  ];
  const present = (domain ?? {}) as Record<string, unknown>;
  return fields.filter((field) => present[field.name] !== undefined);
}
