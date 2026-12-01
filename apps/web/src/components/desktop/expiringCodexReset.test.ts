import { describe, expect, it } from "vite-plus/test";

import { expiringCodexReset } from "./expiringCodexReset";

describe("expiring Codex resets", () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  const expires = (seconds: number) => ({
    availableCount: 1,
    nextCreditId: "credit",
    nextExpiresAt: new Date(now + seconds * 1_000).toISOString(),
  });

  it("only offers identifiable credits within three minutes and leaves time to redeem", () => {
    expect(expiringCodexReset(expires(180), now)).toBeNull();
    expect(expiringCodexReset(expires(0), now)).toBeNull();
    expect(expiringCodexReset({ ...expires(120), nextCreditId: undefined }, now)).toBeNull();
    expect(expiringCodexReset(expires(120), now)).toEqual({
      creditId: "credit",
      expiresAt: now + 120_000,
      waitMs: 30_000,
    });
    expect(expiringCodexReset(expires(15), now)?.waitMs).toBe(5_000);
    expect(expiringCodexReset(expires(5), now)?.waitMs).toBe(0);
  });
});
