/**
 * Social recovery of a multisig vault on a NEAR sandbox: a key guardian's signature and a mailbox
 * proven with ZK Email (the real circuit, verified by the email-recovery contract on chain) queue
 * new owners behind the recovery delay; the owners cancel it.
 * NEAR_SANDBOX_RPC=… NEAR_SANDBOX_KEY_FILE=… ZK_EMAIL_PROVE=1 vitest run src/public-api/recovery.integration
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { modulusFromDkimRecord, newSalt, publicInputBytes } from "@euthyna/core/email-proof";
import { serializeNep413 } from "@near-wallet-selector/core";
import { KeyPair, keyStores, Near } from "near-api-js";
import { describe, expect, it } from "vitest";

import { proveEmail, signedEmail, testMailDomain } from "../recovery/test-mail.js";

const rpcUrl = process.env.NEAR_SANDBOX_RPC;
const keyFile = process.env.NEAR_SANDBOX_KEY_FILE;
const NEAR = 10n ** 24n;
const TGAS = 10n ** 12n;
const res = (file: string) => readFileSync(resolve(import.meta.dirname, "../../../../contracts/res", file));

describe.skipIf(!rpcUrl || !keyFile || process.env.ZK_EMAIL_PROVE !== "1")("recovery of a multisig vault on a NEAR sandbox", () => {
  it("a key guardian and a mailbox queue new owners; the owners cancel", async () => {
    const validator = JSON.parse(readFileSync(keyFile!, "utf8")) as { account_id: string; secret_key?: string; private_key?: string };
    const root = validator.account_id;
    const rootKey = KeyPair.fromString((validator.secret_key ?? validator.private_key) as `ed25519:${string}`);
    const tag = `r${Date.now().toString(36)}`;
    const ids = { vault: `vault-${tag}.${root}`, email: `email-${tag}.${root}`, mpc: `mpc-${tag}.${root}` };
    const keys = { owner: KeyPair.fromRandom("ed25519"), guardian: KeyPair.fromRandom("ed25519"), next: KeyPair.fromRandom("ed25519") };
    const pk = (key: KeyPair) => key.getPublicKey().toString();
    const keyStore = new keyStores.InMemoryKeyStore();
    for (const id of [root, ids.vault, ids.email, ids.mpc]) await keyStore.setKey("sandbox", id, rootKey);
    const near = new Near({ networkId: "sandbox", nodeUrl: rpcUrl!, keyStore });
    const admin = await near.account(root);
    for (const [id, wasm] of [[ids.vault, "vault.wasm"], [ids.email, "email_recovery.wasm"], [ids.mpc, "mock_mpc.wasm"]] as const) {
      await admin.createAccount(id, rootKey.getPublicKey(), 20n * NEAR);
      await (await near.account(id)).deployContract(res(wasm));
    }
    const call = (contractId: string, methodName: string, args: object, gas = 300n * TGAS) =>
      admin.functionCall({ contractId, methodName, args, gas });
    const view = async <T>(contractId: string, methodName: string, args: object = {}) => (await admin.viewFunction({ contractId, methodName, args })) as T;
    await call(ids.mpc, "new", { public_key: "secp256k1:4No43FuGUrLugkr3DYjSa7ieGvmBvLC674qyaPtpEhW96kxmr2DRgHKJbUZv7dstGJEeHAvc5sTcsiQbuFs7APHN" });
    // The mail domain's DKIM key, added by the keeper (root here).
    const mail = testMailDomain();
    // The test mail domain's key is set at init: usable at once (an added key waits 7 days).
    await call(ids.email, "new", {
      keepers: ["evm:0x0000000000000000000000000000000000000001"],
      threshold: 1,
      delay_seconds: "60",
      keys: [{ domain: mail.domain, modulus_hex: modulusFromDkimRecord(mail.record).toString(16) }],
    });
    await call(ids.vault, "new", {
      client_id: "acme", owner_id: ids.vault, mpc_contract_id: ids.mpc, policy_version: 1, registry_version: 1,
      operation_ttl_ns: 120_000_000_000, rule_delay_ns: 2_000_000_000, rule_expiration_ns: 600_000_000_000, council: [root],
      owners: { owners: [pk(keys.owner)], threshold: 1 },
    });
    const nep413 = (key: KeyPair, message: string, nonce: Buffer, recipient: string) =>
      Buffer.from(key.sign(createHash("sha256").update(serializeNep413({ message, recipient, nonce })).digest()).signature).toString("base64");
    const ownerAct = async (action: object | string) => {
      const actionId = randomBytes(32).toString("hex");
      const expires = String((BigInt(Date.now()) + 600_000n) * 1_000_000n);
      const challenge = Buffer.from(await view<string>(ids.vault, "owner_challenge", { action_id: actionId, expires_at_ns: expires, action }), "hex");
      const message = "Euthyna: owners' action";
      await call(ids.vault, "owner_act", { action_id: actionId, expires_at_ns: expires, action, approvals: [{ public_key: pk(keys.owner), message, signature: nep413(keys.owner, message, challenge, ids.vault) }] });
    };

    // The mailbox is named a guardian from a proof of it (the email's subject names the vault).
    const salt = newSalt();
    const address = "alice@mail.euthyna-test.dev";
    const enrolled = await proveEmail(await signedEmail(mail, address, `Euthyna guardian vault:${ids.vault}`), mail.record, salt);
    const guardian = await view<{ identity: string; domain: string }>(ids.email, "vault_guardian", { vault: ids.vault, proof: enrolled.proof, public_inputs: Buffer.from(publicInputBytes(enrolled.publicInputs)).toString("base64") });
    expect(guardian.domain).toBe(mail.domain);
    await ownerAct({
      SetRecovery: { recovery: { guardians: [{ Key: { public_key: pk(keys.guardian) } }, { Email: { contract: ids.email, identity: guardian.identity } }], threshold: 2, delay_seconds: "3600" } },
    });
    expect((await view<{ threshold: number }>(ids.vault, "get_recovery")).threshold).toBe(2);

    // The owner lost its key: the key guardian approves the new owner...
    const target = { owners: [pk(keys.next)], threshold: 1 };
    const challenge = await view<string>(ids.vault, "recovery_challenge", { owners: target });
    const message = "Euthyna: recover acme";
    await call(ids.vault, "approve_recovery", { owners: target, approvals: [{ public_key: pk(keys.guardian), message, signature: nep413(keys.guardian, message, Buffer.from(challenge, "hex"), ids.vault) }] });
    expect(await view<number>(ids.vault, "recovery_approvals", { owners: target })).toBe(1);
    // ...and the mailbox, by an email whose subject carries the challenge, same mailbox, same salt.
    const proven = await proveEmail(await signedEmail(mail, address, `Euthyna recovery vault:${ids.vault} ${challenge.slice(0, 16)}`), mail.record, salt);
    await call(ids.email, "approve_vault_recovery", { vault: ids.vault, owners: target, challenge: challenge.slice(0, 16), proof: proven.proof, public_inputs: Buffer.from(publicInputBytes(proven.publicInputs)).toString("base64") });
    const state = await view<{ nonce: string; pending: number[] | null }>(ids.vault, "recovery_state");
    expect(state.pending).not.toBeNull();
    // Queued behind the recovery delay: nothing has changed yet.
    expect(await view(ids.vault, "get_owners")).toEqual({ owners: [pk(keys.owner)], threshold: 1 });
    const queued = (await view<Array<{ queue_id: number[]; state: string; change: object; execute_after_ns: string }>>(ids.vault, "list_rule_changes", { before: null, limit: 5 }))[0]!;
    expect(queued).toMatchObject({ state: "Queued", change: { SetOwners: { owners: target } } });

    // Another mailbox cannot approve: refused by the vault.
    const mallory = await proveEmail(await signedEmail(mail, "mallory@mail.euthyna-test.dev", `Euthyna recovery vault:${ids.vault} ${challenge.slice(0, 16)}`), mail.record, salt);
    const refused = await call(ids.email, "approve_vault_recovery", { vault: ids.vault, owners: target, challenge: challenge.slice(0, 16), proof: mallory.proof, public_inputs: Buffer.from(publicInputBytes(mallory.publicInputs)).toString("base64") }).then(
      (outcome: { receipts_outcome: Array<{ outcome: { status: unknown } }> }) => JSON.stringify(outcome.receipts_outcome.map((receipt) => receipt.outcome.status)),
      (error: unknown) => String(error),
    );
    expect(refused).toMatch(/ERR_RECOVERY_PENDING|ERR_NOT_A_GUARDIAN/);

    // The owner still holds its key after all: it cancels, at once.
    await ownerAct("CancelRecovery");
    const after = (await view<Array<{ queue_id: number[]; state: string }>>(ids.vault, "list_rule_changes", { before: null, limit: 5 })).find((entry) => JSON.stringify(entry.queue_id) === JSON.stringify(queued.queue_id))!;
    expect(after.state).toBe("Vetoed");
  }, 900_000);
});
