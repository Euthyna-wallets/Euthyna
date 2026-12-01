/**
 * `/invite/<token>`: the link of an invitation email. Signed out, the sign-in page says what it
 * invites to and the invitation resumes after signing in or creating an account; signed in, the
 * person joins with one click, in the console role the invitation names.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useParams } from "react-router-dom";

import { authClient } from "../../auth.js";
import { forgetInvitation, invitationLink, rememberInvitation, type InvitationPreview } from "../invite.js";
import { SignIn } from "./SignIn.js";

export const invitationLead = (preview: InvitationPreview) =>
  `You are invited to join ${preview.organization} as ${preview.role === "admin" ? "an admin" : "a member"} of its console. Sign in, or create your account, to accept.`;

function usePreview(token: string) {
  return useQuery({ queryKey: ["invitation", token], queryFn: () => invitationLink.preview(token), retry: false, staleTime: 60_000 });
}

/** Signed out: the sign-in page, which names the invitation. */
export function InviteSignIn({ token }: { token: string }) {
  const preview = usePreview(token);
  useEffect(() => rememberInvitation(token), [token]);
  return <SignIn invitation={preview.data ? invitationLead(preview.data) : preview.error ? preview.error.message : "Reading the invitation…"} />;
}

export function InvitePage() {
  const { token = "" } = useParams();
  const session = authClient.useSession();
  const queryClient = useQueryClient();
  const preview = usePreview(token);
  const accept = useMutation({
    mutationFn: () => invitationLink.accept(token),
    onSuccess: async () => {
      forgetInvitation();
      await queryClient.invalidateQueries();
      window.location.assign("/requests");
    },
  });
  const user = session.data?.user as { name?: string | null; email?: string | null } | undefined;
  const who = user?.name && !user.name.includes("@") ? user.name : null;
  return (
    <div className="kl kl-entry">
      <main className="kl-entry-main">
        <div className="kl-entry-form">
          <div>
            <span className="kl-eyebrow">Invitation</span>
            <h1 style={{ margin: 0, font: "500 40px/1 var(--font-sans)", letterSpacing: "-0.04em", color: "var(--text)" }}>
              {preview.data ? `Join ${preview.data.organization}` : "Invitation"}
            </h1>
            {preview.data ? (
              <p className="kl-muted" style={{ margin: "12px 0 0" }}>
                {`As ${preview.data.role === "admin" ? "an admin" : "a member"} of its console${who ? `, signed in as ${who}` : ""}. A console role gives no right on accounts: their owners decide what each account allows.`}
              </p>
            ) : null}
          </div>
          {preview.isLoading ? <p className="kl-muted">Reading the invitation…</p> : null}
          {preview.error ? (
            <p className="kl-error" role="alert">
              {preview.error.message}
            </p>
          ) : null}
          {preview.data ? (
            <button type="button" className="kl-btn kl-btn-primary" style={{ minHeight: 48 }} disabled={accept.isPending} onClick={() => accept.mutate()}>
              {accept.isPending ? "Joining…" : `Join ${preview.data.organization}`}
            </button>
          ) : null}
          {accept.error ? (
            <p className="kl-error" role="alert">
              {accept.error.message}
            </p>
          ) : null}
          <button type="button" className="kl-link" onClick={() => { forgetInvitation(); window.location.assign("/"); }}>
            Not now
          </button>
        </div>
      </main>
    </div>
  );
}
