import type {
  ServerSetTelemetryTierInput,
  ServerTelemetryStatus,
  TelemetryLockedError,
} from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
}

const DISABLED_TELEMETRY_STATUS: ServerTelemetryStatus = {
  effectiveTier: "off",
  configuredTier: "off",
};

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<boolean>;
    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;
    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, ServerSettingsError | TelemetryLockedError>;
    readonly flush: Effect.Effect<void>;
    readonly recordOwners: (...args: ReadonlyArray<unknown>) => Effect.Effect<void>;
    readonly watchOwners: (
      ...args: ReadonlyArray<unknown>
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/telemetry/AnalyticsService") {}

export const layer = Layer.succeed(AnalyticsService, {
  status: Effect.succeed(DISABLED_TELEMETRY_STATUS),
  statusChanges: Stream.concat(Stream.make(DISABLED_TELEMETRY_STATUS), Stream.never),
  record: Function.constant(Effect.succeed(false)),
  recordError: Function.constant(Effect.succeed(false)),
  setTier: Function.constant(Effect.succeed(DISABLED_TELEMETRY_STATUS)),
  flush: Effect.void,
  recordOwners: Function.constant(Effect.void),
  watchOwners: Function.constant(Effect.void),
});
