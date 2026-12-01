/**
 * Settings: the organization (its name), its people (who may sign in to this console, added by the
 * wallet they sign in with) and the security of the person signed in (keys on their devices).
 * Owners of accounts are not here: each account's owners are under Owners & recovery.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { api } from "../../api.js";
import { authClient } from "../../auth.js";
import { Button, Card, Empty, ErrorLine, Field, Loading, PageHead, Tag, Verdict } from "../ui.js";

export type Person = {
  id: string;
  name: string;
  role: string;
  wallets: Array<{ kind: "near" | "evm" | "solana"; id: string }>;
  device_keys: number;
  signed_in: boolean;
  you: boolean;
};

export const peopleApi = {
  list: () => api<{ data: Person[] }>("/v1/console/people"),
  add: (input: { wallet: string; name?: string; role: "admin" | "member" }) => api<{ data: Person[] }>("/v1/console/people", { method: "POST", body: JSON.stringify(input) }),
  setRole: (id: string, role: "admin" | "member") => api<{ data: Person[] }>(`/v1/console/people/${encodeURIComponent(id)}/role`, { method: "PUT", body: JSON.stringify({ role }) }),
  remove: async (id: string) => {
    const { API_BASE } = await import("../../api.js");
    const response = await fetch(`${API_BASE}/v1/console/people/${encodeURIComponent(id)}`, { method: "DELETE", credentials: "include", headers: { "content-type": "application/json" } });
    if (!response.ok && response.status !== 204) {
      const body = (await response.json().catch(() => ({}))) as { message?: string };
      throw new Error(body.message ?? `Refused (${response.status})`);
    }
  },
};

const WALLET_LABEL = { near: "NEAR", evm: "EVM", solana: "Solana" } as const;

function OrganizationCard() {
  const session = authClient.useSession();
  const organizations = useQuery({ queryKey: ["organizations"], queryFn: async () => ((await authClient.organization.list()).data ?? []) as Array<{ id: string; name: string; slug: string }> });
  const active = organizations.data?.find((organization) => organization.id === session.data?.session.activeOrganizationId);
  const [name, setName] = useState<string | null>(null);
  const rename = useMutation({
    mutationFn: async () => {
      const result = await authClient.organization.update({ data: { name: (name ?? "").trim() }, organizationId: active!.id });
      if (result.error) throw new Error(result.error.message ?? "Refused");
    },
    onSuccess: () => {
      setName(null);
      void organizations.refetch();
    },
  });
  if (!active) return <Loading />;
  return (
    <Card title="Organization">
      <div className="kl-card-body">
        <form className="kl-row" style={{ alignItems: "flex-end" }} onSubmit={(event) => { event.preventDefault(); rename.mutate(); }}>
          <div style={{ flex: "1 1 260px" }}>
            <Field label="Name">
              <input value={name ?? active.name} maxLength={64} onChange={(event) => setName(event.target.value)} />
            </Field>
          </div>
          <Button type="submit" disabled={name === null || !name.trim() || name.trim() === active.name || rename.isPending}>
            Rename
          </Button>
        </form>
        <ErrorLine error={rename.error} />
      </div>
    </Card>
  );
}

function PeopleCard() {
  const queryClient = useQueryClient();
  const people = useQuery({ queryKey: ["people"], queryFn: peopleApi.list });
  const [wallet, setWallet] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["people"] });
  const add = useMutation({
    mutationFn: () => peopleApi.add({ wallet: wallet.trim(), ...(name.trim() ? { name: name.trim() } : {}), role }),
    onSuccess: () => {
      setWallet("");
      setName("");
      refresh();
    },
  });
  const change = useMutation({ mutationFn: (input: { id: string; role: "admin" | "member" }) => peopleApi.setRole(input.id, input.role), onSuccess: refresh });
  const remove = useMutation({ mutationFn: peopleApi.remove, onSuccess: refresh });
  return (
    <Card title="People" meta={people.data ? `${people.data.data.length}` : undefined}>
      {people.isLoading ? <Loading /> : null}
      {people.data && !people.data.data.length ? <Empty>No one yet.</Empty> : null}
      <ul className="kl-rows">
        {(people.data?.data ?? []).map((person) => (
          <li key={person.id}>
            <span className="kl-text">
              <strong>
                {person.name} {person.you ? <Tag>You</Tag> : null}
              </strong>
              {/* Addresses as they are: case matters in an EVM address. */}
              <span className="kl-code">
                {person.wallets.map((item) => `${WALLET_LABEL[item.kind]} ${item.id}`).join(" · ") || "No wallet"}
              </span>
              {person.device_keys ? <span className="kl-sub">{`${person.device_keys} passkey${person.device_keys > 1 ? "s" : ""}`}</span> : null}
            </span>
            {person.signed_in ? null : <Verdict kind="outline">Not signed in yet</Verdict>}
            {person.role === "owner" || person.you ? (
              <span className="kl-label">{person.role === "owner" ? "Creator" : person.role}</span>
            ) : (
              <>
                <select className="kl-select" style={{ width: "auto" }} aria-label={`Role of ${person.name}`} value={person.role} onChange={(event) => change.mutate({ id: person.id, role: event.target.value as "admin" | "member" })}>
                  <option value="admin">Admin</option>
                  <option value="member">Member</option>
                </select>
                <Button size="small" variant="danger" onClick={() => remove.mutate(person.id)} disabled={remove.isPending}>
                  Remove
                </Button>
              </>
            )}
          </li>
        ))}
      </ul>
      <form className="kl-card-body" style={{ borderTop: "1px solid var(--border)" }} onSubmit={(event) => { event.preventDefault(); add.mutate(); }}>
        <div className="kl-fields">
          <Field label="Wallet" hint="Their NEAR account, EVM address or Solana address: the one they sign in with.">
            <input required value={wallet} onChange={(event) => setWallet(event.target.value)} placeholder="0x… · name.near · Solana address" />
          </Field>
          <Field label="Name">
            <input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="Optional" />
          </Field>
          <Field label="Role" hint="Admins change settings and propose changes; members read.">
            <select value={role} onChange={(event) => setRole(event.target.value as "admin" | "member")}>
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
          </Field>
        </div>
        <div className="kl-row">
          <Button variant="primary" type="submit" disabled={!wallet.trim() || add.isPending}>
            Add person
          </Button>
        </div>
        <ErrorLine error={add.error ?? change.error ?? remove.error} />
      </form>
    </Card>
  );
}

type DeviceKey = { id: string; name?: string | null; createdAt?: string | Date | null };

function SecurityCard() {
  const keys = useQuery({
    queryKey: ["device-keys"],
    queryFn: async () => {
      const result = await authClient.passkey.listUserPasskeys();
      if (result.error) throw new Error(result.error.message ?? "Could not read your keys");
      return (result.data ?? []) as DeviceKey[];
    },
  });
  const [label, setLabel] = useState("");
  const add = useMutation({
    mutationFn: async () => {
      const result = await authClient.passkey.addPasskey({ name: label.trim() || "This device" });
      if (result?.error) throw new Error(result.error.message ?? "No passkey was added");
    },
    onSuccess: () => {
      setLabel("");
      void keys.refetch();
    },
  });
  const remove = useMutation({
    mutationFn: async (id: string) => {
      const result = await authClient.passkey.deletePasskey({ id });
      if (result.error) throw new Error(result.error.message ?? "Refused");
    },
    onSuccess: () => void keys.refetch(),
  });
  return (
    <Card title="Your passkeys">
      <div className="kl-card-body">
        <p className="kl-muted" style={{ margin: 0 }}>
          Sign in without your wallet, with Face ID, Touch ID, Windows Hello or a security key. A passkey only signs you in: it owns no account.
        </p>
      </div>
      {keys.isLoading ? <Loading /> : null}
      <ul className="kl-rows">
        {(keys.data ?? []).map((key) => (
          <li key={key.id}>
            <span className="kl-text">
              <strong>{key.name || "Passkey"}</strong>
              {key.createdAt ? <span className="kl-sub">Added {new Date(key.createdAt).toLocaleDateString()}</span> : null}
            </span>
            <Button size="small" variant="danger" onClick={() => remove.mutate(key.id)} disabled={remove.isPending}>
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <form className="kl-card-body" style={{ borderTop: "1px solid var(--border)" }} onSubmit={(event) => { event.preventDefault(); add.mutate(); }}>
        <div className="kl-row" style={{ alignItems: "flex-end" }}>
          <div style={{ flex: "1 1 240px" }}>
            <Field label="Name of this device">
              <input value={label} maxLength={64} onChange={(event) => setLabel(event.target.value)} placeholder="MacBook" />
            </Field>
          </div>
          <Button type="submit" disabled={add.isPending}>
            Add a passkey on this device
          </Button>
        </div>
        <ErrorLine error={add.error ?? remove.error ?? keys.error} />
      </form>
    </Card>
  );
}

export function SettingsPage() {
  return (
    <>
      <PageHead eyebrow="Settings" title="Settings" lead="Your organization, the people who may sign in to its console, and your passkeys." />
      <div className="kl-grid-2">
        <div className="kl-stack">
          <OrganizationCard />
          <SecurityCard />
        </div>
        <PeopleCard />
      </div>
    </>
  );
}
