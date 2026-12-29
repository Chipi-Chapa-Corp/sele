import * as Schema from "effect/Schema";

export const PairedBrowser = Schema.Literals(["chrome", "opera", "firefox"]);
export type PairedBrowser = typeof PairedBrowser.Type;

export const PairedBrowserScreenshot = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  data: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
});
export type PairedBrowserScreenshot = typeof PairedBrowserScreenshot.Type;

const Tab = { tabId: Schema.Int };
const MouseButton = Schema.Literals(["left", "right", "middle"]);

export const PairedBrowserAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("status") }),
  Schema.Struct({
    type: Schema.Literal("open"),
    url: Schema.String,
    foreground: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal("navigate"), ...Tab, url: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    ...Tab,
    includeImage: Schema.optionalKey(Schema.Boolean),
    save: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("click"),
    ...Tab,
    ref: Schema.optionalKey(Schema.String),
    x: Schema.optionalKey(Schema.Finite),
    y: Schema.optionalKey(Schema.Finite),
    button: Schema.optionalKey(MouseButton),
    clickCount: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  }),
  Schema.Struct({
    type: Schema.Literal("hover"),
    ...Tab,
    ref: Schema.optionalKey(Schema.String),
    x: Schema.optionalKey(Schema.Finite),
    y: Schema.optionalKey(Schema.Finite),
  }),
  Schema.Struct({
    type: Schema.Literal("fill"),
    ...Tab,
    ref: Schema.String,
    value: Schema.Union([Schema.String, Schema.Boolean, Schema.Finite]),
  }),
  Schema.Struct({
    type: Schema.Literal("type"),
    ...Tab,
    text: Schema.String,
    ref: Schema.optionalKey(Schema.String),
    clear: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("select"),
    ...Tab,
    ref: Schema.String,
    values: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("upload"),
    ...Tab,
    ref: Schema.optionalKey(Schema.String),
    selector: Schema.optionalKey(Schema.String),
    paths: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("resize"),
    ...Tab,
    width: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10000 }))),
    height: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10000 }))),
  }),
  Schema.Struct({
    type: Schema.Literal("set_appearance"),
    ...Tab,
    colorScheme: Schema.Literals(["system", "light", "dark"]),
  }),
  Schema.Struct({ type: Schema.Literal("diagnostics"), ...Tab }),
  Schema.Struct({
    type: Schema.Literal("scroll"),
    ...Tab,
    deltaX: Schema.optionalKey(Schema.Finite),
    deltaY: Schema.optionalKey(Schema.Finite),
    ref: Schema.optionalKey(Schema.String),
    x: Schema.optionalKey(Schema.Finite),
    y: Schema.optionalKey(Schema.Finite),
  }),
  Schema.Struct({
    type: Schema.Literal("drag"),
    ...Tab,
    sourceRef: Schema.optionalKey(Schema.String),
    targetRef: Schema.optionalKey(Schema.String),
    fromX: Schema.optionalKey(Schema.Finite),
    fromY: Schema.optionalKey(Schema.Finite),
    toX: Schema.optionalKey(Schema.Finite),
    toY: Schema.optionalKey(Schema.Finite),
  }),
  Schema.Struct({ type: Schema.Literal("press"), ...Tab, key: Schema.String }),
  Schema.Struct({ type: Schema.Literal("evaluate"), ...Tab, expression: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("wait_for"),
    ...Tab,
    text: Schema.optionalKey(Schema.String),
    selector: Schema.optionalKey(Schema.String),
    urlIncludes: Schema.optionalKey(Schema.String),
    timeoutMs: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 30_000 })),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("dialog"),
    ...Tab,
    accept: Schema.Boolean,
    promptText: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("activate"), ...Tab }),
  Schema.Struct({ type: Schema.Literal("close"), ...Tab }),
]);
export type PairedBrowserAction = typeof PairedBrowserAction.Type;

export const PairedBrowserFileChooser = Schema.Struct({
  multiple: Schema.Boolean,
  accept: Schema.optionalKey(Schema.String),
});
export type PairedBrowserFileChooser = typeof PairedBrowserFileChooser.Type;

export const PairedBrowserTab = Schema.Struct({
  id: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  active: Schema.optionalKey(Schema.Boolean),
  owned: Schema.optionalKey(Schema.Boolean),
  dialog: Schema.optionalKey(
    Schema.Struct({
      type: Schema.String,
      message: Schema.String,
      defaultPrompt: Schema.optionalKey(Schema.String),
    }),
  ),
  fileChooser: Schema.optionalKey(PairedBrowserFileChooser),
});
export type PairedBrowserTab = typeof PairedBrowserTab.Type;

export const PairedBrowserResult = Schema.Struct({
  description: Schema.String,
  tabs: Schema.optionalKey(Schema.Array(PairedBrowserTab)),
  tabId: Schema.optionalKey(Schema.Int),
  url: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  snapshot: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.Unknown),
  screenshot: Schema.optionalKey(PairedBrowserScreenshot),
  screenshotPath: Schema.optionalKey(Schema.String),
  viewport: Schema.optionalKey(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
  fileChooser: Schema.optionalKey(PairedBrowserFileChooser),
});
export type PairedBrowserResult = typeof PairedBrowserResult.Type;

export const PairedBrowserSettingsRequest = Schema.Struct({
  browser: PairedBrowser,
  action: Schema.Literals(["status", "pair", "copyAddress", "disconnect", "showExtension"]),
});
export type PairedBrowserSettingsRequest = typeof PairedBrowserSettingsRequest.Type;

export const PairedBrowserSettingsState = Schema.Struct({
  status: Schema.Literals(["disabled", "waiting", "connected", "error"]),
  message: Schema.optionalKey(Schema.String),
});
export type PairedBrowserSettingsState = typeof PairedBrowserSettingsState.Type;

export const ComputerUseMode = Schema.Literals([
  "current-desktop",
  "current-desktop-seat",
  "isolated-desktop",
]);
export type ComputerUseMode = typeof ComputerUseMode.Type;

export const ComputerUseBackend = Schema.Literals([
  "portal",
  "x11",
  "transient-seat",
  "isolated-wayland",
  "isolated-x11",
  "macos",
  "windows",
]);
export type ComputerUseBackend = typeof ComputerUseBackend.Type;

export const ComputerUseModeAvailability = Schema.Struct({
  mode: ComputerUseMode,
  available: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
});
export type ComputerUseModeAvailability = typeof ComputerUseModeAvailability.Type;

export const ComputerUseAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("status") }),
  Schema.Struct({
    type: Schema.Literal("screenshot"),
    save: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("move"),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  Schema.Struct({
    type: Schema.Literal("click"),
    x: Schema.Finite,
    y: Schema.Finite,
    button: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
    count: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  }),
  Schema.Struct({
    type: Schema.Literal("drag"),
    x: Schema.Finite,
    y: Schema.Finite,
    toX: Schema.Finite,
    toY: Schema.Finite,
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    key: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("type"),
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("scroll"),
    dx: Schema.optionalKey(Schema.Finite),
    dy: Schema.optionalKey(Schema.Finite),
  }),
  Schema.Struct({
    type: Schema.Literal("launch"),
    command: Schema.String,
    args: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);
export type ComputerUseAction = typeof ComputerUseAction.Type;

export const ComputerUseResult = Schema.Struct({
  description: Schema.String,
  mode: Schema.optionalKey(ComputerUseMode),
  backend: Schema.optionalKey(ComputerUseBackend),
  screenshot: Schema.optionalKey(PairedBrowserScreenshot),
  screenshotPath: Schema.optionalKey(Schema.String),
});
export type ComputerUseResult = typeof ComputerUseResult.Type;

export const ComputerUseSettingsRequest = Schema.Struct({
  action: Schema.Literals(["status", "connect", "disconnect"]),
  mode: Schema.optionalKey(ComputerUseMode),
});
export type ComputerUseSettingsRequest = typeof ComputerUseSettingsRequest.Type;

export const ComputerUseSettingsState = Schema.Struct({
  status: Schema.Literals(["disconnected", "connecting", "connected", "error"]),
  mode: Schema.optionalKey(ComputerUseMode),
  backend: Schema.optionalKey(ComputerUseBackend),
  modes: Schema.optionalKey(Schema.Array(ComputerUseModeAvailability)),
  message: Schema.optionalKey(Schema.String),
});
export type ComputerUseSettingsState = typeof ComputerUseSettingsState.Type;
