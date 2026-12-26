import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { create } from "zustand";

import type { ThreadDetailsUsageInput } from "./components/chat/ThreadDetailsUsage";
import type { TaskListPlan } from "./session-logic";

export interface ActiveThreadUsage extends Omit<ThreadDetailsUsageInput, "contextWindow"> {
  readonly providers: readonly ServerProvider[];
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly isServerThread?: boolean | undefined;
  readonly contextWindow?: ThreadDetailsUsageInput["contextWindow"] | undefined;
  readonly taskList?: TaskListPlan | null | undefined;
}

/** The main view's active thread usage and widget context, for the sidebar. */
export const useActiveThreadUsageStore = create<{ usage: ActiveThreadUsage | null }>(() => ({
  usage: null,
}));

export function publishActiveThreadUsage(usage: ActiveThreadUsage | null) {
  useActiveThreadUsageStore.setState({ usage });
}
