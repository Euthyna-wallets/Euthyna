/**
 * An invitation link (`/invite/<token>`) opened before signing in: its token waits in this tab's
 * session storage while the person signs in or creates their account, then the invitation resumes.
 */
import { API_BASE } from "../api.js";

const KEY = "euthyna:invitation";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export type InvitationPreview = { organization: string; role: "admin" | "member"; name: string | null };

function session(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function rememberInvitation(token: string) {
  if (TOKEN.test(token)) session()?.setItem(KEY, token);
}

export function pendingInvitation(): string | null {
  const token = session()?.getItem(KEY) ?? null;
  return token && TOKEN.test(token) ? token : null;
}

export function forgetInvitation() {
  session()?.removeItem(KEY);
}

/** Where a new account goes once made: the invitation it came for, else the first setup. */
export const afterSignUp = () => {
  const token = pendingInvitation();
  return token ? `/invite/${token}` : "/onboarding";
};

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}/api/auth${path}`, { credentials: "include", ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const body = (await response.json().catch(() => ({}))) as T & { message?: string };
  if (!response.ok) throw new Error(body.message ?? `Refused (${response.status})`);
  return body;
}

export const invitationLink = {
  preview: (token: string) => call<InvitationPreview>(`/invitation/preview?token=${encodeURIComponent(token)}`),
  accept: (token: string) => call<{ organizationId: string }>("/invitation/accept-link", { method: "POST", body: JSON.stringify({ token }) }),
};
