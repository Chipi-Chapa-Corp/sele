import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

export const make = Effect.fn("ClaudeAccountAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly configDir: string;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly enabled: boolean;
  readonly refresh: Effect.Effect<void>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const {
    BROWSER: _browser,
    DISPLAY: _display,
    WAYLAND_DISPLAY: _wayland,
    DBUS_SESSION_BUS_ADDRESS: _bus,
    ...environment
  } = options.environment;
  const env = {
    ...environment,
    CLAUDE_CONFIG_DIR: options.configDir,
    FORCE_COLOR: "0",
    NO_COLOR: "1",
  };
  const failure = (operation: "start" | "respond" | "logout", detail: string, cause?: unknown) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail, cause });

  const spawn = Effect.fn("ClaudeAccountAuth.spawn")(function* (operation: "login" | "logout") {
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-auth-" });
    const args = operation === "login" ? ["auth", "login", "--claudeai"] : ["auth", "logout"];
    const command = yield* resolveSpawnCommand(options.binaryPath, args, { env });
    return yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        cwd,
        env,
        extendEnv: false,
        shell: command.shell,
        stderr: "ignore",
        ...(operation === "logout" ? { stdin: "ignore", stdout: "ignore" } : {}),
      }),
    );
  });

  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: `claude:${options.configDir}` },
    methods: Effect.succeed(
      options.enabled ? [{ id: "claudeai", name: "Claude", description: null, type: "agent" }] : [],
    ),
    authenticate: Effect.fn("ClaudeAccountAuth.authenticate")(function* (_method, context) {
      yield* fileSystem
        .makeDirectory(options.configDir, { recursive: true, mode: 0o700 })
        .pipe(
          Effect.mapError((cause) =>
            failure("start", "Could not create the Claude config folder.", cause),
          ),
        );
      const child = yield* spawn("login").pipe(
        Effect.mapError((cause) => failure("start", "Could not start Claude Code sign-in.", cause)),
      );
      const code = yield* Deferred.make<string>();
      yield* Stream.fromEffect(Deferred.await(code)).pipe(
        Stream.map((value) => `${value}\n`),
        Stream.encodeText,
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );

      // The CLI prints its manual browser URL on stdout, then reads the returned code from stdin.
      // Keep native output and credentials out of the auth state and server logs.
      let offered = false;
      const exit = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          if (offered) return Effect.void;
          const value = line.trim();
          const url = URL.parse(value);
          if (
            !url ||
            url.origin !== "https://claude.ai" ||
            url.pathname !== "/oauth/authorize" ||
            url.username ||
            url.password ||
            value.length > 16_384
          )
            return Effect.void;
          offered = true;
          return context.setInteraction(
            {
              type: "credentials",
              id: "claude-code",
              url: value,
              fields: [{ name: "code", label: "Authorization code", secret: true }],
            },
            Effect.fnUntraced(function* (response) {
              const value =
                response.type === "credentials" ? response.values.code?.trim() : undefined;
              if (!value || !/^[!-~]{1,2048}$/.test(value)) {
                return yield* failure(
                  "respond",
                  "Paste the authorization code from the Claude sign-in page.",
                );
              }
              yield* context.verifying;
              yield* Deferred.succeed(code, value);
            }),
          );
        }),
        Effect.andThen(child.exitCode),
        Effect.mapError((cause) =>
          failure("start", "Claude Code sign-in stopped unexpectedly.", cause),
        ),
      );
      if (Number(exit) !== 0 || !offered) {
        return yield* failure(
          "start",
          "Claude Code could not finish sign-in. Start sign-in again.",
        );
      }
      yield* context.verifying;
      yield* options.refresh;
    }),
    logout: Effect.gen(function* () {
      const exit = yield* spawn("logout").pipe(
        Effect.flatMap((child) => child.exitCode),
        Effect.scoped,
        Effect.mapError((cause) => failure("logout", "Could not sign out of Claude Code.", cause)),
      );
      if (Number(exit) !== 0) return yield* failure("logout", "Could not sign out of Claude Code.");
      yield* options.refresh;
    }),
  });
});
