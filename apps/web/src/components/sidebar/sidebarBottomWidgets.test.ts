import { describe, expect, it } from "vite-plus/test";

import {
  isDefaultSidebarBottomOrder,
  isDefaultSidebarBottomVisibility,
  moveSidebarBottomWidget,
  resolveSidebarBottomOrder,
  resolveSidebarBottomVisibility,
  setSidebarBottomWidget,
  SIDEBAR_BOTTOM_WIDGETS,
} from "./sidebarBottomWidgets";

describe("sidebarBottomWidgets", () => {
  it("shows only usage limits by default", () => {
    const visibility = resolveSidebarBottomVisibility({ sidebarBottomWidgets: {} });
    expect(visibility).toEqual({
      usageLimits: true,
      contextWindow: false,
      machineLoad: false,
      servers: false,
      tasks: false,
      automations: false,
    });
    expect(isDefaultSidebarBottomVisibility(visibility)).toBe(true);
  });

  it("stores sparse overrides and clears entries returned to default", () => {
    const tasks = SIDEBAR_BOTTOM_WIDGETS.find((widget) => widget.id === "tasks")!;
    const enabled = setSidebarBottomWidget({ sidebarBottomWidgets: {} }, tasks, true);
    expect(enabled).toEqual({ tasks: true });
    expect(
      isDefaultSidebarBottomVisibility(
        resolveSidebarBottomVisibility({ sidebarBottomWidgets: enabled }),
      ),
    ).toBe(false);

    const restored = setSidebarBottomWidget({ sidebarBottomWidgets: enabled }, tasks, false);
    expect(restored).toEqual({});
  });

  it("reorders widgets, preserves unknown ids gracefully, and resets to [] on default order", () => {
    const defaultOrder = resolveSidebarBottomOrder({ sidebarBottomOrder: [] });
    expect(defaultOrder).toEqual([
      "usageLimits",
      "contextWindow",
      "machineLoad",
      "servers",
      "tasks",
      "automations",
    ]);
    expect(isDefaultSidebarBottomOrder(defaultOrder)).toBe(true);

    const moved = moveSidebarBottomWidget(defaultOrder, "tasks", "usageLimits");
    expect(moved[0]).toBe("tasks");
    expect(moved[1]).toBe("usageLimits");

    const backExact = moveSidebarBottomWidget(
      resolveSidebarBottomOrder({ sidebarBottomOrder: moved }),
      "tasks",
      "servers",
    );
    expect(backExact).toEqual([]);

    expect(
      resolveSidebarBottomOrder({ sidebarBottomOrder: ["unknownWidget", "tasks", "usageLimits"] }),
    ).toEqual(["tasks", "automations", "usageLimits", "contextWindow", "machineLoad", "servers"]);
  });
});
