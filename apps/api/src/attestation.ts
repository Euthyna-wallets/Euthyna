/**
 * Euthyna's attestation that a transaction a vault signed was mined, for the chains NEAR MPC
 * does not attest (Ethereum, Bitcoin). The vault checks it against the key Nomos names
 * (`settle_attested`): it ends an operation whose transaction the vault holds and returns no
 * budget, so the worst a wrong one does is free a wallet too early.
 */
import { createPrivateKey, createPublicKey, sign } from "node:crypto";

/** EVM chains NEAR MPC attests (`foreign::attestable` in the vault): their proof is the only way there. */
const MPC_ATTESTED = new Set([84532, 8453, 421614, 42161, 97, 56, 80002, 137, 43113, 43114]);
export const mpcAttests = (chainId: number) => MPC_ATTESTED.has(chainId);

/** Exactly the vault's `attestation_message`. */
export function attestationMessage(vault: string, opId: Uint8Array, chainId: number, txHash: Uint8Array, cancellation: boolean): Buffer {
  if (opId.length !== 32 || txHash.length !== 32) throw new Error("an operation id and a transaction hash are 32 bytes");
  const name = Buffer.from(vault, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(name.length);
  const chain = Buffer.alloc(8);
  chain.writeBigUInt64LE(BigInt(chainId));
  return Buffer.concat([Buffer.from("euthyna-settle/1\n"), length, name, opId, chain, txHash, Buffer.from([cancellation ? 1 : 0])]);
}

export type Attester = {
  /** The key Nomos must name (hex, 32 bytes). */
  publicKey: string;
  /** The attestation, in base64 as the vault takes it. */
  attest(vault: string, opId: Uint8Array, chainId: number, txHash: Uint8Array, cancellation: boolean): string;
};

/** The attester of a 32-byte Ed25519 seed (hex). */
export function attesterOf(seedHex: string): Attester {
  if (!/^[0-9a-f]{64}$/.test(seedHex)) throw new Error("ATTESTER_PRIVATE_KEY: 32 bytes in hex");
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(key).export({ type: "spki", format: "der" }).subarray(12).toString("hex");
  return { publicKey, attest: (vault, opId, chainId, txHash, cancellation) => sign(null, attestationMessage(vault, opId, chainId, txHash, cancellation), key).toString("base64") };
}
