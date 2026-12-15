import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveGroupSurface, rightPanelGroupOf } from "./rightPanelGroups";
import type { RightPanelSurface } from "./rightPanelStore";

const diff: RightPanelSurface = { id: "diff", kind: "diff" };
const prs: RightPanelSurface = { id: "pull-requests", kind: "pull-requests" };
const files: RightPanelSurface = { id: "files", kind: "files" };
const subagents: RightPanelSurface = { id: "subagents", kind: "subagents" };
const subagentThread: RightPanelSurface = {
  id: "thread:sub-1",
  kind: "thread",
  threadId: ThreadId.make("sub-1"),
};
const sideChatThread: RightPanelSurface = {
  id: "thread:side-1",
  kind: "thread",
  threadId: ThreadId.make("side-1"),
};

describe("rightPanelGroups", () => {
  it("groups diff and pull requests under git, apart from files", () => {
    expect(rightPanelGroupOf(diff)).toBe("git");
    expect(rightPanelGroupOf(prs)).toBe("git");
    expect(rightPanelGroupOf(files)).toBe("files");
  });

  it("groups subagents and subagent threads apart from side chats", () => {
    const subagentIds = new Set([ThreadId.make("sub-1")]);
    expect(rightPanelGroupOf(subagents, subagentIds)).toBe("subagents");
    expect(rightPanelGroupOf(subagentThread, subagentIds)).toBe("subagents");
    expect(rightPanelGroupOf(sideChatThread, subagentIds)).toBe("chats");
    expect(
      resolveGroupSurface([subagentThread, sideChatThread], "subagents", undefined, subagentIds),
    ).toBe(subagentThread);
    expect(
      resolveGroupSurface([subagentThread, sideChatThread], "chats", undefined, subagentIds),
    ).toBe(sideChatThread);
  });

  it("returns to the last focused surface of a group, else its first", () => {
    const surfaces = [diff, files, prs];
    expect(resolveGroupSurface(surfaces, "git", "pull-requests")).toBe(prs);
    expect(resolveGroupSurface(surfaces, "git", "closed")).toBe(diff);
    expect(resolveGroupSurface(surfaces, "terminal", undefined)).toBeNull();
  });
});
