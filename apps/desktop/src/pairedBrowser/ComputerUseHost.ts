// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Manages the long-lived Wayland/X11 portal helper process over stdio JSON-lines.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeReadline from "node:readline";
import * as NodeTimers from "node:timers";

import type {
  ComputerUseAction,
  ComputerUseResult,
  ComputerUseSettingsRequest,
  ComputerUseSettingsState,
} from "@t3tools/contracts/pairedBrowser";
import {
  FLATPAK_HOST_DEFAULT_PATH,
  buildFlatpakHostSpawn,
  checkFlatpakHostExecutable,
  findFlatpakHostCommand,
  isRunningInFlatpak,
} from "@t3tools/shared/flatpak";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const FALLBACK_HOST_PYTHON_PATHS = ["/usr/bin/python3", "/bin/python3"] as const;

export function resolveComputerHelperLaunch(input: {
  readonly script: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly hostRoot?: string;
}): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
} {
  if (!isRunningInFlatpak(input.env, input.platform)) {
    return {
      command: "python3",
      args: ["-E", "-s", "-u", "-c", input.script],
      env: input.env,
    };
  }
  const searchPath = input.env.PATH?.trim()
    ? `${input.env.PATH}:${FLATPAK_HOST_DEFAULT_PATH}`
    : FLATPAK_HOST_DEFAULT_PATH;
  const found = findFlatpakHostCommand("python3", searchPath, undefined, input.hostRoot);
  let pythonPath = typeof found === "object" ? found.path : undefined;
  if (pythonPath === undefined) {
    for (const candidate of FALLBACK_HOST_PYTHON_PATHS) {
      if (checkFlatpakHostExecutable(candidate, input.hostRoot) === "ok") {
        pythonPath = candidate;
        break;
      }
    }
  }
  const wrapped = buildFlatpakHostSpawn({
    command: pythonPath ?? "python3",
    args: ["-E", "-s", "-u", "-c", input.script],
    sandboxEnv: {},
    env: {
      PATH: FLATPAK_HOST_DEFAULT_PATH,
      DISPLAY: input.env.DISPLAY ?? "",
      WAYLAND_DISPLAY: input.env.WAYLAND_DISPLAY ?? "",
      XDG_SESSION_TYPE: input.env.XDG_SESSION_TYPE ?? "",
      ...(input.env.XAUTHORITY ? { XAUTHORITY: input.env.XAUTHORITY } : {}),
    },
  });
  return {
    command: wrapped.command,
    args: wrapped.args,
    env: wrapped.env,
  };
}

class ComputerAutomationController {
  private child: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<
    number,
    {
      resolve(value: Record<string, unknown>): void;
      reject(error: Error): void;
      timer: ReturnType<typeof NodeTimers.setTimeout>;
    }
  >();
  private nextId = 0;
  private executing = false;
  private generation = 0;
  private state: ComputerUseSettingsState = { status: "disconnected" };
  private readonly listeners = new Set<() => void>();

  private readonly platform: NodeJS.Platform;
  private readonly helperPath: string;

  constructor(platform: NodeJS.Platform, helperPath: string) {
    this.platform = platform;
    this.helperPath = helperPath;
  }

  get status(): ComputerUseSettingsState {
    return { ...this.state };
  }

  get connected(): boolean {
    return this.state.status === "connected";
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(next: ComputerUseSettingsState): void {
    const wasConnected = this.state.status === "connected";
    this.state = next;
    if (wasConnected !== (next.status === "connected")) {
      for (const listener of this.listeners) listener();
    }
  }

  async connect(): Promise<ComputerUseSettingsState> {
    if (this.state.status === "connected" || this.state.status === "connecting") {
      return this.status;
    }
    const generation = ++this.generation;
    this.setState({ status: "connecting" });
    try {
      if (this.platform !== "linux") {
        throw new Error("Desktop portal sharing is currently supported on Linux.");
      }
      const script = await NodeFSP.readFile(this.helperPath, "utf8");
      const launch = resolveComputerHelperLaunch({
        script,
        env: process.env,
        platform: this.platform,
      });
      if (generation !== this.generation) return this.status;

      const child = NodeChildProcess.spawn(launch.command, [...launch.args], {
        env: launch.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;
      let diagnostics = "";
      child.stderr.on("data", (data: Buffer) => {
        diagnostics = (diagnostics + data.toString("utf8")).slice(-2000);
      });
      NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
        if (this.child !== child) return;
        try {
          const message = JSON.parse(line) as {
            id?: number;
            event?: string;
            error?: string;
            result?: Record<string, unknown>;
          };
          if (message.event === "disconnected") {
            this.disconnect();
            return;
          }
          if (typeof message.id !== "number") return;
          const pending = this.pending.get(message.id);
          if (!pending) return;
          NodeTimers.clearTimeout(pending.timer);
          this.pending.delete(message.id);
          if (typeof message.error === "string") pending.reject(new Error(message.error));
          else pending.resolve(message.result ?? {});
        } catch {
          // Ignore malformed stdout lines from GStreamer warnings.
        }
      });
      const ended = (error: Error): void => {
        if (this.child !== child) return;
        this.child = null;
        this.setState({ status: "error", message: error.message });
        for (const pending of this.pending.values()) {
          NodeTimers.clearTimeout(pending.timer);
          pending.reject(error);
        }
        this.pending.clear();
      };
      child.on("error", ended);
      child.stdin.on("error", ended);
      child.on("exit", () => ended(new Error(diagnostics.trim() || "Desktop sharing has ended.")));

      const result = await this.request({ action: "connect" }, 150_000);
      if (generation !== this.generation) return this.status;
      const backend = result.backend;
      if (backend !== "portal" && backend !== "x11") {
        throw new Error("Desktop sharing helper returned an unknown backend.");
      }
      this.setState({ status: "connected", backend });
      return this.status;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (generation === this.generation) {
        this.disconnect();
        this.setState({ status: "error", message });
      }
      return this.status;
    }
  }

  disconnect(): ComputerUseSettingsState {
    this.generation++;
    const child = this.child;
    this.child = null;
    child?.stdin.end();
    if (child) {
      const timer = NodeTimers.setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
      }, 1500);
      timer.unref?.();
      child.once("exit", () => NodeTimers.clearTimeout(timer));
    }
    for (const pending of this.pending.values()) {
      NodeTimers.clearTimeout(pending.timer);
      pending.reject(new Error("Desktop sharing was disconnected."));
    }
    this.pending.clear();
    this.setState({ status: "disconnected" });
    return this.status;
  }

  async invoke(action: ComputerUseAction): Promise<ComputerUseResult> {
    if (action.type === "status") {
      if (this.state.status === "connected" && this.state.backend) {
        return {
          description: `Desktop sharing is connected via ${this.state.backend === "portal" ? "Wayland portal" : "X11"}.`,
          backend: this.state.backend,
        };
      }
      return {
        description:
          this.state.message ??
          "Desktop sharing is not connected. Connect Desktop sharing in Settings → Browser.",
      };
    }

    if (this.state.status !== "connected") {
      throw new Error(
        this.state.message ??
          "Desktop sharing is not connected. Connect Desktop sharing in Settings → Browser first.",
      );
    }
    if (this.executing) {
      throw new Error("Another desktop action is already in progress. Retry after it finishes.");
    }
    this.executing = true;
    try {
      const backend = this.state.backend;
      const payload = toHelperPayload(action);
      const result = await this.request(payload);
      if (action.type === "screenshot") {
        const data = typeof result.data === "string" ? result.data : "";
        const width = typeof result.width === "number" ? Math.round(result.width) : 0;
        const height = typeof result.height === "number" ? Math.round(result.height) : 0;
        if (!data || width <= 0 || height <= 0) {
          throw new Error("The shared desktop did not return a valid PNG screenshot.");
        }
        return {
          description: `Shared desktop: ${width} × ${height}. Coordinates refer to this full image.`,
          ...(backend ? { backend } : {}),
          screenshot: { mimeType: "image/png", data, width, height },
        };
      }
      return {
        description: `Completed desktop ${action.type}.`,
        ...(backend ? { backend } : {}),
      };
    } finally {
      this.executing = false;
    }
  }

  private request(
    input: Record<string, unknown>,
    timeout = 20_000,
  ): Promise<Record<string, unknown>> {
    const child = this.child;
    if (!child?.stdin.writable) {
      return Promise.reject(new Error("Desktop sharing connection is closed."));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = NodeTimers.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Desktop sharing request timed out."));
        if (input.action !== "connect" && this.child === child) this.disconnect();
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ ...input, id })}\n`, (error) => {
        if (!error) return;
        NodeTimers.clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }
}

function toHelperPayload(
  action: Exclude<ComputerUseAction, { type: "status" }>,
): Record<string, unknown> {
  switch (action.type) {
    case "screenshot":
      return { action: "screenshot" };
    case "move":
      return { action: "move", x: action.x, y: action.y };
    case "click":
      return {
        action: "click",
        x: action.x,
        y: action.y,
        ...(action.button !== undefined ? { button: action.button } : {}),
        ...(action.count !== undefined ? { count: action.count } : {}),
      };
    case "drag":
      return {
        action: "drag",
        x: action.x,
        y: action.y,
        toX: action.toX,
        toY: action.toY,
      };
    case "key":
      return { action: "key", key: action.key };
    case "type":
      return { action: "type", text: action.text };
    case "scroll":
      return {
        action: "scroll",
        dx: action.dx ?? 0,
        dy: action.dy ?? 0,
      };
  }
}

export class ComputerUseHost extends Context.Service<
  ComputerUseHost,
  {
    readonly settings: (
      request: ComputerUseSettingsRequest,
    ) => Effect.Effect<ComputerUseSettingsState>;
    readonly invoke: (action: ComputerUseAction) => Promise<ComputerUseResult>;
    readonly isConnected: () => boolean;
    readonly onChange: (listener: () => void) => () => void;
  }
>()("@t3tools/desktop/pairedBrowser/ComputerUseHost") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const helperPath = environment.isPackaged
    ? environment.path.join(environment.resourcesPath, "computer-helper.py")
    : environment.path.join(
        environment.rootDir,
        "apps",
        "desktop",
        "resources",
        "computer-helper.py",
      );
  const controller = new ComputerAutomationController(environment.platform, helperPath);

  yield* Effect.addFinalizer(() => Effect.sync(() => void controller.disconnect()));

  return ComputerUseHost.of({
    settings: Effect.fn("ComputerUseHost.settings")(function (request: ComputerUseSettingsRequest) {
      switch (request.action) {
        case "status":
          return Effect.sync(() => controller.status);
        case "connect":
          return Effect.sync(() => {
            void controller.connect();
            return controller.status;
          });
        case "disconnect":
          return Effect.sync(() => controller.disconnect());
      }
    }),
    invoke: (action) => controller.invoke(action),
    isConnected: () => controller.connected,
    onChange: (listener) => controller.onChange(listener),
  });
});

export const layer = Layer.effect(ComputerUseHost, make);
