/**
 * WalletConnect: the account's own wallets connect to dApps, on EVM chains, Solana and NEAR
 * (dapp-chains.ts). Euthyna is the wallet (Reown WalletKit,
 * https://docs.reown.com/walletkit/web/usage); a dApp's transaction becomes an owner action the
 * owners sign, then the vault has it signed and Euthyna sends it; the dApp gets the transaction's
 * hash, or the signed transaction. EIP-712 messages are read first; a `personal_sign` message is
 * shown as its text in the owners' wallets (vault version 15); a bare hash (`eth_sign`) is refused.
 *
 * WalletKit lives once for the whole console (sessions survive page changes) and is loaded only
 * when a person first connects a dApp, or when sessions already exist in this browser.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { consoleApi, type Action, type Account } from "./api.js";
import { signOwnerAction } from "./sign.js";
import { SignDialog } from "./SignDialog.js";
import type { SignerKind } from "./identity.js";
import { REOWN_PROJECT_ID } from "./wallet-discovery.js";
import { readTypedData } from "@euthyna/sdk/typed-data";
import { personalMessage, personalMessageText } from "@euthyna/core/roles";
import { hashMessage, hexToBytes, toBytes } from "viem";
import {
  askedChains, base58, bufferJson, describeNear, fromBase64, NEAR_ACCOUNT_METHODS, NEAR_REFUSED_METHODS, NEAR_SEND_METHODS, nearAppsWalletOf, nearRequestOf,
  sameNearTransaction, sameSolanaMessage, SOLANA_ACCOUNT_METHODS, SOLANA_REFUSED_METHODS, SOLANA_SEND_METHODS, solanaMessageOfWire,
  solanaRequestOf, solanaWalletOf, toBase64, withOtherSignatures, type NearTransactionInput,
} from "./dapp-chains.js";
import { Button, ErrorLine, Field } from "./ui.js";

/** What Euthyna answers to (WalletConnect methods): transactions are sent, signatures refused in clear. */
export const SEND_METHODS = ["eth_sendTransaction"];
/** EIP-712: read, approved by the owners, signed by the vault (`@euthyna/sdk/typed-data`). */
export const TYPED_METHODS = ["eth_signTypedData_v4", "eth_signTypedData"];
/** Plain messages: never signed (a signature asked blind can give a dApp the account's funds). */
export const SIGN_METHODS = ["personal_sign", "eth_sign", ...TYPED_METHODS];
export const EVENTS = ["accountsChanged", "chainChanged"];

/** The account's EVM wallets as WalletConnect names them (CAIP-10), each on its own chain. */
export function evmAccountsOf(wallets: Account["wallets"]): string[] {
  return wallets.filter((wallet) => /^eip155:[0-9]+$/.test(wallet.network) && wallet.address).map((wallet) => `${wallet.network}:${wallet.address!.toLowerCase()}`);
}

/** The EVM chains a dApp asks for in its proposal, required or optional. */
export function askedEvmChains(proposal: { requiredNamespaces?: Record<string, { chains?: string[] }>; optionalNamespaces?: Record<string, { chains?: string[] }> }): string[] {
  const all = [...Object.entries(proposal.requiredNamespaces ?? {}), ...Object.entries(proposal.optionalNamespaces ?? {})]
    .flatMap(([key, namespace]) => (key.includes(":") ? [key] : (namespace.chains ?? [])));
  return [...new Set(all.filter((chain) => /^eip155:[0-9]+$/.test(chain)))];
}

/**
 * The accounts a session offers: the account's EVM address (one for every EVM chain) on each chain
 * the dApp asks for. It sends only where the account has a wallet; elsewhere a request is refused.
 */
export function sessionAccounts(wallets: Account["wallets"], asked: string[]): string[] {
  const address = wallets.find((wallet) => /^eip155:[0-9]+$/.test(wallet.network) && wallet.address)?.address?.toLowerCase();
  if (!address) return [];
  const own = evmAccountsOf(wallets).map((account) => account.split(":").slice(0, 2).join(":"));
  return [...new Set([...asked, ...own])].map((chain) => `${chain}:${address}`);
}

type Namespace = { chains: string[]; methods: string[]; events: string[]; accounts: string[] };
/**
 * What the account offers a dApp, per namespace it asks for: the EVM address on the EVM chains, the
 * Solana address on its own Solana network, the NEAR address for apps on its NEAR network.
 */
export function supportedNamespacesOf(wallets: Account["wallets"], proposal: Parameters<typeof askedEvmChains>[0]): Record<string, Namespace> {
  const namespaces: Record<string, Namespace> = {};
  const askedEvm = askedEvmChains(proposal);
  const evm = askedEvm.length ? sessionAccounts(wallets, askedEvm) : [];
  if (evm.length) namespaces.eip155 = { chains: [...new Set(evm.map((item) => item.split(":").slice(0, 2).join(":")))], methods: [...SEND_METHODS, ...SIGN_METHODS], events: EVENTS, accounts: evm };
  const solana = solanaWalletOf(wallets);
  if (solana && askedChains(proposal, "solana").length) {
    namespaces.solana = { chains: [solana.network], methods: [...SOLANA_SEND_METHODS, ...SOLANA_ACCOUNT_METHODS, ...SOLANA_REFUSED_METHODS], events: [], accounts: [`${solana.network}:${solana.address}`] };
  }
  const near = nearAppsWalletOf(wallets);
  if (near && askedChains(proposal, "near").length) {
    namespaces.near = { chains: [near.network], methods: [...NEAR_SEND_METHODS, ...NEAR_ACCOUNT_METHODS, ...NEAR_REFUSED_METHODS], events: [], accounts: [`${near.network}:${near.accountId}`] };
  }
  return namespaces;
}

/** What a request about the account itself gets at once, without the owners; null: it goes to the dialog. */
export function immediateAnswer(method: string, from: string | null): { result: unknown } | { error: string; code: number } | null {
  if (SOLANA_ACCOUNT_METHODS.includes(method)) return from ? { result: [{ pubkey: from }] } : { error: "No Solana address in this session", code: 4100 };
  if (method === "near_getAccounts") {
    if (!from) return { error: "No NEAR address in this session", code: 4100 };
    const key = Uint8Array.from(from.match(/../g) ?? [], (byte) => parseInt(byte, 16));
    return { result: [{ accountId: from, publicKey: `ed25519:${base58(key)}` }] };
  }
  if (method === "near_signOut") return { result: null };
  if (method === "near_signIn") return { error: "Euthyna adds no key to the account: each transaction is signed by its owners", code: 4200 };
  return null;
}

/** A WalletConnect v2 pairing link, as a dApp shows it (`wc:…@2?…`). */
export function isPairingUri(uri: string): boolean {
  return /^wc:[0-9a-f]{64}@2\?/i.test(uri.trim());
}

const HEX = /^0x[0-9a-fA-F]*$/;
/** The transaction a dApp asks for (`eth_sendTransaction`), as the API takes it; throws what is wrong. */
export function transactionOf(chainId: string, params: unknown, from: string): { network: string; to: string; value?: string; data?: string; gas?: string } {
  const [tx] = Array.isArray(params) ? params : [];
  if (!tx || typeof tx !== "object") throw new Error("The dApp sent no transaction");
  const { from: sender, to, value, data, input, gas } = tx as Record<string, unknown>;
  if (typeof sender === "string" && sender.toLowerCase() !== from.toLowerCase()) throw new Error("The dApp asks another account to send it");
  if (typeof to !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error("A transaction that creates a contract is not sent from here");
  const payload = (data ?? input) as unknown;
  if (payload !== undefined && (typeof payload !== "string" || !HEX.test(payload) || payload.length % 2)) throw new Error("The transaction's data is not hex");
  for (const [name, field] of [["value", value], ["gas", gas]] as const) {
    if (field !== undefined && (typeof field !== "string" || !/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(field))) throw new Error(`The transaction's ${name} is not a number`);
  }
  return {
    network: chainId,
    to,
    ...(value !== undefined && BigInt(value as string) !== 0n ? { value: value as string } : {}),
    ...(typeof payload === "string" && payload !== "0x" ? { data: payload } : {}),
    ...(typeof gas === "string" ? { gas } : {}),
  };
}

/** What the person sees of a request before anything is proposed. */
export function describeRequest(method: string, transaction: ReturnType<typeof transactionOf> | null): string[] {
  if (!transaction) return [`The dApp asks to sign a message (${method}). Euthyna does not sign messages yet: it will be refused.`];
  const value = transaction.value ? BigInt(transaction.value) : 0n;
  const bytes = transaction.data ? (transaction.data.length - 2) / 2 : 0;
  return [
    `To ${transaction.to} on ${transaction.network}`,
    value > 0n ? `Sends ${Number(value) / 1e18} of the chain's coin` : "Sends no coin",
    bytes ? `Calls ${transaction.data!.slice(0, 10)} (${bytes} bytes of data)` : "No data",
    "The owners sign it, then it is sent.",
  ];
}

/** The first transaction the owners' action sent: an owner transaction (`dao:…`) made after `since`. */
export function sentTransaction(operations: Array<{ reference: string; network: string | null; created_at: string; transaction: string | null; status: string }>, network: string, since: string, taken: Set<string>) {
  return operations
    .filter((operation) => operation.reference.startsWith("dao:") && operation.network === network && operation.created_at >= since && !taken.has(operation.reference))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))[0] ?? null;
}

// ---- WalletKit, once for the console ----

type Kit = Awaited<ReturnType<typeof import("@reown/walletkit").WalletKit.init>>;
type Proposal = { id: number; name: string; url: string; icon: string | null; chains: string[] };
type Request = { id: number; topic: string; method: string; chainId: string; params: unknown; dapp: string; icon: string | null; accountId: string | null; from: string | null };
type Session = { topic: string; name: string; url: string; icon: string | null; accountId: string | null; accounts: string[] };

const ACCOUNT_OF = "euthyna.dapps.accounts";
const accountOfTopic = (): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(ACCOUNT_OF) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
};
const rememberAccount = (topic: string, accountId: string | null) => {
  try {
    const all = accountOfTopic();
    if (accountId) all[topic] = accountId;
    else delete all[topic];
    localStorage.setItem(ACCOUNT_OF, JSON.stringify(all));
  } catch {
    /* the link stays on screen; it is only remembered in this browser */
  }
};

type Dapps = {
  ready: boolean;
  sessions: Session[];
  proposal: Proposal | null;
  requests: Request[];
  connect: (uri: string, accountId: string) => Promise<void>;
  approve: () => Promise<void>;
  reject: () => Promise<void>;
  disconnect: (topic: string) => Promise<void>;
  answer: (request: Request, result: { result: unknown } | { error: string; code?: number }) => Promise<void>;
  /** Takes an answered request off the screen. */
  done: (request: Request) => void;
};
const DappsContext = createContext<Dapps | null>(null);

export function useDapps(): Dapps {
  const value = useContext(DappsContext);
  if (!value) throw new Error("useDapps outside DappsProvider");
  return value;
}

export function DappsProvider({ children }: { children: ReactNode }) {
  const kit = useRef<Kit | null>(null);
  const starting = useRef<Promise<Kit> | null>(null);
  const pendingAccount = useRef<string | null>(null);
  const rawProposal = useRef<unknown>(null);
  const [ready, setReady] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [requests, setRequests] = useState<Request[]>([]);

  const refresh = useCallback(() => {
    const active = kit.current?.getActiveSessions() ?? {};
    const links = accountOfTopic();
    setSessions(Object.values(active).map((session) => ({
      topic: session.topic,
      name: session.peer.metadata.name,
      url: session.peer.metadata.url,
      icon: session.peer.metadata.icons[0] ?? null,
      accountId: links[session.topic] ?? null,
      accounts: Object.values(session.namespaces).flatMap((namespace) => namespace.accounts),
    })));
  }, []);

  const start = useCallback(async () => {
    if (kit.current) return kit.current;
    starting.current ??= (async () => {
      const [{ Core }, { WalletKit }] = await Promise.all([import("@walletconnect/core"), import("@reown/walletkit")]);
      const instance = await WalletKit.init({
        // The library's own types disagree under exactOptionalPropertyTypes (relayUrl): the same object.
        core: new Core({ projectId: REOWN_PROJECT_ID }) as unknown as Parameters<typeof WalletKit.init>[0]["core"],
        metadata: { name: "Euthyna", description: "Your organization's account, governed by its owners and roles", url: window.location.origin, icons: [`${window.location.origin}/favicon.svg`] },
      });
      instance.on("session_proposal", (event) => {
        const params = event.params;
        rawProposal.current = params;
        const chains = [...new Set([...Object.values(params.requiredNamespaces ?? {}), ...Object.values(params.optionalNamespaces ?? {})].flatMap((namespace) => namespace.chains ?? []))];
        setProposal({ id: event.id, name: params.proposer.metadata.name, url: params.proposer.metadata.url, icon: params.proposer.metadata.icons[0] ?? null, chains });
      });
      instance.on("session_request", (event) => {
        const session = instance.getActiveSessions()[event.topic];
        const accountId = accountOfTopic()[event.topic] ?? null;
        const from = session ? Object.values(session.namespaces).flatMap((namespace) => namespace.accounts).find((account) => account.startsWith(`${event.params.chainId}:`))?.split(":")[2] ?? null : null;
        const immediate = immediateAnswer(event.params.request.method, from);
        if (immediate) {
          const response = "result" in immediate
            ? { id: event.id, jsonrpc: "2.0" as const, result: immediate.result }
            : { id: event.id, jsonrpc: "2.0" as const, error: { code: immediate.code, message: immediate.error } };
          void instance.respondSessionRequest({ topic: event.topic, response }).catch(() => undefined);
          return;
        }
        setRequests((list) => [...list, { id: event.id, topic: event.topic, method: event.params.request.method, chainId: event.params.chainId, params: event.params.request.params, dapp: session?.peer.metadata.name ?? "A dApp", icon: session?.peer.metadata.icons[0] ?? null, accountId, from }]);
      });
      instance.on("session_delete", () => refresh());
      kit.current = instance;
      setReady(true);
      return instance;
    })();
    const instance = await starting.current;
    refresh();
    return instance;
  }, [refresh]);

  // Sessions made in this browser come back with it.
  useEffect(() => {
    if (Object.keys(accountOfTopic()).length) void start().catch(() => undefined);
  }, [start]);

  const value = useMemo<Dapps>(() => ({
    ready,
    sessions,
    proposal,
    requests,
    async connect(uri, accountId) {
      if (!isPairingUri(uri)) throw new Error("Paste the WalletConnect link the dApp shows (it starts with wc:)");
      pendingAccount.current = accountId;
      const instance = await start();
      await instance.pair({ uri: uri.trim() });
    },
    async approve() {
      const instance = kit.current;
      const accountId = pendingAccount.current;
      if (!instance || !proposal || !accountId) return;
      const { buildApprovedNamespaces } = await import("@walletconnect/utils");
      const account = await consoleApi.account(accountId);
      const supportedNamespaces = supportedNamespacesOf(account.wallets, rawProposal.current as never);
      if (!Object.keys(supportedNamespaces).length) throw new Error("This account has no wallet on the chains this dApp asks for");
      let namespaces;
      try {
        namespaces = buildApprovedNamespaces({ proposal: rawProposal.current as never, supportedNamespaces });
      } catch {
        throw new Error(`This dApp asks for chains or methods this account does not offer. It offers: ${Object.values(supportedNamespaces).flatMap((namespace) => namespace.chains).join(", ")}`);
      }
      const session = await instance.approveSession({ id: proposal.id, namespaces });
      rememberAccount(session.topic, accountId);
      setProposal(null);
      refresh();
    },
    async reject() {
      const instance = kit.current;
      if (!instance || !proposal) return;
      const { getSdkError } = await import("@walletconnect/utils");
      await instance.rejectSession({ id: proposal.id, reason: getSdkError("USER_REJECTED") });
      setProposal(null);
    },
    async disconnect(topic) {
      const instance = kit.current;
      if (!instance) return;
      const { getSdkError } = await import("@walletconnect/utils");
      await instance.disconnectSession({ topic, reason: getSdkError("USER_DISCONNECTED") });
      rememberAccount(topic, null);
      refresh();
    },
    done(request) {
      setRequests((list) => list.filter((item) => item.id !== request.id));
    },
    async answer(request, outcome) {
      const instance = kit.current;
      if (!instance) return;
      const response = "result" in outcome
        ? { id: request.id, jsonrpc: "2.0" as const, result: outcome.result }
        : { id: request.id, jsonrpc: "2.0" as const, error: { code: outcome.code ?? 4001, message: outcome.error } };
      await instance.respondSessionRequest({ topic: request.topic, response });
    },
  }), [ready, sessions, proposal, requests, start, refresh]);

  return (
    <DappsContext.Provider value={value}>
      {children}
      <DappDialogs />
    </DappsContext.Provider>
  );
}

// ---- screens ----

/** The logo the dApp declares (WalletConnect metadata), else its initial: square, as the console's marks. */
export function DappLogo({ name, icon, size = 32 }: { name: string; icon: string | null; size?: number }) {
  const [broken, setBroken] = useState(false);
  const box = { width: size, height: size, flex: "none" as const, border: "1px solid var(--border)", background: "var(--bg)" };
  if (icon && /^https:\/\//.test(icon) && !broken) {
    return <img src={icon} alt="" width={size} height={size} style={{ ...box, objectFit: "contain", padding: 3 }} referrerPolicy="no-referrer" loading="lazy" onError={() => setBroken(true)} />;
  }
  return (
    <span aria-hidden="true" className="kl-code" style={{ ...box, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: size * 0.45 }}>
      {(name.trim()[0] ?? "?").toUpperCase()}
    </span>
  );
}

/** "app.aave.com" from "https://app.aave.com/…". */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Chain names for what a session offers (`eip155:8453` → Base). */
const CHAIN_NAMES: Record<string, string> = { "1": "Ethereum", "8453": "Base", "42161": "Arbitrum", "137": "Polygon", "10": "Optimism", "56": "BNB", "43114": "Avalanche", "11155111": "Sepolia", "84532": "Base Sepolia", "421614": "Arbitrum Sepolia", "80002": "Polygon Amoy" };
const OTHER_CHAINS: Record<string, string> = {
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "Solana",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": "Solana devnet",
  "near:mainnet": "NEAR",
  "near:testnet": "NEAR testnet",
};
export function chainsOf(accounts: string[]): string[] {
  return [...new Set(accounts.map((account) => account.split(":").slice(0, 2).join(":")))].map((chain) => {
    const [namespace, id = ""] = chain.split(":");
    return namespace === "eip155" ? CHAIN_NAMES[id] ?? `Chain ${id}` : OTHER_CHAINS[chain] ?? chain;
  });
}

/** On an account's page: connect a dApp with its WalletConnect link, and the dApps connected. */
export function DappsCard({ account }: { account: Account }) {
  const dapps = useDapps();
  const [uri, setUri] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const evm = evmAccountsOf(account.wallets);
  const solana = solanaWalletOf(account.wallets);
  const near = nearAppsWalletOf(account.wallets);
  const connectable = Boolean(evm.length || solana || near);
  const mine = dapps.sessions.filter((session) => session.accountId === account.id);
  const queryClient = useQueryClient();
  const nearAddress = useMutation({
    mutationFn: () => consoleApi.requestWallet(account.id, "near"),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-actions", account.id] }),
  });
  async function connect() {
    setBusy(true);
    setError(null);
    try {
      await dapps.connect(uri, account.id);
      setUri("");
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {mine.length ? (
        <ul className="kl-rows" aria-label="Connected dApps">
          {mine.map((session) => (
            <li key={session.topic}>
              <DappLogo name={session.name} icon={session.icon} />
              <span className="kl-text">
                <strong>{session.name}</strong>
                <span className="kl-sub">{[hostOf(session.url), session.accounts.length ? chainsOf(session.accounts).join(", ") : ""].filter(Boolean).join(" · ")}</span>
              </span>
              <Button size="small" onClick={() => void dapps.disconnect(session.topic)}>
                Disconnect
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="kl-small kl-muted" style={{ margin: 0, padding: "14px 22px 0" }}>
          {connectable ? "No dApp connected. A dApp you connect sees this account's addresses on its chains; what it asks to send, the owners sign." : "This account has no wallet yet: dApps connect to its EVM, Solana or NEAR addresses."}
        </p>
      )}
      {!near ? (
        <div className="kl-card-body" style={{ display: "grid", gap: 6 }}>
          {nearAddress.data ? (
            <span className="kl-small">{"Proposed: the owners sign it in Requests, then it waits the account's delay. "}<Link to="/requests">Open Requests</Link></span>
          ) : (
            <span className="kl-row">
              <Button size="small" disabled={nearAddress.isPending} onClick={() => nearAddress.mutate()}>Add a NEAR address for dApps</Button>
              <span className="kl-small kl-muted">NEAR dApps sign in with an address whose key NEAR MPC derives for this account; the owners sign each transaction.</span>
            </span>
          )}
          <ErrorLine error={nearAddress.error} />
        </div>
      ) : null}
      {connectable ? (
        <form className="kl-card-body" style={{ borderTop: mine.length ? "1px solid var(--border)" : undefined, display: "grid", gap: 12 }} onSubmit={(event) => { event.preventDefault(); void connect(); }}>
          <div className="kl-fields" style={{ gridTemplateColumns: "1fr auto", alignItems: "end" }}>
            <Field label="Connect a dApp">
              <input placeholder="wc:…" value={uri} onChange={(event) => setUri(event.target.value)} autoComplete="off" spellCheck={false} />
            </Field>
            <Button type="submit" variant="primary" disabled={busy || !uri.trim()}>
              Connect
            </Button>
          </div>
          <span className="kl-small kl-muted">In the dApp, choose WalletConnect, copy its link and paste it here.</span>
          <ErrorLine error={error} />
        </form>
      ) : null}
    </>
  );
}

/** The dApp's proposal, then its requests one at a time, wherever the person is in the console. */
function DappDialogs() {
  const dapps = useDapps();
  const [error, setError] = useState<unknown>(null);
  if (dapps.proposal) {
    const proposal = dapps.proposal;
    return (
      <div className="kl kl-dialog" role="presentation">
        <div className="kl-dialog-panel" role="dialog" aria-modal="true" aria-labelledby="dapp-proposal-title">
          <div className="kl-dialog-head">
            <span className="kl-row" style={{ gap: 12 }}>
              <DappLogo name={proposal.name} icon={proposal.icon} size={36} />
              <h2 id="dapp-proposal-title">{`Connect ${proposal.name}?`}</h2>
            </span>
          </div>
          <div className="kl-card-body">
            <span className="kl-small kl-code">{hostOf(proposal.url)}</span>
            <span className="kl-small kl-muted">{`It asks for ${chainsOf(proposal.chains.map((chain) => `${chain}:x`)).join(", ") || "no chain"}. It will see this account's addresses there and may ask to send transactions; the owners sign each one. Only where the account has a wallet can it send.`}</span>
            <ErrorLine error={error} />
            <div className="kl-row">
              <Button variant="primary" onClick={() => void dapps.approve().catch(setError)}>
                Connect
              </Button>
              <Button onClick={() => void dapps.reject().catch(setError)}>Refuse</Button>
            </div>
          </div>
        </div>
      </div>
    );
  }
  const request = dapps.requests[0];
  return request ? <RequestDialog key={request.id} request={request} /> : null;
}

type Step = "review" | "signing" | "waiting" | "sent" | "failed";

/** What a request asks, read before anything is proposed: a plan per chain, or why it is refused. */
type Plan =
  | { chain: "evm"; transaction: ReturnType<typeof transactionOf> }
  | { chain: "typed"; typedData: unknown; read: ReturnType<typeof readTypedData> }
  | { chain: "personal"; message: string; chainId: number; digest: string; lines: string[] }
  | { chain: "solana"; wires: string[] }
  | { chain: "near"; transactions: NearTransactionInput[] };

export function planOf(request: { method: string; chainId: string; params: unknown; from: string | null }): Plan | null {
  if (SEND_METHODS.includes(request.method)) return { chain: "evm", transaction: transactionOf(request.chainId, request.params, request.from ?? "") };
  if (TYPED_METHODS.includes(request.method)) {
    // [address, typed data]: the address must be this account's.
    const [address, typedData] = (Array.isArray(request.params) ? request.params : []) as [unknown, unknown];
    if (typeof address !== "string" || address.toLowerCase() !== (request.from ?? "").toLowerCase()) throw new Error("The dApp asks another address than this account's to sign");
    return { chain: "typed", typedData, read: readTypedData(typedData, request.from ?? "", new Date()) };
  }
  if (request.method === "personal_sign") {
    // [message, address]: hex is bytes, as wallets read it; anything else is the text itself.
    const [message, address] = (Array.isArray(request.params) ? request.params : []) as [unknown, unknown];
    if (typeof address !== "string" || address.toLowerCase() !== (request.from ?? "").toLowerCase()) throw new Error("The dApp asks another address than this account's to sign");
    if (typeof message !== "string" || !message) throw new Error("The dApp sent no message");
    const bytes = /^0x([0-9a-fA-F]{2})+$/.test(message) ? hexToBytes(message as `0x${string}`) : toBytes(message);
    if (bytes.length > 4096) throw new Error("The message is longer than the account signs (4096 bytes)");
    const chainId = Number(request.chainId.split(":")[1]);
    return { chain: "personal", message, chainId, digest: hashMessage({ raw: bytes }), lines: personalMessageText(personalMessage(chainId, bytes)).split("\n") };
  }
  if (SOLANA_SEND_METHODS.includes(request.method)) return { chain: "solana", wires: solanaRequestOf(request.method, request.params, request.from ?? "") };
  if (NEAR_SEND_METHODS.includes(request.method)) return { chain: "near", transactions: nearRequestOf(request.method, request.params, request.from ?? "") };
  return null;
}

function linesOf(plan: Plan): string[] {
  if (plan.chain === "evm") return describeRequest("eth_sendTransaction", plan.transaction);
  if (plan.chain === "near") return describeNear(plan.transactions);
  if (plan.chain === "typed") return [plan.read.title, ...plan.read.details, "The owners sign it, then the account's EVM address signs it."];
  if (plan.chain === "personal") return [...plan.lines, "The owners' wallets show this message; then the account's EVM address signs it."];
  return [
    ...plan.wires.map((wire, index) => `${plan.wires.length > 1 ? `${index + 1}. ` : ""}A Solana transaction of ${solanaMessageOfWire(fromBase64(wire)).length} bytes, paid by this account`),
    "The owners sign it as the dApp built it; it is then signed (with a fresh blockhash when the account signs alone) and sent, or returned to the dApp when others sign too.",
  ];
}

/** The answer WalletConnect expects once the vault signed (Reown's Solana and NEAR RPC references). */
export function solanaAnswer(method: string, signed: Array<{ signature: string; signed_transaction: string }>): unknown {
  if (method === "solana_signAllTransactions") return { transactions: signed.map((item) => item.signed_transaction) };
  if (method === "solana_signTransaction") return { signature: signed[0]!.signature, transaction: signed[0]!.signed_transaction };
  return { signature: signed[0]!.signature };
}
export function nearAnswer(method: string, signed: string[]): unknown {
  const buffers = signed.map((item) => bufferJson(fromBase64(item)));
  return method === "near_signTransactions" ? buffers : buffers[0];
}

function RequestDialog({ request }: { request: Parameters<Dapps["answer"]>[0] }) {
  const dapps = useDapps();
  const [step, setStep] = useState<Step>("review");
  const [action, setAction] = useState<Action | null>(null);
  const [note, setNote] = useState<string>("");
  const [error, setError] = useState<unknown>(null);
  const signedOnce = useRef(false);
  const baseline = useRef(0);
  let plan: Plan | null = null;
  let invalid: string | null = null;
  try {
    plan = planOf(request);
  } catch (cause) {
    invalid = cause instanceof Error ? cause.message : String(cause);
  }
  const account = useQuery({ queryKey: ["c-account", request.accountId], queryFn: () => consoleApi.account(request.accountId!), enabled: Boolean(request.accountId && plan) });
  if (plan?.chain === "evm" && account.data && !evmAccountsOf(account.data.wallets).some((item) => item.startsWith(`${request.chainId}:`))) {
    invalid = `This account has no wallet on ${request.chainId}: the transaction cannot be sent from here. Its wallets: ${evmAccountsOf(account.data.wallets).map((item) => item.split(":").slice(0, 2).join(":")).join(", ") || "none"}.`;
    plan = null;
  }
  const signing = !plan && !invalid;
  const lines = invalid ? [invalid] : plan ? linesOf(plan) : [`The dApp asks to sign a bare hash (${request.method}), which could be anything, a transaction included: it will be refused.`];

  async function propose() {
    if (!plan || !request.accountId) return;
    setError(null);
    const title = request.dapp.slice(0, 120);
    try {
      let made: Action;
      if (plan.chain === "evm") {
        made = await consoleApi.proposeTransactions(request.accountId, { title, transactions: [plan.transaction] });
      } else if (plan.chain === "typed") {
        baseline.current = (await consoleApi.typedData(request.accountId)).data[0]?.sequence ?? 0;
        made = await consoleApi.proposeTypedData(request.accountId, { title, typed_data: plan.typedData });
      } else if (plan.chain === "personal") {
        baseline.current = (await consoleApi.typedData(request.accountId)).data[0]?.sequence ?? 0;
        made = await consoleApi.proposePersonalMessage(request.accountId, { title, message: plan.message, chain_id: plan.chainId });
      } else if (plan.chain === "solana") {
        baseline.current = (await consoleApi.solanaTransactions(request.accountId)).data[0]?.sequence ?? 0;
        made = await consoleApi.proposeSolanaTransactions(request.accountId, { title, transactions: plan.wires.map((transaction) => ({ transaction })) });
      } else {
        baseline.current = (await consoleApi.nearTransactions(request.accountId)).data[0]?.sequence ?? 0;
        made = await consoleApi.proposeNearTransactions(request.accountId, { title, transactions: plan.transactions });
      }
      setAction(made);
      setStep("signing");
    } catch (cause) {
      setError(cause);
    }
  }
  async function signed(kind: SignerKind) {
    if (!action || !plan || !request.accountId) return;
    await signOwnerAction(action, undefined, undefined, kind);
    signedOnce.current = true;
    setStep("waiting");
    void follow(action, plan, request.accountId);
  }
  /** The transactions the vault signed for this action: new since it was proposed, the same content, in order. */
  async function signedByVault(current: Plan, accountId: string): Promise<{ result: unknown; shown: string } | "waiting"> {
    if (current.chain === "solana") {
      const asked = current.wires.map((wire) => solanaMessageOfWire(fromBase64(wire)));
      const list = (await consoleApi.solanaTransactions(accountId)).data.filter((item) => item.sequence > baseline.current).sort((a, b) => a.sequence - b.sequence);
      const mine = asked.map((message) => list.find((item) => sameSolanaMessage(message, fromBase64(item.message))));
      if (mine.some((item) => !item || item.state !== "signed" || !item.signature || !item.signed_transaction)) return "waiting";
      const done = mine.map((item, index) => ({ signature: item!.signature!, signed_transaction: toBase64(withOtherSignatures(fromBase64(current.wires[index]!), fromBase64(item!.signed_transaction!))) }));
      return { result: solanaAnswer(request.method, done), shown: done.map((item) => item.signature).join(", ") };
    }
    if (current.chain === "typed" || current.chain === "personal") {
      const list = (await consoleApi.typedData(accountId)).data;
      const digest = current.chain === "typed" ? current.read.digest : current.digest;
      const mine = list.find((item) => item.sequence > baseline.current && item.digest.toLowerCase() === digest.toLowerCase());
      if (!mine || mine.state !== "signed" || !mine.signature) return "waiting";
      return { result: mine.signature, shown: mine.signature };
    }
    if (current.chain === "near") {
      const list = (await consoleApi.nearTransactions(accountId)).data.filter((item) => item.sequence > baseline.current).sort((a, b) => a.sequence - b.sequence);
      const mine = current.transactions.map((transaction) => list.find((item) => sameNearTransaction(transaction, item)));
      if (mine.some((item) => !item || item.state !== "signed" || !item.signed_transaction)) return "waiting";
      return { result: nearAnswer(request.method, mine.map((item) => item!.signed_transaction!)), shown: mine.map((item) => item!.hash).join(", ") };
    }
    return "waiting";
  }
  async function follow(made: Action, current: Plan, accountId: string) {
    const since = made.created_at;
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const now = await consoleApi.action(made.id).catch(() => null);
      if (now && (now.status === "failed" || now.status === "expired")) {
        setStep("failed");
        setNote(now.failure ?? now.status);
        await dapps.answer(request, { error: `The owners' action ${now.status}` });
        return;
      }
      if (now?.rule_change?.state === "queued") setNote(`Waits the account's rule delay until ${new Date(now.rule_change.execute_after).toLocaleTimeString()}`);
      if (current.chain === "evm") {
        const operations = await consoleApi.operations(accountId).catch(() => null);
        const sent = operations ? sentTransaction(operations.data, current.transaction.network, since, new Set()) : null;
        if (sent?.transaction) {
          setStep("sent");
          setNote(sent.transaction);
          await dapps.answer(request, { result: sent.transaction });
          return;
        }
        if (sent && (sent.status === "refused" || sent.status === "failed" || sent.status === "reverted")) {
          setStep("failed");
          setNote(sent.status);
          await dapps.answer(request, { error: `The transaction ${sent.status}` });
          return;
        }
      } else {
        const done = await signedByVault(current, accountId).catch(() => "waiting" as const);
        if (done !== "waiting") {
          setStep("sent");
          setNote(done.shown);
          await dapps.answer(request, { result: done.result });
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    setNote("Still waiting: the dApp may have given up, the transaction still follows its course in Requests and the Journal.");
  }
  const refuse = () => {
    void dapps.answer(request, { error: invalid ?? (signing ? "Euthyna does not sign plain messages" : "Refused by the account"), code: signing ? 4200 : 4001 });
    dapps.done(request);
  };

  if (step === "signing" && action) {
    return <SignDialog title={action.summary} lines={lines} onSign={signed} onClose={() => (signedOnce.current ? undefined : refuse())} />;
  }
  return (
    <div className="kl kl-dialog" role="presentation">
      <div className="kl-dialog-panel" role="dialog" aria-modal="true" aria-labelledby="dapp-request-title">
        <div className="kl-dialog-head">
          <span className="kl-row" style={{ gap: 12 }}>
            <DappLogo name={request.dapp} icon={request.icon} size={36} />
            <h2 id="dapp-request-title">{plan?.chain === "typed" || plan?.chain === "personal" ? `${request.dapp} asks to sign a message` : plan ? `${request.dapp} asks to send ${plan.chain === "evm" ? "a transaction" : plan.chain === "solana" ? (plan.wires.length > 1 ? "Solana transactions" : "a Solana transaction") : plan.chain === "near" ? (plan.transactions.length > 1 ? "NEAR transactions" : "a NEAR transaction") : ""}` : `${request.dapp} asks for a signature`}</h2>
          </span>
        </div>
        <div className="kl-card-body">
          <ul className="kl-small">
            {lines.map((line) => <li key={line}>{line}</li>)}
          </ul>
          {!request.accountId ? <span className="kl-small">This connection is not linked to an account in this browser: refuse it and connect the dApp again from the account.</span> : null}
          {note ? <span className="kl-small kl-code" style={{ overflowWrap: "anywhere" }}>{note}</span> : null}
          <ErrorLine error={error} />
          <div className="kl-row">
            {step === "review" && plan && request.accountId ? (
              <Button variant="primary" onClick={() => void propose()}>
                Propose to the owners
              </Button>
            ) : null}
            {step === "review" ? <Button onClick={refuse}>Refuse</Button> : null}
            {step === "waiting" ? <span className="kl-small">Signed. Waiting for the vault to sign it…</span> : null}
            {step === "sent" || step === "failed" ? <Button onClick={() => dapps.done(request)}>Done</Button> : null}
          </div>
        </div>
      </div>
    </div>
  );
}
