// oxlint-disable effecttsgo/node-builtin-import -- Creates temporary host-root fixtures and runs the Linux helper protocol test.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  computerHelperResourceName,
  resolveComputerHelperLaunch,
  supportedComputerUseModes,
} from "./ComputerUseHost.ts";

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

describe("platform capabilities", () => {
  it("exposes all three desktop modes only on Linux", () => {
    expect(supportedComputerUseModes("linux")).toEqual([
      "current-desktop",
      "current-desktop-seat",
      "isolated-desktop",
    ]);
    expect(supportedComputerUseModes("darwin")).toEqual(["current-desktop"]);
    expect(supportedComputerUseModes("win32")).toEqual(["current-desktop"]);
  });

  it("maps each platform to its own helper resource", () => {
    expect(computerHelperResourceName("linux")).toBe("computer-helper-linux.py");
    expect(computerHelperResourceName("darwin")).toBe("computer-helper-macos.jxa.js");
    expect(computerHelperResourceName("win32")).toBe("computer-helper-windows.ps1");
  });
});

describe("resolveComputerHelperLaunch", () => {
  it("runs python3 directly outside Flatpak on Linux", () => {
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

  it("launches the macOS helper via osascript with file path", () => {
    const launch = resolveComputerHelperLaunch({
      helperPath: "/Applications/Sele.app/Contents/Resources/computer-helper-macos.jxa.js",
      env: {},
      platform: "darwin",
    });

    expect(launch.command).toBe("/usr/bin/osascript");
    expect(launch.args).toEqual([
      "-l",
      "JavaScript",
      "/Applications/Sele.app/Contents/Resources/computer-helper-macos.jxa.js",
    ]);
  });

  it("launches the Windows helper via Windows PowerShell", () => {
    const launch = resolveComputerHelperLaunch({
      helperPath: "C:\\Program Files\\Sele\\resources\\computer-helper-windows.ps1",
      env: { SystemRoot: "C:\\Windows" },
      platform: "win32",
    });

    expect(launch.command).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(launch.args).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\Program Files\\Sele\\resources\\computer-helper-windows.ps1",
    ]);
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("computer-helper-linux.py", () => {
  const helperPath = NodePath.resolve(
    import.meta.dirname,
    "../../resources/computer-helper-linux.py",
  );

  it("probes transient seat support and completes Wayland transient-seat capture and input", () => {
    const script = `
import array, base64, importlib.util, json, mmap, os, socket, struct, tempfile, threading

spec = importlib.util.spec_from_file_location("helper", ${JSON.stringify(helperPath)})
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

def pack_str(s):
    b = s.encode("utf-8") + b"\\x00"
    return struct.pack("<I", len(b)) + b + b"\\x00" * ((-len(b)) % 4)

def msg(obj_id, opcode, payload=b""):
    return struct.pack("<II", obj_id, ((8 + len(payload)) << 16) | opcode) + payload

def start_mock_compositor(sock_path, advertise_transient_seat=True):
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(sock_path)
    srv.listen(4)
    events = []
    stop = threading.Event()

    def serve():
        while not stop.is_set():
            srv.settimeout(0.2)
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                buf = bytearray()
                fds = []
                objs = {}
                pools = {}
                bufs = {}
                while True:
                    data, anc, _, _ = conn.recvmsg(65536, socket.CMSG_SPACE(64 * 4))
                    if not data:
                        break
                    buf.extend(data)
                    for lvl, typ, cdata in anc:
                        if lvl == socket.SOL_SOCKET and typ == socket.SCM_RIGHTS:
                            arr = array.array("i")
                            arr.frombytes(cdata[: len(cdata) - (len(cdata) % arr.itemsize)])
                            fds.extend(arr)
                    while len(buf) >= 8:
                        obj_id, size_op = struct.unpack_from("<II", buf, 0)
                        size = size_op >> 16
                        opcode = size_op & 0xFFFF
                        if len(buf) < size:
                            break
                        payload = bytes(buf[8:size])
                        del buf[:size]
                        if obj_id == 1 and opcode == 0:
                            (cb,) = struct.unpack_from("<I", payload, 0)
                            conn.sendall(msg(cb, 0, struct.pack("<I", 0)))
                            conn.sendall(msg(1, 1, struct.pack("<I", cb)))
                        elif obj_id == 1 and opcode == 1:
                            (reg,) = struct.unpack_from("<I", payload, 0)
                            objs[reg] = "wl_registry"
                            globals_list = [
                                (1, "wl_shm", 1),
                                (2, "wl_output", 3),
                                (3, "wl_seat", 7),
                                (4, "zwlr_screencopy_manager_v1", 3),
                                (5, "zwlr_virtual_pointer_manager_v1", 2),
                                (6, "zwp_virtual_keyboard_manager_v1", 1),
                            ]
                            if advertise_transient_seat:
                                globals_list.append((7, "ext_transient_seat_manager_v1", 1))
                            for name, iface, ver in globals_list:
                                conn.sendall(msg(reg, 0, struct.pack("<I", name) + pack_str(iface) + struct.pack("<I", ver)))
                        elif objs.get(obj_id) == "wl_registry" and opcode == 0:
                            (name,) = struct.unpack_from("<I", payload, 0)
                            slen, = struct.unpack_from("<I", payload, 4)
                            iface = payload[8 : 8 + slen - 1].decode()
                            off = 8 + ((slen + 3) & ~3)
                            ver, new_id = struct.unpack_from("<II", payload, off)
                            objs[new_id] = iface
                            if iface == "wl_output":
                                conn.sendall(msg(new_id, 1, struct.pack("<Iiii", 1, 8, 6, 60000)))
                                conn.sendall(msg(new_id, 2))
                        elif objs.get(obj_id) == "ext_transient_seat_manager_v1" and opcode == 0:
                            (ts_id,) = struct.unpack_from("<I", payload, 0)
                            objs[ts_id] = "ext_transient_seat_v1"
                            conn.sendall(msg(ts_id, 0, struct.pack("<I", 42)))
                            events.append(("transient_seat_created", 42))
                        elif objs.get(obj_id) == "zwlr_virtual_pointer_manager_v1" and opcode in (0, 2):
                            vp_id = struct.unpack_from("<I", payload, 4 if opcode == 0 else 8)[0]
                            objs[vp_id] = "zwlr_virtual_pointer_v1"
                        elif objs.get(obj_id) == "zwp_virtual_keyboard_manager_v1" and opcode == 0:
                            _, vk_id = struct.unpack_from("<II", payload, 0)
                            objs[vk_id] = "zwp_virtual_keyboard_v1"
                        elif objs.get(obj_id) == "zwp_virtual_keyboard_v1":
                            if opcode == 0:
                                fmt, km_size = struct.unpack_from("<II", payload, 0)
                                fd = fds.pop(0)
                                km = os.read(fd, km_size).decode("utf-8")
                                os.close(fd)
                                events.append(("keymap", fmt, "U043F" in km or "Return" in km))
                            elif opcode == 1:
                                _, code, st = struct.unpack_from("<III", payload, 0)
                                events.append(("key", code, st))
                        elif objs.get(obj_id) == "zwlr_virtual_pointer_v1":
                            if opcode == 1:
                                _, x, y, ex, ey = struct.unpack_from("<IIIII", payload, 0)
                                events.append(("move", x, y, ex, ey))
                            elif opcode == 2:
                                _, btn, st = struct.unpack_from("<III", payload, 0)
                                events.append(("button", btn, st))
                        elif objs.get(obj_id) == "zwlr_screencopy_manager_v1" and opcode == 0:
                            frame_id, _, _ = struct.unpack_from("<IiI", payload, 0)
                            objs[frame_id] = "zwlr_screencopy_frame_v1"
                            conn.sendall(msg(frame_id, 0, struct.pack("<IIII", 0, 4, 2, 16)))
                            conn.sendall(msg(frame_id, 6))
                        elif objs.get(obj_id) == "wl_shm" and opcode == 0:
                            pool_id, psize = struct.unpack_from("<Ii", payload, 0)
                            fd = fds.pop(0)
                            pools[pool_id] = (fd, psize)
                            objs[pool_id] = "wl_shm_pool"
                        elif objs.get(obj_id) == "wl_shm_pool":
                            if opcode == 0:
                                bid, off, w, h, st, fmt = struct.unpack_from("<IiiiiI", payload, 0)
                                bufs[bid] = (pools[obj_id][0], off, w, h, st)
                                objs[bid] = "wl_buffer"
                            elif opcode == 1:
                                fd, _ = pools.pop(obj_id)
                                os.close(fd)
                        elif objs.get(obj_id) == "zwlr_screencopy_frame_v1" and opcode == 0:
                            (bid,) = struct.unpack_from("<I", payload, 0)
                            fd, off, w, h, st = bufs[bid]
                            mm = mmap.mmap(fd, st * h, mmap.MAP_SHARED, mmap.PROT_WRITE)
                            mm[:] = bytes([0x10, 0x20, 0x30, 0xFF] * (w * h))
                            mm.close()
                            conn.sendall(msg(obj_id, 1, struct.pack("<I", 0)))
                            conn.sendall(msg(obj_id, 2, struct.pack("<III", 0, 0, 0)))
            except OSError:
                pass
            finally:
                for fd in fds:
                    os.close(fd)
                conn.close()

    t = threading.Thread(target=serve, daemon=True)
    t.start()
    return stop, srv, events

with tempfile.TemporaryDirectory() as tmp:
    os.environ["XDG_RUNTIME_DIR"] = tmp
    os.environ["XDG_SESSION_TYPE"] = "wayland"

    # Compositor WITHOUT ext-transient-seat-v1 (like Hyprland)
    os.environ["WAYLAND_DISPLAY"] = "wayland-no-ts"
    stop1, srv1, _ = start_mock_compositor(os.path.join(tmp, "wayland-no-ts"), False)
    modes_no_ts = {m["mode"]: m for m in helper.probe_modes()}
    stop1.set()
    srv1.close()

    # Compositor WITH ext-transient-seat-v1 (like Sway 1.10+)
    os.environ["WAYLAND_DISPLAY"] = "wayland-ts"
    stop2, srv2, events = start_mock_compositor(os.path.join(tmp, "wayland-ts"), True)
    modes_ts = {m["mode"]: m for m in helper.probe_modes()}
    conn_res = helper.handle({"action": "connect", "mode": "current-desktop-seat"})
    shot = helper.handle({"action": "screenshot"})
    helper.handle({"action": "click", "x": 2, "y": 1, "button": 1, "count": 1})
    helper.handle({"action": "type", "text": "п"})
    helper.handle({"action": "disconnect"})
    stop2.set()
    srv2.close()

    png_bytes = base64.b64decode(shot["data"])
    print(json.dumps({
        "noTsSeatAvailable": modes_no_ts["current-desktop-seat"]["available"],
        "tsSeatAvailable": modes_ts["current-desktop-seat"]["available"],
        "connect": conn_res,
        "shotSize": [shot["width"], shot["height"]],
        "isPng": png_bytes[:8] == b"\\x89PNG\\r\\n\\x1a\\n",
        "hadTransientSeat": any(e[0] == "transient_seat_created" for e in events),
        "hadMove": any(e == ("move", 2, 1, 4, 2) for e in events),
        "hadClick": any(e == ("button", 272, 1) for e in events) and any(e == ("button", 272, 0) for e in events),
        "hadCyrillicKeymap": any(e[0] == "keymap" and e[2] for e in events),
    }))
`;
    const stdout = NodeChildProcess.execFileSync("python3", ["-c", script], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const parsed = JSON.parse(stdout.trim());
    expect(parsed).toEqual({
      noTsSeatAvailable: false,
      tsSeatAvailable: true,
      connect: { mode: "current-desktop-seat", backend: "transient-seat" },
      shotSize: [4, 2],
      isPng: true,
      hadTransientSeat: true,
      hadMove: true,
      hadClick: true,
      hadCyrillicKeymap: true,
    });
  });
});
