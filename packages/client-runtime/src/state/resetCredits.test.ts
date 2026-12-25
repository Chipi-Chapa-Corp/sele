import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsPatch,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { mSource } from "gt-i18n";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  automaticResetPlans,
  automaticResetStatus,
  isResetSpent,
  keepResetWrites,
  RESET_CREDIT_SETTINGS,
} from "./resetCredits.ts";

const NOW = Date.parse("2026-12-25T07:00:00.000Z");
const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + minutes * 60_000));
const laptop = EnvironmentId.make("laptop");
const desktop = EnvironmentId.make("desktop");
const instanceId = ProviderInstanceId.make("claudeAgent");
const input = { instanceId };

const environment = (
  options: {
    readonly email?: string | null;
    readonly kept?: ReadonlyArray<string>;
    readonly usedPercent?: number;
    readonly banked?: boolean;
    readonly supported?: boolean;
  } = {},
) => {
  const { email = "user@example.com", kept = [], usedPercent = 60, banked = true } = options;
  const provider: ServerProvider = {
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.358",
    status: "ready",
    auth: { status: "authenticated", ...(email === null ? {} : { email }) },
    checkedAt: at(0),
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: at(0),
      windows: [
        { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent, resetsAt: at(5_000) },
      ],
      resetCredits: {
        availableCount: banked ? 1 : 0,
        ...(banked
          ? {
              nextCreditId: "full-2612",
              options: [
                {
                  creditId: "full-2612",
                  kind: "full" as const,
                  label: "Full reset",
                  description: "Refills your 5-hour and weekly limits.",
                  availableCount: 1,
                  expiresAt: at(130),
                },
              ],
            }
          : {}),
      },
    },
  };
  return {
    serverConfig: {
      environment: {
        capabilities: {
          repositoryIdentity: true,
          resetCreditAutomation: options.supported ?? true,
        },
      },
      providers: [provider],
      usageLimitSources: [],
      settings: { ...DEFAULT_SERVER_SETTINGS, resetCreditsKept: kept } satisfies ServerSettings,
    },
  };
};

const status = (presentations: Parameters<typeof automaticResetStatus>[0]) =>
  automaticResetStatus(presentations, laptop, input, NOW, mSource);

describe("automaticResetStatus", () => {
  it("turns an account off on every server signed in to it, and back on", () => {
    const before = new Map([
      [laptop, environment({ kept: ["codex:other@example.com"] })],
      [desktop, environment()],
    ]);
    const planned = status(before);
    expect(planned?.text).toBe("Full reset: used automatically in 2h 0m");
    const off = planned?.actions.find(({ label }) => label === "Off for this account")?.writes;
    const account = "claudeAgent:user@example.com";
    expect(off).toEqual([
      {
        environmentId: laptop,
        input: { patch: { resetCreditsKept: ["codex:other@example.com", account] } },
      },
      { environmentId: desktop, input: { patch: { resetCreditsKept: [account] } } },
    ]);

    const after = new Map(
      off?.map(({ environmentId, input: { patch } }) => [
        environmentId,
        environment({ kept: patch.resetCreditsKept }),
      ]),
    );
    expect(automaticResetPlans(after, NOW).size).toBe(0);
    expect(status(after)?.actions).toEqual([
      {
        label: "Use automatically",
        writes: [
          {
            environmentId: laptop,
            input: { patch: { resetCreditsKept: ["codex:other@example.com"] } },
          },
          { environmentId: desktop, input: { patch: { resetCreditsKept: [] } } },
        ],
      },
    ]);
  });

  it("does not treat two unidentified logins with the same instance id as one account", () => {
    const presentations = new Map([
      [laptop, environment({ email: null })],
      [desktop, environment({ email: null })],
    ]);
    const plans = automaticResetPlans(presentations, NOW);
    expect(plans.size).toBe(2);
    for (const plan of plans.values()) {
      expect(keepResetWrites(presentations, plan).map((write) => write.environmentId)).toEqual([
        plan.environmentId,
      ]);
    }
  });

  it("says nothing about a server that does not use resets by itself", () => {
    expect(status(new Map([[laptop, environment({ supported: false })]]))).toBeNull();
  });
});

describe("isResetSpent", () => {
  const plan = [...automaticResetPlans(new Map([[laptop, environment()]]), NOW).values()][0]!;

  it.each([
    { reset: "is still banked", now: environment(), spent: false },
    {
      reset: "cleared the usage",
      now: environment({ banked: false, usedPercent: 0 }),
      spent: true,
    },
    { reset: "is gone with usage unchanged", now: environment({ banked: false }), spent: null },
    { reset: "is on a disconnected server", now: { serverConfig: null }, spent: null },
  ])("is $spent when the reset $reset", ({ now, spent }) => {
    expect(isResetSpent(new Map([[laptop, now]]), plan)).toBe(spent);
  });
});

it("offers only choices the server accepts, the default among them", () => {
  const accepts = Schema.is(ServerSettingsPatch);
  for (const { key, choices } of RESET_CREDIT_SETTINGS) {
    expect(choices.map(({ value }) => value)).toContain(DEFAULT_SERVER_SETTINGS[key]);
    for (const { value } of choices) expect(accepts({ [key]: value })).toBe(true);
  }
});
