// Sele's explicit-consent macOS desktop backend. JSON-lines on stdio; no network listener.
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
ObjC.import("CoreGraphics");
ObjC.import("ApplicationServices");
ObjC.import("Foundation");

const KEY_CODES = {
  a: 0,
  s: 1,
  d: 2,
  f: 3,
  h: 4,
  g: 5,
  z: 6,
  x: 7,
  c: 8,
  v: 9,
  b: 11,
  q: 12,
  w: 13,
  e: 14,
  r: 15,
  y: 16,
  t: 17,
  1: 18,
  2: 19,
  3: 20,
  4: 21,
  6: 22,
  5: 23,
  "=": 24,
  9: 25,
  7: 26,
  "-": 27,
  8: 28,
  0: 29,
  "]": 30,
  o: 31,
  u: 32,
  "[": 33,
  i: 34,
  p: 35,
  return: 36,
  enter: 36,
  l: 37,
  j: 38,
  "'": 39,
  k: 40,
  ";": 41,
  "\\": 42,
  ",": 43,
  "/": 44,
  n: 45,
  m: 46,
  ".": 47,
  tab: 48,
  space: 49,
  "`": 50,
  backspace: 51,
  escape: 53,
  esc: 53,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
  home: 115,
  pageup: 116,
  delete: 117,
  end: 119,
  pagedown: 121,
  left: 123,
  arrowleft: 123,
  right: 124,
  arrowright: 124,
  down: 125,
  arrowdown: 125,
  up: 126,
  arrowup: 126,
};

const MODIFIER_FLAGS = {
  shift: $.kCGEventFlagMaskShift,
  ctrl: $.kCGEventFlagMaskControl,
  control: $.kCGEventFlagMaskControl,
  alt: $.kCGEventFlagMaskAlternate,
  option: $.kCGEventFlagMaskAlternate,
  super: $.kCGEventFlagMaskCommand,
  meta: $.kCGEventFlagMaskCommand,
  cmd: $.kCGEventFlagMaskCommand,
  command: $.kCGEventFlagMaskCommand,
};

let connected = false;
let logicalWidth = 0;
let logicalHeight = 0;
let pixelWidth = 0;
let pixelHeight = 0;

function writeLine(payload) {
  const line = JSON.stringify(payload) + "\n";
  const data = $.NSString.alloc.initWithUTF8String(line).dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
}

function updateDisplayBounds() {
  const bounds = $.CGDisplayBounds($.CGMainDisplayID());
  logicalWidth = Number(bounds.size.width);
  logicalHeight = Number(bounds.size.height);
  if (logicalWidth <= 0 || logicalHeight <= 0) {
    throw new Error("Could not read macOS display bounds.");
  }
}

function toLogicalPoint(x, y) {
  const w = pixelWidth > 0 ? pixelWidth : logicalWidth;
  const h = pixelHeight > 0 ? pixelHeight : logicalHeight;
  if (x < 0 || x >= w || y < 0 || y >= h) {
    throw new Error("Coordinates are outside the shared desktop.");
  }
  return $.CGPointMake((x * logicalWidth) / w, (y * logicalHeight) / h);
}

function postMouseEvent(type, point, button, clickState) {
  const event = $.CGEventCreateMouseEvent(null, type, point, button);
  if (!event) throw new Error("Could not create macOS mouse event.");
  if (clickState !== undefined) {
    $.CGEventSetIntegerValueField(event, $.kCGMouseEventClickState, clickState);
  }
  $.CGEventPost($.kCGHIDEventTap, event);
  $.CFRelease(event);
}

function takeScreenshot() {
  updateDisplayBounds();
  const tempPath =
    ObjC.unwrap($.NSTemporaryDirectory()) +
    "sele-screen-" +
    ObjC.unwrap($.NSUUID.UUID.UUIDString) +
    ".png";
  const task = $.NSTask.alloc.init;
  task.launchPath = "/usr/sbin/screencapture";
  task.arguments = ["-x", "-m", "-t", "png", tempPath];
  task.launch();
  task.waitUntilExit();
  const status = task.terminationStatus;
  const fm = $.NSFileManager.defaultManager;
  if (status !== 0 || !fm.fileExistsAtPath(tempPath)) {
    throw new Error(
      "macOS screen capture failed. Grant Screen Recording permission in System Settings -> Privacy & Security -> Screen Recording.",
    );
  }
  const data = $.NSData.dataWithContentsOfFile(tempPath);
  fm.removeItemAtPathError(tempPath, null);
  if (!data || Number(data.length) === 0) {
    throw new Error("The shared desktop did not return a valid PNG screenshot.");
  }
  const rep = $.NSBitmapImageRep.imageRepWithData(data);
  if (!rep) {
    throw new Error("Could not decode macOS PNG screenshot.");
  }
  pixelWidth = Number(rep.pixelsWide);
  pixelHeight = Number(rep.pixelsHigh);
  return {
    data: ObjC.unwrap(data.base64EncodedStringWithOptions(0)),
    width: pixelWidth,
    height: pixelHeight,
  };
}

function sendKeyChord(chord) {
  let flags = 0;
  const keys = [];
  const parts = String(chord).split("+");
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i];
    const lower = raw.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(MODIFIER_FLAGS, lower)) {
      flags |= MODIFIER_FLAGS[lower];
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(KEY_CODES, lower)) {
      if (raw.length === 1 && raw !== lower && raw === raw.toUpperCase()) {
        flags |= MODIFIER_FLAGS.shift;
      }
      keys.push(KEY_CODES[lower]);
      continue;
    }
    throw new Error("Unsupported key: " + raw);
  }
  if (keys.length === 0) {
    throw new Error("Key chord must include a non-modifier key.");
  }
  for (let i = 0; i < keys.length; i++) {
    const down = $.CGEventCreateKeyboardEvent(null, keys[i], true);
    if (flags) $.CGEventSetFlags(down, flags);
    $.CGEventPost($.kCGHIDEventTap, down);
    $.CFRelease(down);
  }
  for (let i = keys.length - 1; i >= 0; i--) {
    const up = $.CGEventCreateKeyboardEvent(null, keys[i], false);
    if (flags) $.CGEventSetFlags(up, flags);
    $.CGEventPost($.kCGHIDEventTap, up);
    $.CFRelease(up);
  }
}

function sendUnicodeText(text) {
  const value = String(text);
  if (value.length > 10000) {
    throw new Error("Text exceeds 10000 characters.");
  }
  let buffer = "";
  const flush = () => {
    if (!buffer) return;
    for (let offset = 0; offset < buffer.length; offset += 16) {
      const slice = buffer.slice(offset, offset + 16);
      const nsStr = $.NSString.alloc.initWithUTF8String(slice);
      const len = Number(nsStr.length);
      if (len === 0) continue;
      const data = $.NSMutableData.dataWithLength(len * 2);
      nsStr.getCharactersRange(data.mutableBytes, $.NSMakeRange(0, len));
      const down = $.CGEventCreateKeyboardEvent(null, 0, true);
      $.CGEventKeyboardSetUnicodeString(down, len, data.bytes);
      $.CGEventPost($.kCGHIDEventTap, down);
      $.CFRelease(down);
      const up = $.CGEventCreateKeyboardEvent(null, 0, false);
      $.CGEventKeyboardSetUnicodeString(up, len, data.bytes);
      $.CGEventPost($.kCGHIDEventTap, up);
      $.CFRelease(up);
    }
    buffer = "";
  };
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\n") {
      flush();
      sendKeyChord("return");
    } else if (ch === "\t") {
      flush();
      sendKeyChord("tab");
    } else {
      buffer += ch;
    }
  }
  flush();
}

function mouseButtonSpec(button) {
  if (button === 1) {
    return {
      button: $.kCGMouseButtonLeft,
      down: $.kCGEventLeftMouseDown,
      up: $.kCGEventLeftMouseUp,
      drag: $.kCGEventLeftMouseDragged,
    };
  }
  if (button === 2) {
    return {
      button: $.kCGMouseButtonCenter,
      down: $.kCGEventOtherMouseDown,
      up: $.kCGEventOtherMouseUp,
      drag: $.kCGEventOtherMouseDragged,
    };
  }
  if (button === 3) {
    return {
      button: $.kCGMouseButtonRight,
      down: $.kCGEventRightMouseDown,
      up: $.kCGEventRightMouseUp,
      drag: $.kCGEventRightMouseDragged,
    };
  }
  throw new Error("Unsupported mouse button.");
}

function handle(command) {
  const action = command.action;
  if (action === "probe") {
    return {
      modes: [{ mode: "current-desktop", available: true }],
    };
  }
  if (action === "connect") {
    const mode = command.mode || "current-desktop";
    if (mode !== "current-desktop") {
      throw new Error("Only current desktop sharing is supported on macOS.");
    }
    if (!$.AXIsProcessTrusted()) {
      throw new Error(
        "Accessibility permission is required. Enable Sele in System Settings -> Privacy & Security -> Accessibility.",
      );
    }
    if (
      typeof $.CGPreflightScreenCaptureAccess === "function" &&
      !$.CGPreflightScreenCaptureAccess()
    ) {
      if (typeof $.CGRequestScreenCaptureAccess === "function") {
        $.CGRequestScreenCaptureAccess();
      }
      throw new Error(
        "Screen Recording permission is required. Enable Sele in System Settings -> Privacy & Security -> Screen Recording.",
      );
    }
    updateDisplayBounds();
    takeScreenshot();
    connected = true;
    return { mode: "current-desktop", backend: "macos" };
  }
  if (action === "disconnect") {
    connected = false;
    return {};
  }
  if (!connected) {
    throw new Error("Connect desktop sharing in Settings -> Browser before using computer_use.");
  }
  if (action === "screenshot") {
    return takeScreenshot();
  }
  if (action === "move") {
    const point = toLogicalPoint(Number(command.x), Number(command.y));
    postMouseEvent($.kCGEventMouseMoved, point, $.kCGMouseButtonLeft);
    return { success: true };
  }
  if (action === "click") {
    const point = toLogicalPoint(Number(command.x), Number(command.y));
    const spec = mouseButtonSpec(command.button !== undefined ? Number(command.button) : 1);
    const count = Math.min(3, Math.max(1, command.count !== undefined ? Number(command.count) : 1));
    postMouseEvent($.kCGEventMouseMoved, point, spec.button);
    for (let i = 1; i <= count; i++) {
      postMouseEvent(spec.down, point, spec.button, i);
      postMouseEvent(spec.up, point, spec.button, i);
    }
    return { success: true };
  }
  if (action === "drag") {
    const from = toLogicalPoint(Number(command.x), Number(command.y));
    const to = toLogicalPoint(Number(command.toX), Number(command.toY));
    const spec = mouseButtonSpec(1);
    postMouseEvent($.kCGEventMouseMoved, from, spec.button);
    postMouseEvent(spec.down, from, spec.button, 1);
    try {
      postMouseEvent(spec.drag, to, spec.button);
    } finally {
      postMouseEvent(spec.up, to, spec.button, 1);
    }
    return { success: true };
  }
  if (action === "key") {
    sendKeyChord(command.key);
    return { success: true };
  }
  if (action === "type") {
    sendUnicodeText(command.text);
    return { success: true };
  }
  if (action === "scroll") {
    const dx = Math.max(-2000, Math.min(2000, Number(command.dx || 0)));
    const dy = Math.max(-2000, Math.min(2000, Number(command.dy || 0)));
    const event = $.CGEventCreateScrollWheelEvent(
      null,
      $.kCGScrollEventUnitPixel,
      2,
      Math.round(-dy),
      Math.round(-dx),
    );
    if (!event) throw new Error("Could not create macOS scroll event.");
    $.CGEventPost($.kCGHIDEventTap, event);
    $.CFRelease(event);
    return { success: true };
  }
  throw new Error("Unsupported computer action.");
}

// oxlint-disable-next-line no-unused-vars -- osascript calls run as the script entry point.
function run() {
  const stdin = $.NSFileHandle.fileHandleWithStandardInput;
  let pending = "";
  while (true) {
    const chunk = stdin.availableData;
    if (!chunk || Number(chunk.length) === 0) break;
    const text = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(chunk, $.NSUTF8StringEncoding));
    if (!text) continue;
    pending += text;
    let newlineIndex = pending.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = pending.slice(0, newlineIndex).trim();
      pending = pending.slice(newlineIndex + 1);
      newlineIndex = pending.indexOf("\n");
      if (!line) continue;
      let command;
      try {
        command = JSON.parse(line);
      } catch (_err) {
        continue;
      }
      try {
        const result = handle(command);
        writeLine({ id: command.id, result });
      } catch (error) {
        writeLine({
          id: command.id,
          error: error && error.message ? String(error.message) : String(error),
        });
      }
    }
  }
}
