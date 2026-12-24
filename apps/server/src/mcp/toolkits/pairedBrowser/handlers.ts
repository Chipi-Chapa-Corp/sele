import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  ComputerUseAction,
  PairedBrowser,
  PairedBrowserAction,
} from "@t3tools/contracts/pairedBrowser";
import * as Effect from "effect/Effect";

import { DesktopBrowserChannel } from "../../../preview/DesktopBrowserChannel.ts";
import { McpInvocationContext, requireThreadScope } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { PairedBrowserToolkit } from "./tools.ts";

const invokePaired = Effect.fn("PairedBrowserToolkit.invoke")(function* (
  browser: PairedBrowser,
  action: PairedBrowserAction,
) {
  const scope = yield* McpInvocationContext;
  const { environmentId, thread } = yield* requireThreadScope(scope, "Paired browser control");
  if (!scope.capabilities.has("paired-browser")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Enable Paired browser access in Browser settings, then start a new agent session.",
    });
  }
  const channel = yield* DesktopBrowserChannel;
  if (!channel.pairedBrowser) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Paired browsers require the local Sele desktop environment.",
    });
  }
  const owner = [environmentId, thread.providerInstanceId, thread.threadId]
    .map(encodeURIComponent)
    .join("/");
  return yield* channel.pairedBrowser({ browser, owner, action }).pipe(
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: error.message,
        }),
    ),
  );
});

const invokeComputerUse = Effect.fn("PairedBrowserToolkit.invokeComputerUse")(function* (
  action: ComputerUseAction,
) {
  const scope = yield* McpInvocationContext;
  yield* requireThreadScope(scope, "Desktop computer control");
  if (!scope.capabilities.has("paired-browser")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Enable Paired browser access in Browser settings, then start a new agent session.",
    });
  }
  const channel = yield* DesktopBrowserChannel;
  if (!channel.computerUse) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Desktop sharing requires the local Sele desktop environment.",
    });
  }
  return yield* channel.computerUse(action).pipe(
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: error.message,
        }),
    ),
  );
});

export const layer = McpToolAccess.toLayer(PairedBrowserToolkit, {
  chrome_tab: McpToolAccess.writesWithCapability(({ action }) => invokePaired("chrome", action)),
  opera_tab: McpToolAccess.writesWithCapability(({ action }) => invokePaired("opera", action)),
  firefox_tab: McpToolAccess.writesWithCapability(({ action }) => invokePaired("firefox", action)),
  computer_use: McpToolAccess.writesWithCapability(({ action }) => invokeComputerUse(action)),
});
