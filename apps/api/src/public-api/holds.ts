/**
 * What the vault holds for a person (vault version 13): agents' operations waiting for a co-signer
 * and/or their role's delay (`list_held_operations`), and the EIP-712 signatures an agent obtained
 * that may still be used (`get_live_typed_data`). Views of the vault's own state: nothing is kept here.
 */
export type HeldOnChain = {
  op_id: number[];
  kind: string | { NearCall: { gas_tgas: number } };
  role: string;
  member: string;
  needs_cosign: boolean;
  cosigned_by: string | null;
  release_after_ns: string;
  expires_at_ns: string;
};

export type HeldOperationView = {
  id: string;
  kind: "typed_data" | "hyperliquid" | "near_transfer" | "near_call" | "solana" | "solana_program" | "unknown";
  role: string;
  member: string;
  waiting_for: Array<"co-signature" | "delay">;
  needs_cosign: boolean;
  cosigned_by: string | null;
  release_after: string;
  expires_at: string;
};

const KINDS: Record<string, HeldOperationView["kind"]> = {
  TypedData: "typed_data",
  Hyperliquid: "hyperliquid",
  NearTransfer: "near_transfer",
  NearCall: "near_call",
  Solana: "solana",
  SolanaProgram: "solana_program",
};

const hex = (bytes: number[]) => `0x${Buffer.from(bytes).toString("hex")}`;
const iso = (ns: string) => new Date(Number(BigInt(ns) / 1_000_000n)).toISOString();

export function heldOperationView(hold: HeldOnChain, nowMs: number): HeldOperationView {
  const name = typeof hold.kind === "string" ? hold.kind : Object.keys(hold.kind)[0] ?? "";
  const waiting_for: HeldOperationView["waiting_for"] = [];
  if (hold.needs_cosign && !hold.cosigned_by) waiting_for.push("co-signature");
  if (BigInt(hold.release_after_ns) > BigInt(nowMs) * 1_000_000n) waiting_for.push("delay");
  return {
    id: hex(hold.op_id),
    kind: KINDS[name] ?? "unknown",
    role: hold.role,
    member: hold.member,
    waiting_for,
    needs_cosign: hold.needs_cosign,
    cosigned_by: hold.cosigned_by,
    release_after: iso(hold.release_after_ns),
    expires_at: iso(hold.expires_at_ns),
  };
}

type Address = number[];
export type TypedOperationOnChain = {
  op_id: number[];
  intent: {
    Permit2Single?: { chain_id: number; token: Address; amount: string; expiration: number; spender: Address; sig_deadline: number };
    CowOrder?: { chain_id: number; sell_token: Address; buy_token: Address; sell_amount: string; buy_amount: string; valid_to: number; kind: "Sell" | "Buy" };
  };
  signature: unknown | null;
};

export type LiveSignatureView =
  | { id: string; kind: "cow_order"; chain_id: number; valid_until: string; sell_token: string; buy_token: string; sell_amount: string; buy_amount: string; side: "sell" | "buy"; signed: boolean }
  | { id: string; kind: "permit2"; chain_id: number; valid_until: string; token: string; spender: string; amount: string; signed: boolean }
  | { id: string; kind: "unknown"; valid_until: string };

export function liveSignatureView(live: { op_id: number[]; valid_until: number }, op: TypedOperationOnChain | null): LiveSignatureView {
  const base = { id: hex(live.op_id), valid_until: new Date(live.valid_until * 1000).toISOString() };
  const order = op?.intent.CowOrder;
  if (order) {
    return { ...base, kind: "cow_order", chain_id: order.chain_id, sell_token: hex(order.sell_token), buy_token: hex(order.buy_token), sell_amount: order.sell_amount, buy_amount: order.buy_amount, side: order.kind === "Buy" ? "buy" : "sell", signed: op.signature !== null };
  }
  const permit = op?.intent.Permit2Single;
  if (permit) {
    return { ...base, kind: "permit2", chain_id: permit.chain_id, token: hex(permit.token), spender: hex(permit.spender), amount: permit.amount, signed: op.signature !== null };
  }
  return { ...base, kind: "unknown" };
}
