import { describe, expect, it } from "vitest";

import { Operator } from "@euthyna/core/roles";

import { ApiError } from "./errors.js";
import { kitChanges, listKits, profileRoles } from "./kits.js";

const DAY = { amount: "5000000", period_seconds: 86_400 };
const SOLANA_WALLET = "3pDuzjXdq67CFqYLFTKtef8EFSRiGnkPQPb4TtVLyDMU";
const kinds = (changes: object[]) => changes.map((change) => Object.keys(change)[0]);
const refused = (work: () => unknown, status: number) => {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(status);
    return;
  }
  throw new Error("not refused");
};

describe("kits", () => {
  it("lists the kits with their parameters as JSON Schema, on testnet only", () => {
    const kits = listKits("testnet");
    expect(kits.map((kit) => kit.id)).toEqual(["payments", "defi"]);
    expect(kits[0]!.networks).toEqual(["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]);
    expect(kits[0]!.parameters).toMatchObject({ type: "object", required: ["budget"] });
    expect(listKits("mainnet")).toEqual([]);
    refused(() => kitChanges("payments", "ops", { budget: DAY }, "mainnet"), 404);
  });

  it("applies the payments kit: the same budget on Base and Solana, Base paying the account's payees", () => {
    const { changes, roles } = kitChanges("payments", "ops", {
      budget: DAY,
      payees: [{ address: "0x000000000000000000000000000000000000dEaD", label: "Supplier" }],
      solana_recipients: [{ address: SOLANA_WALLET, label: "Payroll" }],
    }, "testnet");
    expect(roles).toEqual(["ops-base", "ops-solana"]);
    expect(kinds(changes)).toEqual(["SetAllowance", "SetRole", "SetAllowance", "SetRole", "SetSolanaPermissions", "AddListAddresses"]);
    const allowances = changes.flatMap((change) => ("SetAllowance" in change ? [change.SetAllowance] : []));
    expect(allowances.map((allowance) => [allowance.balance, allowance.period_ns])).toEqual([["5000000", 86_400_000_000_000], ["5000000", 86_400_000_000_000]]);
    expect(allowances[0]!.key).not.toEqual(allowances[1]!.key);
    const base = changes.find((change) => "SetRole" in change && change.SetRole.role === "ops-base") as { SetRole: { config: { permissions: { conditions: { operator: number; compValue: string }[] }[] } } };
    // InAddressList over the "suppliers" list: the account's payees.
    expect(base.SetRole.config.permissions[0]!.conditions[1]).toMatchObject({ operator: Operator.InAddressList, compValue: "0x737570706c69657273" });
    expect(changes.at(-1)).toEqual({ AddListAddresses: { list: "suppliers", entries: [{ address: [...new Array(18).fill(0), 0xde, 0xad], label: "Supplier" }] } });
  });

  it("creates only the roles given parameters", () => {
    expect(kitChanges("payments", "ops", { budget: DAY }, "testnet").roles).toEqual(["ops-base"]);
    const defi = kitChanges("defi", "treasury", { wrap: { budget: { amount: "10000000000000000", period_seconds: 604_800 } } }, "testnet");
    expect(defi.roles).toEqual(["treasury-wrap"]);
    expect(kinds(defi.changes)).toEqual(["SetAllowance", "SetRole"]);
    const all = kitChanges("defi", "t", { swap: { budget: DAY }, wrap: { budget: DAY }, yield: { budget: DAY } }, "testnet");
    expect(all.roles).toEqual(["t-swap", "t-wrap", "t-yield"]);
  });

  it("refuses what it cannot build, never guesses", () => {
    refused(() => kitChanges("nope", "ops", {}, "testnet"), 404);
    refused(() => kitChanges("defi", "ops", {}, "testnet"), 400);
    refused(() => kitChanges("payments", "ops", { budget: { amount: "1.5", period_seconds: 86_400 } }, "testnet"), 400);
    refused(() => kitChanges("payments", "ops", { budget: { amount: "1", period_seconds: 91 * 86_400 } }, "testnet"), 400);
    refused(() => kitChanges("payments", "ops", { budget: DAY, token: "DAI" }, "testnet"), 400);
    refused(() => kitChanges("payments", "ops", { budget: DAY, extra: true }, "testnet"), 400);
    refused(() => kitChanges("payments", "ops", { budget: DAY, solana_recipients: [{ address: "0xnot", label: "x" }] }, "testnet"), 400);
    // The role names must fit the vault's: 2 to 32 characters.
    refused(() => kitChanges("payments", "x".repeat(30), { budget: DAY }, "testnet"), 400);
  });

  it("reads a profile's roles: <profile>-<a kit role> only", () => {
    expect(profileRoles("ops", ["ops-base", "ops-solana", "ops-ledger", "opsx-base", "ops", "other-swap"])).toEqual(["ops-base", "ops-solana"]);
    expect(profileRoles("none", ["ops-base"])).toEqual([]);
  });
});
