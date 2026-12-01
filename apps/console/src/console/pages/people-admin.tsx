/**
 * Adding people to the console, from Members: by email (an invitation whose link works once, for
 * seven days) or by the wallet they sign in with. The console role (admin or member) is set here and
 * in the person's panel; it gives no right on any account, which only its owners give.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { api, API_BASE } from "../../api.js";
import { Button, Card, ErrorLine, Field, Verdict, when } from "../ui.js";
import { peopleApi, type Person } from "./SettingsPage.js";

export type ConsoleRole = "admin" | "member";
export type Invitation = { id: string; email: string; name: string | null; role: ConsoleRole; status: "pending" | "expired"; expires_at: string; created_at: string };

async function remove(path: string) {
  const response = await fetch(`${API_BASE}${path}`, { method: "DELETE", credentials: "include", headers: { "content-type": "application/json" } });
  if (!response.ok && response.status !== 204) {
    const body = (await response.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message ?? `Refused (${response.status})`);
  }
}

export const invitationsApi = {
  list: () => api<{ data: Invitation[] }>("/v1/console/invitations"),
  invite: (input: { email: string; name?: string; role: ConsoleRole }) => api<{ data: Invitation[] }>("/v1/console/invitations", { method: "POST", body: JSON.stringify(input) }),
  resend: (id: string) => api<{ data: Invitation[] }>(`/v1/console/invitations/${encodeURIComponent(id)}/resend`, { method: "POST", body: "{}" }),
  cancel: (id: string) => remove(`/v1/console/invitations/${encodeURIComponent(id)}`),
};

/** Whether the person signed in may add people and change roles (the creator or an admin). */
export function isConsoleAdmin(people: Person[] | undefined): boolean {
  const me = people?.find((person) => person.you);
  return me?.role === "owner" || me?.role === "admin";
}

const ROLE_HINT = "Admins add people and change settings; members read and propose.";
const NO_ACCOUNT_RIGHT = "A console role gives no right on accounts: what each account allows is its owners' decision.";

/** "Add a person": a name, an email or a wallet, and a console role. */
export function AddPersonDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");
  const [role, setRole] = useState<ConsoleRole>("member");
  const panel = useRef<HTMLDivElement>(null);
  const byEmail = contact.includes("@");
  useEffect(() => {
    panel.current?.querySelector("input")?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const add = useMutation({
    mutationFn: async () => {
      const named = name.trim() ? { name: name.trim() } : {};
      if (byEmail) await invitationsApi.invite({ email: contact.trim().toLowerCase(), ...named, role });
      else await peopleApi.add({ wallet: contact.trim(), ...named, role });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [byEmail ? "invitations" : "people"] });
      onClose();
    },
  });
  return (
    <div className="kl kl-dialog" role="presentation" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="kl-dialog-panel" role="dialog" aria-modal="true" aria-labelledby="add-person-title" ref={panel}>
        <div className="kl-dialog-head">
          <h2 id="add-person-title">Add a person</h2>
          <button type="button" className="kl-btn kl-btn-small" onClick={onClose}>
            Close
          </button>
        </div>
        <form className="kl-card-body" onSubmit={(event) => { event.preventDefault(); add.mutate(); }}>
          <Field label="Name">
            <input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="Ana Ruiz" />
          </Field>
          <Field
            label="Email or wallet"
            hint={byEmail ? "They receive a link that works once and expires in 7 days, then sign in or create their account." : "An email to invite them, or the NEAR account, EVM or Solana address they sign in with."}
          >
            <input required value={contact} maxLength={254} autoComplete="off" spellCheck={false} onChange={(event) => setContact(event.target.value)} placeholder="ana@company.com · name.near · 0x…" />
          </Field>
          <Field label="Console role" hint={ROLE_HINT}>
            <select value={role} onChange={(event) => setRole(event.target.value as ConsoleRole)}>
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
          </Field>
          <p className="kl-small kl-muted" style={{ margin: 0 }}>{NO_ACCOUNT_RIGHT}</p>
          <ErrorLine error={add.error} />
          <div className="kl-row" style={{ justifyContent: "flex-end" }}>
            <Button type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!contact.trim() || add.isPending}>
              {byEmail ? "Send the invitation" : "Add"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Invitations sent and not used yet: resend a new link (the old one stops working) or cancel. */
export function InvitationsCard({ admin }: { admin: boolean }) {
  const queryClient = useQueryClient();
  const invitations = useQuery({ queryKey: ["invitations"], queryFn: invitationsApi.list, staleTime: 60_000 });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["invitations"] });
  const resend = useMutation({ mutationFn: invitationsApi.resend, onSuccess: refresh });
  const cancel = useMutation({ mutationFn: invitationsApi.cancel, onSuccess: refresh });
  const rows = invitations.data?.data ?? [];
  if (!rows.length && !invitations.error) return null;
  return (
    <Card title="Pending invitations" meta={`${rows.length}`}>
      <ul className="kl-rows">
        {rows.map((invitation) => (
          <li key={invitation.id}>
            <span className="kl-text" style={{ minWidth: 0 }}>
              <strong style={{ overflowWrap: "anywhere" }}>{invitation.name ?? invitation.email}</strong>
              <span className="kl-sub" style={{ overflowWrap: "anywhere" }}>
                {`${invitation.name ? `${invitation.email} · ` : ""}${invitation.role === "admin" ? "Admin" : "Member"} · ${invitation.status === "expired" ? "expired" : `expires ${when(invitation.expires_at)}`}`}
              </span>
            </span>
            {invitation.status === "expired" ? <Verdict kind="outline">Expired</Verdict> : null}
            {admin ? (
              <>
                <Button size="small" onClick={() => resend.mutate(invitation.id)} disabled={resend.isPending}>
                  Resend
                </Button>
                <Button size="small" variant="danger" onClick={() => cancel.mutate(invitation.id)} disabled={cancel.isPending}>
                  Cancel
                </Button>
              </>
            ) : null}
          </li>
        ))}
      </ul>
      {resend.isSuccess ? <p className="kl-small kl-muted" style={{ margin: "0 22px 14px" }}>A new link was sent; the previous one no longer works.</p> : null}
      <div style={{ padding: "0 22px" }}>
        <ErrorLine error={invitations.error ?? resend.error ?? cancel.error} />
      </div>
    </Card>
  );
}

/** The person's console role, in their panel: changed or removed by an admin, never their own or the creator's. */
export function ConsoleRolePanel({ person, admin, onRemoved }: { person: Person; admin: boolean; onRemoved: () => void }) {
  const queryClient = useQueryClient();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["people"] });
  const change = useMutation({ mutationFn: (role: ConsoleRole) => peopleApi.setRole(person.id, role), onSuccess: refresh });
  const removal = useMutation({ mutationFn: () => peopleApi.remove(person.id), onSuccess: () => { refresh(); onRemoved(); } });
  const fixed = person.role === "owner" || person.you || !admin;
  return (
    <>
      <span className="kl-label">Console role</span>
      {fixed ? (
        <span className="kl-small">{person.role === "owner" ? "Creator" : person.role === "admin" ? "Admin" : "Member"}</span>
      ) : (
        <span className="kl-row" style={{ flexWrap: "wrap" }}>
          <select className="kl-select" style={{ width: "auto" }} aria-label={`Console role of ${person.name}`} value={person.role} disabled={change.isPending} onChange={(event) => change.mutate(event.target.value as ConsoleRole)}>
            <option value="admin">Admin</option>
            <option value="member">Member</option>
          </select>
          <Button size="small" variant="danger" onClick={() => removal.mutate()} disabled={removal.isPending}>
            Remove from the organization
          </Button>
        </span>
      )}
      <span className="kl-small kl-muted">{`${ROLE_HINT} ${NO_ACCOUNT_RIGHT}`}</span>
      {person.signed_in ? null : <Verdict kind="outline">Not signed in yet</Verdict>}
      <ErrorLine error={change.error ?? removal.error} />
    </>
  );
}
