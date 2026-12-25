import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderConsumeResetCreditOutcome } from "@t3tools/contracts/providerUsageLimits";
import type { ServerSettings as ContractServerSettings } from "@t3tools/contracts/settings";
import { routineSpan } from "@t3tools/shared/observability";
import {
  dueReset,
  RESET_CREDIT_FINAL_CHANCE_MS,
  resetHolderOf,
} from "@t3tools/shared/resetCreditAutomation";
import {
  collectResetCreditHolders,
  exhaustedUsageWindow,
  instanceHubs,
  type ResetCreditHolder,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const RETRY_AFTER_ERROR_MS = 20_000;
const RETRY_AFTER_REFUSAL_MS = 2 * 60_000;
// Background usage checks pause while no client is connected, and a new reset can be banked then.
const DISCOVERY_INTERVAL_MS = 30 * 60_000;

const makeSweep = Effect.gen(function* () {
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const retryAt = new Map<string, number>();
  let discoverAt = 0;

  const holders = Effect.all([providers.getProviders, sources.current]).pipe(
    Effect.map(([current, hubs]) => collectResetCreditHolders(current, hubs)),
  );

  const refresh = ({ input }: ResetCreditHolder) =>
    "instanceId" in input
      ? providers.refreshUsageLimits(input.instanceId, { fresh: true })
      : sources.refresh;

  const redeem = Effect.fn("ResetCreditWorker.redeem")(function* (
    { input }: ResetCreditHolder,
    creditId: string,
  ) {
    if ("sourceId" in input) {
      return (yield* sources.consumeResetCredit({ ...input, creditId })).outcome;
    }
    const instance = yield* instances.getInstance(input.instanceId);
    return instance?.consumeResetCredit === undefined
      ? ("noCredit" as const)
      : yield* instance.consumeResetCredit(creditId);
  });

  /** Threads wait for the limit's own refill time, which the reset has just made obsolete. */
  const resumeThreads = Effect.fn("ResetCreditWorker.resumeThreads")(function* (
    { input }: ResetCreditHolder,
    { autoResumeLimitedThreads, snoozeLimitedThreads }: ContractServerSettings,
  ) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const [current, hubs] = yield* Effect.all([providers.getProviders, sources.current]);
    const refilled = new Map(
      current
        .filter((provider) =>
          "instanceId" in input
            ? provider.instanceId === input.instanceId
            : instanceHubs(provider, hubs).some((hub) => hub.id === input.sourceId),
        )
        .map((provider): [ProviderInstanceId, typeof provider] => [provider.instanceId, provider]),
    );
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: autoResumeLimitedThreads,
      snooze: snoozeLimitedThreads,
      includePendingResumes: true,
    });
    for (const thread of candidates) {
      const provider = refilled.get(thread.providerInstanceId);
      const resumes =
        thread.limitRecovery?.runId === thread.latestRunId
          ? thread.limitRecovery.autoResume
          : autoResumeLimitedThreads;
      if (
        provider === undefined ||
        !resumes ||
        thread.latestRunId === null ||
        exhaustedUsageWindow(provider, nowMs, thread.latestRunModel)
      ) {
        continue;
      }
      const identity = `reset-credit-resume:${thread.id}:${thread.latestRunId}`;
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(identity),
          messageId: MessageId.make(identity),
          threadId: thread.id,
          manualContinuationOfRunId: thread.latestRunId,
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("reset-credit.resume-failed", { threadId: thread.id, cause }),
          ),
        );
    }
  });

  const settle = Effect.fn("ResetCreditWorker.settle")(function* (cached: ResetCreditHolder) {
    const { accountKey } = cached;
    const startedMs = DateTime.toEpochMillis(yield* DateTime.now);
    retryAt.set(accountKey, startedMs + RETRY_AFTER_ERROR_MS);
    yield* refresh(cached);
    const preferences = yield* settings.getSettings;
    const holder = resetHolderOf(yield* holders, cached.input);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const reset = holder && dueReset(holder, preferences, nowMs);
    if (!reset) return;
    // An unread balance may already be spent. Only a reset about to be lost is worth the attempt.
    if (
      holder.limits.checkedAt === cached.limits.checkedAt &&
      reset.expiresAtMs - nowMs > RESET_CREDIT_FINAL_CHANCE_MS
    ) {
      return;
    }
    const outcome: ProviderConsumeResetCreditOutcome = yield* redeem(holder, reset.creditId);
    yield* Effect.logInfo("reset-credit.redeemed", {
      driver: holder.driver,
      creditId: reset.creditId,
      outcome,
    });
    retryAt.set(accountKey, nowMs + RETRY_AFTER_REFUSAL_MS);
    if (outcome === "reset") yield* resumeThreads(holder, preferences);
  });

  return Effect.fn("ResetCreditWorker.sweep", { attributes: routineSpan })(function* () {
    const preferences = yield* settings.getSettings;
    if (
      preferences.resetCreditLeadMinutes === 0 &&
      preferences.resetCreditWhenLimited === "never"
    ) {
      return;
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (nowMs >= discoverAt) {
      discoverAt = nowMs + DISCOVERY_INTERVAL_MS;
      yield* Effect.all([providers.refreshUsageLimits(), sources.refresh], {
        concurrency: "unbounded",
        discard: true,
      });
    }
    for (const holder of yield* holders) {
      if (nowMs < (retryAt.get(holder.accountKey) ?? 0) || !dueReset(holder, preferences, nowMs)) {
        continue;
      }
      yield* settle(holder).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reset-credit.redeem-failed", { driver: holder.driver, cause }),
        ),
      );
    }
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("reset-credits", sweep());
  }),
);
