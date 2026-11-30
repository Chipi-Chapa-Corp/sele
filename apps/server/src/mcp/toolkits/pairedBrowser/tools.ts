import {
  OrchestratorMcpFailure,
  PairedBrowserAction,
  PairedBrowserResult,
  PreviewAutomationUnavailableError,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { DesktopBrowserChannel } from "../../../preview/DesktopBrowserChannel.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";

const parameters = Schema.Struct({ action: PairedBrowserAction });
const failure = Schema.Union([OrchestratorMcpFailure, PreviewAutomationUnavailableError]);
const dependencies = [McpInvocationContext, ThreadManagementService, DesktopBrowserChannel];

const localAgentBrowserEnabled = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread !== undefined && scope.capabilities.has("paired-browser");
};

const chrome = Tool.make("chrome_tab", {
  parameters,
  failure,
  dependencies,
  success: PairedBrowserResult,
  description:
    "Use for work in the user’s paired Chrome profile. If both chrome_tab and a legacy sele_chrome connector are available, use chrome_tab when it is connected. Status lists this chat's tabs. Open creates a background tab. Navigate, snapshot, click, fill, press and close require its tabId. Snapshot gives the refs for click and fill. Close the tabs you open when finished.",
})
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, localAgentBrowserEnabled);

const opera = Tool.make("opera_tab", {
  parameters,
  failure,
  dependencies,
  success: PairedBrowserResult,
  description:
    "Use only when the user chooses their paired Opera profile. Status lists this chat's tabs. Open creates a background tab. Navigate, snapshot, click, fill, press and close require its tabId. Snapshot gives the refs for click and fill. Close the tabs you open when finished.",
})
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, localAgentBrowserEnabled);

const firefox = Tool.make("firefox_tab", {
  parameters,
  failure,
  dependencies,
  success: PairedBrowserResult,
  description:
    "Use only when the user chooses their paired Firefox profile. Status lists this chat's tabs. Open creates a background tab. Navigate, snapshot, click, fill, press and close require its tabId. Snapshot gives the refs for click and fill. Close the tabs you open when finished.",
})
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, localAgentBrowserEnabled);

export const PairedBrowserToolkit = Toolkit.make(chrome, opera, firefox);
