// oxlint-disable effecttsgo/node-builtin-import -- Creates temp host-root fixtures and probes /usr/bin/python3 synchronously in tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { afterEach } from "vite-plus/test";

import {
  FLATPAK_HOST_PTY_BRIDGE_SCRIPT,
  buildFlatpakHostPtySpawn,
  resolveFlatpakHostPythonPath,
  spawnFlatpakHostPtyProcess,
} from "./FlatpakHostPty.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-flatpak-host-pty-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("FlatpakHostPty", () => {
  it("resolves host python3 through the Flatpak host root mount", () => {
    const hostRoot = makeTempDir();
    NodeFS.mkdirSync(NodePath.join(hostRoot, "usr/bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(hostRoot, "usr/bin/python3"), "#!/bin/sh\n", {
      mode: 0o755,
    });

    assert.equal(
      resolveFlatpakHostPythonPath({ PATH: "/usr/local/bin:/usr/bin" }, hostRoot),
      "/usr/bin/python3",
    );
    assert.equal(
      resolveFlatpakHostPythonPath({ PATH: "/run/current-system/sw/bin" }, hostRoot),
      "/usr/bin/python3",
    );
  });

  it("builds flatpak-spawn args with forwarded control fd 3 and host python3 bridge", () => {
    const wrapped = buildFlatpakHostPtySpawn({
      pythonPath: "/usr/bin/python3",
      shell: "/usr/bin/fish",
      args: ["-l"],
      cwd: "/home/alice/project",
      cols: 120,
      rows: 40,
      env: {
        PATH: "/home/alice/.local/bin:/usr/bin",
        SHELL: "/usr/bin/fish",
        CUSTOM_FLAG: "1",
      },
      sandboxEnv: {
        FLATPAK_ID: "com.chipichapa.sele",
        PATH: "/app/bin:/usr/bin",
        SHELL: "/usr/bin/fish",
      },
    });

    assert.equal(wrapped.command, "flatpak-spawn");
    assert.isTrue(wrapped.args.includes("--host"));
    assert.isTrue(wrapped.args.includes("--watch-bus"));
    assert.isTrue(wrapped.args.includes("--directory=/home/alice/project"));
    assert.isTrue(wrapped.args.includes("--forward-fd=3"));
    assert.isTrue(wrapped.args.includes("--env=TERM=xterm-256color"));
    assert.isTrue(wrapped.args.includes("--env=SHELL=/usr/bin/fish"));
    assert.isTrue(wrapped.args.includes("--env=CUSTOM_FLAG=1"));
    const separator = wrapped.args.indexOf("--");
    assert.deepEqual(wrapped.args.slice(separator + 1, separator + 4), [
      "/usr/bin/python3",
      "-E",
      "-s",
    ]);
    assert.deepEqual(wrapped.args.slice(-4), ["120", "40", "/usr/bin/fish", "-l"]);
  });

  const hasHostPython3 =
    HostProcess.Platform.defaultValue() === "linux" && NodeFS.existsSync("/usr/bin/python3");

  it.effect.runIf(hasHostPython3)(
    "allocates a real controlling TTY with job control, resize, and exit codes",
    () =>
      Effect.gen(function* () {
        const proc = yield* spawnFlatpakHostPtyProcess({
          command: "/usr/bin/python3",
          args: [
            "-E",
            "-s",
            "-c",
            FLATPAK_HOST_PTY_BRIDGE_SCRIPT,
            "95",
            "31",
            "/bin/bash",
            "-i",
            "-c",
            [
              "tty",
              "test -r /dev/tty && echo HAS_DEV_TTY",
              "stty size",
              "echo READY",
              "read -r _",
              "stty size",
              "exit 7",
            ].join("; "),
          ],
          env: { ...process.env, TERM: "xterm-256color" },
          shellLabel: "/bin/bash",
        });

        assert.isAbove(proc.pid, 0);

        let output = "";
        let readyResolve: (() => void) | null = null;
        const ready = new Promise<void>((resolve) => {
          readyResolve = resolve;
        });
        const exited = new Promise<{ exitCode: number; signal: number | null }>((resolve) => {
          proc.onExit(resolve);
        });

        proc.onData((chunk) => {
          output += chunk;
          if (output.includes("READY")) {
            readyResolve?.();
            readyResolve = null;
          }
        });

        yield* Effect.promise(() => ready);
        proc.resize(132, 44);
        proc.write("\n");

        const exit = yield* Effect.promise(() => exited);
        assert.equal(exit.exitCode, 7);
        assert.equal(exit.signal, null);
        assert.match(output, /\/dev\/pts\/\d+/);
        assert.include(output, "HAS_DEV_TTY");
        assert.include(output, "31 95");
        assert.include(output, "44 132");
        assert.notInclude(output, "cannot set terminal process group");
        assert.notInclude(output, "no job control");
      }),
  );

  it.effect.runIf(hasHostPython3)(
    "reports ENOENT when the requested shell does not exist so callers can fall back",
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.result(
          spawnFlatpakHostPtyProcess({
            command: "/usr/bin/python3",
            args: [
              "-E",
              "-s",
              "-c",
              FLATPAK_HOST_PTY_BRIDGE_SCRIPT,
              "80",
              "24",
              "/nonexistent/shell-binary-for-test",
            ],
            env: { ...process.env, TERM: "xterm-256color" },
            shellLabel: "/nonexistent/shell-binary-for-test",
          }),
        );

        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          const causeMessage =
            result.failure.cause instanceof Error
              ? result.failure.cause.message
              : String(result.failure.cause);
          assert.include(causeMessage, "ENOENT");
        }
      }),
  );

  it.effect.runIf(hasHostPython3)("delivers signals via kill() to terminate a running shell", () =>
    Effect.gen(function* () {
      const proc = yield* spawnFlatpakHostPtyProcess({
        command: "/usr/bin/python3",
        args: [
          "-E",
          "-s",
          "-c",
          FLATPAK_HOST_PTY_BRIDGE_SCRIPT,
          "80",
          "24",
          "/bin/sh",
          "-c",
          "echo ALIVE; exec sleep 30",
        ],
        env: { ...process.env, TERM: "xterm-256color" },
        shellLabel: "/bin/sh",
      });

      let output = "";
      const alive = new Promise<void>((resolve) => {
        proc.onData((chunk) => {
          output += chunk;
          if (output.includes("ALIVE")) resolve();
        });
      });
      const exited = new Promise<{ exitCode: number; signal: number | null }>((resolve) => {
        proc.onExit(resolve);
      });

      yield* Effect.promise(() => alive);
      proc.kill("SIGTERM");

      const exit = yield* Effect.promise(() => exited);
      assert.equal(exit.signal, 15);
    }),
  );
});
