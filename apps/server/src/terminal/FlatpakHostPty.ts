// oxlint-disable effecttsgo/node-builtin-import -- Spawns the host PTY bridge via flatpak-spawn with a forwarded control socketpair.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import type * as NodeStream from "node:stream";
import * as NodeStringDecoder from "node:string_decoder";

import {
  FLATPAK_HOST_DEFAULT_PATH,
  FLATPAK_HOST_ROOT,
  buildFlatpakHostSpawn,
  checkFlatpakHostExecutable,
  findFlatpakHostCommand,
} from "@t3tools/shared/flatpak";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";

const CTRL_FD = 3;
const FALLBACK_HOST_PYTHON_PATHS = ["/usr/bin/python3", "/bin/python3"] as const;
const STDOUT_DRAIN_GRACE_MS = 250;

const POSIX_SIGNAL_NUMBERS = NodeOS.constants.signals as Readonly<Record<string, number>>;

// Runs on the host via `flatpak-spawn --host --forward-fd=3` so the shell owns a real host
// controlling terminal (/dev/pts/* and /dev/tty) instead of the sandbox's private devpts.
export const FLATPAK_HOST_PTY_BRIDGE_SCRIPT = [
  "import errno, fcntl, os, pty, select, signal, struct, sys, termios",
  "CTRL_FD = 3",
  "MAX_BUF = 65536",
  "def write_all(fd, data):",
  "    view = memoryview(data)",
  "    while view:",
  "        try:",
  "            written = os.write(fd, view)",
  "            if written <= 0:",
  "                return",
  "            view = view[written:]",
  "        except BlockingIOError:",
  "            select.select([], [fd], [], 0.1)",
  "        except OSError:",
  "            return",
  "def main():",
  "    cols = max(1, min(65535, int(sys.argv[1])))",
  "    rows = max(1, min(65535, int(sys.argv[2])))",
  "    cmd = sys.argv[3:]",
  "    master_fd, slave_fd = pty.openpty()",
  '    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))',
  "    err_r, err_w = os.pipe()",
  "    os.set_inheritable(err_w, False)",
  "    pid = os.fork()",
  "    if pid == 0:",
  "        os.close(err_r)",
  "        os.close(master_fd)",
  "        os.close(CTRL_FD)",
  "        for sig in (signal.SIGPIPE, signal.SIGINT, signal.SIGQUIT, signal.SIGTSTP, signal.SIGTTIN, signal.SIGTTOU, signal.SIGHUP, signal.SIGTERM):",
  "            try:",
  "                signal.signal(sig, signal.SIG_DFL)",
  "            except OSError:",
  "                pass",
  "        os.setsid()",
  "        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)",
  "        os.dup2(slave_fd, 0)",
  "        os.dup2(slave_fd, 1)",
  "        os.dup2(slave_fd, 2)",
  "        if slave_fd > 2:",
  "            os.close(slave_fd)",
  "        try:",
  "            os.execvp(cmd[0], cmd)",
  "        except OSError as exc:",
  '            code_name = errno.errorcode.get(exc.errno, "") if exc.errno else ""',
  '            msg = f"{code_name} {exc.strerror or str(exc)}".strip()',
  "            try:",
  '                os.write(err_w, f"{exc.errno or 0} {msg}\\n".encode("utf-8", "replace"))',
  "            except OSError:",
  "                pass",
  "            os._exit(127)",
  "    os.close(err_w)",
  "    os.close(slave_fd)",
  "    def signal_child(sig):",
  "        try:",
  "            os.killpg(pid, sig)",
  "        except ProcessLookupError:",
  "            pass",
  "        except OSError:",
  "            try:",
  "                os.kill(pid, sig)",
  "            except OSError:",
  "                pass",
  "    err_chunks = []",
  "    while True:",
  "        chunk = os.read(err_r, 4096)",
  "        if not chunk:",
  "            break",
  "        err_chunks.append(chunk)",
  "    os.close(err_r)",
  "    if err_chunks:",
  '        write_all(CTRL_FD, b"E " + b"".join(err_chunks))',
  "        try:",
  "            os.waitpid(pid, 0)",
  "        except ChildProcessError:",
  "            pass",
  "        os._exit(1)",
  '    write_all(CTRL_FD, f"P {pid}\\n".encode("ascii"))',
  "    wake_r, wake_w = os.pipe()",
  "    os.set_blocking(wake_r, False)",
  "    os.set_blocking(wake_w, False)",
  "    def on_sigchld(_signum, _frame):",
  "        try:",
  '            os.write(wake_w, b"c")',
  "        except OSError:",
  "            pass",
  "    def on_terminate(_signum, _frame):",
  "        signal_child(signal.SIGHUP)",
  "        try:",
  '            os.write(wake_w, b"t")',
  "        except OSError:",
  "            pass",
  "    signal.signal(signal.SIGCHLD, on_sigchld)",
  "    signal.signal(signal.SIGTERM, on_terminate)",
  "    signal.signal(signal.SIGHUP, on_terminate)",
  "    for fd in (master_fd, 0, 1, CTRL_FD):",
  "        os.set_blocking(fd, False)",
  "    in_buf = bytearray()",
  "    out_buf = bytearray()",
  "    ctrl_buf = bytearray()",
  "    stdin_open = True",
  "    master_open = True",
  "    ctrl_open = True",
  "    exit_status = None",
  "    def try_reap():",
  "        nonlocal exit_status",
  "        if exit_status is not None:",
  "            return",
  "        try:",
  "            wpid, status = os.waitpid(pid, os.WNOHANG)",
  "            if wpid == pid:",
  "                exit_status = status",
  "        except ChildProcessError:",
  "            exit_status = 0",
  "    def handle_ctrl_line(raw_line):",
  '        parts = raw_line.decode("ascii", "ignore").strip().split()',
  "        if not parts:",
  "            return",
  '        if parts[0] == "R" and len(parts) == 3:',
  "            try:",
  "                c = max(1, min(65535, int(parts[1])))",
  "                r = max(1, min(65535, int(parts[2])))",
  '                fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))',
  "            except (ValueError, OSError):",
  "                pass",
  '        elif parts[0] == "K" and len(parts) == 2:',
  "            try:",
  "                sig = int(parts[1])",
  "                if sig > 0:",
  "                    signal_child(sig)",
  "            except ValueError:",
  "                pass",
  "    while True:",
  "        try_reap()",
  "        if not master_open and not out_buf:",
  "            break",
  "        rlist = [wake_r]",
  "        wlist = []",
  "        if master_open and len(out_buf) < MAX_BUF:",
  "            rlist.append(master_fd)",
  "        if stdin_open and master_open and exit_status is None and len(in_buf) < MAX_BUF:",
  "            rlist.append(0)",
  "        if ctrl_open:",
  "            rlist.append(CTRL_FD)",
  "        if in_buf and master_open and exit_status is None:",
  "            wlist.append(master_fd)",
  "        if out_buf:",
  "            wlist.append(1)",
  "        try:",
  "            readable, writable, _ = select.select(rlist, wlist, [], 0.25)",
  "        except InterruptedError:",
  "            continue",
  "        if wake_r in readable:",
  "            try:",
  "                while os.read(wake_r, 256):",
  "                    pass",
  "            except BlockingIOError:",
  "                pass",
  "            try_reap()",
  "        if master_fd in readable:",
  "            try:",
  "                data = os.read(master_fd, 16384)",
  "                if data:",
  "                    out_buf.extend(data)",
  "                else:",
  "                    master_open = False",
  "            except BlockingIOError:",
  "                pass",
  "            except OSError as exc:",
  "                if exc.errno not in (errno.EAGAIN, errno.EINTR):",
  "                    master_open = False",
  "        if 1 in writable and out_buf:",
  "            try:",
  "                written = os.write(1, out_buf)",
  "                if written > 0:",
  "                    del out_buf[:written]",
  "            except BlockingIOError:",
  "                pass",
  "            except OSError:",
  "                out_buf.clear()",
  "                break",
  "        if 0 in readable:",
  "            try:",
  "                data = os.read(0, 16384)",
  "                if data:",
  "                    in_buf.extend(data)",
  "                else:",
  "                    stdin_open = False",
  "            except BlockingIOError:",
  "                pass",
  "            except OSError:",
  "                stdin_open = False",
  "        if master_fd in writable and in_buf:",
  "            try:",
  "                written = os.write(master_fd, in_buf)",
  "                if written > 0:",
  "                    del in_buf[:written]",
  "            except BlockingIOError:",
  "                pass",
  "            except OSError:",
  "                in_buf.clear()",
  "                master_open = False",
  "        if CTRL_FD in readable:",
  "            try:",
  "                data = os.read(CTRL_FD, 4096)",
  "                if not data:",
  "                    ctrl_open = False",
  "                    signal_child(signal.SIGHUP)",
  "                else:",
  "                    ctrl_buf.extend(data)",
  "                    while True:",
  '                        nl = ctrl_buf.find(b"\\n")',
  "                        if nl < 0:",
  "                            break",
  "                        line = bytes(ctrl_buf[:nl])",
  "                        del ctrl_buf[:nl + 1]",
  "                        handle_ctrl_line(line)",
  "            except BlockingIOError:",
  "                pass",
  "            except OSError:",
  "                ctrl_open = False",
  "                signal_child(signal.SIGHUP)",
  "        if exit_status is not None and master_open:",
  "            while True:",
  "                try:",
  "                    data = os.read(master_fd, 16384)",
  "                    if not data:",
  "                        master_open = False",
  "                        break",
  "                    out_buf.extend(data)",
  "                except BlockingIOError:",
  "                    master_open = False",
  "                    break",
  "                except OSError:",
  "                    master_open = False",
  "                    break",
  "    if out_buf:",
  "        write_all(1, out_buf)",
  "    if exit_status is None:",
  "        try:",
  "            _, exit_status = os.waitpid(pid, 0)",
  "        except ChildProcessError:",
  "            exit_status = 0",
  "    if os.WIFEXITED(exit_status):",
  "        exit_code, exit_sig = os.WEXITSTATUS(exit_status), 0",
  "    elif os.WIFSIGNALED(exit_status):",
  "        exit_code, exit_sig = 0, os.WTERMSIG(exit_status)",
  "    else:",
  "        exit_code, exit_sig = 1, 0",
  "    if ctrl_open:",
  '        write_all(CTRL_FD, f"X {exit_code} {exit_sig}\\n".encode("ascii"))',
  "main()",
].join("\n");

export function resolveFlatpakHostPythonPath(
  env: NodeJS.ProcessEnv,
  hostRoot: string = FLATPAK_HOST_ROOT,
): string | undefined {
  const searchPath = env.PATH?.trim()
    ? `${env.PATH}:${FLATPAK_HOST_DEFAULT_PATH}`
    : FLATPAK_HOST_DEFAULT_PATH;
  const found = findFlatpakHostCommand("python3", searchPath, undefined, hostRoot);
  if (typeof found === "object") {
    return found.path;
  }
  for (const candidate of FALLBACK_HOST_PYTHON_PATHS) {
    if (checkFlatpakHostExecutable(candidate, hostRoot) === "ok") {
      return candidate;
    }
  }
  return undefined;
}

export function buildFlatpakHostPtySpawn(input: {
  readonly pythonPath: string;
  readonly shell: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly env: NodeJS.ProcessEnv;
  readonly sandboxEnv?: NodeJS.ProcessEnv | undefined;
}) {
  const cols = Math.max(1, Math.min(65535, Math.floor(input.cols)));
  const rows = Math.max(1, Math.min(65535, Math.floor(input.rows)));
  const env =
    input.env["TERM"] === undefined ? { ...input.env, TERM: "xterm-256color" } : input.env;
  return buildFlatpakHostSpawn({
    command: input.pythonPath,
    args: [
      "-E",
      "-s",
      "-c",
      FLATPAK_HOST_PTY_BRIDGE_SCRIPT,
      String(cols),
      String(rows),
      input.shell,
      ...input.args,
    ],
    cwd: input.cwd,
    env,
    extendEnv: false,
    forwardFds: [CTRL_FD],
    ...(input.sandboxEnv !== undefined ? { sandboxEnv: input.sandboxEnv } : {}),
  });
}

function signalNumberForName(signal: string | undefined): number {
  const name = signal?.trim() || "SIGTERM";
  const number = POSIX_SIGNAL_NUMBERS[name];
  return typeof number === "number" && number > 0 ? number : (POSIX_SIGNAL_NUMBERS.SIGTERM ?? 15);
}

class FlatpakHostPtyProcess implements PtyAdapter.PtyProcess {
  readonly pid: number;
  private readonly child: NodeChildProcess.ChildProcessByStdio<
    NodeStream.Writable,
    NodeStream.Readable,
    NodeStream.Readable
  >;
  private readonly ctrl: NodeStream.Duplex;
  private readonly decoder = new NodeStringDecoder.StringDecoder("utf8");
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;
  private pendingExit: PtyAdapter.PtyExitEvent | undefined;
  private stdoutEnded = false;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    pid: number,
    child: NodeChildProcess.ChildProcessByStdio<
      NodeStream.Writable,
      NodeStream.Readable,
      NodeStream.Readable
    >,
    ctrl: NodeStream.Duplex,
    initialExit?: PtyAdapter.PtyExitEvent,
  ) {
    this.pid = pid;
    this.child = child;
    this.ctrl = ctrl;

    child.stdout.on("data", (chunk: Buffer) => {
      const text = this.decoder.write(chunk);
      if (text.length === 0) return;
      for (const listener of this.dataListeners) listener(text);
    });
    child.stdout.on("end", () => {
      this.stdoutEnded = true;
      const tail = this.decoder.end();
      if (tail.length > 0) {
        for (const listener of this.dataListeners) listener(tail);
      }
      if (this.pendingExit) {
        this.emitExit(this.pendingExit);
      }
    });

    if (initialExit) {
      this.handleExitSignal(initialExit);
    }
  }

  handleExitSignal(event: PtyAdapter.PtyExitEvent): void {
    if (this.exitEvent || this.pendingExit) return;
    if (this.stdoutEnded) {
      this.emitExit(event);
      return;
    }
    this.pendingExit = event;
    // oxlint-disable-next-line effecttsgo/global-timers -- Imperative PtyProcess event bridge bounds stdout drain before emitting exit.
    this.drainTimer = setTimeout(() => {
      if (this.pendingExit) this.emitExit(this.pendingExit);
    }, STDOUT_DRAIN_GRACE_MS);
    this.drainTimer.unref?.();
  }

  private emitExit(event: PtyAdapter.PtyExitEvent): void {
    if (this.exitEvent) return;
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    this.pendingExit = undefined;
    this.exitEvent = event;
    for (const listener of this.exitListeners) listener(event);
    this.exitListeners.clear();
  }

  write(data: string | Buffer): void {
    if (this.exitEvent || this.child.stdin.destroyed || !this.child.stdin.writable) return;
    this.child.stdin.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.exitEvent || this.ctrl.destroyed || !this.ctrl.writable) return;
    const safeCols = Math.max(1, Math.min(65535, Math.floor(cols)));
    const safeRows = Math.max(1, Math.min(65535, Math.floor(rows)));
    this.ctrl.write(`R ${safeCols} ${safeRows}\n`);
  }

  kill(signal?: string): void {
    if (this.exitEvent) return;
    const sigNum = signalNumberForName(signal);
    if (!this.ctrl.destroyed && this.ctrl.writable) {
      this.ctrl.write(`K ${sigNum}\n`);
    }
    if (signal === "SIGKILL" || this.ctrl.destroyed) {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }

  onData(callback: (data: string) => void): () => void {
    this.dataListeners.add(callback);
    if (this.dataListeners.size === 1) {
      this.child.stdout.resume();
    }
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitEvent) {
      callback(this.exitEvent);
      return () => {};
    }
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }
}

export function spawnFlatpakHostPtyProcess(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly shellLabel: string;
  readonly cwd?: string | undefined;
}): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
  return Effect.callback<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError>((resume) => {
    let settled = false;
    let ptyProcess: FlatpakHostPtyProcess | null = null;
    let ctrlBuffer = "";
    let stderrText = "";

    let child: NodeChildProcess.ChildProcessByStdio<
      NodeStream.Writable,
      NodeStream.Readable,
      NodeStream.Readable
    >;
    try {
      child = NodeChildProcess.spawn(input.command, [...input.args], {
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        env: input.env,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      }) as NodeChildProcess.ChildProcessByStdio<
        NodeStream.Writable,
        NodeStream.Readable,
        NodeStream.Readable
      >;
    } catch (cause) {
      resume(
        Effect.fail(
          new PtyAdapter.PtySpawnError({
            adapter: "flatpak-host-pty",
            shell: input.shellLabel,
            cause,
          }),
        ),
      );
      return;
    }

    const ctrl = child.stdio[CTRL_FD] as NodeStream.Duplex | null | undefined;
    if (!ctrl) {
      child.kill("SIGKILL");
      resume(
        Effect.fail(
          new PtyAdapter.PtySpawnError({
            adapter: "flatpak-host-pty",
            shell: input.shellLabel,
            cause: new Error("Failed to open Flatpak host PTY control channel."),
          }),
        ),
      );
      return;
    }

    // Hold stdout until onData subscribes so initial shell output is not dropped between handshake and attach.
    child.stdout.pause();
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    ctrl.on("error", () => {});

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrText.length < 4096) {
        stderrText += chunk.toString("utf8");
      }
    });

    const failStartup = (cause: unknown) => {
      if (settled) return;
      settled = true;
      resume(
        Effect.fail(
          new PtyAdapter.PtySpawnError({
            adapter: "flatpak-host-pty",
            shell: input.shellLabel,
            cause,
          }),
        ),
      );
    };

    const parseExitLine = (parts: ReadonlyArray<string>): PtyAdapter.PtyExitEvent => {
      const code = Number(parts[1] ?? "0");
      const signal = Number(parts[2] ?? "0");
      return {
        exitCode: Number.isInteger(code) ? code : 0,
        signal: Number.isInteger(signal) && signal > 0 ? signal : null,
      };
    };

    ctrl.on("data", (chunk: Buffer) => {
      ctrlBuffer += chunk.toString("utf8");
      let newlineIndex = ctrlBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = ctrlBuffer.slice(0, newlineIndex).trim();
        ctrlBuffer = ctrlBuffer.slice(newlineIndex + 1);
        newlineIndex = ctrlBuffer.indexOf("\n");
        if (line.length === 0) continue;

        if (line.startsWith("P ") && !settled) {
          const hostPid = Number(line.slice(2).trim());
          if (!Number.isInteger(hostPid) || hostPid <= 0) {
            failStartup(new Error(`Invalid host PTY PID: ${line}`));
            return;
          }
          settled = true;
          ptyProcess = new FlatpakHostPtyProcess(hostPid, child, ctrl);
          resume(Effect.succeed(ptyProcess));
          continue;
        }

        if (line.startsWith("E ") && !settled) {
          failStartup(new Error(`Host shell exec failed: ${line.slice(2).trim()}`));
          return;
        }

        if (line.startsWith("X ")) {
          const exitEvent = parseExitLine(line.split(/\s+/));
          if (ptyProcess) {
            ptyProcess.handleExitSignal(exitEvent);
          } else if (!settled) {
            failStartup(new Error(`Host PTY exited before startup (code ${exitEvent.exitCode}).`));
          }
        }
      }
    });

    child.on("error", (cause) => {
      if (!settled) {
        failStartup(cause);
      } else {
        ptyProcess?.handleExitSignal({ exitCode: 1, signal: null });
      }
    });

    child.on("exit", (code, signal) => {
      const sigNum = signal ? (POSIX_SIGNAL_NUMBERS[signal] ?? null) : null;
      if (!settled) {
        const detail = stderrText.trim();
        failStartup(
          new Error(
            detail.length > 0
              ? `Flatpak host PTY bridge exited before startup: ${detail}`
              : `Flatpak host PTY bridge exited before startup (code ${code ?? "null"}, signal ${signal ?? "null"}).`,
          ),
        );
      } else {
        ptyProcess?.handleExitSignal({ exitCode: code ?? 0, signal: sigNum });
      }
    });

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    });
  });
}
