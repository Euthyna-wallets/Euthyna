import { useState, type ReactNode } from "react";

import { signInDevice, signInEvm, signInNear, signInSolana, type SignerKind } from "../identity.js";

export const SIGN_IN_METHODS: Array<{ kind: SignerKind; title: string; detail: string }> = [
  { kind: "evm", title: "MetaMask or Rabby", detail: "An Ethereum wallet, a Ledger or Trezor through it" },
  { kind: "solana", title: "Phantom", detail: "A Solana wallet" },
  { kind: "near", title: "NEAR wallet", detail: "Meteor, MyNearWallet, HOT and others" },
  { kind: "device", title: "Key on this device", detail: "Face ID, Touch ID, Windows Hello, a security key" },
];

const SIGN_IN: Record<SignerKind, () => Promise<void>> = { evm: signInEvm, solana: signInSolana, near: signInNear, device: signInDevice };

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
 * Signing in: the person signs a message with the wallet they own, or uses a key they added on
 * this device. Nothing is sent on chain and nothing is paid.
 */
export function SignIn({ signIn = SIGN_IN }: { signIn?: Partial<Record<SignerKind, () => Promise<void>>> }) {
  const [busy, setBusy] = useState<SignerKind | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(kind: SignerKind) {
    const method = signIn[kind] ?? SIGN_IN[kind];
    setBusy(kind);
    setError(null);
    try {
      await method();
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
            <p className="kl-muted" style={{ margin: "12px 0 0" }}>
              With the wallet you use, or a key on this device. You sign a message: nothing is sent and nothing is paid.
            </p>
          </div>
          <div className="kl-methods" role="group" aria-label="Sign in with">
            {SIGN_IN_METHODS.map((method) => (
              <button key={method.kind} type="button" className="kl-method" aria-busy={busy === method.kind} disabled={busy !== null} onClick={() => void run(method.kind)}>
                <span className="kl-text">
                  <strong>{method.title}</strong>
                  <span className="kl-sub">{method.detail}</span>
                </span>
                <span className="kl-label">{busy === method.kind ? "Waiting…" : "Continue"}</span>
              </button>
            ))}
          </div>
          {error ? (
            <p className="kl-error" role="alert">
              {error}
            </p>
          ) : null}
          <p className="kl-muted kl-small" style={{ margin: 0 }}>
            First time here? Sign in with a wallet: you then name your organization and open its first account.
          </p>
        </div>
      </main>
    </div>
  );
}
