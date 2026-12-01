/**
 * The Klaros Console components (the design system's `KlarosUI`), as React components of the
 * console: square, mono labels, one blue accent. Classes are in styles/console.css.
 */
import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";

export function Button({ variant = "default", size = "default", className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "default" | "primary" | "danger"; size?: "default" | "small" }) {
  const classes = ["kl-btn", variant !== "default" ? `kl-btn-${variant}` : "", size === "small" ? "kl-btn-small" : "", className ?? ""].filter(Boolean).join(" ");
  return <button type="button" className={classes} {...rest} />;
}

export function PageHead({ eyebrow, title, lead, actions }: { eyebrow?: string; title: ReactNode; lead?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="kl-head">
      <div>
        {eyebrow ? <span className="kl-eyebrow">{eyebrow}</span> : null}
        <h1>{title}</h1>
        {lead ? <p>{lead}</p> : null}
      </div>
      {actions ? <div className="kl-row">{actions}</div> : null}
    </header>
  );
}

export type VerdictKind = "allow" | "deny" | "hold" | "done" | "pass" | "outline" | "ink";
export function Verdict({ kind = "outline", children }: { kind?: VerdictKind; children: ReactNode }) {
  return <span className={`kl-verdict kl-v-${kind}`}>{children}</span>;
}

export function Tag({ children }: { children: ReactNode }) {
  return <span className="kl-tag">{children}</span>;
}

export function KpiStrip({ items }: { items: Array<{ label: string; value: ReactNode; note?: string; ink?: boolean }> }) {
  return (
    <div className="kl-strip">
      {items.map((item) => (
        <div key={item.label} className={item.ink ? "kl-ink" : undefined}>
          <span>{item.label}</span>
          <b>{item.value}</b>
          {item.note ? <small>{item.note}</small> : null}
        </div>
      ))}
    </div>
  );
}

export function Card({ title, meta, raised, children, action }: { title?: string; meta?: ReactNode; raised?: boolean; children: ReactNode; action?: ReactNode }) {
  return (
    <section className={`kl-card${raised ? " kl-raised" : ""}`}>
      {title ? (
        <div className="kl-card-head">
          <h2>{title}</h2>
          {action ?? (meta !== undefined ? <span className="kl-meta">{meta}</span> : null)}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function Tabs<T extends string>({ items, value, onChange, label }: { items: Array<{ id: T; label: string; count?: number }>; value: T; onChange: (id: T) => void; label: string }) {
  return (
    <nav className="kl-tabs" aria-label={label}>
      {items.map((item) => (
        <button key={item.id} type="button" className={item.id === value ? "active" : undefined} aria-current={item.id === value ? "page" : undefined} onClick={() => onChange(item.id)}>
          {item.label}
          {item.count !== undefined ? <span className="kl-count">{item.count}</span> : null}
        </button>
      ))}
    </nav>
  );
}

export function Attention({ title, detail, action }: { title: ReactNode; detail?: ReactNode; action?: ReactNode }) {
  return (
    <div className="kl-attention" role="status">
      <b>{title}</b>
      {detail ? <span>{detail}</span> : null}
      {action}
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="kl-field">
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </label>
  );
}

export function ErrorLine({ error }: { error: unknown }) {
  if (!error) return null;
  return <p className="kl-error" role="alert">{error instanceof Error ? error.message : String(error)}</p>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="kl-empty">{children}</p>;
}

export function Loading() {
  return <p className="kl-empty" role="status" aria-busy="true">Loading…</p>;
}

/** A date as people read it, in their own time zone. */
export function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A short form of a long address or key: its start and end. */
export function short(value: string, keep = 6): string {
  return value.length <= keep * 2 + 1 ? value : `${value.slice(0, keep)}…${value.slice(-4)}`;
}

/** An address as people read it: a short form (0x1D69…Fceb), the whole in its title, and a button that copies it. */
export function Address({ value, keep = 6, full = false }: { value: string; keep?: number; full?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className={full ? "kl-address kl-address-full" : "kl-address"}>
      <span className="kl-code" title={value}>{full ? value : short(value, keep)}</span>
      <button
        type="button"
        className="kl-copy"
        aria-label={`Copy ${value}`}
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1_500);
          });
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

/** The networks Euthyna serves, by CAIP-2 id, as people name them. */
const NETWORK_NAMES: Record<string, string> = {
  "near:mainnet": "NEAR",
  "near:testnet": "NEAR testnet",
  "eip155:1": "Ethereum",
  "eip155:11155111": "Ethereum Sepolia",
  "eip155:8453": "Base",
  "eip155:84532": "Base Sepolia",
  "eip155:42161": "Arbitrum",
  "eip155:421614": "Arbitrum Sepolia",
  "eip155:137": "Polygon",
  "eip155:80002": "Polygon Amoy",
  "eip155:56": "BNB Chain",
  "eip155:97": "BNB Chain testnet",
  "eip155:43114": "Avalanche",
  "eip155:43113": "Avalanche Fuji",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "Solana",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": "Solana devnet",
  "bip122:000000000019d6689c085ae165831e93": "Bitcoin",
  "bip122:000000000933ea01ad0ee984209779ba": "Bitcoin testnet",
};

/** A network's name from its CAIP-2 id; an id Euthyna does not know is shown as it is. */
export function networkName(caip2: string): string {
  return NETWORK_NAMES[caip2] ?? caip2;
}

/** Seconds in words: 172800 → "48 h", 604800 → "7 days". */
export function duration(seconds: number): string {
  if (seconds <= 0) return "none";
  if (seconds % 86_400 === 0 && seconds >= 2 * 86_400) return `${seconds / 86_400} days`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}
