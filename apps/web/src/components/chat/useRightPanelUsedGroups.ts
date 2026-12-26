import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  isParentThreadRelationship,
} from "@t3tools/client-runtime/state/thread-relationships";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ClientSettings, ServerSettings } from "@t3tools/contracts/settings";
import { useMessages } from "gt-react";

import { useThreadDiscoveredPorts } from "../../portDiscoveryState";
import type { RightPanelGroup } from "../../rightPanelGroups";
import type { RightPanelSurface } from "../../rightPanelStore";
import { useDeviceState } from "../../state/device";
import { useThreadRelationshipShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

interface RightPanelUsedGroupsInput {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly isServerThread: boolean;
  readonly serverSettings: Pick<ServerSettings, "enableDeviceSupport"> | null;
  readonly visibility: ClientSettings["rightPanelGroupVisibility"];
  readonly surfaces: readonly RightPanelSurface[];
  readonly gitUsed: boolean;
  readonly terminalUsed: boolean;
  readonly browserUsed: boolean;
  readonly subagentsUsed: boolean;
  readonly tasksUsed: boolean;
  readonly hasParentThread: boolean;
  readonly hasDelegatedFrom: boolean;
  readonly projection: Parameters<typeof deriveThreadRelationshipGraph>[0]["projection"];
}

export function useRightPanelUsedGroups(
  input: RightPanelUsedGroupsInput,
): Record<RightPanelGroup, boolean> {
  const resolve = useMessages();
  const {
    enabled,
    environmentId,
    threadId,
    isServerThread,
    serverSettings,
    visibility,
    surfaces,
    gitUsed,
    terminalUsed,
    browserUsed,
    subagentsUsed,
    tasksUsed,
    hasParentThread,
    hasDelegatedFrom,
    projection,
  } = input;

  const watchDevices =
    enabled && visibility.device === "used" && serverSettings?.enableDeviceSupport === true;
  const deviceState = useDeviceState(watchDevices ? environmentId : null);
  const deviceUsed =
    watchDevices && (deviceState.state.devices.length > 0 || deviceState.state.sessions.length > 0);

  const watchServers =
    enabled && isServerThread && threadId !== null && visibility.servers === "used";
  const discoveredPorts = useThreadDiscoveredPorts({
    environmentId: watchServers ? environmentId : null,
    threadId: watchServers ? threadId : null,
  });
  const serversUsed = watchServers && discoveredPorts.length > 0;

  const watchAutomations =
    enabled && isServerThread && threadId !== null && visibility.automations === "used";
  const automationsQuery = useEnvironmentQuery(
    watchAutomations ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
    resolve,
  );
  const automationsUsed =
    watchAutomations &&
    (automationsQuery.data?.tasks ?? []).some((task) => task.threadId === threadId);

  const watchRelationships =
    enabled &&
    isServerThread &&
    threadId !== null &&
    (visibility.lineage === "used" || visibility.chats === "used");
  const relationshipShells = useThreadRelationshipShells(
    watchRelationships ? scopeThreadRef(environmentId, threadId) : null,
  );

  let chatsUsed = false;
  let lineageUsed = hasParentThread || hasDelegatedFrom;
  if (watchRelationships && threadId !== null) {
    const openThreadIds = new Set(
      surfaces.flatMap((surface) => (surface.kind === "thread" ? [surface.threadId] : [])),
    );
    const graph = deriveThreadRelationshipGraph({ threads: relationshipShells, projection });
    const rows = immediateThreadRelationships(graph, threadId);
    for (const row of rows) {
      const isParent = isParentThreadRelationship(row.edge, threadId);
      const isSideChat =
        !isParent && graph.nodes.get(row.threadId)?.thread?.lineage.sideChat === true;
      if (isSideChat) {
        chatsUsed = true;
        if (!openThreadIds.has(row.threadId)) {
          lineageUsed = true;
        }
        continue;
      }
      if (row.edge.kind !== "subagent" || isParent) {
        lineageUsed = true;
      }
    }
  }

  return {
    dashboard: false,
    git: gitUsed,
    files: false,
    terminal: terminalUsed,
    browser: browserUsed,
    device: deviceUsed,
    subagents: subagentsUsed,
    chats: chatsUsed,
    lineage: lineageUsed,
    servers: serversUsed,
    automations: automationsUsed,
    tasks: tasksUsed,
  };
}
