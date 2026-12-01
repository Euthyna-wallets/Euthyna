/**
 * Adding an agent: its signing key is made in this browser and shown once with its agent key; the
 * agent keeps both where it runs. Euthyna stores only the public key and the agent key's hash.
 * The agent acts once the owners grant it its role (an owner action, in Requests).
 */
import { useQueryClient } from "@tanstack/react-query";
import { KeyPair } from "near-api-js";
import { useState } from "react";
import { Link } from "react-router-dom";

import { useAccounts } from "../account-context.js";
import { consoleApi } from "../api.js";
import { Button, ErrorLine, Field, PageHead } from "../ui.js";

export type AgentCredentials = { agentKey: string; signingKey: string; address: string };

/** Makes the agent's key here and registers its public part; the credentials are shown once. */
export async function addAgent(accountId: string, name: string, role: string, create = consoleApi.createAgent): Promise<AgentCredentials> {
  const keyPair = KeyPair.fromRandom("ed25519");
  const created = await create(accountId, { name: name.trim(), public_key: keyPair.getPublicKey().toString(), role: role.trim() || "payments" });
  return { agentKey: created.agent_key ?? "", signingKey: keyPair.toString(), address: created.address };
}

export function AgentCredentialsView({ credentials }: { credentials: AgentCredentials }) {
  return (
    <div className="kl-stack">
      <p className="kl-notice" style={{ margin: 0 }}>
        Shown once. Euthyna keeps neither: store them where your agent runs.
      </p>
      <Field label="Agent key" hint="For the agent endpoints of the API (x-api-key).">
        <div className="kl-secret">{credentials.agentKey}</div>
      </Field>
      <Field label="Signing key" hint={`The key of ${credentials.address}. It can only call this account, within the roles it is given.`}>
        <div className="kl-secret">{credentials.signingKey}</div>
      </Field>
    </div>
  );
}

export function NewAgentForm({ accountId, onCreated, disabled }: { accountId: string; onCreated: (credentials: AgentCredentials) => void; disabled?: boolean }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <form
      className="kl-stack"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        addAgent(accountId, name, role)
          .then((credentials) => {
            void queryClient.invalidateQueries({ queryKey: ["c-agents", accountId] });
            onCreated(credentials);
          })
          .catch(setError)
          .finally(() => setBusy(false));
      }}
    >
      <div className="kl-fields">
        <Field label="Name">
          <input required maxLength={64} value={name} onChange={(event) => setName(event.target.value)} placeholder="billing-agent" />
        </Field>
        <Field label="Role" hint="The role it will act in, once the owners grant it.">
          <input maxLength={32} pattern="[a-z0-9_-]{1,32}" value={role} onChange={(event) => setRole(event.target.value)} placeholder="payments" />
        </Field>
      </div>
      <div className="kl-row">
        <Button variant="primary" type="submit" disabled={busy || disabled || !name.trim()}>
          {busy ? "Creating…" : "Add the agent"}
        </Button>
      </div>
      <ErrorLine error={error} />
    </form>
  );
}

export function NewAgentPage() {
  const { account } = useAccounts();
  const [credentials, setCredentials] = useState<AgentCredentials | null>(null);
  return (
    <>
      <PageHead eyebrow="Members" title="Add an agent" lead={account ? `It will act for ${account.name}, within the role the owners grant it.` : "Open an account first."} />
      <div style={{ maxWidth: 720 }}>
        {credentials ? (
          <div className="kl-stack">
            <AgentCredentialsView credentials={credentials} />
            <div className="kl-row">
              <Link className="kl-btn kl-btn-primary" to="/members">
                Done
              </Link>
            </div>
          </div>
        ) : account ? (
          <NewAgentForm accountId={account.id} onCreated={setCredentials} disabled={account.status !== "active"} />
        ) : (
          <Link className="kl-btn kl-btn-primary" to="/onboarding">
            Open an account
          </Link>
        )}
      </div>
    </>
  );
}
