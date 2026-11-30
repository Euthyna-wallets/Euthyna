import { BlockList, isIP } from "node:net";

/**
 * Cloudflare's edge addresses, as https://api.cloudflare.com/client/v4/ips
 * listed them on 2026-11-30 (etag 38f79d050aa027e3be3865e495dcc9bc). The
 * public API is reached through Cloudflare only: a request that Fly's proxy
 * received from anywhere else is refused.
 */
const IPV4 = ["173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22"];
const IPV6 = ["2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32"];

const edges = new BlockList();
for (const cidr of IPV4) {
  const [address, prefix] = cidr.split("/") as [string, string];
  edges.addSubnet(address, Number(prefix), "ipv4");
}
for (const cidr of IPV6) {
  const [address, prefix] = cidr.split("/") as [string, string];
  edges.addSubnet(address, Number(prefix), "ipv6");
}

export function fromCloudflare(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return edges.check(address, family === 4 ? "ipv4" : "ipv6");
}
