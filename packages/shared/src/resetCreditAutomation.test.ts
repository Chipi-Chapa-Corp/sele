import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ResetCreditKind,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  dueReset,
  keptCreditKey,
  plannedReset,
  type ResetCreditRules,
} from "./resetCreditAutomation.ts";
import type { ResetCreditHolder } from "./usageLimits.ts";

const NOW = Date.parse("2026-12-25T07:00:00.000Z");
const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + minutes * 60_000));
const ACCOUNT = "claudeAgent:user@example.com";

const window = (
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  usedPercent: number,
  resetsInMinutes = 24 * 60,
): ServerProviderUsageWindow => ({
  id,
  kind,
  label: id,
  usedPercent,
  resetsAt: at(resetsInMinutes),
});

const holder = (
  used: { session?: number; weekly?: number; fable?: number; sessionResetsIn?: number },
  banked: ReadonlyArray<readonly [kind: ResetCreditKind, expiresInMinutes: number | null]>,
): ResetCreditHolder => ({
  accountKey: ACCOUNT,
  driver: ProviderDriverKind.make("claudeAgent"),
  input: { instanceId: ProviderInstanceId.make("claudeAgent") },
  limits: {
    checkedAt: at(0),
    windows: [
      window("five_hour", "session", used.session ?? 0, used.sessionResetsIn ?? 200),
      window("seven_day", "weekly", used.weekly ?? 0),
      window("seven_day_fable", "weekly", used.fable ?? 0),
    ],
    resetCredits: {
      availableCount: banked.length,
      options: banked.map(([kind, expiresIn]) => ({
        creditId: kind,
        kind,
        label: kind,
        description: kind,
        availableCount: 1,
        ...(expiresIn === null ? {} : { expiresAt: at(expiresIn) }),
      })),
    },
  },
});

const due = (subject: ResetCreditHolder, rules: Partial<ResetCreditRules> = {}) =>
  dueReset(subject, { ...DEFAULT_SERVER_SETTINGS, ...rules }, NOW)?.creditId ?? null;

describe("dueReset before expiry", () => {
  it.each([
    ["waits until the lead time", holder({ weekly: 36 }, [["full", 11]]), {}, null],
    ["uses the reset at the lead time", holder({ weekly: 36 }, [["full", 10]]), {}, "full"],
    ["never uses an expired reset", holder({ weekly: 36 }, [["full", 0]]), {}, null],
    ["holds a reset with little to refill", holder({ weekly: 3 }, [["full", 10]]), {}, null],
    ["takes little over nothing at the end", holder({ weekly: 3 }, [["full", 2]]), {}, "full"],
    ["keeps a reset with nothing to refill", holder({}, [["full", 1]]), {}, null],
    [
      "judges usage only on what the reset refills",
      holder({ weekly: 90 }, [["session", 5]]),
      {},
      null,
    ],
    [
      "takes the first to expire",
      holder({ weekly: 36, session: 40 }, [
        ["fable", 9],
        ["full", 4],
      ]),
      {},
      "full",
    ],
    [
      "respects the lead time setting",
      holder({ weekly: 36 }, [["full", 50]]),
      { resetCreditLeadMinutes: 60 },
      "full",
    ],
    [
      "does nothing when turned off",
      holder({ weekly: 36 }, [["full", 1]]),
      { resetCreditLeadMinutes: 0 },
      null,
    ],
    [
      "leaves Fable resets to the user",
      holder({ fable: 80 }, [["fable", 5]]),
      { resetCreditFable: "never" },
      null,
    ],
    [
      "leaves a kept account alone",
      holder({ weekly: 36 }, [["full", 5]]),
      { resetCreditsKept: [ACCOUNT] },
      null,
    ],
    [
      "leaves only the kept credit alone",
      holder({ weekly: 36, session: 40 }, [
        ["full", 4],
        ["session", 9],
      ]),
      { resetCreditsKept: [keptCreditKey(ACCOUNT, "full")] },
      "session",
    ],
  ] as const)("%s", (_name, subject, rules, expected) => {
    expect(due(subject, rules)).toBe(expected);
  });
});

describe("dueReset at a limit", () => {
  const any = { resetCreditWhenLimited: "any" } as const;
  it.each([
    ["is off by default", holder({ weekly: 100 }, [["full", null]]), {}, null],
    [
      "ignores the 5-hour limit when set to weekly",
      holder({ session: 100 }, [["full", null]]),
      { resetCreditWhenLimited: "weekly" },
      null,
    ],
    [
      "uses a reset that never expires",
      holder({ weekly: 100 }, [["full", null]]),
      { resetCreditWhenLimited: "weekly" },
      "full",
    ],
    [
      "waits for a refill that is close",
      holder({ session: 100, sessionResetsIn: 20 }, [["full", null]]),
      any,
      null,
    ],
    [
      "does not spend a 5-hour reset while the week is spent",
      holder({ session: 100, weekly: 100 }, [["session", 60]]),
      any,
      null,
    ],
    [
      "does not reset the plan for one model's limit",
      holder({ fable: 100 }, [["full", null]]),
      any,
      null,
    ],
    [
      "keeps Fable resets for expiry by default",
      holder({ fable: 100 }, [["fable", null]]),
      any,
      null,
    ],
    [
      "uses a Fable reset when it follows the same rules",
      holder({ fable: 100 }, [["fable", null]]),
      { ...any, resetCreditFable: "same" },
      "fable",
    ],
  ] as const)("%s", (_name, subject, rules, expected) => {
    expect(due(subject, rules)).toBe(expected);
  });
});

it("plans the next expiring reset the rules allow", () => {
  const subject = holder({}, [
    ["full", 240],
    ["fable", 600],
  ]);
  expect(plannedReset(subject, DEFAULT_SERVER_SETTINGS, NOW)).toEqual({
    creditId: "full",
    expiresAtMs: NOW + 240 * 60_000,
    redeemAtMs: NOW + 230 * 60_000,
  });
  const rules = {
    ...DEFAULT_SERVER_SETTINGS,
    resetCreditsKept: [keptCreditKey(ACCOUNT, "full")],
  };
  expect(plannedReset(subject, rules, NOW)?.creditId).toBe("fable");
});
