import { useState, type ReactNode } from "react";

import { createAccountWithPasskey, sendEmailCode, signInDevice, signInWith, verifyEmailCode, type ChosenWallet } from "../identity.js";
import type { WalletOption } from "../wallet-discovery.js";
import { afterSignUp } from "../invite.js";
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
export type SignUpSteps = {
  sendCode: (email: string) => Promise<void>;
  verifyCode: (email: string, code: string) => Promise<string>;
  createPasskey: (token: string) => Promise<void>;
};

const SIGN_UP: SignUpSteps = { sendCode: sendEmailCode, verifyCode: verifyEmailCode, createPasskey: createAccountWithPasskey };

export function SignIn({
  passkey = signInDevice,
  wallet = signInWith,
  loadWallets,
  signUp = SIGN_UP,
  invitation,
}: {
  passkey?: () => Promise<void>;
  wallet?: (chosen: ChosenWallet) => Promise<void>;
  loadWallets?: () => Promise<WalletOption[]>;
  signUp?: SignUpSteps;
  /** Opened from an invitation link: what it invites to, said instead of the usual lead. */
  invitation?: string;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [creating, setCreating] = useState(false);

  if (creating) return <EmailSignUp steps={signUp} onBack={() => setCreating(false)} />;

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
            <p className="kl-muted" style={{ margin: "12px 0 0" }}>{invitation ?? "You sign a message: nothing is sent and nothing is paid."}</p>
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
          <div className="kl-entry-first">
            <p className="kl-muted kl-small" style={{ margin: 0 }}>
              {invitation ? "New to Euthyna? Create your account, then accept the invitation." : "First time here? You then name your organization and open its first account."}
            </p>
            <button type="button" className="kl-link" disabled={busy !== null} onClick={() => setCreating(true)}>
              Create an account with your email
            </button>
          </div>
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

/**
 * Creating an account without a wallet: the email is verified with a six-digit code, then the
 * passkey is made on this device; the account and the session come with the passkey.
 */
export function EmailSignUp({ steps, onBack }: { steps: SignUpSteps; onBack: () => void }) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [busy, setBusy] = useState<"send" | "verify" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function send(address: string) {
    setBusy("send");
    setError(null);
    setNotice(null);
    try {
      await steps.sendCode(address);
      setSentTo(address);
      setCode("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function verify() {
    if (!sentTo) return;
    setBusy("verify");
    setError(null);
    try {
      const token = await steps.verifyCode(sentTo, code);
      await steps.createPasskey(token);
      window.location.assign(afterSignUp());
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
            <span className="kl-eyebrow">{sentTo ? "Step 2 of 2" : "Step 1 of 2"}</span>
            <h1 style={{ margin: 0, font: "500 40px/1 var(--font-sans)", letterSpacing: "-0.04em", color: "var(--text)" }}>
              {sentTo ? "Check your email" : "Create an account"}
            </h1>
            <p className="kl-muted" style={{ margin: "12px 0 0" }}>
              {sentTo
                ? `We sent a six-digit code to ${sentTo}. It works once and expires in 10 minutes. Then this device makes your passkey: no password.`
                : "Your email, verified with a code, then a passkey on this device. No password, no wallet needed."}
            </p>
          </div>
          {sentTo ? (
            <form
              className="kl-stack"
              onSubmit={(event) => {
                event.preventDefault();
                void verify();
              }}
            >
              <label className="kl-field">
                <span>Code</span>
                <input
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  style={{ font: "500 22px var(--font-mono)", letterSpacing: ".3em" }}
                  autoFocus
                />
              </label>
              <button type="submit" className="kl-btn kl-btn-primary" style={{ minHeight: 48 }} disabled={busy !== null || code.length !== 6}>
                {busy === "verify" ? "Waiting for your passkey…" : "Create my passkey"}
              </button>
              <div className="kl-row" style={{ justifyContent: "space-between" }}>
                <button type="button" className="kl-link" disabled={busy !== null} onClick={() => void send(sentTo).then(() => setNotice("A new code is on its way."))}>
                  Send a new code
                </button>
                <button type="button" className="kl-link" disabled={busy !== null} onClick={() => { setSentTo(null); setError(null); setNotice(null); }}>
                  Use another email
                </button>
              </div>
            </form>
          ) : (
            <form
              className="kl-stack"
              onSubmit={(event) => {
                event.preventDefault();
                void send(email.trim());
              }}
            >
              <label className="kl-field">
                <span>Email</span>
                <input type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@company.com" autoFocus />
              </label>
              <button type="submit" className="kl-btn kl-btn-primary" style={{ minHeight: 48 }} disabled={busy !== null || !email.includes("@")}>
                {busy === "send" ? "Sending…" : "Send a code"}
              </button>
            </form>
          )}
          {notice ? <p className="kl-muted kl-small" role="status" style={{ margin: 0 }}>{notice}</p> : null}
          {error ? (
            <p className="kl-error" role="alert">
              {error}
            </p>
          ) : null}
          <button type="button" className="kl-link" style={{ alignSelf: "flex-start" }} disabled={busy !== null} onClick={onBack}>
            Back to sign in
          </button>
        </div>
      </main>
    </div>
  );
}
