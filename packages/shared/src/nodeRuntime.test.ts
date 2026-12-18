import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as HostProcess from "./HostProcess.ts";
import { resolveNodeExecutable, resolveSelfInvocation, selfInvocationArgs } from "./nodeRuntime.ts";
import { symlinksSupported } from "./testing/symlinks.ts";

describe("Self invocation", () => {
  it.effect("runs the entrypoint script with the current runtime", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const invocation = yield* resolveSelfInvocation().pipe(
        Effect.provideService(HostProcess.ExecutablePath, "/runtime/node"),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Arguments, ["/runtime/node", "dist/bin.mjs", "serve"]),
      );
      expect(invocation.command).toBe("/runtime/node");
      expect(invocation.entrypoint).toBe(path.resolve("dist/bin.mjs"));
      expect(selfInvocationArgs(invocation, ["acp-mcp-bridge"])).toEqual([
        path.resolve("dist/bin.mjs"),
        "acp-mcp-bridge",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("passes subcommands straight to the standalone executable", () =>
    Effect.gen(function* () {
      // Node repeats the binary at argv[1] for a single-executable; it is not a script.
      const invocation = yield* resolveSelfInvocation().pipe(
        Effect.provideService(HostProcess.ExecutablePath, "/packaged/t3"),
        Effect.provideService(HostProcess.IsExecutable, true),
        Effect.provideService(HostProcess.Arguments, ["/packaged/t3", "/packaged/t3", "serve"]),
      );
      expect(invocation).toEqual({ command: "/packaged/t3", entrypoint: undefined });
      expect(selfInvocationArgs(invocation, ["acp-mcp-bridge"])).toEqual(["acp-mcp-bridge"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Node runtime selection", () => {
  it.effect("keeps the current Node or Electron runtime without requiring Node on PATH", () =>
    Effect.gen(function* () {
      for (const executable of ["/runtime/node", "/Applications/T3 Code.app/Electron"]) {
        expect(
          yield* resolveNodeExecutable("Local device support", { PATH: "" }).pipe(
            Effect.provideService(HostProcess.ExecutablePath, executable),
            Effect.provideService(HostProcess.IsExecutable, false),
          ),
        ).toBe(executable);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses installed Node instead of the standalone T3 executable", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(
        yield* resolveNodeExecutable("Local device support", {
          PATH: path.dirname(process.execPath),
        }),
      ).toBe(process.execPath);
    }).pipe(
      Effect.provideService(HostProcess.ExecutablePath, "/packaged/t3"),
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect.skipIf(!symlinksSupported)("preserves the node alias used by runtime launchers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const platform = yield* HostProcess.Platform;
      const node = path.join(directory, platform === "win32" ? "node.exe" : "node");
      yield* fs.symlink(process.execPath, node);
      expect(yield* resolveNodeExecutable("Local device support", { PATH: directory })).toBe(node);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.ExecutablePath, "/packaged/t3"),
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "rejects a node alias pointing back at the standalone app",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const platform = yield* HostProcess.Platform;
        const node = path.join(directory, platform === "win32" ? "node.exe" : "node");
        yield* fs.symlink(process.execPath, node);
        const error = yield* resolveNodeExecutable("Local device support", {
          PATH: directory,
        }).pipe(Effect.flip);
        expect(error.message).toContain("Install Node.js");
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.IsExecutable, true),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "writes a host-callable flatpak-self shim for resolveSelfInvocation inside Flatpak",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const invocation = yield* resolveSelfInvocation().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, {
            FLATPAK_ID: "com.chipichapa.sele",
            T3CODE_HOME: path.join(home, ".t3"),
          }),
          Effect.provideService(HostProcess.ExecutablePath, "/app/lib/com.chipichapa.sele/sele"),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.Arguments, [
            "/app/lib/com.chipichapa.sele/sele",
            "/app/lib/com.chipichapa.sele/resources/app.asar/apps/server/dist/bin.mjs",
          ]),
        );

        const expectedShim = path.join(home, ".t3", "bin", "flatpak-self");
        expect(invocation).toEqual({ command: expectedShim, entrypoint: undefined });
        const content = yield* fs.readFileString(expectedShim);
        expect(content).toContain(
          "ELECTRON_RUN_AS_NODE=1 exec '/app/lib/com.chipichapa.sele/sele'",
        );
        expect(content).toContain(
          "exec flatpak run --no-documents-portal --no-a11y-bus --die-with-parent --env=ELECTRON_RUN_AS_NODE=1",
        );
        expect(content).toContain("--command='/app/lib/com.chipichapa.sele/sele'");
        expect(content).toContain("'com.chipichapa.sele'");
        expect(content).toContain(
          "'/app/lib/com.chipichapa.sele/resources/app.asar/apps/server/dist/bin.mjs'",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
