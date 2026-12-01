/**
 * Email the API sends: one-time codes, through Cloudflare Email Sending (REST API,
 * POST /accounts/{account_id}/email/sending/send) from a subdomain onboarded for it
 * (notify.euthyna.io: SPF, DKIM and DMARC are Cloudflare's).
 */
export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type SendMail = (mail: Mail) => Promise<void>;

export interface CloudflareMailOptions {
  accountId: string;
  /** A token allowed to send only ("Email Sending: Write"). */
  token: string;
  from: string;
  fromName?: string;
  fetch?: typeof fetch;
}

export class MailNotConfiguredError extends Error {
  constructor() {
    super("email is not configured on this server");
  }
}

/** The address refuses our email (it bounced before or reported spam), as Cloudflare keeps it. */
export class MailRecipientRefusedError extends Error {
  constructor() {
    super("this address does not accept email from Euthyna");
  }
}

/** A sender that refuses: the server has no email settings. */
export const noMail: SendMail = async () => {
  throw new MailNotConfiguredError();
};

export function cloudflareMail(options: CloudflareMailOptions): SendMail {
  const call = options.fetch ?? fetch;
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/email/sending/send`;
  return async (mail) => {
    const response = await call(url, {
      method: "POST",
      headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        to: mail.to,
        from: { address: options.from, name: options.fromName ?? "Euthyna" },
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      }),
    });
    const payload = (await response.json().catch(() => null)) as { success?: boolean; errors?: Array<{ code?: number }>; result?: { permanent_bounces?: string[]; suppressed_recipients?: string[] } } | null;
    // 10205: the recipient is on the sending domain's suppression list (a hard bounce, a complaint).
    if (payload?.errors?.some((error) => error.code === 10205) || payload?.result?.suppressed_recipients?.length) throw new MailRecipientRefusedError();
    if (!response.ok || !payload?.success) throw new Error(`email not sent (HTTP ${response.status})`);
    if (payload.result?.permanent_bounces?.length) throw new Error("email bounced");
  };
}

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The page every Euthyna email shares: white, one hairline, the brand word, no image, no tracking. */
function page(title: string, lines: string[], code?: string, button?: { href: string; label: string }): string {
  const body = lines.map((line) => `<p style="margin:0 0 14px;font:15px/22px -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1a1f2b">${escape(line)}</p>`).join("");
  const codeBlock = code
    ? `<p style="margin:6px 0 22px;padding:14px 18px;border:1px solid #dce3ed;font:500 30px/1 'SF Mono',Menlo,Consolas,monospace;letter-spacing:.3em;color:#0f1115">${escape(code)}</p>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title></head>`
    + `<body style="margin:0;background:#ffffff"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:32px 20px">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;border:1px solid #dce3ed"><tr><td style="padding:28px">`
    + `<p style="margin:0 0 22px;font:500 18px/1 -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;letter-spacing:-.02em;color:#0f1115">Euthyna</p>`
    + `<p style="margin:0 0 18px;font:500 20px/26px -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f1115">${escape(title)}</p>`
    + codeBlock + body
    + (button
      ? `<p style="margin:8px 0 14px"><a href="${escape(button.href)}" style="display:inline-block;padding:12px 18px;background:#2563eb;color:#ffffff;text-decoration:none;font:500 15px/1 -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">${escape(button.label)}</a></p>`
        + `<p style="margin:0 0 14px;font:13px/19px 'SF Mono',Menlo,Consolas,monospace;color:#5b6475;word-break:break-all">${escape(button.href)}</p>`
      : "")
    + `</td></tr></table></td></tr></table></body></html>`;
}

export function codeMail(input: { to: string; code: string; purpose: "sign-up" | "link"; consoleUrl: string; minutes: number }): Mail {
  const what = input.purpose === "sign-up" ? "create your Euthyna account" : "add this address to your Euthyna account";
  const lines = [
    `Enter this code on ${new URL(input.consoleUrl).host} to ${what}. It works once and expires in ${input.minutes} minutes.`,
    "If you did not ask for it, ignore this email: nothing happens without the code.",
  ];
  const title = input.purpose === "sign-up" ? "Your sign-up code" : "Your code";
  return {
    to: input.to,
    subject: input.purpose === "sign-up" ? "Your Euthyna sign-up code" : "Your Euthyna code",
    text: `${title}: ${input.code}\n\n${lines.join("\n\n")}\n\nEuthyna\n`,
    html: page(title, lines, input.code),
  };
}

/** Sent instead of a code when the address already has an account: the answer to the request is the same either way. */
export function existingAccountMail(input: { to: string; consoleUrl: string }): Mail {
  const lines = [
    "Someone asked to create a Euthyna account with this address. It already has one.",
    `Sign in at ${input.consoleUrl} with its passkey or wallet.`,
    "If it was not you, ignore this email: nothing has changed.",
  ];
  return {
    to: input.to,
    subject: "Your Euthyna account",
    text: `${lines.join("\n\n")}\n\nEuthyna\n`,
    html: page("You already have an account", lines),
  };
}

/** An invitation to an organization's console: a link that works once, for a few days. */
export function invitationMail(input: { to: string; link: string; organization: string; inviter: string | null; role: "admin" | "member"; days: number }): Mail {
  const who = input.inviter ? `${input.inviter} invites you` : "You are invited";
  const lines = [
    `${who} to join ${input.organization} on Euthyna, as ${input.role === "admin" ? "an admin" : "a member"} of its console.`,
    "Open the link, then sign in or create your account, with this email and a passkey or with your wallet.",
    "The console role gives no right over the organization's accounts: what each account allows is its owners' decision.",
    `The link works once and expires in ${input.days} days. If you were not expecting it, ignore this email.`,
  ];
  return {
    to: input.to,
    subject: `Join ${input.organization} on Euthyna`,
    text: `${lines[0]}\n\n${input.link}\n\n${lines.slice(1).join("\n\n")}\n\nEuthyna\n`,
    html: page(`Join ${input.organization}`, lines, undefined, { href: input.link, label: "Accept the invitation" }),
  };
}
