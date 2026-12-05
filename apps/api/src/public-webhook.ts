/**
 * Webhooks go out to a public https host only, at the address checked, without redirect: a name
 * that resolves to a private, loopback or reserved address is refused.
 */
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";

export class WebhookUrlError extends Error {
  readonly status = 400;
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export type Dispatcher = (url: string, body: string, headers: Record<string, string>) => Promise<void>;

/**
 * POSTs to a webhook, connecting only to the address checked just before:
 * the name is resolved once, every address must be public, and the socket
 * uses that address (TLS still checks the certificate for the name). No
 * redirects are followed. This closes the DNS-rebinding window.
 */
export const pinnedDispatch: Dispatcher = async (url, body, headers) => {
  const target = new URL(url);
  const addresses = await assertPublicWebhook(url);
  const address = addresses[0]!;
  await new Promise<void>((resolve, reject) => {
    const req = request({
      host: target.hostname, servername: target.hostname, port: target.port || 443, path: `${target.pathname}${target.search}`, method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
      lookup: (_host, options, callback) => {
        const family = isIP(address);
        if ((options as { all?: boolean }).all) (callback as unknown as (error: null, addresses: Array<{ address: string; family: number }>) => void)(null, [{ address, family }]);
        else (callback as (error: null, address: string, family: number) => void)(null, address, family);
      },
      timeout: 10_000,
    }, (response) => {
      response.resume();
      const status = response.statusCode ?? 0;
      if (status >= 200 && status < 300) resolve();
      else reject(new Error(`webhook HTTP ${status}`));
    });
    req.on("timeout", () => req.destroy(new Error("webhook timeout")));
    req.on("error", reject);
    req.end(body);
  });
};

export async function assertPublicWebhook(url: string, resolve: (host: string) => Promise<string[]> = async (host) => (await lookup(host, { all: true })).map((item) => item.address)): Promise<string[]> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WebhookUrlError("invalid_webhook", "webhook is not a URL");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new WebhookUrlError("invalid_webhook", "webhook must be https, without credentials");
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) || /^(localhost|.*\.local|.*\.internal)$/i.test(host)) throw new WebhookUrlError("invalid_webhook", "webhook host must be a public domain name");
  const addresses = await resolve(host).catch(() => []);
  if (addresses.length === 0 || addresses.some(privateAddress)) throw new WebhookUrlError("invalid_webhook", "webhook host must resolve to public addresses only");
  return addresses;
}

export function privateAddress(address: string): boolean {
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    if (lower.startsWith("::ffff:")) return privateAddress(lower.slice(7));
    // Loopback, unspecified, unique-local, link-local, NAT64, 6to4, Teredo, documentation, multicast.
    return lower === "::1" || lower === "::" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith("64:ff9b:")
      || lower.startsWith("2002:") || lower.startsWith("2001:0:") || lower.startsWith("2001:db8:") || lower.startsWith("ff");
  }
  const [a, b, c] = address.split(".").map(Number) as [number, number, number];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19))
    || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224;
}
