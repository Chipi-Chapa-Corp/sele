import * as Schema from "effect/Schema";

export const PairedBrowser = Schema.Literals(["chrome", "opera", "firefox"]);
export type PairedBrowser = typeof PairedBrowser.Type;

const Tab = { tabId: Schema.Int };
export const PairedBrowserAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("status") }),
  Schema.Struct({ type: Schema.Literal("open"), url: Schema.String }),
  Schema.Struct({ type: Schema.Literal("navigate"), ...Tab, url: Schema.String }),
  Schema.Struct({ type: Schema.Literal("snapshot"), ...Tab }),
  Schema.Struct({ type: Schema.Literal("click"), ...Tab, ref: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("fill"),
    ...Tab,
    ref: Schema.String,
    value: Schema.Union([Schema.String, Schema.Boolean, Schema.Finite]),
  }),
  Schema.Struct({ type: Schema.Literal("press"), ...Tab, key: Schema.String }),
  Schema.Struct({ type: Schema.Literal("close"), ...Tab }),
]);
export type PairedBrowserAction = typeof PairedBrowserAction.Type;

export const PairedBrowserTab = Schema.Struct({
  id: Schema.Int,
  url: Schema.String,
  title: Schema.String,
});
export type PairedBrowserTab = typeof PairedBrowserTab.Type;

export const PairedBrowserResult = Schema.Struct({
  description: Schema.String,
  tabs: Schema.optionalKey(Schema.Array(PairedBrowserTab)),
  tabId: Schema.optionalKey(Schema.Int),
  snapshot: Schema.optionalKey(Schema.String),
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
