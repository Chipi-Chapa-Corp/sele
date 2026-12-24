import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  ComputerUseAction,
  ComputerUseResult,
  PairedBrowserAction,
  PairedBrowserResult,
} from "@t3tools/contracts/pairedBrowser";
import { PreviewAutomationUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { DesktopBrowserChannel } from "../../../preview/DesktopBrowserChannel.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";

const parameters = Schema.Struct({ action: PairedBrowserAction });
const computerParameters = Schema.Struct({ action: ComputerUseAction });
const failure = Schema.Union([OrchestratorMcpFailure, PreviewAutomationUnavailableError]);
const dependencies = [McpInvocationContext, ThreadManagementService, DesktopBrowserChannel];

const localAgentBrowserEnabled = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread !== undefined && scope.capabilities.has("paired-browser");
};

const pairedBrowserGuidance =
  "status lists open web tabs (owned=true for this chat's tabs, owned=false for the user's open tabs). open creates a background tab (foreground=true to focus). navigate, snapshot (includeImage=true to see PNG, save=true to write PNG), click (ref or CSS viewport x,y, button, clickCount), hover, fill, type, select, scroll, drag, press, evaluate, wait_for, upload (file input ref and absolute local paths), activate, and close require tabId. Close tabs you opened when finished.";

const chromiumGuidance =
  "Chrome and Opera also support dialog (status reports pending dialogs), resize (omit width and height to reset), and set_appearance on the selected tab. Call diagnostics once to start collecting console and network errors, then call again to read them.";

export const ChromeTabTool = Tool.make("chrome_tab", {
  parameters,
  failure,
  dependencies,
  success: PairedBrowserResult,
  description: `Use for work in the user's paired Chrome profile. If both chrome_tab and a legacy sele_chrome connector are available, use chrome_tab when connected. ${pairedBrowserGuidance} ${chromiumGuidance}`,
})
  .annotate(Tool.Title, "Control paired Chrome")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, localAgentBrowserEnabled);

export const OperaTabTool = Tool.make("opera_tab", {
  parameters,
  failure,
  dependencies,
  success: PairedBrowserResult,
  description: `Use for work in the user's paired Opera profile. ${pairedBrowserGuidance} ${chromiumGuidance}`,
})
  .annotate(Tool.Title, "Control paired Opera")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, localAgentBrowserEnabled);

export const FirefoxTabTool = Tool.make("firefox_tab", {
  parameters,
  failure,
  dependencies,
  success: PairedBrowserResult,
  description: `Use for work in the user's paired Firefox profile. ${pairedBrowserGuidance} Firefox uploads accept up to 8 MiB. diagnostics returns resource timings. evaluate is unsupported; use desktop sharing for dialogs.`,
})
  .annotate(Tool.Title, "Control paired Firefox")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, localAgentBrowserEnabled);

export const ComputerUseTool = Tool.make("computer_use", {
  parameters: computerParameters,
  failure,
  dependencies,
  success: ComputerUseResult,
  description:
    "Control the user-shared Linux desktop (Wayland portal or X11). Connect Desktop sharing in Settings -> Browser first. status checks connection. screenshot returns the full PNG image and coordinates (save=true also writes PNG to disk). Always call screenshot before choosing coordinates. move, click (button 1..3, count 1..3), and drag (toX, toY) take full-image x,y coordinates. key accepts chords like ctrl+l, Return, Tab, Escape. type inserts literal text. scroll takes dx, dy.",
})
  .annotate(Tool.Title, "Control shared desktop")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, localAgentBrowserEnabled);

export const PairedBrowserToolkit = Toolkit.make(
  ChromeTabTool,
  OperaTabTool,
  FirefoxTabTool,
  ComputerUseTool,
);
