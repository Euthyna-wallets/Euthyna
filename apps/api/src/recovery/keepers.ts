/**
 * The DKIM keys of the recovery contract, for its keepers (contracts/email-recovery/src/keepers.rs).
 *
 * The keepers sign changes in their EVM wallets (EIP-712); Euthyna relays them and pays the gas.
 * The text a keeper's wallet shows is the contract's (`keeper_request`), and every signature is
 * checked here as the contract will before anything is sent. An added key waits 7 days on chain
 * before a proof may use it.
 */
import { dkimKeeperTypedData, dkimKeyHash, modulusFromDkimRecord, type DkimKeeperChange, type DkimKeeperRequest } from "@euthyna/core/email-proof";
import { recoverTypedDataAddress } from "viem";

import type { DkimKeySource } from "./email.js";

export interface KeeperDeps {
  contract: string;
  view<T>(account: string, method: string, args: Record<string, unknown>): Promise<T>;
  call(account: string, method: string, args: Record<string, unknown>): Promise<{ hash: string; failure: string | null }>;
  keys: DkimKeySource;
  now(): Date;
}

type KeepersView = { keepers: string[]; threshold: number; nonce: string };
type PendingKey = { domain: string; key_hash: string; usable_at_ns: string };

export class KeeperError extends Error {
  constructor(readonly status: 400 | 409 | 422, readonly code: string, message: string) {
    super(message);
  }
}

/** How long a change may wait for its signatures. */
const EXPIRY_MS = 24 * 3600_000;

export class DkimKeepers {
  constructor(private readonly deps: KeeperDeps) {}

  /** The keepers, the keys a proof may use now, and the keys waiting their 7 days. */
  async overview() {
    const [keepers, domains, pending] = await Promise.all([
      this.deps.view<KeepersView>(this.deps.contract, "keepers", {}),
      this.deps.view<string[]>(this.deps.contract, "dkim_domains", {}),
      this.deps.view<PendingKey[]>(this.deps.contract, "pending_dkim_keys", {}),
    ]);
    const all = [...new Set([...domains, ...pending.map((key) => key.domain)])].sort();
    const keys = await Promise.all(all.map(async (domain) => ({ domain, usable: await this.deps.view<string[]>(this.deps.contract, "dkim_keys", { domain }) })));
    const now = BigInt(this.deps.now().getTime()) * 1_000_000n;
    return {
      contract: this.deps.contract,
      keepers,
      keys,
      pending: pending.map((key) => ({ ...key, usable_at: new Date(Number(BigInt(key.usable_at_ns) / 1_000_000n)).toISOString(), waiting: BigInt(key.usable_at_ns) > now })),
    };
  }

  /** A domain's DKIM keys as DNS (and the zk-email archive) serve them, with the hash the contract uses. */
  async fromDns(domain: string, selector: string) {
    const records = await this.deps.keys(domain.toLowerCase(), selector);
    const out: Array<{ modulus_hex: string; key_hash: string }> = [];
    for (const record of records) {
      try {
        const modulus = modulusFromDkimRecord(record);
        if (modulus.toString(2).length !== 2048) continue;
        const key_hash = await dkimKeyHash(modulus);
        if (!out.some((item) => item.key_hash === key_hash)) out.push({ modulus_hex: modulus.toString(16), key_hash });
      } catch { /* not an RSA key */ }
    }
    return { domain: domain.toLowerCase(), selector, keys: out };
  }

  /** What each keeper signs for `changes`: the contract's text, and the typed data for the wallet. */
  async request(changes: DkimKeeperChange[]) {
    const keepers = await this.deps.view<KeepersView>(this.deps.contract, "keepers", {});
    const expires = (BigInt(this.deps.now().getTime() + EXPIRY_MS) * 1_000_000n).toString();
    let request: DkimKeeperRequest;
    try {
      request = await this.deps.view<DkimKeeperRequest>(this.deps.contract, "keeper_request", { changes, nonce: keepers.nonce, expires_at: expires });
    } catch (error) {
      throw new KeeperError(400, "invalid_change", `The contract refused these changes: ${String(error).match(/ERR_[A-Z_]+/)?.[0] ?? "invalid"}`);
    }
    return { request, typed_data: dkimKeeperTypedData(request), keepers };
  }

  /** Checks each signature as the contract will, then relays the change. */
  async act(input: { changes: DkimKeeperChange[]; nonce: string; expires_at: string; approvals: Array<{ signer: string; signature: string }> }) {
    const [keepers, request] = await Promise.all([
      this.deps.view<KeepersView>(this.deps.contract, "keepers", {}),
      this.deps.view<DkimKeeperRequest>(this.deps.contract, "keeper_request", { changes: input.changes, nonce: input.nonce, expires_at: input.expires_at }),
    ]);
    if (input.nonce !== keepers.nonce) throw new KeeperError(409, "stale_change", "Another change was made since this one was signed: ask again");
    const typed = dkimKeeperTypedData(request);
    const { EIP712Domain: _, ...types } = typed.types;
    const signed = new Set<string>();
    const approvals = [];
    for (const approval of input.approvals) {
      const claimed = approval.signer.toLowerCase();
      if (!keepers.keepers.includes(claimed)) throw new KeeperError(400, "not_a_keeper", `${approval.signer} is not a keeper`);
      const signature = approval.signature.startsWith("0x") ? approval.signature : `0x${Buffer.from(approval.signature, "base64").toString("hex")}`;
      if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new KeeperError(400, "invalid_signature", "A signature is 65 bytes");
      const recovered = await recoverTypedDataAddress({
        domain: typed.domain,
        types,
        primaryType: typed.primaryType,
        message: { ...typed.message, nonce: BigInt(typed.message.nonce), expiresAt: BigInt(typed.message.expiresAt), challenge: typed.message.challenge as `0x${string}` },
        signature: signature as `0x${string}`,
      }).catch(() => null);
      if (!recovered || `evm:${recovered.toLowerCase()}` !== claimed) throw new KeeperError(400, "invalid_signature", `${approval.signer}: the signature is not over this change`);
      signed.add(claimed);
      approvals.push({ signer: claimed, signature: Buffer.from(signature.slice(2), "hex").toString("base64") });
    }
    if (signed.size < keepers.threshold) throw new KeeperError(400, "below_threshold", `${keepers.threshold} keepers must sign; ${signed.size} did`);
    const outcome = await this.deps.call(this.deps.contract, "keeper_act", { changes: input.changes, nonce: input.nonce, expires_at: input.expires_at, approvals });
    if (outcome.failure) throw new KeeperError(422, "relay_refused", `Refused on chain (${outcome.failure.match(/ERR_[A-Z_]+/)?.[0] ?? "see the transaction"})`);
    return { transaction: outcome.hash, ...(await this.overview()) };
  }
}
