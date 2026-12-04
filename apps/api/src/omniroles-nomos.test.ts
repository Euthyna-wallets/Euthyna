import type { PrismaClient } from "@euthyna/db";
import bs58 from "bs58";
import { describe, expect, it, vi } from "vitest";

import type { NearClient } from "./near.js";
import { OmniRolesService, type OmniRolesConfig } from "./omniroles.js";

const CODE_HASH = bs58.encode(Buffer.alloc(32, 7));
const OLD_HASH = bs58.encode(Buffer.alloc(32, 3));
const NOMOS = "nomos.euthyna.testnet";
const VAULT = `acme.${NOMOS}`;
const DAO = "acme.sputnikv2.testnet";

describe("vault upgrades", () => {
  function upgradeSetup(freeYocto: bigint) {
    const transfers: string[] = [];
    const treasury = { id: "t1", organizationId: "org-1", daoAccountId: DAO, vaultAccountId: VAULT, baseChainId: 84532, status: "active" };
    const prisma = { treasury: { findUnique: async () => treasury } } as unknown as PrismaClient;
    const storage = 700_000;
    const near = {
      getAccount: vi.fn(async () => ({ code_hash: OLD_HASH, amount: (BigInt(storage) * 10n ** 19n + freeYocto).toString(), storage_usage: storage })),
      viewFunction: vi.fn(async (accountId: string, method: string) => {
        if (accountId === VAULT && method === "code_source") return NOMOS;
        if (accountId === NOMOS && method === "versions") {
          return [
            { code_hash: OLD_HASH, size: 700_000, notes: "", published_at_ns: "1790000000000000000" },
            { code_hash: CODE_HASH, size: 800_000, notes: "Solana", published_at_ns: "1793000000000000000" },
          ];
        }
        throw new Error(`unexpected view ${accountId}.${method}`);
      }),
      executeActions: vi.fn(async (_accountId: string, actions: Array<{ depositYocto: string }>) => {
        transfers.push(actions[0]!.depositYocto);
        return "tx";
      }),
    } as unknown as NearClient;
    const config = { nomosId: NOMOS, proposalBondYocto: "100000000000000000000000", proposalPeriodNs: "604800000000000" } as OmniRolesConfig;
    return { service: new OmniRolesService(prisma, near, config), transfers };
  }

  it("lists the published versions, newest first, and marks the running one", async () => {
    const versions = await upgradeSetup(10n ** 24n).service.versions("org-1");
    expect(versions).toMatchObject({ current: OLD_HASH, latest: CODE_HASH, upgradable: true });
    expect(versions.versions.map((version) => [version.index, version.current])).toEqual([[2, false], [1, true]]);
  });
});
