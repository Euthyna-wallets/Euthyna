import { createHash } from "node:crypto";

import type { PrismaClient } from "@euthyna/db";
import { serializeNep413 } from "@near-wallet-selector/core";
import { KeyPair } from "near-api-js";
import { describe, expect, it } from "vitest";

import { ownerChallenge, toHex } from "@euthyna/sdk/owner-actions";

import { AccountCreation, apiAccountPromoter, creationMessage, setupActionId, walletCalls, type AccountMaker } from "./account-creation.js";
import type { AccountDirectory } from "./accounts.js";
import { ApiError } from "./errors.js";
import { OWNER_PROOF_RECIPIENT } from "./owner-actions.js";

function fixture(options: { hasAccount?: boolean | string; keyPermission?: unknown; makerError?: Error; limits?: { perOrganizationPerDay: number; perDay: number; organizations?: Record<string, number> }; used?: Array<{ organizationId: string; usedAt: Date }> } = {}) {
  const challenges = new Map<string, { id: string; organizationId: string; expiresAt: Date; usedAt: Date | null }>();
  (options.used ?? []).forEach((row, index) => challenges.set(`used-${index}`, { id: `used-${index}`, expiresAt: row.usedAt, ...row }));
  const treasuries: { id: string; organizationId: string; status: string }[] = options.hasAccount ? [{ id: "acc-0", organizationId: "acme", status: typeof options.hasAccount === "string" ? options.hasAccount : "active" }] : [];
  const db = {
    treasury: {
      findFirst: async ({ where }: { where: { organizationId: string } }) => treasuries.find((row) => row.organizationId === where.organizationId) ?? null,
      findFirstOrThrow: async ({ where }: { where: { organizationId: string } }) => treasuries.find((row) => row.organizationId === where.organizationId)!,
    },
    creationChallenge: {
      findFirst: async ({ where }: { where: { id: string; organizationId: string; expiresAt: { gt: Date } } }) => {
        const row = challenges.get(where.id);
        return row && row.organizationId === where.organizationId && !row.usedAt && row.expiresAt > where.expiresAt.gt ? row : null;
      },
      create: async ({ data }: { data: { id: string; organizationId: string; expiresAt: Date } }) => challenges.set(data.id, { ...data, usedAt: null }),
      count: async ({ where }: { where: { organizationId?: string; usedAt: { gte: Date } } }) =>
        [...challenges.values()].filter((row) => row.usedAt && row.usedAt >= where.usedAt.gte && (!where.organizationId || row.organizationId === where.organizationId)).length,
      updateMany: async ({ where, data }: { where: { id: string; organizationId: string; expiresAt: { gt: Date } }; data: { usedAt: Date } }) => {
        const row = challenges.get(where.id);
        if (!row || row.organizationId !== where.organizationId || row.usedAt || row.expiresAt <= where.expiresAt.gt) return { count: 0 };
        row.usedAt = data.usedAt;
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;
  const made: { owners: string[]; keys: string[]; threshold: number }[] = [];
  const maker: AccountMaker = {
    accountIdsFor: (name) => ({ daoAccountId: `${name.toLowerCase()}.dao.testnet`, vaultAccountId: `${name.toLowerCase()}.nomos.testnet` }),
    walletChains: () => [84532, 11155111],
    async createForOwners(organizationId, _name, owners, threshold) {
      if (options.makerError) throw options.makerError;
      made.push({ owners: owners.map((owner) => owner.address), keys: owners.map((owner) => owner.publicKey), threshold });
      treasuries.push({ id: "acc-new", organizationId, status: "creating" });
      return { treasuryId: "acc-new", done: Promise.resolve() };
    },
  };
  const accounts = { get: async (_org: string, id: string) => ({ id, status: "creating" }) } as unknown as AccountDirectory;
  const actions: Array<{ calls: unknown[]; kind?: string; summary?: string; signed?: unknown }> = [];
  const relayed: string[] = [];
  const service = new AccountCreation(
    db,
    maker,
    { accessKey: async () => ({ permission: options.keyPermission ?? "FullAccess" }) },
    accounts,
    { prepare: async (input) => { actions.push(input); return input.signed ? "act-setup" : "act-wallets"; }, relaySigned: async (_org, id) => { relayed.push(id); return { hash: "tx", failure: null }; } },
    "testnet",
    undefined,
    options.limits,
  );
  return { service, made, actions, relayed };
}

const owner = (accountId: string, key: KeyPair, name: string, challenge: string) => ({
  kind: "wallet" as const,
  address: accountId,
  public_key: key.getPublicKey().toString(),
  signature: Buffer.from(key.sign(createHash("sha256").update(serializeNep413({ message: creationMessage(name, accountId), recipient: OWNER_PROOF_RECIPIENT, nonce: Buffer.from(challenge, "base64") })).digest()).signature).toString("base64"),
});

describe("an account made through the API", () => {
  it("is made for the owners who proved themselves over a challenge used once", async () => {
    const { service, made, actions } = fixture();
    const { challenge } = await service.challenge("acme");
    const [alice, bob, carol] = [KeyPair.fromRandom("ed25519"), KeyPair.fromRandom("ed25519"), KeyPair.fromRandom("ed25519")];
    const input = {
      name: "Acme",
      challenge,
      owners: [owner("alice.testnet", alice, "Acme", challenge), owner("bob.testnet", bob, "Acme", challenge), owner("carol.testnet", carol, "Acme", challenge)],
      networks: ["base", "near", "solana"],
    };
    const account = await service.create("acme", "key-1", input);
    expect(account).toMatchObject({ id: "acc-new", setup_action_id: "act-wallets" });
    // Two thirds of three, by default.
    // The vault's owners are the keys each owner proved with; its council, their accounts.
    expect(made).toMatchObject([{ owners: ["alice.testnet", "bob.testnet", "carol.testnet"], threshold: 2 }]);
    expect(made[0]!.keys).toHaveLength(3);
    expect(made[0]!.keys.every((key) => key.startsWith("ed25519:"))).toBe(true);
    expect(actions[0]).toMatchObject({ kind: "wallets.request", calls: [{ method: "request_wallet", chainId: 84532 }, { method: "request_solana_wallet" }] });
  });

  it("refuses a proof for another account, another challenge, or a key that is not full access", async () => {
    const key = KeyPair.fromRandom("ed25519");
    const { service } = fixture();
    const { challenge } = await service.challenge("acme");
    const other = (await service.challenge("acme")).challenge;
    await expect(service.create("acme", "k", { name: "Acme", challenge, owners: [owner("a.testnet", key, "Other", challenge)], networks: [] })).rejects.toMatchObject({ code: "invalid_proof" });
    await expect(service.create("acme", "k", { name: "Acme", challenge, owners: [owner("a.testnet", key, "Acme", other)], networks: [] })).rejects.toMatchObject({ code: "invalid_proof" });
    const limited = fixture({ keyPermission: { FunctionCall: {} } });
    const fresh = (await limited.service.challenge("acme")).challenge;
    await expect(limited.service.create("acme", "k", { name: "Acme", challenge: fresh, owners: [owner("a.testnet", key, "Acme", fresh)], networks: [] })).rejects.toMatchObject({ code: "invalid_proof" });
  });

  it("uses a challenge once, in its own organization", async () => {
    const key = KeyPair.fromRandom("ed25519");
    const { service } = fixture();
    const { challenge } = await service.challenge("other");
    await expect(service.create("acme", "k", { name: "Acme", challenge, owners: [owner("a.testnet", key, "Acme", challenge)], networks: [] })).rejects.toMatchObject({ code: "invalid_challenge" });
    const mine = (await service.challenge("acme")).challenge;
    expect(await service.create("acme", "k", { name: "Acme", challenge: mine, owners: [owner("a.testnet", key, "Acme", mine)], networks: [] })).toMatchObject({ setup_action_id: null });
  });

  it("refuses a name already taken, a threshold above the owners, and wallets not offered", async () => {
    const key = KeyPair.fromRandom("ed25519");
    const taken = fixture({ makerError: Object.assign(new Error("taken"), { status: 409, code: "name_taken" }) });
    const c1 = (await taken.service.challenge("acme")).challenge;
    await expect(taken.service.create("acme", "k", { name: "Acme", challenge: c1, owners: [owner("a.testnet", key, "Acme", c1)], networks: [] })).rejects.toMatchObject({ status: 409, code: "name_taken" });
    const { service } = fixture();
    const c2 = (await service.challenge("acme")).challenge;
    await expect(service.create("acme", "k", { name: "Acme", challenge: c2, threshold: 2, owners: [owner("a.testnet", key, "Acme", c2)], networks: [] })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(service.create("acme", "k", { name: "Acme", challenge: c2, owners: [owner("a.testnet", key, "Acme", c2)], networks: ["polygon"] })).rejects.toMatchObject({ code: "network_unsupported" });
  });

  it("lets an organization hold several accounts", async () => {
    const key = KeyPair.fromRandom("ed25519");
    const { service, made } = fixture({ hasAccount: true });
    const c = (await service.challenge("acme")).challenge;
    expect(await service.create("acme", "k", { name: "Second", challenge: c, owners: [owner("a.testnet", key, "Second", c)], networks: [] })).toMatchObject({ id: "acc-new" });
    expect(made).toHaveLength(1);
  });

  it("asks for each wallet once; NEAR is the vault itself", () => {
    expect(walletCalls(["base", "eip155:84532", "near:testnet"], "testnet", [84532])).toEqual([{ method: "request_wallet", chainId: 84532 }]);
    expect(() => walletCalls(["dogecoin"], "testnet", [84532])).toThrow(ApiError);
  });
});

describe("an account becomes active", () => {
  const sound = {
    view: async <T,>(account: string, method: string): Promise<T> =>
      (method === "owner_id" ? "acme.dao.testnet" : method === "council" ? ["b.testnet", "a.testnet"] : { roles: [{ kind: { Group: ["a.testnet", "b.testnet"] } }] }) as T,
    accessKeys: async () => [],
    publishedVault: async () => true,
  };
  const row = { id: "acc-1", status: "wallet_pending", daoAccountId: "acme.dao.testnet", vaultAccountId: "acme.nomos.testnet" };
  const db = () => {
    const updates: unknown[] = [];
    return { updates, db: { treasury: { updateMany: async (input: unknown) => updates.push(input) } } as unknown as PrismaClient };
  };
  const wallet = [{ network: "eip155:84532", chain_id: 84532, address: "0x0000000000000000000000000000000000000001" }];

  it("once a wallet is derived and the vault is as it must be", async () => {
    const { db: store, updates } = db();
    expect(await apiAccountPromoter(store, sound)(row, wallet)).toBe("active");
    expect(updates).toHaveLength(1);
  });

  it("not before, nor with a key left, another owner, another council or code not published", async () => {
    const { db: store, updates } = db();
    expect(await apiAccountPromoter(store, sound)(row, [{ ...wallet[0]!, address: null }])).toBe("wallet_pending");
    expect(await apiAccountPromoter(store, { ...sound, accessKeys: async () => [{}] })(row, wallet)).toBe("wallet_pending");
    expect(await apiAccountPromoter(store, { ...sound, publishedVault: async () => false })(row, wallet)).toBe("wallet_pending");
    expect(await apiAccountPromoter(store, { ...sound, view: async <T,>(a: string, m: string) => (m === "council" ? ["x.testnet"] : await sound.view<T>(a, m)) as T })(row, wallet)).toBe("wallet_pending");
    expect(await apiAccountPromoter(store, { ...sound, view: async <T,>(a: string, m: string) => (m === "owner_id" ? "else.testnet" : await sound.view<T>(a, m)) as T })(row, wallet)).toBe("wallet_pending");
    expect(updates).toHaveLength(0);
  });

  it("a vault that is its own multisig: owned by itself, holding owners, with no key", async () => {
    const vault = "acme.nomos.testnet";
    const multisigRow = { ...row, daoAccountId: vault, vaultAccountId: vault };
    const own = { ...sound, view: async <T,>(_account: string, method: string): Promise<T> => (method === "owner_id" ? vault : method === "get_owners" ? { owners: ["ed25519:abc"], threshold: 1 } : null) as T };
    const { db: store, updates } = db();
    expect(await apiAccountPromoter(store, own)(multisigRow, wallet)).toBe("active");
    expect(await apiAccountPromoter(store, { ...own, view: async <T,>(a: string, m: string) => (m === "get_owners" ? null : await own.view<T>(a, m)) as T })(multisigRow, wallet)).toBe("wallet_pending");
    expect(await apiAccountPromoter(store, { ...own, view: async <T,>(a: string, m: string) => (m === "owner_id" ? "dao.testnet" : await own.view<T>(a, m)) as T })(multisigRow, wallet)).toBe("wallet_pending");
    expect(await apiAccountPromoter(store, { ...own, accessKeys: async () => [{}] })(multisigRow, wallet)).toBe("wallet_pending");
    expect(updates).toHaveLength(1);
  });
});

describe("owners that are not NEAR accounts", () => {
  it("creates an account owned by an EVM and a Solana wallet, each proved in its own form, once", async () => {
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const { evmSigner, solanaSigner, toBase58 } = await import("@euthyna/sdk/owner-actions");
    const { service, made } = fixture();
    const { challenge } = await service.challenge("acme");

    const evm = privateKeyToAccount(generatePrivateKey());
    const evmId = evmSigner(evm.address);
    const evmRequest = await service.creationRequest("acme", { name: "Acme", challenge, signer: evmId });
    expect(evmRequest.request.kind).toBe("typed_data");
    if (evmRequest.request.kind !== "typed_data") throw new Error("typed data");
    const typed = evmRequest.request.typed_data as Parameters<typeof evm.signTypedData>[0];
    const evmSignature = await evm.signTypedData(typed);

    const pair = generateKeyPairSync("ed25519");
    const solanaId = solanaSigner(toBase58(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32)));
    const solanaRequest = await service.creationRequest("acme", { name: "Acme", challenge, signer: solanaId });
    if (solanaRequest.request.kind !== "solana_message") throw new Error("solana text");
    const solanaSignature = sign(null, Buffer.from(solanaRequest.request.text, "utf8"), pair.privateKey).toString("base64");

    const input = {
      name: "Acme",
      challenge,
      owners: [
        { kind: "signer" as const, signer: evmId, signature: evmSignature },
        { kind: "signer" as const, signer: solanaId, signature: solanaSignature },
      ],
      networks: [],
    };
    await service.create("acme", "key-1", input);
    expect(made[0]).toMatchObject({ owners: [evmId, solanaId], keys: [evmId, solanaId], threshold: 2 });
    // The challenge is spent: the same proofs open nothing more.
    await expect(service.create("acme", "key-1", input)).rejects.toMatchObject({ code: "invalid_challenge" });
  });

  it("refuses a proof made for another account name or another challenge", async () => {
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const { evmSigner } = await import("@euthyna/sdk/owner-actions");
    const { service } = fixture();
    const first = await service.challenge("acme");
    const second = await service.challenge("acme");
    const evm = privateKeyToAccount(generatePrivateKey());
    const id = evmSigner(evm.address);
    const request = await service.creationRequest("acme", { name: "Other", challenge: first.challenge, signer: id });
    if (request.request.kind !== "typed_data") throw new Error("typed data");
    const signature = await evm.signTypedData(request.request.typed_data as Parameters<typeof evm.signTypedData>[0]);
    await expect(service.create("acme", "key-1", { name: "Acme", challenge: first.challenge, owners: [{ kind: "signer", signer: id, signature }], networks: [] }))
      .rejects.toMatchObject({ code: "invalid_proof" });
    const right = await service.creationRequest("acme", { name: "Acme", challenge: first.challenge, signer: id });
    if (right.request.kind !== "typed_data") throw new Error("typed data");
    const forFirst = await evm.signTypedData(right.request.typed_data as Parameters<typeof evm.signTypedData>[0]);
    await expect(service.create("acme", "key-1", { name: "Acme", challenge: second.challenge, owners: [{ kind: "signer", signer: id, signature: forFirst }], networks: [] }))
      .rejects.toMatchObject({ code: "invalid_proof" });
  });
});

describe("an account whose owners sign its setup once", () => {
  const kit = { id: "payments", profile: "payments", parameters: { budget: { amount: "100000000", period_seconds: 604_800 } } };

  it("takes one signature per owner as both the proof and the approval of the wallets and the kit's roles, and sends it once the vault exists", async () => {
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const { evmSigner, signRequest } = await import("@euthyna/sdk/owner-actions");
    const { service, made, actions, relayed } = fixture();
    const { challenge } = await service.challenge("acme");
    const evm = privateKeyToAccount(generatePrivateKey());
    const evmId = evmSigner(evm.address);
    const asked = await service.creationRequest("acme", { name: "Acme", challenge, signer: evmId, proof: "setup", networks: ["base", "solana"], kit });
    const action = asked.owner_action!;
    // What is signed is the vault's own challenge for its first owner action, bound to this creation.
    expect(action.vault).toBe("acme.nomos.testnet");
    expect(action.action_id).toBe(setupActionId(challenge));
    expect(asked.request).toEqual(signRequest(evmId, action.vault, toHex(ownerChallenge(action)).replace(/^0x/, ""), (asked.request as { typed_data: { message: { action: string } } }).typed_data.message.action));
    const calls = (action.action as { Calls: { calls: Array<{ method: string }> } }).Calls.calls.map((call) => call.method);
    expect(calls).toEqual(["request_wallet", "request_solana_wallet", "queue_rule_change", "queue_rule_change"]);
    expect(asked.summary).toMatch(/request its wallets, then apply the kit .* as payments/);
    // The wallet shows the vault's own text for the action (audit A-04), within what the vault reads.
    const { ownerActionText } = await import("@euthyna/sdk/owner-actions");
    const { text: _text, ...bare } = action;
    expect(action.text).toBe(ownerActionText(bare));
    expect((asked.request as { typed_data: { message: { action: string } } }).typed_data.message.action).toBe(action.text);
    expect(new TextEncoder().encode(action.text).length).toBeLessThanOrEqual(16_384);

    const signature = await evm.signTypedData((asked.request as { typed_data: Parameters<typeof evm.signTypedData>[0] }).typed_data);
    const account = await service.create("acme", "key-1", { name: "Acme", challenge, owners: [{ kind: "signer", signer: evmId, signature }], networks: ["base", "solana"], proof: "setup", kit });
    expect(account).toMatchObject({ setup_action_id: "act-setup" });
    expect(made[0]).toMatchObject({ owners: [evmId], threshold: 1 });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "account.setup", signed: { action_id: action.action_id, expires_at_ns: action.expires_at_ns, action: action.action, approvals: [{ public_key: evmId }] } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(relayed).toEqual(["act-setup"]);
  });

  it("refuses a setup signed for other roles, other networks or another challenge", async () => {
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const { evmSigner } = await import("@euthyna/sdk/owner-actions");
    const { service, made } = fixture();
    const first = await service.challenge("acme");
    const second = await service.challenge("acme");
    const evm = privateKeyToAccount(generatePrivateKey());
    const id = evmSigner(evm.address);
    const asked = await service.creationRequest("acme", { name: "Acme", challenge: first.challenge, signer: id, proof: "setup", networks: ["base"], kit });
    const signature = await evm.signTypedData((asked.request as { typed_data: Parameters<typeof evm.signTypedData>[0] }).typed_data);
    const owners = [{ kind: "signer" as const, signer: id, signature }];
    const otherKit = { ...kit, parameters: { budget: { amount: "999000000", period_seconds: 604_800 } } };
    for (const input of [
      { name: "Acme", challenge: first.challenge, owners, networks: ["base"], proof: "setup" as const, kit: otherKit },
      { name: "Acme", challenge: first.challenge, owners, networks: ["base", "solana"], proof: "setup" as const, kit },
      { name: "Acme", challenge: first.challenge, owners, networks: ["base"], proof: "setup" as const },
      { name: "Acme", challenge: second.challenge, owners, networks: ["base"], proof: "setup" as const, kit },
    ]) {
      await expect(service.create("acme", "key-1", input)).rejects.toMatchObject({ code: "invalid_proof" });
    }
    expect(made).toHaveLength(0);
    // A kit is only ever part of a signed setup.
    await expect(service.creationRequest("acme", { name: "Acme", challenge: first.challenge, signer: id, kit })).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("lets a NEAR wallet sign the setup with the key it holds, still checked as a full-access key", async () => {
    const key = KeyPair.fromRandom("ed25519");
    const { service, actions } = fixture();
    const { challenge } = await service.challenge("acme");
    const asked = await service.creationRequest("acme", { name: "Acme", challenge, signer: "alice.testnet", proof: "setup", networks: ["base"] });
    if (asked.request.kind !== "message") throw new Error("NEP-413");
    const { message, recipient, nonce } = asked.request;
    expect(recipient).toBe("acme.nomos.testnet");
    const nep413 = (signer: KeyPair) => Buffer.from(signer.sign(createHash("sha256").update(serializeNep413({ message, recipient, nonce: Buffer.from(nonce, "base64") })).digest()).signature).toString("base64");
    const proof = { kind: "wallet" as const, address: "alice.testnet", public_key: key.getPublicKey().toString(), signature: nep413(key) };
    await service.create("acme", "k", { name: "Acme", challenge, owners: [proof], networks: ["base"], proof: "setup" });
    expect(actions[0]).toMatchObject({ kind: "account.setup", signed: { approvals: [{ public_key: key.getPublicKey().toString() }] } });

    const limited = fixture({ keyPermission: { FunctionCall: {} } });
    const fresh = (await limited.service.challenge("acme")).challenge;
    const again = await limited.service.creationRequest("acme", { name: "Acme", challenge: fresh, signer: "alice.testnet", proof: "setup", networks: ["base"] });
    if (again.request.kind !== "message") throw new Error("NEP-413");
    const signed = Buffer.from(key.sign(createHash("sha256").update(serializeNep413({ message: again.request.message, recipient: again.request.recipient, nonce: Buffer.from(again.request.nonce, "base64") })).digest()).signature).toString("base64");
    await expect(limited.service.create("acme", "k", { name: "Acme", challenge: fresh, owners: [{ ...proof, signature: signed }], networks: ["base"], proof: "setup" })).rejects.toMatchObject({ code: "invalid_proof" });
  });
});

describe("sponsored account creation is bounded (threat model, DoS)", () => {
  it("refuses a challenge past an organization's accounts of the day, and past everyone's", async () => {
    const now = new Date();
    const recent = new Date(now.getTime() - 3_600_000);
    const old = new Date(now.getTime() - 2 * 86_400_000);
    const mine = fixture({ limits: { perOrganizationPerDay: 2, perDay: 10 }, used: [{ organizationId: "acme", usedAt: recent }, { organizationId: "acme", usedAt: recent }, { organizationId: "acme", usedAt: old }] });
    await expect(mine.service.challenge("acme")).rejects.toMatchObject({ status: 429 });
    await expect(mine.service.challenge("other")).resolves.toHaveProperty("challenge");
    const everyone = fixture({ limits: { perOrganizationPerDay: 2, perDay: 2 }, used: [{ organizationId: "a", usedAt: recent }, { organizationId: "b", usedAt: recent }] });
    await expect(everyone.service.challenge("acme")).rejects.toMatchObject({ status: 429 });
  });

  it("gives an organization its agreed number of accounts a day, outside the total", async () => {
    const recent = new Date(Date.now() - 3_600_000);
    const used = [{ organizationId: "join", usedAt: recent }, { organizationId: "join", usedAt: recent }, { organizationId: "join", usedAt: recent }];
    // Past the default (2) and past everyone's total (3): its own number (4) is what counts.
    const agreed = fixture({ limits: { perOrganizationPerDay: 2, perDay: 3, organizations: { join: 4 } }, used });
    await expect(agreed.service.challenge("join")).resolves.toHaveProperty("challenge");
    await expect(agreed.service.challenge("acme")).rejects.toMatchObject({ status: 429 });
    const full = fixture({ limits: { perOrganizationPerDay: 2, perDay: 3, organizations: { join: 3 } }, used });
    await expect(full.service.challenge("join")).rejects.toMatchObject({ status: 429 });
  });
});
