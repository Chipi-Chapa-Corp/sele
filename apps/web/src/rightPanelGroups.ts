import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RightPanelGroupVisibility } from "@t3tools/contracts/settings";
import type { RightPanelKind, RightPanelSurface } from "./rightPanelStore";

export const RIGHT_PANEL_GROUPS = [
  "dashboard",
  "git",
  "files",
  "terminal",
  "browser",
  "device",
  "subagents",
  "chats",
  "lineage",
  "servers",
  "automations",
  "tasks",
] as const;
export type RightPanelGroup = (typeof RIGHT_PANEL_GROUPS)[number];

const GROUP_BY_KIND: Record<RightPanelKind, RightPanelGroup> = {
  dashboard: "dashboard",
  diff: "git",
  "pull-request": "git",
  "pull-requests": "git",
  issue: "git",
  "workflow-run": "git",
  files: "files",
  file: "files",
  terminal: "terminal",
  preview: "browser",
  device: "device",
  subagents: "subagents",
  thread: "chats",
  "linked-thread": "chats",
  lineage: "lineage",
  servers: "servers",
  automations: "automations",
  tasks: "tasks",
};

export function isRightPanelGroupVisible(input: {
  readonly visibility: RightPanelGroupVisibility;
  readonly available: boolean;
  readonly used: boolean;
  readonly hasOpenSurface: boolean;
}): boolean {
  switch (input.visibility) {
    case "never":
      return false;
    case "used":
      return input.used || input.hasOpenSurface;
    case "always":
      return input.available || input.hasOpenSurface;
  }
}

export function rightPanelGroupOf(
  surface: Pick<RightPanelSurface, "kind"> & { readonly threadId?: ThreadId },
  subagentThreadIds?: ReadonlySet<ThreadId>,
): RightPanelGroup {
  if (
    surface.kind === "thread" &&
    surface.threadId !== undefined &&
    subagentThreadIds?.has(surface.threadId)
  ) {
    return "subagents";
  }
  return GROUP_BY_KIND[surface.kind];
}

/** The surface a group button returns to: the one last focused in it, else its first. */
export function resolveGroupSurface(
  surfaces: readonly RightPanelSurface[],
  group: RightPanelGroup,
  lastSurfaceId: string | undefined,
  subagentThreadIds?: ReadonlySet<ThreadId>,
): RightPanelSurface | null {
  const members = surfaces.filter(
    (surface) => rightPanelGroupOf(surface, subagentThreadIds) === group,
  );
  return members.find((surface) => surface.id === lastSurfaceId) ?? members[0] ?? null;
}
