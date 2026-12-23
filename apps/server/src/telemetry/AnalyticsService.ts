import type {
  ServerSetTelemetryTierInput,
  ServerSettingsError,
  ServerTelemetryStatus,
  TelemetryLockedError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { constant } from "effect/Function";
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
  record: constant(Effect.succeed(false)),
  recordError: constant(Effect.succeed(false)),
  setTier: constant(Effect.succeed(DISABLED_TELEMETRY_STATUS)),
  flush: Effect.void,
  recordOwners: constant(Effect.void),
  watchOwners: constant(Effect.void),
});
