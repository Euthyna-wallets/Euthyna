/**
 * NEP-366 delegate actions, written in any JavaScript runtime (no Node built-ins): the borsh of a
 * DelegateAction holding one function call, and what the sender's key signs,
 * sha256(NEP-461 prefix + delegate action), as NEAR wallets and the protocol do.
 */
import { sha256 } from "viem";

import { base58Decode } from "./solana.js";

/** NEP-461: signed delegate actions are prefixed with 2^30 + 366 (u32, little endian). */
export const NEP366_PREFIX = 2 ** 30 + 366;
class Borsh {
  private readonly out: number[] = [];
  u8(value: number) {
    this.out.push(value & 0xff);
  }
  u32(value: number) {
    for (let index = 0; index < 4; index += 1) this.out.push((value >>> (8 * index)) & 0xff);
  }
  uint(value: bigint, bytes: number) {
    if (value < 0n || value >= 1n << BigInt(8 * bytes)) throw new Error(`borsh: ${value} does not fit in ${bytes} bytes`);
    for (let index = 0; index < bytes; index += 1) this.out.push(Number((value >> BigInt(8 * index)) & 0xffn));
  }
  fixed(bytes: Uint8Array) {
    this.out.push(...bytes);
  }
  vec(bytes: Uint8Array) {
    this.u32(bytes.length);
    this.fixed(bytes);
  }
  string(text: string) {
    this.vec(new TextEncoder().encode(text));
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

/** "ed25519:<base58>" -> the 32 key bytes. */
export function ed25519KeyBytes(publicKey: string): Uint8Array {
  const match = /^ed25519:([1-9A-HJ-NP-Za-km-z]{43,44})$/.exec(publicKey);
  if (!match) throw new Error("only ed25519 keys (ed25519:<base58>) can sign a delegate");
  const bytes = base58Decode(match[1]!);
  if (bytes.length !== 32) throw new Error("an ed25519 public key is 32 bytes");
  return bytes;
}

export type DelegateInput = {
  senderId: string;
  receiverId: string;
  methodName: string;
  args: Uint8Array;
  gas: bigint;
  deposit: bigint;
  nonce: bigint;
  maxBlockHeight: bigint;
  publicKey: Uint8Array;
};

/** Borsh of a DelegateAction holding one FunctionCall (nearcore's layout). */
export function encodeDelegateAction(input: DelegateInput): Uint8Array {
  const writer = new Borsh();
  writer.string(input.senderId);
  writer.string(input.receiverId);
  writer.u32(1); // one action
  writer.u8(2); // Action::FunctionCall
  writer.string(input.methodName);
  writer.vec(input.args);
  writer.uint(input.gas, 8);
  writer.uint(input.deposit, 16);
  writer.uint(input.nonce, 8);
  writer.uint(input.maxBlockHeight, 8);
  writer.u8(0); // ed25519
  writer.fixed(input.publicKey);
  return writer.bytes();
}

/** What the key signs: sha256(u32le(2^30 + 366) || borsh(delegate action)). */
export function delegateSigningHash(delegateBorsh: Uint8Array): Uint8Array {
  const prefixed = new Uint8Array(4 + delegateBorsh.length);
  new DataView(prefixed.buffer).setUint32(0, NEP366_PREFIX, true);
  prefixed.set(delegateBorsh, 4);
  return sha256(prefixed, "bytes");
}
