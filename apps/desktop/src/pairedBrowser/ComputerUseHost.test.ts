// oxlint-disable effecttsgo/node-builtin-import -- Creates temporary host-root fixtures for Flatpak python3 resolution tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { resolveComputerHelperLaunch } from "./ComputerUseHost.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-computer-use-host-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveComputerHelperLaunch", () => {
  it("runs python3 directly outside Flatpak", () => {
    const launch = resolveComputerHelperLaunch({
      script: "print('ok')",
      env: { WAYLAND_DISPLAY: "wayland-1", PATH: "/usr/bin" },
      platform: "linux",
    });

    expect(launch.command).toBe("python3");
    expect(launch.args).toEqual(["-E", "-s", "-u", "-c", "print('ok')"]);
  });

  it("routes host python3 through flatpak-spawn --host inside Flatpak", () => {
    const hostRoot = makeTempDir();
    NodeFS.mkdirSync(NodePath.join(hostRoot, "usr/bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(hostRoot, "usr/bin/python3"), "#!/bin/sh\n", {
      mode: 0o755,
    });

    const launch = resolveComputerHelperLaunch({
      script: "print('ok')",
      env: {
        FLATPAK_ID: "com.chipichapa.sele",
        WAYLAND_DISPLAY: "wayland-1",
        PATH: "/usr/bin",
        GI_TYPELIB_PATH: "/app/lib/girepository-1.0",
        GST_PLUGIN_SYSTEM_PATH: "/app/lib/gstreamer-1.0",
      },
      platform: "linux",
      hostRoot,
    });

    expect(launch.command).toBe("flatpak-spawn");
    expect(launch.args).toContain("--host");
    expect(launch.args).toContain("--watch-bus");
    expect(launch.args.some((arg) => arg.includes("GI_TYPELIB_PATH"))).toBe(false);
    expect(launch.args.some((arg) => arg.includes("GST_PLUGIN_SYSTEM_PATH"))).toBe(false);
    expect(launch.args.slice(-7)).toEqual([
      "--",
      "/usr/bin/python3",
      "-E",
      "-s",
      "-u",
      "-c",
      "print('ok')",
    ]);
  });
});
