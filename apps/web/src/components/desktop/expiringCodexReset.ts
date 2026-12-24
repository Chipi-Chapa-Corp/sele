import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";

export function expiringCodexReset(credits: ServerProviderResetCredits | undefined, now: number) {
  if (!credits?.nextCreditId || !credits.nextExpiresAt || credits.availableCount < 1) return null;
  const expiresAt = Date.parse(credits.nextExpiresAt);
  const remaining = expiresAt - now;
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining >= 180_000) return null;
  return {
    creditId: credits.nextCreditId,
    expiresAt,
    waitMs: Math.max(0, Math.min(30_000, remaining - 10_000)),
  };
}
