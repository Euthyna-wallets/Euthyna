/**
 * The first setup, after the first sign-in: name the organization, open its first account owned by
 * the person (with the wallet or key they choose), optionally give it a kit, add a first agent,
 * then land on Requests. Every step calls the API; nothing here is example data.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import { authClient } from "../../auth.js";
import { signNearMessage } from "../../wallets.js";
import { consoleApi, type Account, type AccountOwnerProof, type Kit } from "../api.js";
import { chooseWallet, chosenWallet, createDeviceKey, currentSigner, signRequestWith, type SignerKind } from "../identity.js";
import { AgentCredentialsView, NewAgentForm, type AgentCredentials } from "../pages/NewAgentPage.js";
import { Button, Field } from "../ui.js";
import { EntryInk } from "./SignIn.js";
import { WalletPicker } from "./WalletPicker.js";

export const STEPS = ["Organization", "Account", "Kit", "Agent"] as const;
type Step = (typeof STEPS)[number];

/** The owner proof message every NEAR owner signs (NEP-413), as the API checks it. */
export const creationMessage = (name: string, owner: string) => `Create the Euthyna account ${name} with ${owner} as an owner`;
export const OWNER_PROOF_RECIPIENT = "api.euthyna.io";

export function slugOf(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "organization";
}

/** Proves the chosen wallet holds itself for this new account, in its own form. */
export async function ownerProof(kind: SignerKind, name: string, challenge: string, label: string): Promise<AccountOwnerProof> {
  if (kind === "near") {
    const accountId = await currentSigner("near");
    const proof = await signNearMessage({ message: creationMessage(name, accountId), recipient: OWNER_PROOF_RECIPIENT, nonceBase64: challenge });
    if (proof.accountId !== accountId) throw new Error(`The wallet signed as ${proof.accountId}, not ${accountId}`);
    return { kind: "wallet", address: proof.accountId, public_key: proof.publicKey, signature: proof.signature };
  }
  const signer = kind === "device" ? await createDeviceKey(label) : await currentSigner(kind);
  const { request } = await consoleApi.creationRequest(name, challenge, signer);
  const signed = await signRequestWith(request, signer);
  if (kind !== "device" && signed.signer !== signer) throw new Error(`The wallet signed as ${signed.signer}, not ${signer}`);
  const { signer: _signer, ...rest } = signed;
  return { kind: "signer", signer, ...rest };
}

/** The parameters of a kit from a budget a person types: an amount of USDC each period. */
export function kitParameters(kitId: string, usdc: string, days: number): Record<string, unknown> {
  const [whole = "0", fraction = ""] = usdc.trim().split(".");
  const amount = (BigInt(whole || "0") * 1_000_000n + BigInt((fraction + "000000").slice(0, 6))).toString();
  const budget = { amount, period_seconds: Math.round(days * 86_400) };
  return kitId === "defi" ? { swap: { budget } } : { budget };
}


export function Onboarding({ prove = ownerProof }: { prove?: typeof ownerProof }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const session = authClient.useSession();
  const organizations = useQuery({ queryKey: ["organizations"], queryFn: async () => ((await authClient.organization.list()).data ?? []) as Array<{ id: string; name: string }> });
  const fresh = params.get("new") === "1";
  const hasOrganization = Boolean(organizations.data?.length) && !fresh;
  const [step, setStep] = useState<Step>(hasOrganization ? "Account" : "Organization");
  // A person already in an organization opens another account: once the list says so, skip naming one.
  const [settled, setSettled] = useState(hasOrganization);
  useEffect(() => {
    if (settled || !organizations.data) return;
    setSettled(true);
    if (hasOrganization) setStep("Account");
  }, [settled, organizations.data, hasOrganization]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [organizationName, setOrganizationName] = useState("");
  const [accountName, setAccountName] = useState("");
  const [wallet, setWallet] = useState(chosenWallet());
  const [ownerKind, setOwnerKind] = useState<SignerKind>(wallet?.network ?? "device");
  const [picking, setPicking] = useState(false);
  const [threshold] = useState(1);
  const [account, setAccount] = useState<Account | null>(null);
  const kits = useQuery({ queryKey: ["kits"], queryFn: consoleApi.kits, enabled: step === "Kit" });
  const [credentials, setCredentials] = useState<AgentCredentials | null>(null);

  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const createOrganization = () =>
    act(async () => {
      const name = organizationName.trim();
      const created = await authClient.organization.create({ name, slug: `${slugOf(name)}-${Math.random().toString(36).slice(2, 7)}` });
      if (created.error || !created.data) throw new Error(created.error?.message ?? "The organization could not be created");
      await authClient.organization.setActive({ organizationId: created.data.id });
      await session.refetch();
      await queryClient.invalidateQueries({ queryKey: ["organizations"] });
      setStep("Account");
    });

  const createAccount = () =>
    act(async () => {
      const name = accountName.trim();
      const { challenge } = await consoleApi.creationChallenge();
      const owner = await prove(ownerKind, name, challenge, `${name} owner`);
      const created = await consoleApi.createAccount({ name, challenge, owners: [owner], threshold, networks: ["base", "solana"] });
      setAccount(created);
      await queryClient.invalidateQueries({ queryKey: ["accounts"] });
      setStep("Kit");
    });

  const [budget, setBudget] = useState("100");
  const [days, setDays] = useState(1);
  const live = useQuery({
    queryKey: ["account", account?.id],
    queryFn: () => consoleApi.account(account!.id),
    enabled: Boolean(account),
    refetchInterval: (query) => (query.state.data?.status === "active" ? false : 5_000),
  });
  const ready = live.data?.status === "active";
  const applyKit = (kit: Kit) =>
    act(async () => {
      if (!account) return;
      await consoleApi.applyKit(account.id, kit.id, kit.id, kitParameters(kit.id, budget, days));
      setStep("Agent");
    });


  const done = () => navigate("/requests");

  return (
    <div className="kl kl-entry">
      <EntryInk>
        <ol className="kl-stack" style={{ margin: 0, padding: 0, listStyle: "none" }} aria-label="Setup">
          {STEPS.map((item, index) => (
            <li key={item} className="kl-label" style={{ color: item === step ? "#fff" : undefined }}>
              {index + 1}. {item}
            </li>
          ))}
        </ol>
      </EntryInk>
      <main className="kl-entry-main">
        <div className="kl-entry-form">
          {step === "Organization" ? (
            <form className="kl-stack" onSubmit={(event) => { event.preventDefault(); void createOrganization(); }}>
              <span className="kl-eyebrow">Step 1 of 4</span>
              <h1 className="kl-h2" style={{ fontSize: 32, lineHeight: 1.1 }}>Name your organization</h1>
              <p className="kl-muted" style={{ margin: 0 }}>The company or team your people and agents work for. You can add others later.</p>
              <Field label="Organization">
                <input required maxLength={64} value={organizationName} onChange={(event) => setOrganizationName(event.target.value)} placeholder="Acme" autoFocus />
              </Field>
              <div className="kl-row">
                <Button variant="primary" type="submit" disabled={busy || !organizationName.trim()}>
                  {busy ? "Creating…" : "Continue"}
                </Button>
              </div>
            </form>
          ) : null}

          {step === "Account" ? (
            <form className="kl-stack" onSubmit={(event) => { event.preventDefault(); void createAccount(); }}>
              <span className="kl-eyebrow">Step 2 of 4</span>
              <h1 className="kl-h2" style={{ fontSize: 32, lineHeight: 1.1 }}>Open the first account</h1>
              <p className="kl-muted" style={{ margin: 0 }}>
                An account holds funds on several networks. You own it: every change to it is signed by its owners. Euthyna holds no key to it.
              </p>
              <Field label="Account name" hint="Its addresses are derived from it.">
                <input required maxLength={64} value={accountName} onChange={(event) => setAccountName(event.target.value)} placeholder="Treasury" />
              </Field>
              <div className="kl-field">
                <span>You own it with</span>
                <div className="kl-seg" role="radiogroup" aria-label="Owner">
                  {wallet ? (
                    <button type="button" role="radio" aria-checked={ownerKind !== "device"} className={ownerKind !== "device" ? "active" : ""} onClick={() => setOwnerKind(wallet.network)}>
                      {wallet.name}
                    </button>
                  ) : null}
                  <button type="button" role="radio" aria-checked={ownerKind === "device"} className={ownerKind === "device" ? "active" : ""} onClick={() => setOwnerKind("device")}>
                    A new passkey
                  </button>
                  <button type="button" onClick={() => setPicking(true)}>
                    Another wallet…
                  </button>
                </div>
                <small>It asks you to sign once, to prove it is yours. Add other owners and a delay before owner changes later, under Owners &amp; recovery.</small>
              </div>
              <div className="kl-row">
                <Button variant="primary" type="submit" disabled={busy || !accountName.trim()}>
                  {busy ? "Waiting for your wallet…" : "Open the account"}
                </Button>
              </div>
            </form>
          ) : null}

          {step === "Kit" ? (
            <div className="kl-stack">
              <span className="kl-eyebrow">Step 3 of 4 · optional</span>
              <h1 className="kl-h2" style={{ fontSize: 32, lineHeight: 1.1 }}>Start from a kit</h1>
              <p className="kl-muted" style={{ margin: 0 }}>
                A kit proposes ready-made roles, each within a budget. You sign them in Requests and can edit them under Roles &amp; kits.
              </p>
              {!ready ? (
                <p className="kl-notice" role="status" style={{ margin: 0 }}>
                  {live.data?.status === "failed" ? "The account could not be made. Go back and try again." : `${account?.name ?? "The account"} is being made on chain: about a minute.`}
                </p>
              ) : null}
              <div className="kl-fields">
                <Field label="Budget (USDC)">
                  <input inputMode="decimal" pattern="[0-9]+(\.[0-9]{1,6})?" value={budget} onChange={(event) => setBudget(event.target.value)} />
                </Field>
                <Field label="Every">
                  <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
                    <option value={1}>day</option>
                    <option value={7}>week</option>
                    <option value={30}>30 days</option>
                  </select>
                </Field>
              </div>
              <div className="kl-methods">
                {(kits.data?.data ?? []).map((kit) => (
                  <button key={kit.id} type="button" className="kl-method" disabled={busy || !ready} onClick={() => void applyKit(kit)}>
                    <span className="kl-text">
                      <strong>{kit.name}</strong>
                      <span className="kl-muted kl-small">{kit.description}</span>
                    </span>
                    <span className="kl-label">Propose</span>
                  </button>
                ))}
                {kits.isLoading ? <p className="kl-empty">Loading…</p> : null}
              </div>
              <div className="kl-row">
                <Button onClick={() => setStep("Agent")} disabled={busy}>
                  Skip
                </Button>
              </div>
            </div>
          ) : null}

          {step === "Agent" ? (
            <div className="kl-stack">
              <span className="kl-eyebrow">Step 4 of 4 · optional</span>
              <h1 className="kl-h2" style={{ fontSize: 32, lineHeight: 1.1 }}>{credentials ? "Give these to your agent" : "Add your first agent"}</h1>
              {credentials ? (
                <>
                  <AgentCredentialsView credentials={credentials} />
                  <div className="kl-row">
                    <Button variant="primary" onClick={done}>
                      Open the console
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <p className="kl-muted" style={{ margin: 0 }}>It acts in the role you name once the owners grant it, in Requests.</p>
                  {account ? <NewAgentForm accountId={account.id} onCreated={setCredentials} disabled={!ready} /> : null}
                  <div className="kl-row">
                    <Button type="button" onClick={done}>
                      Later
                    </Button>
                  </div>
                </>
              )}
            </div>
          ) : null}

          {error ? (
            <p className="kl-error" role="alert">
              {error}
            </p>
          ) : null}
          {hasOrganization && step === "Account" ? (
            <p className="kl-muted kl-small" style={{ margin: 0 }}>
              <a href="/requests">Back to the console</a>
            </p>
          ) : null}
        </div>
      </main>
      {picking ? (
        <WalletPicker
          title="Own it with"
          onClose={() => setPicking(false)}
          onPick={(option) => {
            chooseWallet({ network: option.network, id: option.id, name: option.name });
            setWallet(chosenWallet());
            setOwnerKind(option.network);
            setPicking(false);
          }}
        />
      ) : null}
    </div>
  );
}
