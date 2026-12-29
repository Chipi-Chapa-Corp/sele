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
  "status lists open web tabs (owned=true for this chat's tabs, owned=false for user tabs). open makes a background tab (foreground=true to focus). navigate, snapshot (includeImage=true to see PNG, save=true to write PNG), click (ref or x,y, button, clickCount), hover, fill, type, select, scroll, drag, press, evaluate, wait_for, upload (absolute paths; omit ref/selector to answer an open fileChooser, [] cancels, or pass ref/selector for <input type=file>), activate, and close require tabId. File pickers from agent input are intercepted and reported as fileChooser. Close tabs you opened.";

const chromiumGuidance =
  "Chrome/Opera also support dialog (status reports pending dialogs), resize (omit width/height to reset), set_appearance, and diagnostics (call once to start, again to read).";

export const ChromeTabTool = Tool.make("chrome_tab", {
  parameters,
  failure,
  dependencies,
  success: PairedBrowserResult,
  description: `Control the user's connected Chrome browser. If both chrome_tab and a legacy sele_chrome connector are available, use chrome_tab when connected. ${pairedBrowserGuidance} ${chromiumGuidance}`,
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
  description: `Control the user's connected Opera browser. ${pairedBrowserGuidance} ${chromiumGuidance}`,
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
  description: `Control the user's connected Firefox browser. ${pairedBrowserGuidance} Firefox uploads accept up to 8 MiB. diagnostics returns resource timings. evaluate is unsupported; use desktop sharing for dialogs.`,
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
    "Control the user-shared desktop (current desktop, separate Wayland seat, or isolated desktop). Connect Desktop sharing in Settings -> Browser first. status checks connection, mode, and backend. screenshot returns the full PNG image and coordinates (save=true also writes PNG to disk). Always call screenshot before choosing coordinates. move, click (button 1..3, count 1..3), and drag (toX, toY) take full-image x,y coordinates. key accepts chords like ctrl+l, Return, Tab, Escape. type inserts literal text. scroll takes dx, dy. launch starts a program (command, optional args) inside an isolated desktop.",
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
