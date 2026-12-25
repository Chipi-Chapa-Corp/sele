import type {
  ProviderConsumeResetCreditInput,
  ResetCreditKind,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { isModelScopedWindow, planUsageWindows, type ResetCreditHolder } from "./usageLimits.ts";

const MINUTE = 60_000;
/** An expiring reset is used for any usage at all this close to its expiry. */
export const RESET_CREDIT_FINAL_CHANCE_MS = 2 * MINUTE;
/** A limit that refills by itself this soon is not worth a banked reset. */
const REFILLS_SOON_MS = 30 * MINUTE;

export type ResetCreditRules = Pick<
  ServerSettings,
  | "resetCreditLeadMinutes"
  | "resetCreditMinimumUsedPercent"
  | "resetCreditWhenLimited"
  | "resetCreditFable"
  | "resetCreditsKept"
>;

interface BankedReset {
  readonly creditId: string;
  readonly kind: ResetCreditKind;
  readonly expiresAtMs: number;
}

export interface PlannedReset {
  readonly creditId: string;
  readonly redeemAtMs: number;
  readonly expiresAtMs: number;
}

export const keptCreditKey = (accountKey: string, creditId: string) => `${accountKey}/${creditId}`;

export function resetHolderOf(
  holders: readonly ResetCreditHolder[],
  input: ProviderConsumeResetCreditInput,
): ResetCreditHolder | undefined {
  return holders.find((holder) =>
    "instanceId" in input
      ? "instanceId" in holder.input && holder.input.instanceId === input.instanceId
      : "sourceId" in holder.input &&
        holder.input.sourceId === input.sourceId &&
        holder.input.accountId === input.accountId,
  );
}

const expiryMs = (at: string | undefined) => (at === undefined ? Infinity : Date.parse(at));

/** Resets the rules let the server spend, soonest to expire first. */
function spendableResets(holder: ResetCreditHolder, rules: ResetCreditRules, now: number) {
  const { availableCount, nextCreditId, nextExpiresAt, options } = holder.limits.resetCredits;
  const banked: readonly BankedReset[] =
    options?.flatMap(({ creditId, kind, expiresAt }) =>
      kind === undefined ? [] : [{ creditId, kind, expiresAtMs: expiryMs(expiresAt) }],
    ) ??
    (nextCreditId !== undefined && availableCount > 0
      ? [{ creditId: nextCreditId, kind: "full", expiresAtMs: expiryMs(nextExpiresAt) }]
      : []);
  if (rules.resetCreditsKept.includes(holder.accountKey)) return [];
  return banked
    .filter(
      (reset) =>
        reset.expiresAtMs > now &&
        !(reset.kind === "fable" && rules.resetCreditFable === "never") &&
        !rules.resetCreditsKept.includes(keptCreditKey(holder.accountKey, reset.creditId)),
    )
    .sort((a, b) => a.expiresAtMs - b.expiresAtMs || 0);
}

function refills(kind: ResetCreditKind, window: ServerProviderUsageWindow): boolean {
  switch (kind) {
    case "session":
      return window.kind === "session";
    case "weekly":
      return window.kind === "weekly";
    case "fable":
      return window.kind === "session" || isModelScopedWindow(window);
    case "full":
      return true;
  }
}

function planWindows(holder: ResetCreditHolder) {
  return planUsageWindows(holder.driver, holder.limits.windows).filter(
    (window) => window.id !== "monthly_spend",
  );
}

/** The next expiring reset the server will use, for clients to announce. */
export function plannedReset(
  holder: ResetCreditHolder,
  rules: ResetCreditRules,
  now: number,
): PlannedReset | null {
  if (rules.resetCreditLeadMinutes === 0) return null;
  const next = spendableResets(holder, rules, now)[0];
  if (next === undefined || next.expiresAtMs === Infinity) return null;
  return {
    creditId: next.creditId,
    expiresAtMs: next.expiresAtMs,
    redeemAtMs: next.expiresAtMs - rules.resetCreditLeadMinutes * MINUTE,
  };
}

/** The reset to use now, or null while waiting is better or the rules forbid it. */
export function dueReset(
  holder: ResetCreditHolder,
  rules: ResetCreditRules,
  now: number,
): { readonly creditId: string; readonly expiresAtMs: number } | null {
  const windows = planWindows(holder);
  const resets = spendableResets(holder, rules, now);
  const expiring = resets.find(({ kind, expiresAtMs }) => {
    const remaining = expiresAtMs - now;
    if (remaining > rules.resetCreditLeadMinutes * MINUTE) return false;
    const used = Math.max(
      0,
      ...windows.filter((window) => refills(kind, window)).map((window) => window.usedPercent),
    );
    const minimum =
      remaining <= RESET_CREDIT_FINAL_CHANCE_MS ? 0 : rules.resetCreditMinimumUsedPercent;
    return used > 0 && used >= minimum;
  });
  if (expiring) return expiring;
  if (rules.resetCreditWhenLimited === "never") return null;
  const spent = windows.filter(
    (window) => window.usedPercent >= 100 && window.overageAllowed !== true,
  );
  const blocking = spent.filter(
    (window) =>
      (rules.resetCreditWhenLimited === "any" || window.kind !== "session") &&
      expiryMs(window.resetsAt) - now > REFILLS_SOON_MS,
  );
  // A 5-hour reset is wasted while the weekly limit is spent too.
  const lasting = spent.filter(
    (window) => window.kind !== "session" && !isModelScopedWindow(window),
  );
  return (
    resets.find(
      ({ kind }) =>
        !(kind === "fable" && rules.resetCreditFable !== "same") &&
        lasting.every((window) => refills(kind, window)) &&
        // One model's spent allowance does not justify a reset of the whole plan.
        blocking.some(
          (window) => refills(kind, window) && (kind === "fable" || !isModelScopedWindow(window)),
        ),
    ) ?? null
  );
}
