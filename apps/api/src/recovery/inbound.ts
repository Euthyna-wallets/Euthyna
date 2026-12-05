/**
 * Mailbox guardians of a vault, through emails received at the recovery address.
 *
 * Cloudflare Email Routing hands each email sent to the address to a Worker
 * (workers/recovery-inbound), which posts it here. The subject says what the sender asks:
 *
 * - `euthyna guardian vault:<vault>`: the mailbox offers to be one of the vault's guardians. It is
 *   proved (salt derived from the vault) and the recovery contract reads its salted hash
 *   (`vault_guardian`); the vault's owners then name it with an owner action. Nothing is recorded
 *   on chain by this email.
 * - `euthyna recovery vault:<vault> <code>`: a guardian approves the recovery someone asked for on
 *   the recovery page; `code` binds the email to the new owners asked for. The proof goes to the
 *   recovery contract, which approves for that mailbox in the vault.
 *
 * Nothing of an email is kept: neither its address nor its content. What is kept, in memory and
 * for a few hours, is what the pages show: the proved mailbox's hash and domain, and each
 * recovery request's state. A restart forgets them; the chain keeps what counts.
 */
import { guardianSalt, readRecoverySubject, vaultRecoverySubject } from "@euthyna/core/email-proof";

import type { DkimKeySource } from "./email.js";
import { ProofError, type EmailProof } from "./prover.js";

export type VaultOwnersInput = { owners: string[]; threshold: number };

export interface InboundDeps {
  /** The recovery contract (contracts/email-recovery). */
  contract: string;
  /** The address guardians write to, as shown to people. */
  address: string;
  view<T>(account: string, method: string, args: Record<string, unknown>): Promise<T>;
  call(account: string, method: string, args: Record<string, unknown>): Promise<{ hash: string; failure: string | null }>;
  /** Whether this server opened `vault` (only those are proved: proving costs seconds of CPU). */
  knownVault(vault: string): Promise<boolean>;
  prove(eml: string, salt: string, keys: DkimKeySource, usable: (domain: string, keyHash: string) => Promise<boolean>): Promise<EmailProof>;
  keys: DkimKeySource;
  now(): Date;
}

type GuardianProof = { identity: string; domain: string; proved_at: string };
type RecoveryRequest = {
  vault: string;
  code: string;
  owners: VaultOwnersInput;
  asked_at: string;
  state: "waiting_for_email" | "proving" | "approved" | "refused";
  transaction: string | null;
  error: string | null;
};

const GUARDIAN_TTL_MS = 6 * 3600_000;
const REQUEST_TTL_MS = 3 * 24 * 3600_000;
const MAX_ENTRIES = 5_000;

export class InboundError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 422 | 429, readonly code: string, message: string) {
    super(message);
  }
}

function subjectOf(eml: string): string | null {
  const head = eml.split(/\r?\n\r?\n/, 1)[0] ?? "";
  // Unfold continuation lines, then find the first Subject header.
  const unfolded = head.replace(/\r?\n[ \t]+/g, " ");
  const line = unfolded.split(/\r?\n/).find((item) => /^subject:/i.test(item));
  return line ? line.slice("subject:".length).trim() : null;
}

function prune<V extends { at: number }>(map: Map<string, V>, ttl: number, now: number) {
  for (const [key, value] of map) if (now - value.at > ttl) map.delete(key);
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value!);
}

export class InboundRecovery {
  private readonly guardians = new Map<string, GuardianProof & { at: number }>();
  private readonly requests = new Map<string, RecoveryRequest & { at: number }>();

  constructor(private readonly deps: InboundDeps) {}

  private usable = async (domain: string, keyHash: string) =>
    (await this.deps.view<string[]>(this.deps.contract, "dkim_keys", { domain })).includes(keyHash);

  /** The latest mailbox proved for `vault`'s guardians, for its owners to name it. */
  guardianOf(vault: string): GuardianProof | null {
    prune(this.guardians, GUARDIAN_TTL_MS, this.deps.now().getTime());
    const found = this.guardians.get(vault);
    return found ? { identity: found.identity, domain: found.domain, proved_at: found.proved_at } : null;
  }

  /** What to send to offer a mailbox as `vault`'s guardian. */
  guardianInstructions(vault: string) {
    return { to: this.deps.address, subject: `euthyna guardian vault:${vault}` };
  }

  /**
   * Someone who lost the keys asks that `owners` become `vault`'s owners: the subject each
   * guardian mailbox sends. The vault computes the challenge, so it binds exactly these owners.
   */
  async ask(vault: string, owners: VaultOwnersInput) {
    if (!(await this.deps.knownVault(vault))) throw new InboundError(404, "account_not_found", "No account with mailbox guardians at this address");
    const settings = await this.deps.view<{ guardians: Array<Record<string, unknown>> } | null>(vault, "get_recovery", {});
    if (!settings?.guardians.some((guardian) => "Email" in guardian)) throw new InboundError(409, "no_mailbox_guardian", "This account has no mailbox guardian");
    let challenge: string;
    try {
      challenge = await this.deps.view<string>(vault, "recovery_challenge", { owners });
    } catch (error) {
      throw new InboundError(400, "invalid_owners", `The vault refused these owners: ${String(error).match(/ERR_[A-Z_]+/)?.[0] ?? "invalid"}`);
    }
    const subject = vaultRecoverySubject(vault, challenge);
    const code = challenge.slice(0, 16).toLowerCase();
    const now = this.deps.now();
    prune(this.requests, REQUEST_TTL_MS, now.getTime());
    const key = `${vault} ${code}`;
    if (!this.requests.has(key)) {
      this.requests.set(key, { vault, code, owners, asked_at: now.toISOString(), state: "waiting_for_email", transaction: null, error: null, at: now.getTime() });
    }
    return { to: this.deps.address, subject, code };
  }

  /** A recovery request's state, and the vault's own (approvals, delay). */
  async status(vault: string, code: string) {
    const request = this.requests.get(`${vault} ${code.toLowerCase()}`);
    if (!request) throw new InboundError(404, "request_not_found", "No such recovery request (it may have expired: ask again)");
    const [state, pending] = await Promise.all([
      this.deps.view<unknown>(vault, "recovery_state", {}).catch(() => null),
      this.deps.view<number>(vault, "recovery_approvals", { owners: request.owners }).catch(() => null),
    ]);
    const { at: _, owners: __, ...shown } = request;
    return { ...shown, vault_recovery: state, approvals: pending };
  }

  /**
   * An email received at the recovery address. Answers at once with what it read; the proof
   * (several seconds) and the relay run after.
   */
  async receive(eml: string): Promise<{ accepted: boolean; kind?: "guardian" | "recovery" }> {
    const subject = subjectOf(eml);
    const asked = subject ? readRecoverySubject(subject) : null;
    if (!asked) return { accepted: false };
    if (!(await this.deps.knownVault(asked.vault))) return { accepted: false };
    if (asked.kind === "guardian") {
      void this.proveGuardian(eml, asked.vault).catch(() => undefined);
      return { accepted: true, kind: "guardian" };
    }
    const request = this.requests.get(`${asked.vault} ${asked.code}`);
    if (!request) return { accepted: false };
    request.state = "proving";
    request.error = null;
    void this.approve(eml, request).catch((error: unknown) => {
      request.state = "refused";
      request.error = error instanceof ProofError || error instanceof InboundError ? error.message : "The email could not be proved";
    });
    return { accepted: true, kind: "recovery" };
  }

  private async proveGuardian(eml: string, vault: string) {
    const proof = await this.deps.prove(eml, await guardianSalt(vault), this.deps.keys, this.usable);
    const stated = await this.deps.view<{ identity: string; domain: string }>(this.deps.contract, "vault_guardian", { vault, proof: proof.proof, public_inputs: proof.public_inputs });
    const now = this.deps.now();
    prune(this.guardians, GUARDIAN_TTL_MS, now.getTime());
    this.guardians.set(vault, { identity: stated.identity, domain: stated.domain, proved_at: now.toISOString(), at: now.getTime() });
  }

  private async approve(eml: string, request: RecoveryRequest) {
    const proof = await this.deps.prove(eml, await guardianSalt(request.vault), this.deps.keys, this.usable);
    const outcome = await this.deps.call(this.deps.contract, "approve_vault_recovery", {
      vault: request.vault,
      owners: request.owners,
      challenge: request.code,
      proof: proof.proof,
      public_inputs: proof.public_inputs,
    });
    if (outcome.failure) throw new InboundError(422, "relay_refused", `Refused on chain (${outcome.failure.match(/ERR_[A-Z_]+/)?.[0] ?? "see the transaction"})`);
    request.state = "approved";
    request.transaction = outcome.hash;
  }
}
