import {
  OrchestratorMcpFailure,
  type PairedBrowser,
  type PairedBrowserAction,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { DesktopBrowserChannel } from "../../../preview/DesktopBrowserChannel.ts";
import { requireThreadMcpCapability } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { PairedBrowserToolkit } from "./tools.ts";

const invoke = Effect.fn("PairedBrowserToolkit.invoke")(function* (
  browser: PairedBrowser,
  action: PairedBrowserAction,
) {
  const { environmentId, thread } = yield* requireThreadMcpCapability("preview");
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

export const layer = McpToolAccess.toLayer(PairedBrowserToolkit, {
  chrome_tab: McpToolAccess.writesWithCapability(({ action }) => invoke("chrome", action)),
  opera_tab: McpToolAccess.writesWithCapability(({ action }) => invoke("opera", action)),
});
