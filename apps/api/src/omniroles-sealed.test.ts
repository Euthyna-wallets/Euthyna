import { describe, expect, it } from "vitest";

import { roleDraftSchema } from "./app.js";



describe("sealed orders v2", () => {

  it("keeps the console's \"Allow sealed orders\" box through the route's validation", () => {
    const swap = { kind: "swap", tokenIn: `0x${"11".repeat(20)}`, tokensOut: [`0x${"22".repeat(20)}`], protocols: ["uniswap-v3"], budget: { amount: "10", periodDays: 1 }, maxApproval: "20", sealedOrders: true };
    const parsed = roleDraftSchema.parse({ draft: { name: "desk", blocks: [swap], members: [] } });
    expect(parsed.draft.blocks[0]).toMatchObject({ kind: "swap", sealedOrders: true });
  });
});
