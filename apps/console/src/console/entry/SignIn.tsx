import { useState, type ReactNode } from "react";

import { signInDevice, signInWith, type ChosenWallet } from "../identity.js";
import type { WalletOption } from "../wallet-discovery.js";
import { WalletPicker } from "./WalletPicker.js";

/** The ink band of the entry screens. */
export function EntryInk({ children }: { children?: ReactNode }) {
  return (
    <aside className="kl-entry-ink">
      <b>Euthyna</b>
      <div>
        <h1>Give AI autonomy. Never give up authority.</h1>
        <p>Your agents act within the roles you set. What they cannot do alone waits for a person.</p>
      </div>
      {children ?? <span className="kl-label">The console of your organization</span>}
    </aside>
  );
}

/**
 * Signing in: with a passkey of this device, or by connecting a wallet and signing a message with
 * it (EIP-4361, a Solana text or NEP-413). Nothing is sent on chain and nothing is paid.
 */
export function SignIn({
  passkey = signInDevice,
  wallet = signInWith,
  loadWallets,
}: {
  passkey?: () => Promise<void>;
  wallet?: (chosen: ChosenWallet) => Promise<void>;
  loadWallets?: () => Promise<WalletOption[]>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  async function run(label: string, work: () => Promise<void>) {
    setBusy(label);
    setError(null);
    try {
      await work();
      window.location.assign(window.location.pathname === "/" ? "/requests" : window.location.pathname + window.location.search);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="kl kl-entry">
      <EntryInk />
      <main className="kl-entry-main">
        <div className="kl-entry-form">
          <div>
            <span className="kl-eyebrow">Console</span>
            <h1 style={{ margin: 0, font: "500 40px/1 var(--font-sans)", letterSpacing: "-0.04em", color: "var(--text)" }}>Sign in</h1>
            <p className="kl-muted" style={{ margin: "12px 0 0" }}>You sign a message: nothing is sent and nothing is paid.</p>
          </div>
          <div className="kl-stack">
            <button type="button" className="kl-btn kl-btn-primary" style={{ minHeight: 48 }} disabled={busy !== null} onClick={() => void run("passkey", passkey)}>
              {busy === "passkey" ? "Waiting for your passkey…" : "Sign in with a passkey"}
            </button>
            <button type="button" className="kl-btn" style={{ minHeight: 48 }} disabled={busy !== null} onClick={() => setPicking(true)}>
              {busy && busy !== "passkey" ? `Waiting for ${busy}…` : "Connect a wallet"}
            </button>
          </div>
          {error ? (
            <p className="kl-error" role="alert">
              {error}
            </p>
          ) : null}
          <p className="kl-muted kl-small" style={{ margin: 0 }}>
            First time here? Connect a wallet: you then name your organization and open its first account.
          </p>
        </div>
      </main>
      {picking ? (
        <WalletPicker
          {...(loadWallets ? { load: loadWallets } : {})}
          onClose={() => setPicking(false)}
          onPick={(option) => {
            setPicking(false);
            void run(option.name, () => wallet({ network: option.network, id: option.id, name: option.name }));
          }}
        />
      ) : null}
    </div>
  );
}
