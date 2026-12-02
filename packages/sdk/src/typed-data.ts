/**
 * EIP-712 messages a dApp asks the account to sign (`eth_signTypedData_v4`), read before the owners
 * approve them: the domain separator and the struct hash the vault takes (it computes the digest
 * itself), and what the message does, in words.
 *
 * Refused, never guessed: a message without a chain id (it could be replayed on any chain), a
 * permit, Permit2 approval or CoW order that runs more than 31 days, a CoW order paying another
 * address, a permit for another owner. Unlimited amounts are said plainly.
 *
 * Addresses: Permit2, the same on every EVM chain (github.com/Uniswap/permit2); CoW Protocol's
 * GPv2Settlement (docs.cow.fi, reference/contracts/core).
 */
import { getTypesForEIP712Domain, hexToBytes, hashDomain, hashStruct, hashTypedData, isAddress, keccak256, concat, type Hex, type TypedDataDomain } from "viem";

export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const COW_SETTLEMENT = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41";
const MAX_UINT256 = 2n ** 256n - 1n;
const MAX_UINT160 = 2n ** 160n - 1n;
/** The furthest a signed approval or order may run. */
export const MAX_TYPED_DATA_DAYS = 31;

type Field = { name: string; type: string };
export type TypedDataInput = { domain: TypedDataDomain; types: Record<string, Field[]>; primaryType: string; message: Record<string, unknown> };
export type ReadTypedData = { domainSeparator: Hex; structHash: Hex; digest: Hex; chainId: number; title: string; details: string[] };

export class TypedDataRefused extends Error {}

const same = (a: unknown, b: string) => typeof a === "string" && isAddress(a) && a.toLowerCase() === b.toLowerCase();
const big = (value: unknown): bigint => {
  try {
    return BigInt(value as string | number | bigint);
  } catch {
    throw new TypedDataRefused("an amount that is not a number");
  }
};
const amount = (value: unknown, max: bigint) => (big(value) >= max ? "an unlimited amount" : `${big(value)} (token units)`);
const date = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** The JSON `eth_signTypedData_v4` carries, as a string or an object. */
export function parseTypedData(raw: unknown): TypedDataInput {
  const value = typeof raw === "string" ? (() => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new TypedDataRefused("the message is not JSON");
    }
  })() : raw;
  const input = value as Partial<TypedDataInput> | null;
  if (!input || typeof input !== "object" || !input.domain || !input.types || typeof input.primaryType !== "string" || !input.message || typeof input.message !== "object") {
    throw new TypedDataRefused("not an EIP-712 message (domain, types, primaryType and message)");
  }
  if (input.primaryType === "EIP712Domain") throw new TypedDataRefused("the domain itself is not a message to sign");
  return input as TypedDataInput;
}

/**
 * The hashes the vault takes and what the message does. `account` is the account's EVM address,
 * `now` the time the owners decide at.
 */
export function readTypedData(raw: unknown, account: string, now: Date): ReadTypedData {
  const input = parseTypedData(raw);
  const chainId = input.domain.chainId === undefined ? NaN : Number(input.domain.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new TypedDataRefused("the message names no chain (it could be replayed on any chain)");
  const { EIP712Domain: domainFields, ...types } = input.types;
  let domainSeparator: Hex;
  let structHash: Hex;
  try {
    // The domain's fields as the dApp typed them, or as its signer derives them from the domain.
    const domainTypes = domainFields ?? getTypesForEIP712Domain({ domain: input.domain });
    domainSeparator = hashDomain({ domain: input.domain, types: { EIP712Domain: domainTypes, ...types } } as never);
    structHash = hashStruct({ data: input.message, primaryType: input.primaryType, types } as never);
  } catch (error) {
    throw new TypedDataRefused(`the message does not match its types (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`);
  }
  const digest = keccak256(concat(["0x1901", domainSeparator, structHash]));
  if (!domainFields && digest !== hashTypedData({ domain: input.domain, types, primaryType: input.primaryType, message: input.message } as never)) {
    throw new TypedDataRefused("the message hashes differently than its signer would");
  }
  const limit = BigInt(Math.floor(now.getTime() / 1000) + MAX_TYPED_DATA_DAYS * 86_400);
  const within = (seconds: unknown, what: string) => {
    if (big(seconds) > limit) throw new TypedDataRefused(`${what} runs past ${MAX_TYPED_DATA_DAYS} days`);
    return date(big(seconds));
  };
  const m = input.message;
  const contract = String(input.domain.verifyingContract ?? "");
  const where = `${input.domain.name ?? "a contract"}${contract ? ` (${contract})` : ""}, chain ${chainId}`;
  let title: string;
  let details: string[];
  if (input.primaryType === "Permit" && "spender" in m && "value" in m && "deadline" in m) {
    if ("owner" in m && !same(m.owner, account)) throw new TypedDataRefused("a permit for another owner than this account");
    title = `Allow ${String(m.spender)} to spend ${amount(m.value, MAX_UINT256)} of ${contract}`;
    details = [`Permit (ERC-2612) on ${where}`, `Valid until ${within(m.deadline, "the permit")}`];
  } else if (same(contract, PERMIT2) && (input.primaryType === "PermitSingle" || input.primaryType === "PermitBatch")) {
    const list = (input.primaryType === "PermitSingle" ? [m.details] : (m.details as unknown[])) as Array<Record<string, unknown>>;
    title = `Permit2: allow ${String(m.spender)} to spend ${list.length === 1 ? "a token" : `${list.length} tokens`}`;
    details = [
      ...list.map((item) => `${String(item.token)}: ${amount(item.amount, MAX_UINT160)}, until ${within(item.expiration, "the approval")}`),
      `Signature valid until ${within(m.sigDeadline, "the signature")}`,
      `On chain ${chainId}`,
    ];
  } else if (same(contract, PERMIT2) && (input.primaryType === "PermitTransferFrom" || input.primaryType === "PermitBatchTransferFrom" || input.primaryType.startsWith("PermitWitness"))) {
    const permitted = (Array.isArray(m.permitted) ? m.permitted : [m.permitted]) as Array<Record<string, unknown>>;
    title = `Permit2: let ${String(m.spender)} take ${permitted.map((item) => `${amount(item.amount, MAX_UINT256)} of ${String(item.token)}`).join(", ")} once`;
    details = [`Valid until ${within(m.deadline, "the transfer")}`, `On chain ${chainId}`];
  } else if (same(contract, COW_SETTLEMENT) && input.primaryType === "Order") {
    const receiver = String(m.receiver ?? "");
    if (!same(receiver, "0x0000000000000000000000000000000000000000") && !same(receiver, account)) {
      throw new TypedDataRefused("a CoW order paying another address than this account");
    }
    title = `CoW Swap: sell ${String(m.sellAmount)} of ${String(m.sellToken)} for at least ${String(m.buyAmount)} of ${String(m.buyToken)}`;
    details = [`${m.kind === "buy" ? "Buy" : "Sell"} order, ${m.partiallyFillable ? "partly fillable" : "filled at once"}, paid to this account`, `Valid until ${within(m.validTo, "the order")}`, `On chain ${chainId}`];
  } else {
    title = `Sign ${input.primaryType} for ${where}`;
    details = Object.entries(m).slice(0, 8).map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value).slice(0, 120) : String(value).slice(0, 120)}`);
  }
  return { domainSeparator, structHash, digest, chainId, title, details: [...details, "Signed after the veto window by the account's EVM address."] };
}

/** `r ‖ s ‖ v` as the vault stores it (base64), in the hex form dApps take. */
export function typedDataSignatureHex(base64: string): Hex {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  if (bytes.length !== 65) throw new Error("a signature is 65 bytes");
  return `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}


/** The vault's intent (`typed_roles.rs`) as JSON: addresses and hashes as byte arrays, amounts as strings. */
export type VaultTypedIntent =
  | { Permit2Single: { chain_id: number; token: number[]; amount: string; expiration: number; nonce: number; spender: number[]; sig_deadline: number } }
  | { CowOrder: { chain_id: number; sell_token: number[]; buy_token: number[]; sell_amount: string; buy_amount: string; valid_to: number; app_data: number[]; fee_amount: string; kind: "Sell" | "Buy"; partially_fillable: boolean } };

const toBytes = (hex: unknown, length: number, what: string): number[] => {
  if (typeof hex !== "string" || !new RegExp(`^0x[0-9a-fA-F]{${length * 2}}$`).test(hex)) throw new TypedDataRefused(`${what}: ${length} bytes in hex`);
  return Array.from(hexToBytes(hex as Hex));
};
const small = (value: unknown, what: string): number => {
  const number = Number(big(value));
  if (!Number.isSafeInteger(number) || number < 0) throw new TypedDataRefused(`${what}: out of range`);
  return number;
};

/**
 * What an agent sends `sign_typed_data` for a dApp's message: a Permit2 `PermitSingle` or a CoW
 * `Order`, read from `eth_signTypedData_v4`'s JSON. The vault writes the message again from these
 * fields, so a field the dApp set differently than the vault would (a CoW receiver, the balances)
 * is refused here rather than signed into a different message.
 */
export function vaultTypedIntent(raw: unknown): VaultTypedIntent {
  const input = parseTypedData(raw);
  const chainId = small(input.domain.chainId, "chainId");
  const contract = String(input.domain.verifyingContract ?? "");
  const m = input.message;
  if (same(contract, PERMIT2) && input.primaryType === "PermitSingle" && input.domain.name === "Permit2") {
    const details = m.details as Record<string, unknown>;
    return { Permit2Single: {
      chain_id: chainId,
      token: toBytes(details.token, 20, "token"),
      amount: big(details.amount).toString(),
      expiration: small(details.expiration, "expiration"),
      nonce: small(details.nonce, "nonce"),
      spender: toBytes(m.spender, 20, "spender"),
      sig_deadline: small(m.sigDeadline, "sigDeadline"),
    } };
  }
  if (same(contract, COW_SETTLEMENT) && input.primaryType === "Order" && input.domain.name === "Gnosis Protocol" && input.domain.version === "v2") {
    if (!same(m.receiver, "0x0000000000000000000000000000000000000000")) throw new TypedDataRefused("the vault signs CoW orders paid to the account (receiver zero)");
    if (m.sellTokenBalance !== "erc20" || m.buyTokenBalance !== "erc20") throw new TypedDataRefused("the vault signs CoW orders with erc20 balances");
    if (m.kind !== "sell" && m.kind !== "buy") throw new TypedDataRefused("a CoW order is a sell or a buy");
    return { CowOrder: {
      chain_id: chainId,
      sell_token: toBytes(m.sellToken, 20, "sellToken"),
      buy_token: toBytes(m.buyToken, 20, "buyToken"),
      sell_amount: big(m.sellAmount).toString(),
      buy_amount: big(m.buyAmount).toString(),
      valid_to: small(m.validTo, "validTo"),
      app_data: toBytes(m.appData, 32, "appData"),
      fee_amount: big(m.feeAmount).toString(),
      kind: m.kind === "sell" ? "Sell" : "Buy",
      partially_fillable: Boolean(m.partiallyFillable),
    } };
  }
  throw new TypedDataRefused("an agent signs Permit2 approvals (PermitSingle) and CoW orders only");
}
