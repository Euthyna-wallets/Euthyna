import { allowanceKey, BASE_SEPOLIA, hexOf, type RoleDraft } from "@euthyna/core/roles";
import { describe, expect, it } from "vitest";

import { roleDraftSchema } from "./app.js";

const USDC = BASE_SEPOLIA.tokens.find((token) => token.symbol === "USDC")!.address;


const desk: RoleDraft = {
  name: "desk",
  blocks: [{ kind: "swap", tokenIn: USDC, tokensOut: [BASE_SEPOLIA.weth!], protocols: ["uniswap-v3"], budget: { amount: "15", periodDays: 1 }, maxApproval: "20", sealedOrders: true }],
  members: [{ accountId: "new-agent.testnet", kind: "Agent" }],
};

describe("editing a role", () => {
  it("keeps the edit fields through the route's validation", () => {
    const key = hexOf(allowanceKey("desk", "swap-1"));
    const parsed = roleDraftSchema.parse({ draft: { ...desk, keepBudgets: [key], revokeMembers: ["old.testnet"], clearSolanaPermissions: true } });
    expect(parsed.draft).toMatchObject({ keepBudgets: [key], revokeMembers: ["old.testnet"], clearSolanaPermissions: true });
  });
});
