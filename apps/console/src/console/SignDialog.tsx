/**
 * The signing window: an owner action in clear, then who signs it. The signer is chosen here, when
 * there is something to sign: by default the wallet the person signed in with, else another wallet
 * of this browser or a passkey of this device. Nothing is signed before "Sign" is pressed.
 */
import { useEffect, useRef, useState } from "react";

import { WalletPicker } from "./entry/WalletPicker.js";
import { chooseKind, chooseWallet, chosenWallet, lastKind, type SignerKind } from "./identity.js";
import { Button, ErrorLine } from "./ui.js";

export function signerLabel(kind: SignerKind | null, wallet: { name: string } | null): string {
  if (kind === "device") return "A passkey of this device";
  return wallet ? wallet.name : "No wallet chosen yet";
}

export function SignDialog({ title, lines, onSign, onClose }: { title: string; lines: string[]; onSign: (kind: SignerKind) => Promise<void>; onClose: () => void }) {
  const [kind, setKind] = useState<SignerKind | null>(lastKind());
  const [wallet, setWallet] = useState(chosenWallet());
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panel.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && !picking && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picking]);
  async function sign() {
    setBusy(true);
    setError(null);
    try {
      await onSign(kind ?? "near");
      onClose();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="kl kl-dialog" role="presentation" onClick={(event) => event.target === event.currentTarget && !busy && onClose()}>
      <div className="kl-dialog-panel" role="dialog" aria-modal="true" aria-labelledby="sign-dialog-title" tabIndex={-1} ref={panel}>
        <div className="kl-dialog-head">
          <h2 id="sign-dialog-title">{title}</h2>
          <Button size="small" onClick={onClose} disabled={busy}>
            Close
          </Button>
        </div>
        {lines.length ? (
          <ul className="kl-rows" aria-label="The action in clear">
            {lines.map((line, index) => (
              <li key={index} className="kl-small">{line}</li>
            ))}
          </ul>
        ) : null}
        <div className="kl-card-body" style={{ borderTop: "1px solid var(--border)" }}>
          <span className="kl-label">Sign with</span>
          <div className="kl-row">
            <strong className="kl-ellipsis" style={{ flex: "1 1 160px" }}>{signerLabel(kind, wallet)}</strong>
            <Button size="small" onClick={() => setPicking(true)} disabled={busy}>
              Another wallet
            </Button>
            {kind !== "device" ? (
              <Button size="small" onClick={() => { chooseKind("device"); setKind("device"); }} disabled={busy}>
                A passkey
              </Button>
            ) : null}
          </div>
          <ErrorLine error={error} />
          <div className="kl-row">
            <Button variant="primary" onClick={() => void sign()} disabled={busy}>
              {busy ? "Signing…" : "Sign"}
            </Button>
          </div>
        </div>
      </div>
      {picking ? (
        <WalletPicker
          title="Sign with"
          onClose={() => setPicking(false)}
          onPick={(option) => {
            chooseWallet({ network: option.network, id: option.id, name: option.name });
            setWallet(chosenWallet());
            setKind(option.network);
            setPicking(false);
          }}
        />
      ) : null}
    </div>
  );
}
