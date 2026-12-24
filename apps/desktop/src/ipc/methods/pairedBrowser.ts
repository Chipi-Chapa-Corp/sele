import {
  ComputerUseSettingsRequest,
  ComputerUseSettingsState,
  PairedBrowserSettingsRequest,
  PairedBrowserSettingsState,
} from "@t3tools/contracts/pairedBrowser";
import * as Effect from "effect/Effect";

import { ComputerUseHost } from "../../pairedBrowser/ComputerUseHost.ts";
import { PairedBrowserHost } from "../../pairedBrowser/PairedBrowserHost.ts";
import { COMPUTER_USE_SETTINGS_CHANNEL, PAIRED_BROWSER_SETTINGS_CHANNEL } from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const pairedBrowserSettings = makeIpcMethod({
  channel: PAIRED_BROWSER_SETTINGS_CHANNEL,
  payload: PairedBrowserSettingsRequest,
  result: PairedBrowserSettingsState,
  handler: (request) => PairedBrowserHost.pipe(Effect.flatMap((host) => host.settings(request))),
});

export const computerUseSettings = makeIpcMethod({
  channel: COMPUTER_USE_SETTINGS_CHANNEL,
  payload: ComputerUseSettingsRequest,
  result: ComputerUseSettingsState,
  handler: (request) => ComputerUseHost.pipe(Effect.flatMap((host) => host.settings(request))),
});
