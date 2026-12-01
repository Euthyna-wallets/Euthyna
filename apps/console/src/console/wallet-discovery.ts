/**
 * The wallets a person can connect, as the wallets announce themselves: EVM wallets through
 * EIP-6963 (`eip6963:announceProvider`), Solana wallets through the Wallet Standard
 * (`@wallet-standard/app`), NEAR wallets through the NEAR Wallet Selector's modules. Names and
 * icons are each wallet's own (EIP-6963 `info.icon`, Wallet Standard `icon`, the module's
 * `iconUrl`); icons are data URIs shown with <img>, never inline (EIP-6963, security
 * considerations). A known wallet that is not installed is listed with its install page.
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
export const KNOWN_EVM: Array<{ rdns: string; name: string; installUrl: string }> = [
  { rdns: "io.rabby", name: "Rabby", installUrl: "https://github.com/RabbyHub/Rabby/releases/latest" },
  { rdns: "io.metamask", name: "MetaMask", installUrl: "https://support.metamask.io/start/getting-started-with-metamask/" },
  { rdns: "com.coinbase.wallet", name: "Coinbase Wallet", installUrl: "https://help.coinbase.com/wallet/getting-started/coinbase-wallet-extension" },
];
export const KNOWN_SOLANA: Array<{ name: string; installUrl: string }> = [
  { name: "Phantom", installUrl: "https://phantom.com/" },
  { name: "Solflare", installUrl: "https://www.solflare.com/" },
  { name: "Backpack", installUrl: "https://backpack.app/" },
];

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
