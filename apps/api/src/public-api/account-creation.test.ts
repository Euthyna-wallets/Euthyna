import { createHash } from "node:crypto";

import type { PrismaClient } from "@euthyna/db";
import { serializeNep413 } from "@near-wallet-selector/core";
import { KeyPair } from "near-api-js";
import { describe, expect, it } from "vitest";

import { AccountCreation, apiAccountPromoter, creationMessage, walletCalls, type AccountMaker } from "./account-creation.js";
import type { AccountDirectory } from "./accounts.js";
import { ApiError } from "./errors.js";
import { OWNER_PROOF_RECIPIENT } from "./owner-actions.js";

function fixture(options: { hasAccount?: boolean | string; keyPermission?: unknown; makerError?: Error } = {}) {
  const challenges = new Map<string, { id: string; organizationId: string; expiresAt: Date; usedAt: Date | null }>();
  const treasuries: { id: string; organizationId: string; status: string }[] = options.hasAccount ? [{ id: "acc-0", organizationId: "acme", status: typeof options.hasAccount === "string" ? options.hasAccount : "active" }] : [];
  const db = {
    treasury: {
      findFirst: async ({ where }: { where: { organizationId: string } }) => treasuries.find((row) => row.organizationId === where.organizationId) ?? null,
      findFirstOrThrow: async ({ where }: { where: { organizationId: string } }) => treasuries.find((row) => row.organizationId === where.organizationId)!,
    },
    creationChallenge: {
      create: async ({ data }: { data: { id: string; organizationId: string; expiresAt: Date } }) => challenges.set(data.id, { ...data, usedAt: null }),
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
  const actions: { calls: unknown[] }[] = [];
  const service = new AccountCreation(
    db,
    maker,
    { accessKey: async () => ({ permission: options.keyPermission ?? "FullAccess" }) },
    accounts,
    { prepare: async (input) => { actions.push(input); return "act-wallets"; } },
    "testnet",
  );
  return { service, made, actions };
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
    const evmRequest = service.creationRequest({ name: "Acme", challenge, signer: evmId });
    expect(evmRequest.request.kind).toBe("typed_data");
    if (evmRequest.request.kind !== "typed_data") throw new Error("typed data");
    const typed = evmRequest.request.typed_data as Parameters<typeof evm.signTypedData>[0];
    const evmSignature = await evm.signTypedData(typed);

    const pair = generateKeyPairSync("ed25519");
    const solanaId = solanaSigner(toBase58(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32)));
    const solanaRequest = service.creationRequest({ name: "Acme", challenge, signer: solanaId });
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
    const request = service.creationRequest({ name: "Other", challenge: first.challenge, signer: id });
    if (request.request.kind !== "typed_data") throw new Error("typed data");
    const signature = await evm.signTypedData(request.request.typed_data as Parameters<typeof evm.signTypedData>[0]);
    await expect(service.create("acme", "key-1", { name: "Acme", challenge: first.challenge, owners: [{ kind: "signer", signer: id, signature }], networks: [] }))
      .rejects.toMatchObject({ code: "invalid_proof" });
    const right = service.creationRequest({ name: "Acme", challenge: first.challenge, signer: id });
    if (right.request.kind !== "typed_data") throw new Error("typed data");
    const forFirst = await evm.signTypedData(right.request.typed_data as Parameters<typeof evm.signTypedData>[0]);
    await expect(service.create("acme", "key-1", { name: "Acme", challenge: second.challenge, owners: [{ kind: "signer", signer: id, signature: forFirst }], networks: [] }))
      .rejects.toMatchObject({ code: "invalid_proof" });
  });
});
