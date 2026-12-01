"""Sele's explicit-consent Linux desktop backend. JSON-lines on stdio; no network listener."""
import base64
import json
import os
import signal
import struct
import subprocess
import sys
import threading
import uuid


def run(*args):
    return subprocess.check_output(args, timeout=15, stderr=subprocess.PIPE)


class X11:
    def __init__(self):
        if not os.environ.get("DISPLAY"):
            raise RuntimeError("No X11 display is available.")
        self.width, self.height = map(int, run("xdotool", "getdisplaygeometry").split())

    def screenshot(self):
        data = run("import", "-window", "root", "png:-")
        width, height = struct.unpack(">II", data[16:24])
        self.pixel_width, self.pixel_height = width, height
        return {"data": base64.b64encode(data).decode(), "width": width, "height": height}

    def move(self, x, y):
        run("xdotool", "mousemove", str(int(x)), str(int(y)))

    def button(self, button, state):
        run("xdotool", "mousedown" if state else "mouseup", str(button))

    def key(self, value):
        run("xdotool", "key", "--clearmodifiers", value)

    def text(self, value):
        run("xdotool", "type", "--clearmodifiers", "--delay", "1", "--", value)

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
            # Keep the latest raw frame. PNG encoding only runs for a screenshot.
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
        special = {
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
        keys = []
        for item in value.split("+"):
            code = special.get(item.lower())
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


backend = None


def handle(command):
    global backend
    action = command["action"]
    if action == "connect":
        if backend:
            backend.close()
        use_wayland = bool(
            os.environ.get("WAYLAND_DISPLAY") or os.environ.get("XDG_SESSION_TYPE") == "wayland"
        )
        backend = Portal() if use_wayland else X11()
        if isinstance(backend, Portal):
            backend.start()
        return {"backend": "portal" if isinstance(backend, Portal) else "x11"}
    if action == "disconnect":
        if backend:
            backend.close()
        backend = None
        return {}
    if backend is None:
        raise RuntimeError("Connect desktop sharing in Settings -> Browser before using computer_use.")
    if action == "screenshot":
        return backend.screenshot()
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
