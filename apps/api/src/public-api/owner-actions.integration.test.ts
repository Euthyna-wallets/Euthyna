/**
 * Owner actions on a local NEAR sandbox: a real Sputnik DAO (the testnet
 * factory's 2.3.1 build) owning a real vault. Two owners sign NEP-366
 * delegates, Euthyna checks and relays them, the DAO runs the proposal, the
 * vault queues the role, and once its delay passes the role reads back as it
 * was written.
 *
 *   NEAR_SANDBOX_RPC=http://127.0.0.1:3030 NEAR_SANDBOX_KEY_FILE=<home>/validator_key.json pnpm vitest run src/public-api/owner-actions.integration
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import type { PrismaClient } from "@euthyna/db";
import { serializeNep413 } from "@near-wallet-selector/core";
import { KeyPair, keyStores, Near, transactions } from "near-api-js";
import { describe, expect, it } from "vitest";

import { chequeChain } from "../market/near-market.js";
import { relayAction } from "../market/cheque.js";
import { ApiError } from "./errors.js";
import { checkOwnerPayload, checkSignRequest, type MultisigAction, evmSignature, evmSigner, ownerChallenge, passkeyApproval, passkeySigner, signerProofChallenge, solanaApprovalMessage, solanaSigner, toBase58, type Approval, type SignRequest } from "@euthyna/sdk/owner-actions";
import { generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { kitChanges, profileRoles } from "./kits.js";
import { setupAction } from "./account-creation.js";
import { grantChanges, multisigProofMessage, OwnerActions, ownerProofMessage, OWNER_PROOF_RECIPIENT, roleChanges, roleWriteSchema, type ActionCall, type ActionView, type OwnerChain } from "./owner-actions.js";
import { candidates, executedChanges, readRole } from "./roles.js";

/** This DAO-owned account's payloads are all delegates. */
type Delegate = Extract<ActionView["payloads"][number], { kind: "delegate" }>;
const delegates = (action: ActionView) => action.payloads as Delegate[];

const rpcUrl = process.env.NEAR_SANDBOX_RPC;
const keyFile = process.env.NEAR_SANDBOX_KEY_FILE;
const nearRequire = createRequire(createRequire(import.meta.url).resolve("near-api-js"));
const t = nearRequire("@near-js/transactions") as {
  buildDelegateAction(input: unknown): unknown;
  signDelegateAction(input: unknown): Promise<{ signedDelegateAction: unknown }>;
  encodeSignedDelegate(value: unknown): Uint8Array;
};
const res = (name: string) => readFileSync(resolve(import.meta.dirname, "../../../../contracts/res", name));
const NEAR = 10n ** 24n;
const BOND = NEAR / 10n;

/** Just the tables the service touches, in memory. */
function memoryDb(treasury: { id: string; organizationId: string; daoAccountId: string; vaultAccountId: string }, agentRows: { nearPublicKey: string; nearSealedPublicKey: string | null }[] = []) {
  const actions = new Map<string, Record<string, unknown>>();
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === "OR") return (value as Record<string, unknown>[]).some((option) => matches(row, option));
      if (value && typeof value === "object" && "lt" in (value as object)) return row[key] instanceof Date && (row[key] as Date) < (value as { lt: Date }).lt;
      if (value && typeof value === "object" && "equals" in (value as object)) return JSON.stringify(row[key]) === JSON.stringify((value as { equals: unknown }).equals);
      return row[key] === value;
    });
  return {
    treasury: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => (matches(treasury, where) ? treasury : null),
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(treasury, data),
    },
    agent: { findFirst: async () => null, findMany: async () => agentRows },
    ownerAction: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: randomUUID(), proposalId: null, proposingSince: null, transactions: [], failure: null, createdAt: new Date(), ...data };
        actions.set(row.id, row);
        return row;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => [...actions.values()].find((row) => matches(row, where)) ?? null,
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const rows = [...actions.values()].filter((row) => matches(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = actions.get(where.id)!;
        const { transactions: pushed, ...rest } = data as { transactions?: { push: string } };
        Object.assign(row, rest);
        if (pushed) row.transactions = [...(row.transactions as string[]), pushed.push];
        return row;
      },
    },
  } as unknown as PrismaClient;
}

describe.skipIf(!rpcUrl || !keyFile)("owner actions on a NEAR sandbox", () => {
  it("relays the owners' signed delegates and the vault takes the role", async () => {
    const validator = JSON.parse(readFileSync(keyFile!, "utf8")) as { account_id: string; secret_key?: string; private_key?: string };
    const root = validator.account_id;
    const rootKey = KeyPair.fromString((validator.secret_key ?? validator.private_key) as `ed25519:${string}`);
    const tag = Date.now().toString(36);
    const ids = { dao: `dao-${tag}.${root}`, vault: `vault-${tag}.${root}`, mpc: `mpc-${tag}.${root}`, alice: `alice-${tag}.${root}`, bob: `bob-${tag}.${root}`, carol: `carol-${tag}.${root}`, agent: `agent-${tag}.${root}`, relayer: `relayer-${tag}.${root}` };
    const keys = { alice: KeyPair.fromRandom("ed25519"), bob: KeyPair.fromRandom("ed25519"), carol: KeyPair.fromRandom("ed25519"), relayer: KeyPair.fromRandom("ed25519") };
    const keyStore = new keyStores.InMemoryKeyStore();
    for (const id of [root, ids.dao, ids.vault, ids.mpc]) await keyStore.setKey("sandbox", id, rootKey);
    await keyStore.setKey("sandbox", ids.relayer, keys.relayer);
    const near = new Near({ networkId: "sandbox", nodeUrl: rpcUrl!, keyStore });
    const admin = await near.account(root);

    await admin.createAccount(ids.alice, keys.alice.getPublicKey(), NEAR);
    await admin.createAccount(ids.bob, keys.bob.getPublicKey(), NEAR);
    await admin.createAccount(ids.relayer, keys.relayer.getPublicKey(), 10n * NEAR);
    await admin.createAccount(ids.carol, keys.carol.getPublicKey(), NEAR);
    await admin.createAccount(ids.agent, KeyPair.fromRandom("ed25519").getPublicKey(), NEAR);
    for (const [id, wasm] of [[ids.dao, "sputnikdao2-testnet-3.31-AA4nA45v.wasm"], [ids.vault, "vault.wasm"], [ids.mpc, "mock_mpc.wasm"]] as const) {
      await admin.createAccount(id, rootKey.getPublicKey(), 20n * NEAR);
      await (await near.account(id)).deployContract(res(wasm));
    }
    await (await near.account(ids.dao)).functionCall({
      contractId: ids.dao, methodName: "new", gas: 300_000_000_000_000n,
      args: {
        config: { name: "acme", purpose: "owners", metadata: "" },
        policy: {
          roles: [{ name: "council", kind: { Group: [ids.alice, ids.bob] }, permissions: ["*:AddProposal", "*:VoteApprove", "*:VoteReject", "*:VoteRemove", "*:Finalize"], vote_policy: {} }],
          default_vote_policy: { weight_kind: "RoleWeight", quorum: "0", threshold: "2" },
          proposal_bond: BOND.toString(), proposal_period: (7n * 86_400n * 10n ** 9n).toString(),
          bounty_bond: BOND.toString(), bounty_forgiveness_period: (86_400n * 10n ** 9n).toString(),
        },
      },
    });
    await (await near.account(ids.mpc)).functionCall({
      contractId: ids.mpc, methodName: "new",
      args: { public_key: "secp256k1:4No43FuGUrLugkr3DYjSa7ieGvmBvLC674qyaPtpEhW96kxmr2DRgHKJbUZv7dstGJEeHAvc5sTcsiQbuFs7APHN" },
    });
    await (await near.account(ids.vault)).functionCall({
      contractId: ids.vault, methodName: "new", gas: 100_000_000_000_000n,
      args: {
        client_id: "acme", owner_id: ids.dao, mpc_contract_id: ids.mpc, policy_version: 1, registry_version: 1,
        operation_ttl_ns: 120_000_000_000, rule_delay_ns: 2_000_000_000, rule_expiration_ns: 600_000_000_000, council: [ids.alice],
      },
    });
    await new Promise((done) => setTimeout(done, 3_000));

    const rpc = async <T>(method: string, params: unknown): Promise<T> => {
      const response = await fetch(rpcUrl!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const body = await response.json() as { result?: T; error?: unknown };
      if (body.error) throw new Error(JSON.stringify(body.error));
      return body.result as T;
    };
    const reads = chequeChain(rpc);
    const relayer = await near.account(ids.relayer);
    const chain: OwnerChain = {
      async view<T>(account: string, method: string, args: Record<string, unknown>, finality: "final" | "optimistic" = "final") {
        const result = await rpc<{ result?: number[]; error?: string }>("query", { request_type: "call_function", finality, account_id: account, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") });
        if (!result.result) throw new Error(`${account}.${method}: ${result.error}`);
        return JSON.parse(Buffer.from(result.result).toString("utf8")) as T;
      },
      accessKey: (account, key) => reads.accessKey(account, key),
      blockHeight: () => reads.blockHeight(),
      async relay(senderId, signedDelegate) {
        const outcome = await relayer.signAndSendTransaction({ receiverId: senderId, actions: [relayAction(signedDelegate)] });
        const failed = [outcome.status, ...outcome.receipts_outcome.map((receipt: { outcome: { status: unknown } }) => receipt.outcome.status)]
          .find((status) => status && typeof status === "object" && "Failure" in (status as object));
        return { hash: outcome.transaction.hash, failure: failed ? JSON.stringify(failed).slice(0, 200) : null };
      },
      act: async () => { throw new Error("this account is its DAO's"); },
      call: async () => { throw new Error("no guardian here"); },
      emailRecovery: null,
    };
    const treasury = { id: "acc-1", organizationId: "acme", daoAccountId: ids.dao, vaultAccountId: ids.vault };
    const woken: string[] = [];
    const service = new OwnerActions(memoryDb(treasury), chain, () => new Date(), (vault) => woken.push(vault));
    const sign = async (owner: string, key: KeyPair, calls: ActionCall[], receiver = ids.dao) => {
      const access = await reads.accessKey(owner, key.getPublicKey().toString());
      const delegateAction = t.buildDelegateAction({
        actions: calls.map((call) => transactions.functionCall(call.method_name, call.args as object, BigInt(call.gas), BigInt(call.deposit))),
        maxBlockHeight: (await reads.blockHeight()) + 600n, nonce: access!.nonce + 1n, publicKey: key.getPublicKey(), receiverId: receiver, senderId: owner,
      });
      const { signedDelegateAction } = await t.signDelegateAction({ delegateAction, signer: { sign: async (message: Uint8Array) => key.sign(createHash("sha256").update(message).digest()).signature } });
      return Buffer.from(t.encodeSignedDelegate(signedDelegateAction)).toString("base64");
    };

    const role = roleWriteSchema.parse({
      evm: [{
        network: "eip155:84532",
        target: "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
        function: "0xa9059cbb",
        conditions: [
          { parent: 0, paramType: 5, operator: 5, compValue: "0x" },
          { parent: 0, paramType: 1, operator: 0, compValue: "0x" },
          { parent: 0, paramType: 1, operator: 28, compValue: `0x${"ab".repeat(32)}` },
        ],
      }],
      evm_fees: { gas_limit: "200000", max_fee_per_gas: "20000000000", max_priority_fee_per_gas: "5000000000", max_total_fee: "4000000000000000" },
      allowances: [{ key: `0x${"ab".repeat(32)}`, balance: "1000000", refill: "1000000", max_refill: "1000000", period_seconds: 86_400 }],
    });
    const created = (await service.create({ organizationId: "acme", accountId: "acc-1", kind: "role.put", summary: "Set the role payments", changes: roleChanges("payments", role), keyId: "k" }))!;
    expect(created).toMatchObject({ status: "awaiting_signatures", threshold: 2, proposal_id: null, multisig: ids.dao });
    expect(delegates(created).map((payload) => payload.owner_id).sort()).toEqual([ids.alice, ids.bob].sort());
    const aliceCalls = delegates(created).find((payload) => payload.owner_id === ids.alice)!.actions;
    expect(aliceCalls.map((call) => call.method_name)).toEqual(["add_proposal", "act_proposal"]);
    expect(aliceCalls[0]!.deposit).toBe(BOND.toString());

    // A delegate that says anything else is refused before anything is paid.
    const tampered = aliceCalls.map((call, index) => (index === 0 ? { ...call, deposit: "0" } : call));
    await expect(service.sign("acme", created.id, ids.alice, await sign(ids.alice, keys.alice, tampered))).rejects.toMatchObject({ status: 400, code: "invalid_signature" });
    // Bob's key cannot sign for Alice.
    await expect(service.sign("acme", created.id, ids.alice, await sign(ids.bob, keys.bob, aliceCalls))).rejects.toBeInstanceOf(ApiError);

    // Alice proposes and votes.
    const proposed = (await service.sign("acme", created.id, ids.alice, await sign(ids.alice, keys.alice, aliceCalls)))!;
    expect(proposed.proposal_id).toBe(0);
    expect(proposed.status).toBe("awaiting_signatures");
    expect(proposed.signatures).toEqual([{ owner_id: ids.alice, at: null }]);
    expect(proposed.payloads).toHaveLength(1);
    const bobCalls = delegates(proposed)[0]!.actions;
    expect(bobCalls.map((call) => call.method_name)).toEqual(["act_proposal"]);
    // Alice cannot sign twice; Bob's stale "propose" payload is refused.
    await expect(service.sign("acme", created.id, ids.alice, await sign(ids.alice, keys.alice, bobCalls))).rejects.toMatchObject({ code: "not_an_owner" });
    await expect(service.sign("acme", created.id, ids.bob, await sign(ids.bob, keys.bob, aliceCalls))).rejects.toMatchObject({ code: "invalid_signature" });

    // Bob's vote decides: the DAO runs the proposal, the vault queues the role.
    await new Promise((done) => setTimeout(done, 1_500));
    const decided = (await service.sign("acme", created.id, ids.bob, await sign(ids.bob, keys.bob, bobCalls)))!;
    await new Promise((done) => setTimeout(done, 2_500));
    const executed = (await service.get("acme", created.id))!;
    expect(executed.status).toBe("executed");
    expect(executed.signatures.map((signature) => signature.owner_id).sort()).toEqual([ids.alice, ids.bob].sort());
    expect(executed.rule_change?.state).toBe("queued");
    expect(decided.transactions).toHaveLength(2);
    // Each relayed signature wakes the job that applies the vault's queued changes when due.
    expect(woken).toEqual([ids.vault, ids.vault]);

    // After the rule delay anyone may apply the changes; then the role reads back as written.
    await new Promise((done) => setTimeout(done, 3_000));
    const queued = await chain.view<{ queue_id: number[]; state: string }[]>(ids.vault, "list_rule_changes", { before: null, limit: 50 });
    for (const rule of queued.filter((entry) => entry.state === "Queued").reverse()) {
      await relayer.functionCall({ contractId: ids.vault, methodName: "execute_rule_change", args: { queue_id: rule.queue_id }, gas: 100_000_000_000_000n });
    }
    await new Promise((done) => setTimeout(done, 2_500));
    const view = <T,>(account: string, method: string, args: Record<string, unknown>) => chain.view<T>(account, method, args);
    const names = candidates(await executedChanges(view, ids.vault));
    const read = await readRole(view, ids.vault, "payments", names.get("payments") ?? []);
    expect(read).toMatchObject({
      name: "payments",
      enabled: true,
      evm: [{ network: "eip155:84532", target: "0x036cbd53842c5426634e7929541ec2318f3dcf7e", function: "0xa9059cbb", allow_value: false }],
      evm_fees: role.evm_fees,
      allowances: [{ key: `0x${"ab".repeat(32)}`, balance: "1000000", refill: "1000000", max_refill: "1000000", period_seconds: 86_400, reserved: "0" }],
    });
    expect(read?.evm[0]?.conditions).toEqual(role.evm[0]!.conditions);
    // A closed action takes no more signatures.
    await expect(service.sign("acme", created.id, ids.bob, await sign(ids.bob, keys.bob, bobCalls))).rejects.toMatchObject({ code: "action_closed" });

    // --- The owners themselves ---
    const settle = () => new Promise((done) => setTimeout(done, 2_500));
    /** Every owner in `signers` signs what the action asks of it, in turn, until the DAO decides. */
    const decide = async (action: ActionView, signers: [string, KeyPair][]) => {
      let current = action;
      for (const [owner, key] of signers) {
        const payload = delegates(current).find((item) => item.owner_id === owner)!;
        current = (await service.sign("acme", action.id, owner, await sign(owner, key, payload.actions, payload.receiver_id)))!;
        await settle();
        current = (await service.get("acme", action.id))!;
      }
      return current;
    };
    const base = { organizationId: "acme", accountId: "acc-1", keyId: "k" };
    expect(await service.ownersOf("acme", "acc-1")).toEqual({
      multisig: ids.dao,
      threshold: 2,
      owners: [ids.alice, ids.bob].sort().map((id) => ({ id, kind: "wallet", label: id, address: id })),
    });

    // Carol proves she holds her account (NEP-413, full-access key); a proof for another account is refused.
    const nonce = Buffer.alloc(32, 7);
    const proof = (message: string) => keys.carol.sign(createHash("sha256").update(serializeNep413({ message, recipient: OWNER_PROOF_RECIPIENT, nonce })).digest());
    const carolProof = { owner: ids.carol, publicKey: keys.carol.getPublicKey().toString(), nonce: nonce.toString("base64") };
    await expect(service.addOwner({ ...base, ...carolProof, signature: Buffer.from(proof(ownerProofMessage(ids.carol, "acc-other")).signature).toString("base64") }))
      .rejects.toMatchObject({ code: "invalid_proof" });
    const addCarol = (await service.addOwner({ ...base, ...carolProof, signature: Buffer.from(proof(ownerProofMessage(ids.carol, "acc-1")).signature).toString("base64") }))!;
    expect((await decide(addCarol, [[ids.alice, keys.alice], [ids.bob, keys.bob]])).status).toBe("executed");
    expect((await service.ownersOf("acme", "acc-1"))!.owners.map((owner) => owner.id)).toEqual([ids.alice, ids.bob, ids.carol].sort());

    // The threshold: never above the owners, then one owner decides.
    await expect(service.setThreshold({ ...base, threshold: 4 })).rejects.toMatchObject({ code: "threshold_too_high" });
    const one = (await service.setThreshold({ ...base, threshold: 1 }))!;
    expect((await decide(one, [[ids.alice, keys.alice], [ids.carol, keys.carol]])).status).toBe("executed");
    expect((await service.ownersOf("acme", "acc-1"))!.threshold).toBe(1);

    // Carol leaves, decided by Alice alone.
    const removeCarol = (await service.removeOwner({ ...base, owner: ids.carol }))!;
    expect((await decide(removeCarol, [[ids.alice, keys.alice]])).status).toBe("executed");
    expect((await service.ownersOf("acme", "acc-1"))!.owners.map((owner) => owner.id)).toEqual([ids.alice, ids.bob].sort());

    // An agent gets the role, then the vault's council suspends it at once.
    const grant = (await service.create({ ...base, kind: "membership.grant", summary: "Give the agent payments", changes: grantChanges("payments", ids.agent, { starts_at: null, ends_at: null, max_uses: null }) }))!;
    expect((await decide(grant, [[ids.alice, keys.alice]])).status).toBe("executed");
    await new Promise((done) => setTimeout(done, 3_000));
    for (const rule of (await chain.view<{ queue_id: number[]; state: string }[]>(ids.vault, "list_rule_changes", { before: null, limit: 50 })).filter((entry) => entry.state === "Queued").reverse()) {
      await relayer.functionCall({ contractId: ids.vault, methodName: "execute_rule_change", args: { queue_id: rule.queue_id }, gas: 100_000_000_000_000n });
    }
    await settle();
    expect(await chain.view(ids.vault, "get_membership", { role: "payments", member: ids.agent })).toMatchObject({ active: true });
    const suspension = (await service.suspend({ ...base, member: ids.agent }))!;
    expect(suspension).toMatchObject({ kind: "agent.suspend", threshold: 1, multisig: ids.dao, status: "awaiting_signatures" });
    // Only the vault's council signs a suspension (Alice); Bob is an owner, not on the council.
    expect(delegates(suspension).map((payload) => payload.owner_id)).toEqual([ids.alice]);
    expect(delegates(suspension)[0]!.actions).toEqual([{ method_name: "suspend_member", args: { role: "payments", member: ids.agent }, gas: "20000000000000", deposit: "0" }]);
    await expect(service.sign("acme", suspension.id, ids.bob, await sign(ids.bob, keys.bob, delegates(suspension)[0]!.actions, ids.vault))).rejects.toMatchObject({ code: "not_an_owner" });
    const suspended = await decide(suspension, [[ids.alice, keys.alice]]);
    expect(suspended.status).toBe("executed");
    expect(await chain.view(ids.vault, "get_membership", { role: "payments", member: ids.agent }, "optimistic")).toMatchObject({ active: false });
    await expect(service.suspend({ ...base, member: ids.agent })).rejects.toMatchObject({ code: "nothing_to_suspend" });

    // Kits: the largest of each fits in one action, and the vault takes every change.
    const payments = kitChanges("payments", "ops", {
      budget: { amount: "5000000", period_seconds: 86_400 },
      payees: [{ address: "0x000000000000000000000000000000000000dEaD", label: "Supplier" }],
      solana_recipients: [{ address: "3pDuzjXdq67CFqYLFTKtef8EFSRiGnkPQPb4TtVLyDMU", label: "Payroll" }],
    }, "testnet");
    const defi = kitChanges("defi", "desk", { swap: { budget: { amount: "5000000", period_seconds: 86_400 } }, wrap: { budget: { amount: "10000000000000000", period_seconds: 86_400 } }, yield: { budget: { amount: "10000000000000000", period_seconds: 86_400 } } }, "testnet");
    for (const kit of [payments, defi]) {
      const applied = (await service.create({ ...base, kind: "kit.apply", summary: `Apply ${kit.name}`, changes: kit.changes }))!;
      expect((await decide(applied, [[ids.alice, keys.alice]])).status).toBe("executed");
    }
    // Queued, the kit's roles are already the account's: a profile can be granted before the delay.
    const live = (await service.roleNames("acme", "acc-1"))!;
    expect(profileRoles("ops", live)).toEqual(["ops-base", "ops-solana"]);
    expect(profileRoles("desk", live)).toEqual(["desk-swap", "desk-wrap", "desk-yield"]);
    const profile = (await service.create({ ...base, kind: "membership.grant", summary: "Give the agent ops", changes: profileRoles("ops", live).flatMap((role) => grantChanges(role, ids.agent, { starts_at: null, ends_at: null, max_uses: null })) }))!;
    expect((await decide(profile, [[ids.alice, keys.alice]])).status).toBe("executed");
    await new Promise((done) => setTimeout(done, 3_000));
    for (const rule of (await chain.view<{ queue_id: number[]; state: string }[]>(ids.vault, "list_rule_changes", { before: null, limit: 50 })).filter((entry) => entry.state === "Queued").reverse()) {
      await relayer.functionCall({ contractId: ids.vault, methodName: "execute_rule_change", args: { queue_id: rule.queue_id }, gas: 100_000_000_000_000n });
    }
    await settle();
    const after = candidates(await executedChanges(view, ids.vault));
    for (const role of [...payments.roles, ...defi.roles]) expect(await readRole(view, ids.vault, role, after.get(role) ?? [])).toMatchObject({ name: role, enabled: true });
    expect((await readRole(view, ids.vault, "ops-solana", after.get("ops-solana") ?? []))?.solana).toHaveLength(1);
    expect(await chain.view(ids.vault, "get_membership", { role: "ops-base", member: ids.agent })).toMatchObject({ active: true });
    expect(await chain.view(ids.vault, "get_membership", { role: "ops-solana", member: ids.agent })).toMatchObject({ active: true });
    expect(await service.payees("acme", "acc-1")).toEqual([{ address: "0x000000000000000000000000000000000000dEaD", label: "Supplier" }]);

    // The DAO hands the vault over: each owner proves its key, one DAO action, then the vault is the multisig.
    const proofOf = (owner: string, key: KeyPair) => {
      const nonce = randomBytes(32);
      const signature = Buffer.from(key.sign(createHash("sha256").update(serializeNep413({ message: multisigProofMessage(owner, "acc-1"), recipient: OWNER_PROOF_RECIPIENT, nonce })).digest()).signature).toString("base64");
      return { address: owner, publicKey: key.getPublicKey().toString(), signature, nonce: nonce.toString("base64") };
    };
    await expect(service.moveToMultisig({ ...base, owners: [proofOf(ids.alice, keys.alice)] })).rejects.toMatchObject({ code: "owners_required" });
    const move = (await service.moveToMultisig({ ...base, owners: [proofOf(ids.alice, keys.alice), proofOf(ids.bob, keys.bob)], threshold: 2 }))!;
    expect(move.stage).toBe("adopt");
    expect((await decide(move.action!, [[ids.alice, keys.alice]])).status).toBe("executed");
    expect(await chain.view(ids.vault, "owner_id", {}, "optimistic")).toBe(ids.vault);
    expect(await chain.view(ids.vault, "get_owners", {}, "optimistic")).toEqual({ owners: [keys.alice.getPublicKey().toString(), keys.bob.getPublicKey().toString()], threshold: 2 });
    // The account is the vault's multisig now: its owners are the keys.
    expect(await service.ownersOf("acme", "acc-1")).toMatchObject({ multisig: ids.vault, threshold: 2 });
    await expect(service.moveToMultisig(base)).rejects.toMatchObject({ code: "already_a_multisig" });
  }, 600_000);

  it("runs the owners' actions on a vault that is its own multisig: one transaction, no DAO", async () => {
    const validator = JSON.parse(readFileSync(keyFile!, "utf8")) as { account_id: string; secret_key?: string; private_key?: string };
    const root = validator.account_id;
    const rootKey = KeyPair.fromString((validator.secret_key ?? validator.private_key) as `ed25519:${string}`);
    const tag = `m${Date.now().toString(36)}`;
    const ids = { vault: `vault-${tag}.${root}`, mpc: `mpc-${tag}.${root}`, alice: `alice-${tag}.${root}`, bob: `bob-${tag}.${root}`, carol: `carol-${tag}.${root}`, relayer: `relayer-${tag}.${root}` };
    const keys = { alice: KeyPair.fromRandom("ed25519"), bob: KeyPair.fromRandom("ed25519"), carol: KeyPair.fromRandom("ed25519"), outsider: KeyPair.fromRandom("ed25519"), relayer: KeyPair.fromRandom("ed25519") };
    const pk = (key: KeyPair) => key.getPublicKey().toString();
    const keyStore = new keyStores.InMemoryKeyStore();
    for (const id of [root, ids.vault, ids.mpc]) await keyStore.setKey("sandbox", id, rootKey);
    await keyStore.setKey("sandbox", ids.relayer, keys.relayer);
    const near = new Near({ networkId: "sandbox", nodeUrl: rpcUrl!, keyStore });
    const admin = await near.account(root);
    await admin.createAccount(ids.relayer, keys.relayer.getPublicKey(), 10n * NEAR);
    await admin.createAccount(ids.carol, keys.carol.getPublicKey(), NEAR);
    for (const [id, wasm] of [[ids.vault, "vault.wasm"], [ids.mpc, "mock_mpc.wasm"]] as const) {
      await admin.createAccount(id, rootKey.getPublicKey(), 20n * NEAR);
      await (await near.account(id)).deployContract(res(wasm));
    }
    await (await near.account(ids.mpc)).functionCall({
      contractId: ids.mpc, methodName: "new",
      args: { public_key: "secp256k1:4No43FuGUrLugkr3DYjSa7ieGvmBvLC674qyaPtpEhW96kxmr2DRgHKJbUZv7dstGJEeHAvc5sTcsiQbuFs7APHN" },
    });
    // The vault is its own owner; Alice and Bob, by their keys, decide two of two.
    await (await near.account(ids.vault)).functionCall({
      contractId: ids.vault, methodName: "new", gas: 100_000_000_000_000n,
      args: {
        client_id: "acme", owner_id: ids.vault, mpc_contract_id: ids.mpc, policy_version: 1, registry_version: 1,
        operation_ttl_ns: 120_000_000_000, rule_delay_ns: 2_000_000_000, rule_expiration_ns: 600_000_000_000, council: [ids.alice],
        owners: { owners: [pk(keys.alice), pk(keys.bob)], threshold: 2 },
      },
    });
    const rpc = async <T>(method: string, params: unknown): Promise<T> => {
      const response = await fetch(rpcUrl!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const body = await response.json() as { result?: T; error?: unknown };
      if (body.error) throw new Error(JSON.stringify(body.error));
      return body.result as T;
    };
    const reads = chequeChain(rpc);
    const relayer = await near.account(ids.relayer);
    const acts: string[] = [];
    const chain: OwnerChain = {
      async view<T>(account: string, method: string, args: Record<string, unknown>, finality: "final" | "optimistic" = "final") {
        const result = await rpc<{ result?: number[]; error?: string }>("query", { request_type: "call_function", finality, account_id: account, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") });
        if (!result.result) throw new Error(`${account}.${method}: ${result.error}`);
        return JSON.parse(Buffer.from(result.result).toString("utf8")) as T;
      },
      accessKey: (account, key) => reads.accessKey(account, key),
      blockHeight: () => reads.blockHeight(),
      relay: async () => { throw new Error("a multisig vault takes no delegate"); },
      async act(vault, args) {
        const outcome = await relayer.signAndSendTransaction({ receiverId: vault, actions: [transactions.functionCall("owner_act", args, 300_000_000_000_000n, 0n)] }).catch((error: unknown) => ({ error }));
        if ("error" in outcome) return { hash: "failed", failure: String(outcome.error).match(/ERR_[A-Z_]+/)?.[0] ?? "failed" };
        const failed = [outcome.status, ...outcome.receipts_outcome.map((receipt: { outcome: { status: unknown } }) => receipt.outcome.status)]
          .find((status) => status && typeof status === "object" && "Failure" in (status as object));
        acts.push(outcome.transaction.hash);
        return { hash: outcome.transaction.hash, failure: failed ? JSON.stringify(failed).match(/ERR_[A-Z_]+/)?.[0] ?? "failed" : null };
      },
      async call(receiver, method, args) {
        const outcome = await relayer.functionCall({ contractId: receiver, methodName: method, args, gas: 300_000_000_000_000n });
        return { hash: outcome.transaction.hash, failure: null };
      },
      emailRecovery: null,
    };
    const treasury = { id: "acc-m", organizationId: "acme", daoAccountId: ids.vault, vaultAccountId: ids.vault };
    const service = new OwnerActions(memoryDb(treasury), chain, () => new Date(), () => {});
    const base = { organizationId: "acme", accountId: "acc-m", keyId: "k" };
    type Message = Extract<ActionView["payloads"][number], { kind: "message" }>;
    /** What the owner's wallet does with signMessage: NEP-413 over the payload. */
    const signMessage = (key: KeyPair, payload: Message) =>
      Buffer.from(key.sign(createHash("sha256").update(serializeNep413({ message: payload.message, recipient: payload.recipient, nonce: Buffer.from(payload.nonce, "base64") })).digest()).signature).toString("base64");
    const decide = async (action: ActionView, signers: KeyPair[]) => {
      let current = action;
      for (const key of signers) {
        const payload = current.payloads.find((item) => item.owner_id === pk(key)) as Message;
        // As an owner's client does: the nonce must be the challenge of the action in clear.
        checkOwnerPayload(current.owner_action!, payload);
        current = (await service.sign("acme", action.id, pk(key), { signature: signMessage(key, payload) }))!;
      }
      return current;
    };
    const settle = () => new Promise((done) => setTimeout(done, 2_500));

    expect(await service.ownersOf("acme", "acc-m")).toEqual({ multisig: ids.vault, threshold: 2, owners: [pk(keys.alice), pk(keys.bob)].map((id) => ({ id, kind: "wallet", label: id, address: id, signer_kind: "near", member_kind: "human" })), owner_change_delay_seconds: 0, agents_alone: false });
    // A role, approved by both: one transaction, after both signatures.
    const role = (await service.create({ ...base, kind: "role.put", summary: "Set the role payments", changes: roleChanges("payments", roleWriteSchema.parse({ evm: [], evm_fees: { gas_limit: "1", max_fee_per_gas: "1", max_priority_fee_per_gas: "1", max_total_fee: "1" } })) }))!;
    expect(role).toMatchObject({ status: "awaiting_signatures", threshold: 2, multisig: ids.vault });
    expect(role.payloads.map((payload) => [payload.owner_id, payload.kind])).toEqual([[pk(keys.alice), "message"], [pk(keys.bob), "message"]]);
    // Not Alice's signature over another message, nor an outsider's.
    const alicePayload = role.payloads[0] as Message;
    await expect(service.sign("acme", role.id, pk(keys.alice), { signature: signMessage(keys.alice, { ...alicePayload, message: "something else" }) })).rejects.toMatchObject({ code: "invalid_signature" });
    await expect(service.sign("acme", role.id, pk(keys.outsider), { signature: signMessage(keys.outsider, alicePayload) })).rejects.toMatchObject({ code: "not_an_owner" });
    const half = await decide(role, [keys.alice]);
    expect(half).toMatchObject({ status: "awaiting_signatures", signatures: [{ owner_id: pk(keys.alice) }] });
    expect(acts).toHaveLength(0);
    const done = await decide(half, [keys.bob]);
    expect(done.status).toBe("executed");
    expect(done.rule_change?.state).toBe("queued");
    expect(acts).toHaveLength(1);
    await expect(service.sign("acme", role.id, pk(keys.bob), { signature: "x" })).rejects.toMatchObject({ code: "action_closed" });

    // The largest kit, which a DAO's callback could not take, and a wallet: each one transaction.
    const kit = kitChanges("defi", "desk", { swap: { budget: { amount: "5000000", period_seconds: 86_400 } }, wrap: { budget: { amount: "10000000000000000", period_seconds: 86_400 } }, yield: { budget: { amount: "10000000000000000", period_seconds: 86_400 } } }, "testnet");
    expect((await decide((await service.create({ ...base, kind: "kit.apply", summary: "Apply the DeFi kit", changes: kit.changes }))!, [keys.alice, keys.bob])).status).toBe("executed");
    const wallet = (await service.create({ ...base, kind: "wallet.request", summary: "Request the Base wallet", calls: [{ method: "request_wallet", chainId: 84532 }] }))!;
    expect((await decide(wallet, [keys.alice, keys.bob])).status).toBe("executed");
    // An account's setup, signed once by each owner at creation: the vault takes those signatures.
    const setup = setupAction({ vault: ids.vault, challenge: randomBytes(32).toString("base64"), challengeExpiresAt: new Date(Date.now() + 600_000), networks: [], kit: { id: "payments", profile: "setup", parameters: { budget: { amount: "1000000", period_seconds: 86_400 } } }, server: "testnet", evmChains: [84532] });
    expect(await chain.view<string>(ids.vault, "owner_challenge", { action_id: setup.owner_action.action_id, expires_at_ns: setup.owner_action.expires_at_ns, action: setup.owner_action.action }, "optimistic")).toBe(setup.challenge);
    const setupSign = (key: KeyPair) => signMessage(key, { owner_id: pk(key), kind: "message", message: setup.message, recipient: ids.vault, nonce: Buffer.from(setup.challenge, "hex").toString("base64") });
    const setupId = (await service.prepare({
      ...base,
      kind: "account.setup",
      summary: setup.summary,
      calls: setup.calls,
      signed: { action_id: setup.owner_action.action_id, expires_at_ns: setup.owner_action.expires_at_ns, action: setup.owner_action.action as never, approvals: [keys.alice, keys.bob].map((key) => ({ public_key: pk(key), signature: setupSign(key) })) },
    }))!;
    expect(await service.relaySigned("acme", setupId)).toMatchObject({ failure: null });
    expect(await chain.view<boolean>(ids.vault, "is_owner_action_used", { action_id: setup.owner_action.action_id }, "optimistic")).toBe(true);
    await settle();
    expect(await chain.view<{ address: number[] | null }>(ids.vault, "get_wallet", { chain_id: 84532 }, "optimistic")).toMatchObject({ address: expect.any(Array) });

    // The owners themselves: one decides from now on, then Carol joins by her key.
    await expect(service.setThreshold({ ...base, threshold: 3 })).rejects.toMatchObject({ code: "threshold_too_high" });
    expect((await decide((await service.setThreshold({ ...base, threshold: 1 }))!, [keys.alice, keys.bob])).status).toBe("executed");
    expect((await service.ownersOf("acme", "acc-m"))!.threshold).toBe(1);
    const nonce = Buffer.alloc(32, 9);
    const proof = Buffer.from(keys.carol.sign(createHash("sha256").update(serializeNep413({ message: ownerProofMessage(ids.carol, "acc-m"), recipient: OWNER_PROOF_RECIPIENT, nonce })).digest()).signature).toString("base64");
    const addCarol = (await service.addOwner({ ...base, owner: ids.carol, publicKey: pk(keys.carol), nonce: nonce.toString("base64"), signature: proof }))!;
    expect((await decide(addCarol, [keys.bob])).status).toBe("executed");
    expect((await service.ownersOf("acme", "acc-m"))!.owners.map((owner) => owner.id)).toEqual([pk(keys.alice), pk(keys.bob), pk(keys.carol)]);
    const removeAlice = (await service.removeOwner({ ...base, owner: pk(keys.alice) }))!;
    expect((await decide(removeAlice, [keys.carol])).status).toBe("executed");
    expect((await service.ownersOf("acme", "acc-m"))!.owners.map((owner) => owner.id)).toEqual([pk(keys.bob), pk(keys.carol)]);

    // With a delay, an owner change waits as a rule (vetoable by the council), then anyone runs it.
    expect((await decide((await service.setOwnerDelay({ ...base, seconds: 3 }))!, [keys.bob])).status).toBe("executed");
    expect((await service.ownersOf("acme", "acc-m"))!.owner_change_delay_seconds).toBe(3);
    const two = await decide((await service.setThreshold({ ...base, threshold: 2 }))!, [keys.bob]);
    expect(two).toMatchObject({ status: "executed", rule_change: { state: "queued" } });
    expect((await service.ownersOf("acme", "acc-m"))!.threshold).toBe(1);
    await new Promise((done) => setTimeout(done, 4_000));
    for (const rule of (await chain.view<{ queue_id: number[]; state: string }[]>(ids.vault, "list_rule_changes", { before: null, limit: 50 }, "optimistic")).filter((entry) => entry.state === "Queued")) {
      await relayer.functionCall({ contractId: ids.vault, methodName: "execute_rule_change", args: { queue_id: rule.queue_id }, gas: 100_000_000_000_000n });
    }
    await settle();
    expect((await service.ownersOf("acme", "acc-m"))!.threshold).toBe(2);

    // Guardians: a key, one of one, three hours; behind the owners' 3 s delay, run once due.
    const guardian = KeyPair.fromRandom("ed25519");
    await expect(service.setRecovery({ ...base, recovery: { guardians: [{ kind: "email", identity: "11".repeat(32) }], threshold: 1, delay_seconds: 3_600 } })).rejects.toMatchObject({ code: "unsupported" });
    const setting = (await service.setRecovery({ ...base, recovery: { guardians: [{ kind: "key", public_key: pk(guardian) }], threshold: 1, delay_seconds: 10_800 } }))!;
    expect((await decide(setting, [keys.bob, keys.carol])).status).toBe("executed");
    await new Promise((done) => setTimeout(done, 4_000));
    for (const rule of (await chain.view<{ queue_id: number[]; state: string }[]>(ids.vault, "list_rule_changes", { before: null, limit: 50 }, "optimistic")).filter((entry) => entry.state === "Queued")) {
      await relayer.functionCall({ contractId: ids.vault, methodName: "execute_rule_change", args: { queue_id: rule.queue_id }, gas: 100_000_000_000_000n });
    }
    await settle();
    expect(await service.recoveryOf("acme", "acc-m")).toMatchObject({ guardians: [{ kind: "key", public_key: pk(guardian) }], threshold: 1, delay_seconds: 10_800, pending: null });
    // The guardian approves new owners (as a wallet signs the message); the vault queues them.
    const lost = { owners: [pk(keys.alice)], threshold: 1 };
    const asked = (await service.recoveryChallenge("acme", "acc-m", lost))!;
    expect(asked.email).toBeNull();
    const signature = Buffer.from(guardian.sign(createHash("sha256").update(serializeNep413({ message: asked.key.message, recipient: asked.key.recipient, nonce: Buffer.from(asked.key.nonce, "base64") })).digest()).signature).toString("base64");
    const approved = (await service.approveRecovery({ organizationId: "acme", accountId: "acc-m", owners: lost, approvals: [{ public_key: pk(guardian), message: asked.key.message, signature }] }))!;
    expect(approved.recovery).toMatchObject({ pending: { state: "queued" }, nonce: 2 });
    // The owners cancel it, at once.
    expect((await decide((await service.cancelRecovery(base))!, [keys.bob, keys.carol])).status).toBe("executed");
    expect((await service.recoveryOf("acme", "acc-m"))!.pending).toMatchObject({ state: "vetoed" });
  }, 600_000);

  it("takes owners and guardians of every kind: an EVM wallet, a Solana wallet, a passkey", async () => {
    const validator = JSON.parse(readFileSync(keyFile!, "utf8")) as { account_id: string; secret_key?: string; private_key?: string };
    const root = validator.account_id;
    const rootKey = KeyPair.fromString((validator.secret_key ?? validator.private_key) as `ed25519:${string}`);
    const tag = `w${Date.now().toString(36)}`;
    const ids = { vault: `vault-${tag}.${root}`, mpc: `mpc-${tag}.${root}`, relayer: `relayer-${tag}.${root}`, council: `council-${tag}.${root}` };
    const relayerKey = KeyPair.fromRandom("ed25519");
    const keyStore = new keyStores.InMemoryKeyStore();
    for (const id of [root, ids.vault, ids.mpc]) await keyStore.setKey("sandbox", id, rootKey);
    await keyStore.setKey("sandbox", ids.relayer, relayerKey);
    const near = new Near({ networkId: "sandbox", nodeUrl: rpcUrl!, keyStore });
    const admin = await near.account(root);
    await admin.createAccount(ids.relayer, relayerKey.getPublicKey(), 10n * NEAR);
    for (const [id, wasm] of [[ids.vault, "vault.wasm"], [ids.mpc, "mock_mpc.wasm"]] as const) {
      await admin.createAccount(id, rootKey.getPublicKey(), 20n * NEAR);
      await (await near.account(id)).deployContract(res(wasm));
    }
    await (await near.account(ids.mpc)).functionCall({
      contractId: ids.mpc, methodName: "new",
      args: { public_key: "secp256k1:4No43FuGUrLugkr3DYjSa7ieGvmBvLC674qyaPtpEhW96kxmr2DRgHKJbUZv7dstGJEeHAvc5sTcsiQbuFs7APHN" },
    });

    // The wallets, as their apps hold them: MetaMask (secp256k1), Phantom (ed25519), a passkey (P-256).
    type Wallet = { signer: string; sign(request: SignRequest): { signature: string; authenticator_data?: string; client_data_json?: string } | Promise<{ signature: string }> };
    const RP = "euthyna.xyz";
    const metamask = (account: PrivateKeyAccount): Wallet => ({
      signer: evmSigner(account.address),
      async sign(request) {
        if (request.kind !== "typed_data") throw new Error(request.kind);
        return { signature: await account.signTypedData(request.typed_data) };
      },
    });
    const phantom = (): Wallet => {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
      return {
        signer: solanaSigner(toBase58(raw)),
        sign(request) {
          if (request.kind !== "solana_message") throw new Error(request.kind);
          return { signature: nodeSign(null, Buffer.from(request.text), privateKey).toString("base64") };
        },
      };
    };
    const assert = (privateKey: KeyObject, challenge: string, origin = "https://console.euthyna.xyz") => {
      const authenticatorData = Buffer.concat([createHash("sha256").update(RP).digest(), Buffer.from([0x05, 0, 0, 0, 1])]);
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
      const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
      return { authenticatorData, clientDataJSON, signature: nodeSign("sha256", signed, privateKey) };
    };
    const passkey = (): Wallet & { privateKey: KeyObject } => {
      const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const signer = passkeySigner(RP, publicKey.export({ format: "der", type: "spki" }));
      return {
        signer,
        privateKey,
        sign(request) {
          if (request.kind !== "webauthn" || request.rp_id !== RP) throw new Error(request.kind);
          const { authenticatorData, clientDataJSON, signature } = assert(privateKey, request.challenge);
          return { signature: signature.toString("base64"), authenticator_data: authenticatorData.toString("base64"), client_data_json: clientDataJSON.toString("base64") };
        },
      };
    };
    const evm = metamask(privateKeyToAccount(generatePrivateKey()));
    const sol = phantom();
    const pass = passkey();

    // A multisig vault whose owners are these three wallets, two of three.
    await (await near.account(ids.vault)).functionCall({
      contractId: ids.vault, methodName: "new", gas: 100_000_000_000_000n,
      args: {
        client_id: "acme", owner_id: ids.vault, mpc_contract_id: ids.mpc, policy_version: 1, registry_version: 1,
        operation_ttl_ns: 120_000_000_000, rule_delay_ns: 2_000_000_000, rule_expiration_ns: 600_000_000_000, council: [ids.council],
        owners: { owners: [pass.signer, sol.signer, evm.signer], threshold: 2 },
      },
    });
    const rpc = async <T>(method: string, params: unknown): Promise<T> => {
      const response = await fetch(rpcUrl!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const body = await response.json() as { result?: T; error?: unknown };
      if (body.error) throw new Error(JSON.stringify(body.error));
      return body.result as T;
    };
    const reads = chequeChain(rpc);
    const relayer = await near.account(ids.relayer);
    type Outcome = { transaction: { hash: string }; transaction_outcome: { outcome: { gas_burnt: number } }; receipts_outcome: { outcome: { gas_burnt: number; status: unknown } }[]; status: unknown };
    const gasOf = (outcome: Outcome) => outcome.transaction_outcome.outcome.gas_burnt + outcome.receipts_outcome.reduce((sum, receipt) => sum + receipt.outcome.gas_burnt, 0);
    const failureOf = (outcome: Outcome) => {
      const failed = [outcome.status, ...outcome.receipts_outcome.map((receipt) => receipt.outcome.status)].find((status) => status && typeof status === "object" && "Failure" in (status as object));
      return failed ? JSON.stringify(failed).match(/ERR_[A-Z_]+/)?.[0] ?? "failed" : null;
    };
    /** owner_act straight to the vault, as anyone may relay it. */
    const ownerAct = async (args: Record<string, unknown>) => {
      const outcome = await relayer.signAndSendTransaction({ receiverId: ids.vault, actions: [transactions.functionCall("owner_act", args, 300_000_000_000_000n, 0n)] }).catch((error: unknown) => ({ error }));
      if ("error" in outcome) return { hash: "failed", failure: String(outcome.error).match(/ERR_[A-Z_]+/)?.[0] ?? "failed", gas: 0 };
      return { hash: outcome.transaction.hash, failure: failureOf(outcome as unknown as Outcome), gas: gasOf(outcome as unknown as Outcome) };
    };
    const chain: OwnerChain = {
      async view<T>(account: string, method: string, args: Record<string, unknown>, finality: "final" | "optimistic" = "final") {
        const result = await rpc<{ result?: number[]; error?: string }>("query", { request_type: "call_function", finality, account_id: account, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") });
        if (!result.result) throw new Error(`${account}.${method}: ${result.error}`);
        return JSON.parse(Buffer.from(result.result).toString("utf8")) as T;
      },
      accessKey: (account, key) => reads.accessKey(account, key),
      blockHeight: () => reads.blockHeight(),
      relay: async () => { throw new Error("a multisig vault takes no delegate"); },
      act: (vault, args) => ownerAct(args),
      async call(receiver, method, args) {
        const outcome = await relayer.signAndSendTransaction({ receiverId: receiver, actions: [transactions.functionCall(method, args, 300_000_000_000_000n, 0n)] }) as unknown as Outcome;
        return { hash: outcome.transaction.hash, failure: failureOf(outcome) };
      },
      emailRecovery: null,
    };
    const treasury = { id: "acc-w", organizationId: "acme", daoAccountId: ids.vault, vaultAccountId: ids.vault };
    const agentRows: { nearPublicKey: string; nearSealedPublicKey: string | null }[] = [];
    const service = new OwnerActions(memoryDb(treasury, agentRows), chain, () => new Date(), () => {});
    const base = { organizationId: "acme", accountId: "acc-w", keyId: "k" };
    const decide = async (action: ActionView, wallets: Wallet[]) => {
      let current = action;
      for (const wallet of wallets) {
        const payload = current.payloads.find((item) => item.owner_id === wallet.signer) as { owner_id: string } & SignRequest;
        // As the owner's client does: the request must be the challenge of the action in clear.
        checkSignRequest(wallet.signer, ids.vault, ownerChallenge(current.owner_action!), payload);
        current = (await service.sign("acme", action.id, wallet.signer, await wallet.sign(payload)))!;
      }
      return current;
    };

    const owners = await service.ownersOf("acme", "acc-w");
    expect(owners!.owners.map((owner) => [owner.id, "signer_kind" in owner ? owner.signer_kind : null])).toEqual([[pass.signer, "passkey"], [sol.signer, "solana"], [evm.signer, "evm"]]);

    // Two of three, mixed kinds: the passkey and Phantom approve a role; one transaction.
    const role = (await service.create({ ...base, kind: "role.put", summary: "Set the role payments", changes: roleChanges("payments", roleWriteSchema.parse({ evm: [], evm_fees: { gas_limit: "1", max_fee_per_gas: "1", max_priority_fee_per_gas: "1", max_total_fee: "1" } })) }))!;
    expect(role.payloads.map((payload) => payload.kind)).toEqual(["webauthn", "solana_message", "typed_data"]);
    // Not Phantom's signature for another vault.
    const solPayload = role.payloads[1] as Extract<SignRequest, { kind: "solana_message" }>;
    await expect(service.sign("acme", role.id, sol.signer, await sol.sign({ kind: "solana_message", text: solPayload.text.replace(ids.vault, "other.test.near") }))).rejects.toMatchObject({ code: "invalid_signature" });
    const half = await decide(role, [pass]);
    expect(half.status).toBe("awaiting_signatures");
    const done = await decide(half, [sol]);
    expect(done).toMatchObject({ status: "executed", rule_change: { state: "queued" } });

    // Straight to the vault, for each kind: another vault, a malformed signature, an expired action
    // and a replay are refused on chain; a valid one runs once. The gas each costs is measured.
    const gas: Record<string, number> = {};
    const now = () => BigInt(Date.now()) * 1_000_000n;
    let seq = 1;
    const one = async (wallet: Wallet) => {
      const action = { SetOwnerDelay: { seconds: "0" } } as const;
      const inClear = { vault: ids.vault, action_id: (seq++).toString(16).padStart(2, "0").repeat(32), expires_at_ns: String(now() + 600_000_000_000n), action };
      const challenge = Buffer.from(ownerChallenge(inClear)).toString("hex");
      const approve = async (forVault: string, at = inClear): Promise<Approval> => {
        const c = forVault === ids.vault && at === inClear ? challenge : Buffer.from(ownerChallenge({ ...at, vault: forVault })).toString("hex");
        const message = "Euthyna: owner changes apply at once";
        if (wallet === pass) return passkeyApproval(pass.signer, assert(pass.privateKey, Buffer.from(c, "hex").toString("base64url")));
        if (wallet === sol) return { public_key: sol.signer, message, signature: (await sol.sign({ kind: "solana_message", text: solanaApprovalMessage(forVault, c, message) })).signature };
        const typed = (await import("@euthyna/sdk/owner-actions")).eip712Approval(forVault, message, c);
        return { public_key: evm.signer, message, signature: evmSignature((await evm.sign({ kind: "typed_data", typed_data: typed })).signature) };
      };
      const args = (approval: Approval, at = inClear) => ({ action_id: at.action_id, expires_at_ns: at.expires_at_ns, action: at.action, approvals: [approval] });
      const kind = wallet.signer.split(":")[0]!;
      expect((await ownerAct(args(await approve("other.test.near")))).failure, kind).toMatch(/ERR_SIGNATURE|ERR_CHALLENGE/);
      const valid = await approve(ids.vault);
      const malformed = { ...valid, signature: Buffer.from(valid.signature, "base64").subarray(1).toString("base64") };
      expect((await ownerAct(args(malformed))).failure, kind).toBe("ERR_SIGNATURE");
      const past = { ...inClear, expires_at_ns: "1" };
      expect((await ownerAct(args(await approve(ids.vault, past), past))).failure, kind).toBe("ERR_ACTION_EXPIRED");
      const ran = await ownerAct(args(valid));
      expect(ran.failure, kind).toBeNull();
      gas[kind] = ran.gas;
      expect((await ownerAct(args(valid))).failure, kind).toBe("ERR_ACTION_USED");
    };
    // One owner decides, for these single-signature runs.
    expect((await decide((await service.setThreshold({ ...base, threshold: 1 }))!, [evm, pass])).status).toBe("executed");
    for (const wallet of [pass, sol, evm]) await one(wallet);
    // Measured on neard 2.14 (1 December 2026): passkey 4.40 Tgas, Solana 3.25, EVM 3.49, the whole
    // transaction with one approval. P-256 costs about 1.2 Tgas more than ed25519.
    for (const value of Object.values(gas)) expect(value).toBeLessThan(10e12);

    // A second MetaMask wallet joins, once it proved it holds itself.
    const second = metamask(privateKeyToAccount(generatePrivateKey()));
    const proofRequest = (await service.signerProofRequest("acme", "acc-w", second.signer)) as { challenge: string; request: SignRequest };
    expect(proofRequest.challenge).toBe(signerProofChallenge(ids.vault, second.signer));
    await expect(service.addSigner({ ...base, signer: second.signer, proof: await evm.sign(proofRequest.request) })).rejects.toMatchObject({ code: "invalid_proof" });
    const add = (await service.addSigner({ ...base, signer: second.signer, proof: await second.sign(proofRequest.request) }))!;
    expect((await decide(add, [sol])).status).toBe("executed");
    expect((await service.ownersOf("acme", "acc-w"))!.owners.map((owner) => owner.id)).toContain(second.signer);

    // Guardians: an EVM wallet and a passkey, two of two, an hour. Set at once (no owner delay).
    const guardianEvm = metamask(privateKeyToAccount(generatePrivateKey()));
    const guardianPass = passkey();
    const setting = (await service.setRecovery({ ...base, recovery: { guardians: [{ kind: "key", public_key: guardianEvm.signer }, { kind: "key", public_key: guardianPass.signer }], threshold: 2, delay_seconds: 3_600 } }))!;
    expect((await decide(setting, [pass])).status).toBe("executed");
    expect((await service.recoveryOf("acme", "acc-w"))!.guardians).toEqual([
      { kind: "key", public_key: guardianEvm.signer, signer_kind: "evm" },
      { kind: "key", public_key: guardianPass.signer, signer_kind: "passkey" },
    ]);
    const lost = { owners: [second.signer], threshold: 1 };
    const asked = (await service.recoveryChallenge("acme", "acc-w", lost))!;
    const requestOf = (signer: string) => asked.guardians.find((item) => item.public_key === signer)! as SignRequest;
    const approve = async (guardian: Wallet) => ({ public_key: guardian.signer, ...(await guardian.sign(requestOf(guardian.signer))) });
    expect((await service.approveRecovery({ organizationId: "acme", accountId: "acc-w", owners: lost, approvals: [await approve(guardianEvm)] }))!.recovery).toMatchObject({ pending: null });
    const queued = (await service.approveRecovery({ organizationId: "acme", accountId: "acc-w", owners: lost, approvals: [await approve(guardianPass)] }))!;
    expect(queued.recovery).toMatchObject({ pending: { state: "queued" } });
    // The owners veto it during its delay: nothing changes.
    expect((await decide((await service.cancelRecovery(base))!, [evm])).status).toBe("executed");
    expect((await service.recoveryOf("acme", "acc-w"))!.pending).toMatchObject({ state: "vetoed" });
    expect((await service.ownersOf("acme", "acc-w"))!.owners.map((owner) => owner.id)).toEqual([pass.signer, sol.signer, evm.signer, second.signer]);

    // An agent of the organization becomes an owner: the vault holds it as one (a declaration).
    const agent = KeyPair.fromRandom("ed25519");
    agentRows.push({ nearPublicKey: agent.getPublicKey().toString(), nearSealedPublicKey: null });
    expect((await decide((await service.setThreshold({ ...base, threshold: 2 }))!, [evm])).status).toBe("executed");
    const agentProof = (await service.signerProofRequest("acme", "acc-w", agent.getPublicKey().toString())) as { request: Extract<SignRequest, { kind: "message" }> };
    const nep413 = (payload: Extract<SignRequest, { kind: "message" }>, key: KeyPair) =>
      Buffer.from(key.sign(createHash("sha256").update(serializeNep413({ message: payload.message, recipient: payload.recipient, nonce: Buffer.from(payload.nonce, "base64") })).digest()).signature).toString("base64");
    const addAgent = (await service.addSigner({ ...base, signer: agent.getPublicKey().toString(), proof: { signature: nep413(agentProof.request, agent) } }))!;
    expect(addAgent.owner_action?.action).toHaveProperty("SetOwnersWithAgents");
    expect((await decide(addAgent, [evm, pass])).status).toBe("executed");
    const withAgent = (await service.ownersOf("acme", "acc-w"))!;
    expect(withAgent.owners.map((owner) => ("member_kind" in owner ? owner.member_kind : null))).toEqual(["human", "human", "human", "human", "agent"]);
    // The agent alone would reach a threshold of one: refused without the opt-in, then without 72 h.
    await expect(service.setThreshold({ ...base, threshold: 1 })).rejects.toMatchObject({ code: "agents_alone_required" });
    await expect(service.setThreshold({ ...base, threshold: 1, agentsAlone: true })).rejects.toMatchObject({ code: "owner_delay_too_short" });
    // The vault refuses it too, should anyone ask it directly.
    const direct = { vault: ids.vault, action_id: "7a".repeat(32), expires_at_ns: String(now() + 600_000_000_000n), action: { SetOwnersWithAgents: { owners: { owners: withAgent.owners.map((owner) => owner.id), threshold: 1 }, agents: { agents: [agent.getPublicKey().toString()], agents_alone: true } } } as MultisigAction };
    const directChallenge = Buffer.from(ownerChallenge(direct)).toString("hex");
    const directApprovals = await Promise.all([evm, pass].map(async (wallet) => {
      const request = (await import("@euthyna/sdk/owner-actions")).signRequest(wallet.signer, ids.vault, directChallenge, "m");
      const signed = await wallet.sign(request);
      return wallet === pass
        ? { public_key: pass.signer, message: "", signature: (await import("@euthyna/sdk/owner-actions")).passkeySignature(Buffer.from(signed.signature, "base64")), authenticator_data: (signed as { authenticator_data: string }).authenticator_data, client_data_json: (signed as { client_data_json: string }).client_data_json }
        : { public_key: evm.signer, message: "m", signature: evmSignature(signed.signature) };
    }));
    expect((await ownerAct({ action_id: direct.action_id, expires_at_ns: direct.expires_at_ns, action: direct.action, approvals: directApprovals })).failure).toBe("ERR_AGENTS_ALONE_DELAY");
    // A guardian is a person: an agent's key is refused.
    await expect(service.setRecovery({ ...base, recovery: { guardians: [{ kind: "key", public_key: agent.getPublicKey().toString() }], threshold: 1, delay_seconds: 3_600 } })).rejects.toMatchObject({ code: "guardian_is_an_agent" });
  }, 600_000);
});
