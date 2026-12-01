import { describe, expect, it, vi } from "vitest";

import { InboundError, InboundRecovery, type InboundDeps } from "./inbound.js";

const VAULT = "acme.euthyna-accounts.testnet";
const CHALLENGE = "0123456789abcdef".padEnd(64, "0");
const owners = { owners: ["evm:0x00000000000000000000000000000000000000aa"], threshold: 1 };

function email(subject: string) {
  return ["DKIM-Signature: v=1; d=gmail.com; s=x", "From: Someone <someone@gmail.com>", `Subject: ${subject}`, "To: proof@recover.euthyna.io", "", "body"].join("\r\n");
}

function deps(overrides: Partial<InboundDeps> = {}): InboundDeps & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    contract: "recovery.testnet",
    address: "proof@recover.euthyna.io",
    async view<T>(account: string, method: string, args: Record<string, unknown>): Promise<T> {
      calls.push({ view: method, account, args });
      if (method === "get_recovery") return { guardians: [{ Email: { contract: "recovery.testnet", identity: "11" } }] } as T;
      if (method === "recovery_challenge") return CHALLENGE as T;
      if (method === "vault_guardian") return { identity: "ab".repeat(32), salt: "0x1", domain: "gmail.com" } as T;
      if (method === "dkim_keys") return ["k"] as T;
      return null as T;
    },
    async call(account, method, args) {
      calls.push({ call: method, account, args });
      return { hash: "tx1", failure: null };
    },
    knownVault: async (vault) => vault === VAULT,
    prove: vi.fn(async () => ({ proof: "cHJvb2Y=", public_inputs: "aW5wdXRz", domain: "gmail.com", subject: "s" })),
    keys: async () => [],
    now: () => new Date("2026-12-01T12:00:00Z"),
    ...overrides,
  };
}

describe("mailbox guardians by email", () => {
  it("proves a mailbox offered as a guardian and keeps only its hash and domain", async () => {
    const d = deps();
    const inbound = new InboundRecovery(d);
    expect(await inbound.receive(email(`euthyna guardian vault:${VAULT}`))).toEqual({ accepted: true, kind: "guardian" });
    await vi.waitFor(() => expect(inbound.guardianOf(VAULT)).toMatchObject({ identity: "ab".repeat(32), domain: "gmail.com" }));
    expect(JSON.stringify(inbound.guardianOf(VAULT))).not.toContain("someone");
    // The salt is the vault's own (guardianSalt), never a random one: a later recovery proof uses it again.
    const salt = (d.prove as ReturnType<typeof vi.fn>).mock.calls[0]![1];
    expect(salt).toMatch(/^0x[0-9a-f]{62}$/);
  });

  it("ignores emails for an unknown vault or with another subject, without proving them", async () => {
    const d = deps();
    const inbound = new InboundRecovery(d);
    expect(await inbound.receive(email("euthyna guardian vault:other.testnet"))).toEqual({ accepted: false });
    expect(await inbound.receive(email("Hello"))).toEqual({ accepted: false });
    expect(d.prove).not.toHaveBeenCalled();
  });

  it("relays a guardian's approval of a recovery asked for on the page, bound to its owners", async () => {
    const d = deps();
    const inbound = new InboundRecovery(d);
    const asked = await inbound.ask(VAULT, owners);
    expect(asked).toEqual({ to: "proof@recover.euthyna.io", subject: `euthyna recovery vault:${VAULT} 0123456789abcdef`, code: "0123456789abcdef" });
    expect(await inbound.receive(email(asked.subject.toUpperCase()))).toEqual({ accepted: true, kind: "recovery" });
    await vi.waitFor(() => expect(d.calls).toContainEqual({ call: "approve_vault_recovery", account: "recovery.testnet", args: { vault: VAULT, owners, challenge: "0123456789abcdef", proof: "cHJvb2Y=", public_inputs: "aW5wdXRz" } }));
    await vi.waitFor(async () => expect(await inbound.status(VAULT, "0123456789abcdef")).toMatchObject({ state: "approved" }));
    expect(await inbound.status(VAULT, "0123456789abcdef")).toMatchObject({ state: "approved", transaction: "tx1" });
  });

  it("does not relay a recovery email nobody asked for on the page", async () => {
    const d = deps();
    const inbound = new InboundRecovery(d);
    expect(await inbound.receive(email(`euthyna recovery vault:${VAULT} 0123456789abcdef`))).toEqual({ accepted: false });
    expect(d.prove).not.toHaveBeenCalled();
  });

  it("shows a refusal on chain on the request", async () => {
    const d = deps({ call: async () => ({ hash: "tx2", failure: "ERR_NOT_A_GUARDIAN" }) });
    const inbound = new InboundRecovery(d);
    const asked = await inbound.ask(VAULT, owners);
    await inbound.receive(email(asked.subject));
    await vi.waitFor(async () => expect(await inbound.status(VAULT, asked.code)).toMatchObject({ state: "refused", error: expect.stringContaining("ERR_NOT_A_GUARDIAN") }));
  });

  it("refuses to ask for an account without a mailbox guardian", async () => {
    const d = deps({ view: async <T,>(_account: string, method: string) => (method === "get_recovery" ? { guardians: [{ Key: { public_key: "evm:0x1" } }] } : CHALLENGE) as T });
    await expect(new InboundRecovery(d).ask(VAULT, owners)).rejects.toBeInstanceOf(InboundError);
    await expect(new InboundRecovery(deps()).ask("unknown.testnet", owners)).rejects.toMatchObject({ code: "account_not_found" });
  });
});
