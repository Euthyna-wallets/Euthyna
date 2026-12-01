import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as z from "zod";

import { INVALID_INVITATION, type Invitations } from "./invitations.js";

/**
 * Opening an invitation link (invitations.ts): `GET /invitation/preview` says what it invites to,
 * `POST /invitation/accept-link` spends it for the signed-in person and makes its organization the
 * session's active one. Every link that does not work gets the same answer.
 */
export function inviteLinks(invitations: Pick<Invitations, "preview" | "accept">) {
  const token = z.string().trim().max(64);
  return {
    id: "invite-links",
    endpoints: {
      previewInvitation: createAuthEndpoint("/invitation/preview", {
        method: "GET",
        query: z.object({ token }).strict(),
      }, async (ctx) => {
        const preview = await invitations.preview(ctx.query.token);
        if (!preview) throw APIError.fromStatus("NOT_FOUND", { message: INVALID_INVITATION });
        return ctx.json(preview);
      }),
      acceptInvitationLink: createAuthEndpoint("/invitation/accept-link", {
        method: "POST",
        body: z.object({ token }).strict(),
      }, async (ctx) => {
        const session = await getSessionFromCtx(ctx);
        if (!session) throw APIError.fromStatus("UNAUTHORIZED", { message: "Sign in first." });
        const organizationId = await invitations.accept(ctx.body.token, session.user.id);
        if (!organizationId) throw APIError.fromStatus("NOT_FOUND", { message: INVALID_INVITATION });
        const updated = await ctx.context.internalAdapter.updateSession(session.session.token, { activeOrganizationId: organizationId });
        await setSessionCookie(ctx, { session: updated ?? session.session, user: session.user });
        return ctx.json({ organizationId });
      }),
    },
  } satisfies BetterAuthPlugin;
}
