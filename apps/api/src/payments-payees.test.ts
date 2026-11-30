import type { PrismaClient } from "@euthyna/db";
import { encodeFunctionData, erc20Abi, getAddress, hexToBytes } from "viem";
import { describe, expect, it } from "vitest";

import type { BaseGasQuoter } from "./base-gas.js";
import type { NearClient } from "./near.js";
import { PaymentService } from "./payments.js";
import type { RegistryService } from "./registry-db.js";

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAYEE = "0x1111111111111111111111111111111111111111";
const STRANGER = "0x2222222222222222222222222222222222222222";
const bytes = (hex: string) => Array.from(hexToBytes(hex as `0x${string}`));
const transfer = (to: string) => bytes(encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to as `0x${string}`, 1_000_000n] }));

function service(payees: { address: number[]; label: string }[] | Error) {
  const near = {
    viewFunction: async (_vault: string, method: string) => {
      if (method === "get_wallet") return { address: bytes("0x9999999999999999999999999999999999999999") };
      if (method === "get_address_list") {
        if (payees instanceof Error) throw payees;
        return payees;
      }
      throw new Error(`unexpected view ${method}`);
    },
  } as unknown as NearClient;
  const registry = { activeSupplierWallets: async () => [], isConsumed: async () => false } as unknown as RegistryService;
  return new PaymentService({} as PrismaClient, near, registry, {} as BaseGasQuoter);
}
const request = (to: string) => ({ chain_id: 84532, target: bytes(USDC), calldata: transfer(to), reference: "inv-1" });

describe("recipients an agent may pay", () => {
  it("include the payees the owners put on the vault", async () => {
    const payments = service([{ address: bytes(PAYEE), label: "Acme supplies" }]);
    expect(await payments.preview("org", { vaultAccountId: "v.testnet" }, request(PAYEE))).toBeNull();
    expect(await payments.preview("org", { vaultAccountId: "v.testnet" }, request(STRANGER))).toMatchObject({ code: "recipient_refused" });
    expect((await payments.recipients("org", { vaultAccountId: "v.testnet" }, 84532)).suppliers).toEqual([{ name: "Acme supplies", address: getAddress(PAYEE) }]);
  });

  it("are refused when the vault cannot be read: nobody is a payee then", async () => {
    const payments = service(new Error("timeout"));
    expect(await payments.preview("org", { vaultAccountId: "v.testnet" }, request(PAYEE))).toMatchObject({ code: "recipient_refused" });
  });
});
