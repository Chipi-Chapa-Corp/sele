import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ResetCreditWorker from "./ResetCreditWorker.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const START = Date.parse("2026-12-25T07:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const MINUTE = 60_000;
const instanceId = ProviderInstanceId.make("claudeAgent");

const setup = (options: { readonly usageReadable: boolean }) => {
  const redeemed: Array<{ readonly creditId: string | undefined; readonly minute: number }> = [];
  const dispatched: OrchestrationV2ServerCommand[] = [];
  let used = 100;
  let checkedAtMs = START;
  const provider = (): ServerProvider => ({
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.358",
    status: "ready",
    auth: { status: "authenticated", email: "user@example.com" },
    checkedAt: iso(START),
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: iso(checkedAtMs),
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: used,
          resetsAt: iso(START + 5 * 24 * 60 * MINUTE),
        },
      ],
      resetCredits: {
        availableCount: 2,
        nextCreditId: "full",
        options: [
          {
            creditId: "fable",
            kind: "fable",
            label: "Fable reset",
            description: "Fable",
            availableCount: 1,
            expiresAt: iso(START + 90 * 24 * 60 * MINUTE),
          },
          ...(redeemed.length === 0
            ? [
                {
                  creditId: "full",
                  kind: "full" as const,
                  label: "Full reset",
                  description: "Full",
                  availableCount: 1,
                  expiresAt: iso(START + 60 * MINUTE),
                },
              ]
            : []),
        ],
      },
    },
  });
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "reset-credit-worker" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
  const dependencies = Layer.mergeAll(
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Effect.sync(() => [provider()]),
        refreshUsageLimits: () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              if (options.usageReadable) checkedAtMs = now;
            }),
          ),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
    Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (registry) => ({
        ...registry,
        getInstance: () =>
          Effect.succeed({
            consumeResetCredit: (creditId: string | undefined) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) => {
                  redeemed.push({ creditId, minute: Math.floor((now - START) / MINUTE) });
                  used = 0;
                  return "reset" as const;
                }),
              ),
          } as unknown as ProviderInstance),
      })),
    ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
    Layer.succeed(UsageLimitSources.UsageLimitSources, {
      current: Effect.succeed([]),
      streamChanges: Stream.make([]),
      refresh: Effect.void,
      consumeResetCredit: () => Effect.succeed({ outcome: "noCredit" as const }),
    }),
    Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({
        ...store,
        getLimitRecoveryCandidates: () =>
          Effect.succeed([
            {
              id: ThreadId.make("thread:limited"),
              providerInstanceId: instanceId,
              status: "failed" as const,
              lastErrorClass: "usage_limit" as const,
              latestRunId: RunId.make("run:limited"),
              latestRunModel: "claude-opus-5-6",
              usageLimitResetAt: iso(START + 5 * 24 * 60 * MINUTE),
              updatedAt: DateTime.makeUnsafe(START),
              archivedAt: null,
              settledOverride: null,
              pendingRuntimeRequest: null,
              limitRecovery: null,
              snoozedUntil: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: ThreadId.make("thread:limited"),
              },
            },
          ]),
      })),
    ).pipe(Layer.provide(runtime)),
    Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (threads) => ({
        ...threads,
        dispatch: (command: OrchestrationV2ServerCommand) =>
          Effect.sync(() => {
            dispatched.push(command);
            return { sequence: 0, storedEvents: [] };
          }),
      })),
    ).pipe(Layer.provide(runtime)),
    Scheduler.layer,
    ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
  );
  return {
    redeemed,
    dispatched,
    layer: ResetCreditWorker.layer.pipe(Layer.provide(dependencies)),
  };
};

it.effect("uses only the expiring reset, once, and resumes the threads it unblocks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const { redeemed, dispatched, layer } = setup({ usageReadable: true });
    yield* Layer.build(layer);
    yield* TestClock.adjust("49 minutes");
    assert.deepEqual(redeemed, []);
    yield* TestClock.adjust("20 minutes");
    assert.deepEqual(redeemed, [{ creditId: "full", minute: 50 }]);
    assert.deepEqual(
      dispatched.map((command) =>
        command.type === "message.dispatch" ? command.manualContinuationOfRunId : command.type,
      ),
      [RunId.make("run:limited")],
    );
  }),
);

it.effect("tries an unreadable balance only when the reset is about to be lost", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const { redeemed, layer } = setup({ usageReadable: false });
    yield* Layer.build(layer);
    yield* TestClock.adjust("60 minutes");
    assert.deepEqual(redeemed, [{ creditId: "full", minute: 58 }]);
  }),
);
