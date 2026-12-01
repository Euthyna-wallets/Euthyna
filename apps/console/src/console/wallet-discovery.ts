/**
 * The wallets a person can connect, as the wallets announce themselves: EVM wallets through
 * EIP-6963 (`eip6963:announceProvider`), Solana wallets through the Wallet Standard
 * (`@wallet-standard/app`), NEAR wallets through the NEAR Wallet Selector's modules. Names and
 * icons are each wallet's own (EIP-6963 `info.icon`, Wallet Standard `icon`, the module's
 * `iconUrl`); icons are data URIs shown with <img>, never inline (EIP-6963, security
 * considerations). A known wallet that is not installed is listed with its install page and
 * the logo the WalletConnect (Reown) registry holds for it, loaded when the chooser opens.
 */
import { getWallets } from "@wallet-standard/app";
import type { Wallet as StandardWallet } from "@wallet-standard/base";
import { SolanaSignMessage } from "@solana/wallet-standard-features";
import { StandardConnect } from "@wallet-standard/features";

export type Network = "evm" | "solana" | "near";

export type Eip1193 = { request(input: { method: string; params?: unknown[] }): Promise<unknown> };
export type Eip6963Detail = { info: { uuid: string; name: string; icon: string; rdns: string }; provider: Eip1193 };

export type WalletOption = {
  network: Network;
  /** EVM: the wallet's rdns; Solana: its name; NEAR: the selector module's id. */
  id: string;
  name: string;
  icon: string | null;
  installed: boolean;
  installUrl: string | null;
};

/**
 * Well-known wallets shown even when not installed, with an install page each read from the
 * wallet's own site, store listing or repository (December 2026). The rdns are those the wallets
 * announce; they only merge a known entry with a detected one, never decide anything.
 */
export const KNOWN_EVM: Array<{ rdns: string; name: string; installUrl: string; reownId: string }> = [
  { rdns: "io.rabby", name: "Rabby", installUrl: "https://github.com/RabbyHub/Rabby/releases/latest", reownId: "18388be9ac2d02726dbac9777c96efaac06d744b2f6d580fccdd4127a6d01fd1" },
  { rdns: "io.metamask", name: "MetaMask", installUrl: "https://support.metamask.io/start/getting-started-with-metamask/", reownId: "c57ca95b47569778a828d19178114f4db188b89b763c899ba0be274e97267d96" },
  { rdns: "com.coinbase.wallet", name: "Coinbase Wallet", installUrl: "https://help.coinbase.com/wallet/getting-started/coinbase-wallet-extension", reownId: "d0ca99ff52b99abc48743dad0f7fc891e041be73574f7fac4afe5d4bb83845c8" },
];
export const KNOWN_SOLANA: Array<{ name: string; installUrl: string; reownId: string }> = [
  { name: "Phantom", installUrl: "https://phantom.com/", reownId: "a797aa35c0fadbfc1a53e7f675162ed5226968b44a19ee3d24385c64d1d3c393" },
  { name: "Solflare", installUrl: "https://www.solflare.com/", reownId: "1ca0bdd4747578705b1939af023d120677c64fe6ca76add81fda36e350605e79" },
  { name: "Backpack", installUrl: "https://backpack.app/", reownId: "2bd8c14e035c2d48f184aaa168559e86b0e3433228d3c4075900a221785019b0" },
];

/**
 * The WalletConnect (Reown) Explorer API: `GET /v3/all?projectId=…&ids=…` lists wallets by their
 * registry id, each with an `image_id`; `GET /v3/logo/:size/:image_id?projectId=…` is its logo
 * (docs.reown.com/cloud/explorer). The project id is public and meant for the browser. Logos are
 * loaded when the chooser opens and never stored; a registry that does not answer leaves the
 * wallet's initial.
 */
export const REOWN_EXPLORER = "https://explorer-api.walletconnect.com";
export const REOWN_PROJECT_ID = "86f97e20631df63b75cf9218c47a4e4c";
const REOWN_ID = /^[0-9a-f]{64}$/;
const REOWN_IMAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Each registry id's logo URL; ids the registry does not answer for, or answers oddly, are absent. */
export async function registryLogos(ids: string[], fetchImpl: typeof fetch = fetch, timeoutMs = 3000): Promise<Map<string, string>> {
  const logos = new Map<string, string>();
  const wanted = [...new Set(ids)].filter((id) => REOWN_ID.test(id));
  if (!wanted.length) return logos;
  const url = `${REOWN_EXPLORER}/v3/all?projectId=${REOWN_PROJECT_ID}&ids=${wanted.join(",")}`;
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), credentials: "omit", referrerPolicy: "no-referrer" });
    if (!response.ok) return logos;
    const body = (await response.json()) as { listings?: Record<string, { image_id?: unknown }> };
    for (const id of wanted) {
      const imageId = body.listings?.[id]?.image_id;
      if (typeof imageId === "string" && REOWN_IMAGE_ID.test(imageId)) logos.set(id, `${REOWN_EXPLORER}/v3/logo/sm/${imageId}?projectId=${REOWN_PROJECT_ID}`);
    }
  } catch {
    // The registry is a nicety: without it each wallet keeps its initial.
  }
  return logos;
}

/** The known wallets not installed take the registry's logo; detected wallets keep their own icon. */
export function withRegistryLogos(options: WalletOption[], logos: Map<string, string>): WalletOption[] {
  return options.map((option) => {
    if (option.installed || option.icon) return option;
    const id = knownReownId(option);
    const logo = id ? logos.get(id) : undefined;
    return logo ? { ...option, icon: logo } : option;
  });
}

/** The registry ids of the known wallets this list shows as not installed. */
export function missingRegistryIds(options: WalletOption[]): string[] {
  return options.flatMap((option) => {
    if (option.installed) return [];
    const id = knownReownId(option);
    return id ? [id] : [];
  });
}

function knownReownId(option: WalletOption): string | undefined {
  if (option.network === "evm") return KNOWN_EVM.find((known) => known.rdns === option.id)?.reownId;
  if (option.network === "solana") return KNOWN_SOLANA.find((known) => known.name === option.id)?.reownId;
  return undefined;
}

export const NETWORK_LABEL: Record<Network, string> = { evm: "Ethereum and EVM networks", solana: "Solana", near: "NEAR" };

/** The data URI image types EIP-6963 and the Wallet Standard allow; anything else is not shown. */
export function safeIcon(icon: unknown): string | null {
  return typeof icon === "string" && /^data:image\/(svg\+xml|png|webp|gif|jpeg)[;,]/.test(icon) ? icon : null;
}

const evmProviders = new Map<string, Eip6963Detail>();
let listening = false;

/** EVM wallets announced in this page (EIP-6963), asking them again; resolves after `waitMs`. */
export async function discoverEvm(waitMs = 250): Promise<Eip6963Detail[]> {
  if (typeof window === "undefined") return [];
  if (!listening) {
    listening = true;
    window.addEventListener("eip6963:announceProvider", (event) => {
      const detail = (event as CustomEvent<Eip6963Detail>).detail;
      if (detail?.info?.rdns && detail.provider) evmProviders.set(detail.info.rdns, detail);
    });
  }
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return [...evmProviders.values()];
}

export function evmProvider(rdns: string): Eip1193 | null {
  return evmProviders.get(rdns)?.provider ?? null;
}

/** Solana wallets registered through the Wallet Standard that can connect and sign a message. */
export function discoverSolana(): StandardWallet[] {
  if (typeof window === "undefined") return [];
  return getWallets()
    .get()
    .filter((wallet) => wallet.chains.some((chain) => chain.startsWith("solana:")) && StandardConnect in wallet.features && SolanaSignMessage in wallet.features);
}

export function solanaWallet(name: string): StandardWallet | null {
  return discoverSolana().find((wallet) => wallet.name === name) ?? null;
}

export type NearModule = { id: string; name: string; iconUrl: string | null; available: boolean; downloadUrl: string | null };

/** Every wallet of each network, the detected first, each group in a stable order. */
export function walletOptions(input: { evm: Eip6963Detail[]; solana: Array<Pick<StandardWallet, "name" | "icon">>; near: NearModule[] }): WalletOption[] {
  const evm: WalletOption[] = input.evm.map((detail) => ({ network: "evm", id: detail.info.rdns, name: detail.info.name, icon: safeIcon(detail.info.icon), installed: true, installUrl: null }));
  for (const known of KNOWN_EVM) {
    if (!evm.some((option) => option.id === known.rdns)) evm.push({ network: "evm", id: known.rdns, name: known.name, icon: null, installed: false, installUrl: known.installUrl });
  }
  const solana: WalletOption[] = input.solana.map((wallet) => ({ network: "solana", id: wallet.name, name: wallet.name, icon: safeIcon(wallet.icon), installed: true, installUrl: null }));
  for (const known of KNOWN_SOLANA) {
    if (!solana.some((option) => option.name.toLowerCase() === known.name.toLowerCase())) solana.push({ network: "solana", id: known.name, name: known.name, icon: null, installed: false, installUrl: known.installUrl });
  }
  const near: WalletOption[] = input.near.map((module) => ({
    network: "near",
    id: module.id,
    name: module.name,
    // The selector's modules ship their own icons; they are shown as images like the others.
    icon: module.iconUrl,
    installed: module.available,
    installUrl: module.available ? null : module.downloadUrl,
  }));
  const ordered = (list: WalletOption[]) => [...list.filter((option) => option.installed), ...list.filter((option) => !option.installed)];
  return [...ordered(evm), ...ordered(solana), ...ordered(near)];
}
