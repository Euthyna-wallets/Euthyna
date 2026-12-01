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
import { checkOwnerPayload, ownerChallenge, signRequest, toHex, type OwnerActionInClear, type SignRequest } from "@euthyna/sdk/owner-actions";

import { consoleApi, type Account, type AccountOwnerProof, type AccountSetup, type Kit } from "../api.js";
import { chooseWallet, chosenWallet, createDeviceKey, currentSigner, deviceCredential, signRequestWith, type SignerKind } from "../identity.js";
import { signInWindow } from "../sign-window.js";
import { AgentCredentialsView, NewAgentForm, type AgentCredentials } from "../pages/NewAgentPage.js";
import { Button, Field } from "../ui.js";
import { EntryInk } from "./SignIn.js";
import { WalletPicker } from "./WalletPicker.js";

/** The kit comes before the account: the account is opened with it, in one signature. */
export const STEPS = ["Organization", "Kit", "Account", "Agent"] as const;
/** The networks of a new account's wallets (NEAR is the vault itself). */
export const ACCOUNT_NETWORKS = ["base", "solana"];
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

/** The setup action's id, as the API derives it from the creation challenge: one creation, once. */
export async function setupActionId(challenge: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`euthyna:account-setup:v1:${challenge}`));
  return toHex(new Uint8Array(digest)).replace(/^0x/, "");
}

/**
 * Throws unless the request is the new vault's own challenge for the setup asked: its wallets on
 * `setup.networks`, then the kit's roles, under the id bound to this creation challenge.
 */
export async function checkSetupRequest(answer: { request: SignRequest; owner_action?: OwnerActionInClear | undefined }, signer: string, challenge: string, setup: AccountSetup): Promise<OwnerActionInClear> {
  const action = answer.owner_action;
  if (!action) throw new Error("The API did not say what this signature approves: do not sign");
  if (action.action_id !== (await setupActionId(challenge))) throw new Error("The setup is not bound to this creation: do not sign");
  const calls = typeof action.action !== "string" && "Calls" in action.action ? action.action.Calls.calls.map((call) => call.method) : [];
  const wallets = calls.filter((method) => method === "request_wallet" || method === "request_solana_wallet").length;
  const roles = calls.filter((method) => method === "queue_rule_change").length;
  if (wallets + roles !== calls.length || wallets > setup.networks.length || (setup.kit ? roles === 0 : roles !== 0)) throw new Error("The setup is not the one asked: do not sign");
  // A new vault writes its owners' text itself (audit A-04): the request must show that text.
  if (action.text === undefined) throw new Error("The API did not give the vault's text for the setup: do not sign");
  const challengeHex = toHex(ownerChallenge(action)).replace(/^0x/, "");
  const request = answer.request;
  if (request.kind !== "webauthn") {
    const shown = request.kind === "message" ? request.message : request.kind === "typed_data" ? String((request.typed_data.message as { action: string }).action) : request.text.slice(request.text.indexOf("\n\n") + 2);
    if (shown !== action.text) throw new Error("The wallet would not show the vault's text for the setup: do not sign");
  }
  if (request.kind === "message") {
    // A NEAR wallet: NEP-413 to the vault, the challenge as nonce.
    checkOwnerPayload(action, { message: request.message, recipient: request.recipient, nonce: request.nonce });
  } else {
    const message = request.kind === "typed_data" ? String((request.typed_data.message as { action: string }).action) : request.kind === "solana_message" ? request.text.slice(request.text.indexOf("\n\n") + 2) : "";
    if (JSON.stringify(signRequest(signer, action.vault, challengeHex, message)) !== JSON.stringify(request)) throw new Error("The request to sign is not the setup's challenge: do not sign");
  }
  return action;
}

/**
 * Proves the chosen wallet holds itself for this new account, in its own form. With a setup, the
 * one signature is also the owner's approval of the account's first action (wallets, kit).
 */
export async function ownerProof(kind: SignerKind, name: string, challenge: string, label: string, setup?: AccountSetup): Promise<AccountOwnerProof> {
  if (kind === "near") {
    const accountId = await currentSigner("near");
    if (setup) {
      const answer = await consoleApi.creationRequest(name, challenge, accountId, setup);
      await checkSetupRequest(answer, accountId, challenge, setup);
      if (answer.request.kind !== "message") throw new Error("A NEAR wallet signs a message");
      const proof = await signNearMessage({ message: answer.request.message, recipient: answer.request.recipient, nonceBase64: answer.request.nonce });
      if (proof.accountId !== accountId) throw new Error(`The wallet signed as ${proof.accountId}, not ${accountId}`);
      return { kind: "wallet", address: proof.accountId, public_key: proof.publicKey, signature: proof.signature };
    }
    const proof = await signNearMessage({ message: creationMessage(name, accountId), recipient: OWNER_PROOF_RECIPIENT, nonceBase64: challenge });
    if (proof.accountId !== accountId) throw new Error(`The wallet signed as ${proof.accountId}, not ${accountId}`);
    return { kind: "wallet", address: proof.accountId, public_key: proof.publicKey, signature: proof.signature };
  }
  const signer = kind === "device" ? await createDeviceKey(label) : await currentSigner(kind);
  const answer = await consoleApi.creationRequest(name, challenge, signer, setup);
  if (setup) await checkSetupRequest(answer, signer, challenge, setup);
  // The account's first action (wallets and kit) is signed by a passkey in the separate window.
  const signed =
    answer.request.kind === "webauthn" && answer.owner_action
      ? await signInWindow({ owner_action: answer.owner_action, signer, request: answer.request, credential: deviceCredential(signer) })
      : await signRequestWith(answer.request, signer);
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
  const [step, setStep] = useState<Step>(hasOrganization ? "Kit" : "Organization");
  // A person already in an organization opens another account: once the list says so, skip naming one.
  const [settled, setSettled] = useState(hasOrganization);
  useEffect(() => {
    if (settled || !organizations.data) return;
    setSettled(true);
    if (hasOrganization) setStep("Kit");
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

  const [personName, setPersonName] = useState("");
  const createOrganization = () =>
    act(async () => {
      // The person's own name first: shown to their organization instead of their address.
      if (personName.trim()) {
        const named = await authClient.updateUser({ name: personName.trim() });
        if (named.error) throw new Error(named.error.message ?? "Your name could not be saved");
      }
      const name = organizationName.trim();
      const created = await authClient.organization.create({ name, slug: `${slugOf(name)}-${Math.random().toString(36).slice(2, 7)}` });
      if (created.error || !created.data) throw new Error(created.error?.message ?? "The organization could not be created");
      await authClient.organization.setActive({ organizationId: created.data.id });
      await session.refetch();
      await queryClient.invalidateQueries({ queryKey: ["organizations"] });
      setStep("Kit");
    });

  const [kit, setKit] = useState<Kit | null>(null);
  const [budget, setBudget] = useState("100");
  const [days, setDays] = useState(1);
  const createAccount = () =>
    act(async () => {
      const name = accountName.trim();
      const { challenge } = await consoleApi.creationChallenge();
      // One signature: the proof that the account is the owner's, and its approval of the wallets and the kit's roles.
      const setup: AccountSetup = { networks: ACCOUNT_NETWORKS, ...(kit ? { kit: { id: kit.id, profile: kit.id, parameters: kitParameters(kit.id, budget, days) } } : {}) };
      const owner = await prove(ownerKind, name, challenge, `${name} owner`, setup);
      const created = await consoleApi.createAccount({ name, challenge, owners: [owner], threshold, networks: setup.networks, proof: "setup", ...(setup.kit ? { kit: setup.kit } : {}) });
      setAccount(created);
      await queryClient.invalidateQueries({ queryKey: ["accounts"] });
      setStep("Agent");
    });

  const live = useQuery({
    queryKey: ["account", account?.id],
    queryFn: () => consoleApi.account(account!.id),
    enabled: Boolean(account),
    refetchInterval: (query) => (query.state.data?.status === "active" ? false : 5_000),
  });
  const ready = live.data?.status === "active";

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
              <h1 className="kl-h2" style={{ fontSize: 32, lineHeight: 1.1 }}>You and your organization</h1>
              <p className="kl-muted" style={{ margin: 0 }}>The company or team your people and agents work for. You can add others later.</p>
              <Field label="Your name" hint="Shown to your organization instead of your address.">
                <input maxLength={80} value={personName} onChange={(event) => setPersonName(event.target.value)} placeholder="Ana Ruiz" autoFocus />
              </Field>
              <Field label="Organization">
                <input required maxLength={64} value={organizationName} onChange={(event) => setOrganizationName(event.target.value)} placeholder="Acme" />
              </Field>
              <div className="kl-row">
                <Button variant="primary" type="submit" disabled={busy || !organizationName.trim()}>
                  {busy ? "Creating…" : "Continue"}
                </Button>
              </div>
            </form>
          ) : null}

          {step === "Kit" ? (
            <div className="kl-stack">
              <span className="kl-eyebrow">Step 2 of 4 · optional</span>
              <h1 className="kl-h2" style={{ fontSize: 32, lineHeight: 1.1 }}>Start from a kit</h1>
              <p className="kl-muted" style={{ margin: 0 }}>
                A kit gives the account ready-made roles, each within a budget. It is part of what you sign when the account opens; edit the roles later under Roles &amp; kits.
              </p>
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
              <div className="kl-methods" role="radiogroup" aria-label="Kit">
                {(kits.data?.data ?? []).map((item) => (
                  <button key={item.id} type="button" role="radio" aria-checked={kit?.id === item.id} aria-busy={kit?.id === item.id} className="kl-method" onClick={() => setKit(kit?.id === item.id ? null : item)}>
                    <span className="kl-text">
                      <strong>{item.name}</strong>
                      <span className="kl-muted kl-small">{item.description}</span>
                    </span>
                    <span className="kl-label">{kit?.id === item.id ? "Chosen" : "Choose"}</span>
                  </button>
                ))}
                {kits.isLoading ? <p className="kl-empty">Loading…</p> : null}
              </div>
              <div className="kl-row">
                <Button variant="primary" onClick={() => setStep("Account")}>
                  {kit ? "Continue" : "Continue without a kit"}
                </Button>
              </div>
            </div>
          ) : null}

          {step === "Account" ? (
            <form className="kl-stack" onSubmit={(event) => { event.preventDefault(); void createAccount(); }}>
              <span className="kl-eyebrow">Step 3 of 4</span>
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
                <small>
                  {kit
                    ? `You sign once: it proves the account is yours, requests its wallets and applies the kit ${kit.name} (${budget} USDC every ${days === 1 ? "day" : days === 7 ? "week" : `${days} days`}).`
                    : "You sign once: it proves the account is yours and requests its wallets."}{" "}
                  Add other owners and a delay before owner changes later, under Owners &amp; recovery.
                </small>
              </div>
              <div className="kl-row">
                <Button onClick={() => setStep("Kit")} disabled={busy}>
                  Back
                </Button>
                <Button variant="primary" type="submit" disabled={busy || !accountName.trim()}>
                  {busy ? "Waiting for your wallet…" : "Open the account"}
                </Button>
              </div>
            </form>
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
                  {!ready ? (
                    <p className="kl-notice" role="status" style={{ margin: 0 }}>
                      {live.data?.status === "failed" ? "The account could not be made. Go back and try again." : `${account?.name ?? "The account"} is being made on chain, with what you signed: about a minute.`}
                    </p>
                  ) : null}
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
          {hasOrganization && step === "Kit" ? (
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
