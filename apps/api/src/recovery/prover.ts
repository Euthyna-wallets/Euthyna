/**
 * Proves a received email with the circuit of circuits/email-recovery (noir_js + bb.js, zero
 * knowledge, Keccak transcript, as the contract verifies). The email arrives at the recovery
 * address (recover.euthyna.io, Cloudflare Email Routing and its Worker); it is proved here and
 * then forgotten: nothing of it is kept, and the proof reveals only a salted hash of the sender
 * address, its mail domain and the subject.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { circuitInputs, dkimKeyHash, EMAIL_RECOVERY_BYTECODE_SHA256, modulusFromDkimRecord, PROOF_TARGET, publicInputBytes, readPublicInputs, senderDkim } from "@euthyna/core/email-proof";
import { Noir } from "@noir-lang/noir_js";

import type { DkimKeySource } from "./email.js";

export type EmailProof = { proof: string; public_inputs: string; domain: string; subject: string };

let compiled: { bytecode: string } | null = null;

/** The compiled circuit, checked against the hash its verification key was built from. */
function circuit(): { bytecode: string } {
  if (compiled) return compiled;
  const path = resolve(import.meta.dirname, "../../circuits/email_recovery.json");
  const read = JSON.parse(readFileSync(path, "utf8")) as { bytecode: string };
  const hash = createHash("sha256").update(read.bytecode).digest("hex");
  if (hash !== EMAIL_RECOVERY_BYTECODE_SHA256) throw new Error(`${path} is not the circuit the contract verifies`);
  compiled = read;
  return read;
}

export class ProofError extends Error {
  constructor(readonly code: "no_dkim" | "unknown_key" | "unprovable", message: string) {
    super(message);
  }
}

/**
 * Proves `eml` with `salt`. Of the sender's DKIM records, the first whose key the recovery
 * contract accepts now (`usable`) is used: a proof with any other key would be refused on chain.
 */
export async function proveEmail(eml: string, salt: string, keys: DkimKeySource, usable: (domain: string, keyHash: string) => Promise<boolean>): Promise<EmailProof> {
  let dkim;
  try {
    dkim = senderDkim(eml);
  } catch {
    throw new ProofError("no_dkim", "The email carries no DKIM signature from its sender's domain");
  }
  const records = await keys(dkim.domain, dkim.selector);
  let modulus: bigint | null = null;
  for (const record of records) {
    let candidate: bigint;
    try {
      candidate = modulusFromDkimRecord(record);
    } catch {
      continue;
    }
    if (await usable(dkim.domain, await dkimKeyHash(candidate))) {
      modulus = candidate;
      break;
    }
  }
  if (modulus === null) throw new ProofError("unknown_key", `The recovery contract does not accept ${dkim.domain}'s key (${dkim.selector}) yet`);
  let inputs;
  try {
    inputs = circuitInputs(eml, modulus, salt).inputs;
  } catch (error) {
    throw new ProofError("unprovable", error instanceof Error ? error.message : "The email cannot be proved");
  }
  const compiledCircuit = circuit();
  const { witness } = await new Noir(compiledCircuit as never).execute(inputs as never);
  const api = await Barretenberg.new({ threads: 2 });
  try {
    const proof = await new UltraHonkBackend(compiledCircuit.bytecode, api).generateProof(witness, { verifierTarget: PROOF_TARGET });
    const stated = readPublicInputs(proof.publicInputs);
    return {
      proof: Buffer.from(proof.proof).toString("base64"),
      public_inputs: Buffer.from(publicInputBytes(proof.publicInputs)).toString("base64"),
      domain: stated.domain,
      subject: stated.subject,
    };
  } finally {
    await api.destroy();
  }
}
