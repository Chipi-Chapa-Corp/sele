import { PairedBrowserSettingsRequest, PairedBrowserSettingsState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { PairedBrowserHost } from "../../pairedBrowser/PairedBrowserHost.ts";
import { PAIRED_BROWSER_SETTINGS_CHANNEL } from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const pairedBrowserSettings = makeIpcMethod({
  channel: PAIRED_BROWSER_SETTINGS_CHANNEL,
  payload: PairedBrowserSettingsRequest,
  result: PairedBrowserSettingsState,
  handler: (request) => PairedBrowserHost.pipe(Effect.flatMap((host) => host.settings(request))),
});
