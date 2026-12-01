/** API keys and webhooks: how the organization's own systems reach Euthyna. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { PUBLIC_API_URL } from "../../api.js";
import { consoleApi } from "../api.js";
import { Button, Card, Empty, ErrorLine, Field, Loading, PageHead, when } from "../ui.js";

/** The events the API sends today (EVENT_TYPES in apps/api/src/public-api/webhooks.ts). */
export const WEBHOOK_EVENTS = ["operation.prepared", "operation.signed", "operation.sent", "operation.confirmed", "operation.reverted", "operation.refused", "operation.cancelled", "operation.expired", "operation.failed"] as const;

const RIGHTS = [
  { id: "read", label: "Read" },
  { id: "operations", label: "Operations" },
  { id: "admin", label: "Admin (propose owner actions)" },
] as const;

export function KeysPage() {
  const queryClient = useQueryClient();
  const keys = useQuery({ queryKey: ["c-keys"], queryFn: consoleApi.keys });
  const [name, setName] = useState("");
  const [rights, setRights] = useState<string[]>(["read"]);
  const [days, setDays] = useState("90");
  const create = useMutation({ mutationFn: () => consoleApi.createKey(name, rights, Number(days)), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-keys"] }) });
  const revoke = useMutation({ mutationFn: (id: string) => consoleApi.revokeKey(id), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-keys"] }) });
  return (
    <>
      <PageHead eyebrow="Developers" title="API keys" lead={`Your systems call ${PUBLIC_API_URL}/v1 with a key. A key never moves money by itself: owner actions still wait for the owners.`} />
      <div className="kl-split">
        <Card title="Keys">
          {keys.isLoading ? <Loading /> : keys.data?.data.length ? (
            <ul className="kl-rows">
              {keys.data.data.map((key) => (
                <li key={key.id}>
                  <span className="kl-text"><strong>{key.name}</strong><span className="kl-sub">{`${key.prefix}… · ${key.rights.join(", ")} · expires ${when(key.expires_at)} · last used ${when(key.last_used_at)}`}</span></span>
                  <Button size="small" variant="danger" disabled={revoke.isPending} onClick={() => revoke.mutate(key.id)}>Revoke</Button>
                </li>
              ))}
            </ul>
          ) : <Empty>No key yet.</Empty>}
          <ErrorLine error={keys.error ?? revoke.error} />
        </Card>
        <Card title="New key" raised>
          <form className="kl-card-body" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
            <Field label="Name"><input value={name} onChange={(event) => setName(event.target.value)} required maxLength={64} /></Field>
            <span className="kl-label">Rights</span>
            {RIGHTS.map((right) => (
              <label key={right.id} className="kl-row kl-small">
                <input type="checkbox" checked={rights.includes(right.id)} onChange={() => setRights(rights.includes(right.id) ? rights.filter((item) => item !== right.id) : [...rights, right.id])} />
                {right.label}
              </label>
            ))}
            <Field label="Expires in (days)"><input value={days} inputMode="numeric" onChange={(event) => setDays(event.target.value)} /></Field>
            <span className="kl-row"><Button type="submit" variant="primary" size="small" disabled={create.isPending || !name || rights.length === 0}>Create</Button></span>
            <ErrorLine error={create.error} />
            {create.data ? (
              <div className="kl-notice kl-stack">
                <span>Copy it now: it is shown once and kept only as a hash.</span>
                <span className="kl-code">{create.data.secret}</span>
              </div>
            ) : null}
          </form>
        </Card>
      </div>
    </>
  );
}

export function WebhooksPage() {
  const queryClient = useQueryClient();
  const hooks = useQuery({ queryKey: ["c-webhooks"], queryFn: consoleApi.webhooks, retry: false });
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["operation.confirmed", "operation.refused"]);
  const add = useMutation({ mutationFn: () => consoleApi.addWebhook(url, events), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-webhooks"] }) });
  const remove = useMutation({ mutationFn: (id: string) => consoleApi.removeWebhook(id), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["c-webhooks"] }) });
  return (
    <>
      <PageHead eyebrow="Developers" title="Webhooks" lead="Euthyna tells your systems what happened to each operation. Each delivery is signed with your organization's key." />
      <div className="kl-split">
        <Card title="Endpoints">
          {hooks.isLoading ? <Loading /> : hooks.data?.data.length ? (
            <ul className="kl-rows">
              {hooks.data.data.map((hook) => (
                <li key={hook.id}>
                  <span className="kl-text"><strong className="kl-code">{hook.url}</strong><span className="kl-sub">{hook.events.join(", ")}</span></span>
                  <Button size="small" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(hook.id)}>Remove</Button>
                </li>
              ))}
            </ul>
          ) : <Empty>No endpoint yet.</Empty>}
          <ErrorLine error={hooks.error ?? remove.error} />
        </Card>
        <Card title="New endpoint" raised>
          <form className="kl-card-body" onSubmit={(event) => { event.preventDefault(); add.mutate(); }}>
            <Field label="URL (https)"><input value={url} onChange={(event) => setUrl(event.target.value)} required type="url" /></Field>
            <span className="kl-label">Events</span>
            {WEBHOOK_EVENTS.map((event) => (
              <label key={event} className="kl-row kl-small">
                <input type="checkbox" checked={events.includes(event)} onChange={() => setEvents(events.includes(event) ? events.filter((item) => item !== event) : [...events, event])} />
                <span className="kl-code">{event}</span>
              </label>
            ))}
            <span className="kl-row"><Button type="submit" variant="primary" size="small" disabled={add.isPending || events.length === 0}>Add</Button></span>
            <ErrorLine error={add.error} />
          </form>
        </Card>
      </div>
    </>
  );
}
