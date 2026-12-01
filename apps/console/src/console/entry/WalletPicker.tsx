/**
 * The wallet chooser: every wallet this browser announces (EIP-6963 for EVM, the Wallet Standard
 * for Solana, the NEAR Wallet Selector's modules), grouped by network, each with its own name
 * and icon; well-known wallets not installed link to their install page, with the logo the
 * WalletConnect (Reown) registry holds for them, or their initial when it does not answer.
 */
import { useEffect, useRef, useState } from "react";

import { discoverEvm, discoverSolana, missingRegistryIds, NETWORK_LABEL, registryLogos, walletOptions, withRegistryLogos, type Network, type WalletOption } from "../wallet-discovery.js";
import { nearModules } from "../../wallets.js";

export async function loadWalletOptions(): Promise<WalletOption[]> {
  const [evm, near] = await Promise.all([discoverEvm(), nearModules().catch(() => [])]);
  const options = walletOptions({ evm, solana: discoverSolana(), near });
  return withRegistryLogos(options, await registryLogos(missingRegistryIds(options)));
}

function Icon({ option }: { option: WalletOption }) {
  // EIP-6963: icons are rendered with <img>, never inline, so an SVG cannot run script. An image
  // that fails to load (the registry out of reach) falls back to the wallet's initial.
  const [failed, setFailed] = useState(false);
  return option.icon && !failed ? (
    <img src={option.icon} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
  ) : (
    <span className="kl-mono" aria-hidden="true">{option.name.slice(0, 1)}</span>
  );
}

export function WalletPicker({ onPick, onClose, load = loadWalletOptions, title = "Connect a wallet" }: { onPick: (option: WalletOption) => void; onClose: () => void; load?: () => Promise<WalletOption[]>; title?: string }) {
  const [options, setOptions] = useState<WalletOption[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    load().then((found) => live && setOptions(found), (cause: unknown) => live && setError(cause instanceof Error ? cause.message : String(cause)));
    panel.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      live = false;
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  const groups = (["evm", "solana", "near"] as Network[]).map((network) => ({ network, items: (options ?? []).filter((option) => option.network === network) })).filter((group) => group.items.length);
  return (
    <div className="kl kl-dialog" role="presentation" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="kl-dialog-panel" role="dialog" aria-modal="true" aria-labelledby="wallet-picker-title" tabIndex={-1} ref={panel}>
        <div className="kl-dialog-head">
          <h2 id="wallet-picker-title">{title}</h2>
          <button type="button" className="kl-btn kl-btn-small" onClick={onClose}>
            Close
          </button>
        </div>
        {options === null && !error ? <p className="kl-empty">Looking for wallets in this browser…</p> : null}
        {error ? <p className="kl-error" role="alert" style={{ margin: 22 }}>{error}</p> : null}
        {groups.map((group) => (
          <section key={group.network} className="kl-wallet-group" aria-label={NETWORK_LABEL[group.network]}>
            <span className="kl-label">{NETWORK_LABEL[group.network]}</span>
            {group.items.map((option) =>
              option.installed ? (
                <button key={`${option.network}:${option.id}`} type="button" className="kl-wallet" onClick={() => onPick(option)}>
                  <Icon option={option} />
                  <strong>{option.name}</strong>
                  {/* NEAR web wallets need no extension: they are available rather than detected. */}
                  <span className="kl-label" style={{ color: "var(--green)" }}>{option.network === "near" ? "Available" : "Detected"}</span>
                </button>
              ) : option.installUrl ? (
                <a key={`${option.network}:${option.id}`} className="kl-wallet" href={option.installUrl} target="_blank" rel="noopener noreferrer">
                  <Icon option={option} />
                  <strong>{option.name}</strong>
                  <span className="kl-label">Install ↗</span>
                </a>
              ) : null,
            )}
          </section>
        ))}
        <p className="kl-muted kl-small" style={{ margin: 0, padding: "14px 22px", borderTop: "1px solid var(--border)" }}>
          A Ledger or Trezor signs through the wallet it is plugged into.
        </p>
      </div>
    </div>
  );
}
