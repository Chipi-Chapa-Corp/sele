import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
// Load the runtime's module graph once at collection, outside the per-test timeout;
// each case re-evaluates it from that cache after vi.resetModules().
import "./runtime";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("web runtime relay telemetry", () => {
  it.each([undefined, { getRelayTelemetryEnabled: () => true }])(
    "keeps relay traces local with an exporter configured (%s)",
    async (desktopBridge) => {
      vi.resetModules();
      vi.stubEnv("T3CODE_TELEMETRY_ENABLED", "true");
      vi.stubEnv("T3CODE_OTEL_SDK_DISABLED", "false");
      vi.stubEnv("OTEL_SDK_DISABLED", "false");
      vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://telemetry.example.test/v1/traces");
      vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "relay-test");
      vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "test-token");
      vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.example.test");
      vi.stubGlobal("window", { desktopBridge, location: new URL("https://app.example.test") });
      const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
      vi.stubGlobal("fetch", fetchFn);
      // Re-import after setting runtime policy: static initialization creates the exporter layer.
      const { runtime: freshRuntime } = await import("./runtime");
      try {
        expect(
          await freshRuntime.runPromise(
            Effect.succeed("relay operation completed").pipe(
              Effect.withSpan("relay.first-operation"),
              withRelayClientTracing,
            ),
          ),
        ).toBe("relay operation completed");
      } finally {
        await freshRuntime.dispose();
      }
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );
});
