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
import { connectNearWallet, signNearMessage } from "../wallets.js";
import type { Wallet as StandardWallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, type StandardConnectFeature } from "@wallet-standard/features";
import { SolanaSignMessage, type SolanaSignMessageFeature } from "@solana/wallet-standard-features";
import { discoverEvm, evmProvider, solanaWallet, type Eip1193, type WalletOption } from "./wallet-discovery.js";

export type SignerKind = "near" | "evm" | "solana" | "device";
/** What a wallet returned for a sign request, as the API takes it. */
export type Signed = { signer: string; signature: string; authenticator_data?: string; client_data_json?: string };

const LAST_KIND = "euthyna:sign-in-kind";
const WALLET = "euthyna:wallet";
const DEVICE_KEYS = "euthyna:device-keys";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The wallet picked in the console's wallet chooser: its network, its id there and its name. */
export type ChosenWallet = Pick<WalletOption, "network" | "id" | "name">;

export function chosenWallet(): ChosenWallet | null {
  try {
    const value = JSON.parse(storage()?.getItem(WALLET) ?? "null") as ChosenWallet | null;
    return value && (value.network === "evm" || value.network === "solana" || value.network === "near") && typeof value.id === "string" ? value : null;
  } catch {
    return null;
  }
}

/** Picks the wallet the console connects and signs with, until another is picked. */
export function chooseWallet(wallet: ChosenWallet) {
  storage()?.setItem(WALLET, JSON.stringify({ network: wallet.network, id: wallet.id, name: wallet.name }));
  storage()?.setItem(LAST_KIND, wallet.network);
}

/** How the person signs: with the wallet they picked, or a passkey. */
export function lastKind(): SignerKind | null {
  const kind = storage()?.getItem(LAST_KIND);
  return kind === "near" || kind === "evm" || kind === "solana" || kind === "device" ? kind : null;
}
function remember(kind: SignerKind) {
  storage()?.setItem(LAST_KIND, kind);
}
/** Signs owner actions with a passkey of this device, or back with the wallet picked. */
export function chooseKind(kind: SignerKind) {
  remember(kind);
}

async function ethereum(): Promise<Eip1193> {
  const chosen = chosenWallet();
  if (chosen?.network === "evm") {
    const provider = evmProvider(chosen.id) ?? ((await discoverEvm(), evmProvider(chosen.id)));
    if (provider) return provider;
    throw new Error(`${chosen.name} is not available in this browser. Open it, or connect another wallet.`);
  }
  throw new Error("Connect an EVM wallet first.");
}

function solana(): StandardWallet {
  const chosen = chosenWallet();
  const wallet = chosen?.network === "solana" ? solanaWallet(chosen.id) : null;
  if (!wallet) throw new Error(chosen?.network === "solana" ? `${chosen.name} is not available in this browser. Open it, or connect another wallet.` : "Connect a Solana wallet first.");
  return wallet;
}

async function evmAddress(): Promise<`0x${string}`> {
  const accounts = (await (await ethereum()).request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts[0]) throw new Error("The wallet gave no address");
  return accounts[0] as `0x${string}`;
}

async function solanaAccount(): Promise<WalletAccount> {
  const wallet = solana();
  const connect = (wallet.features[StandardConnect] as StandardConnectFeature[typeof StandardConnect]).connect;
  const { accounts } = await connect();
  const account = accounts.find((item) => item.chains.some((chain) => chain.startsWith("solana:"))) ?? accounts[0];
  if (!account) throw new Error("The wallet gave no account");
  return account;
}

async function solanaAddress(): Promise<string> {
  return (await solanaAccount()).address;
}

async function solanaSign(text: string): Promise<Uint8Array> {
  const account = await solanaAccount();
  const sign = (solana().features[SolanaSignMessage] as SolanaSignMessageFeature[typeof SolanaSignMessage]).signMessage;
  const [output] = await sign({ account, message: new TextEncoder().encode(text) });
  if (!output) throw new Error("The wallet gave no signature");
  return output.signature;
}

/** Shown when Euthyna does not answer (network, deploy, 5xx): nothing about the person's wallet. */
export const UNREACHABLE = "Could not reach Euthyna. Try again in a moment.";

/** The error to show for a failed sign-in step: the server's own words for a refusal, else that it could not be reached. */
export function signInError(status: number | undefined, message: string | undefined, refused = "Sign-in refused"): Error {
  if (status === undefined || status === 0 || status >= 500) return new Error(UNREACHABLE);
  return new Error(message || refused);
}

async function authPost<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${API_BASE}/api/auth${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!response) throw new Error(UNREACHABLE);
  const payload = (await response.json().catch(() => ({}))) as { message?: string } & T;
  if (!response.ok) throw signInError(response.status, payload.message);
  return payload;
}

export async function signInNear(): Promise<void> {
  const chosen = chosenWallet();
  const accounts = await connectNearWallet(chosen?.network === "near" ? chosen.id : undefined);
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
  const chainId = Number.parseInt(String(await (await ethereum()).request({ method: "eth_chainId" })), 16) || 1;
  const nonce = await authClient.siwe.nonce({}).catch(() => null);
  if (!nonce || nonce.error || !nonce.data) throw signInError(nonce?.error?.status, nonce?.error?.message);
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
  const signature = (await (await ethereum()).request({ method: "personal_sign", params: [message, address] })) as string;
  const verified = await authClient.siwe.verify({ message, signature }).catch(() => null);
  if (!verified) throw new Error(UNREACHABLE);
  if (verified.error) throw signInError(verified.error.status, verified.error.message);
  remember("evm");
}

export async function signInSolana(): Promise<void> {
  const address = await solanaAddress();
  const challenge = await authPost<{ message: string; nonce: string }>("/solana/challenge", { address });
  const signature = await solanaSign(challenge.message);
  await authPost("/sign-in/solana", { address, nonce: challenge.nonce, signature: toBase64(signature) });
  remember("solana");
}

/** Shown when no passkey answers: one is added in Settings, after a first sign-in with a wallet. */
export const NO_PASSKEY = "No passkey for Euthyna on this device yet: create an account with your email, or add one in Settings after signing in with a wallet.";

export async function signInDevice(): Promise<void> {
  const result = await authClient.signIn.passkey().catch(() => ({ error: { message: NO_PASSKEY } }));
  if (result?.error) throw new Error(NO_PASSKEY);
  remember("device");
}

/** Sign-up, step 1: a six-digit code to the address (the answer is the same whether it has an account or not). */
export async function sendEmailCode(email: string): Promise<void> {
  await authPost<{ sent: boolean }>("/email/send-code", { email });
}

/** Sign-up, step 2: the code checked, a short token that only lets this address make its passkey. */
export async function verifyEmailCode(email: string, code: string): Promise<string> {
  const result = await authPost<{ token?: string }>("/email/verify-code", { email, code });
  if (!result.token) throw new Error("That code is wrong or has expired. Ask for a new one.");
  return result.token;
}

/** Signed in: the code checked links the address to this account; it then shows as its email. */
export async function linkEmailCode(email: string, code: string): Promise<string> {
  const result = await authPost<{ linked?: boolean; email?: string }>("/email/verify-code", { email, code });
  if (!result.linked || !result.email) throw new Error("That code is wrong or has expired. Ask for a new one.");
  return result.email;
}

/** The account's email, if one was verified: a wallet's account starts with a placeholder (`….invalid`). */
export function linkedEmail(user: { email?: string | null; emailVerified?: boolean | null } | null | undefined): string | null {
  const email = user?.email ?? null;
  if (!email || !user?.emailVerified || /\.invalid$/i.test(email)) return null;
  return email;
}

/** Sign-up, step 3: the passkey is made on this device; the account and the session come with it. */
export async function createAccountWithPasskey(token: string): Promise<void> {
  const result = await authClient.passkey
    .addPasskey({ name: "This device", context: token, createSession: true })
    .catch((cause: unknown) => ({ error: { message: cause instanceof Error ? cause.message : String(cause) } }));
  if (result && "error" in result && result.error) throw new Error(result.error.message || "The passkey was not created.");
  remember("device");
}

/** Connects the wallet picked and signs in with it (EIP-4361, a Solana text or NEP-413). */
export async function signInWith(wallet: ChosenWallet): Promise<void> {
  chooseWallet(wallet);
  if (wallet.network === "evm") return signInEvm();
  if (wallet.network === "solana") return signInSolana();
  return signInNear();
}

/** The relying party of device keys: the console's parent domain (as the API's), localhost as is. */
export function deviceRpId(hostname = window.location.hostname): string {
  const labels = hostname.split(".");
  return labels.length > 2 ? labels.slice(-2).join(".") : hostname;
}

type DeviceKey = { signer: string; credential: string };

/** The credential id (base64url) this browser keeps for a device key, if it made it. */
export function deviceCredential(signer: string): string | undefined {
  return deviceKeys().find((key) => key.signer === signer)?.credential;
}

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
      const chosen = chosenWallet();
      const accounts = await connectNearWallet(chosen?.network === "near" ? chosen.id : undefined);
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
      const signature = (await (await ethereum()).request({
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
