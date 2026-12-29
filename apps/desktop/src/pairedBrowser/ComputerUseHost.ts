// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Manages the long-lived OS desktop helper process over stdio JSON-lines.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeReadline from "node:readline";
import * as NodeTimers from "node:timers";

import type {
  ComputerUseAction,
  ComputerUseBackend,
  ComputerUseMode,
  ComputerUseModeAvailability,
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

const VALID_BACKENDS = new Set<ComputerUseBackend>([
  "portal",
  "x11",
  "transient-seat",
  "isolated-wayland",
  "isolated-x11",
  "macos",
  "windows",
]);

const VALID_MODES = new Set<ComputerUseMode>([
  "current-desktop",
  "current-desktop-seat",
  "isolated-desktop",
]);

export function supportedComputerUseModes(
  platform: NodeJS.Platform,
): ReadonlyArray<ComputerUseMode> {
  if (platform === "linux") {
    return ["current-desktop", "current-desktop-seat", "isolated-desktop"];
  }
  if (platform === "darwin" || platform === "win32") {
    return ["current-desktop"];
  }
  return [];
}

export function computerHelperResourceName(platform: NodeJS.Platform): string | null {
  if (platform === "linux") return "computer-helper-linux.py";
  if (platform === "darwin") return "computer-helper-macos.jxa.js";
  if (platform === "win32") return "computer-helper-windows.ps1";
  return null;
}

export function resolveComputerHelperLaunch(input: {
  readonly helperPath?: string;
  readonly script?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly hostRoot?: string;
}): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
} {
  if (input.platform === "darwin") {
    if (!input.helperPath) {
      throw new Error("macOS desktop helper path is missing.");
    }
    return {
      command: "/usr/bin/osascript",
      args: ["-l", "JavaScript", input.helperPath],
      env: input.env,
    };
  }

  if (input.platform === "win32") {
    if (!input.helperPath) {
      throw new Error("Windows desktop helper path is missing.");
    }
    const windowsRoot = input.env.SystemRoot ?? input.env.SYSTEMROOT;
    const command = windowsRoot
      ? `${windowsRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
      : "powershell.exe";
    return {
      command,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        input.helperPath,
      ],
      env: input.env,
    };
  }

  const script = input.script ?? "";
  if (!isRunningInFlatpak(input.env, input.platform)) {
    return {
      command: "python3",
      args: ["-E", "-s", "-u", "-c", script],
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
    args: ["-E", "-s", "-u", "-c", script],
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

function isComputerUseBackend(value: unknown): value is ComputerUseBackend {
  return typeof value === "string" && VALID_BACKENDS.has(value as ComputerUseBackend);
}

function isComputerUseMode(value: unknown): value is ComputerUseMode {
  return typeof value === "string" && VALID_MODES.has(value as ComputerUseMode);
}

function parseProbedModes(
  raw: unknown,
  allowed: ReadonlyArray<ComputerUseMode>,
): ReadonlyArray<ComputerUseModeAvailability> {
  const allowedSet = new Set(allowed);
  if (!Array.isArray(raw)) {
    return allowed.map((mode) => ({ mode, available: true }));
  }
  const parsed: ComputerUseModeAvailability[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (!isComputerUseMode(record.mode) || !allowedSet.has(record.mode)) continue;
    if (typeof record.available !== "boolean") continue;
    parsed.push({
      mode: record.mode,
      available: record.available,
      ...(typeof record.reason === "string" && record.reason.trim()
        ? { reason: record.reason.trim() }
        : {}),
    });
  }
  return parsed.length > 0 ? parsed : allowed.map((mode) => ({ mode, available: true }));
}

function describeBackend(backend: ComputerUseBackend): string {
  switch (backend) {
    case "portal":
      return "Wayland portal";
    case "x11":
      return "X11";
    case "transient-seat":
      return "Wayland separate seat";
    case "isolated-wayland":
      return "isolated Wayland desktop";
    case "isolated-x11":
      return "isolated X11 desktop";
    case "macos":
      return "macOS";
    case "windows":
      return "Windows";
  }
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
  private state: ComputerUseSettingsState;
  private probedModes: ReadonlyArray<ComputerUseModeAvailability> | null = null;
  private probeInFlight: Promise<ReadonlyArray<ComputerUseModeAvailability>> | null = null;
  private readonly listeners = new Set<() => void>();

  private readonly platform: NodeJS.Platform;
  private readonly helperPath: string | null;
  private readonly supportedModes: ReadonlyArray<ComputerUseMode>;

  constructor(platform: NodeJS.Platform, helperPath: string | null) {
    this.platform = platform;
    this.helperPath = helperPath;
    this.supportedModes = supportedComputerUseModes(platform);
    const defaultModes = this.supportedModes.map((mode) => ({ mode, available: true }));
    if (platform !== "linux") {
      this.probedModes = defaultModes;
    }
    this.state = {
      status: "disconnected",
      modes: defaultModes,
    };
  }

  get status(): ComputerUseSettingsState {
    return {
      ...this.state,
      ...(this.probedModes ? { modes: [...this.probedModes] } : {}),
    };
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
    this.state = {
      ...next,
      ...(this.probedModes
        ? { modes: [...this.probedModes] }
        : next.modes
          ? { modes: next.modes }
          : {}),
    };
    if (wasConnected !== (next.status === "connected")) {
      for (const listener of this.listeners) listener();
    }
  }

  async ensureModesProbed(): Promise<ComputerUseSettingsState> {
    if (this.probedModes !== null || this.platform !== "linux" || !this.helperPath) {
      return this.status;
    }
    if (!this.probeInFlight) {
      this.probeInFlight = this.runProbe().finally(() => {
        this.probeInFlight = null;
      });
    }
    await this.probeInFlight;
    return this.status;
  }

  private async runProbe(): Promise<ReadonlyArray<ComputerUseModeAvailability>> {
    const fallback = this.supportedModes.map((mode) => ({ mode, available: true }));
    if (!this.helperPath) {
      this.probedModes = fallback;
      return fallback;
    }
    try {
      const script = await NodeFSP.readFile(this.helperPath, "utf8");
      const launch = resolveComputerHelperLaunch({
        helperPath: this.helperPath,
        script,
        env: process.env,
        platform: this.platform,
      });
      const child = NodeChildProcess.spawn(launch.command, [...launch.args], {
        env: launch.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = NodeTimers.setTimeout(() => {
          child.kill("SIGTERM");
          reject(new Error("Desktop mode probe timed out."));
        }, 5_000);
        const finish = (fn: () => void) => {
          NodeTimers.clearTimeout(timer);
          child.stdin.end();
          fn();
        };
        NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
          try {
            const message = JSON.parse(line) as {
              id?: number;
              error?: string;
              result?: Record<string, unknown>;
            };
            if (message.id !== 1) return;
            if (typeof message.error === "string") {
              finish(() => reject(new Error(message.error)));
            } else {
              finish(() => resolve(message.result ?? {}));
            }
          } catch {
            // Ignore unrelated stdout lines.
          }
        });
        child.once("error", (error) => finish(() => reject(error)));
        child.once("exit", () => finish(() => reject(new Error("Desktop mode probe exited."))));
        child.stdin.write(`${JSON.stringify({ id: 1, action: "probe" })}\n`);
      });
      const modes = parseProbedModes(result.modes, this.supportedModes);
      this.probedModes = modes;
      this.state = { ...this.state, modes: [...modes] };
      return modes;
    } catch {
      this.probedModes = fallback;
      return fallback;
    }
  }

  async connect(requestedMode?: ComputerUseMode): Promise<ComputerUseSettingsState> {
    if (this.state.status === "connected" || this.state.status === "connecting") {
      return this.status;
    }
    const mode = requestedMode ?? "current-desktop";
    if (!this.supportedModes.includes(mode) || !this.helperPath) {
      this.setState({
        status: "error",
        message: `Desktop sharing mode "${mode}" is not supported on ${this.platform}.`,
      });
      return this.status;
    }
    const generation = ++this.generation;
    this.setState({ status: "connecting", mode });
    try {
      const script =
        this.platform === "linux" ? await NodeFSP.readFile(this.helperPath, "utf8") : undefined;
      const launch = resolveComputerHelperLaunch({
        helperPath: this.helperPath,
        ...(script !== undefined ? { script } : {}),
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

      const result = await this.request({ action: "connect", mode }, 150_000);
      if (generation !== this.generation) return this.status;
      const backend = result.backend;
      if (!isComputerUseBackend(backend)) {
        throw new Error("Desktop sharing helper returned an unknown backend.");
      }
      const resolvedMode = isComputerUseMode(result.mode) ? result.mode : mode;
      this.setState({ status: "connected", mode: resolvedMode, backend });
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
          description: `Desktop sharing is connected via ${describeBackend(this.state.backend)}.`,
          ...(this.state.mode ? { mode: this.state.mode } : {}),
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
      const mode = this.state.mode;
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
          ...(mode ? { mode } : {}),
          ...(backend ? { backend } : {}),
          screenshot: { mimeType: "image/png", data, width, height },
        };
      }
      if (action.type === "launch") {
        const pid = typeof result.pid === "number" ? result.pid : undefined;
        return {
          description:
            pid !== undefined
              ? `Launched ${action.command} (pid ${pid}) on the isolated desktop.`
              : `Launched ${action.command} on the isolated desktop.`,
          ...(mode ? { mode } : {}),
          ...(backend ? { backend } : {}),
        };
      }
      return {
        description: `Completed desktop ${action.type}.`,
        ...(mode ? { mode } : {}),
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
    case "launch":
      return {
        action: "launch",
        command: action.command,
        ...(action.args !== undefined ? { args: [...action.args] } : {}),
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
  const resourceName = computerHelperResourceName(environment.platform);
  const helperPath =
    resourceName === null
      ? null
      : environment.isPackaged
        ? environment.path.join(environment.resourcesPath, resourceName)
        : environment.path.join(environment.rootDir, "apps", "desktop", "resources", resourceName);
  const controller = new ComputerAutomationController(environment.platform, helperPath);

  yield* Effect.addFinalizer(() => Effect.sync(() => void controller.disconnect()));

  return ComputerUseHost.of({
    settings: Effect.fn("ComputerUseHost.settings")(function (request: ComputerUseSettingsRequest) {
      switch (request.action) {
        case "status":
          return Effect.promise(() => controller.ensureModesProbed());
        case "connect":
          return Effect.sync(() => {
            void controller.connect(request.mode);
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
