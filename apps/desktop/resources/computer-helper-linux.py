"""Sele's explicit-consent Linux desktop backend. JSON-lines on stdio; no network listener."""
import array
import base64
import json
import mmap
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zlib

WL_SHM_FORMAT_ARGB8888 = 0
WL_SHM_FORMAT_XRGB8888 = 1
WL_SHM_FORMAT_ABGR8888 = 0x34324241
WL_SHM_FORMAT_XBGR8888 = 0x34324258

SPECIAL_KEYSYMS = {
    "ctrl": 0xFFE3,
    "control": 0xFFE3,
    "alt": 0xFFE9,
    "shift": 0xFFE1,
    "super": 0xFFEB,
    "meta": 0xFFEB,
    "cmd": 0xFFEB,
    "enter": 0xFF0D,
    "return": 0xFF0D,
    "tab": 0xFF09,
    "escape": 0xFF1B,
    "esc": 0xFF1B,
    "backspace": 0xFF08,
    "delete": 0xFFFF,
    "home": 0xFF50,
    "end": 0xFF57,
    "pageup": 0xFF55,
    "pagedown": 0xFF56,
    "left": 0xFF51,
    "up": 0xFF52,
    "right": 0xFF53,
    "down": 0xFF54,
    "arrowleft": 0xFF51,
    "arrowup": 0xFF52,
    "arrowright": 0xFF53,
    "arrowdown": 0xFF54,
    "space": 32,
    **{f"f{i}": 0xFFBD + i for i in range(1, 13)},
}

XKB_SPECIAL_NAMES = {
    "ctrl": "Control_L",
    "control": "Control_L",
    "alt": "Alt_L",
    "shift": "Shift_L",
    "super": "Super_L",
    "meta": "Super_L",
    "cmd": "Super_L",
    "enter": "Return",
    "return": "Return",
    "tab": "Tab",
    "escape": "Escape",
    "esc": "Escape",
    "backspace": "BackSpace",
    "delete": "Delete",
    "home": "Home",
    "end": "End",
    "pageup": "Prior",
    "pagedown": "Next",
    "left": "Left",
    "up": "Up",
    "right": "Right",
    "down": "Down",
    "arrowleft": "Left",
    "arrowup": "Up",
    "arrowright": "Right",
    "arrowdown": "Down",
    "space": "space",
    **{f"f{i}": f"F{i}" for i in range(1, 13)},
}

MODIFIER_NAMES = {
    "Shift_L": (1, 1 << 0),
    "Control_L": (2, 1 << 2),
    "Alt_L": (3, 1 << 3),
    "Super_L": (4, 1 << 6),
}

TRANSIENT_SEAT_GLOBALS = (
    "ext_transient_seat_manager_v1",
    "zwlr_virtual_pointer_manager_v1",
    "zwp_virtual_keyboard_manager_v1",
    "zwlr_screencopy_manager_v1",
    "wl_shm",
    "wl_output",
)

DIRECT_WAYLAND_GLOBALS = (
    "zwlr_virtual_pointer_manager_v1",
    "zwp_virtual_keyboard_manager_v1",
    "zwlr_screencopy_manager_v1",
    "wl_shm",
    "wl_output",
    "wl_seat",
)


def run(*args, env=None):
    return subprocess.check_output(args, timeout=15, stderr=subprocess.PIPE, env=env)


def encode_png(width, height, rgb_rows):
    def chunk(tag, data):
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw = bytearray()
    for row in rgb_rows:
        raw.append(0)
        raw.extend(row)
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=1)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", idat)
        + chunk(b"IEND", b"")
    )


def shm_buffer_to_png(buf, fmt, width, height, stride, y_invert):
    if fmt in (WL_SHM_FORMAT_ARGB8888, WL_SHM_FORMAT_XRGB8888):
        r_idx, g_idx, b_idx = 2, 1, 0
    elif fmt in (WL_SHM_FORMAT_ABGR8888, WL_SHM_FORMAT_XBGR8888):
        r_idx, g_idx, b_idx = 0, 1, 2
    else:
        raise RuntimeError(f"Unsupported Wayland shm pixel format: 0x{fmt:08x}")

    view = memoryview(buf)
    row_indices = range(height - 1, -1, -1) if y_invert else range(height)
    rows = []
    for y in row_indices:
        offset = y * stride
        row = view[offset : offset + width * 4]
        rgb = bytearray(width * 3)
        rgb[0::3] = row[r_idx::4]
        rgb[1::3] = row[g_idx::4]
        rgb[2::3] = row[b_idx::4]
        rows.append(rgb)
    return encode_png(width, height, rows)


def xkb_name_for_char(char):
    if char == "\n":
        return "Return"
    if char == "\t":
        return "Tab"
    if char == " ":
        return "space"
    code = ord(char)
    if (ord("a") <= code <= ord("z")) or (ord("A") <= code <= ord("Z")) or (ord("0") <= code <= ord("9")):
        return char
    return f"U{code:04X}"


def build_xkb_keymap(extra_keysyms):
    lines = [
        "xkb_keymap {",
        'xkb_keycodes "(unnamed)" {',
        "  minimum = 8;",
        "  maximum = 255;",
        "  <SHIFT> = 9;",
        "  <CTRL> = 10;",
        "  <ALT> = 11;",
        "  <SUPER> = 12;",
    ]
    for index in range(len(extra_keysyms)):
        lines.append(f"  <K{index}> = {13 + index};")
    lines.extend(
        [
            "};",
            'xkb_types "(unnamed)" {',
            '  include "complete"',
            "};",
            'xkb_compatibility "(unnamed)" {',
            '  include "complete"',
            "};",
            'xkb_symbols "(unnamed)" {',
            "  key <SHIFT> { [ Shift_L ] };",
            "  key <CTRL> { [ Control_L ] };",
            "  key <ALT> { [ Alt_L ] };",
            "  key <SUPER> { [ Super_L ] };",
        ]
    )
    for index, sym in enumerate(extra_keysyms):
        lines.append(f"  key <K{index}> {{ [ {sym} ] }};")
    lines.extend(
        [
            "  modifier_map Shift { <SHIFT> };",
            "  modifier_map Control { <CTRL> };",
            "  modifier_map Mod1 { <ALT> };",
            "  modifier_map Mod4 { <SUPER> };",
            "};",
            "};",
            "",
        ]
    )
    return "\n".join(lines).encode("utf-8")


def wayland_socket_path(display, runtime_dir):
    if not display:
        return None
    if os.path.isabs(display):
        return display
    if not runtime_dir:
        return None
    return os.path.join(runtime_dir, display)


def pack_wl_string(text):
    raw = text.encode("utf-8") + b"\x00"
    pad = (-len(raw)) % 4
    return struct.pack("<I", len(raw)) + raw + (b"\x00" * pad)


def unpack_wl_string(payload, offset):
    (length,) = struct.unpack_from("<I", payload, offset)
    offset += 4
    raw = payload[offset : offset + max(0, length - 1)]
    padded = (length + 3) & ~3
    return raw.decode("utf-8", errors="replace"), offset + padded


class WaylandClient:
    def __init__(self, socket_path, timeout=5.0):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(timeout)
        self.sock.connect(socket_path)
        self.next_id = 2
        self.recv_buf = bytearray()
        self.recv_fds = []
        self.handlers = {1: self._handle_display}
        self.globals = {}
        self.seats = {}
        self.outputs = {}
        self.registry_id = self.alloc_id()
        self.handlers[self.registry_id] = self._handle_registry
        self.send(1, 1, struct.pack("<I", self.registry_id))
        self.roundtrip()

    def alloc_id(self):
        obj_id = self.next_id
        self.next_id += 1
        return obj_id

    def send(self, obj_id, opcode, payload=b"", fds=()):
        size = 8 + len(payload)
        packet = struct.pack("<II", obj_id, (size << 16) | opcode) + payload
        if fds:
            anc = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds).tobytes())]
            self.sock.sendmsg([packet], anc)
        else:
            self.sock.sendall(packet)

    def bind(self, name, interface, version):
        obj_id = self.alloc_id()
        payload = struct.pack("<I", name) + pack_wl_string(interface) + struct.pack("<II", version, obj_id)
        self.send(self.registry_id, 0, payload)
        return obj_id

    def _read_more(self):
        data, ancdata, _flags, _addr = self.sock.recvmsg(65536, socket.CMSG_SPACE(64 * 4))
        if not data:
            raise RuntimeError("Wayland compositor closed the connection.")
        self.recv_buf.extend(data)
        for cmsg_level, cmsg_type, cmsg_data in ancdata:
            if cmsg_level == socket.SOL_SOCKET and cmsg_type == socket.SCM_RIGHTS:
                fds = array.array("i")
                fds.frombytes(cmsg_data[: len(cmsg_data) - (len(cmsg_data) % fds.itemsize)])
                self.recv_fds.extend(fds)

    def dispatch_one(self):
        while len(self.recv_buf) < 8:
            self._read_more()
        obj_id, size_op = struct.unpack_from("<II", self.recv_buf, 0)
        size = size_op >> 16
        opcode = size_op & 0xFFFF
        while len(self.recv_buf) < size:
            self._read_more()
        payload = bytes(self.recv_buf[8:size])
        del self.recv_buf[:size]
        handler = self.handlers.get(obj_id)
        if handler is not None:
            handler(opcode, payload)

    def roundtrip(self):
        cb_id = self.alloc_id()
        done = [False]

        def on_done(opcode, _payload):
            if opcode == 0:
                done[0] = True

        self.handlers[cb_id] = on_done
        self.send(1, 0, struct.pack("<I", cb_id))
        while not done[0]:
            self.dispatch_one()
        self.handlers.pop(cb_id, None)

    def _handle_display(self, opcode, payload):
        if opcode == 0:
            obj_id, code = struct.unpack_from("<II", payload, 0)
            message, _ = unpack_wl_string(payload, 8)
            raise RuntimeError(f"Wayland protocol error on object {obj_id} (code {code}): {message}")
        elif opcode == 1:
            (deleted_id,) = struct.unpack_from("<I", payload, 0)
            self.handlers.pop(deleted_id, None)

    def _handle_registry(self, opcode, payload):
        if opcode == 0:
            (name,) = struct.unpack_from("<I", payload, 0)
            interface, offset = unpack_wl_string(payload, 4)
            (version,) = struct.unpack_from("<I", payload, offset)
            self.globals[interface] = (name, version)
            if interface == "wl_seat":
                self.seats[name] = version
            elif interface == "wl_output":
                self.outputs[name] = version
        elif opcode == 1:
            (name,) = struct.unpack_from("<I", payload, 0)
            self.seats.pop(name, None)
            self.outputs.pop(name, None)

    def close(self):
        for fd in self.recv_fds:
            try:
                os.close(fd)
            except OSError:
                pass
        self.recv_fds.clear()
        try:
            self.sock.close()
        except OSError:
            pass


def probe_wayland_globals(display, runtime_dir):
    path = wayland_socket_path(display, runtime_dir)
    if not path or not os.path.exists(path):
        return None
    client = None
    try:
        client = WaylandClient(path, timeout=2.0)
        return dict(client.globals)
    except Exception:
        return None
    finally:
        if client is not None:
            client.close()


class WaylandDirectBackend:
    def __init__(self, display, runtime_dir, use_transient_seat):
        path = wayland_socket_path(display, runtime_dir)
        if not path or not os.path.exists(path):
            raise RuntimeError("Wayland display socket is not available.")
        self.client = WaylandClient(path, timeout=10.0)
        self.use_transient_seat = use_transient_seat
        self.transient_seat_id = None
        self.pointer_id = None
        self.keyboard_id = None
        self.width = 0
        self.height = 0
        self.pixel_width = 0
        self.pixel_height = 0
        self._start_time = time.monotonic()
        self._last_keymap_syms = None

        required = TRANSIENT_SEAT_GLOBALS if use_transient_seat else DIRECT_WAYLAND_GLOBALS
        missing = [iface for iface in required if iface not in self.client.globals]
        if missing:
            self.close()
            raise RuntimeError(f"Wayland compositor is missing required protocols: {', '.join(missing)}.")

        shm_name, shm_ver = self.client.globals["wl_shm"]
        self.shm_id = self.client.bind(shm_name, "wl_shm", min(shm_ver, 1))

        if not self.client.outputs:
            self.close()
            raise RuntimeError("No Wayland output is available.")
        out_name, out_ver = next(iter(self.client.outputs.items()))
        self.output_id = self.client.bind(out_name, "wl_output", min(out_ver, 3))

        def on_output(opcode, payload):
            if opcode == 1:
                flags, width, height, _refresh = struct.unpack_from("<Iiii", payload, 0)
                if flags & 1:
                    self.width = width
                    self.height = height

        self.client.handlers[self.output_id] = on_output

        sc_name, sc_ver = self.client.globals["zwlr_screencopy_manager_v1"]
        self.screencopy_version = min(sc_ver, 3)
        self.screencopy_mgr_id = self.client.bind(sc_name, "zwlr_screencopy_manager_v1", self.screencopy_version)

        vp_name, vp_ver = self.client.globals["zwlr_virtual_pointer_manager_v1"]
        self.vp_version = min(vp_ver, 2)
        self.vp_mgr_id = self.client.bind(vp_name, "zwlr_virtual_pointer_manager_v1", self.vp_version)

        vk_name, vk_ver = self.client.globals["zwp_virtual_keyboard_manager_v1"]
        self.vk_mgr_id = self.client.bind(vk_name, "zwp_virtual_keyboard_manager_v1", min(vk_ver, 1))

        if use_transient_seat:
            ts_name, ts_ver = self.client.globals["ext_transient_seat_manager_v1"]
            self.ts_mgr_id = self.client.bind(ts_name, "ext_transient_seat_manager_v1", min(ts_ver, 1))
            self.transient_seat_id = self.client.alloc_id()
            seat_state = {"name": None, "denied": False}

            def on_transient_seat(opcode, payload):
                if opcode == 0:
                    (global_name,) = struct.unpack_from("<I", payload, 0)
                    seat_state["name"] = global_name
                elif opcode == 1:
                    seat_state["denied"] = True

            self.client.handlers[self.transient_seat_id] = on_transient_seat
            self.client.send(self.ts_mgr_id, 0, struct.pack("<I", self.transient_seat_id))
            self.client.roundtrip()
            while seat_state["name"] is None and not seat_state["denied"]:
                self.client.dispatch_one()
            if seat_state["denied"] or seat_state["name"] is None:
                self.close()
                raise RuntimeError("The Wayland compositor denied creating a transient seat.")
            self.client.roundtrip()
            seat_global_name = seat_state["name"]
            seat_ver = self.client.seats.get(seat_global_name, 1)
            self.seat_id = self.client.bind(seat_global_name, "wl_seat", min(seat_ver, 7))
        else:
            seat_global_name, seat_ver = next(iter(self.client.seats.items()))
            self.seat_id = self.client.bind(seat_global_name, "wl_seat", min(seat_ver, 7))

        self.pointer_id = self.client.alloc_id()
        if self.vp_version >= 2:
            self.client.send(
                self.vp_mgr_id,
                2,
                struct.pack("<III", self.seat_id, self.output_id, self.pointer_id),
            )
        else:
            self.client.send(
                self.vp_mgr_id,
                0,
                struct.pack("<II", self.seat_id, self.pointer_id),
            )

        self.keyboard_id = self.client.alloc_id()
        self.client.send(self.vk_mgr_id, 0, struct.pack("<II", self.seat_id, self.keyboard_id))
        self.client.roundtrip()
        self._upload_keymap(["Return", "Tab", "Escape", "space"])

        shot = self.screenshot()
        if not self.width or not self.height:
            self.width, self.height = shot["width"], shot["height"]

    def _timestamp(self):
        return int((time.monotonic() - self._start_time) * 1000) & 0xFFFFFFFF

    def _upload_keymap(self, syms):
        syms_tuple = tuple(syms)
        if syms_tuple == self._last_keymap_syms:
            return
        keymap_bytes = build_xkb_keymap(syms_tuple)
        fd = os.memfd_create("sele-keymap")
        try:
            os.write(fd, keymap_bytes)
            os.lseek(fd, 0, os.SEEK_SET)
            self.client.send(
                self.keyboard_id,
                0,
                struct.pack("<II", 1, len(keymap_bytes)),
                fds=(fd,),
            )
            self.client.roundtrip()
            self._last_keymap_syms = syms_tuple
        finally:
            os.close(fd)

    def screenshot(self):
        frame_id = self.client.alloc_id()
        state = {
            "shm": None,
            "buffer_done": False,
            "flags": 0,
            "ready": False,
            "failed": False,
        }

        def on_frame(opcode, payload):
            if opcode == 0:
                fmt, width, height, stride = struct.unpack_from("<IIII", payload, 0)
                if state["shm"] is None or fmt in (WL_SHM_FORMAT_ARGB8888, WL_SHM_FORMAT_XRGB8888):
                    state["shm"] = (fmt, width, height, stride)
            elif opcode == 1:
                (state["flags"],) = struct.unpack_from("<I", payload, 0)
            elif opcode == 2:
                state["ready"] = True
            elif opcode == 3:
                state["failed"] = True
            elif opcode == 6:
                state["buffer_done"] = True

        self.client.handlers[frame_id] = on_frame
        self.client.send(self.screencopy_mgr_id, 0, struct.pack("<IiI", frame_id, 1, self.output_id))

        while not state["failed"]:
            if self.screencopy_version >= 3:
                if state["buffer_done"]:
                    break
            elif state["shm"] is not None:
                break
            self.client.dispatch_one()

        if state["failed"] or state["shm"] is None:
            self.client.send(frame_id, 1)
            self.client.handlers.pop(frame_id, None)
            raise RuntimeError("Wayland screencopy failed to provide an SHM buffer.")

        fmt, width, height, stride = state["shm"]
        size = stride * height
        fd = os.memfd_create("sele-shot")
        pool_id = None
        buf_id = None
        mm = None
        try:
            os.ftruncate(fd, size)
            mm = mmap.mmap(fd, size, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
            pool_id = self.client.alloc_id()
            self.client.send(self.shm_id, 0, struct.pack("<Ii", pool_id, size), fds=(fd,))
            buf_id = self.client.alloc_id()
            self.client.send(
                pool_id,
                0,
                struct.pack("<IiiiiI", buf_id, 0, width, height, stride, fmt),
            )
            self.client.send(frame_id, 0, struct.pack("<I", buf_id))
            while not state["ready"] and not state["failed"]:
                self.client.dispatch_one()
            if state["failed"]:
                raise RuntimeError("Wayland screencopy capture failed.")
            png = shm_buffer_to_png(mm, fmt, width, height, stride, bool(state["flags"] & 1))
            self.pixel_width = width
            self.pixel_height = height
            return {
                "data": base64.b64encode(png).decode(),
                "width": width,
                "height": height,
            }
        finally:
            if mm is not None:
                mm.close()
            os.close(fd)
            if buf_id is not None:
                self.client.send(buf_id, 0)
            if pool_id is not None:
                self.client.send(pool_id, 1)
            self.client.send(frame_id, 1)
            self.client.handlers.pop(frame_id, None)
            self.client.roundtrip()

    def move(self, x, y):
        extent_x = max(1, self.pixel_width or self.width or 1)
        extent_y = max(1, self.pixel_height or self.height or 1)
        px = max(0, min(extent_x - 1, int(round(x))))
        py = max(0, min(extent_y - 1, int(round(y))))
        self.client.send(
            self.pointer_id,
            1,
            struct.pack("<IIIII", self._timestamp(), px, py, extent_x, extent_y),
        )
        self.client.send(self.pointer_id, 4)
        self.client.roundtrip()

    def button(self, button, state):
        code = {1: 272, 2: 274, 3: 273}[button]
        self.client.send(
            self.pointer_id,
            2,
            struct.pack("<III", self._timestamp(), code, 1 if state else 0),
        )
        self.client.send(self.pointer_id, 4)
        self.client.roundtrip()

    def scroll(self, dx, dy):
        ts = self._timestamp()
        self.client.send(self.pointer_id, 5, struct.pack("<I", 0))
        if dy:
            self.client.send(self.pointer_id, 3, struct.pack("<IIi", ts, 0, int(round(dy * 256))))
        if dx:
            self.client.send(self.pointer_id, 3, struct.pack("<IIi", ts, 1, int(round(dx * 256))))
        self.client.send(self.pointer_id, 4)
        self.client.roundtrip()

    def _emit_key(self, evdev_code, pressed, mod_mask):
        self.client.send(
            self.keyboard_id,
            1,
            struct.pack("<III", self._timestamp(), evdev_code, 1 if pressed else 0),
        )
        self.client.send(self.keyboard_id, 2, struct.pack("<IIII", mod_mask, 0, 0, 0))

    def key(self, value):
        mods = []
        regular = []
        for item in value.split("+"):
            name = XKB_SPECIAL_NAMES.get(item.lower())
            if name is None and len(item) == 1:
                name = xkb_name_for_char(item)
            if name is None:
                raise RuntimeError("Unsupported key: " + item)
            if name in MODIFIER_NAMES:
                mods.append(name)
            else:
                regular.append(name)

        unique_regular = list(dict.fromkeys(regular))
        if unique_regular:
            self._upload_keymap(unique_regular)
        slot_by_name = {sym: 5 + idx for idx, sym in enumerate(unique_regular)}

        mod_mask = 0
        pressed_mods = []
        pressed_keys = []
        try:
            for mod_name in mods:
                evdev_code, bit = MODIFIER_NAMES[mod_name]
                mod_mask |= bit
                self._emit_key(evdev_code, True, mod_mask)
                pressed_mods.append((evdev_code, bit))
            for sym in regular:
                evdev_code = slot_by_name[sym]
                self._emit_key(evdev_code, True, mod_mask)
                pressed_keys.append(evdev_code)
            self.client.roundtrip()
        finally:
            for evdev_code in reversed(pressed_keys):
                self._emit_key(evdev_code, False, mod_mask)
            for evdev_code, bit in reversed(pressed_mods):
                mod_mask &= ~bit
                self._emit_key(evdev_code, False, mod_mask)
            self.client.roundtrip()

    def text(self, value):
        if not value:
            return
        names = [xkb_name_for_char(ch) for ch in value]
        chunk_start = 0
        while chunk_start < len(names):
            unique = []
            seen = set()
            chunk_end = chunk_start
            while chunk_end < len(names):
                sym = names[chunk_end]
                if sym not in seen:
                    if len(unique) >= 240:
                        break
                    seen.add(sym)
                    unique.append(sym)
                chunk_end += 1
            self._upload_keymap(unique)
            slot_by_name = {sym: 5 + idx for idx, sym in enumerate(unique)}
            for sym in names[chunk_start:chunk_end]:
                code = slot_by_name[sym]
                self._emit_key(code, True, 0)
                self._emit_key(code, False, 0)
            self.client.roundtrip()
            chunk_start = chunk_end

    def close(self):
        if self.client is None:
            return
        try:
            if self.pointer_id is not None:
                self.client.send(self.pointer_id, 8)
            if self.keyboard_id is not None:
                self.client.send(self.keyboard_id, 3)
            if self.transient_seat_id is not None:
                self.client.send(self.transient_seat_id, 0)
            self.client.roundtrip()
        except Exception:
            pass
        self.client.close()
        self.client = None


class X11:
    def __init__(self, display=None):
        self.env = dict(os.environ)
        if display is not None:
            self.env["DISPLAY"] = display
            self.env.pop("WAYLAND_DISPLAY", None)
        if not self.env.get("DISPLAY"):
            raise RuntimeError("No X11 display is available.")
        self.width, self.height = map(int, run("xdotool", "getdisplaygeometry", env=self.env).split())
        self.pixel_width = self.width
        self.pixel_height = self.height

    def screenshot(self):
        data = run("import", "-window", "root", "png:-", env=self.env)
        width, height = struct.unpack(">II", data[16:24])
        self.pixel_width, self.pixel_height = width, height
        return {"data": base64.b64encode(data).decode(), "width": width, "height": height}

    def move(self, x, y):
        run("xdotool", "mousemove", str(int(x)), str(int(y)), env=self.env)

    def button(self, button, state):
        run("xdotool", "mousedown" if state else "mouseup", str(button), env=self.env)

    def key(self, value):
        run("xdotool", "key", "--clearmodifiers", value, env=self.env)

    def text(self, value):
        run("xdotool", "type", "--clearmodifiers", "--delay", "1", "--", value, env=self.env)

    def scroll(self, dx, dy):
        for value, positive, negative in [(dy, 5, 4), (dx, 7, 6)]:
            count = min(50, max(1, int(abs(value) / 40)))
            if value:
                run(
                    "xdotool",
                    "click",
                    "--repeat",
                    str(count),
                    str(positive if value > 0 else negative),
                    env=self.env,
                )

    def close(self):
        pass


class Portal:
    def __init__(self):
        try:
            import gi

            gi.require_version("Gst", "1.0")
            gi.require_version("GstApp", "1.0")
            from gi.repository import Gio, GLib, Gst
        except Exception as exc:
            raise RuntimeError(
                "Native Wayland control requires python3-gobject and GStreamer 1.0 bindings."
            ) from exc
        self.Gio, self.GLib, self.Gst = Gio, GLib, Gst
        Gst.init(None)
        if not Gst.ElementFactory.find("pipewiresrc"):
            raise RuntimeError(
                "Native Wayland control requires the GStreamer PipeWire plugin (pipewiresrc)."
            )
        if not Gst.ElementFactory.find("pngenc"):
            raise RuntimeError(
                "Native Wayland control requires the GStreamer PNG plugin (pngenc)."
            )
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.session = None
        self.pipeline = None
        self.encoder = None
        self.session_subscription = None
        self.remote_fd = None
        self.closed = False
        self.request_loop = None

    def call(self, interface, method, signature, values):
        return self.bus.call_sync(
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            interface,
            method,
            self.GLib.Variant(signature, values),
            None,
            self.Gio.DBusCallFlags.NONE,
            15000,
            None,
        )

    def request(self, interface, method, signature, values, options):
        token = "sele_" + uuid.uuid4().hex
        options = dict(options, handle_token=self.GLib.Variant("s", token))
        sender = self.bus.get_unique_name()[1:].replace(".", "_")
        request_path = "/org/freedesktop/portal/desktop/request/" + sender + "/" + token
        loop = self.GLib.MainLoop()
        result = []

        def response(_bus, _sender, _path, _interface, _signal, params):
            result.extend(params.unpack())
            loop.quit()

        subscription = self.bus.signal_subscribe(
            None,
            "org.freedesktop.portal.Request",
            "Response",
            request_path,
            None,
            self.Gio.DBusSignalFlags.NONE,
            response,
        )

        def expire():
            loop.quit()
            return True

        timeout = self.GLib.timeout_add_seconds(120, expire)
        self.request_loop = loop
        try:
            self.call(interface, method, signature, (*values, options))
            if not result:
                loop.run()
            if not result or result[0] != 0:
                raise RuntimeError("Desktop access was canceled or denied.")
            return result[1]
        finally:
            self.request_loop = None
            self.bus.signal_unsubscribe(subscription)
            self.GLib.source_remove(timeout)

    def start(self):
        remote = "org.freedesktop.portal.RemoteDesktop"
        cast = "org.freedesktop.portal.ScreenCast"
        result = self.request(
            remote,
            "CreateSession",
            "(a{sv})",
            (),
            {"session_handle_token": self.GLib.Variant("s", "sele_" + uuid.uuid4().hex)},
        )
        self.session = result["session_handle"]
        try:
            self.request(
                remote,
                "SelectDevices",
                "(oa{sv})",
                (self.session,),
                {"types": self.GLib.Variant("u", 3)},
            )
            (cursor_modes,) = self.call(
                "org.freedesktop.DBus.Properties",
                "Get",
                "(ss)",
                (cast, "AvailableCursorModes"),
            ).unpack()
            cursor_mode = next((mode for mode in (2, 1, 4) if mode & cursor_modes), None)
            source_options = {
                "types": self.GLib.Variant("u", 1),
                "multiple": self.GLib.Variant("b", False),
            }
            if cursor_mode is not None:
                source_options["cursor_mode"] = self.GLib.Variant("u", cursor_mode)
            self.request(
                cast,
                "SelectSources",
                "(oa{sv})",
                (self.session,),
                source_options,
            )
            result = self.request(remote, "Start", "(osa{sv})", (self.session, ""), {})
            if result.get("devices", 0) & 3 != 3 or not result.get("streams"):
                raise RuntimeError(
                    "Both screen sharing and pointer/keyboard access must be granted."
                )
            self.node, props = result["streams"][0]
            self.width, self.height = props.get("logical_size", props.get("size", (0, 0)))
            response, descriptors = self.bus.call_with_unix_fd_list_sync(
                "org.freedesktop.portal.Desktop",
                "/org/freedesktop/portal/desktop",
                cast,
                "OpenPipeWireRemote",
                self.GLib.Variant("(oa{sv})", (self.session, {})),
                None,
                self.Gio.DBusCallFlags.NONE,
                15000,
                None,
                None,
            )
            self.remote_fd = descriptors.get(response.unpack()[0])
            self.pipeline = self.Gst.parse_launch(
                f"pipewiresrc name=cast fd={self.remote_fd} path={self.node} do-timestamp=true ! "
                "video/x-raw ! appsink name=frames max-buffers=1 drop=true sync=false"
            )
            self.pipeline.get_by_name("cast").set_property(
                "stream-properties",
                self.Gst.Structure.new_from_string(
                    "props,media.type=(string)Video,media.category=(string)Capture,media.role=(string)Screen"
                ),
            )
            self.frames = self.pipeline.get_by_name("frames")
            self.encoder = self.Gst.parse_launch(
                "appsrc name=frame format=time ! videoconvert ! pngenc ! "
                "appsink name=shot max-buffers=1 drop=true sync=false"
            )
            self.frame_source = self.encoder.get_by_name("frame")
            self.sink = self.encoder.get_by_name("shot")
            self.encoder.set_state(self.Gst.State.PLAYING)
            self.pipeline.set_state(self.Gst.State.PLAYING)
            self.session_subscription = self.bus.signal_subscribe(
                None,
                "org.freedesktop.portal.Session",
                "Closed",
                self.session,
                None,
                self.Gio.DBusSignalFlags.NONE,
                lambda *_: self.close(announce=True),
            )
            shot = self.screenshot()
            if not self.width or not self.height:
                self.width, self.height = shot["width"], shot["height"]
        except Exception:
            self.close()
            raise

    def screenshot(self):
        if self.closed:
            raise RuntimeError("Desktop sharing has ended.")
        last_frame = self.frames.get_property("last-sample")
        wait = self.Gst.SECOND // 5 if last_frame is not None else 10 * self.Gst.SECOND
        frame = self.frames.emit("try-pull-sample", wait)
        if frame is None:
            frame = last_frame
        if frame is None:
            error = self.pipeline.get_bus().pop_filtered(self.Gst.MessageType.ERROR)
            if error is not None:
                details, _ = error.parse_error()
                raise RuntimeError(f"PipeWire screen capture failed: {details.message}")
            raise RuntimeError("The shared desktop did not provide a frame.")
        if self.frame_source.emit("push-sample", frame) != self.Gst.FlowReturn.OK:
            raise RuntimeError("The shared desktop frame could not be encoded.")
        sample = self.sink.emit("try-pull-sample", 5 * self.Gst.SECOND)
        if sample is None:
            raise RuntimeError("The shared desktop did not provide a frame.")
        buffer = sample.get_buffer()
        data = buffer.extract_dup(0, buffer.get_size())
        self.pixel_width, self.pixel_height = struct.unpack(">II", data[16:24])
        return {
            "data": base64.b64encode(data).decode(),
            "width": self.pixel_width,
            "height": self.pixel_height,
        }

    def notify(self, method, signature, *args, options=None):
        if self.closed:
            raise RuntimeError("Desktop sharing has ended.")
        self.call(
            "org.freedesktop.portal.RemoteDesktop",
            method,
            "(oa{sv}" + signature + ")",
            (self.session, options or {}, *args),
        )

    def move(self, x, y):
        self.notify(
            "NotifyPointerMotionAbsolute",
            "udd",
            self.node,
            float(x) * self.width / self.pixel_width,
            float(y) * self.height / self.pixel_height,
        )

    def button(self, button, state):
        self.notify("NotifyPointerButton", "iu", {1: 272, 2: 274, 3: 273}[button], int(state))

    def scroll(self, dx, dy):
        self.notify("NotifyPointerAxis", "dd", float(dx), float(dy))
        self.notify(
            "NotifyPointerAxis", "dd", 0.0, 0.0, options={"finish": self.GLib.Variant("b", True)}
        )

    def keysym(self, key, state):
        self.notify("NotifyKeyboardKeysym", "iu", key, int(state))

    def key(self, value):
        keys = []
        for item in value.split("+"):
            code = SPECIAL_KEYSYMS.get(item.lower())
            if code is None and len(item) == 1:
                code = ord(item) if ord(item) <= 255 else 0x01000000 | ord(item)
            if code is None:
                raise RuntimeError("Unsupported key: " + item)
            keys.append(code)
        pressed = []
        try:
            for code in keys:
                self.keysym(code, 1)
                pressed.append(code)
        finally:
            for code in reversed(pressed):
                self.keysym(code, 0)

    def text(self, value):
        for char in value:
            code = {
                "\n": 0xFF0D,
                "\t": 0xFF09,
            }.get(char, ord(char) if ord(char) <= 255 else 0x01000000 | ord(char))
            self.keysym(code, 1)
            self.keysym(code, 0)

    def close(self, announce=False):
        if self.closed:
            return
        self.closed = True
        if announce:
            print(json.dumps({"event": "disconnected"}), flush=True)
        if self.session_subscription is not None:
            self.bus.signal_unsubscribe(self.session_subscription)
        if self.encoder:
            self.encoder.set_state(self.Gst.State.NULL)
        if self.pipeline:
            self.pipeline.set_state(self.Gst.State.NULL)
        if self.session:
            try:
                self.bus.call_sync(
                    "org.freedesktop.portal.Desktop",
                    self.session,
                    "org.freedesktop.portal.Session",
                    "Close",
                    None,
                    None,
                    self.Gio.DBusCallFlags.NONE,
                    3000,
                    None,
                )
            except Exception:
                pass
        if self.remote_fd is not None:
            os.close(self.remote_fd)


def terminate_process_group(proc):
    if proc is None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        try:
            proc.terminate()
        except OSError:
            pass
    try:
        proc.wait(timeout=2.0)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass


class IsolatedWaylandDesktop:
    def __init__(self, compositor):
        self.compositor = compositor
        self.temp_dir = tempfile.mkdtemp(prefix="sele-isolated-wayland-")
        self.runtime_dir = os.path.join(self.temp_dir, "run")
        os.makedirs(self.runtime_dir, mode=0o700, exist_ok=True)
        self.compositor_proc = None
        self.launched_procs = []
        self.wayland_display = None
        self.direct = None

        env = dict(os.environ)
        for key in (
            "WAYLAND_DISPLAY",
            "DISPLAY",
            "HYPRLAND_INSTANCE_SIGNATURE",
            "SWAYSOCK",
            "I3SOCK",
        ):
            env.pop(key, None)
        env["XDG_RUNTIME_DIR"] = self.runtime_dir
        env["XDG_SESSION_TYPE"] = "wayland"
        env["WLR_BACKENDS"] = "headless"
        env["WLR_LIBINPUT_NO_DEVICES"] = "1"
        env["AQ_BACKENDS"] = "headless"

        try:
            if compositor == "Hyprland":
                conf_path = os.path.join(self.temp_dir, "hyprland.conf")
                with open(conf_path, "w", encoding="utf-8") as handle:
                    handle.write(
                        "monitor = HEADLESS-1, 1280x800@60, 0x0, 1\n"
                        "misc {\n"
                        "  disable_hyprland_logo = true\n"
                        "  disable_splash_rendering = true\n"
                        "  render_unfocused_fps = 15\n"
                        "}\n"
                        "animations {\n"
                        "  enabled = false\n"
                        "}\n"
                        "exec-once = hyprctl output create headless HEADLESS-1\n"
                    )
                cmd = ["Hyprland", "-c", conf_path]
            else:
                conf_path = os.path.join(self.temp_dir, "sway.conf")
                with open(conf_path, "w", encoding="utf-8") as handle:
                    handle.write("output HEADLESS-1 resolution 1280x800\n")
                cmd = ["sway", "-c", conf_path]

            self.compositor_proc = subprocess.Popen(
                cmd,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )

            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                if self.compositor_proc.poll() is not None:
                    stderr = (self.compositor_proc.stderr.read() or b"").decode("utf-8", errors="replace").strip()
                    raise RuntimeError(stderr or f"Isolated {compositor} exited before startup.")
                for entry in sorted(os.listdir(self.runtime_dir)):
                    if entry.startswith("wayland-") and not entry.endswith(".lock"):
                        self.wayland_display = entry
                        break
                if self.wayland_display:
                    globals_map = probe_wayland_globals(self.wayland_display, self.runtime_dir)
                    if globals_map and "wl_output" in globals_map and "wl_seat" in globals_map:
                        break
                time.sleep(0.1)

            if not self.wayland_display:
                raise RuntimeError(f"Isolated {compositor} did not create a Wayland socket.")

            self.direct = WaylandDirectBackend(
                self.wayland_display,
                self.runtime_dir,
                use_transient_seat=False,
            )
            self.width = self.direct.width
            self.height = self.direct.height
            self.pixel_width = self.direct.pixel_width
            self.pixel_height = self.direct.pixel_height
            self.launch_env = dict(os.environ)
            self.launch_env.pop("DISPLAY", None)
            self.launch_env.pop("HYPRLAND_INSTANCE_SIGNATURE", None)
            self.launch_env.pop("SWAYSOCK", None)
            self.launch_env["WAYLAND_DISPLAY"] = self.wayland_display
            self.launch_env["XDG_RUNTIME_DIR"] = self.runtime_dir
            self.launch_env["XDG_SESSION_TYPE"] = "wayland"
        except Exception:
            self.close()
            raise

    def screenshot(self):
        shot = self.direct.screenshot()
        self.pixel_width = self.direct.pixel_width
        self.pixel_height = self.direct.pixel_height
        return shot

    def move(self, x, y):
        self.direct.move(x, y)

    def button(self, button, state):
        self.direct.button(button, state)

    def key(self, value):
        self.direct.key(value)

    def text(self, value):
        self.direct.text(value)

    def scroll(self, dx, dy):
        self.direct.scroll(dx, dy)

    def launch(self, command, args):
        proc = subprocess.Popen(
            [command, *args],
            env=self.launch_env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.launched_procs.append(proc)
        return {"pid": proc.pid}

    def close(self):
        if self.direct is not None:
            self.direct.close()
            self.direct = None
        for proc in self.launched_procs:
            terminate_process_group(proc)
        self.launched_procs.clear()
        if self.compositor_proc is not None:
            terminate_process_group(self.compositor_proc)
            self.compositor_proc = None
        shutil.rmtree(self.temp_dir, ignore_errors=True)


def pick_unused_x11_display(start=100, limit=250):
    for number in range(start, limit):
        if os.path.exists(f"/tmp/.X{number}-lock") or os.path.exists(f"/tmp/.X11-unix/X{number}"):
            continue
        return number
    raise RuntimeError("No free X11 display number is available for an isolated desktop.")


class IsolatedX11Desktop:
    def __init__(self):
        self.display_num = pick_unused_x11_display()
        self.display = f":{self.display_num}"
        self.xvfb_proc = None
        self.wm_proc = None
        self.launched_procs = []
        self.x11 = None

        try:
            self.xvfb_proc = subprocess.Popen(
                [
                    "Xvfb",
                    self.display,
                    "-screen",
                    "0",
                    "1280x800x24",
                    "-nolisten",
                    "tcp",
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            deadline = time.monotonic() + 8.0
            sock_path = f"/tmp/.X11-unix/X{self.display_num}"
            while time.monotonic() < deadline:
                if self.xvfb_proc.poll() is not None:
                    stderr = (self.xvfb_proc.stderr.read() or b"").decode("utf-8", errors="replace").strip()
                    raise RuntimeError(stderr or "Xvfb exited before startup.")
                if os.path.exists(sock_path):
                    break
                time.sleep(0.1)
            if not os.path.exists(sock_path):
                raise RuntimeError("Isolated Xvfb display did not start in time.")

            self.launch_env = dict(os.environ)
            self.launch_env.pop("WAYLAND_DISPLAY", None)
            self.launch_env["DISPLAY"] = self.display
            self.launch_env["XDG_SESSION_TYPE"] = "x11"

            if shutil.which("openbox"):
                self.wm_proc = subprocess.Popen(
                    ["openbox"],
                    env=self.launch_env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )

            self.x11 = X11(display=self.display)
            self.width = self.x11.width
            self.height = self.x11.height
            self.pixel_width = self.x11.pixel_width
            self.pixel_height = self.x11.pixel_height
        except Exception:
            self.close()
            raise

    def screenshot(self):
        shot = self.x11.screenshot()
        self.pixel_width = self.x11.pixel_width
        self.pixel_height = self.x11.pixel_height
        return shot

    def move(self, x, y):
        self.x11.move(x, y)

    def button(self, button, state):
        self.x11.button(button, state)

    def key(self, value):
        self.x11.key(value)

    def text(self, value):
        self.x11.text(value)

    def scroll(self, dx, dy):
        self.x11.scroll(dx, dy)

    def launch(self, command, args):
        proc = subprocess.Popen(
            [command, *args],
            env=self.launch_env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.launched_procs.append(proc)
        return {"pid": proc.pid}

    def close(self):
        for proc in self.launched_procs:
            terminate_process_group(proc)
        self.launched_procs.clear()
        if self.wm_proc is not None:
            terminate_process_group(self.wm_proc)
            self.wm_proc = None
        if self.xvfb_proc is not None:
            terminate_process_group(self.xvfb_proc)
            self.xvfb_proc = None


def probe_modes():
    wayland_display = os.environ.get("WAYLAND_DISPLAY")
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
    is_wayland = bool(wayland_display or os.environ.get("XDG_SESSION_TYPE") == "wayland")

    current_available = True
    current_reason = None
    if is_wayland:
        try:
            import gi

            gi.require_version("Gst", "1.0")
            gi.require_version("GstApp", "1.0")
            from gi.repository import Gst

            Gst.init(None)
            if not Gst.ElementFactory.find("pipewiresrc"):
                current_available = False
                current_reason = "Requires GStreamer PipeWire plugin (pipewiresrc)."
            elif not Gst.ElementFactory.find("pngenc"):
                current_available = False
                current_reason = "Requires GStreamer PNG plugin (pngenc)."
        except Exception:
            current_available = False
            current_reason = "Requires python3-gobject and GStreamer 1.0 bindings."
    else:
        if not os.environ.get("DISPLAY"):
            current_available = False
            current_reason = "No X11 or Wayland display is available."
        elif not shutil.which("xdotool") or not shutil.which("import"):
            current_available = False
            current_reason = "Requires xdotool and ImageMagick (import)."

    seat_available = False
    seat_reason = "Requires a Wayland session with ext-transient-seat-v1 (e.g. Sway 1.10+ or River)."
    if is_wayland and wayland_display:
        globals_map = probe_wayland_globals(wayland_display, runtime_dir)
        if globals_map is not None:
            missing = [iface for iface in TRANSIENT_SEAT_GLOBALS if iface not in globals_map]
            if not missing:
                seat_available = True
                seat_reason = None
            elif "ext_transient_seat_manager_v1" in missing:
                seat_reason = (
                    "Your Wayland compositor does not advertise ext-transient-seat-v1 "
                    "(supported on Sway 1.10+ and River)."
                )
            else:
                seat_reason = f"Wayland compositor is missing: {', '.join(missing)}."

    has_isolated_wayland = bool(shutil.which("Hyprland") or shutil.which("sway"))
    has_isolated_x11 = bool(shutil.which("Xvfb") and shutil.which("xdotool") and shutil.which("import"))
    isolated_available = has_isolated_wayland or has_isolated_x11
    isolated_reason = (
        None
        if isolated_available
        else "Install Hyprland, sway, or Xvfb + xdotool + ImageMagick to run an isolated desktop."
    )

    modes = [
        {"mode": "current-desktop", "available": current_available},
        {"mode": "current-desktop-seat", "available": seat_available},
        {"mode": "isolated-desktop", "available": isolated_available},
    ]
    if current_reason:
        modes[0]["reason"] = current_reason
    if seat_reason:
        modes[1]["reason"] = seat_reason
    if isolated_reason:
        modes[2]["reason"] = isolated_reason
    return modes


backend = None


def handle(command):
    global backend
    action = command["action"]
    if action == "probe":
        return {"modes": probe_modes()}
    if action == "connect":
        if backend:
            backend.close()
            backend = None
        mode = command.get("mode", "current-desktop")
        if mode == "current-desktop":
            use_wayland = bool(
                os.environ.get("WAYLAND_DISPLAY") or os.environ.get("XDG_SESSION_TYPE") == "wayland"
            )
            backend = Portal() if use_wayland else X11()
            if isinstance(backend, Portal):
                backend.start()
            return {
                "mode": "current-desktop",
                "backend": "portal" if isinstance(backend, Portal) else "x11",
            }
        if mode == "current-desktop-seat":
            wayland_display = os.environ.get("WAYLAND_DISPLAY")
            runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
            backend = WaylandDirectBackend(wayland_display, runtime_dir, use_transient_seat=True)
            return {
                "mode": "current-desktop-seat",
                "backend": "transient-seat",
            }
        if mode == "isolated-desktop":
            if shutil.which("Hyprland"):
                backend = IsolatedWaylandDesktop("Hyprland")
                return {
                    "mode": "isolated-desktop",
                    "backend": "isolated-wayland",
                }
            if shutil.which("sway"):
                backend = IsolatedWaylandDesktop("sway")
                return {
                    "mode": "isolated-desktop",
                    "backend": "isolated-wayland",
                }
            if shutil.which("Xvfb") and shutil.which("xdotool") and shutil.which("import"):
                backend = IsolatedX11Desktop()
                return {
                    "mode": "isolated-desktop",
                    "backend": "isolated-x11",
                }
            raise RuntimeError(
                "Install Hyprland, sway, or Xvfb + xdotool + ImageMagick to run an isolated desktop."
            )
        raise RuntimeError(f"Unsupported desktop sharing mode: {mode}")
    if action == "disconnect":
        if backend:
            backend.close()
        backend = None
        return {}
    if backend is None:
        raise RuntimeError("Connect desktop sharing in Settings -> Browser before using computer_use.")
    if action == "screenshot":
        return backend.screenshot()
    if action == "launch":
        if not hasattr(backend, "launch"):
            raise RuntimeError("Launching apps is only supported in isolated desktop mode.")
        cmd = str(command["command"]).strip()
        if not cmd:
            raise RuntimeError("Launch command cannot be empty.")
        raw_args = command.get("args") or []
        args = [str(arg) for arg in raw_args]
        return backend.launch(cmd, args)
    if action in ("move", "click", "drag"):
        x, y = float(command["x"]), float(command["y"])
        width = getattr(backend, "pixel_width", backend.width)
        height = getattr(backend, "pixel_height", backend.height)
        if not (0 <= x < width and 0 <= y < height):
            raise RuntimeError("Coordinates are outside the shared desktop.")
        backend.move(x, y)
    if action == "click":
        button = int(command.get("button", 1))
        if button not in (1, 2, 3):
            raise RuntimeError("Unsupported mouse button.")
        for _ in range(min(3, max(1, int(command.get("count", 1))))):
            backend.button(button, True)
            backend.button(button, False)
    elif action == "drag":
        if not (0 <= float(command["toX"]) < width and 0 <= float(command["toY"]) < height):
            raise RuntimeError("Drag endpoint is outside the shared desktop.")
        backend.button(1, True)
        try:
            backend.move(float(command["toX"]), float(command["toY"]))
        finally:
            backend.button(1, False)
    elif action == "key":
        backend.key(str(command["key"]))
    elif action == "type":
        text = str(command["text"])
        if len(text) > 10000:
            raise RuntimeError("Text exceeds 10000 characters.")
        backend.text(text)
    elif action == "scroll":
        backend.scroll(
            max(-2000, min(2000, float(command.get("dx", 0)))),
            max(-2000, min(2000, float(command.get("dy", 0)))),
        )
    elif action != "move":
        raise RuntimeError("Unsupported computer action.")
    return {"success": True}


def dispatch(command):
    try:
        result = handle(command)
        print(json.dumps({"id": command["id"], "result": result}), flush=True)
    except Exception as error:
        print(json.dumps({"id": command.get("id"), "error": str(error)}), flush=True)
    return False


def run_with_glib():
    from gi.repository import GLib

    loop = GLib.MainLoop()

    def quit_loops():
        if isinstance(backend, Portal) and backend.request_loop is not None:
            backend.request_loop.quit()
        loop.quit()
        return False

    def stop(*_args):
        GLib.idle_add(quit_loops)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    def read():
        for line in sys.stdin:
            try:
                command = json.loads(line)
                GLib.idle_add(dispatch, command)
            except Exception:
                continue
        GLib.idle_add(quit_loops)

    threading.Thread(target=read, daemon=True).start()
    try:
        loop.run()
    finally:
        if backend:
            backend.close()


def run_plain():
    try:
        for line in sys.stdin:
            try:
                command = json.loads(line)
            except Exception:
                continue
            dispatch(command)
    finally:
        if backend:
            backend.close()


if __name__ == "__main__":
    try:
        from gi.repository import GLib  # noqa: F401
    except ImportError:
        run_plain()
    else:
        run_with_glib()
