import { describe, expect, it } from "vitest";

import { provedEmail } from "./people.js";

describe("a person's email in the people list", () => {
  it("is the email they proved, never a wallet's placeholder or an unproved one", () => {
    expect(provedEmail({ email: "ana@acme.com", emailVerified: true })).toBe("ana@acme.com");
    expect(provedEmail({ email: "ana@acme.com", emailVerified: false })).toBeNull();
    expect(provedEmail({ email: "0xabc@siwe.placeholder.invalid", emailVerified: true })).toBeNull();
  });
});
