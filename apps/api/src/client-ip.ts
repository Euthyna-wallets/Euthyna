import type { Context } from "hono";

/** The client's address: the socket's, or the proxy's header only when told to trust it. */
export function clientIp(context: Context, trustProxy: boolean): string {
  if (trustProxy) {
    // The last hop added by our own proxy is the one it saw; earlier ones are the client's claim.
    const hops = context.req.header("x-forwarded-for")?.split(",").map((hop) => hop.trim()).filter(Boolean) ?? [];
    if (hops.length) return hops[hops.length - 1]!;
  }
  const socket = (context.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket;
  return socket?.remoteAddress ?? "unknown";
}
