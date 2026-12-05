import { compileRole, type RoleBlock, type RuleChange } from "@euthyna/core/roles";

import { BASE_PROFILE as BASE_SEPOLIA } from "../evm-chains.js";
import { SOLANA_DEVNET } from "@euthyna/sdk/solana";
import { formatUnits, getAddress } from "viem";
import { z } from "zod";

import { ApiError } from "./errors.js";
import { resolveNetwork, type ServerNetwork } from "./networks.js";
import { PAYEE_LIST } from "./owner-actions.js";

/**
 * Kits (`Kit` in api/openapi.yaml): ready-made roles under one profile. Applying a kit is one
 * owner action that creates each of its roles, named `<profile>-<kit role>`, as the console's
 * role builder compiles them (`compileRole`, the presets of contracts/omniroles-conditions).
 * A member given the profile is given each of those roles.
 *
 * Budgets are per chain: a budget that holds across chains needs a price the vault reads, which
 * is not decided yet (#245). A kit given the same budget on two chains gives each chain that
 * budget.
 */

const MAX_DAYS = 90;
/** A queued rule change takes 20 Tgas of the owners' proposal; past this many it may not fit. */
const MAX_CHANGES = 12;

const baseUnits = z.string().regex(/^[1-9]\d{0,38}$/, "a positive integer of base units");
const budget = z.strictObject({
  amount: baseUnits.describe("In the token's base units: 5000000 is 5 USDC."),
  period_seconds: z.number().int().min(60).max(MAX_DAYS * 86_400).describe("The budget refills in full after this many seconds."),
});
const evmAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const solanaAddress = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const label = z.string().min(1).max(64);

const paymentsSchema = z.strictObject({
  token: z.enum(["USDC", "EURC"]).default("USDC").describe("The same token on each chain."),
  budget: budget.describe("On each chain the kit covers."),
  payees: z.array(z.strictObject({ address: evmAddress, label })).max(32).default([])
    .describe("Added to the account's payees. On EVM chains the role pays any payee of the account."),
  solana_recipients: z.array(z.strictObject({ address: solanaAddress, label })).max(32).default([])
    .describe("Wallets the solana role may pay. None: no solana role."),
});
const defiSchema = z.strictObject({
  swap: z.strictObject({ budget: budget.describe("In USDC.") }).optional().describe("Swap USDC for WETH on Uniswap V3; the WETH returns to the account."),
  wrap: z.strictObject({ budget: budget.describe("In ETH (wei).") }).optional().describe("Wrap ETH into WETH and unwrap it, in the account."),
  yield: z.strictObject({ budget: budget.describe("In WETH (wei).") }).optional().describe("Deposit WETH on Aave V3 and withdraw it, to the account only."),
}).refine((value) => value.swap || value.wrap || value.yield, "at least one of swap, wrap or yield");

type KitRole = { name: string; summary: string };
type Kit<S extends z.ZodType> = {
  id: string;
  name: string;
  description: string;
  roles: KitRole[];
  schema: S;
  /** The blocks of each role, by kit role name; a role with none is not created. */
  blocks: (parameters: z.output<S>) => Record<string, RoleBlock[]>;
  /** Changes besides the roles' own, in the same action. */
  extra?: (parameters: z.output<S>) => RuleChange[];
  suppliersOnly?: string[];
};

const tokenAddress = (symbol: string) => {
  const token = BASE_SEPOLIA.tokens.find((item) => item.symbol === symbol);
  if (!token) throw new Error(`no ${symbol} on ${BASE_SEPOLIA.name}`);
  return token;
};
const WETH = tokenAddress("WETH");
const USDC = tokenAddress("USDC");
/** compileRole takes budgets in token units and days. */
const units = (value: z.output<typeof budget>, decimals: number) => ({ amount: formatUnits(BigInt(value.amount), decimals), periodDays: value.period_seconds / 86_400 });
const solanaDecimals = (symbol: string) => SOLANA_DEVNET.tokens.find((token) => token.symbol === symbol)!.decimals;

const payments: Kit<typeof paymentsSchema> = {
  id: "payments",
  name: "Supplier payments",
  description: "Pay the account's payees on Base, and listed wallets on Solana, each chain within the same budget.",
  roles: [
    { name: "base", summary: "Send the token to the account's payees on Base, within the budget." },
    { name: "solana", summary: "Send the token to the listed Solana wallets, within the budget." },
  ],
  schema: paymentsSchema,
  blocks: (p) => ({
    base: [{ kind: "payments", token: tokenAddress(p.token).address, recipients: [], budget: units(p.budget, tokenAddress(p.token).decimals) }],
    solana: p.solana_recipients.length
      ? [{ kind: "solana-transfer", token: p.token, recipients: p.solana_recipients, budget: units(p.budget, solanaDecimals(p.token)) }]
      : [],
  }),
  extra: (p) => p.payees.length
    ? [{ AddListAddresses: { list: PAYEE_LIST, entries: p.payees.map((payee) => ({ address: addressBytes(payee.address), label: payee.label })) } }]
    : [],
  suppliersOnly: ["base"],
};

const defi: Kit<typeof defiSchema> = {
  id: "defi",
  name: "Treasury on DeFi",
  description: "Swap, wrap and earn yield on Base, every output back to the account and each within its own budget.",
  roles: [
    { name: "swap", summary: "Swap USDC for WETH on Uniswap V3; approvals capped at the budget." },
    { name: "wrap", summary: "Wrap ETH into WETH and unwrap it." },
    { name: "yield", summary: "Deposit WETH on Aave V3 and withdraw it to the account." },
  ],
  schema: defiSchema,
  blocks: (p) => ({
    swap: p.swap
      ? [{ kind: "swap", tokenIn: USDC.address, tokensOut: [WETH.address], protocols: ["uniswap-v3"], budget: units(p.swap.budget, USDC.decimals), maxApproval: formatUnits(BigInt(p.swap.budget.amount), USDC.decimals) }]
      : [],
    wrap: p.wrap ? [{ kind: "wrap", budget: units(p.wrap.budget, 18) }] : [],
    yield: p.yield
      ? [{ kind: "lending", protocol: "aave-v3", token: WETH.address, budget: units(p.yield.budget, 18), maxApproval: formatUnits(BigInt(p.yield.budget.amount), 18) }]
      : [],
  }),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const KITS: Kit<any>[] = [payments, defi];

/** Every role name a kit may create: what makes `<profile>-<name>` part of a profile. */
const KIT_ROLE_NAMES = new Set(KITS.flatMap((kit) => kit.roles.map((role) => role.name)));

function addressBytes(address: string): number[] {
  return [...Buffer.from(getAddress(address).slice(2), "hex")];
}

/** The chains the kits' presets are written for. Mainnet has none yet. */
function kitNetworks(network: ServerNetwork): string[] | null {
  return network === "testnet" ? [`eip155:${BASE_SEPOLIA.chainId}`, resolveNetwork("solana", network)] : null;
}

export function listKits(network: ServerNetwork) {
  const networks = kitNetworks(network);
  if (!networks) return [];
  return KITS.map((kit) => ({
    id: kit.id,
    name: kit.name,
    description: kit.description,
    networks: kit.id === "defi" ? networks.slice(0, 1) : networks,
    roles: kit.roles,
    parameters: z.toJSONSchema(kit.schema, { io: "input" }),
  }));
}

/** The changes that apply `kitId` as `profile`, and the roles they create. */
export function kitChanges(kitId: string, profile: string, raw: unknown, network: ServerNetwork): { changes: RuleChange[]; roles: string[]; name: string } {
  const kit = kitNetworks(network) ? KITS.find((item) => item.id === kitId) : undefined;
  if (!kit) throw new ApiError(404, "not_found", "No such kit on this server");
  const parsed = kit.schema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiError(400, "invalid_request", `parameters${issue?.path.length ? `.${issue.path.join(".")}` : ""}: ${issue?.message ?? "invalid"}`);
  }
  const changes: RuleChange[] = [];
  const roles: string[] = [];
  for (const [role, blocks] of Object.entries(kit.blocks(parsed.data))) {
    if (blocks.length === 0) continue;
    const name = `${profile}-${role}`;
    try {
      changes.push(...compileRole({ name, blocks, members: [], suppliersOnly: kit.suppliersOnly?.includes(role) ?? false }, BASE_SEPOLIA));
    } catch (error) {
      throw new ApiError(400, "invalid_request", `${name}: ${error instanceof Error ? error.message : "cannot be built"}`);
    }
    roles.push(name);
  }
  changes.push(...(kit.extra?.(parsed.data) ?? []));
  if (changes.length > MAX_CHANGES) throw new ApiError(400, "invalid_request", `This kit makes ${changes.length} rule changes; at most ${MAX_CHANGES} fit in one action`);
  return { changes, roles, name: kit.name };
}

/** The roles of a profile among the vault's roles: `<profile>-<a kit role>`. Empty when `name` is not a profile. */
export function profileRoles(name: string, roles: Iterable<string>): string[] {
  const prefix = `${name}-`;
  return [...roles].filter((role) => role.startsWith(prefix) && KIT_ROLE_NAMES.has(role.slice(prefix.length))).sort();
}
