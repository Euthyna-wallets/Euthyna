import { dkimKeeperTypedData, type DkimKeeperRequest } from "@euthyna/core/email-proof";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { DkimKeepers, type KeeperDeps } from "./keepers.js";

const keeper = privateKeyToAccount(`0x${"11".repeat(32)}`);
const stranger = privateKeyToAccount(`0x${"22".repeat(32)}`);
const keeperId = `evm:${keeper.address.toLowerCase()}`;
const changes = [{ RemoveKey: { domain: "gmail.com", key_hash: "ab".repeat(32) } }];

function deps(threshold = 1): KeeperDeps & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    contract: "recovery.testnet",
    async view<T>(_account: string, method: string, args: Record<string, unknown>): Promise<T> {
      if (method === "keepers") return { keepers: [keeperId], threshold, nonce: "3" } as T;
      if (method === "keeper_request") {
        const request: DkimKeeperRequest = { contract: "recovery.testnet", action: "Remove the DKIM key", nonce: String(args.nonce), expires_at: String(args.expires_at), challenge: "07".repeat(32), digest: "" };
        return request as T;
      }
      if (method === "dkim_domains") return ["gmail.com"] as T;
      if (method === "dkim_keys") return ["ab".repeat(32)] as T;
      if (method === "pending_dkim_keys") return [] as T;
      return null as T;
    },
    async call(account, method, args) {
      calls.push({ account, method, args });
      return { hash: "tx", failure: null };
    },
    keys: async () => [],
    now: () => new Date("2026-12-01T12:00:00Z"),
  };
}

async function signed(by: typeof keeper, request: DkimKeeperRequest) {
  const typed = dkimKeeperTypedData(request);
  const { EIP712Domain: _, ...types } = typed.types;
  return by.signTypedData({ domain: typed.domain, types, primaryType: typed.primaryType, message: { ...typed.message, nonce: BigInt(typed.message.nonce), expiresAt: BigInt(typed.message.expiresAt), challenge: typed.message.challenge as `0x${string}` } });
}

describe("DKIM keepers", () => {
  it("gives the contract's text and the typed data to sign, at the current nonce", async () => {
    const { request, typed_data } = await new DkimKeepers(deps()).request(changes);
    expect(request.nonce).toBe("3");
    expect(typed_data.message.action).toBe("Remove the DKIM key");
    expect(BigInt(request.expires_at)).toBe(BigInt(Date.parse("2026-12-02T12:00:00Z")) * 1_000_000n);
  });

  it("relays a change only with enough keepers' valid signatures", async () => {
    const d = deps();
    const keepers = new DkimKeepers(d);
    const { request } = await keepers.request(changes);
    const signature = await signed(keeper, request);
    await keepers.act({ changes, nonce: request.nonce, expires_at: request.expires_at, approvals: [{ signer: keeperId, signature }] });
    expect(d.calls).toHaveLength(1);
    expect(d.calls[0]).toMatchObject({ method: "keeper_act", args: { nonce: "3", approvals: [{ signer: keeperId }] } });
  });

  it("refuses a stranger, a signature of something else, and too few keepers, before any gas", async () => {
    const d = deps(2);
    const keepers = new DkimKeepers(d);
    const { request } = await keepers.request(changes);
    const strangerSignature = await signed(stranger, request);
    await expect(keepers.act({ changes, nonce: request.nonce, expires_at: request.expires_at, approvals: [{ signer: `evm:${stranger.address.toLowerCase()}`, signature: strangerSignature }] })).rejects.toMatchObject({ code: "not_a_keeper" });
    await expect(keepers.act({ changes, nonce: request.nonce, expires_at: request.expires_at, approvals: [{ signer: keeperId, signature: strangerSignature }] })).rejects.toMatchObject({ code: "invalid_signature" });
    const signature = await signed(keeper, request);
    await expect(keepers.act({ changes, nonce: request.nonce, expires_at: request.expires_at, approvals: [{ signer: keeperId, signature }] })).rejects.toMatchObject({ code: "below_threshold" });
    await expect(keepers.act({ changes, nonce: "2", expires_at: request.expires_at, approvals: [{ signer: keeperId, signature }] })).rejects.toMatchObject({ code: "stale_change" });
    expect(d.calls).toHaveLength(0);
  });
});
